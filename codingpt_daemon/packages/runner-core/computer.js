/**
 * computer.js — Computer Use(computer.*): CodingPT 터미널의 에이전트가 이 Mac 의 앱을 조작한다. 보안 설계 정본 = docs/automation-computer-design.md §2.
 *
 *  사람(PC·폰):  computer.status / set / stop / resume / permission / apps
 *  에이전트(CLI): computer.act {method, params} · computer.info — 켜기·풀기는 없다(스스로 켜기 금지).
 * 실제 조작은 별도 앱 "CodingPT Computer Use"(참고 앱 네이티브 헬퍼, MIT)가 한다 — 손쉬운 사용·화면 기록 권한은 그 앱만 갖는다.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const runtime = require('./runtime');
const store = require('./json-store');
const tree = require('./computer-tree');

const PROTOCOL = 1;
const IDLE_MS = 5 * 60 * 1000;
const CALL_MS = 60 * 1000;
const SHOT_KEEP_MS = 3600 * 1000;
const LOG_KEEP = 100;
const ACTIONS = new Set(['click', 'performSecondaryAction', 'setValue', 'typeText', 'pressKey', 'hotkey', 'pasteText', 'scroll', 'drag']);
const READS = new Set(['listApps', 'listWindows', 'getAppState', 'handshake']);
const PARAM_KEYS = { app: 's', windowId: 'n', windowIndex: 'n', elementIndex: 'n', fromElementIndex: 'n', toElementIndex: 'n', x: 'n', y: 'n', fromX: 'n', fromY: 'n', toX: 'n', toY: 'n', clickCount: 'n', pages: 'n', text: 's', value: 's', key: 's', modifiers: 's', mouseButton: 's', direction: 's', action: 's', noScreenshot: 'b', restoreWindow: 'b' };
//  헬퍼의 BlockedApps.swift 와 같은 목록 — 양쪽에서 막는다.
const BLOCKED = new Set(['com.1password.1password', 'com.1password.safari', 'com.bitwarden.desktop', 'com.dashlane.dashlanephonefinal', 'com.lastpass.lastpass', 'com.nordsec.nordpass', 'me.proton.pass.electron', 'me.proton.pass.catalyst',
  'org.keepassxc.keepassxc', 'com.apple.keychainaccess', 'com.apple.passwords', 'com.apple.systempreferences', 'com.apple.securityagent', 'com.apple.loginwindow', 'com.apple.localauthentication.uiagent',
  'com.apple.usernotificationcenter', 'com.apple.accessibility.universalaccessauthwarn', 'com.apple.coreservices.uiagent',
  'com.apple.terminal', 'com.googlecode.iterm2', 'com.mitchellh.ghostty', 'net.kovidgoyal.kitty', 'org.alacritty', 'co.zeit.hyper', 'com.github.wez.wezterm', 'com.cmuxterm.app']);
const BLOCKED_PREFIX = ['com.ghmate.codingpt', 'dev.warp.', 'com.agilebits.onepassword'];
const isBlocked = (id) => { const s = String(id || '').toLowerCase(); return BLOCKED.has(s) || BLOCKED_PREFIX.some((p) => s.startsWith(p)); };

function coded(code, message) { return Object.assign(new Error(message), { code }); }
let inj = { notify: () => {}, automationOf: () => null, serverCaps: () => [], helperApp: null, transport: null, log: () => {} };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }

// ── 설정 ─────────────────────────────────────────────────────────────────────
let st = null;
/** 예약 실행이 쓸 수 있는 앱 범위 — 'all'(기본: 막힌 앱 빼고 전부) | 'list'(고른 앱만). */
const scopeOf = (v) => (v && v.appScope === 'list' ? 'list' : 'all');
const file = () => path.join(runtime.stateDir(), 'computer-use.json');
function load() {
  if (!st) st = store.readJson(file(), { fallback: () => ({ enabled: false, stopped: false, apps: [], log: [] }), validate: (v) => v && Array.isArray(v.apps) && Array.isArray(v.log) });
  return st;
}
function save(reason) { store.writeJsonAtomic(file(), st); try { inj.notify({ reason: reason || 'updated' }); } catch (_) { /* noop */ } }

