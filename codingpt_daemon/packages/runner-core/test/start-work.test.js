// 일 시작(묶음 D) — 셋업 신뢰·실행, 빠른 명령 검증, Linear 로컬 전용·상태 접기.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-start-')));
process.env.HOME = home; process.env.USERPROFILE = home;
const runtime = require('../runtime');
const stateDir = path.join(home, '.codingpt'); fs.mkdirSync(stateDir, { recursive: true });
runtime.stateDir = () => stateDir;
const sw = require('../start-work');
const linear = require('../linear');

test('셋업 — 저장소 것은 허락한 내용만, 내 것이 이긴다', () => {
  const wt = path.join(home, 'wt'); fs.mkdirSync(path.join(wt, '.codingpt'), { recursive: true });
  assert.strictEqual(sw.effectiveSetup('/c', wt), null);
  fs.writeFileSync(path.join(wt, '.codingpt/setup.sh'), 'echo a\n');
  const e = sw.effectiveSetup('/c', wt);
  assert.strictEqual(e.trusted, false);
  sw.trustSetup('/c', e.hash);
  assert.strictEqual(sw.effectiveSetup('/c', wt).trusted, true);
  fs.writeFileSync(path.join(wt, '.codingpt/setup.sh'), 'echo b\n');
  assert.strictEqual(sw.effectiveSetup('/c', wt).trusted, false, '내용이 바뀌면 다시 묻는다');
});
test('셋업 실행 — 실패 코드와 로그', { skip: process.platform === 'win32' }, async () => {
  const run = (script) => sw.runScript({ script, dir: home, rootAbs: home, name: 'n', branch: 'b', file: path.join(home, 's.sh'), logFile: path.join(home, 's.log') });
  assert.strictEqual((await run('echo hi $CODINGPT_BRANCH')).ok, true);
  assert.match(sw.tailFile(path.join(home, 's.log')).text, /hi b/);
  assert.strictEqual((await run('exit 3\necho no')).code, 3);
});
test('빠른 명령 — 저장·범위·검증', async () => {
  await assert.rejects(sw.handle('task.quick.save', { command: { label: '', command: 'x' } }), { code: 'BAD_PARAMS' });
  const { command } = await sw.handle('task.quick.save', { command: { label: 'a', command: 'ls', scope: { type: 'repo', cwd: 'work/a' } } });
  assert.strictEqual((await sw.handle('task.quick.list', { cwd: 'work/a' })).items.length, 1);
  assert.strictEqual((await sw.handle('task.quick.list', { cwd: 'work/b' })).items.length, 0);
  await sw.handle('task.quick.remove', { id: command.id });
  await assert.rejects(sw.handle('task.quick.run', { id: command.id, cwd: 'work/a' }), { code: 'QUICK_GONE' });
});
test('PR 번호 읽기', () => {
  assert.strictEqual(sw.prNumberOf('#12'), 12);
  assert.strictEqual(sw.prNumberOf('https://github.com/a/b/pull/7/files'), 7);
  assert.strictEqual(sw.prNumberOf('로그인'), null);
});
test('Linear — 연결은 로컬에서만, 틀린 키는 저장하지 않는다', async () => {
  let saved = null;
  linear._test.setStore({ get: async () => saved, set: async (k) => { saved = k; }, del: async () => { saved = null; } });
  const key = 'lin_api_' + 'a'.repeat(30);
  await assert.rejects(linear.handle('task.linear.connect', { key }, {}), { code: 'LINEAR_LOCAL_ONLY' });
  linear._test.setFetch(async () => ({ status: 401, ok: false, json: async () => ({}) }));
  await assert.rejects(linear.handle('task.linear.connect', { key }, { local: true }), { code: 'LINEAR_AUTH' });
  assert.strictEqual(saved, null);
  linear._test.setFetch(async () => ({ status: 200, ok: true, json: async () => ({ data: { viewer: { displayName: 'me' }, organization: { name: 'org' } } }) }));
  const s = await linear.handle('task.linear.connect', { key }, { local: true });
  assert.deepStrictEqual([s.connected, s.workspace, saved], [true, 'org', key]);
  assert.ok(!JSON.stringify(s).includes(key), '키는 응답에 없다');
  assert.strictEqual((await linear.handle('task.linear.disconnect', {}, { local: true })).connected, false);
  assert.strictEqual(saved, null);
  assert.deepStrictEqual(['backlog', 'started', 'completed'].map((type) => linear.statusOf({ type, name: 'X' })), ['todo', 'in_progress', 'done']);
});
