/**
 * cleanup — 정리·디스크(묶음 F-17). 안 쓰는 작업 폴더(git worktree)·저장 공간·터미널 자원.
 *
 *  task.clean.scan {repos:[cwd], refresh}   작업 폴더 목록(저장 안 한 변경·푸시 안 한 커밋·크기). 크기는 뒤에서 재며 다시 물으면 채워진다.
 *  task.clean.remove {items:[{key, fp, force}], confirm:true} → {jobId}
 *  task.clean.job {jobId}                    진행
 *  task.clean.store {id, confirm:true}       우리 폴더의 다시 만들 수 있는 것 비우기
 *  task.res.list {}                          터미널별 메모리·CPU
 *
 * 지우는 규칙
 *  · 기본으로 고르는 것은 '안전'(깨끗하고, 푸시·머지됐고, 오래 안 썼고, 아무것도 돌지 않는) 폴더뿐이다.
 *  · 저장 안 한 변경·푸시 안 한 커밋이 있으면 그 항목에 force 가 있어야 하고, 없으면 건너뛴다(데몬이 지우기 직전에 다시 본다).
 *  · 화면이 본 뒤 달라졌으면(fp) 건너뛴다. 일하는 에이전트가 있으면 force 로도 지우지 않는다.
 *  · 사용자가 직접 만든 worktree 는 브랜치를 지우지 않는다. 저장 안 한 변경은 지우기 전에 복구 참조로 남긴다.
 *  · 저장소의 본 폴더는 목록에 없다. 우리 폴더에서 비우는 것은 STORES 표에 적힌 것뿐이다.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const runtime = require('./runtime');
const taskGit = require('./task-git');

const coded = (code, message) => Object.assign(new Error(message), { code });
const IDLE_DAYS = 14;
const DAY = 86400000;
const SHELLS = /^-?(zsh|bash|sh|fish|login|tcsh|pwsh|powershell|cmd)(\.exe)?$/i;
const tasks = () => require('./tasks');
const T = () => tasks()._internals;
let inj = { now: () => Date.now(), panes: null };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }
const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
const under = (c, p) => c === p || c.startsWith(p + path.sep);
const homeAbs = (rel) => path.join(real(runtime.root()), ...String(rel || '').split('/'));
const keyOf = (abs) => crypto.createHash('sha1').update(abs).digest('hex').slice(0, 16);

function sh(bin, args, timeout) {
  return new Promise((resolve) => execFile(bin, args, { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') })));
}

// ── 터미널(어느 폴더에서 무엇이 도나) ─────────────────────────────────────────
async function panes() {
  if (inj.panes) return inj.panes();
  try {
    const out = await require('./pty').runTmux(['list-panes', '-a', '-F', '#{session_name}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}\t#{window_name}']);
    const seen = new Set(); const rows = [];
    for (const l of String(out).split('\n')) {
      const [session, pid, cmd, cwd, name] = l.replace(/\r$/, '').split('\t');
      if (!session || !/^cpt-/.test(session) || seen.has(pid)) continue;
      seen.add(pid);
      rows.push({ session, pid: parseInt(pid, 10) || 0, cmd: cmd || '', cwd: cwd || '', name: name || '' });
    }
    return rows;
  } catch (_) { return []; }
}

// ── 크기(뒤에서 하나씩) ────────────────────────────────────────────────────────
const sizes = new Map(); // abs → {at, kb, parts:[{name,kb}]}
const queue = []; let sizing = false;
function wantSize(abs, refresh) {
  const hit = sizes.get(abs);
  if ((!hit || refresh || inj.now() - hit.at > 30 * 60000) && !queue.includes(abs)) queue.push(abs);
  pump();
  return hit || null;
}
async function pump() {
  if (sizing || process.platform === 'win32') return;
  sizing = true;
  try {
    while (queue.length) {
      const abs = queue[0];
      const r = await sh('/usr/bin/du', ['-k', '-d', '1', '-x', abs], 120000);
      let kb = null; const parts = [];
      for (const l of r.out.split('\n')) {
        const m = /^(\d+)\t(.+)$/.exec(l);
        if (!m) continue;
        if (m[2] === abs) kb = Number(m[1]); else parts.push({ name: path.basename(m[2]), kb: Number(m[1]) });
      }
      parts.sort((a, b) => b.kb - a.kb);
      sizes.set(abs, { at: inj.now(), kb, parts: parts.slice(0, 6) });
      queue.shift();
    }
  } finally { sizing = false; }
}

// ── git 증거 ─────────────────────────────────────────────────────────────────
async function evidence(dir, { base, branch } = {}) {
  const ev = { dirty: null, unpushed: null, head: null, lastCommitAt: null, error: null };
  try {
    ev.dirty = (await taskGit.statusItems(dir, { timeout: 20000 })).length;
    const h = await taskGit.git(['log', '-1', '--format=%H %ct'], { cwd: dir });
    if (h.ok) { const [sha, ct] = h.out.trim().split(' '); ev.head = sha; ev.lastCommitAt = (Number(ct) || 0) * 1000 || null; }
    // 어느 원격에도, 그리고 이 브랜치 말고 다른 로컬 브랜치에도 없는 커밋 = 지우면 잃을 수 있는 것.
    const args = ['rev-list', '--count', 'HEAD', '--not', '--remotes'];
    if (branch) args.push(`--exclude=${branch}`);
    args.push('--branches');
    const c = await taskGit.git(args, { cwd: dir, timeout: 20000 });
    if (c.ok) ev.unpushed = parseInt(c.out.trim(), 10) || 0;
    if (base && ev.unpushed) {
      const anc = await taskGit.git(['merge-base', '--is-ancestor', 'HEAD', base], { cwd: dir });
      if (anc.ok) ev.unpushed = 0;
    }
  } catch (e) { ev.error = String((e && e.message) || e).slice(0, 160); }
  return ev;
}
const fpOf = (x) => crypto.createHash('sha1').update([x.head, x.dirty, x.unpushed, x.branch].join('|')).digest('hex').slice(0, 12);

/** 화면·지우기가 같이 쓰는 판정(순수). tier: ready(기본 선택) | review(직접 골라야) | blocked(못 지움) */
function judge(x, now) {
  const blockers = []; const warns = [];
  if (x.locked) blockers.push('locked');
  if (x.busy) blockers.push('busy');
  if (x.op) blockers.push('op');
  if (x.error || x.dirty == null || x.unpushed == null) blockers.push('unknown');
  if (x.active) warns.push('active');
  if (x.dirty > 0) warns.push('dirty');
  if (x.unpushed > 0) warns.push('unpushed');
  if (x.terminals > 0) warns.push('terminal');
  const idleDays = x.lastAt ? Math.floor((now - x.lastAt) / DAY) : null;
  if (idleDays == null || idleDays < IDLE_DAYS) warns.push('recent');
  const tier = blockers.length ? 'blocked' : warns.length ? 'review' : 'ready';
  return { blockers, warns, tier, idleDays, needsForce: warns.some((w) => w === 'dirty' || w === 'unpushed') };
}

