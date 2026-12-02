// automations.js · computer.js · computer-tree.js — 보안 규칙과 상태 전이(외부 실행 없음).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-auto-'));
require('../runtime').stateDir = () => dir;
const A = require('../automations'); const C = require('../computer'); const T = require('../computer-tree');
let now = Date.UTC(2026, 11, 1, 0, 0);
const states = {}; let launched = []; const pushes = [];
A.configure({ now: () => now, absOf: () => dir, orch: { launchPrompted: async (p) => { launched.push(p); return { tid: 7, tsession: 'cpt-x--t-7' }; } }, tasks: { findRunByTsession: () => null },
  probe: async () => states.p, read: async () => 'done', keys: async () => {}, backFetch: async (m, u, b) => { pushes.push(b.kind); } });
const draft = { name: 'n', prompt: 'p', agent: 'claude', repo: 'x', mode: 'existing', schedule: { cron: '0 9 * * *', tz: 'Asia/Seoul' }, computer: true };
const settle = () => new Promise((r) => setTimeout(r, 30));

test('자동화: 만들기·예약 실행·완료·놓침·루프 표식', async () => {
  await assert.rejects(A.handle('auto.create', { draft: { ...draft, schedule: { cron: '* * * * *', tz: 'UTC' } } }));
  const { automation: a } = await A.handle('auto.create', { opId: 'o1', draft });
  assert.equal((await A.handle('auto.create', { opId: 'o1', draft })).replay, true);
  assert.equal(a.nextRunAt, now + 864e5);              // 서울 09:00 은 UTC 00:00 — 초과만이면 다음 날
});
test('에이전트가 만든 것은 Computer Use 를 스스로 켜지 못하고 알림이 간다', async () => {
  const { automation: a } = await A.handle('auto.create', { draft }, { createdBy: { kind: 'agent', agent: 'claude' } });
  assert.equal(a.computer, false); assert.equal(a.enabled, true); assert.ok(pushes.includes('auto_created'));
  await assert.rejects(A.handle('auto.remove', { id: a.id }), { code: 'CONFIRM_REQUIRED' });
  now = a.nextRunAt + 1000; launched = [];
  await A.tick(); await settle();
  assert.ok(launched.length >= 1);
  assert.equal(A.runOfTsession('cpt-x--t-7').status, 'running');
  states.p = { exists: true, shell: false, agentState: 'working' }; await A.tick();
  states.p = { exists: true, shell: false, agentState: 'needsInput' }; await A.tick();
  assert.equal((await A.handle('auto.get', { id: a.id })).runs[0].needsInput, true);
  states.p = { exists: true, shell: false, agentState: 'idle' }; await A.tick();
  const r = (await A.handle('auto.get', { id: a.id })).runs[0];
  assert.equal(r.status, 'completed'); assert.equal(A.runOfTsession('cpt-x--t-7'), null);
  now = (await A.handle('auto.get', { id: a.id })).automation.nextRunAt + 13 * 3600e3;
  await A.tick();
  assert.equal((await A.handle('auto.get', { id: a.id })).runs[0].status, 'skipped_missed');
});
test('Computer Use: 켜기는 사람만, 조작은 터미널만, 차단 앱·예약 실행·멈춤', async () => {
  let auto = null; const calls = [];
  C.configure({ automationOf: () => auto, helperApp: dir, transport: async (m) => { calls.push(m); return m === 'listApps' ? { apps: [{ name: 'Notes', bundleId: 'com.apple.Notes', pid: 1 }, { name: 'iTerm', bundleId: 'com.googlecode.iterm2', pid: 2 }] } : { ok: 1 }; } });
  const h = C.handle; if (!h) return;          // macOS 14 미만·다른 OS
  const cli = { via: 'cli', tsession: 't' };
  const act = (app) => h('computer.act', { method: 'click', params: { app, x: 1, y: 1 } }, cli);
  await assert.rejects(act('Notes'), { code: 'COMPUTER_OFF' });
  await assert.rejects(h('computer.set', { enabled: true, confirm: true }, cli), { code: 'FORBIDDEN' });
  await assert.rejects(h('computer.act', { method: 'click' }, { via: 'relay' }), { code: 'FORBIDDEN' });
  await assert.rejects(h('computer.set', { enabled: true }, { via: 'relay' }), { code: 'CONFIRM_REQUIRED' });
  await h('computer.set', { enabled: true, confirm: true }, { via: 'relay' });
  await act('Notes'); await assert.rejects(act('iTerm'), { code: 'app_blocked' });
  auto = { computer: false }; await assert.rejects(act('Notes'), { code: 'COMPUTER_UNATTENDED' });
  auto = { computer: true }; await act('Notes');          // 기본 = 모든 앱
  assert.equal((await h('computer.status', {}, { via: 'local' })).appScope, 'all');
  await h('computer.set', { appScope: 'list' }, { via: 'local' });
  await assert.rejects(act('Notes'), { code: 'COMPUTER_UNATTENDED' });
  await h('computer.set', { apps: [{ id: 'com.apple.Notes', name: 'Notes' }, { id: 'com.apple.Terminal' }] }, { via: 'local' });
  assert.equal((await h('computer.status', {}, { via: 'local' })).apps.length, 1);
  await act('Notes');
  await h('computer.stop', {}, { via: 'relay' }); await assert.rejects(act('Notes'), { code: 'COMPUTER_STOPPED' });
});
test('트리 차이와 좁히기', () => {
  const a = 'App\n\n0 window\n\t1 button A\n\t2 text hello\n\t3 list\n' + Array.from({ length: 40 }, (_, i) => `\t${i + 4} row one two three four`).join('\n') + '\n\nFocused: 1'; const b = a.replace('hello', 'bye');
  assert.match(T.diff(a, b).text, /~ \t2 text bye/); assert.equal(T.diff(a, a).changed, 0);
  assert.equal(T.diff(a, a.replace('\n\nFoc', '\n\t99 new\n\nFoc')), null);
  assert.match(T.narrow(a, { query: 'HELLO' }), /0 window\n\t2 text hello\n/);
});
