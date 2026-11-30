/**
 * start-work — 일 시작(묶음 D): 시작점 고르기(이슈·PR·브랜치) · 저장소별 셋업 스크립트 · 빠른 명령.
 *
 *  task.sources        {repo, kind:'issue'|'pr'|'branch', q?, id?}
 *  task.setup.get      {repo}                       저장소의 셋업 설정(내 것 + 저장소에 든 것)
 *  task.setup.save     {repo, script?, policy?, wait?, trust?}
 *  task.quick.list/save/remove/run
 *
 * 셋업은 worktree 를 만든 뒤 에이전트보다 먼저 돈다(tasks.js prepareSetup). 내가 적은 것은 그대로, 저장소에 든
 *  `.codingpt/setup.sh` 는 **내용을 본 뒤 허락한 것만**(sha256) 돈다 — 남의 PR 로 시작한 일이 이 PC 에서 곧바로
 *  명령을 실행하지 못하게(Orca created-worktree-setup-trust 와 같은 규칙).
 * 빠른 명령은 이 PC 의 설정이다(폰에서 눌러도 이 PC 의 것이 돈다).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const runtime = require('./runtime');
const taskGit = require('./task-git');

function coded(code, message) { return Object.assign(new Error(message), { code }); }
const SCRIPT_MAX = 20000;
const SHARED_FILE = path.join('.codingpt', 'setup.sh');
const LOG_MAX = 512 * 1024;
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;

let inj = { absOf: null, relOf: null, quick: null, issues: null };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }
const absOf = (rel) => (inj.absOf ? inj.absOf(rel) : require('./fs').safeResolve(rel || ''));
const relOf = (abs) => (inj.relOf ? inj.relOf(abs) : require('./tasks')._internals.relHome(abs));

function readJson(f, dflt) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && typeof j === 'object' ? j : dflt; } catch (_) { return dflt; } }
function writeJson(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}
async function repoOf(repo) {
  if (typeof repo !== 'string' || !repo) throw coded('BAD_PARAMS', 'repo 가 필요합니다');
  let abs;
  try { abs = absOf(repo); } catch (_) { throw coded('NOT_A_REPO', 'git 저장소가 아닙니다'); }
  if (!fs.existsSync(abs)) throw coded('NOT_A_REPO', 'git 저장소가 아닙니다');
  const info = await taskGit.repoInfo(abs);
  if (!info) throw coded('NOT_A_REPO', 'git 저장소가 아닙니다');
  return { abs, top: info.top, common: info.common };
}

// ── 시작점 ───────────────────────────────────────────────────────────────────
const PR_FIELDS = 'number,title,url,headRefName,baseRefName,isCrossRepository,isDraft,author,updatedAt';
function ghFail(r) {
  const err = String(r.err || r.out || '');
  if (err === 'GH_MISSING') return coded('GH_MISSING', 'gh 가 설치되어 있지 않습니다');
  if (/gh auth login|authentication|HTTP 401/i.test(err)) return coded('GH_NOT_AUTHED', 'gh 로그인이 필요합니다');
  if (/not a git repository|no git remotes|none of the git remotes/i.test(err)) return coded('NOT_GITHUB', 'GitHub 저장소가 아닙니다');
  if (/no pull requests|not resolve to a PullRequest/i.test(err)) return coded('PR_NOT_FOUND', 'PR 을 찾을 수 없습니다');
  return coded('GH_ERROR', err.split('\n')[0].slice(0, 200) || 'GitHub 요청이 실패했습니다');
}
/** 붙여 넣은 PR 주소·번호 → 번호(아니면 null). */
function prNumberOf(q) {
  const s = String(q || '').trim();
  const m = /^#?(\d{1,9})$/.exec(s) || /github\.[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)/.exec(s) || /github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/.exec(s);
  return m ? Number(m[1]) : null;
}
const prItem = (x) => ({ number: x.number, title: x.title || '', url: x.url || '', head: x.headRefName || '', base: x.baseRefName || '',
  cross: !!x.isCrossRepository, draft: !!x.isDraft, author: (x.author && x.author.login) || '', updatedAt: Date.parse(x.updatedAt) || null });
