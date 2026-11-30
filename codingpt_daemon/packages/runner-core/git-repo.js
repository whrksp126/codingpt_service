/**
 * git-repo.js — Git 패널(변경·스테이지·커밋·브랜치·동기화·충돌·기록·stash)의 데몬 쪽 정본.
 *  설계: docs/orca-parity-plan.md §3 #2. 화면 = PC git-panel.js · 앱 workspace/git/*.
 *
 * task-git.js 는 "git 을 어떻게 안전하게 부르나"(PATH·출력 형식·락·데드라인), tasks.js 는 에이전트 작업(worktree)의
 *  상태기계다. 이 파일은 **어느 폴더든**(작업이든 일반 폴더든) 그 저장소를 사람이 다루는 표면이다.
 *
 * 규율
 *  · 경로는 전부 저장소 꼭대기(top) 기준 상대경로이고, 쓰기 전에 top 안인지 확인한다. pathspec 은 literal 로만
 *    해석한다(GIT_LITERAL_PATHSPECS — `*`·`:(…)` 가 든 파일 이름이 다른 파일을 건드리지 않게).
 *  · 되돌릴 수 없는 동작(폐기·강제 푸시·하드 리셋·삭제·버리기·푸시한 커밋 amend)은 `confirm:true` 가 없으면
 *    CONFIRM_REQUIRED 로 거절한다 — 화면이 확인을 빼먹어도 데몬이 막는다.
 *  · 폐기하는 파일은 먼저 `<stateDir>/git-discarded/<id>/` 로 옮겨 적는다 → git.repo.discard.undo 로 되돌린다(7일).
 *  · 변이는 전부 op: 저장소별로 한 줄로 세우고, 8초 안에 끝나면 결과를, 아니면 running 을 돌려준다(git.repo.op 로 기다린다).
 *    같은 opId 가 다시 오면 다시 실행하지 않고 그 op 를 돌려준다(전송 재시도 = 이중 실행 방지).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const runtime = require('./runtime');
const tg = require('./task-git');

const { codedError } = tg;

const ENTRY_MAX = 5000;
const UNTRACKED_STAT_MAX = 300;
const DIFF_TOTAL_MAX = 600 * 1024;
const DIFF_FILE_MAX = 150 * 1024;
const DIFF_SINGLE_MAX = 1024 * 1024;
const DIFF_FILES_MAX = 300;
const PATHS_MAX = 5000;
const OP_WAIT_MS = 8000;
const OP_KEEP_MS = 30 * 60 * 1000;
const BACKUP_KEEP_MS = 7 * 24 * 3600 * 1000;
const BACKUP_MAX_BYTES = 512 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const LIT = { GIT_LITERAL_PATHSPECS: '1', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' };
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '-M'];

const g = (args, o = {}) => tg.git(args, { ...o, env: { ...LIT, ...(o.env || {}) } });
const z = (out) => String(out || '').split('\0').filter((s) => s !== '');
const tailOf = (r, n = 400) => (r.err || r.out || '').trim().slice(-n);

// ── 저장소 찾기 ───────────────────────────────────────────────────────────────
function inside(child, parent) { return child === parent || child.startsWith(parent + path.sep); }

/** cwd → {abs, top, common, subdir}. 저장소가 아니면 null, 허용 밖이면 NOT_A_REPO. */
async function openRepo(p) {
  if (typeof p.cwd !== 'string' || p.cwd.length > 4096) throw codedError('BAD_PARAMS', 'cwd 가 필요합니다');
  const fsLib = require('./fs');
  let abs;
  try { abs = fsLib.safeResolve(p.cwd); } catch (_) { throw codedError('NOT_A_REPO', '이 폴더는 열 수 없습니다'); }
  if (!fs.existsSync(abs)) throw codedError('FOLDER_MISSING', '폴더를 찾을 수 없습니다');
  const tl = await tg.baseTools();
  if (!tl.git.ok) throw codedError(tl.git.error || 'GIT_MISSING', '이 PC 에 git 이 없습니다');
  const info = await tg.repoInfo(abs);
  if (!info) return { abs, top: null };
  // 저장소 꼭대기가 허용 범위 밖이면(홈 위 등) 다루지 않는다.
  try { fsLib.safeResolve(info.top); } catch (_) { throw codedError('NOT_A_REPO', '허용된 폴더 밖의 저장소입니다'); }
  return { abs, ...info };
}
async function mustRepo(p) {
  const r = await openRepo(p);
  if (!r.top) throw codedError('NOT_A_REPO', 'git 저장소가 아닙니다');
  return r;
}