function helperApp() {
  if (inj.helperApp) return inj.helperApp;
  //  번들: <resources>/daemon/app/node_modules/@codingpt/runner-core/ → <resources>/daemon/. 개발: codingpt_pc/src-tauri/resources/daemon.
  const name = 'CodingPT Computer Use.app';
  const cands = [path.join(path.dirname(process.execPath), name)];
  let d = __dirname;
  for (let i = 0; i < 6; i++) { cands.push(path.join(d, name)); d = path.dirname(d); }
  return cands.find((p) => fs.existsSync(path.join(p, 'Contents', 'MacOS', 'cpt-computer-use'))) || null;
}
function supported() {
  return process.platform === 'darwin' && parseInt(os.release(), 10) >= 23 && !process.env.CODINGPT_CLOUD && process.env.CPT_COMPUTER !== '0' && !!(inj.transport || helperApp());
}

// ── 헬퍼 ─────────────────────────────────────────────────────────────────────
let h = null;          // {sock, dir, token, pid, pending:Map, buf}
let starting = null;
let idleTimer = null;
let busySince = 0; let active = null;   // 지금 쓰는 곳 {app, ts, at}
let seq = 1;
let epoch = 0;         // 멈춤 세대 — 시작하던 헬퍼가 멈춤 뒤에 살아나지 않게

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function startHelper() {
  const app = helperApp();
  if (!app) throw coded('COMPUTER_UNSUPPORTED', '이 PC 앱에는 Computer Use 헬퍼가 없습니다(PC 앱 업데이트 필요)');
  const mine = epoch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-cu-'));
  fs.chmodSync(dir, 0o700);
  const sockPath = path.join(dir, 'p.sock'); const tokenFile = path.join(dir, 'token');
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  //  LaunchServices 로 띄운다 — 데몬의 자식이면 권한이 이 앱이 아니라 CodingPT 에 물린다.
  const p = spawn('/usr/bin/open', ['-n', '-g', '-j', app, '--args', '--agent', sockPath, '--token-file', tokenFile], { stdio: 'ignore' });
  p.on('error', () => {});
  const until = Date.now() + 10000;
  let sock = null;
  while (Date.now() < until && mine === epoch) {
    if (fs.existsSync(sockPath)) {
      sock = await new Promise((res) => { const s = net.createConnection(sockPath); s.once('connect', () => res(s)); s.once('error', () => { s.destroy(); res(null); }); });
      if (sock) break;
    }
    await wait(80);
  }
  fs.rmSync(tokenFile, { force: true });
  if (!sock || mine !== epoch) { if (sock) sock.destroy(); fs.rmSync(dir, { recursive: true, force: true }); throw mine !== epoch ? stoppedErr() : coded('COMPUTER_HELPER', 'Computer Use 헬퍼가 시작되지 않았습니다'); }
  const x = { sock, dir, token, pid: null, pending: new Map(), buf: '' };
  sock.setEncoding('utf8');
  sock.on('data', (c) => {
    x.buf += c;
    let i;
    while ((i = x.buf.indexOf('\n')) >= 0) {
      const line = x.buf.slice(0, i); x.buf = x.buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch (_) { continue; }
      const q = x.pending.get(m.id);
      if (!q) continue;
      x.pending.delete(m.id); clearTimeout(q.t);
      if (m.ok) q.res(m.result); else q.rej(coded((m.error && m.error.code) || 'COMPUTER_HELPER', (m.error && m.error.message) || '실패했습니다'));
    }
  });
  const closed = () => {
    if (x.closed) return; x.closed = true;
    let byKey = false; try { byKey = fs.existsSync(path.join(dir, 'stopped')); } catch (_) { /* noop */ }
    fs.rmSync(dir, { recursive: true, force: true });
    if (h === x) h = null;
    if (byKey) markStopped('hotkey');
    for (const q of x.pending.values()) { clearTimeout(q.t); q.rej(load().stopped || !load().enabled ? stoppedErr() : coded('COMPUTER_HELPER', 'Computer Use 헬퍼가 끝났습니다')); }
    x.pending.clear();
  };
  sock.on('close', closed); sock.on('error', closed);
  h = x;
  const hs = await send(x, 'handshake', {});
  if (hs.protocolVersion !== PROTOCOL) { kill(x); throw coded('COMPUTER_HELPER', 'Computer Use 헬퍼의 버전이 맞지 않습니다'); }
  x.pid = Number(hs.pid) || null; x.caps = hs;
  return x;
}
function send(x, method, params) {
  return new Promise((res, rej) => {
    const id = seq++;
    const t = setTimeout(() => { x.pending.delete(id); kill(x); rej(coded('action_timeout', '앱이 응답하지 않습니다')); }, CALL_MS);
    x.pending.set(id, { res, rej, t });
    x.sock.write(JSON.stringify({ id, method, params, token: x.token }) + '\n');
  });
}
function kill(x) {
  if (!x) return;
  try { x.sock.write(JSON.stringify({ id: 0, method: 'terminate', params: {}, token: x.token }) + '\n'); } catch (_) { /* 끊김 */ }
  if (x.pid) { try { process.kill(x.pid, 'SIGKILL'); } catch (_) { /* 이미 끝남 */ } }
  try { x.sock.destroy(); } catch (_) { /* noop */ }
  if (h === x) h = null;
}
async function helper() {
  if (h && !h.closed) return h;
  if (!starting) starting = startHelper().finally(() => { starting = null; });
  return starting;
}
async function call(method, params) {
  if (inj.transport) return inj.transport(method, params);
  if (idleTimer) clearTimeout(idleTimer);
  try { return await send(await helper(), method, params); } finally {
    idleTimer = setTimeout(() => { kill(h); active = null; save('idle'); }, IDLE_MS); if (idleTimer.unref) idleTimer.unref();
  }
}
const stoppedErr = () => coded(load().enabled ? 'COMPUTER_STOPPED' : 'COMPUTER_OFF', load().enabled ? '사용자가 Computer Use 를 멈췄습니다. 다시 시도하지 말고 사용자에게 알리세요' : 'Computer Use 가 꺼져 있습니다. 사용자에게 CodingPT 설정 > Computer Use 에서 켜 달라고 하세요');
function halt() { epoch += 1; kill(h); active = null; busySince = 0; }
function markStopped(by) { load(); halt(); st.stopped = true; st.stoppedBy = by; st.stoppedAt = Date.now(); save('stopped'); }