async function viewPr(top, number) {
  if (!Number.isInteger(number) || number < 1) throw coded('BAD_PARAMS', 'PR 번호가 올바르지 않습니다');
  const r = await taskGit.gh(['pr', 'view', String(number), '--json', PR_FIELDS], { cwd: top, timeout: 12000 });
  if (!r.ok) throw ghFail(r);
  return prItem(JSON.parse(r.out));
}
async function sources(p) {
  const kind = p.kind;
  const q = typeof p.q === 'string' ? p.q.trim().slice(0, 200) : '';
  const { abs, top } = await repoOf(p.repo);
  if (kind === 'branch') {
    const r = await taskGit.git(['for-each-ref', '--count=400', '--sort=-committerdate', '--format=%(refname)%09%(committerdate:unix)', 'refs/heads', 'refs/remotes/origin'], { cwd: abs });
    const seen = new Set(); const items = [];
    for (const line of (r.ok ? r.out : '').split('\n')) {
      const [ref, at] = line.split('\t');
      const local = ref && ref.startsWith('refs/heads/');
      const name = local ? ref.slice(11) : ref && ref.startsWith('refs/remotes/origin/') ? ref.slice(20) : '';
      if (!name || name === 'HEAD' || seen.has(name) || (q && !name.toLowerCase().includes(q.toLowerCase()))) continue;
      seen.add(name); items.push({ name, remote: !local, updatedAt: Number(at) * 1000 || null });
    }
    return { items: items.slice(0, 60) };
  }
  if (kind === 'pr') {
    const n = prNumberOf(q);
    if (n) return { items: [await viewPr(top, n)] };
    const r = await taskGit.gh(['pr', 'list', '--state', 'open', '--limit', '40', '--json', PR_FIELDS, ...(q ? [`--search=${q}`] : [])], { cwd: top, timeout: 20000 });
    if (!r.ok) throw ghFail(r);
    return { items: JSON.parse(r.out || '[]').map(prItem) };
  }
  if (kind !== 'issue') throw coded('BAD_PARAMS', 'kind 가 올바르지 않습니다');
  const lib = inj.issues ? inj.issues() : require('./orch').issuesLib();
  if (typeof p.id === 'string' && p.id) return { item: await lib.startInfo(p.id) };
  const cwd = relOf(abs);
  const res = await lib.METHODS.issueList({ cwds: cwd == null ? [] : [cwd] });
  let list = res.issues;
  if (q) { try { const more = await lib.searchLinear(q); const ids = new Set(list.map((x) => x.id)); list = list.concat(more.filter((x) => !ids.has(x.id))); } catch (_) { /* Linear 검색이 안 되면 받아 둔 목록만 */ } }
  const low = q.toLowerCase();
  const hit = (x) => !q || `${x.key} ${x.title} ${(x.source && x.source.url) || ''}`.toLowerCase().includes(low);
  return {
    items: list.filter((x) => x.status !== 'done' && (x.source.provider !== 'codingpt' || !x.cwd || x.cwd === cwd) && hit(x)).slice(0, 60)
      .map((x) => ({ id: x.id, key: x.key, title: x.title, status: x.status, provider: x.source.provider, url: x.source.url || null, linked: !!x.link })),
    sources: (res.sources || []).map((s) => ({ provider: s.provider, ok: s.ok, error: s.error })),
  };
}

