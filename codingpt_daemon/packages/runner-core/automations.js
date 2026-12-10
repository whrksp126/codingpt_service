/**
 * automations.js — 예약 자동화(auto.*). 보안 설계 정본 = docs/automation-computer-design.md.
 *
 * 저장소 하나 + 프롬프트 + 일정(cron). 때가 되면 에이전트를 새 작업 폴더(tasks.internalCreate)나 정한 폴더(orch.launchPrompted)에서
 *  시작하고 실행 기록을 남긴다. 권한 확인을 생략하는 인자는 붙이지 않는다 — 승인 요청은 평소처럼 사람에게 간다.
 * 모양은 참고 앱 automations(검사 명령 · 놓친 실행 유예 · 세션 이어쓰기 · 건너뜀 사유)를 따른다.
 */
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const runtime = require('./runtime');
const cron = require('./cron');
const store = require('./json-store');

const MAX_ITEMS = 50;
const RUNS_KEEP = 50;
const MAX_FAILS = 5;
const PROMPT_MAX = 30000;
const OUTPUT_MAX = 8000;
const RUN_MAX_MS = 12 * 3600 * 1000;
const AGENTS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
const LIVE = new Set(['starting', 'running']);
const FAIL_TEXT = { DAEMON_RESTARTED: 'PC 앱이 다시 시작되어 시작하지 못했습니다', TIMEOUT: '12시간이 지나 더 지켜보지 않습니다', AGENT_EXITED: '에이전트가 바로 끝났습니다', TERMINAL_CLOSED: '터미널이 닫혔습니다', START_FAILED: '시작하지 못했습니다' };

function coded(code, message) { return Object.assign(new Error(message), { code }); }
const noop = () => {};
let inj = { notify: noop, backFetch: null, deviceId: () => null, serverCaps: () => [], tasks: null, orch: null, probe: null, keys: null, read: null, chatInput: null, launchedState: null, absOf: null, now: Date.now, log: noop };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }
const enabled = () => process.env.CPT_AUTOMATIONS !== '0';
const now = () => inj.now();
const tasks = () => inj.tasks || require('./tasks');
const orch = () => inj.orch || require('./orch');
const rid = (p) => p + crypto.randomBytes(6).toString('hex');

// ── 저장 ─────────────────────────────────────────────────────────────────────
let mem = null; let runs = null;
const file = () => path.join(runtime.stateDir(), 'automations.json');
const runFile = () => path.join(runtime.stateDir(), 'automation-runs.json');
function load() {
  if (mem) return mem;
  mem = store.readJson(file(), { fallback: () => ({ v: 2, paused: false, items: [] }), validate: (v) => v && v.v === 2 && Array.isArray(v.items) });
  runs = store.readJson(runFile(), { fallback: () => [], validate: Array.isArray });
  for (const r of runs) if (r.status === 'starting') settle(r, 'failed', { code: 'DAEMON_RESTARTED' }, true);
  return mem;
}
function save() { store.writeJsonAtomic(file(), mem); }
function saveRuns() {
  const n = new Map();
  runs = runs.filter((r) => { const c = (n.get(r.automationId) || 0) + 1; n.set(r.automationId, c); return c <= RUNS_KEEP || LIVE.has(r.status); });
  store.writeJsonAtomic(runFile(), runs);
}
function changed(ids, reason) { try { inj.notify({ ids, reason }); } catch (_) { /* noop */ } try { require('./events').emit('activity.changed', { source: 'automations' }); } catch (_) { /* noop */ } }
function must(id) { const a = load().items.find((x) => x.id === id); if (!a) throw coded('NOT_FOUND', '자동화를 찾을 수 없습니다'); return a; }
const liveRun = (id) => runs.find((r) => r.automationId === id && LIVE.has(r.status)) || null;
const lite = (r) => { if (!r) return null; const { output, precheck, ...rest } = r; return { ...rest, hasOutput: !!output, precheckOk: precheck ? precheck.exitCode === 0 && !precheck.timedOut : null }; };
const view = (a) => ({ ...a, lastRun: lite(runs.find((r) => r.automationId === a.id)), live: !!liveRun(a.id) });

