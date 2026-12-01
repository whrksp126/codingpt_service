/**
 * accounts — 에이전트 계정 전환(묶음 F-13). claude · codex 를 이 PC 에서 여러 계정으로 쓴다.
 *
 * 원칙: **자격증명은 읽지도 옮기지도 않는다.** 계정 하나 = CLI 가 스스로 로그인하는 설정 폴더 하나다.
 *  · 기본 계정 = 사용자의 ~/.claude · ~/.codex 그대로(아무 환경변수도 주지 않는다).
 *  · 더한 계정 = `<stateDir>/accounts/<agent>/<id>/` 를 CLAUDE_CONFIG_DIR / CODEX_HOME 으로 준다. 로그인은 그 PC 의
 *    터미널에서 CLI 가 직접 하고, 토큰은 CLI 가 자기 자리(키체인·그 폴더)에 둔다. 우리는 열지 않는다.
 *  · 대화 기록·설정·스킬은 원본 폴더로 **링크**만 건다(SHARED). 토큰이 드는 파일(.credentials.json · auth.json ·
 *    .claude.json)은 목록에 없다 — 사용자 범위 MCP 서버(.claude.json)는 그래서 따라오지 않는다.
 *  · 누구로 로그인됐는지는 CLI 의 상태 명령(`claude auth status --json` · `codex login status`)에만 묻는다.
 *
 * 고른 계정은 `<stateDir>/accounts/<agent>.dir` 한 줄에 적히고, 셸 래퍼(shim.js)가 실행할 때마다 읽는다 → 전환은
 *  **새로 시작하는 에이전트부터**. 채팅·헤드리스는 envFor() 를 쓴다. 이미 도는 것은 시작할 때의 계정 그대로다.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const runtime = require('./runtime');
const jsonStore = require('./json-store');

const coded = (code, message) => Object.assign(new Error(message), { code });
const SPEC = {
  claude: {
    name: 'Claude', env: 'CLAUDE_CONFIG_DIR', home: () => runtime.claudeHome(),
    ensure: ['projects'],
    shared: ['projects', 'sessions', 'todos', 'tasks', 'plans', 'file-history', 'commands', 'agents', 'skills', 'plugins', 'hooks', 'rules', 'output-styles', 'workflows', 'settings.json', 'CLAUDE.md', 'keybindings.json', 'history.jsonl'],
    login: () => 'claude auth login', logout: ['auth', 'logout'], status: ['auth', 'status', '--json'],
  },
  codex: {
    name: 'Codex', env: 'CODEX_HOME', home: () => runtime.codexHome(),
    ensure: ['sessions'],
    shared: ['sessions', 'archived_sessions', 'prompts', 'skills', 'rules', 'config.toml', 'AGENTS.md', 'hooks.json', 'history.jsonl'],
    login: (device) => (device ? 'codex login --device-auth' : 'codex login'), logout: ['logout'], status: ['login', 'status'],
  },
};
let inj = { openTerminal: null, exec: null };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }

const rootDir = () => path.join(runtime.stateDir(), 'accounts');
const storeFile = () => path.join(runtime.stateDir(), 'accounts.json');
const dirFile = (agent) => path.join(rootDir(), `${agent}.dir`);
const acctDir = (agent, id) => path.join(rootDir(), agent, id);
const ID_RE = /^a[0-9a-f]{8}$/;

function load() {
  const v = jsonStore.readJson(storeFile(), { fallback: () => ({}) }) || {};
  const out = { v: 1, accounts: [], selected: {}, at: {} };
  for (const a of Array.isArray(v.accounts) ? v.accounts : []) {
    if (a && SPEC[a.agent] && ID_RE.test(String(a.id))) out.accounts.push({ agent: a.agent, id: a.id, label: String(a.label || '').slice(0, 60), createdAt: a.createdAt || null });
  }
  for (const k of Object.keys(SPEC)) {
    const s = v.selected && v.selected[k];
    if (s && out.accounts.some((a) => a.agent === k && a.id === s)) out.selected[k] = s;
    if (v.at && Number.isFinite(v.at[k])) out.at[k] = v.at[k];
  }
  return out;
}
function save(s) {
  fs.mkdirSync(rootDir(), { recursive: true, mode: 0o700 });
  const f = storeFile();
  fs.writeFileSync(f + '.tmp', JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}
function mustAgent(p) { const a = String((p && p.agent) || ''); if (!SPEC[a]) throw coded('BAD_PARAMS', '계정을 나눌 수 있는 에이전트가 아닙니다'); return a; }
function mustAcct(s, agent, id) {
  const a = s.accounts.find((x) => x.agent === agent && x.id === id);
  if (!a) throw coded('ACCOUNT_NOT_FOUND', '계정을 찾을 수 없습니다');
  return a;
}
function cleanLabel(v) {
  const t = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
  if (!t) throw coded('BAD_PARAMS', '계정 이름을 적어 주세요');
  return t;
}

/** 원본 폴더의 공유 항목을 링크한다. 계정 폴더에 이미 실물이 있으면 그 계정의 것으로 두고 건드리지 않는다. */
function provision(agent, id) {
  const sp = SPEC[agent];
  const src = sp.home();
  const dst = acctDir(agent, id);
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const n of sp.ensure) { try { fs.mkdirSync(path.join(src, n), { recursive: true }); } catch (_) { /* noop */ } }
  for (const n of sp.shared) {
    const from = path.join(src, n);
    const to = path.join(dst, n);
    let st = null;
    try { st = fs.statSync(from); } catch (_) { continue; }
    let cur = null;
    try { cur = fs.lstatSync(to); } catch (_) { cur = null; }
    if (cur && cur.isSymbolicLink()) continue;
    if (cur) {
      // CLI 가 먼저 빈 폴더를 만들어 둔 경우만 링크로 바꾼다.
      if (!cur.isDirectory() || !st.isDirectory() || fs.readdirSync(to).length) continue;
      fs.rmdirSync(to);
    }
    try { fs.symlinkSync(from, to, process.platform === 'win32' && st.isDirectory() ? 'junction' : undefined); } catch (_) { /* 링크를 못 만들면 그 계정만의 것으로 둔다 */ }
  }
  if (agent === 'claude') {
    // 첫 실행 안내(테마 고르기)만 건너뛰게 한다. 원본 .claude.json 은 읽지 않는다(토큰이 들 수 있다).
    const f = path.join(dst, '.claude.json');
    if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
  }
  return dst;
}