// ── 셋업 스크립트 ─────────────────────────────────────────────────────────────
const setupFile = () => path.join(runtime.stateDir(), 'repo-setup.json');
const hashOf = (s) => crypto.createHash('sha256').update(String(s).trim()).digest('hex');
function setupRec(common) { const r = readJson(setupFile(), {})[common]; return { script: '', policy: 'run', wait: true, trusted: [], ...(r || {}) }; }
function saveSetupRec(common, rec) { const all = readJson(setupFile(), {}); all[common] = rec; writeJson(setupFile(), all); }
function readShared(dir) {
  try {
    const f = path.join(dir, SHARED_FILE);
    const st = fs.lstatSync(f);
    if (!st.isFile() || st.size > SCRIPT_MAX) return null;   // 심볼릭 링크는 따라가지 않는다
    const s = fs.readFileSync(f, 'utf8');
    return s.trim() ? s : null;
  } catch (_) { return null; }
}
function wireSetup(common, dir) {
  const rec = setupRec(common);
  const shared = readShared(dir);
  return { script: rec.script, policy: rec.policy, wait: rec.wait !== false,
    shared: shared ? { file: SHARED_FILE.split(path.sep).join('/'), script: shared, hash: hashOf(shared), trusted: rec.trusted.includes(hashOf(shared)) } : null };
}
async function setupGet(p) { const r = await repoOf(p.repo); return wireSetup(r.common, r.top); }
async function setupSave(p) {
  const r = await repoOf(p.repo);
  const rec = setupRec(r.common);
  if (p.script !== undefined) {
    if (typeof p.script !== 'string' || p.script.length > SCRIPT_MAX || p.script.includes('\0')) throw coded('BAD_PARAMS', '스크립트가 너무 깁니다');
    rec.script = p.script;
  }
  if (p.policy !== undefined) rec.policy = p.policy === 'skip' ? 'skip' : 'run';
  if (p.wait !== undefined) rec.wait = p.wait !== false;
  if (typeof p.trust === 'string') addTrust(rec, p.trust);
  saveSetupRec(r.common, rec);
  return wireSetup(r.common, r.top);
}
function addTrust(rec, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw coded('BAD_PARAMS', 'trust 가 올바르지 않습니다');
  rec.trusted = [...rec.trusted.filter((h) => h !== hash), hash].slice(-20);
}
function trustSetup(commonAbs, hash) { const rec = setupRec(commonAbs); addTrust(rec, hash); saveSetupRec(commonAbs, rec); }
/** 이 worktree 에서 돌 스크립트 — {script, origin:'mine'|'shared', hash, trusted, wait} | null. 내 것이 저장소 것보다 이긴다. */
function effectiveSetup(commonAbs, wtAbs) {
  const rec = setupRec(commonAbs);
  if (rec.script.trim()) return { script: rec.script, origin: 'mine', hash: hashOf(rec.script), trusted: true, wait: rec.wait !== false, policy: rec.policy };
  const shared = readShared(wtAbs);
  if (!shared) return null;
  return { script: shared, origin: 'shared', hash: hashOf(shared), trusted: rec.trusted.includes(hashOf(shared)), wait: rec.wait !== false, policy: rec.policy };
}
/** 스크립트 실행 → {ok, code, timedOut}. 로그는 logFile(0600, 앞부분 상한). 취소는 handle.stop(). */
function runScript({ script, dir, rootAbs, name, branch, file, logFile, onHandle }) {
  return new Promise((resolve) => {
    (async () => {
      const win = process.platform === 'win32';
      const body = win
        ? '@echo off\r\n' + script.split(/\r?\n/).map((l) => (l.trim() ? `call ${l.trim()}\r\nif errorlevel 1 exit /b %errorlevel%` : '')).join('\r\n') + '\r\n'
        : `set -e\n${script.replace(/\r\n/g, '\n')}\n`;
      const f = win ? file + '.cmd' : file;
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, body, { mode: 0o600 });
      const env = { ...((await taskGit.baseTools()).env || process.env), CODINGPT_ROOT_PATH: rootAbs, CODINGPT_WORKTREE_PATH: dir, CODINGPT_WORKSPACE_NAME: name, CODINGPT_BRANCH: branch, CI: process.env.CI || '' };
      if (!env.CI) delete env.CI;
      const fd = fs.openSync(logFile, 'w', 0o600);
      let size = 0; let done = false;
      const put = (d) => { if (done || size >= LOG_MAX) return; const b = d.slice(0, LOG_MAX - size); size += b.length; try { fs.writeSync(fd, b); } catch (_) { /* 디스크 가득 — 실행은 계속 */ } };
      const c = win ? spawn('cmd.exe', ['/d', '/c', f], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('/bin/bash', [f], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const kill = () => { try { if (win) c.kill(); else process.kill(-c.pid, 'SIGKILL'); } catch (_) { /* 이미 끝남 */ } };
      let timedOut = false; let stopped = false;
      const tm = setTimeout(() => { timedOut = true; kill(); }, SETUP_TIMEOUT_MS);
      if (onHandle) onHandle({ stop: () => { stopped = true; kill(); } });
      c.stdout.on('data', put); c.stderr.on('data', put);
      const end = (code) => { if (done) return; done = true; clearTimeout(tm); try { fs.closeSync(fd); } catch (_) { /* noop */ } resolve({ ok: code === 0 && !timedOut && !stopped, code, timedOut, stopped }); };
      c.on('error', (e) => { put(Buffer.from(String(e && e.message))); end(-1); });
      //  close 가 아니라 exit — 스크립트가 띄워 둔 서버가 출력을 물고 있어도 셋업은 끝난 것이다.
      c.on('exit', (code) => setTimeout(() => end(code == null ? -1 : code), 150));
    })().catch((e) => resolve({ ok: false, code: -1, error: e && e.message }));
  });
}
function tailFile(f, max = 24 * 1024) {
  try {
    const st = fs.statSync(f);
    const fd = fs.openSync(f, 'r');
    const n = Math.min(st.size, max);
    const b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, st.size - n);
    fs.closeSync(fd);
    return { text: b.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), truncated: st.size > n };
  } catch (_) { return { text: '', truncated: false }; }
}

