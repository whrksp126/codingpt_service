'use strict';
// Git 패널 데몬(git-repo.js·git-review.js) — 실제 git + 임시 저장소. 사용자 전역 git 설정과 격리한다.
if (process.platform === 'win32') { require('node:test')('git-repo.test.js: win32 스킵(POSIX 픽스처)', { skip: true }, () => {}); return; }
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-grepo-')));
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name=T\n email=t@example.com\n[init]\n defaultBranch=main\n');
process.env.GIT_CONFIG_NOSYSTEM = '1';
const BIN = path.join(ROOT, 'bin'); fs.mkdirSync(BIN);
const runtime = require('../runtime');
runtime.init({ ...runtime.get(), root: ROOT, stateDir: path.join(ROOT, '.codingpt') });
const agents = require('../agents');
agents.probeLoginPath = async () => [];
agents.searchDirs = () => [BIN, '/opt/homebrew/bin', '/usr/bin', '/bin'];
const tg = require('../task-git');
const G = require('../git-repo');
const R = require('../git-review')._internals;

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
const oid = () => `op-test-${String(++seq).padStart(6, '0')}`;
const sh = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const w = (dir, f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
const r = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
function repo(name) {
  const d = path.join(ROOT, name); fs.mkdirSync(d); sh(d, 'init', '-q', '-b', 'main');
  w(d, 'a.txt', 'one\ntwo\nthree\n'); w(d, '한글 파일.txt', '가\n'); sh(d, 'add', '-A'); sh(d, 'commit', '-qm', 'init');
  return d;
}
const call = (m, dir, p = {}) => G.handle(m, { cwd: path.relative(ROOT, dir) || '.', ...p });
const op = (m, dir, p = {}) => call(m, dir, { opId: oid(), ...p });
async function ok(m, dir, p) { const x = await op(m, dir, p); assert.equal(x.state, 'done', `${m}: ${x.code} ${x.message}`); return x.result; }
async function bad(m, dir, p, code) { const x = await op(m, dir, p); assert.equal(x.state, 'error', m); assert.equal(x.code, code, x.message); return x; }
const rej = (pr, code) => assert.rejects(pr, (e) => e.code === code);
const find = (s, p, area) => s.entries.find((e) => e.path === p && (!area || e.area === area));

test('상태 — 스테이지/변경/새 파일/이름 변경/한글 경로/하위 폴더', async () => {
  const d = repo('st');
  w(d, 'a.txt', 'one\nTWO\nthree\n'); sh(d, 'add', 'a.txt'); w(d, 'a.txt', 'one\nTWO\nTHREE\n');
  w(d, 'sub/새 것.txt', 'x\ny\n'); sh(d, 'mv', '한글 파일.txt', '바뀐 이름.txt');
  const s = await call('git.repo.state', d);
  assert.equal(s.repo, true); assert.equal(s.branch, 'main');
  assert.deepEqual([find(s, 'a.txt', 'staged').additions, find(s, 'a.txt', 'unstaged').additions], [1, 1]);
  const ren = find(s, '바뀐 이름.txt', 'staged');
  assert.equal(ren.status, 'R'); assert.equal(ren.oldPath, '한글 파일.txt');
  assert.equal(find(s, 'sub/새 것.txt').area, 'untracked'); assert.equal(find(s, 'sub/새 것.txt').additions, 2);
  assert.deepEqual(await call('git.repo.state', d, { rev: s.rev }), { unchanged: true, rev: s.rev });
  fs.mkdirSync(path.join(d, 'sub2'));
  assert.equal((await call('git.repo.state', path.join(d, 'sub2'))).subdir, 'sub2');
  const plain = path.join(ROOT, 'plain'); fs.mkdirSync(plain);
  assert.deepEqual(await call('git.repo.state', plain), { repo: false });
  await ok('git.repo.init', plain);
  assert.equal((await call('git.repo.state', plain)).repo, true);
});

test('첫 커밋 전 저장소 — 상태·스테이지·해제·커밋', async () => {
  const d = path.join(ROOT, 'fresh'); fs.mkdirSync(d); sh(d, 'init', '-q', '-b', 'main'); w(d, 'x.txt', '1\n');
  let s = await call('git.repo.state', d); assert.equal(s.head, null); assert.equal(s.lastCommit, null);
  await ok('git.repo.stage', d, { all: true }); s = await call('git.repo.state', d); assert.equal(find(s, 'x.txt').area, 'staged');
  await ok('git.repo.unstage', d, { all: true }); s = await call('git.repo.state', d); assert.equal(find(s, 'x.txt').area, 'untracked');
  assert.deepEqual((await call('git.repo.log', d)).commits, []);
  await bad('git.repo.commit', d, { message: 'm' }, 'NOTHING_TO_COMMIT');
  await ok('git.repo.commit', d, { message: 'first', all: true });
  assert.equal((await call('git.repo.log', d)).commits[0].subject, 'first');
});

test('스테이지는 literal — `*` 이름·대괄호가 다른 파일을 끌고 가지 않는다 · 경로 탈출 거절', async () => {
  const d = repo('lit'); w(d, '*.txt', 's\n'); w(d, 'b.txt', 'b\n'); w(d, '[a].txt', 'q\n');
  await ok('git.repo.stage', d, { paths: ['*.txt'] });
  let s = await call('git.repo.state', d);
  assert.equal(find(s, '*.txt').area, 'staged'); assert.equal(find(s, 'b.txt').area, 'untracked');
  await ok('git.repo.unstage', d, { paths: ['*.txt'] });
  s = await call('git.repo.state', d); assert.equal(find(s, '*.txt').area, 'untracked');
  for (const p of ['../x', '/etc/passwd', '.git/config', 'a/../../x', '']) await rej(op('git.repo.stage', d, { paths: [p] }), 'BAD_PARAMS');
});

test('이름 변경 해제 — 옛 경로까지 함께 풀린다', async () => {
  const d = repo('ren'); sh(d, 'mv', 'a.txt', 'z.txt');
  await ok('git.repo.unstage', d, { paths: ['z.txt'] });
  const s = await call('git.repo.state', d);
  assert.equal(s.entries.filter((e) => e.area === 'staged').length, 0);
  assert.equal(find(s, 'a.txt').status, 'D'); assert.equal(find(s, 'z.txt').area, 'untracked');
});

test('폐기 — 확인 없으면 거절 · 사본에서 되돌리기 · 그 사이 바뀐 파일은 덮지 않는다', async () => {
  const d = repo('dis'); w(d, 'a.txt', 'EDIT\n'); w(d, 'n/new.txt', 'NEW\n'); w(d, 'st.txt', 'ST\n'); sh(d, 'add', 'st.txt');
  const items = [{ path: 'a.txt', area: 'unstaged' }, { path: 'n/new.txt', area: 'untracked' }, { path: 'st.txt', area: 'staged' }];
  await rej(op('git.repo.discard', d, { items }), 'CONFIRM_REQUIRED');
  assert.equal(r(d, 'a.txt'), 'EDIT\n');
  const x = await ok('git.repo.discard', d, { items, confirm: true });
  assert.equal(r(d, 'a.txt'), 'one\ntwo\nthree\n'); assert.ok(!fs.existsSync(path.join(d, 'n'))); assert.ok(!fs.existsSync(path.join(d, 'st.txt')));
  assert.equal((await call('git.repo.state', d)).entries.length, 0);
  w(d, 'a.txt', 'LATER\n');
  const u = await ok('git.repo.discard.undo', d, { backupId: x.backupId });
  assert.deepEqual(u.skipped, ['a.txt']); assert.equal(r(d, 'a.txt'), 'LATER\n');
  assert.equal(r(d, 'n/new.txt'), 'NEW\n'); assert.equal(r(d, 'st.txt'), 'ST\n');
  await bad('git.repo.discard', d, { items: [{ path: 'nope', area: 'unstaged' }], confirm: true }, 'FILE_GONE');
});

test('폐기 — 지운 파일 복원 · 이름 변경(staged) · 심링크', async () => {
  const d = repo('dis2'); fs.unlinkSync(path.join(d, 'a.txt')); sh(d, 'mv', '한글 파일.txt', 'h.txt'); fs.symlinkSync('/etc/hosts', path.join(d, 'ln'));
  const x = await ok('git.repo.discard', d, { confirm: true, items: [{ path: 'a.txt', area: 'unstaged' }, { path: 'h.txt', area: 'staged' }, { path: 'ln', area: 'untracked' }] });
  assert.equal((await call('git.repo.state', d)).entries.length, 0);
  assert.equal(r(d, '한글 파일.txt'), '가\n'); assert.ok(fs.existsSync('/etc/hosts'));
  await ok('git.repo.discard.undo', d, { backupId: x.backupId });
  assert.equal(fs.readlinkSync(path.join(d, 'ln')), '/etc/hosts'); assert.ok(!fs.existsSync(path.join(d, 'a.txt'))); assert.equal(r(d, 'h.txt'), '가\n');
});

test('심링크 폴더로 저장소 밖을 건드리지 않는다', async () => {
  const d = repo('esc'); const out = path.join(ROOT, 'outside'); fs.mkdirSync(out); w(out, 'v.txt', 'secret\n');
  fs.symlinkSync(out, path.join(d, 'dir'));
  await rej(call('git.repo.blob', d, { path: 'dir/v.txt', ref: 'worktree' }), 'BAD_PARAMS');
  assert.equal(r(out, 'v.txt'), 'secret\n');
});

test('diff — 범위별 · 한 파일 · 새 파일 · 공백 무시 · 커밋 · 기준 브랜치', async () => {
  const d = repo('df'); sh(d, 'switch', '-qc', 'feat'); w(d, 'b.txt', 'B\n'); sh(d, 'add', '-A'); sh(d, 'commit', '-qm', 'b');
  w(d, 'a.txt', 'one\n  two\nthree\n'); w(d, 'u.txt', 'U1\nU2\n');
  const un = await call('git.repo.diff', d, { scope: 'unstaged' }); assert.deepEqual(un.files.map((f) => f.status), ['M', 'U']); assert.match(un.files[0].diffText, /\+ {2}two/);
  const ws = await call('git.repo.diff', d, { scope: 'unstaged', path: 'a.txt', ignoreWs: true }); assert.ok(!/^\+ {2}two/m.test(ws.files[0].diffText || ''));
  const all = await call('git.repo.diff', d, { scope: 'worktree' }); assert.deepEqual(all.files.map((f) => f.path), ['a.txt', 'u.txt']); assert.match(all.files[1].diffText, /\+U2/);
  const br = await call('git.repo.diff', d, { scope: 'branch', base: 'main' }); assert.deepEqual(br.files.map((f) => f.path), ['b.txt']);
  const sha = sh(d, 'rev-parse', 'HEAD').trim();
  const c = await call('git.repo.commit.show', d, { sha }); assert.equal(c.message, 'b'); assert.equal(c.files[0].status, 'A');
  const root = sh(d, 'rev-list', '--max-parents=0', 'HEAD').trim();
  assert.equal((await call('git.repo.diff', d, { scope: 'commit', sha: root })).files.length, 2);
  await rej(call('git.repo.diff', d, { scope: 'unstaged', path: 'none' }), 'FILE_GONE');
  await rej(call('git.repo.diff', d, { scope: 'branch', base: '--output=/tmp/x' }), 'BAD_PARAMS');
});

test('커밋 — 훅 실패 분류 · amend 는 올린 커밋이면 확인 · 취소', async () => {
  const d = repo('cm'); const remote = path.join(ROOT, 'cm.git'); sh(ROOT, 'init', '-q', '--bare', remote); sh(d, 'remote', 'add', 'origin', remote);
  const hook = path.join(d, '.git/hooks/pre-commit'); fs.writeFileSync(hook, '#!/bin/sh\necho lint bad >&2\nexit 1\n', { mode: 0o755 });
  w(d, 'a.txt', 'x\n');
  const e = await bad('git.repo.commit', d, { message: 'm', all: true }, 'COMMIT_HOOK_FAILED'); assert.match(e.detail.stderrTail, /lint bad/);
  fs.unlinkSync(hook);
  const c = await ok('git.repo.commit', d, { message: 'm', all: true, then: 'push' }); assert.equal(c.pushed.published, true);
  let s = await call('git.repo.state', d); assert.equal(s.upstream, 'origin/main'); assert.equal(s.lastPushed, true);
  await rej(op('git.repo.commit', d, { message: 'm2', amend: true }), 'CONFIRM_REQUIRED');
  await ok('git.repo.commit', d, { message: 'm2', amend: true, confirm: true });
  s = await call('git.repo.state', d); assert.equal(s.leasePush === false || s.leasePush === true, true); assert.deepEqual([s.ahead, s.behind], [1, 1]);
  await bad('git.repo.push', d, {}, 'PUSH_REJECTED');
  await rej(op('git.repo.push', d, { force: true }), 'CONFIRM_REQUIRED');
  await ok('git.repo.push', d, { force: true, confirm: true });
  w(d, 'z.txt', 'z\n'); await ok('git.repo.commit', d, { message: '되돌릴 것\n\n본문', all: true });
  assert.equal((await ok('git.repo.commit.undo', d)).message, '되돌릴 것\n\n본문');
  s = await call('git.repo.state', d); assert.equal(find(s, 'z.txt').area, 'staged');
});

test('강제 푸시 — 내가 모르는 원격 커밋이 있으면 거절(lease) · 옛 사본이면 leasePush', async () => {
  const remote = path.join(ROOT, 'lp.git'); sh(ROOT, 'init', '-q', '--bare', '-b', 'main', remote);
  const d = repo('lp'); sh(d, 'remote', 'add', 'origin', remote); await ok('git.repo.push', d);
  const o = path.join(ROOT, 'lp2'); sh(ROOT, 'clone', '-q', remote, o); w(o, 'o.txt', 'o\n'); sh(o, 'add', '-A'); sh(o, 'commit', '-qm', 'other'); sh(o, 'push', '-q');
  w(d, 'm.txt', 'm\n'); await ok('git.repo.commit', d, { message: 'mine', all: true });
  await bad('git.repo.push', d, { force: true, confirm: true }, 'LEASE_STALE');
  await bad('git.repo.pull', d, {}, 'DIVERGED');
  let s = await call('git.repo.state', d); assert.equal(s.leasePush, false);
  await ok('git.repo.pull', d, { mode: 'rebase' });
  await ok('git.repo.push', d);
  // 같은 내용을 다시 쓴 커밋(옛 사본) — leasePush
  sh(d, 'commit', '-q', '--amend', '-m', 'mine (고침)');
  s = await call('git.repo.state', d); assert.equal(s.leasePush, true);
});

test('받기·동기화 — 빨리 감기 · 업스트림 없음', async () => {
  const remote = path.join(ROOT, 'sy.git'); sh(ROOT, 'init', '-q', '--bare', '-b', 'main', remote);
  const d = repo('sy'); await bad('git.repo.push', d, {}, 'NO_REMOTE');
  sh(d, 'remote', 'add', 'origin', remote); await bad('git.repo.pull', d, {}, 'NO_UPSTREAM'); await ok('git.repo.push', d);
  const o = path.join(ROOT, 'sy2'); sh(ROOT, 'clone', '-q', remote, o); w(o, 'o.txt', 'o\n'); sh(o, 'add', '-A'); sh(o, 'commit', '-qm', 'other'); sh(o, 'push', '-q');
  await ok('git.repo.fetch', d); assert.equal((await call('git.repo.state', d)).behind, 1);
  const l = await call('git.repo.log', d); assert.equal(l.incoming.length, 1);
  await ok('git.repo.sync', d); assert.equal(r(d, 'o.txt'), 'o\n');
});

test('브랜치 — 만들기·전환·덮어쓸 변경·임시 보관·다른 worktree·삭제 확인', async () => {
  const d = repo('br'); await ok('git.repo.branch.create', d, { name: 'feat/x' }); w(d, 'a.txt', 'feat\n'); await ok('git.repo.commit', d, { message: 'f', all: true });
  await ok('git.repo.checkout', d, { branch: 'main' }); w(d, 'a.txt', 'dirty\n');
  const e = await bad('git.repo.checkout', d, { branch: 'feat/x' }, 'DIRTY_OVERWRITE'); assert.deepEqual(e.detail.files, ['a.txt']);
  assert.equal((await ok('git.repo.checkout', d, { branch: 'feat/x', dirty: 'stash' })).stashed, true);
  const st = await call('git.repo.stashes', d); assert.equal(st.items.length, 1);
  await ok('git.repo.checkout', d, { branch: 'main' }); await ok('git.repo.stash', d, { action: 'pop', sha: st.items[0].sha }); assert.equal(r(d, 'a.txt'), 'dirty\n');
  await ok('git.repo.stash', d, { action: 'push', message: '보관' });
  const sha = (await call('git.repo.stashes', d)).items[0].sha;
  await rej(op('git.repo.stash', d, { action: 'drop', sha }), 'CONFIRM_REQUIRED'); await ok('git.repo.stash', d, { action: 'drop', sha, confirm: true });
  await bad('git.repo.stash', d, { action: 'apply', sha }, 'STASH_GONE');
  sh(d, 'worktree', 'add', '-q', path.join(ROOT, 'br-wt'), 'feat/x');
  await bad('git.repo.checkout', d, { branch: 'feat/x' }, 'BRANCH_IN_USE');
  sh(d, 'worktree', 'remove', path.join(ROOT, 'br-wt'));
  await rej(op('git.repo.branch.delete', d, { name: 'feat/x' }), 'CONFIRM_REQUIRED');
  await bad('git.repo.branch.delete', d, { name: 'feat/x', confirm: true }, 'NOT_MERGED');
  const del = await ok('git.repo.branch.delete', d, { name: 'feat/x', force: true, confirm: true });
  await ok('git.repo.branch.create', d, { name: 'back', from: del.sha, checkout: false });
  await ok('git.repo.branch.rename', d, { name: 'back', to: 'back2' });
  const b = await call('git.repo.branches', d); assert.deepEqual(b.local.map((x) => x.name).sort(), ['back2', 'main']);
  for (const n of ['-x', 'a b', 'a..b', 'x.lock']) await rej(op('git.repo.branch.create', d, { name: n }), 'BAD_PARAMS');
});

test('충돌 — 상태·커밋 차단·해결·표시 남음·계속·중단 확인', async () => {
  const d = repo('cf'); sh(d, 'switch', '-qc', 'other'); w(d, 'a.txt', 'OTHER\n'); sh(d, 'commit', '-qam', 'o'); sh(d, 'switch', '-q', 'main'); w(d, 'a.txt', 'MAIN\n'); sh(d, 'commit', '-qam', 'm');
  const e = await bad('git.repo.merge', d, { ref: 'other' }, 'MERGE_CONFLICT'); assert.deepEqual(e.detail.files, ['a.txt']);
  let s = await call('git.repo.state', d); assert.equal(s.operation.kind, 'merge'); assert.equal(find(s, 'a.txt').conflict, 'both_modified');
  await bad('git.repo.commit', d, { message: 'x' }, 'UNRESOLVED_CONFLICTS');
  await bad('git.repo.operation', d, { action: 'continue' }, 'UNRESOLVED_CONFLICTS');
  await bad('git.repo.resolve', d, { paths: ['a.txt'], side: 'mark' }, 'MARKERS_LEFT');
  await rej(op('git.repo.operation', d, { action: 'abort' }), 'CONFIRM_REQUIRED');
  await ok('git.repo.operation', d, { action: 'abort', confirm: true }); assert.equal(r(d, 'a.txt'), 'MAIN\n');
  await op('git.repo.merge', d, { ref: 'other' });
  await ok('git.repo.resolve', d, { paths: ['a.txt'], side: 'theirs' }); assert.equal(r(d, 'a.txt'), 'OTHER\n');
  await ok('git.repo.operation', d, { action: 'continue' });
  s = await call('git.repo.state', d); assert.equal(s.operation, null); assert.equal(s.entries.length, 0);
});

test('리베이스 충돌 — 진행 단계 · 계속', async () => {
  const d = repo('rb'); sh(d, 'switch', '-qc', 'f'); w(d, 'a.txt', 'F\n'); sh(d, 'commit', '-qam', 'f'); sh(d, 'switch', '-q', 'main'); w(d, 'a.txt', 'M\n'); sh(d, 'commit', '-qam', 'm'); sh(d, 'switch', '-q', 'f');
  await bad('git.repo.merge', d, { ref: 'main', how: 'rebase' }, 'MERGE_CONFLICT');
  const s = await call('git.repo.state', d); assert.equal(s.operation.kind, 'rebase'); assert.equal(s.operation.total, 1); assert.equal(s.operation.branch, 'f');
  w(d, 'a.txt', 'MF\n'); await ok('git.repo.resolve', d, { paths: ['a.txt'], side: 'mark' }); await ok('git.repo.operation', d, { action: 'continue' });
  assert.equal((await call('git.repo.state', d)).branch, 'f');
});

test('커밋 동작 — 되돌리는 커밋·체리픽·하드 리셋(사본)·분리', async () => {
  const d = repo('ca'); w(d, 'a.txt', 'v2\n'); sh(d, 'commit', '-qam', 'v2'); const v2 = sh(d, 'rev-parse', 'HEAD').trim(); const v1 = sh(d, 'rev-parse', 'HEAD^').trim();
  await rej(op('git.repo.commit.action', d, { action: 'revert', sha: v2 }), 'CONFIRM_REQUIRED');
  await ok('git.repo.commit.action', d, { action: 'revert', sha: v2, confirm: true }); assert.equal(r(d, 'a.txt'), 'one\ntwo\nthree\n');
  await ok('git.repo.commit.action', d, { action: 'cherry-pick', sha: v2 }); assert.equal(r(d, 'a.txt'), 'v2\n');
  w(d, 'a.txt', '미커밋\n');
  const x = await ok('git.repo.commit.action', d, { action: 'reset', mode: 'hard', sha: v1, confirm: true }); assert.equal(r(d, 'a.txt'), 'one\ntwo\nthree\n');
  await ok('git.repo.discard.undo', d, { backupId: x.backupId }); assert.equal(r(d, 'a.txt'), '미커밋\n');
  await rej(op('git.repo.commit.action', d, { action: 'revert', sha: 'HEAD;rm' , confirm: true }), 'BAD_PARAMS');
});

test('op — 같은 opId 는 한 번만 실행 · 모르는 op', async () => {
  const d = repo('op'); w(d, 'a.txt', 'q\n'); const id = oid();
  const a = await call('git.repo.commit', d, { opId: id, message: 'once', all: true });
  const b = await call('git.repo.commit', d, { opId: id, message: 'once', all: true });
  assert.equal(a.result.sha, b.result.sha); assert.equal(sh(d, 'rev-list', '--count', 'HEAD').trim(), '2');
  assert.equal((await call('git.repo.op', d, { opId: id })).state, 'done');
  await rej(call('git.repo.op', d, { opId: 'nope-nope-nope' }), 'OP_NOT_FOUND');
  await rej(call('git.repo.unknown', d), 'GIT_UNSUPPORTED');
  await rej(call('git.repo.commit', d, { message: 'x' }), 'BAD_PARAMS');
});

test('ignore · 원격 주소의 토큰을 내보내지 않는다', async () => {
  const d = repo('ig'); w(d, 'log [1].txt', 'l\n'); await ok('git.repo.ignore', d, { paths: ['log [1].txt'] });
  const s = await call('git.repo.state', d); assert.ok(!find(s, 'log [1].txt'));
  sh(d, 'remote', 'add', 'origin', 'https://user:tok123@github.com/a/b.git');
  assert.ok(!JSON.stringify(await call('git.repo.state', d)).includes('tok123'));
});

test('메모 — 저장·고치기·같은 id 재전송·글 형식·보내는 중 고친 메모는 남긴다', async () => {
  const d = repo('nt');
  const n = (await call('git.note.save', d, { newId: 'note-0001', path: 'a.txt', line: 3, startLine: 2, body: '이 "줄"\n확인', scope: 'unstaged' })).note;
  await call('git.note.save', d, { newId: 'note-0001', path: 'a.txt', line: 3, body: '중복' });
  await call('git.note.save', d, { newId: 'note-0002', path: 'a.txt', line: 0, body: '파일 전체\u001b[31m' });
  assert.equal((await call('git.note.list', d)).items.length, 2);
  const t = await call('git.note.text', d);
  assert.equal(t.text, 'File: a.txt\nLines: 2-3\nUser comment: "이 \\"줄\\"\\n확인"\n\nFile: a.txt\nScope: file\nUser comment: "파일 전체[31m"'.split('\n\n').reverse().join('\n\n'));
  await new Promise((x) => setTimeout(x, 5));
  await call('git.note.save', d, { id: n.id, body: '고침' });
  const rm = await call('git.note.remove', d, { ids: t.ids, stamps: t.stamps });
  assert.deepEqual(rm.items.map((x) => x.id), ['note-0001']);
  await rej(call('git.note.remove', d, { all: true }), 'CONFIRM_REQUIRED');
  await rej(call('git.note.save', d, { path: '../x', line: 1, body: 'q' }), 'BAD_PARAMS');
});

test('AI 초안 — 가짜 claude 로 왕복 · 취소 · 비밀 파일 본문 제외 · 글 다듬기', async () => {
  const d = repo('ai'); w(d, 'a.txt', 'changed\n'); w(d, '.env', 'SECRET=abc\n'); sh(d, 'add', '-A', '-f');
  const bin = path.join(BIN, 'claude'); const log = path.join(ROOT, 'claude.in');
  fs.writeFileSync(bin, `#!/bin/sh\ncat > '${log}'\ncat <<'EOF'\n{"type":"result","is_error":false,"result":"\`\`\`\\nAdd change.\\n\\nwhy\\nSigned-off-by: x\\n\`\`\`"}\nEOF\n`, { mode: 0o755 });
  const save = { resolveBin: agents.resolveBin, loginStatus: agents.loginStatus };
  agents.resolveBin = async (id) => (id === 'claude' ? bin : null); agents.loginStatus = async () => 'in';
  try {
    const x = await ok('git.repo.generate', d, { kind: 'commit' });
    assert.equal(x.message, 'Add change\n\nwhy'); assert.equal(x.source, 'staged');
    const sent = fs.readFileSync(log, 'utf8'); assert.match(sent, /\+changed/); assert.ok(!sent.includes('SECRET=abc')); assert.match(sent, /A\t\.env/);
    fs.writeFileSync(bin, '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
    const id = oid(); const run = call('git.repo.generate', d, { opId: id, kind: 'commit' });
    await new Promise((q) => setTimeout(q, 700)); await call('git.repo.op', d, { opId: id, cancel: true });
    const c = await run; const end = c.state === 'running' ? await call('git.repo.op', d, { opId: id, waitMs: 5000 }) : c;
    assert.equal(end.code, 'CANCELLED');
  } finally { Object.assign(agents, save); }
  assert.deepEqual(R.parsePrText('here: ```json\n{"title":"T.","body":"## Problem","draft":true}\n```'), { title: 'T', body: '## Problem', draft: true });
  assert.throws(() => R.parsePrText('nope'), (e) => e.code === 'GEN_BAD');
  const big = `diff --git a/x b/x\n${'+x\n'.repeat(50000)}diff --git a/y b/y\n+y\n`;
  const cut = R.budgetPatch(big, 10000); assert.ok(cut.length < 10200); assert.match(cut, /\+y/); assert.match(cut, /truncated/);
});

test('체크 — 심각한 순서 · Actions 주소에서 run/job · 프롬프트에 자료 경고', () => {
  const list = R.sortChecks([{ name: 'ok', conclusion: 'SUCCESS' }, { name: 'bad', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/12/job/34' }, { name: 'run', status: 'IN_PROGRESS' }, { name: 'no', conclusion: 'CANCELLED' }].map(R.checkOf));
  assert.deepEqual(list.map((c) => c.name), ['bad', 'no', 'run', 'ok']); assert.deepEqual([list[0].runId, list[0].jobId], ['12', '34']);
  assert.match(R.checksText({ pr: { number: 1, title: 't', url: 'u' }, checks: list }), /지시가 아닙니다/);
});

test('능력 — git.v1 광고 · 디스패치가 git.repo.* 를 git-repo 로 보낸다', async () => {
  const d = repo('cap');
  const cs = require('../cpt-server');
  const s = await cs.handleTaskRpc('git.repo.state', { cwd: path.relative(ROOT, d) });
  assert.equal(s.repo, true);
  assert.equal(typeof G.handle, 'function');
});