// ── 검증 ─────────────────────────────────────────────────────────────────────
function str(v, max, what, req) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (req && !s) throw coded('BAD_PARAMS', `${what} 이(가) 필요합니다`);
  if (Buffer.byteLength(s) > max) throw coded('BAD_PARAMS', `${what} 이(가) 너무 깁니다`);
  return s;
}
function normalize(d) {
  if (!d || typeof d !== 'object') throw coded('BAD_PARAMS', '내용이 올바르지 않습니다');
  const sch = d.schedule || {};
  const tz = cron.validTz(sch.tz) ? sch.tz : cron.systemTz();
  const expr = str(sch.cron, 200, '일정', true);
  cron.validate(expr, tz, { now: now() });
  if (d.agent === 'local') { const r = require('./local-llm').resolveAgent('local', d.model); d = { ...d, agent: r.agent, model: r.model }; }
  if (!AGENTS[d.agent]) throw coded('BAD_PARAMS', '쓸 수 없는 에이전트입니다');
  const model = d.model ? String(d.model) : null;
  if (model && !require('./agent-models').valid(model)) throw coded('BAD_PARAMS', '모델이 올바르지 않습니다');
  const repo = str(d.repo, 1000, '저장소', true);
  let abs; try { abs = absOf(repo); } catch (_) { throw coded('BAD_PARAMS', '저장소 폴더가 올바르지 않습니다'); }
  if (!require('fs').existsSync(abs)) throw coded('BAD_PARAMS', '저장소 폴더가 없습니다');
  const mode = d.mode === 'existing' ? 'existing' : 'new';
  let precheck = null;
  if (d.precheck && String(d.precheck.command || '').trim()) {
    precheck = { command: str(d.precheck.command, 4000, '검사 명령', true), timeoutSec: Math.max(5, Math.min(600, Number(d.precheck.timeoutSec) || 60)) };
  }
  const g = Number(d.graceMin);
  return {
    name: str(d.name, 200, '이름', true), prompt: str(d.prompt, PROMPT_MAX, '프롬프트', true), agent: d.agent, model,
    repo, workspaceId: d.workspaceId ? str(String(d.workspaceId), 200, 'workspaceId') : null, workspaceName: d.workspaceName ? str(String(d.workspaceName), 200, '이름') : path.basename(repo),
    mode, base: mode === 'new' ? str(d.base, 250, 'base') || null : null, setup: d.setup === 'skip' ? 'skip' : 'auto',
    reuse: mode === 'existing' && d.reuse === true, precheck, schedule: { cron: expr, tz },
    graceMin: Number.isFinite(g) && d.graceMin != null ? Math.max(0, Math.min(10080, Math.round(g))) : 720,
    computer: d.computer === true,
  };
}
const absOf = (rel) => (inj.absOf ? inj.absOf(rel) : require('./fs').safeResolve(rel || ''));
const nextOf = (a, from = now()) => cron.next(a.schedule.cron, from, a.schedule.tz);