// ── 빠른 명령(Orca terminal quick commands 의 모양·상한) ─────────────────────────
const quickFile = () => path.join(runtime.stateDir(), 'quick-commands.json');
const QUICK_MAX = 100; const LABEL_MAX = 80; const TEXT_MAX = 4000;
const quickAll = () => { const j = readJson(quickFile(), {}); return Array.isArray(j.items) ? j.items : []; };
function cleanQuick(c) {
  if (!c || typeof c !== 'object') throw coded('BAD_PARAMS', 'command 가 필요합니다');
  const label = typeof c.label === 'string' ? c.label.trim().slice(0, LABEL_MAX) : '';
  const prompt = c.action === 'agent-prompt';
  const body = String((prompt ? c.prompt : c.command) || '');
  if (!label || !body.trim()) throw coded('BAD_PARAMS', '이름과 내용이 필요합니다');
  if (body.length > TEXT_MAX || body.includes('\0')) throw coded('BAD_PARAMS', '내용은 4000자까지입니다');
  const cwd = c.scope && c.scope.type === 'repo' && typeof c.scope.cwd === 'string' ? c.scope.cwd.replace(/^\/+|\/+$/g, '').slice(0, 500) : null;
  return { id: typeof c.id === 'string' && /^[\w-]{1,80}$/.test(c.id) ? c.id : 'q_' + crypto.randomBytes(6).toString('hex'), label,
    action: prompt ? 'agent-prompt' : 'terminal-command',
    ...(prompt ? { agent: /^[a-z][a-z0-9-]{0,39}$/.test(String(c.agent)) ? c.agent : 'claude', prompt: body } : { command: body, appendEnter: c.appendEnter !== false }),
    scope: cwd != null ? { type: 'repo', cwd } : { type: 'global' } };
}
/** 작업 폴더(worktree)에서는 그 작업의 저장소 것이 보인다. */
function homeRepo(cwd) {
  try { for (const t of require('./tasks')._internals.load().items) for (const r of t.runs) if (r.cwd === cwd || r.dir === cwd) return t.repo.subdir ? `${t.repo.path}/${t.repo.subdir}` : t.repo.path; } catch (_) { /* noop */ }
  return cwd;
}
function quickList(p) {
  const cwd = typeof p.cwd === 'string' ? p.cwd.replace(/^\/+|\/+$/g, '') : '';
  const home = homeRepo(cwd);
  return { items: quickAll().filter((c) => p.all === true || c.scope.type !== 'repo' || c.scope.cwd === cwd || c.scope.cwd === home), repo: home };
}
function quickSave(p) {
  const c = cleanQuick(p.command);
  const items = quickAll();
  const i = items.findIndex((x) => x.id === c.id);
  if (i >= 0) items[i] = c; else { if (items.length >= QUICK_MAX) throw coded('BAD_PARAMS', '빠른 명령은 100개까지입니다'); items.push(c); }
  writeJson(quickFile(), { v: 1, items });
  return { command: c };
}
function quickRemove(p) { writeJson(quickFile(), { v: 1, items: quickAll().filter((x) => x.id !== p.id) }); return { ok: true }; }
async function quickRun(p) {
  const c = quickAll().find((x) => x.id === p.id);
  if (!c) throw coded('QUICK_GONE', '지워진 빠른 명령입니다');
  if (typeof p.cwd !== 'string' || !p.cwd) throw coded('BAD_PARAMS', 'cwd 가 필요합니다');
  if (!inj.quick) throw coded('BAD_PARAMS', '터미널 실행 경로가 없습니다');
  return inj.quick({ command: c, cwd: p.cwd, tid: Number.isInteger(p.tid) ? p.tid : null });
}

const HANDLERS = { 'task.sources': sources, 'task.setup.get': setupGet, 'task.setup.save': setupSave,
  'task.quick.list': quickList, 'task.quick.save': quickSave, 'task.quick.remove': quickRemove, 'task.quick.run': quickRun };
async function handle(method, params) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { handle, configure, HANDLERS, viewPr, prNumberOf, effectiveSetup, trustSetup, runScript, tailFile, hashOf };