function selectedDir(agent) {
  const id = load().selected[agent];
  if (!id) return null;
  const d = acctDir(agent, id);
  return fs.existsSync(d) ? d : null;
}
/** 고른 계정의 환경변수(기본 계정이면 빈 객체). 사용자가 직접 정한 값이 있으면 그것이 우선이다. */
function envFor(agent, base = process.env) {
  const sp = SPEC[agent];
  if (!sp || (base && base[sp.env])) return {};
  const d = selectedDir(agent);
  return d ? { [sp.env]: d } : {};
}
function envAll(base) { return { ...envFor('claude', base), ...envFor('codex', base) }; }
/** 계정 폴더를 거친 경로 → 원본 폴더의 같은 파일(대화 기록은 링크라 같은 파일이다). */
function canonical(file) {
  const f = String(file || '');
  if (!f) return file;
  for (const agent of Object.keys(SPEC)) {
    const base = path.join(rootDir(), agent) + path.sep;
    if (!f.startsWith(base)) continue;
    const rest = f.slice(base.length).split(path.sep);
    if (ID_RE.test(rest[0]) && rest.length > 1) return path.join(SPEC[agent].home(), ...rest.slice(1));
  }
  return file;
}
/** 그 경로를 쓰는 계정 id(기본 계정이면 'default'). */
function idOfPath(agent, file) {
  const base = path.join(rootDir(), agent) + path.sep;
  const f = String(file || '');
  if (!f.startsWith(base)) return 'default';
  const id = f.slice(base.length).split(path.sep)[0];
  return ID_RE.test(id) ? id : 'default';
}
/** 한도 막대에 쓸 값인가 — 지금 고른 계정이 낸 값만(계정을 모르면 바꾼 시각 이후 것만). */
function usageBelongs(agent, at, account) {
  const s = load();
  const sel = s.selected[agent] || 'default';
  if (account) return account === sel;
  return !s.at[agent] || (Number(at) || 0) >= s.at[agent];
}