// ── 권한 ─────────────────────────────────────────────────────────────────────
let perm = { at: 0, v: null, p: null };
async function permissions(force) {
  if (!force && perm.v && (Date.now() - perm.at < 5000)) return perm.v;
  if (perm.p) return perm.p;
  const app = helperApp();
  if (!app) return { accessibility: 'unknown', screenshots: 'unknown' };
  perm.p = (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-cup-'));
    const out = path.join(dir, 's.json');
    try {
      spawn('/usr/bin/open', ['-n', '-g', '-j', app, '--args', '--permission-status-file', out], { stdio: 'ignore' }).on('error', () => {});
      for (let i = 0; i < 60; i++) { await wait(100); if (fs.existsSync(out)) { try { const j = JSON.parse(fs.readFileSync(out, 'utf8')); return { accessibility: j.accessibility, screenshots: j.screenshots }; } catch (_) { /* 쓰는 중 */ } } }
      return { accessibility: 'unknown', screenshots: 'unknown' };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  })().then((v) => { perm = { at: Date.now(), v, p: null }; return v; }, (e) => { perm.p = null; throw e; });
  return perm.p;
}
function openPermission(id) {
  const app = helperApp();
  if (!app) throw coded('COMPUTER_UNSUPPORTED', 'Computer Use 헬퍼가 없습니다');
  spawn('/usr/bin/open', ['-n', app, '--args', ...(id === 'accessibility' || id === 'screenshots' ? ['--permission', id] : ['--permissions'])], { stdio: 'ignore' }).on('error', () => {});
  perm.at = 0;
}

