/**
 * ssh-hosts — 원격(SSH) 호스트와 헤드리스 서버(묶음 I #20).
 *  · 연결은 전부 이 PC 의 `ssh` 가 한다(설정·에이전트·키 그대로). 우리는 키·비밀번호를 읽지도 옮기지도 저장하지도 않는다.
 *    비밀번호·암호구가 필요한 호스트는 터미널에서 직접 연결한다(여기서는 BatchMode 라 묻지 않는다).
 *  · 호스트 키: 처음이거나 바뀌었으면 지문을 보여 주고, 사용자가 본 그 지문일 때만 known_hosts 에 넣는다.
 *  · 설치: 원격(Linux)의 ~/.codingpt-server 안에만. sudo 를 쓰지 않는다. 무엇을 하는지 plan 으로 먼저 보여 주고 planId 가 같을 때만 한다.
 *    macOS 원격에는 설치하지 않는다(PC 앱 몫 — 이 Mac 에 데몬이 둘 뜨는 일도 이걸로 막는다).
 *  · 구조 참고: Orca(MIT) src/main/ssh/{host-keys,targets}.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const runtime = require('./runtime');

function coded(code, message) { return Object.assign(new Error(message), { code }); }
let inj = { openTerminal: null };
function configure(x) { inj = { ...inj, ...x }; }
const HOST_RE = /^[\p{L}\p{N}_][\p{L}\p{N}._@:%+-]{0,199}$/u;   // `-` 로 시작하는 것(ssh 옵션)·공백·셸 글자를 막는다
function hostOf(p) {
  const h = String((p && p.host) || '');
  if (!HOST_RE.test(h)) throw coded('BAD_PARAMS', '호스트가 올바르지 않습니다');
  return h;
}
const storeFile = () => path.join(runtime.stateDir(), 'ssh-hosts.json');
function load() { try { const v = JSON.parse(fs.readFileSync(storeFile(), 'utf8')); return { added: Array.isArray(v.added) ? v.added : [], hidden: Array.isArray(v.hidden) ? v.hidden : [], servers: v.servers && typeof v.servers === 'object' ? v.servers : {} }; } catch (_) { return { added: [], hidden: [], servers: {} }; } }
function save(s) { fs.mkdirSync(runtime.stateDir(), { recursive: true }); const f = storeFile(); fs.writeFileSync(f + '.tmp', JSON.stringify(s, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); }

// ── ssh 설정에서 이름만 ──────────────────────────────────────────────────────
function configAliases() {
  const out = new Set(); const seen = new Set(); const home = os.homedir();
  const read = (f, depth) => {
    if (depth > 4 || seen.has(f) || seen.size > 60) return; seen.add(f);
    let text; try { text = fs.readFileSync(f, 'utf8').slice(0, 512 * 1024); } catch (_) { return; }
    for (const l of text.split('\n')) {
      const m = /^\s*(host|include)(?:\s+|\s*=\s*)(.+?)\s*$/i.exec(l); if (!m) continue;
      const words = (m[2].match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"|"$/g, ''));
      if (m[1].toLowerCase() === 'host') { for (const w of words) if (!/[*?!]/.test(w) && HOST_RE.test(w)) out.add(w); continue; }
      for (const w of words) {
        const p = w.startsWith('~/') ? path.join(home, w.slice(2)) : path.isAbsolute(w) ? w : path.join(home, '.ssh', w);
        if (!/[*?]/.test(path.basename(p))) { read(p, depth + 1); continue; }
        const re = new RegExp('^' + path.basename(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
        try { for (const n of fs.readdirSync(path.dirname(p)).sort()) if (re.test(n)) read(path.join(path.dirname(p), n), depth + 1); } catch (_) { /* 없음 */ }
      }
    }
  };
  read(path.join(home, '.ssh', 'config'), 0);
  return [...out];
}
function list() {
  const s = load();
  const items = [
    ...s.added.map((x) => ({ host: x.host, label: x.label || x.host, source: 'app' })),
    ...configAliases().filter((h) => !s.added.some((x) => x.host === h)).map((h) => ({ host: h, label: h, source: 'config' })),
  ].map((x) => ({ ...x, hidden: s.hidden.includes(x.host), server: s.servers[x.host] || null }));
  return { items, hasSsh: !!sshBin() };
}
function add(p) {
  const h = hostOf(p); const s = load();
  if (s.added.length >= 100) throw coded('TOO_MANY', '호스트가 너무 많습니다');
  if (!s.added.some((x) => x.host === h)) s.added.push({ host: h, label: String(p.label || '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 60) });
  s.hidden = s.hidden.filter((x) => x !== h);
  save(s); return list();
}
/** 목록에서 빼기 — ssh 설정 파일은 건드리지 않는다(설정에서 온 것은 숨긴다). 원격의 것도 그대로다. */
function remove(p) {
  const h = hostOf(p); const s = load();
  const mine = s.added.some((x) => x.host === h);
  if (mine) s.added = s.added.filter((x) => x.host !== h);
  if (configAliases().includes(h) && !s.hidden.includes(h)) s.hidden.push(h);
  save(s); return list();
}
function restore() { const s = load(); s.hidden = []; save(s); return list(); }

// ── ssh 부르기 ───────────────────────────────────────────────────────────────
function sshBin() { for (const f of process.platform === 'win32' ? ['C:\\Windows\\System32\\OpenSSH\\ssh.exe'] : ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh']) if (fs.existsSync(f)) return f; return null; }
const tool = (name) => path.join(path.dirname(sshBin()), name);
function run(cmd, args, { input, timeout = 20000, onLine, reg, env } = {}) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...(env || {}) } });
    let out = ''; let err = ''; let timedOut = false;
    const tm = setTimeout(() => { timedOut = true; c.kill('SIGKILL'); }, timeout);
    if (reg) reg(c);
    const eat = (d, isErr) => { const t = d.toString('utf8'); if (isErr) err = (err + t).slice(-20000); else out = (out + t).slice(-400000); if (onLine) for (const l of t.split('\n')) if (l.trim()) onLine(l, isErr); };
    c.stdout.on('data', (d) => eat(d, false)); c.stderr.on('data', (d) => eat(d, true));
    c.on('error', (e) => { clearTimeout(tm); resolve({ ok: false, code: -1, out, err: String(e && e.message), timedOut }); });
    c.on('close', (code) => { clearTimeout(tm); resolve({ ok: code === 0, code, out, err, timedOut }); });
    c.stdin.on('error', () => {});
    if (input && typeof input.pipe === 'function') input.pipe(c.stdin); else c.stdin.end(input || '');
  });
}
//  백그라운드 연결은 묻지 않고(BatchMode), 모르는 키는 거절하고(StrictHostKeyChecking=yes), 포워딩을 켜지 않는다.
const BASE = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-T'];
function needSsh() { const b = sshBin(); if (!b) throw coded('SSH_MISSING', '이 PC 에 ssh 가 없습니다'); return b; }
function ssh(host, remote, opts) { return run(needSsh(), [...BASE, '--', host, remote], opts); }
function whyOf(r) {
  const e = r.err;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key in/i.test(e)) return 'changed';
  if (/REVOKED HOST KEY/i.test(e)) return 'revoked';
  if (/Host key verification failed|No .* host key is known/i.test(e)) return 'unknown';
  if (/Permission denied|Too many authentication failures|no such identity/i.test(e)) return 'auth';
  if (r.timedOut || /timed out|Could not resolve|Connection refused|No route|unreachable|Connection closed|kex_exchange/i.test(e)) return 'unreachable';
  return 'error';
}
/** 호스트가 지금 내미는 키를 빈 known_hosts 로 받는다(ProxyJump 포함). 인증은 시도하지 않는다. */
async function offered(host) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-hk-')); const f = path.join(dir, 'kh');
  try {
    await run(needSsh(), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', `UserKnownHostsFile=${f}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'HashKnownHosts=no', '-o', 'UpdateHostKeys=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'PreferredAuthentications=none', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no', '-T', '--', host, 'true'], { timeout: 25000 });
    let lines = []; try { lines = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')); } catch (_) { /* 못 받음 */ }
    if (!lines.length) return null;
    const fp = await run(tool('ssh-keygen'), ['-l', '-E', 'sha256', '-f', f], { timeout: 8000 });
    const m = /(SHA256:[A-Za-z0-9+/=]+)/.exec(fp.out); const type = (/\(([A-Z0-9-]+)\)\s*$/m.exec(fp.out) || [])[1] || '';
    return m ? { lines, fp: m[1], type, names: [...new Set(lines.flatMap((l) => l.split(/\s+/)[0].split(',')))] } : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function check(p) {
  const host = hostOf(p);
  const r = await ssh(host, 'true', { timeout: 25000 });
  if (r.ok) return { state: 'ok' };
  const state = whyOf(r);
  const detail = r.err.split('\n').filter((l) => l.trim() && !/^@+|^Warning: Permanently/.test(l)).slice(-3).join('\n').slice(0, 400);
  if (state !== 'unknown' && state !== 'changed') return { state, detail };
  const k = await offered(host);
  return { state, detail, key: k ? { fp: k.fp, type: k.type } : null };
}
async function trust(p) {
  const host = hostOf(p);
  if (p.confirm !== true || !/^SHA256:[A-Za-z0-9+/=]{20,64}$/.test(String(p.fp || ''))) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const cur = await check({ host });
  if (cur.state === 'ok') return { state: 'ok' };
  if (cur.state !== 'unknown' && cur.state !== 'changed') throw coded('SSH_' + cur.state.toUpperCase(), '지금은 믿을 수 있게 할 수 없습니다');
  if (cur.state === 'changed' && p.replace !== true) throw coded('HOST_KEY_CHANGED', '호스트 키가 바뀌었습니다');
  const k = await offered(host);
  if (!k || k.fp !== p.fp) throw coded('HOST_KEY_MISMATCH', '확인한 지문과 지금 지문이 다릅니다. 다시 확인해 주세요');
  const g = await run(needSsh(), ['-G', '--', host], { timeout: 8000 });
  const line = (/^userknownhostsfile (.+)$/m.exec(g.out) || [])[1] || '';
  const first = line.split(/\s+/)[0] || '';
  const file = !first || first === '/dev/null' ? path.join(os.homedir(), '.ssh', 'known_hosts') : first.startsWith('~/') ? path.join(os.homedir(), first.slice(2)) : first;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  //  바뀐 키를 받아들일 때만 옛 줄을 뺀다(ssh-keygen 이 <파일>.old 로 사본을 남긴다).
  if (cur.state === 'changed') for (const n of k.names) if (/^[A-Za-z0-9.:[\]_-]+$/.test(n)) await run(tool('ssh-keygen'), ['-R', n, '-f', file], { timeout: 8000 });
  let prev = ''; try { prev = fs.readFileSync(file, 'utf8'); } catch (_) { /* 새 파일 */ }
  fs.appendFileSync(file, (prev && !prev.endsWith('\n') ? '\n' : '') + k.lines.join('\n') + '\n', { mode: 0o600 });
  return check({ host });
}
async function openTerm(p) {
  const host = hostOf(p);
  if (!inj.openTerminal) throw coded('START_UNSUPPORTED', '터미널을 열 수 없습니다');
  const r = await inj.openTerminal({ command: { action: 'terminal-command', label: `ssh ${host}`, command: `ssh -- ${host}`, appendEnter: true }, cwd: typeof p.cwd === 'string' ? p.cwd : '', tid: null });
  return { ok: true, tid: r && r.tid };
}

// ── 헤드리스 서버 ────────────────────────────────────────────────────────────
const DIR = '.codingpt-server';
const UNIT = 'codingpt-server.service';
const PROBE = `set +e
PATH="$PATH:/usr/local/bin:$HOME/.local/bin"; for d in "$HOME"/.nvm/versions/node/*/bin "$HOME/.volta/bin" "$HOME/.local/share/fnm/aliases/default/bin"; do [ -d "$d" ] && PATH="$d:$PATH"; done
echo "os=$(uname -s)"; echo "arch=$(uname -m)"; echo "home=$HOME"; echo "user=$(id -un)"; echo "name=$(hostname)"
for t in node npm tmux make g++ python3 git tar; do echo "bin_$t=$(command -v $t 2>/dev/null)"; done
echo "node=$(node -v 2>/dev/null)"
echo "free=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print $4}')"
systemctl --user show-environment >/dev/null 2>&1 && echo "systemd=1"
[ -d "$HOME/${DIR}/app" ] && echo "installed=1"; [ -f "$HOME/${DIR}/version" ] && echo "version=$(head -c 40 "$HOME/${DIR}/version")"
[ -f "$HOME/.codingpt/daemon.json" ] && echo "paired=1"
if systemctl --user is-active ${UNIT} >/dev/null 2>&1; then echo "active=1"; elif [ -f "$HOME/${DIR}/pid" ] && kill -0 "$(cat "$HOME/${DIR}/pid")" 2>/dev/null; then echo "active=1"; fi
echo "linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"
`;
function parseFacts(out) { const f = {}; for (const l of String(out).split('\n')) { const m = /^([a-z_+0-9]+)=(.*)$/.exec(l.trim()); if (m) f[m[1]] = m[2].replace(/[\x00-\x1f]/g, '').slice(0, 300); } return f; }
function myVersion() { const v = String(process.env.CPT_APP_VERSION || '').trim(); return /^\d[\w.]{0,20}$/.test(v) ? v : String(require('./package.json').version); }
/** 사실 → 무엇을 할지(순수). blockers 가 있으면 설치하지 않는다. */
function planOf(f, version) {
  const blockers = []; const need = [];
  if (f.os !== 'Linux') blockers.push(f.os === 'Darwin' ? 'macOS 에는 CodingPT PC 앱을 설치해 주세요' : `지원하지 않는 운영체제입니다(${f.os || '알 수 없음'})`);
  const major = Number((/^v(\d+)/.exec(f.node || '') || [])[1] || 0);
  if (major < 18 || !f.bin_npm) need.push('nodejs 18 이상(npm 포함)');
  for (const [b, n] of [['bin_tmux', 'tmux'], ['bin_git', 'git'], ['bin_make', 'make'], ['bin_g++', 'g++'], ['bin_python3', 'python3'], ['bin_tar', 'tar']]) if (!f[b]) need.push(n);
  if (f.os === 'Linux' && need.length) blockers.push(`먼저 그 서버에 설치해 주세요: ${need.join(', ')}`);
  if (Number(f.free || 0) && Number(f.free) < 600 * 1024) blockers.push('디스크 여유가 600MB 보다 적습니다');
  const update = !!f.installed;
  if (!update && f.paired) blockers.push('그 서버에 이미 다른 CodingPT 데몬의 설정(~/.codingpt/daemon.json)이 있습니다');
  const steps = [
    { kind: 'files', text: `CodingPT 서버 프로그램(이 PC 의 것, ${version})을 ~/${DIR}/app 에 올립니다` },
    { kind: 'run', text: `그 폴더에서 npm install --omit=dev 를 실행합니다(npm 에서 ws·node-pty·chokidar 등을 내려받아 컴파일)` },
    ...(update ? [] : [{ kind: 'account', text: '이 계정에 새 기기로 연결합니다(브라우저나 폰에서 한 번 더 승인). 연결 정보는 그 서버의 ~/.codingpt 에 저장됩니다' }]),
    f.systemd ? { kind: 'service', text: `사용자 서비스 ~/.config/systemd/user/${UNIT} 를 만들고 켭니다${f.linger === 'yes' ? '' : '. 로그아웃한 뒤에도 돌게 loginctl enable-linger 를 시도합니다'}` } : { kind: 'service', text: '백그라운드 프로세스로 켭니다(서버를 다시 켜면 여기서 다시 시작해야 합니다)' },
    { kind: 'note', text: '연결되면 이 계정의 PC·폰에서 그 서버의 터미널·파일을 쓸 수 있습니다. sudo 는 쓰지 않습니다' },
  ];
  const planId = crypto.createHash('sha256').update(JSON.stringify([version, f.os, f.arch, f.home, f.user, f.name, f.node, f.systemd, f.installed, f.paired, steps])).digest('hex').slice(0, 24);
  return { update, blockers, steps, planId, facts: { os: f.os, arch: f.arch, user: f.user, name: f.name, node: f.node || null, tmux: !!f.bin_tmux, systemd: !!f.systemd, installed: !!f.installed, version: f.version || null, active: !!f.active, paired: !!f.paired, linger: f.linger === 'yes' } };
}
async function probe(host) {
  const r = await ssh(host, 'sh -s', { input: PROBE, timeout: 30000 });
  if (!r.ok) throw coded('SSH_' + whyOf(r).toUpperCase(), r.err.split('\n').filter(Boolean).slice(-1)[0] || '연결하지 못했습니다');
  return parseFacts(r.out);
}
async function plan(p) { const host = hostOf(p); const f = await probe(host); const x = planOf(f, myVersion()); remember(host, x.facts); return { host, ...x }; }
function remember(host, facts) {
  const s = load();
  if (facts && facts.installed) s.servers[host] = { ...(s.servers[host] || {}), name: facts.name, version: facts.version, active: facts.active, at: Date.now() }; else delete s.servers[host];
  save(s);
}

const ops = new Map();
function opView(o) { return { opId: o.id, host: o.host, kind: o.kind, state: o.state, step: o.step, log: o.log.slice(-60), pair: o.pair, error: o.error }; }
function startOp(host, kind, body) {
  for (const o of ops.values()) if (o.host === host && o.state === 'running') throw coded('BUSY', '이 호스트에서 이미 하는 일이 있습니다');
  const o = { id: crypto.randomBytes(8).toString('hex'), host, kind, state: 'running', step: '', log: [], pair: null, error: null, child: null, stop: false };
  ops.set(o.id, o); if (ops.size > 20) ops.delete(ops.keys().next().value);
  o.say = (l) => { const t = String(l).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '').slice(0, 300); if (t.trim()) { o.log.push(t); if (o.log.length > 300) o.log.splice(0, 100); } };
  body(o).then(() => { o.state = 'done'; }).catch((e) => { o.state = o.stop ? 'stopped' : 'failed'; o.error = { code: (e && e.code) || 'ERROR', message: String((e && e.message) || '').slice(0, 300) }; });
  return opView(o);
}
function op(p) { const o = ops.get(String(p.opId || '')); if (!o) throw coded('NOT_FOUND', '끝난 작업입니다'); if (p.cancel === true && o.state === 'running') { o.stop = true; if (o.child) o.child.kill('SIGTERM'); } return opView(o); }
async function remote(o, step, script, { timeout = 60000, input, onLine } = {}) {
  if (o.stop) throw coded('STOPPED', '멈췄습니다');
  o.step = step; o.say('▸ ' + step);
  const r = await ssh(o.host, input ? script : 'sh -s', { input: input || script, timeout, reg: (c) => { o.child = c; }, onLine: onLine || ((l) => o.say(l)) });
  if (o.stop) throw coded('STOPPED', '멈췄습니다');
  if (!r.ok) throw coded('REMOTE_FAILED', `${step} 에서 실패했습니다: ${(r.err || r.out).split('\n').filter(Boolean).slice(-1)[0] || r.code}`);
  return r;
}
const ENVP = 'PATH="$PATH:/usr/local/bin:$HOME/.local/bin"; for d in "$HOME"/.nvm/versions/node/*/bin "$HOME/.volta/bin" "$HOME/.local/share/fnm/aliases/default/bin"; do [ -d "$d" ] && PATH="$d:$PATH"; done; export PATH\n';
const PKGS = ['runner-core', 'daemon', 'cpt-cli', 'term-host'];
/** 올릴 파일 묶음 — 이 데몬 자신의 패키지(소스 트리·앱 번들 둘 다 형제 폴더다). 테스트·node_modules 는 뺀다. */
function packageTar(version) {
  const root = path.resolve(__dirname, '..');
  for (const n of PKGS) if (!fs.existsSync(path.join(root, n, 'package.json'))) throw coded('NO_PACKAGE', `올릴 파일을 찾지 못했습니다(${n})`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-srv-'));
  fs.mkdirSync(path.join(tmp, 'packages'));
  for (const n of PKGS) {
    fs.cpSync(path.join(root, n), path.join(tmp, 'packages', n), { recursive: true, dereference: true, filter: (s) => { const rel = path.relative(path.join(root, n), s).split(path.sep); return !rel.includes('node_modules') && rel[0] !== 'test' && rel[0] !== '.git'; } });
  }
  const pj = path.join(tmp, 'packages', 'runner-core', 'package.json');
  const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
  delete j.dependencies['serve-sim']; delete j.dependencies['node-datachannel'];   // macOS 시뮬레이터·LAN 직결용 — 헤드리스에선 쓰지 않는다
  fs.writeFileSync(pj, JSON.stringify(j, null, 2));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'codingpt-server', version: '1.0.0', private: true, workspaces: PKGS.map((n) => `packages/${n}`) }, null, 2));
  fs.writeFileSync(path.join(tmp, 'VERSION'), version);
  return tmp;
}
function serverUrl() { const c = require('./config').load(); const u = String((c && c.serverUrl) || ''); if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(u)) throw coded('NO_SERVER', '이 PC 가 서버에 연결되어 있지 않습니다'); return u; }
async function install(p) {
  const host = hostOf(p);
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const version = myVersion(); const url = serverUrl();
  const pl = planOf(await probe(host), version);
  if (pl.blockers.length) throw coded('BLOCKED', pl.blockers[0]);
  if (pl.planId !== String(p.planId || '')) throw coded('PLAN_CHANGED', '확인한 뒤 그 서버의 상태가 바뀌었습니다. 다시 확인해 주세요');
  return startOp(host, pl.update ? 'update' : 'install', async (o) => {
    const tmp = packageTar(version);
    try {
      await remote(o, '폴더 준비', `set -e\numask 077\nmkdir -p "$HOME/${DIR}"\nrm -rf "$HOME/${DIR}/app.new"\nmkdir "$HOME/${DIR}/app.new"\n`);
      const tar = spawn('tar', ['-czf', '-', '-C', tmp, '.'], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
      await remote(o, '파일 올리기', `tar -xzf - -C "$HOME/${DIR}/app.new"`, { input: tar.stdout, timeout: 10 * 60000 });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    await remote(o, 'npm install', `${ENVP}set -e\ncd "$HOME/${DIR}/app.new"\nnpm install --omit=dev --no-audit --no-fund --loglevel=error 2>&1\nnode -e "require('node-pty');require('ws')"\n`, { timeout: 20 * 60000 });
    //  새것이 다 된 뒤에만 바꾼다. 옛것은 app.old 로 하나 남긴다.
    await remote(o, '바꿔 넣기', `set -e\ncd "$HOME/${DIR}"\nrm -rf app.old\n[ -d app ] && mv app app.old\nmv app.new app\ncp app/VERSION version\n`);
    if (!pl.facts.paired) {
      await remote(o, '계정에 연결', `${ENVP}cd "$HOME/${DIR}/app" && exec node packages/daemon/index.js pair-wait --server ${url}`, { timeout: 11 * 60000, onLine: (l) => {
        try { const j = JSON.parse(l); if (j.code && /^[A-Z0-9-]{4,20}$/.test(j.code)) { o.pair = { code: j.code, deepLink: /^codingpt:\/\/pair\?code=[A-Za-z0-9%-]+$/.test(j.deepLink || '') ? j.deepLink : null, expiresAt: j.expiresAt || null }; o.say('승인을 기다리는 중…'); } else if (j.paired) { o.pair = null; o.say('연결됨'); } else if (j.error) o.say(String(j.error)); } catch (_) { /* 그 밖의 출력은 보이지 않는다 */ }
      } });
      o.pair = null;
    }
    await remote(o, '켜기', startScript(pl.facts.systemd));
    await new Promise((ok) => setTimeout(ok, 2500));
    const f = planOf(await probe(host), version).facts; remember(host, f);
    if (!f.active) throw coded('NOT_RUNNING', '설치했지만 켜지지 않았습니다. 기록을 확인해 주세요');
  });
}
function startScript(systemd) {
  if (!systemd) return `${ENVP}set -e\ncd "$HOME/${DIR}"\nif [ -f pid ] && kill -0 "$(cat pid)" 2>/dev/null; then kill "$(cat pid)"; sleep 1; fi\nCPT_APP_VERSION="$(cat version)" nohup node app/packages/daemon/index.js run >> server.log 2>&1 < /dev/null &\necho $! > pid\n`;
  return `${ENVP}set -e\nNODE="$(command -v node)"\nmkdir -p "$HOME/.config/systemd/user"\ncat > "$HOME/.config/systemd/user/${UNIT}" <<EOF\n[Unit]\nDescription=CodingPT server\nAfter=network-online.target\n\n[Service]\nExecStart=$NODE $HOME/${DIR}/app/packages/daemon/index.js run\nEnvironment="PATH=$PATH"\nEnvironment=CPT_APP_VERSION=$(cat "$HOME/${DIR}/version")\nRestart=on-failure\nRestartSec=5\nKillMode=process\n\n[Install]\nWantedBy=default.target\nEOF\nsystemctl --user daemon-reload\nsystemctl --user enable ${UNIT} >/dev/null 2>&1\nsystemctl --user restart ${UNIT}\n(loginctl enable-linger >/dev/null 2>&1 || echo "로그아웃하면 멈출 수 있습니다(linger 를 켜지 못함)")\n`;
}
async function service(p) {
  const host = hostOf(p); const f = await probe(host);
  if (!f.installed) throw coded('NOT_INSTALLED', '그 서버에 설치되어 있지 않습니다');
  if (p.action === 'log') {
    const r = await ssh(host, 'sh -s', { input: f.systemd ? `journalctl --user -u ${UNIT} -n 80 --no-pager 2>&1 | tail -c 16000` : `tail -c 16000 "$HOME/${DIR}/server.log" 2>/dev/null`, timeout: 20000 });
    return { log: r.out.replace(/[\x00-\x08\x0b-\x1f]/g, '') };
  }
  if (p.action !== 'start' && p.action !== 'stop') throw coded('BAD_PARAMS', '모르는 동작입니다');
  if (p.action === 'stop' && p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const r = await ssh(host, 'sh -s', { input: p.action === 'start' ? startScript(!!f.systemd) : stopScript(!!f.systemd), timeout: 30000 });
  if (!r.ok) throw coded('REMOTE_FAILED', (r.err || r.out).split('\n').filter(Boolean).slice(-1)[0] || '실패했습니다');
  await new Promise((ok) => setTimeout(ok, 1200));
  const x = planOf(await probe(host), myVersion()).facts; remember(host, x);
  return { facts: x };
}
const stopScript = (systemd) => (systemd ? `systemctl --user stop ${UNIT}\n` : `cd "$HOME/${DIR}" && [ -f pid ] && kill "$(cat pid)" 2>/dev/null; rm -f pid; true\n`);
/** 지우기 — 우리가 만든 폴더·서비스만. ~/.codingpt(작업 폴더·기록)와 돌고 있는 tmux 터미널은 남긴다. */
async function uninstall(p) {
  const host = hostOf(p);
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const f = await probe(host);
  if (!f.installed) throw coded('NOT_INSTALLED', '그 서버에 설치되어 있지 않습니다');
  return startOp(host, 'uninstall', async (o) => {
    await remote(o, '멈추기', stopScript(!!f.systemd));
    if (f.systemd) await remote(o, '서비스 지우기', `systemctl --user disable ${UNIT} >/dev/null 2>&1; rm -f "$HOME/.config/systemd/user/${UNIT}"; systemctl --user daemon-reload; true\n`);
    await remote(o, '연결 정보 지우기', `${ENVP}cd "$HOME/${DIR}/app" && node packages/daemon/index.js unpair >/dev/null 2>&1; true\n`);
    await remote(o, '폴더 지우기', `rm -rf "$HOME/${DIR}"\n`);
    remember(host, null);
  });
}

const HANDLERS = { 'task.ssh.list': list, 'task.ssh.add': add, 'task.ssh.remove': remove, 'task.ssh.restore': restore, 'task.ssh.check': check, 'task.ssh.trust': trust, 'task.ssh.open': openTerm, 'task.ssh.plan': plan, 'task.ssh.install': install, 'task.ssh.op': op, 'task.ssh.service': service, 'task.ssh.uninstall': uninstall };
async function handle(method, params) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { handle, configure, HANDLERS, _internals: { HOST_RE, parseFacts, planOf, whyOf, configAliases } };