// ── 실행 ─────────────────────────────────────────────────────────────────────
function newRun(a, trigger, scheduledFor) {
  const r = { id: rid('ar_'), automationId: a.id, name: a.name, agent: a.agent, trigger, scheduledFor, startedAt: now(), endedAt: null, status: 'starting', needsInput: false, error: null, note: null, mode: a.mode, cwd: null, tid: null, tsession: null, taskId: null, taskRunId: null, sawWork: false, precheck: null, output: null, computer: !!a.computer };
  runs.unshift(r);
  return r;
}
function settle(r, status, err, quiet) {
  r.status = status; r.endedAt = now(); r.needsInput = false;
  if (err) r.error = { code: err.code || 'ERROR', message: FAIL_TEXT[err.code] || String(err.message || '').slice(0, 300) };
  if (quiet) return;
  const a = mem.items.find((x) => x.id === r.automationId);
  if (a) {
    if (status === 'failed') a.fails = (a.fails || 0) + 1; else if (status === 'completed') a.fails = 0;
    if ((a.fails || 0) >= MAX_FAILS && a.enabled) { a.enabled = false; a.offReason = 'failures'; a.nextRunAt = null; push(a, 'auto_paused', '자동화를 껐습니다', '잇달아 5번 실패했습니다'); }
    else if (status === 'failed') push(a, 'auto_failed', '자동화가 실패했습니다', r.error ? r.error.message : '');
    save();
  }
  saveRuns(); changed([r.automationId], 'run');
}
async function push(a, kind, title, subtitle) {
  if (!inj.backFetch) return;
  const host = inj.deviceId();
  try { await inj.backFetch('POST', '/api/notifications', { source: 'agent', kind, title, subtitle, deeplink: `codingpt://auto/${a.id}?host=${host == null ? '' : host}` }); } catch (_) { /* 오프라인 */ }
}