// ── 에이전트 명령 ────────────────────────────────────────────────────────────
function cleanParams(p) {
  const out = {};
  for (const [k, t] of Object.entries(PARAM_KEYS)) {
    const v = p[k];
    if (v == null) continue;
    if (t === 'n') { const n = Number(v); if (!Number.isFinite(n)) throw coded('invalid_argument', `${k} 는 숫자입니다`); out[k] = n; } else if (t === 'b') out[k] = v === true;
    else { if (typeof v !== 'string' || v.length > 100000) throw coded('invalid_argument', `${k} 가 올바르지 않습니다`); out[k] = v; }
  }
  return out;
}
async function appOf(q) {
  const { apps } = await call('listApps', {});
  const s = String(q || '').trim(); const low = s.toLowerCase();
  const pid = /^pid:(\d+)$/.exec(low);
  const hit = pid ? apps.find((a) => a.pid === Number(pid[1])) : apps.find((a) => (a.bundleId || '').toLowerCase() === low) || apps.find((a) => (a.name || '').toLowerCase() === low);
  if (!hit) throw coded('app_not_found', `'${s}' 앱을 찾지 못했습니다(list-apps 로 확인)`);
  if (!hit.bundleId || isBlocked(hit.bundleId)) throw coded('app_blocked', `'${hit.name}' 은 조작할 수 없는 앱입니다`);
  return hit;
}
/** 예약 실행의 터미널이면 그 자동화가 켰고 앱이 목록에 있을 때만. */
function checkUnattended(ts, bundleId) {
  const run = inj.automationOf(ts);
  if (!run) return;
  if (!run.computer) throw coded('COMPUTER_UNATTENDED', '이 자동화에는 Computer Use 가 켜져 있지 않습니다');
  //  고른 앱만(appScope 'list') 일 때만 목록을 본다. 기본은 모든 앱(언제나 막히는 앱은 isBlocked 가 따로 막는다).
  if (bundleId && scopeOf(load()) === 'list' && !load().apps.some((a) => a.id.toLowerCase() === String(bundleId).toLowerCase())) throw coded('COMPUTER_UNATTENDED', '이 앱은 예약 실행에서 쓸 앱 목록에 없습니다');
}
function shotFile(b64) {
  const dir = path.join(os.tmpdir(), 'cpt-computer-shots');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cut = Date.now() - SHOT_KEEP_MS;
  for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); try { if (fs.statSync(p).mtimeMs < cut) fs.unlinkSync(p); } catch (_) { /* noop */ } }
  const p = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
  fs.writeFileSync(p, Buffer.from(b64, 'base64'), { mode: 0o600 });
  return p;
}
const bases = new Map();   // `${ts} ${pid}` → {win, text, at}
function shape(r, ts, opts, isAction) {
  if (!r || !r.snapshot) return r;
  const s = r.snapshot;
  const key = `${ts} ${s.app.pid}`;
  const prev = bases.get(key);
  bases.delete(key);
  bases.set(key, { win: s.window && s.window.id, text: s.treeText, at: Date.now() });
  while (bases.size > 32) bases.delete(bases.keys().next().value);
  if (isAction && !opts.fullTree && prev && prev.win === (s.window && s.window.id) && Date.now() - prev.at < 120000) {
    const d = tree.diff(prev.text, s.treeText);
    if (d) { s.treeText = d.text; s.treeDiff = { changed: d.changed, removed: d.removed }; }
  } else if (opts.query || opts.maxElements) s.treeText = tree.narrow(s.treeText, opts);
  if (r.screenshot && r.screenshot.data) { const { data, ...rest } = r.screenshot; r.screenshot = { ...rest, path: shotFile(data) }; }
  return r;
}
async function act(p, meta) {
  load();
  if (!st.enabled || st.stopped) throw stoppedErr();
  if (st.enabled && (inj.serverCaps() || []).length && !inj.serverCaps().includes('computer.v1')) throw coded('COMPUTER_OFF', '이 서버에서 Computer Use 가 꺼져 있습니다');
  const method = String(p.method || '');
  if (!ACTIONS.has(method) && !READS.has(method)) throw coded('invalid_argument', '알 수 없는 동작입니다: ' + method);
  const ts = meta.tsession || '';
  const params = cleanParams(p.params || {});
  checkUnattended(ts, null);
  if (method === 'handshake') return call('handshake', {});
  if (method === 'listApps') {
    const r = await call('listApps', {});
    return { apps: r.apps.filter((a) => a.bundleId && !isBlocked(a.bundleId)) };
  }
  const app = await appOf(params.app);
  checkUnattended(ts, app.bundleId);
  params.app = 'pid:' + app.pid;   // 확인한 그 프로세스로 고정한다
  params.session = ts || 'chat';
  const rec = { at: Date.now(), app: app.name, id: app.bundleId, method, ts, ok: true };
  active = { app: app.name, ts, at: rec.at };
  if (!busySince) { busySince = rec.at; save('active'); }
  try {
    const r = shape(await call(method, params), ts, p.opts || {}, ACTIONS.has(method));
    return r;
  } catch (e) { rec.ok = false; rec.code = e.code || null; throw e; } finally {
    st.log.unshift(rec); st.log.length = Math.min(st.log.length, LOG_KEEP);
    try { store.writeJsonAtomic(file(), st); } catch (_) { /* 기록 실패가 동작을 막지 않는다 */ }
    if (ACTIONS.has(method)) pulse();
  }
}
let pulseAt = 0;
function pulse() { if (Date.now() - pulseAt > 2000) { pulseAt = Date.now(); try { inj.notify({ reason: 'active' }); } catch (_) { /* noop */ } } }
function activeNow() {
  if (active && Date.now() - active.at > 60000) { active = null; busySince = 0; }
  return active;
}