/** 저장소 상대경로 검사 — 절대경로·`..`·NUL·.git 내부 금지. */
function cleanPath(v) {
  if (typeof v !== 'string' || !v || v.length > 4096 || v.includes('\0')) throw codedError('BAD_PARAMS', '경로가 올바르지 않습니다');
  if (path.isAbsolute(v) || /^[A-Za-z]:/.test(v)) throw codedError('BAD_PARAMS', '허용되지 않은 경로입니다');
  const segs = v.split('/');
  if (segs.some((s) => s === '..' || s === '.') || segs[0] === '.git') throw codedError('BAD_PARAMS', '허용되지 않은 경로입니다');
  return v;
}
function cleanPaths(v) {
  if (!Array.isArray(v) || !v.length || v.length > PATHS_MAX) throw codedError('BAD_PARAMS', 'paths 가 필요합니다');
  return v.map(cleanPath);
}
/** 실제 파일을 읽거나 쓰기 전에 — 부모 폴더의 realpath 가 저장소 안이어야 한다(심링크 탈출 금지). */
function absIn(top, rel) {
  const abs = path.join(top, ...cleanPath(rel).split('/'));
  let dir = path.dirname(abs);
  for (;;) {
    if (fs.existsSync(dir)) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  let real;
  try { real = fs.realpathSync(dir); } catch (_) { throw codedError('BAD_PARAMS', '허용되지 않은 경로입니다'); }
  if (!inside(real, top)) throw codedError('BAD_PARAMS', '저장소 밖을 가리키는 경로입니다');
  return abs;
}
function refName(v, what = '브랜치') {
  if (typeof v !== 'string' || !v || v.length > 200 || v.startsWith('-') || v.startsWith('/') || v.endsWith('/') || v.endsWith('.lock')
    || /[\s~^:?*[\\\x00-\x1f\x7f]/.test(v) || v.includes('..') || v.includes('@{') || v === '@') throw codedError('BAD_PARAMS', `${what} 이름이 올바르지 않습니다`);
  return v;
}
function shaOf(v) {
  if (typeof v !== 'string' || !/^[0-9a-f]{7,64}$/i.test(v)) throw codedError('BAD_PARAMS', '커밋이 올바르지 않습니다');
  return v;
}
function needConfirm(p, why) {
  if (p.confirm !== true) throw codedError('CONFIRM_REQUIRED', why || '확인이 필요한 동작입니다');
}

// ── 상태 ─────────────────────────────────────────────────────────────────────
const CONFLICT = { UU: 'both_modified', AA: 'both_added', DD: 'both_deleted', AU: 'added_by_us', UA: 'added_by_them', DU: 'deleted_by_us', UD: 'deleted_by_them' };
const LETTER = (c) => (c === 'A' || c === 'D' || c === 'R' || c === 'C' ? c : c === 'T' ? 'M' : 'M');

/** `status --porcelain=v2 --branch -z` → {head, branch, detached, upstream, ahead, behind, items} */
function parseStatusV2(out) {
  const parts = String(out || '').split('\0');
  const r = { head: null, branch: null, detached: false, upstream: null, ahead: null, behind: null, items: [] };
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    if (!s) continue;
    if (s.startsWith('# ')) {
      let m;
      if ((m = /^# branch\.oid (.+)$/.exec(s))) r.head = m[1] === '(initial)' ? null : m[1];
      else if ((m = /^# branch\.head (.+)$/.exec(s))) { r.detached = m[1] === '(detached)'; r.branch = r.detached ? null : m[1]; } else if ((m = /^# branch\.upstream (.+)$/.exec(s))) r.upstream = m[1];
      else if ((m = /^# branch\.ab \+(\d+) -(\d+)$/.exec(s))) { r.ahead = +m[1]; r.behind = +m[2]; }
      continue;
    }
    const kind = s[0];
    if (kind === '?') { r.items.push({ kind, path: s.slice(2) }); continue; }
    if (kind === '1') {
      const m = /^1 (..) (\S+) \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(s);
      if (m) r.items.push({ kind, xy: m[1], sub: m[2], path: m[3] });
    } else if (kind === '2') {
      const m = /^2 (..) (\S+) \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(s);
      if (m) r.items.push({ kind, xy: m[1], sub: m[2], path: m[3], oldPath: parts[i + 1] || null });
      i += 1;
    } else if (kind === 'u') {
      const m = /^u (..) (\S+) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(s);
      if (m) r.items.push({ kind, xy: m[1], sub: m[2], path: m[3] });
    }
  }
  return r;
}

/** `diff --numstat -z -M` → Map(path → {additions, deletions, binary}). 이름 변경은 `a\td\t\0old\0new\0` 로 온다. */
function parseNumstatRenameZ(out) {
  const parts = String(out || '').split('\0');
  const map = new Map();
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    let file = m[3];
    if (file === '') { file = parts[i + 2] || ''; i += 2; }
    if (file) map.set(file, { additions: binary ? 0 : +m[1], deletions: binary ? 0 : +m[2], binary });
  }
  return map;
}
/** `diff --name-status -z -M` → [{status, path, oldPath?}] */
function parseNameStatusRenameZ(out) {
  const parts = z(out);
  const items = [];
  for (let i = 0; i < parts.length;) {
    const st = parts[i][0];
    if (st === 'R' || st === 'C') { items.push({ status: st, oldPath: parts[i + 1], path: parts[i + 2] }); i += 3; } else { items.push({ status: LETTER(st), path: parts[i + 1] }); i += 2; }
  }
  return items.filter((x) => x.path);
}

async function gitDirOf(top) {
  const r = await g(['rev-parse', '--absolute-git-dir'], { cwd: top });
  return r.ok ? r.out.trim() : null;
}
function readText(f, max = 20000) {
  try { return fs.readFileSync(f, 'utf8').slice(0, max); } catch (_) { return null; }
}
/** 진행 중인 병합/리베이스/체리픽/되돌리기. 없으면 null. */
function operationOf(gitDir) {
  if (!gitDir) return null;
  const has = (n) => fs.existsSync(path.join(gitDir, n));
  for (const d of ['rebase-merge', 'rebase-apply']) {
    if (!has(d)) continue;
    const num = (n) => { const v = parseInt(readText(path.join(gitDir, d, n), 20) || '', 10); return Number.isFinite(v) ? v : null; };
    const merge = d === 'rebase-merge';
    if (!merge && fs.existsSync(path.join(gitDir, d, 'applying'))) return { kind: 'am', step: num('next'), total: num('last'), branch: null };
    const name = (readText(path.join(gitDir, d, 'head-name'), 400) || '').trim().replace(/^refs\/heads\//, '');
    return { kind: 'rebase', step: num(merge ? 'msgnum' : 'next'), total: num(merge ? 'end' : 'last'), branch: name || null };
  }
  const msg = () => {
    const t = readText(path.join(gitDir, 'MERGE_MSG'));
    return t ? t.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim() : '';
  };
  if (has('MERGE_HEAD')) return { kind: 'merge', message: msg() };
  if (has('CHERRY_PICK_HEAD')) return { kind: 'cherry-pick', message: msg() };
  if (has('REVERT_HEAD')) return { kind: 'revert', message: msg() };
  return null;
}

async function defaultBaseOf(top, current) {
  const h = await g(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], { cwd: top });
  if (h.ok && h.out.trim()) return h.out.trim();
  for (const n of ['origin/main', 'origin/master', 'main', 'master', 'develop']) {
    if (n === current) continue;
    if (await tg.refExists(top, (n.startsWith('origin/') ? 'refs/remotes/' : 'refs/heads/') + n)) return n;
  }
  return null;
}

/** status + numstat → entries[]. 한 파일이 스테이지·변경 양쪽에 있으면 항목도 둘이다. */
async function readEntries(top) {
  const st = await g(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=none'], { cwd: top, timeout: 30000 });
  if (!st.ok) throw codedError(st.timedOut ? 'TIMEOUT' : 'GIT_FAILED', `git status 실패: ${tailOf(st, 200)}`);
  const s = parseStatusV2(st.out);
  const [un, ca] = await Promise.all([
    g(['diff', '--numstat', '-z', ...DIFF_FLAGS], { cwd: top, timeout: 30000 }),
    g(['diff', '--cached', '--numstat', '-z', ...DIFF_FLAGS], { cwd: top, timeout: 30000 }),
  ]);
  const uStat = parseNumstatRenameZ(un.ok ? un.out : '');
  const cStat = parseNumstatRenameZ(ca.ok ? ca.out : '');
  const entries = [];
  let stats = 0; let total = 0;
  const add = (e) => { total += 1; if (entries.length < ENTRY_MAX) entries.push(e); };
  const statOf = (m, p) => { const v = m.get(p); return v ? { additions: v.additions, deletions: v.deletions, ...(v.binary ? { binary: true } : {}) } : { additions: 0, deletions: 0 }; };
  for (const it of s.items) {
    if (it.kind === '?') {
      let x = { additions: 0, deletions: 0 };
      if (stats < UNTRACKED_STAT_MAX) { stats += 1; const v = tg.untrackedStat(path.join(top, it.path)); x = { additions: v.additions, deletions: 0, ...(v.binary ? { binary: true } : {}) }; }
      add({ path: it.path, area: 'untracked', status: 'U', ...x });
      continue;
    }
    const sub = it.sub && it.sub[0] === 'S' ? { submodule: true } : {};
    if (it.kind === 'u') { add({ path: it.path, area: 'conflict', status: '!', conflict: CONFLICT[it.xy] || 'both_modified', additions: 0, deletions: 0, ...sub }); continue; }
    const X = it.xy[0]; const Y = it.xy[1];
    if (X !== '.') add({ path: it.path, ...(it.oldPath && (X === 'R' || X === 'C') ? { oldPath: it.oldPath } : {}), area: 'staged', status: LETTER(X), ...statOf(cStat, it.path), ...sub });
    if (Y !== '.') add({ path: it.path, ...(it.oldPath && (Y === 'R' || Y === 'C') ? { oldPath: it.oldPath } : {}), area: 'unstaged', status: LETTER(Y), ...statOf(uStat, it.path), ...sub });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ...s, items: undefined, entries, total };
}

async function rpcState(p) {
  const repo = await openRepo(p);
  if (!repo.top) return { repo: false };
  const { top } = repo;
  const s = await readEntries(top);
  const gitDir = await gitDirOf(top);
  const remotes = await g(['remote'], { cwd: top });
  const remoteNames = remotes.ok ? remotes.out.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  const url = remoteNames.length ? await g(['config', '--get', `remote.${remoteNames.includes('origin') ? 'origin' : remoteNames[0]}.url`], { cwd: top }) : null;
  const stash = await g(['stash', 'list', '--format=%H'], { cwd: top });
  const last = s.head ? await g(['log', '-1', '--format=%H%x00%s%x00%an%x00%at%x00%b'], { cwd: top }) : null;
  let lastCommit = null;
  if (last && last.ok) {
    const [sha, subject, author, at, body] = last.out.replace(/\n$/, '').split('\0');
    lastCommit = { sha, subject: subject || '', author: author || '', at: (+at || 0) * 1000, body: (body || '').trim().slice(0, 4000) };
  }
  // 마지막 커밋이 이미 원격에 있는가(있으면 amend·되돌리기가 강제 푸시로 이어진다).
  let lastPushed = false;
  if (s.upstream && s.head) lastPushed = (s.ahead || 0) === 0;
  else if (s.head && remoteNames.length) { const c = await g(['branch', '-r', '--contains', s.head, '--format=%(refname)'], { cwd: top }); lastPushed = c.ok && !!c.out.trim(); }
  const base = p.base ? ((await tg.refExists(top, refName(p.base, '기준'))) ? p.base : await defaultBaseOf(top, s.branch)) : await defaultBaseOf(top, s.branch);
  // 갈라졌지만 원격에만 있는 커밋이 전부 내 커밋의 옛 사본이면(amend·rebase 뒤) 강제 푸시(lease)가 맞는 다음 행동이다.
  let leasePush = false;
  if (s.ahead > 0 && s.behind > 0) {
    const c = await g(['rev-list', '--count', '--cherry-pick', '--right-only', 'HEAD...@{upstream}'], { cwd: top, timeout: 10000 });
    leasePush = c.ok && c.out.trim() === '0';
  }
  let baseAhead = null; let baseBehind = null;
  if (base && s.head) {
    const c = await g(['rev-list', '--left-right', '--count', `${base}...HEAD`], { cwd: top, timeout: 10000 });
    if (c.ok) [baseBehind, baseAhead] = c.out.trim().split(/\s+/).map((n) => +n || 0);
  }
  // 업스트림이 설정돼 있는데 원격에서 사라졌으면 porcelain 은 upstream 만 주고 ab 를 안 준다.
  const out = {
    repo: true, top: relish(top), name: path.basename(top), subdir: repo.subdir || '',
    branch: s.branch, detached: s.detached, head: s.head, upstream: s.upstream, upstreamGone: !!(s.upstream && s.ahead == null && s.head),
    ahead: s.ahead || 0, behind: s.behind || 0, leasePush, base, baseAhead, baseBehind,
    remotes: remoteNames, remoteUrl: url && url.ok ? safeUrl(url.out.trim()) : null,
    operation: operationOf(gitDir), stashes: stash.ok ? stash.out.split('\n').filter(Boolean).length : 0,
    lastCommit, lastPushed, linked: gitDir ? !path.resolve(gitDir).endsWith(`${path.sep}.git`) : false,
    entries: s.entries, total: s.total, truncated: s.total > s.entries.length,
    op: runningOf(top),
  };
  out.rev = crypto.createHash('sha1').update(JSON.stringify(out)).digest('hex').slice(0, 16);
  if (p.rev && p.rev === out.rev) return { unchanged: true, rev: out.rev };
  return out;
}
/** 원격 주소에 든 아이디·토큰은 화면으로 보내지 않는다. */
function safeUrl(u) { return String(u).replace(/^([a-z+]+:\/\/)[^@/]+@/i, '$1'); }
function relish(abs) { try { return require('./fs').relOf ? require('./fs').relOf(abs) : abs; } catch (_) { return abs; } }

// ── diff ─────────────────────────────────────────────────────────────────────
function cut(text, max) {
  const b = Buffer.from(text, 'utf8');
  if (b.length <= max) return { text, truncated: false };
  let end = max;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  const s = b.subarray(0, end).toString('utf8');
  const nl = s.lastIndexOf('\n');            // 줄 중간에서 끊기면 마지막 줄이 거짓이 된다
  return { text: nl > 0 ? s.slice(0, nl + 1) : s, truncated: true };
}

/** 범위 → {left, right 인자, 파일 목록}. scope: unstaged·staged·untracked·worktree(HEAD 대비 전부)·commit·branch·stash */
async function scopeSpec(top, p) {
  const scope = String(p.scope || 'unstaged');
  // 화면의 '변경' 섹션 = 스테이지하지 않은 수정 + 새 파일.
  if (scope === 'unstaged') return { scope, args: [], untracked: true };
  if (scope === 'staged') return { scope, args: ['--cached'] };
  if (scope === 'untracked') return { scope, args: null, untracked: true };
  if (scope === 'worktree') {
    const h = await tg.refExists(top, 'HEAD');
    return { scope, args: [h || EMPTY_TREE], untracked: true };
  }
  if (scope === 'commit' || scope === 'stash') {
    const sha = await tg.refExists(top, shaOf(p.sha));
    if (!sha) throw codedError('COMMIT_NOT_FOUND', '커밋을 찾을 수 없습니다');
    const par = await g(['rev-parse', '--verify', '--quiet', `${sha}^1`], { cwd: top });
    return { scope, sha, args: [par.ok && par.out.trim() ? par.out.trim() : EMPTY_TREE, sha] };
  }
  if (scope === 'branch') {
    const base = refName(p.base, '기준');
    const b = await tg.refExists(top, base);
    if (!b) throw codedError('BASE_NOT_FOUND', '기준 브랜치를 찾을 수 없습니다');
    const mb = await g(['merge-base', b, 'HEAD'], { cwd: top });
    if (!mb.ok) throw codedError('BASE_NOT_FOUND', '공통 조상이 없습니다');
    return { scope, base, mergeBase: mb.out.trim(), args: [mb.out.trim(), 'HEAD'] };
  }
  throw codedError('BAD_PARAMS', '알 수 없는 범위입니다');
}

async function listFiles(top, spec) {
  const files = new Map();
  if (spec.args) {
    const [nm, ns] = await Promise.all([
      g(['diff', '--name-status', '-z', ...DIFF_FLAGS, ...spec.args], { cwd: top, timeout: 30000 }),
      g(['diff', '--numstat', '-z', ...DIFF_FLAGS, ...spec.args], { cwd: top, timeout: 30000 }),
    ]);
    if (!nm.ok || !ns.ok) throw codedError((nm.timedOut || ns.timedOut) ? 'TIMEOUT' : 'GIT_FAILED', `git diff 실패: ${tailOf(nm.ok ? ns : nm, 200)}`);
    const stat = parseNumstatRenameZ(ns.out);
    for (const f of parseNameStatusRenameZ(nm.out)) {
      const s = stat.get(f.path) || { additions: 0, deletions: 0, binary: false };
      files.set(f.path, { path: f.path, ...(f.oldPath ? { oldPath: f.oldPath } : {}), status: f.status, additions: s.additions, deletions: s.deletions, ...(s.binary ? { binary: true } : {}) });
    }
  }
  if (spec.untracked) {
    const un = await g(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: top, timeout: 30000 });
    if (un.ok) {
      for (const p of z(un.out)) {
        if (files.has(p)) continue;
        const s = tg.untrackedStat(path.join(top, p));
        files.set(p, { path: p, status: 'U', additions: s.additions, deletions: 0, ...(s.binary ? { binary: true } : {}) });
      }
    }
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function fileDiff(top, spec, f, { context = 3, ignoreWs = false } = {}) {
  const u = [`-U${Math.max(0, Math.min(100000, context | 0))}`, ...(ignoreWs ? ['-w'] : [])];
  if (f.status === 'U') {
    // --no-index 는 저장소에 묶이지 않는다 — 심링크가 밖을 가리키면 본문을 싣지 않는다.
    let real;
    try { real = fs.realpathSync(path.join(top, f.path)); } catch (_) { return null; }
    if (!inside(real, top)) return null;
    const r = await g(['diff', '--no-index', '--no-ext-diff', '--no-textconv', ...u, '--', '/dev/null', f.path], { cwd: top, timeout: 30000 });
    return r.ok || r.code === 1 ? r.out : null;
  }
  const paths = f.oldPath ? [f.oldPath, f.path] : [f.path];
  const r = await g(['diff', ...DIFF_FLAGS, ...u, ...spec.args, '--', ...paths], { cwd: top, timeout: 30000 });
  return r.ok ? r.out : null;
}

async function rpcDiff(p) {
  const { top } = await mustRepo(p);
  const spec = await scopeSpec(top, p);
  const all = await listFiles(top, spec);
  const opt = { context: p.context == null ? 3 : Number(p.context) || 0, ignoreWs: p.ignoreWs === true };
  const out = { scope: spec.scope, base: spec.base || null, mergeBase: spec.mergeBase || null, sha: spec.sha || null, files: [], total: all.length, additions: 0, deletions: 0, truncated: false };
  for (const f of all) { out.additions += f.additions; out.deletions += f.deletions; }
  const one = p.path != null ? cleanPath(p.path) : null;
  if (one != null) {
    const f = all.find((x) => x.path === one);
    if (!f) throw codedError('FILE_GONE', '변경 목록에 없는 파일입니다');
    const item = { ...f };
    if (!f.binary) {
      const t = await fileDiff(top, spec, f, opt);
      if (t != null) { const c = cut(t, DIFF_SINGLE_MAX); item.diffText = c.text; if (c.truncated) item.truncated = true; }
    }
    out.files = [item];
    return out;
  }
  let used = 0;
  for (const f of all.slice(0, DIFF_FILES_MAX)) {
    const item = { ...f };
    if (p.summary !== true && !f.binary) {
      if (used >= DIFF_TOTAL_MAX || f.additions + f.deletions > 4000) item.omitted = true;
      else {
        const t = await fileDiff(top, spec, f, opt);
        if (t != null) { const c = cut(t, DIFF_FILE_MAX); item.diffText = c.text; if (c.truncated) item.truncated = true; used += Buffer.byteLength(c.text, 'utf8'); }
      }
    }
    out.files.push(item);
  }
  if (all.length > DIFF_FILES_MAX) out.truncated = true;
  return out;
}

// ── 기록·커밋·브랜치·stash 조회 ───────────────────────────────────────────────
const LOG_FMT = '%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1e';
function parseLog(out) {
  return String(out || '').split('\x1e').map((s) => s.replace(/^\n/, '')).filter(Boolean).map((l) => {
    const [sha, parents, author, email, at, refs, subject] = l.split('\x1f');
    return { sha, parents: parents ? parents.split(' ') : [], author: author || '', email: email || '', at: (+at || 0) * 1000,
      refs: refs ? refs.split(', ').filter(Boolean) : [], subject: subject || '' };
  });
}
async function rpcLog(p) {
  const { top } = await mustRepo(p);
  const limit = Math.max(1, Math.min(200, Number(p.limit) || 50));
  const skip = Math.max(0, Math.min(100000, Number(p.skip) || 0));
  if (!(await tg.refExists(top, 'HEAD'))) return { commits: [], more: false, upstream: null, base: null };
  const up = await g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { cwd: top });
  const upstream = up.ok ? up.out.trim() : null;
  const refs = p.all === true ? ['--branches', '--remotes', '--tags', 'HEAD'] : ['HEAD', ...(upstream ? [upstream] : [])];
  const pathArgs = p.path != null ? ['--', cleanPath(p.path)] : ['--'];
  const r = await g(['log', '--topo-order', `--max-count=${limit + 1}`, `--skip=${skip}`, `--format=${LOG_FMT}`, ...refs, ...pathArgs], { cwd: top, timeout: 20000 });
  if (!r.ok) throw codedError(r.timedOut ? 'TIMEOUT' : 'GIT_FAILED', `git log 실패: ${tailOf(r, 200)}`);
  const list = parseLog(r.out);
  // 아직 안 올린 커밋 / 아직 안 받은 커밋 표시.
  let outgoing = []; let incoming = [];
  if (upstream && skip === 0) {
    const o = await g(['rev-list', '--max-count=200', `${upstream}..HEAD`], { cwd: top });
    const i = await g(['rev-list', '--max-count=200', `HEAD..${upstream}`], { cwd: top });
    outgoing = o.ok ? o.out.split('\n').filter(Boolean) : [];
    incoming = i.ok ? i.out.split('\n').filter(Boolean) : [];
  }
  return { commits: list.slice(0, limit), more: list.length > limit, upstream, outgoing, incoming };
}
async function rpcCommitShow(p) {
  const { top } = await mustRepo(p);
  const sha = await tg.refExists(top, shaOf(p.sha));
  if (!sha) throw codedError('COMMIT_NOT_FOUND', '커밋을 찾을 수 없습니다');
  const m = await g(['show', '-s', `--format=${LOG_FMT}%B`, sha], { cwd: top });
  if (!m.ok) throw codedError('GIT_FAILED', `git show 실패: ${tailOf(m, 200)}`);
  const [head, body] = m.out.split('\x1e');
  const commit = parseLog(head + '\x1e')[0];
  const files = await listFiles(top, await scopeSpec(top, { scope: 'commit', sha }));
  return { ...commit, message: (body || '').trim().slice(0, 20000), files: files.slice(0, 1000), totalFiles: files.length };
}
async function rpcBranchList(p) {
  const { top } = await mustRepo(p);
  const fmt = '%(refname)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:unix)%00%(worktreepath)%00%(contents:subject)';
  const r = await g(['for-each-ref', '--count=600', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes'], { cwd: top, timeout: 15000 });
  const h = await g(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: top });
  const current = h.ok ? h.out.trim() : null;
  const local = []; const remote = [];
  for (const l of (r.ok ? r.out.split('\n') : [])) {
    if (!l) continue;
    const [ref, sha, upstream, track, at, wt, subject] = l.split('\0');
    const base = { sha, at: (+at || 0) * 1000, subject: subject || '' };
    if (ref.startsWith('refs/heads/')) {
      const ah = /ahead (\d+)/.exec(track || ''); const be = /behind (\d+)/.exec(track || '');
      const name = ref.slice(11);
      local.push({ name, ...base, upstream: upstream || null, gone: /gone/.test(track || ''), ahead: ah ? +ah[1] : 0, behind: be ? +be[1] : 0, current: name === current, worktree: wt && name !== current ? path.basename(wt) : null });
    } else if (!/\/HEAD$/.test(ref)) remote.push({ name: ref.slice(13), ...base });
  }
  const tracked = new Set(local.map((b) => b.upstream).filter(Boolean));
  return { current, local, remote: remote.map((b) => ({ ...b, tracked: tracked.has(b.name) })), base: await defaultBaseOf(top, current) };
}
async function rpcStashList(p) {
  const { top } = await mustRepo(p);
  const r = await g(['stash', 'list', '--format=%H%x1f%gd%x1f%ct%x1f%gs%x1e'], { cwd: top });
  const items = String(r.ok ? r.out : '').split('\x1e').map((s) => s.trim()).filter(Boolean).map((l) => {
    const [sha, ref, at, subject] = l.split('\x1f');
    return { sha, ref, at: (+at || 0) * 1000, subject: subject || '' };
  });
  return { items };
}
/** 파일 원문(이미지 앞뒤 비교용) — ref: 'worktree'|'index'|커밋. 4MB 까지 base64. */
async function rpcBlob(p) {
  const { top } = await mustRepo(p);
  const rel = cleanPath(p.path);
  const MAX = 4 * 1024 * 1024;
  if (p.ref === 'worktree') {
    const abs = absIn(top, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch (_) { return { missing: true }; }
    if (!st.isFile()) return { missing: true };
    if (st.size > MAX) return { tooLarge: true, size: st.size };
    return { base64: fs.readFileSync(abs).toString('base64'), size: st.size };
  }
  const spec = p.ref === 'index' ? `:${rel}` : `${await tg.refExists(top, p.ref === 'HEAD' ? 'HEAD' : shaOf(p.ref)) || ''}:${rel}`;
  const s = await g(['cat-file', '-s', spec], { cwd: top });
  if (!s.ok) return { missing: true };
  if (+s.out.trim() > MAX) return { tooLarge: true, size: +s.out.trim() };
  // exec 은 utf8 로 바꿔 준다 — 바이너리는 원본 그대로 받아야 해서 직접 부른다.
  const t = await tg.baseTools();
  const buf = await new Promise((resolve) => {
    require('child_process').execFile(t.git.path, ['cat-file', 'blob', spec], { cwd: top, env: t.env, encoding: 'buffer', maxBuffer: MAX + 1024, timeout: 15000 }, (e, o) => resolve(e ? null : o));
  });
  return buf ? { base64: buf.toString('base64'), size: buf.length } : { missing: true };
}

// ── op(변이) ─────────────────────────────────────────────────────────────────
const ops = new Map();      // opId → op
const chains = new Map();   // top → Promise(저장소별 한 줄)
let nowFn = () => Date.now();

function pubOp(o) {
  return { opId: o.opId, kind: o.kind, state: o.state, startedAt: o.startedAt, endedAt: o.endedAt || null, ...(o.label ? { label: o.label } : {}),
    ...(o.state === 'error' ? { code: o.code, message: o.message, ...(o.detail ? { detail: o.detail } : {}) } : {}), ...(o.state === 'done' ? { result: o.result == null ? null : o.result } : {}) };
}
function runningOf(top) {
  for (const o of ops.values()) if (o.top === top && o.state === 'running') return { opId: o.opId, kind: o.kind, startedAt: o.startedAt };
  return null;
}
function pruneOps() {
  const now = nowFn();
  for (const [k, o] of ops) if (o.state !== 'running' && now - (o.endedAt || 0) > OP_KEEP_MS) ops.delete(k);
  if (ops.size > 300) for (const [k, o] of ops) { if (ops.size <= 200) break; if (o.state !== 'running') ops.delete(k); }
}
function reqOpId(p) {
  if (typeof p.opId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(p.opId)) throw codedError('BAD_PARAMS', 'opId 가 필요합니다');
  return p.opId;
}
const waitMs = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

async function runOp(p, repo, kind, body, { serial = true, deadlineMs = 5 * 60 * 1000, waitFor = OP_WAIT_MS } = {}) {
  const opId = reqOpId(p);
  const seen = ops.get(opId);
  if (seen) {
    if (seen.kind !== kind) throw codedError('BAD_PARAMS', 'opId 가 다른 작업에 쓰였습니다');
    if (seen.state === 'running') await Promise.race([seen.promise, waitMs(waitFor)]);
    return pubOp(seen);
  }
  pruneOps();
  const op = { opId, kind, top: repo.top, state: 'running', startedAt: nowFn(), abort: new AbortController() };
  ops.set(opId, op);
  const run = async () => {
    op.deadline = Date.now() + deadlineMs;
    op.left = () => Math.max(1000, op.deadline - Date.now());
    try {
      if (op.abort.signal.aborted) throw codedError('CANCELLED', '취소했습니다');
      op.result = await body(op);
      op.state = 'done';
    } catch (e) {
      op.state = 'error';
      op.code = (e && e.code && typeof e.code === 'string') ? e.code : 'GIT_FAILED';
      op.message = String((e && e.message) || e).slice(0, 600);
      const d = {};
      if (e && e.stderrTail) d.stderrTail = String(e.stderrTail).slice(-2048);
      if (e && Array.isArray(e.files)) d.files = e.files.slice(0, 200);
      if (e && e.backupId) d.backupId = e.backupId;
      if (e && e.partial) d.partial = e.partial;
      if (Object.keys(d).length) op.detail = d;
    }
    op.endedAt = nowFn();
  };
  if (serial) {
    const prev = chains.get(repo.top) || Promise.resolve();
    op.promise = prev.then(run, run);
    chains.set(repo.top, op.promise);
    op.promise.finally(() => { if (chains.get(repo.top) === op.promise) chains.delete(repo.top); });
  } else op.promise = run();
  await Promise.race([op.promise, waitMs(waitFor)]);
  return pubOp(op);
}
async function rpcOp(p) {
  const o = ops.get(reqOpId(p));
  if (!o) throw codedError('OP_NOT_FOUND', '작업을 찾을 수 없습니다(PC 앱이 다시 시작됐을 수 있습니다)');
  if (p.cancel === true && o.state === 'running') { o.abort.abort(); if (o.kind !== 'generate') throw codedError('NOT_CANCELLABLE', '이 작업은 멈출 수 없습니다'); }
  const w = Math.max(0, Math.min(10000, Number(p.waitMs) || 0));
  if (o.state === 'running' && w) await Promise.race([o.promise, waitMs(w)]);
  return pubOp(o);
}

// ── 스테이지 ─────────────────────────────────────────────────────────────────
function fail(r, what, code = 'GIT_FAILED') {
  if (r.timedOut) return codedError('TIMEOUT', `${what} 시간 초과`);
  if (tg.LOCK_RE.test(r.err + r.out)) return codedError('GIT_LOCKED', '저장소가 잠겨 있습니다(다른 git 작업이 진행 중)');
  return Object.assign(codedError(code, `${what} 실패: ${tailOf(r, 300)}`), { stderrTail: tailOf(r, 2048) });
}
/** 경로가 많으면 명령줄 상한에 걸린다 — stdin(NUL)으로 준다. */
const viaStdin = (paths) => ({ args: ['--pathspec-from-file=-', '--pathspec-file-nul'], input: paths.join('\0') });

async function stagePaths(top, paths) {
  const v = viaStdin(paths);
  const r = await tg.withLockRetry(() => g(['add', '-A', ...v.args], { cwd: top, input: v.input, timeout: 60000 }));
  if (!r.ok) throw fail(r, '스테이지');
}
async function unstagePaths(top, paths) {
  const head = await tg.refExists(top, 'HEAD');
  const v = viaStdin(paths);
  const r = await tg.withLockRetry(() => (head
    ? g(['reset', '-q', ...v.args, 'HEAD'], { cwd: top, input: v.input, timeout: 60000 })
    : g(['rm', '-q', '--cached', '-r', '--ignore-unmatch', ...v.args], { cwd: top, input: v.input, timeout: 60000 })));
  if (!r.ok) throw fail(r, '스테이지 해제');
}
/** 이름 변경(staged R)은 옛 경로도 함께 되돌려야 한 쌍이 풀린다. */
async function withOldPaths(top, paths, area) {
  const { entries } = await readEntries(top);
  const set = new Set(paths);
  for (const e of entries) if (e.oldPath && set.has(e.path) && e.area === area) set.add(e.oldPath);
  return [...set];
}
async function rpcStage(p) {
  const repo = await mustRepo(p);
  const paths = p.all === true ? null : cleanPaths(p.paths);
  return runOp(p, repo, 'stage', async () => {
    if (paths) await stagePaths(repo.top, paths);
    else {
      const r = await tg.withLockRetry(() => g(['add', '-A'], { cwd: repo.top, timeout: 60000 }));
      if (!r.ok) throw fail(r, '스테이지');
    }
    return {};
  });
}
async function rpcUnstage(p) {
  const repo = await mustRepo(p);
  const paths = p.all === true ? null : cleanPaths(p.paths);
  return runOp(p, repo, 'unstage', async () => {
    if (paths) { await unstagePaths(repo.top, await withOldPaths(repo.top, paths, 'staged')); return {}; }
    const head = await tg.refExists(repo.top, 'HEAD');
    const r = await tg.withLockRetry(() => g(head ? ['reset', '-q', 'HEAD'] : ['rm', '-q', '--cached', '-r', '--ignore-unmatch', '.'], { cwd: repo.top, timeout: 60000 }));
    if (!r.ok) throw fail(r, '스테이지 해제');
    return {};
  });
}

// ── 폐기(백업 → 되돌리기 가능) ────────────────────────────────────────────────
function backupRoot() { return path.join(runtime.stateDir(), 'git-discarded'); }
function pruneBackups() {
  let names = [];
  try { names = fs.readdirSync(backupRoot()); } catch (_) { return; }
  const now = Date.now();
  for (const n of names) {
    const d = path.join(backupRoot(), n);
    try { if (now - fs.statSync(d).mtimeMs > BACKUP_KEEP_MS) fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* noop */ }
  }
}
/** 지금 작업 폴더에 있는 그 파일들을 옮겨 적는다 → backupId. 하나라도 못 적으면 폐기하지 않는다(던진다). */
function backupFiles(top, paths, why) {
  pruneBackups();
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(backupRoot(), id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const items = [];
  let bytes = 0;
  try {
    for (const rel of new Set(paths)) {
      const abs = absIn(top, rel);
      let st = null;
      try { st = fs.lstatSync(abs); } catch (_) { st = null; }
      if (!st) { items.push({ path: rel, kind: 'missing' }); continue; }
      if (st.isSymbolicLink()) { items.push({ path: rel, kind: 'link', to: fs.readlinkSync(abs) }); continue; }
      if (!st.isFile()) throw codedError('NOT_A_FILE', `파일이 아니어서 폐기할 수 없습니다: ${rel}`);
      bytes += st.size;
      if (bytes > BACKUP_MAX_BYTES) throw codedError('TOO_LARGE', '폐기할 파일이 너무 큽니다(512MB 까지). 터미널에서 직접 지워 주세요');
      const name = String(items.length);
      fs.copyFileSync(abs, path.join(dir, 'files', name));
      items.push({ path: rel, kind: 'file', name, mode: st.mode & 0o777 });
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id, top, why, at: Date.now(), items }), { mode: 0o600 });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e && e.code && /^[A-Z_]+$/.test(e.code) && !/^E[A-Z]+$/.test(e.code) ? e : codedError('BACKUP_FAILED', `되돌리기용 사본을 만들지 못해 폐기하지 않았습니다: ${e && e.message}`);
  }
  return id;
}
/** 폐기 직후의 모습을 적어 둔다 — 그 뒤에 파일이 또 바뀌었으면 되돌리기가 새 내용을 덮지 않는다. */
function fingerprint(abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return 'l:' + fs.readlinkSync(abs);
    if (!st.isFile()) return 'x';
    return 'f:' + crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
  } catch (_) { return 'none'; }
}
function sealBackup(top, id) {
  const f = path.join(backupRoot(), id, 'manifest.json');
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const it of m.items) it.after = fingerprint(path.join(top, it.path));
    fs.writeFileSync(f, JSON.stringify(m), { mode: 0o600 });
  } catch (_) { /* 사본은 남아 있다 */ }
}
async function rpcDiscard(p) {
  needConfirm(p, '변경을 버리려면 확인이 필요합니다');
  const repo = await mustRepo(p);
  const { top } = repo;
  if (!Array.isArray(p.items) || !p.items.length || p.items.length > PATHS_MAX) throw codedError('BAD_PARAMS', 'items 가 필요합니다');
  const want = p.items.map((x) => ({ path: cleanPath(x && x.path), area: String((x && x.area) || '') }));
  if (want.some((x) => !['staged', 'unstaged', 'untracked'].includes(x.area))) throw codedError('BAD_PARAMS', 'area 가 올바르지 않습니다');
  return runOp(p, repo, 'discard', async () => {
    const { entries } = await readEntries(top);
    const key = (e) => `${e.area}\0${e.path}`;
    const have = new Map(entries.map((e) => [key(e), e]));
    const items = want.map((x) => have.get(key(x))).filter(Boolean);
    if (!items.length) throw codedError('FILE_GONE', '이미 바뀌었거나 사라진 변경입니다');
    if (items.some((e) => e.submodule)) throw codedError('SUBMODULE', '서브모듈은 여기서 폐기할 수 없습니다');
    const touched = [];
    for (const e of items) { touched.push(e.path); if (e.oldPath) touched.push(e.oldPath); }
    const backupId = backupFiles(top, touched, 'discard');
    try {
      const un = items.filter((e) => e.area === 'unstaged').map((e) => e.path);
      const st = items.filter((e) => e.area === 'staged');
      if (un.length) {
        const v = viaStdin(un);
        const r = await tg.withLockRetry(() => g(['restore', '--worktree', ...v.args], { cwd: top, input: v.input, timeout: 60000 }));
        if (!r.ok) throw fail(r, '변경 폐기');
      }
      if (st.length) {
        const paths = [];
        for (const e of st) { paths.push(e.path); if (e.oldPath) paths.push(e.oldPath); }
        await unstagePaths(top, paths);
        // HEAD 에 있던 것은 HEAD 로, 새로 추가된 것은 지운다.
        const inHead = []; const added = [];
        for (const rel of paths) {
          const c = await g(['cat-file', '-e', `HEAD:${rel}`], { cwd: top });
          (c.ok ? inHead : added).push(rel);
        }
        if (inHead.length) {
          const v = viaStdin(inHead);
          const r = await tg.withLockRetry(() => g(['restore', '--source=HEAD', '--staged', '--worktree', ...v.args], { cwd: top, input: v.input, timeout: 60000 }));
          if (!r.ok) throw fail(r, '변경 폐기');
        }
        for (const rel of added) { try { fs.unlinkSync(absIn(top, rel)); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      }
      for (const e of items.filter((x) => x.area === 'untracked')) {
        const abs = absIn(top, e.path);
        try { fs.unlinkSync(abs); } catch (er) { if (er.code !== 'ENOENT') throw codedError('GIT_FAILED', `파일을 지우지 못했습니다: ${e.path}`); }
        // 비게 된 폴더만 위로 정리한다(저장소 꼭대기는 건드리지 않는다).
        let d = path.dirname(abs);
        while (d !== top && inside(d, top)) { try { fs.rmdirSync(d); } catch (_) { break; } d = path.dirname(d); }
      }
    } catch (e) { sealBackup(top, backupId); e.backupId = backupId; throw e; }
    sealBackup(top, backupId);
    return { backupId, count: items.length };
  });
}
async function rpcDiscardUndo(p) {
  const repo = await mustRepo(p);
  if (typeof p.backupId !== 'string' || !/^[a-z0-9]+-[0-9a-f]{8}$/.test(p.backupId)) throw codedError('BAD_PARAMS', 'backupId 가 올바르지 않습니다');
  return runOp(p, repo, 'discard.undo', async () => {
    const dir = path.join(backupRoot(), p.backupId);
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (_) { throw codedError('BACKUP_GONE', '되돌리기용 사본이 없습니다'); }
    if (m.top !== repo.top) throw codedError('BAD_PARAMS', '다른 저장소의 사본입니다');
    const restored = []; const skipped = [];
    for (const it of m.items) {
      const abs = absIn(repo.top, it.path);
      if (it.after != null && fingerprint(abs) !== it.after) { skipped.push(it.path); continue; }
      if (it.kind === 'missing') { try { fs.unlinkSync(abs); } catch (_) { /* noop */ } restored.push(it.path); continue; }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      try { fs.unlinkSync(abs); } catch (_) { /* 없으면 그만 */ }
      if (it.kind === 'link') fs.symlinkSync(it.to, abs);
      else { fs.copyFileSync(path.join(dir, 'files', it.name), abs); try { fs.chmodSync(abs, it.mode); } catch (_) { /* noop */ } }
      restored.push(it.path);
    }
    if (!skipped.length) fs.rmSync(dir, { recursive: true, force: true });
    return { restored: restored.length, skipped };
  });
}

// ── 커밋 ─────────────────────────────────────────────────────────────────────
async function rpcCommit(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const amend = p.amend === true;
  const message = typeof p.message === 'string' ? p.message.trim() : '';
  if (!message || message.length > 20000) throw codedError('BAD_PARAMS', '커밋 메시지가 필요합니다');
  const then = ['push', 'sync', 'pr'].includes(p.then) ? p.then : null;
  if (amend && p.confirm !== true) {
    const up = await g(['rev-parse', '--verify', '--quiet', '@{upstream}'], { cwd: top });
    const c = up.ok ? await g(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'], { cwd: top }) : await g(['branch', '-r', '--contains', 'HEAD'], { cwd: top });
    if (up.ok ? c.ok : !!c.out.trim()) throw codedError('CONFIRM_REQUIRED', '이미 올린 커밋을 고치면 강제 푸시가 필요합니다');
  }
  return runOp(p, repo, 'commit', async (op) => {
    const email = await g(['config', 'user.email'], { cwd: top });
    if (!email.ok || !email.out.trim()) throw codedError('GIT_IDENTITY_MISSING', 'git 사용자 이메일(user.email)이 설정되어 있지 않습니다');
    const un = await g(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: top });
    if (un.ok && z(un.out).length) throw Object.assign(codedError('UNRESOLVED_CONFLICTS', '아직 해결하지 않은 충돌이 있습니다'), { files: z(un.out) });
    if (p.all === true) {
      const r = await tg.withLockRetry(() => g(['add', '-A'], { cwd: top, timeout: op.left() }));
      if (!r.ok) throw fail(r, '스테이지');
    }
    if (!amend) {
      const staged = await g(['diff', '--cached', '--quiet'], { cwd: top });
      // 병합 커밋은 바뀐 것이 없어도 만들 수 있다.
      if (staged.ok && !operationOf(await gitDirOf(top))) throw codedError('NOTHING_TO_COMMIT', '커밋할 변경이 없습니다');
    }
    const c = await tg.runCommit(top, { message, noVerify: p.noVerify === true, amend, left: op.left });
    const result = { ...c };
    if (then) {
      try { result.pushed = then === 'sync' ? await syncBody(top, op, {}) : await pushBody(top, op, {}); } catch (e) {
        // 커밋은 됐다 — 푸시 실패를 커밋 실패로 보이게 하지 않는다.
        result.pushError = { code: e.code || 'GIT_FAILED', message: String(e.message || e).slice(0, 400) };
      }
    }
    return result;
  }, { deadlineMs: 10 * 60 * 1000 });
}
/** 마지막 커밋 취소 — 변경은 스테이지에 남긴다(reset --soft HEAD~1). */
async function rpcUndoCommit(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  return runOp(p, repo, 'commit.undo', async () => {
    const par = await g(['rev-parse', '--verify', '--quiet', 'HEAD^1'], { cwd: top });
    if (!par.ok) throw codedError('NO_PARENT', '첫 커밋은 취소할 수 없습니다');
    const c = await g(['branch', '-r', '--contains', 'HEAD'], { cwd: top });
    if (c.ok && c.out.trim()) needConfirm(p, '이미 올린 커밋입니다');
    const msg = await g(['log', '-1', '--format=%B'], { cwd: top });
    const r = await tg.withLockRetry(() => g(['reset', '--soft', 'HEAD^1'], { cwd: top }));
    if (!r.ok) throw fail(r, '커밋 취소');
    return { message: msg.ok ? msg.out.trim() : '' };
  });
}

// ── 원격 ─────────────────────────────────────────────────────────────────────
const AUTH_RE = /Authentication failed|Permission denied|could not read Username|\b403\b|terminal prompts disabled|Host key verification failed|publickey/i;
const NET_RE = /Could not resolve host|unable to access|Connection (refused|timed out|reset)|Network is unreachable|Operation timed out/i;
function remoteFail(r, what) {
  const all = r.err + '\n' + r.out;
  if (r.timedOut) return codedError('TIMEOUT', `${what} 시간 초과`);
  let code = 'GIT_FAILED'; let msg = `${what} 실패: ${all.trim().slice(-300)}`;
  if (/stale info/i.test(all)) { code = 'LEASE_STALE'; msg = '원격에 내가 모르는 새 커밋이 있어 강제 푸시하지 않았습니다'; } else if (/protected branch|GH006|pre-receive hook declined|remote rejected/i.test(all)) { code = 'PUSH_DENIED'; msg = '원격 저장소가 거절했습니다(보호된 브랜치 또는 서버 훅)'; } else if (/rejected|non-fast-forward|fetch first/i.test(all)) { code = 'PUSH_REJECTED'; msg = '원격에 새 커밋이 있어 거절됐습니다'; } else if (AUTH_RE.test(all)) { code = 'AUTH_FAILED'; msg = '원격 인증에 실패했습니다'; } else if (NET_RE.test(all)) { code = 'NETWORK'; msg = '원격에 연결하지 못했습니다'; } else if (tg.LOCK_RE.test(all)) { code = 'GIT_LOCKED'; msg = '저장소가 잠겨 있습니다'; }
  return Object.assign(codedError(code, msg), { stderrTail: all.trim().slice(-2048) });
}
async function trackOf(top) {
  const h = await g(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: top });
  const branch = h.ok ? h.out.trim() : null;
  if (!branch) return { branch: null };
  const rm = await g(['config', '--get', `branch.${branch}.remote`], { cwd: top });
  const mg = await g(['config', '--get', `branch.${branch}.merge`], { cwd: top });
  const remotes = (await g(['remote'], { cwd: top })).out.split('\n').map((x) => x.trim()).filter(Boolean);
  const remote = rm.ok && rm.out.trim() && rm.out.trim() !== '.' ? rm.out.trim() : null;
  const merge = mg.ok && mg.out.trim().startsWith('refs/heads/') ? mg.out.trim().slice(11) : null;
  return { branch, remotes, remote, merge, tracking: !!(remote && merge), fallback: remotes.includes('origin') ? 'origin' : remotes[0] || null };
}
async function pushBody(top, op, { force = false } = {}) {
  const t = await trackOf(top);
  if (!t.branch) throw codedError('DETACHED', '브랜치가 아닌 커밋 위에 있습니다. 먼저 브랜치를 만들어 주세요');
  if (!t.remotes.length) throw codedError('NO_REMOTE', '원격 저장소가 없습니다');
  const remote = t.tracking ? t.remote : t.fallback;
  const dest = t.tracking ? t.merge : t.branch;
  const args = ['push', '--porcelain'];
  if (!t.tracking) args.push('-u');
  if (force) {
    // 내가 마지막으로 본 원격 커밋과 다르면 거절된다. 본 적이 없으면(원격 추적 ref 없음) 강제 푸시하지 않는다.
    const seen = await tg.refExists(top, `refs/remotes/${remote}/${dest}`);
    if (!seen) throw codedError('LEASE_STALE', '원격 상태를 모릅니다. 먼저 가져오기를 해 주세요');
    args.push(`--force-with-lease=refs/heads/${dest}:${seen}`, '--force-if-includes');
  }
  args.push(remote, `refs/heads/${t.branch}:refs/heads/${dest}`);
  const r = await tg.git(args, { cwd: top, timeout: op.left() });
  if (!r.ok) throw remoteFail(r, '푸시');
  return { remote, branch: dest, published: !t.tracking, forced: force };
}
async function rpcPush(p) {
  const repo = await mustRepo(p);
  const force = p.force === true;
  if (force) needConfirm(p, '강제 푸시는 확인이 필요합니다');
  return runOp(p, repo, 'push', (op) => pushBody(repo.top, op, { force }));
}
async function fetchBody(top, op) {
  const r = await tg.git(['fetch', '--all', '--prune', '--quiet'], { cwd: top, timeout: op.left() });
  if (!r.ok) throw remoteFail(r, '가져오기');
  return {};
}
async function rpcFetch(p) {
  const repo = await mustRepo(p);
  return runOp(p, repo, 'fetch', (op) => fetchBody(repo.top, op));
}
/** `error: Your local changes … would be overwritten` → 그 파일들. */
function overwrittenFiles(text) {
  const out = [];
  let on = false;
  for (const l of String(text).split('\n')) {
    if (/would be overwritten|would be removed|following untracked working tree files/i.test(l)) { on = true; continue; }
    if (on && /^\t/.test(l)) out.push(l.trim()); else if (on) on = false;
  }
  return out;
}
/** 병합류 실패 → 충돌(진행 중으로 남긴다)·덮어쓸 변경·갈라짐으로 나눈다. */
async function mergeFail(top, r, what) {
  const all = r.err + '\n' + r.out;
  const conf = await g(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: top });
  const files = conf.ok ? z(conf.out) : [];
  if (files.length) return Object.assign(codedError('MERGE_CONFLICT', `충돌이 난 파일이 ${files.length}개 있습니다`), { files });
  const over = overwrittenFiles(all);
  if (over.length || /would be overwritten|unstaged changes|uncommitted changes|not uptodate/i.test(all)) return Object.assign(codedError('DIRTY_OVERWRITE', '커밋하지 않은 변경이 있어 멈췄습니다'), { files: over });
  if (/Not possible to fast-forward|divergent branches|Need to specify how/i.test(all)) return codedError('DIVERGED', '내 커밋과 원격 커밋이 갈라져 있습니다');
  if (/unrelated histories/i.test(all)) return codedError('UNRELATED', '서로 관련 없는 기록입니다');
  if (/Please tell me who you are|empty ident/i.test(all)) return codedError('GIT_IDENTITY_MISSING', 'git 사용자 정보가 없습니다');
  return remoteFail(r, what);
}
async function pullBody(top, op, mode) {
  const t = await trackOf(top);
  if (!t.branch) throw codedError('DETACHED', '브랜치가 아닌 커밋 위에 있습니다');
  if (!t.tracking) throw codedError('NO_UPSTREAM', '연결된 원격 브랜치가 없습니다');
  const how = mode === 'rebase' ? ['--rebase'] : mode === 'merge' ? ['--no-rebase', '--no-edit'] : ['--ff-only'];
  const r = await g(['pull', ...how, t.remote, t.merge], { cwd: top, timeout: op.left() });
  if (!r.ok) throw await mergeFail(top, r, '받기');
  return { upToDate: /Already up to date/i.test(r.out) };
}
const pullMode = (v) => (['ff', 'merge', 'rebase'].includes(v) ? v : 'ff');
async function rpcPull(p) {
  const repo = await mustRepo(p);
  return runOp(p, repo, 'pull', (op) => pullBody(repo.top, op, pullMode(p.mode)));
}
async function syncBody(top, op, { mode }) {
  const pulled = await pullBody(top, op, pullMode(mode));
  const pushed = await pushBody(top, op, {});
  return { ...pushed, upToDate: pulled.upToDate };
}
async function rpcSync(p) {
  const repo = await mustRepo(p);
  return runOp(p, repo, 'sync', (op) => syncBody(repo.top, op, { mode: p.mode }));
}

// ── 브랜치 ───────────────────────────────────────────────────────────────────
async function switchFail(top, r) {
  const all = r.err + '\n' + r.out;
  const m = /already (?:checked out|used by worktree) at '([^']+)'/i.exec(all);
  if (m) return codedError('BRANCH_IN_USE', `다른 작업 폴더(${path.basename(m[1])})에서 쓰고 있는 브랜치입니다`);
  return mergeFail(top, r, '브랜치 전환');
}
async function rpcCheckout(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const name = refName(p.branch);
  const dirty = ['stash', 'carry'].includes(p.dirty) ? p.dirty : 'carry';   // carry = git 기본(안 겹치면 들고 간다)
  return runOp(p, repo, 'checkout', async (op) => {
    let args = ['switch', name];
    const isLocal = await tg.refExists(top, `refs/heads/${name}`);
    if (!isLocal) {
      const isRemote = await tg.refExists(top, `refs/remotes/${name}`);
      if (!isRemote) throw codedError('BRANCH_NOT_FOUND', '브랜치를 찾을 수 없습니다');
      const local = name.slice(name.indexOf('/') + 1);
      args = (await tg.refExists(top, `refs/heads/${local}`)) ? ['switch', local] : ['switch', '-c', refName(local), '--track', name];
    }
    let stashed = false;
    if (dirty === 'stash') {
      const st = await readEntries(top);
      if (st.entries.length) {
        const r = await g(['stash', 'push', '--include-untracked', '-m', `CodingPT: ${st.branch || 'HEAD'} → ${name}`], { cwd: top, timeout: op.left() });
        if (!r.ok) throw fail(r, '임시 보관');
        stashed = true;
      }
    }
    const r = await tg.withLockRetry(() => g(args, { cwd: top, timeout: op.left() }));
    if (!r.ok) {
      const err = await switchFail(top, r);
      if (stashed) { const b = await g(['stash', 'pop', '--index'], { cwd: top }); if (!b.ok) err.message += ' · 보관한 변경은 임시 보관 목록에 있습니다'; }
      throw err;
    }
    return { stashed };
  });
}
async function rpcBranchCreate(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const name = refName(p.name);
  const from = p.from != null ? (/^[0-9a-f]{7,64}$/i.test(p.from) ? shaOf(p.from) : refName(p.from, '기준')) : null;
  return runOp(p, repo, 'branch.create', async (op) => {
    if (await tg.refExists(top, `refs/heads/${name}`)) throw codedError('BRANCH_EXISTS', '같은 이름의 브랜치가 있습니다');
    const args = p.checkout === false ? ['branch', '--no-track', name, ...(from ? [from] : [])] : ['switch', '--no-track', '-c', name, ...(from ? [from] : [])];
    const r = await tg.withLockRetry(() => g(args, { cwd: top, timeout: op.left() }));
    if (!r.ok) throw await switchFail(top, r);
    return { name };
  });
}
async function rpcBranchRename(p) {
  const repo = await mustRepo(p);
  const name = refName(p.name); const to = refName(p.to);
  return runOp(p, repo, 'branch.rename', async () => {
    if (await tg.refExists(repo.top, `refs/heads/${to}`)) throw codedError('BRANCH_EXISTS', '같은 이름의 브랜치가 있습니다');
    const r = await g(['branch', '-m', name, to], { cwd: repo.top });
    if (!r.ok) throw fail(r, '이름 바꾸기');
    return { name: to };
  });
}
async function rpcBranchDelete(p) {
  needConfirm(p, '브랜치를 지우려면 확인이 필요합니다');
  const repo = await mustRepo(p);
  const name = refName(p.name);
  return runOp(p, repo, 'branch.delete', async () => {
    const sha = await tg.refExists(repo.top, `refs/heads/${name}`);
    if (!sha) throw codedError('BRANCH_NOT_FOUND', '브랜치를 찾을 수 없습니다');
    const r = await g(['branch', p.force === true ? '-D' : '-d', name], { cwd: repo.top });
    if (!r.ok) {
      if (/not fully merged/i.test(r.err)) throw codedError('NOT_MERGED', '아직 병합되지 않은 커밋이 있습니다');
      if (/checked out at|used by worktree/i.test(r.err)) throw codedError('BRANCH_IN_USE', '지금 쓰고 있는 브랜치입니다');
      throw fail(r, '브랜치 삭제');
    }
    return { name, sha };   // 되살리기: branch.create {name, from: sha}
  });
}
async function rpcMerge(p) {
  const repo = await mustRepo(p);
  const ref = refName(p.ref);
  const how = p.how === 'rebase' ? 'rebase' : 'merge';
  return runOp(p, repo, how, async (op) => {
    if (!(await tg.refExists(repo.top, ref))) throw codedError('BRANCH_NOT_FOUND', '브랜치를 찾을 수 없습니다');
    const r = await g(how === 'rebase' ? ['rebase', ref] : ['merge', '--no-edit', ref], { cwd: repo.top, timeout: op.left() });
    if (!r.ok) throw await mergeFail(repo.top, r, how === 'rebase' ? '리베이스' : '병합');
    return { upToDate: /up to date/i.test(r.out) };
  });
}

// ── 진행 중인 동작·충돌 ───────────────────────────────────────────────────────
async function rpcOperation(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const action = p.action;
  if (!['continue', 'abort', 'skip'].includes(action)) throw codedError('BAD_PARAMS', 'action 이 올바르지 않습니다');
  if (action === 'abort' || action === 'skip') needConfirm(p, '확인이 필요합니다');
  return runOp(p, repo, `operation.${action}`, async (op) => {
    const cur = operationOf(await gitDirOf(top));
    if (!cur) throw codedError('NO_OPERATION', '진행 중인 작업이 없습니다');
    if (action === 'skip' && cur.kind === 'merge') throw codedError('BAD_PARAMS', '병합은 건너뛸 수 없습니다');
    if (action === 'continue') {
      const un = await g(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: top });
      if (un.ok && z(un.out).length) throw Object.assign(codedError('UNRESOLVED_CONFLICTS', '아직 해결하지 않은 충돌이 있습니다'), { files: z(un.out) });
    }
    const r = await g([cur.kind, `--${action}`], { cwd: top, timeout: op.left() });
    if (!r.ok) throw await mergeFail(top, r, action === 'continue' ? '계속하기' : action === 'skip' ? '건너뛰기' : '중단');
    return { kind: cur.kind };
  });
}
/** 충돌 파일 하나 — 내 것·상대 것으로 정하거나(사본을 남긴다) 해결됨 표시. */
async function rpcResolve(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const paths = cleanPaths(p.paths);
  const side = p.side;
  if (!['ours', 'theirs', 'mark'].includes(side)) throw codedError('BAD_PARAMS', 'side 가 올바르지 않습니다');
  return runOp(p, repo, 'resolve', async () => {
    const { entries } = await readEntries(top);
    const conf = new Map(entries.filter((e) => e.area === 'conflict').map((e) => [e.path, e]));
    for (const rel of paths) if (!conf.has(rel)) throw codedError('FILE_GONE', '충돌 목록에 없는 파일입니다');
    if (side === 'mark') {
      // 표시가 남은 채 "해결됨" 이 되지 않게.
      const left = paths.filter((rel) => /^(<{7}|>{7}|={7})( |$)/m.test(readText(absIn(top, rel), 4 * 1024 * 1024) || ''));
      if (left.length && p.confirm !== true) throw Object.assign(codedError('MARKERS_LEFT', '충돌 표시(<<<<<<<)가 남아 있습니다'), { files: left });
      await stagePaths(top, paths);
      return {};
    }
    const backupId = backupFiles(top, paths, 'resolve');
    for (const rel of paths) {
      const kind = conf.get(rel).conflict;
      const gone = kind === 'both_deleted' || (side === 'ours' && (kind === 'deleted_by_us' || kind === 'added_by_them')) || (side === 'theirs' && (kind === 'deleted_by_them' || kind === 'added_by_us'));
      const r = gone
        ? await g(['rm', '-q', '-f', '--ignore-unmatch', '--', rel], { cwd: top })
        : await g(['checkout', `--${side}`, '--', rel], { cwd: top });
      if (!r.ok) throw Object.assign(fail(r, '충돌 해결'), { backupId });
      if (!gone) await stagePaths(top, [rel]);
    }
    sealBackup(top, backupId);
    return { backupId };
  });
}

// ── stash · 커밋 동작 · 기타 ─────────────────────────────────────────────────
async function stashRef(top, sha) {
  const { items } = await rpcStashListAt(top);
  const hit = items.find((x) => x.sha === sha);
  if (!hit) throw codedError('STASH_GONE', '임시 보관이 이미 없어졌습니다');
  return hit.ref;
}
async function rpcStashListAt(top) {
  const r = await g(['stash', 'list', '--format=%H%x1f%gd'], { cwd: top });
  return { items: (r.ok ? r.out.split('\n') : []).filter(Boolean).map((l) => { const [sha, ref] = l.split('\x1f'); return { sha, ref }; }) };
}
async function rpcStash(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const action = p.action;
  if (!['push', 'apply', 'pop', 'drop'].includes(action)) throw codedError('BAD_PARAMS', 'action 이 올바르지 않습니다');
  if (action === 'drop') needConfirm(p, '임시 보관을 버리려면 확인이 필요합니다');
  const sha = action === 'push' ? null : shaOf(p.sha);
  const message = typeof p.message === 'string' ? p.message.trim().slice(0, 500) : '';
  return runOp(p, repo, `stash.${action}`, async (op) => {
    if (action === 'push') {
      const args = ['stash', 'push', ...(p.untracked === false ? [] : ['--include-untracked']), ...(message ? ['-m', message] : [])];
      const r = await g(args, { cwd: top, timeout: op.left() });
      if (!r.ok) throw fail(r, '임시 보관');
      if (/No local changes/i.test(r.out + r.err)) throw codedError('NOTHING_TO_COMMIT', '보관할 변경이 없습니다');
      return {};
    }
    const ref = await stashRef(top, sha);
    const r = await g(['stash', action, ref], { cwd: top, timeout: op.left() });
    if (!r.ok) throw await mergeFail(top, r, '임시 보관');
    return action === 'drop' ? { sha } : {};
  });
}
async function rpcCommitAction(p) {
  const repo = await mustRepo(p);
  const { top } = repo;
  const action = p.action;
  const sha = shaOf(p.sha);
  if (!['revert', 'cherry-pick', 'reset', 'checkout'].includes(action)) throw codedError('BAD_PARAMS', 'action 이 올바르지 않습니다');
  const mode = ['soft', 'mixed', 'hard'].includes(p.mode) ? p.mode : 'mixed';
  if (action !== 'cherry-pick') needConfirm(p, '확인이 필요합니다');
  return runOp(p, repo, `commit.${action}`, async (op) => {
    const full = await tg.refExists(top, sha);
    if (!full) throw codedError('COMMIT_NOT_FOUND', '커밋을 찾을 수 없습니다');
    if (action === 'reset') {
      const before = await tg.refExists(top, 'HEAD');
      let backupId = null;
      if (mode === 'hard') {
        const { entries } = await readEntries(top);
        const lose = entries.filter((e) => e.area !== 'untracked' && !e.submodule).map((e) => e.path);
        if (lose.length) backupId = backupFiles(top, lose, 'reset');
      }
      const r = await tg.withLockRetry(() => g(['reset', `--${mode}`, full], { cwd: top, timeout: op.left() }));
      if (!r.ok) throw fail(r, '되돌리기');
      if (backupId) sealBackup(top, backupId);
      return { before, backupId };
    }
    if (action === 'checkout') {
      const r = await tg.withLockRetry(() => g(['switch', '--detach', full], { cwd: top, timeout: op.left() }));
      if (!r.ok) throw await switchFail(top, r);
      return {};
    }
    const par = await g(['rev-list', '--parents', '-n', '1', full], { cwd: top });
    const isMerge = par.ok && par.out.trim().split(/\s+/).length > 2;
    const args = action === 'revert' ? ['revert', '--no-edit', ...(isMerge ? ['-m', '1'] : []), full] : ['cherry-pick', ...(isMerge ? ['-m', '1'] : []), full];
    const r = await g(args, { cwd: top, timeout: op.left() });
    if (!r.ok) throw await mergeFail(top, r, action === 'revert' ? '되돌리는 커밋' : '체리픽');
    return {};
  });
}
async function rpcInit(p) {
  const repo = await openRepo(p);
  if (repo.top) throw codedError('ALREADY_REPO', '이미 git 저장소입니다');
  return runOp(p, { top: repo.abs }, 'init', async () => {
    const r = await g(['init'], { cwd: repo.abs });
    if (!r.ok) throw fail(r, 'git init');
    return {};
  });
}
async function rpcIgnore(p) {
  const repo = await mustRepo(p);
  const paths = cleanPaths(p.paths);
  return runOp(p, repo, 'ignore', async () => {
    const f = path.join(repo.top, '.gitignore');
    const cur = readText(f, 4 * 1024 * 1024) || '';
    const have = new Set(cur.split('\n').map((l) => l.trim()));
    const lines = paths.map((x) => '/' + x.replace(/([\\*?[\]#! ])/g, '\\$1')).filter((l) => !have.has(l));
    if (lines.length) fs.appendFileSync(f, (cur && !cur.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n');
    return { added: lines.length };
  });
}

const HANDLERS = {
  'git.repo.state': rpcState,
  'git.repo.diff': rpcDiff,
  'git.repo.log': rpcLog,
  'git.repo.commit.show': rpcCommitShow,
  'git.repo.branches': rpcBranchList,
  'git.repo.stashes': rpcStashList,
  'git.repo.blob': rpcBlob,
  'git.repo.op': rpcOp,
  'git.repo.stage': rpcStage,
  'git.repo.unstage': rpcUnstage,
  'git.repo.discard': rpcDiscard,
  'git.repo.discard.undo': rpcDiscardUndo,
  'git.repo.commit': rpcCommit,
  'git.repo.commit.undo': rpcUndoCommit,
  'git.repo.commit.action': rpcCommitAction,
  'git.repo.push': rpcPush,
  'git.repo.fetch': rpcFetch,
  'git.repo.pull': rpcPull,
  'git.repo.sync': rpcSync,
  'git.repo.checkout': rpcCheckout,
  'git.repo.branch.create': rpcBranchCreate,
  'git.repo.branch.rename': rpcBranchRename,
  'git.repo.branch.delete': rpcBranchDelete,
  'git.repo.merge': rpcMerge,
  'git.repo.operation': rpcOperation,
  'git.repo.resolve': rpcResolve,
  'git.repo.stash': rpcStash,
  'git.repo.init': rpcInit,
  'git.repo.ignore': rpcIgnore,
};

/** RPC 진입점 — git.repo.* 와 git.note.*·git.repo.pr*·git.repo.generate(git-review.js). */
async function handle(method, params) {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const h = HANDLERS[method] || require('./git-review').HANDLERS[method];
  if (!h) throw codedError('GIT_UNSUPPORTED', '이 PC 앱 버전에서는 쓸 수 없는 명령입니다');
  return h(p);
}

module.exports = {
  handle, HANDLERS, openRepo, mustRepo, runOp, readEntries, scopeSpec, listFiles, fileDiff, cleanPath, refName, pushBody, trackOf, defaultBaseOf, cut, needConfirm,
  _internals: { parseStatusV2, parseNumstatRenameZ, parseNameStatusRenameZ, operationOf, parseLog, ops, backupRoot, overwrittenFiles },
};