const prechecks = new Map();   // runId → kill
function runPrecheck(r, pc, cwd) {
  return new Promise((resolve) => {
    const startedAt = now();
    const sh = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', pc.command]] : [process.env.SHELL || '/bin/zsh', ['-lc', pc.command]];
    const child = spawn(sh[0], sh[1], { cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; let timedOut = false; let done = false;
    const add = (b) => { out = (out + b).slice(-4096); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const kill = () => { try { if (process.platform === 'win32') child.kill(); else process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* 이미 끝남 */ } };
    const t = setTimeout(() => { timedOut = true; kill(); }, pc.timeoutSec * 1000);
    const end = (exitCode, error) => { if (done) return; done = true; clearTimeout(t); prechecks.delete(r.id); resolve({ command: pc.command, exitCode, timedOut, output: out, error: error || null, ms: now() - startedAt }); };
    prechecks.set(r.id, kill);
    child.on('error', (e) => end(null, e.message));
    child.on('close', (code) => end(code));
  });
}

async function fire(a, trigger, scheduledFor) {
  const r = newRun(a, trigger, scheduledFor);
  a.lastRunAt = r.startedAt; save(); saveRuns(); changed([a.id], 'run');
  run(a, r).catch((e) => { if (LIVE.has(r.status)) settle(r, 'failed', e); });
  return r;
}
const gone = (r) => r.status !== 'starting';   // 준비하는 사이 사람이 멈췄다
async function run(a, r) {
  const abs = absOf(a.repo);
  if (a.precheck) {
    r.precheck = await runPrecheck(r, a.precheck, abs);
    if (gone(r)) return;
    if (r.precheck.exitCode !== 0) { settle(r, 'skipped_precheck'); return; }
  }
  if (a.mode === 'new') {
    const { task } = await tasks().internalCreate({
      repo: a.repo, base: a.base || null, title: a.name, prompt: a.prompt, workspaceId: a.workspaceId, setup: a.setup,
      agents: [{ id: a.agent, count: 1, model: a.model }], opId: `auto-${r.id}`,
    }, { kind: 'automation', automationId: a.id, firingId: r.id, depth: 1 });
    r.taskId = task.id; r.taskRunId = task.runs[0].id;
    if (gone(r)) { saveRuns(); return; }
  } else {
    const last = a.reuse ? runs.find((x) => x.automationId === a.id && x.id !== r.id && x.tsession && x.cwd === a.repo) : null;
    let pr = null;
    if (last) { try { pr = await inj.probe({ tsession: last.tsession }); } catch (_) { pr = null; } }
    if (pr && pr.exists && pr.shell === false && (pr.agentState === 'idle' || pr.agentState === 'needsInput') && last.agent === a.agent) {
      await inj.chatInput({ cwd: last.cwd, tid: last.tid, text: a.prompt, submit: true });
      Object.assign(r, { cwd: last.cwd, tid: last.tid, tsession: last.tsession, note: 'reused' });
    } else {
      const t = await orch().launchPrompted({ cwd: a.repo, agent: a.agent, model: a.model, prompt: a.prompt, name: a.name });
      Object.assign(r, { cwd: a.repo, tid: t.tid, tsession: t.tsession });
    }
    r.launchedAt = now();
  }
  if (gone(r)) { saveRuns(); return; }
  r.status = 'running'; saveRuns(); changed([a.id], 'run');
}

// ── 지켜보기 ─────────────────────────────────────────────────────────────────
async function capture(r) {
  if (!inj.read || r.tid == null) return;
  try { r.output = String(await inj.read({ cwd: r.cwd, tid: r.tid, lines: 200 })).replace(/\n{3,}/g, '\n\n').trim().slice(-OUTPUT_MAX) || null; } catch (_) { /* 닫힌 터미널 */ }
}
async function finish(r, status, err) { await capture(r); if (LIVE.has(r.status)) settle(r, status, err); }
async function watch(r) {
  if (now() - r.startedAt > RUN_MAX_MS) return finish(r, 'stopped', { code: 'TIMEOUT' });
  let st = null;
  if (r.taskId) {
    let t = null;
    try { t = (await tasks().handle('task.get', { id: r.taskId, taskId: r.taskId })).task; } catch (e) { if (/NOT_FOUND/.test(e.code || '')) return finish(r, 'stopped'); return undefined; }
    const x = t.runs.find((y) => y.id === r.taskRunId) || t.runs[0];
    if (!x) return undefined;
    const before = JSON.stringify([r.cwd, r.tid, r.tsession]);
    Object.assign(r, { cwd: x.cwd, tid: x.tid, tsession: x.tsession });
    if (JSON.stringify([r.cwd, r.tid, r.tsession]) !== before) { saveRuns(); changed([r.automationId], 'run'); }
    if (x.state === 'failed') return finish(r, 'failed', x.error || { code: 'START_FAILED' });
    if (x.state === 'review_ready' || x.state === 'merging' || x.state === 'merged') return finish(r, 'completed');
    if (x.state === 'discarded' || t.state !== 'open') return finish(r, 'stopped');
    if (x.state === 'running' && !x.terminalAlive) return finish(r, 'stopped', { code: 'TERMINAL_CLOSED' });
    if (x.tsession) { try { st = (await inj.probe({ tsession: x.tsession }) || {}).agentState; } catch (_) { st = null; } }
  } else {
    let p = null;
    try { p = await inj.probe({ tsession: r.tsession }); } catch (_) { p = null; }
    if (!p) return undefined;
    if (!p.exists) return finish(r, 'stopped', { code: 'TERMINAL_CLOSED' });
    const age = now() - (r.launchedAt || r.startedAt);
    st = p.agentState;
    if (st === 'working') r.sawWork = true;
    if (p.shell === true && age > 20000) return finish(r, r.sawWork || age > 120000 ? 'completed' : 'failed', r.sawWork || age > 120000 ? null : { code: 'AGENT_EXITED' });
    if (st === 'idle' && (r.sawWork || age > 90000)) return finish(r, 'completed');
  }
  const need = st === 'needsInput' || st === 'permission';
  if (need !== r.needsInput) { r.needsInput = need; saveRuns(); changed([r.automationId], 'run'); }
  return undefined;
}
let busy = false; let timer = null;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    load();
    const caps = inj.serverCaps() || [];
    const off = mem.paused || (caps.length && !caps.includes('auto.v1'));
    for (const a of [...mem.items]) {
      if (!a.enabled || off) continue;
      if (a.nextRunAt == null) { a.nextRunAt = nextOf(a); save(); }
      if (a.nextRunAt == null || a.nextRunAt > now()) continue;
      const due = a.nextRunAt;
      a.nextRunAt = nextOf(a); save();
      if (now() - due > a.graceMin * 60000 + 60000) { settle(newRun(a, 'scheduled', due), 'skipped_missed'); continue; }
      if (liveRun(a.id)) { settle(newRun(a, 'scheduled', due), 'skipped_busy'); continue; }
      await fire(a, 'scheduled', due);
    }
    for (const r of runs.filter((x) => x.status === 'running')) { try { await watch(r); } catch (e) { inj.log('[auto] watch ' + (e && e.message)); } }
  } finally { busy = false; }
}
function activeReasons() { return runs ? runs.filter((r) => LIVE.has(r.status)).map((r) => `automation:${r.automationId}`) : []; }
/** 이 터미널이 지금 도는 자동화 실행의 것인가 — Computer Use·AUTO_LOOP 판정. 터미널이 만들어지는 중인 작업도 origin 으로 잡는다. */
function runOfTsession(ts) {
  if (!ts || !enabled()) return null;
  load();
  const r = runs.find((x) => x.tsession === ts && LIVE.has(x.status));
  if (r) return r;
  const inh = heirs.get(ts) && runs.find((x) => x.id === heirs.get(ts) && LIVE.has(x.status));
  if (inh) return inh;
  let hit = null;
  try { hit = tasks().findRunByTsession(ts); } catch (_) { hit = null; }
  const o = hit && hit.task.origin;
  if (o && o.kind === 'automation') return runs.find((x) => x.id === o.firingId && LIVE.has(x.status)) || null;
  return null;
}

const heirs = new Map();   // 자동화 에이전트가 연 터미널 → 실행 id
function inherit(child, parent) { const r = runOfTsession(parent); if (r && child) { heirs.set(child, r.id); while (heirs.size > 200) heirs.delete(heirs.keys().next().value); } }
/** 좌표 없는 호출자용 — 도는 실행 중 가장 조인 것(Computer Use 가 꺼진 것 먼저). */
function strictestLive() { if (!enabled()) return null; load(); const live = runs.filter((x) => LIVE.has(x.status)); return live.find((x) => !x.computer) || live[0] || null; }

// ── RPC ──────────────────────────────────────────────────────────────────────
const HANDLERS = {
  'auto.list': () => { load(); return { items: mem.items.map(view), paused: mem.paused, tz: cron.systemTz() }; },
  'auto.get': (p) => { const a = must(p.id); return { automation: view(a), runs: runs.filter((r) => r.automationId === a.id).map(lite) }; },
  'auto.validate': (p) => { const tz = cron.validTz(p.tz) ? p.tz : cron.systemTz(); const c = cron.validate(String(p.cron || ''), tz, { now: now() }); return { next: cron.nextN(c.parsed, now(), tz, 3), tz }; },
  'auto.create': async (p, meta) => {
    load();
    const opId = typeof p.opId === 'string' ? p.opId.slice(0, 80) : null;
    const prev = opId && mem.items.find((a) => a.opId === opId);
    if (prev) return { automation: view(prev), replay: true };
    if (mem.items.length >= MAX_ITEMS) throw coded('LIMIT', '자동화는 50개까지 만들 수 있습니다');
    const d = normalize(p.draft);
    const by = meta && meta.createdBy ? meta.createdBy : { kind: 'user' };
    const a = { id: rid('a_'), opId, ...d, enabled: (p.draft || {}).enabled !== false, offReason: null, fails: 0, createdBy: by, createdAt: now(), updatedAt: now(), lastRunAt: null, nextRunAt: null };
    // 예약 실행에서의 Computer Use 는 사람만 켠다 — 에이전트가 만들 때 스스로 열지 못하게.
    if (by.kind === 'agent') a.computer = false;
    if (a.enabled) a.nextRunAt = nextOf(a);
    mem.items.unshift(a); save(); changed([a.id], 'created');
    if (by.kind === 'agent') push(a, 'auto_created', '에이전트가 자동화를 만들었습니다', a.name);
    return { automation: view(a) };
  },
  'auto.update': (p, meta) => {
    const a = must(p.id);
    const patch = p.patch && typeof p.patch === 'object' ? p.patch : {};
    const d = normalize({ ...a, ...patch, schedule: { ...a.schedule, ...(patch.schedule || {}) } });
    if (meta && meta.via === 'cli') d.computer = a.computer && d.prompt === a.prompt && d.repo === a.repo;
    Object.assign(a, d, { updatedAt: now() });
    if (a.enabled) a.nextRunAt = nextOf(a);
    save(); changed([a.id], 'updated');
    return { automation: view(a) };
  },
  'auto.remove': (p) => {
    const a = must(p.id);
    if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '지울지 확인이 필요합니다');
    mem.items = mem.items.filter((x) => x !== a); save();
    runs = runs.filter((r) => r.automationId !== a.id || LIVE.has(r.status)); saveRuns();
    changed([a.id], 'removed'); return { ok: true };
  },
  'auto.pause': (p) => { const a = must(p.id); a.enabled = false; a.offReason = null; a.nextRunAt = null; save(); changed([a.id], 'paused'); return { automation: view(a) }; },
  'auto.resume': (p) => { const a = must(p.id); a.enabled = true; a.offReason = null; a.fails = 0; a.nextRunAt = nextOf(a); save(); changed([a.id], 'resumed'); return { automation: view(a) }; },
  'auto.pauseAll': (p) => { load(); mem.paused = p.paused === true; if (!mem.paused) for (const a of mem.items) if (a.enabled) a.nextRunAt = nextOf(a); save(); changed([], 'pauseAll'); return { paused: mem.paused }; },
  'auto.runNow': async (p) => {
    const a = must(p.id);
    if (mem.paused) throw coded('AUTO_PAUSED', '모든 자동화가 멈춰 있습니다');
    if (liveRun(a.id)) throw coded('BUSY', '이미 실행 중입니다');
    return { run: lite(await fire(a, 'manual', now())) };
  },
  'auto.runs': (p) => {
    load();
    const all = p.id ? runs.filter((r) => r.automationId === p.id) : [...runs].sort((x, y) => y.startedAt - x.startedAt);
    const lim = Math.max(1, Math.min(200, Number(p.limit) || 50));
    return { runs: all.slice(0, lim).map(lite), total: all.length };
  },
  'auto.run': (p) => { load(); const r = runs.find((x) => x.id === p.runId); if (!r) throw coded('NOT_FOUND', '실행 기록을 찾을 수 없습니다'); return { run: r }; },
  'auto.stop': async (p) => {
    load();
    const r = runs.find((x) => x.id === p.runId);
    if (!r) throw coded('NOT_FOUND', '실행 기록을 찾을 수 없습니다');
    if (!LIVE.has(r.status)) return { run: lite(r) };
    const k = prechecks.get(r.id); if (k) k();
    if (r.tid != null && inj.keys) { try { await inj.keys({ cwd: r.cwd, tid: r.tid, keys: ['C-c'] }); await new Promise((f) => setTimeout(f, 300)); await inj.keys({ cwd: r.cwd, tid: r.tid, keys: ['C-c'] }); } catch (_) { /* 닫힌 터미널 */ } }
    await finish(r, 'stopped');
    return { run: lite(r) };
  },
};
async function rpc(method, params, meta) {
  const fn = HANDLERS[method];
  if (!fn) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  load();
  return fn(params && typeof params === 'object' ? params : {}, meta || {});
}
function start() {
  if (!enabled() || timer) return;
  load(); saveRuns();
  timer = setInterval(() => { tick().catch(noop); }, 15000); if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }
module.exports = { configure, start, stop, tick, activeReasons, runOfTsession, inherit, strictestLive, HANDLERS, _reset() { mem = null; runs = null; } };
Object.defineProperty(module.exports, 'handle', { enumerable: true, get() { return enabled() ? rpc : undefined; } });