// ── RPC ──────────────────────────────────────────────────────────────────────
async function status(p) {
  load();
  return { enabled: st.enabled, stopped: st.stopped, stoppedBy: st.stoppedBy || null, appScope: scopeOf(st), apps: st.apps, log: st.log.slice(0, p && p.log ? 100 : 10), active: activeNow(), running: !!h, permissions: p && p.permissions ? await permissions(p.force) : (perm.v || null) };
}
const HANDLERS = {
  'computer.status': (p) => status(p),
  'computer.set': async (p) => {
    load();
    if (typeof p.enabled === 'boolean') {
      if (p.enabled && !st.enabled && p.confirm !== true) throw coded('CONFIRM_REQUIRED', '켤지 확인이 필요합니다');
      st.enabled = p.enabled; st.stopped = false; st.stoppedBy = null;
      if (!p.enabled) halt();
    }
    if (p.appScope === 'all' || p.appScope === 'list') st.appScope = p.appScope;
    if (Array.isArray(p.apps)) st.apps = p.apps.filter((a) => a && typeof a.id === 'string' && a.id && !isBlocked(a.id)).slice(0, 100).map((a) => ({ id: a.id.slice(0, 200), name: String(a.name || a.id).slice(0, 200) }));
    save('set'); return status({});
  },
  'computer.stop': () => { markStopped('user'); return status({}); },
  'computer.resume': () => { load(); st.stopped = false; st.stoppedBy = null; save('resumed'); return status({}); },
  'computer.permission': (p) => { openPermission(p.id); return { ok: true }; },
  // 고를 앱 목록 — 이름과 번들 id 만. 조작 헬퍼 없이(꺼져 있어도) 고를 수 있게 설치된 앱 폴더를 읽는다.
  'computer.apps': async () => ({ apps: await installedApps() }),
  'computer.info': async (_, meta) => { load(); const a = meta.tsession ? inj.automationOf(meta.tsession) : null; return { enabled: st.enabled, stopped: st.stopped, unattended: !!a, permissions: await permissions(true) }; },
  'computer.act': act,
};
const AGENT_OK = new Set(['computer.act', 'computer.info']);
let appCache = null;
async function installedApps() {
  if (appCache && Date.now() - appCache.at < 60000) return appCache.v;
  const out = new Map();
  const { execFile } = require('child_process');
  const run = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 8000, maxBuffer: 4e6 }, (e, o) => res(e ? '' : o)));
  const dirs = ['/Applications', '/Applications/Utilities', '/System/Applications', path.join(os.homedir(), 'Applications')];
  const apps = [];
  for (const d of dirs) { try { for (const f of await fs.promises.readdir(d)) if (f.endsWith('.app')) apps.push(path.join(d, f)); } catch (_) { /* 없는 폴더 */ } }
  for (let i = 0; i < apps.length; i += 40) {
    const part = apps.slice(i, i + 40);
    const ids = await Promise.all(part.map((a) => run('/usr/bin/defaults', ['read', path.join(a, 'Contents', 'Info'), 'CFBundleIdentifier'])));
    part.forEach((a, k) => { const id = ids[k].trim(); if (id && !isBlocked(id)) out.set(id, { id, name: path.basename(a, '.app') }); });
  }
  const v = [...out.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  appCache = { at: Date.now(), v };
  return v;
}
async function rpc(method, params, meta) {
  const m = meta || {};
  const fn = HANDLERS[method];
  if (!fn) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  //  에이전트(cli)는 쓰기만, 사람(local·relay)은 켜고 끄기만. 원격으로 앱을 조작하는 길은 없다.
  if (AGENT_OK.has(method) !== (m.via === 'cli')) throw coded('FORBIDDEN', m.via === 'cli' ? 'Computer Use 설정은 사용자만 바꿀 수 있습니다' : '이 명령은 이 PC 의 터미널에서만 쓸 수 있습니다');
  return fn(params && typeof params === 'object' ? params : {}, m);
}
function stop() { halt(); }
module.exports = { configure, stop, isBlocked, _reset() { st = null; h = null; active = null; bases.clear(); } };
Object.defineProperty(module.exports, 'handle', { enumerable: true, get() { return supported() ? rpc : undefined; } });