async function run(agent, args, dir, timeout = 8000) {
  if (inj.exec) return inj.exec(agent, args, dir);
  const agents = require('./agents');
  const bin = await agents.resolveBin(agent);
  if (!bin) return { code: -1, stdout: '', missing: true };
  const env = { ...process.env, PATH: agents.searchDirs([]).join(path.delimiter) };
  delete env.TMUX;
  for (const k of Object.keys(env)) if (/^CPT_/.test(k)) delete env[k];
  if (dir) env[SPEC[agent].env] = dir; else delete env[SPEC[agent].env];
  return new Promise((resolve) => {
    require('child_process').execFile(bin, args, { timeout, encoding: 'utf8', env, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}
const statusCache = new Map(); // dir|agent → {at, v}
async function statusOf(agent, dir, refresh) {
  const key = `${agent}|${dir || ''}`;
  const hit = statusCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < 60000) return hit.v;
  const r = await run(agent, SPEC[agent].status, dir);
  let v = { login: null, who: null, plan: null };
  if (r.missing) v.login = 'missing';
  else if (agent === 'claude') {
    let j = null;
    try { j = JSON.parse(r.stdout); } catch (_) { j = null; }
    if (j && j.loggedIn === true) v = { login: 'in', who: typeof j.email === 'string' ? j.email.slice(0, 120) : null, plan: typeof j.subscriptionType === 'string' ? j.subscriptionType.slice(0, 40) : null };
    else if ((j && j.loggedIn === false) || r.code > 0) v.login = 'out';
  } else {
    const txt = `${r.stdout}\n${r.stderr || ''}`;
    if (r.code === 0) v = { login: 'in', who: null, plan: /ChatGPT/i.test(txt) ? 'ChatGPT' : /API key/i.test(txt) ? 'API' : null };
    else if (r.code > 0) v.login = 'out';
  }
  statusCache.set(key, { at: Date.now(), v });
  return v;
}

async function rpcList(p) {
  const s = load();
  const refresh = !!(p && p.refresh);
  const agents = await Promise.all(Object.keys(SPEC).map(async (agent) => {
    const sel = s.selected[agent] || 'default';
    const mine = s.accounts.filter((a) => a.agent === agent);
    const rows = [{ id: 'default', label: '', builtin: true }, ...mine];
    const accounts = await Promise.all(rows.map(async (a) => {
      const dir = a.builtin ? null : acctDir(agent, a.id);
      const lost = !!dir && !fs.existsSync(dir);
      const st = lost ? { login: 'out', who: null, plan: null } : await statusOf(agent, dir, refresh);
      return { id: a.id, label: a.label, builtin: !!a.builtin, selected: a.id === sel, ...st };
    }));
    const ownEnv = !!process.env[SPEC[agent].env];
    return { agent, name: SPEC[agent].name, installed: accounts[0].login !== 'missing', selected: sel, accounts, ownEnv, switchable: process.platform !== 'win32' };
  }));
  return { agents };
}
async function rpcAdd(p) {
  const agent = mustAgent(p);
  const label = cleanLabel(p.label);
  const s = load();
  if (s.accounts.filter((a) => a.agent === agent).length >= 10) throw coded('BAD_PARAMS', '계정은 에이전트마다 10개까지입니다');
  const id = 'a' + crypto.randomBytes(4).toString('hex');
  provision(agent, id);
  s.accounts.push({ agent, id, label, createdAt: new Date().toISOString() });
  save(s);
  return { id };
}
/** 로그인 — 그 PC 의 터미널 하나를 열어 CLI 의 로그인 명령을 실행한다(토큰은 CLI 만 만진다). */
async function rpcLogin(p) {
  const agent = mustAgent(p);
  const id = String(p.id || 'default');
  let dir = null;
  if (id !== 'default') { mustAcct(load(), agent, id); dir = provision(agent, id); }
  if (!inj.openTerminal) throw coded('START_UNSUPPORTED', '터미널을 열 수 없습니다');
  const login = SPEC[agent].login(p.device === true);
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const command = `env CPT_HOOKS_DISABLED=1 ${dir ? `${SPEC[agent].env}=${q(dir)} ` : ''}${login}`;
  statusCache.clear();
  const r = await inj.openTerminal({ command: { action: 'terminal-command', label: `${SPEC[agent].name} 로그인`, command, appendEnter: true }, cwd: typeof p.cwd === 'string' ? p.cwd : '', tid: null });
  return { tid: r && r.tid != null ? r.tid : null };
}
function rpcSelect(p) {
  const agent = mustAgent(p);
  const id = String(p.id || 'default');
  const s = load();
  if (id === 'default') delete s.selected[agent];
  else { mustAcct(s, agent, id); provision(agent, id); s.selected[agent] = id; }
  s.at[agent] = Date.now();
  save(s);
  writeDirFile(agent, id === 'default' ? null : acctDir(agent, id));
  try { require('./agents')._internals.resetLogin(); } catch (_) { /* noop */ }
  return { selected: id };
}
function writeDirFile(agent, dir) {
  const f = dirFile(agent);
  if (!dir) { try { fs.rmSync(f, { force: true }); } catch (_) { /* noop */ } return; }
  fs.mkdirSync(rootDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f + '.tmp', dir + '\n', { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}
function rpcRename(p) {
  const agent = mustAgent(p);
  const s = load();
  mustAcct(s, agent, String(p.id)).label = cleanLabel(p.label);
  save(s);
  return { ok: true };
}
/** 지우기 — CLI 로 로그아웃한 뒤 계정 폴더를 없앤다. 대화 기록은 원본 폴더에 있어 남는다(링크만 지워진다). */
async function rpcRemove(p) {
  const agent = mustAgent(p);
  const id = String(p.id || '');
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const s = load();
  mustAcct(s, agent, id);
  const dir = acctDir(agent, id);
  let loggedOut = null;
  if (fs.existsSync(dir)) {
    const st = await statusOf(agent, dir, true);
    if (st.login === 'in') loggedOut = (await run(agent, SPEC[agent].logout, dir, 15000)).code === 0;
    const real = fs.realpathSync(dir);
    if (path.dirname(real) !== fs.realpathSync(path.join(rootDir(), agent))) throw coded('BAD_PARAMS', '계정 폴더 자리가 올바르지 않습니다');
    // 링크는 rmSync 가 따라가지 않는다(원본은 남는다).
    fs.rmSync(real, { recursive: true, force: true });
  }
  const s2 = load();
  s2.accounts = s2.accounts.filter((a) => !(a.agent === agent && a.id === id));
  if (s2.selected[agent] === id) { delete s2.selected[agent]; s2.at[agent] = Date.now(); writeDirFile(agent, null); }
  save(s2);
  statusCache.clear();
  return { ok: true, loggedOut };
}

const HANDLERS = { 'task.acct.list': rpcList, 'task.acct.add': rpcAdd, 'task.acct.login': rpcLogin, 'task.acct.select': rpcSelect, 'task.acct.rename': rpcRename, 'task.acct.remove': rpcRemove };
module.exports = { configure, HANDLERS, SPEC, envFor, envAll, canonical, idOfPath, usageBelongs, dirFile, _internals: { provision, acctDir, load } };