async function collect(repos) {
  const now = inj.now();
  const list = new Map(); // abs → row
  const tops = new Map(); // common → top
  const wtRoot = real(T().worktreesDir());
  for (const t of T().load().items) {
    for (const r of t.runs || []) {
      if (!r.dir) continue;
      const abs = homeAbs(r.dir);
      if (!fs.existsSync(abs)) continue;
      list.set(real(abs), {
        kind: 'task', title: t.title || String(t.prompt || '').split('\n')[0].slice(0, 80) || r.branch, repo: t.repo.name, repoPath: t.repo.path, branch: r.branch, base: t.base || null,
        taskId: t.id, runId: r.id, runState: r.state, taskState: t.state, op: !!r.op, agent: r.agent, pinned: false,
        active: ['creating', 'launching', 'running', 'review_ready', 'merging'].includes(r.state),
        lastAt: r.updatedAt || t.updatedAt || null,
      });
      tops.set(t.repo.common || t.repo.path, homeAbs(t.repo.path));
    }
  }
  for (const c of (Array.isArray(repos) ? repos : []).slice(0, 40)) {
    if (typeof c !== 'string') continue;
    let abs; try { abs = require('./fs').safeResolve(c); } catch (_) { continue; }
    if (!fs.existsSync(abs)) continue;
    const info = await taskGit.repoInfo(abs).catch(() => null);
    if (info && !tops.has(info.common)) tops.set(info.common, info.top);
  }
  for (const top of tops.values()) {
    if (!fs.existsSync(top)) continue;
    const wts = await taskGit.worktreeList(top).catch(() => []);
    const main = wts[0] ? wts[0].path : null;
    for (const w of wts.slice(1)) {
      if (!fs.existsSync(w.path) || w.path === main) continue;
      const had = list.get(w.path);
      if (had) { had.top = main || top; had.locked = !!w.locked; continue; }
      list.set(w.path, { kind: under(w.path, wtRoot) ? 'orphan' : 'linked', title: path.basename(w.path), repo: path.basename(main || top), repoPath: T().relHome(main || top), top: main || top, branch: String(w.branch || '').replace(/^refs\/heads\//, '') || null, locked: !!w.locked, lastAt: null, active: false });
    }
  }
  const ps = await panes();
  const rows = [];
  const ents = [...list.entries()];
  let i = 0;
  const one = async () => {
    while (i < ents.length) {
      const [abs, x] = ents[i++];
      const ev = await evidence(abs, { base: x.base, branch: x.branch });
      const mine = ps.filter((p) => p.cwd && under(real(p.cwd), abs));
      const row = { key: keyOf(abs), path: T().relHome(abs) || abs, abs, ...x, ...ev };
      let mt = null; try { mt = fs.statSync(abs).mtimeMs; } catch (_) { mt = null; }
      row.lastAt = Math.max(Number(x.lastAt) || 0, ev.lastCommitAt || 0, x.kind === 'task' ? 0 : mt || 0) || null;
      row.terminals = mine.length;
      row.busy = mine.some((p) => !SHELLS.test(p.cmd)) && agentBusy(x, mine);
      if (mine.some((p) => !SHELLS.test(p.cmd))) row.running = true;
      rows.push(Object.assign(row, judge(row, now), { fp: fpOf(row) }));
    }
  };
  await Promise.all([one(), one(), one(), one()]);
  return rows;
}
/** 지금 일하는 중인가 — 작업이면 에이전트 상태, 그 밖에는 셸이 아닌 것이 돌고 있으면 일하는 것으로 본다(안전한 쪽). */
function agentBusy(x) {
  if (x.kind !== 'task') return true;
  try {
    const t = T().load().items.find((a) => a.id === x.taskId); const r = t && t.runs.find((a) => a.id === x.runId);
    const st = r && r.tsession ? require('./agent-state').rawStateOf(r.tsession) : null;
    return st ? st === 'working' : !!r && ['creating', 'launching', 'merging'].includes(r.state);
  } catch (_) { return true; }
}
const pick = (x) => { const { abs, top, common, lastCommitAt, ...o } = x; return o; };

let lastScan = null; let scanning = null;
async function rpcScan(p) {
  const refresh = p.refresh === true;
  if (!lastScan || refresh || inj.now() - lastScan.at > 15000) {
    if (!scanning) scanning = collect(p.repos).then((rows) => { lastScan = { at: inj.now(), rows }; }).finally(() => { scanning = null; });
    await scanning;
  }
  const rows = lastScan.rows.map((x) => { const s = wantSize(x.abs, refresh && !sizing); return { ...pick(x), kb: s ? s.kb : null, parts: s ? s.parts : [], sized: !!s }; });
  const stores = await storeList(refresh);
  return { at: lastScan.at, idleDays: IDLE_DAYS, rows, stores, sizing: queue.length, total: rows.reduce((a, b) => a + (b.kb || 0), 0), disk: disk() };
}
function disk() { try { const s = fs.statfsSync(os.homedir()); return { freeKb: Math.floor((s.bavail * s.bsize) / 1024), totalKb: Math.floor((s.blocks * s.bsize) / 1024) }; } catch (_) { return null; } }

// ── 저장 공간(우리 폴더) ─────────────────────────────────────────────────────
// clear: 비울 수 있는 것만 true. 여기 없는 이름은 절대 지우지 않는다.
const STORES = [
  { id: 'vm', names: ['vm', 'linux-cache', 'linux-seed.dmg', 'desktop-vm.log', 'desktop-vm-linux.log', 'desktop-vm-macos.log', 'desktop.json'], clear: true },
  { id: 'vault', names: [path.join('conv', 'vault')], clear: true },
  { id: 'usage', names: ['usage'], clear: true },
  { id: 'discarded', names: ['git-discarded'], clear: true },
  { id: 'frames', names: ['tmp-frames'], clear: true },
  { id: 'attachments', names: ['attachments', 'drops', 'issue-files'], clear: false },
  { id: 'conv', names: ['conv'], clear: false, minus: path.join('conv', 'vault') },
];
async function storeList(refresh) {
  const root = runtime.stateDir();
  const out = [];
  for (const s of STORES) {
    let kb = 0; let pending = false; let any = false;
    for (const n of s.names) {
      const abs = path.join(root, n);
      let st = null; try { st = fs.lstatSync(abs); } catch (_) { continue; }
      if (st.isSymbolicLink()) continue;
      any = true;
      if (st.isFile()) { kb += Math.ceil(st.size / 1024); continue; }
      const z = wantSize(abs, refresh && !sizing);
      if (!z) pending = true; else kb += z.kb || 0;
    }
    if (s.minus) { const z = sizes.get(path.join(root, s.minus)); if (z) kb = Math.max(0, kb - (z.kb || 0)); }
    if (any) out.push({ id: s.id, kb: pending ? null : kb, clear: s.clear, names: s.names });
  }
  return out;
}
async function rpcStore(p) {
  const s = STORES.find((x) => x.id === p.id);
  if (!s || !s.clear) throw coded('BAD_PARAMS', '비울 수 없는 항목입니다');
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const root = real(runtime.stateDir());
  for (const n of s.names) {
    const abs = path.join(root, n);
    let st = null; try { st = fs.lstatSync(abs); } catch (_) { continue; }
    if (st.isSymbolicLink() || !under(real(abs), root)) continue;
    await fs.promises.rm(abs, { recursive: true, force: true });
    sizes.delete(abs); sizes.delete(path.join(runtime.stateDir(), n));
  }
  return { ok: true };
}

// ── 지우기 ───────────────────────────────────────────────────────────────────
const jobs = new Map();
async function rpcRemove(p) {
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const items = (Array.isArray(p.items) ? p.items : []).filter((x) => x && typeof x.key === 'string').slice(0, 200);
  if (!items.length) throw coded('BAD_PARAMS', '지울 작업 폴더를 골라 주세요');
  if ([...jobs.values()].some((j) => j.state === 'running')) throw coded('CLEAN_BUSY', '이미 정리하는 중입니다');
  const job = { id: 'cj_' + crypto.randomBytes(5).toString('hex'), state: 'running', total: items.length, done: 0, current: null, results: [] };
  jobs.set(job.id, job);
  while (jobs.size > 10) jobs.delete(jobs.keys().next().value);
  (async () => {
    for (const it of items) {
      const row = lastScan && lastScan.rows.find((x) => x.key === it.key);
      job.current = row ? row.title : it.key;
      let res;
      try { res = row ? await removeOne(row, it) : { ok: false, code: 'NOT_FOUND' }; } catch (e) { res = { ok: false, code: (e && e.code) || 'REMOVE_FAILED', message: String((e && e.message) || e).slice(0, 200) }; }
      job.results.push({ key: it.key, title: job.current, ...res });
      job.done += 1;
    }
    job.current = null; job.state = 'done';
    lastScan = null;
  })();
  return { jobId: job.id };
}
async function removeOne(row, it) {
  if (!fs.existsSync(row.abs)) return { ok: true, gone: true };
  // 지우기 직전에 다시 본다 — 화면이 본 것과 다르면 멈춘다.
  const ev = await evidence(row.abs, { base: row.base, branch: row.branch });
  const ps = (await panes()).filter((x) => x.cwd && under(real(x.cwd), row.abs));
  const now = { ...row, ...ev, terminals: ps.length, busy: ps.some((x) => !SHELLS.test(x.cmd)) && agentBusy(row) };
  const j = judge(now, inj.now());
  if (j.blockers.length) return { ok: false, code: j.blockers[0] === 'busy' ? 'AGENT_BUSY' : 'BLOCKED', blockers: j.blockers };
  if (fpOf(now) !== it.fp) return { ok: false, code: 'CHANGED' };
  if (j.needsForce && it.force !== true) return { ok: false, code: 'NEEDS_FORCE', warns: j.warns };
  const force = it.force === true && j.needsForce;
  if (row.kind === 'task') {
    const t = T().load().items.find((x) => x.id === row.taskId); const r = t && t.runs.find((x) => x.id === row.runId);
    if (!r) return { ok: false, code: 'NOT_FOUND' };
    if (['running', 'review_ready', 'failed'].includes(r.state)) {
      await tasks().rpc('task.discard', { taskId: t.id, runId: r.id, opId: crypto.randomUUID(), force });
      const until = inj.now() + 180000;
      while (r.op && inj.now() < until) await new Promise((ok) => setTimeout(ok, 400));
    } else await T().cleanupRun(t, r, { force });
    if (fs.existsSync(row.abs)) return { ok: false, code: 'REMOVE_FAILED', message: r.error && r.error.message };
    return { ok: true, recovery: (r.cleanup && r.cleanup.recoveryRef) || null };
  }
  const top = row.top;
  if (!top || real(top) === row.abs) return { ok: false, code: 'BLOCKED', blockers: ['main'] };
  let recovery = null;
  if (ev.dirty > 0 || ev.unpushed > 0) {
    const snap = ev.dirty > 0 ? await snapshot(row.abs) : null;
    if (ev.dirty > 0 && !snap) return { ok: false, code: 'SNAPSHOT_FAILED' };
    const sha = snap || ev.head;
    const ref = `refs/codingpt/cleaned/${row.key}-${inj.now()}`;
    const u = sha ? await taskGit.git(['update-ref', ref, sha], { cwd: top }) : { ok: false };
    if (!u.ok) return { ok: false, code: 'SNAPSHOT_FAILED' };
    recovery = ref;
  }
  const rm = await taskGit.git(['worktree', 'remove', ...(force ? ['--force'] : []), '--', row.abs], { cwd: top, timeout: 180000 });
  if (fs.existsSync(row.abs)) return { ok: false, code: 'REMOVE_FAILED', message: String(rm.err || '').split('\n')[0].slice(0, 200), recovery };
  return { ok: true, recovery, branchKept: row.branch };
}
/** 저장 안 한 변경을 커밋 객체로(임시 인덱스 — 작업 트리·브랜치는 그대로). .gitignore 된 파일은 담기지 않는다. */
async function snapshot(dir) {
  const idx = path.join(os.tmpdir(), `cpt-clean-${process.pid}-${crypto.randomBytes(4).toString('hex')}.idx`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    const g = (a, o = {}) => taskGit.git(a, { cwd: dir, ...o });
    if (!(await g(['read-tree', 'HEAD'], { env })).ok) return null;
    if (!(await g(['add', '-A', '--', '.'], { env, timeout: 60000 })).ok) return null;
    const tree = await g(['write-tree'], { env });
    if (!tree.ok) return null;
    const c = await g(['commit-tree', tree.out.trim(), '-p', 'HEAD', '-m', 'codingpt: 정리하기 전 저장 안 한 변경']);
    return c.ok ? c.out.trim() : null;
  } finally { try { fs.rmSync(idx, { force: true }); } catch (_) { /* noop */ } }
}
function rpcJob(p) {
  const j = jobs.get(String(p.jobId || ''));
  if (!j) throw coded('NOT_FOUND', '정리 기록이 없습니다');
  return { ...j, results: j.results.slice() };
}

// ── 터미널 자원 ──────────────────────────────────────────────────────────────
async function rpcRes() {
  if (process.platform === 'win32') return { supported: false, rows: [] };
  const [ps, all] = await Promise.all([sh('/bin/ps', ['-axo', 'pid=,ppid=,rss=,pcpu=,comm='], 8000), panes()]);
  const kids = new Map(); const info = new Map();
  for (const l of ps.out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(l);
    if (!m) continue;
    const pid = Number(m[1]); const pp = Number(m[2]);
    info.set(pid, { rss: Number(m[3]), cpu: Number(m[4]), comm: path.basename(m[5]) });
    if (!kids.has(pp)) kids.set(pp, []);
    kids.get(pp).push(pid);
  }
  const root = real(runtime.root());
  const rows = all.map((x) => {
    let kb = 0; let cpu = 0; let procs = 0; let top = null;
    const st = [x.pid]; const seen = new Set();
    while (st.length) {
      const pid = st.pop(); if (seen.has(pid)) continue; seen.add(pid);
      const i = info.get(pid); if (i) { kb += i.rss; cpu += i.cpu; procs += 1; if (pid !== x.pid && (!top || i.rss > top.rss)) top = i; }
      for (const k of kids.get(pid) || []) st.push(k);
    }
    const m = /^(cpt-.+)--t-(\d+)$/.exec(x.session);
    const abs = real(x.cwd || '');
    return { session: x.session, tid: m ? Number(m[2]) : null, name: x.name, cmd: x.cmd, cwd: under(abs, root) ? path.relative(root, abs).split(path.sep).join('/') : abs, kb, cpu: Math.round(cpu * 10) / 10, procs, top: top ? top.comm : null, shell: SHELLS.test(x.cmd) };
  }).sort((a, b) => b.kb - a.kb);
  const self = info.get(process.pid);
  return { supported: true, rows, totalKb: rows.reduce((a, b) => a + b.kb, 0), daemonKb: self ? self.rss : null, memKb: Math.floor(os.totalmem() / 1024), freeKb: Math.floor(os.freemem() / 1024) };
}

module.exports = {
  configure, judge, IDLE_DAYS, STORES,
  HANDLERS: { 'task.clean.scan': rpcScan, 'task.clean.remove': rpcRemove, 'task.clean.job': rpcJob, 'task.clean.store': rpcStore, 'task.res.list': rpcRes },
  _internals: { evidence, collect, removeOne, snapshot, setScan: (rows) => { lastScan = { at: Date.now(), rows }; } },
};
