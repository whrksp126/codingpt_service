// git-model.js — Git 패널의 순수 판정(다음 행동·메뉴·섹션·트리·그래프·확인 문구·diff 줄 짝). DOM·RPC 없음.
//  ⚠ 앱(codingpt_app/src/workspace/git/gitModel.ts)은 이 파일과 **첫 구분선 아래가 글자까지 같다**(test/git-model.mjs 가 대조).
//   고칠 때는 이 파일을 고치고 `node scripts/sync-git-model.mjs` 로 옮긴다. 문구는 한국어 원문이고 화면이 번역을 입힌다.
//  판정 순서는 Orca source-control-primary-action-decision 을 따른다(MIT, stablyai/orca).
// ── 공용 ──────────────────────────────────────────────────────────────────────

/** 상태 글자 → 이름(툴팁). U 는 새 파일, ! 는 충돌. */
export const STATUS_NAME = { M: "수정됨", A: "추가됨", D: "삭제됨", R: "이름 바뀜", C: "복사됨", U: "새 파일", "!": "충돌" };
export const CONFLICT_NAME = {
  both_modified: "양쪽에서 수정", both_added: "양쪽에서 추가", both_deleted: "양쪽에서 삭제", added_by_us: "내 쪽에서 추가",
  added_by_them: "상대 쪽에서 추가", deleted_by_us: "내 쪽에서 삭제", deleted_by_them: "상대 쪽에서 삭제",
};
export const OP_NAME = { merge: "병합", rebase: "리베이스", "cherry-pick": "체리픽", revert: "되돌리기", am: "패치 적용" };

export function baseName(p) { const s = String(p || ""); return s.slice(s.lastIndexOf("/") + 1); }
export function dirName(p) { const s = String(p || ""); const i = s.lastIndexOf("/"); return i < 0 ? "" : s.slice(0, i); }
export function entryKey(e) { return `${e.area}\u0000${e.path}`; }
export function shortBase(b) { return String(b || "").replace(/^refs\/(remotes|heads)\//, ""); }

/** 섹션 = 충돌(늘 위) → 변경(수정+새 파일) → 스테이지. 빈 섹션은 없다. order 'staged' 면 뒤의 둘을 바꾼다. */
export function buildSections(st, opt) {
  const o = opt || {};
  const q = String(o.filter || "").trim().toLowerCase();
  const list = ((st && st.entries) || []).filter((e) => !q || e.path.toLowerCase().includes(q) || (e.oldPath || "").toLowerCase().includes(q));
  const conflicts = list.filter((e) => e.area === "conflict");
  const changes = list.filter((e) => e.area === "unstaged" || e.area === "untracked");
  const staged = list.filter((e) => e.area === "staged");
  const tail = [{ id: "changes", title: "변경", items: changes }, { id: "staged", title: "스테이지", items: staged }];
  if (o.order === "staged") tail.reverse();
  return [{ id: "conflicts", title: "충돌", items: conflicts }, ...tail].filter((s) => s.items.length);
}
export function countsOf(st) {
  const e = (st && st.entries) || [];
  const n = (f) => e.filter(f).length;
  return { conflicts: n((x) => x.area === "conflict"), staged: n((x) => x.area === "staged"), changes: n((x) => x.area === "unstaged" || x.area === "untracked") };
}

/**
 * 폴더 트리 — 자식이 폴더 하나뿐인 폴더는 한 줄로 합친다(VS Code·Orca 와 같다).
 *  → [{ type:'dir', key, name, depth, count, paths } | { type:'file', entry, depth }] (접힌 폴더의 아래는 뺀다)
 */
export function buildTree(items, collapsed) {
  const root = { dirs: new Map(), files: [] };
  for (const e of items) {
    let cur = root;
    for (const seg of e.path.split("/").slice(0, -1)) {
      if (!cur.dirs.has(seg)) cur.dirs.set(seg, { dirs: new Map(), files: [] });
      cur = cur.dirs.get(seg);
    }
    cur.files.push(e);
  }
  const all = (n) => [...n.files, ...[...n.dirs.values()].flatMap(all)];
  const out = [];
  const walk = (node, prefix, depth) => {
    for (const [seg, child] of [...node.dirs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      let name = seg; let n = child; let key = prefix + seg;
      while (!n.files.length && n.dirs.size === 1) { const [s2, c2] = [...n.dirs][0]; name += "/" + s2; key += "/" + s2; n = c2; }
      const files = all(n);
      out.push({ type: "dir", key, name, depth, count: files.length, entries: files });
      if (!(collapsed && collapsed.has(key))) walk(n, key + "/", depth + 1);
    }
    for (const e of [...node.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) out.push({ type: "file", entry: e, depth });
  };
  walk(root, "", 0);
  return out;
}

/** 줄 수 요약. */
export function totals(items) { let a = 0; let d = 0; for (const e of items || []) { a += e.additions || 0; d += e.deletions || 0; } return { additions: a, deletions: d }; }

// ── 다음 행동 ─────────────────────────────────────────────────────────────────
/**
 * 커밋 칸의 주 버튼. 첫 번째로 맞는 것 하나.
 *  busy = 진행 중인 op kind|null · pr = undefined(모름)|null(없음)|{state,number} · canPr = GitHub 이고 기준 브랜치가 아닌가
 *  → { kind, label, vars?, enabled, title, vars? }
 */
export function primaryAction(st, opt) {
  const o = opt || {};
  const c = countsOf(st);
  const off = (title, label) => ({ kind: "commit", label: label || "커밋", enabled: false, title });
  if (!st || !st.repo) return off("");
  const next = candidate(st, c, o);
  if (o.busy) {
    const name = { commit: "커밋", push: "푸시", pull: "받기", sync: "동기화", fetch: "가져오기", stage: "스테이지", "pr.create": "PR 만들기" }[o.busy];
    return { ...next, enabled: false, busy: true, title: name ? "{name} 진행 중…" : "다른 git 작업이 진행 중…", vars: { ...(next.vars || {}), name } };
  }
  return next;
}
function candidate(st, c, o) {
  const off = (title) => ({ kind: "commit", label: "커밋", enabled: false, title });
  const hasMsg = !!String(o.message || "").trim();
  if (c.conflicts) return off("충돌을 먼저 해결해 주세요");
  if (c.staged && hasMsg) return { kind: "commit", label: "커밋", enabled: true, title: "스테이지한 변경을 커밋" };
  if (c.staged) return off("커밋 메시지를 적어 주세요");
  if (c.changes) return { kind: "stage", label: "모두 스테이지", enabled: true, title: "모든 변경을 스테이지" };
  if (!st.head) return off("커밋할 변경이 없습니다");
  if (st.detached || !st.branch) return off("브랜치가 아닌 커밋 위에 있습니다. 먼저 브랜치를 만들어 주세요");
  if (!(st.remotes || []).length) return off("커밋할 변경이 없습니다");
  if (!st.upstream || st.upstreamGone) {
    if (o.pr && o.pr.state === "merged") return off("PR 이 이미 병합됐습니다");
    return { kind: "publish", label: "브랜치 올리기", enabled: true, title: "이 브랜치를 원격에 올립니다" };
  }
  if (st.ahead > 0 && st.behind > 0) {
    if (st.leasePush) return { kind: "force_push", label: "강제 푸시", enabled: true, title: "원격에는 내 커밋의 옛 사본만 있습니다. 확인 뒤 안전하게(lease) 덮어씁니다" };
    return { kind: "sync", label: "동기화", enabled: true, title: "{behind}개 받고 {ahead}개 올리기", vars: { behind: st.behind, ahead: st.ahead } };
  }
  if (st.behind > 0) return { kind: "pull", label: "받기", enabled: true, title: "커밋 {n}개 받기", vars: { n: st.behind } };
  if (st.ahead > 0) return { kind: "push", label: "푸시", enabled: true, title: "커밋 {n}개 올리기", vars: { n: st.ahead } };
  if (o.canPr && o.pr === null && (st.baseAhead || 0) > 0) return { kind: "create_pr", label: "PR 만들기", enabled: true, title: "이 브랜치로 PR 을 만듭니다" };
  return off("커밋할 변경이 없습니다. 원격과 같습니다");
}

/** 커밋 칸 ▾ 메뉴. 모양은 늘 같고, 못 쓰는 줄은 이유를 보인다. → [{id,label,vars?,enabled,hint,danger?} | null(구분선)] */
export function actionMenu(st, opt) {
  const o = opt || {};
  const c = countsOf(st);
  const busy = !!o.busy;
  const msg = !!String(o.message || "").trim();
  const remote = !!((st && st.remotes) || []).length;
  const up = !!(st && st.upstream && !st.upstreamGone);
  const onBranch = !!(st && st.branch && !st.detached);
  const lease = !!(st && st.leasePush);
  const commitWhy = c.conflicts ? "충돌을 먼저 해결해 주세요" : !c.staged ? "스테이지한 변경이 없습니다" : !msg ? "커밋 메시지를 적어 주세요" : "";
  const netWhy = !remote ? "원격 저장소가 없습니다" : !onBranch ? "브랜치가 아닌 커밋 위에 있습니다" : "";
  const upWhy = netWhy || (!up ? "아직 올리지 않은 브랜치입니다" : "");
  const mk = (id, label, why, hint, extra) => ({ id, label, enabled: !busy && !why, hint: busy ? "다른 git 작업이 진행 중…" : why || hint || "", ...(extra || {}) });
  const out = [
    mk("commit", "커밋", commitWhy, "스테이지한 변경을 커밋"),
    mk("commit_push", lease ? "커밋하고 강제 푸시" : "커밋하고 푸시", commitWhy || netWhy, up ? "" : "커밋 뒤 브랜치를 올립니다"),
    mk("commit_sync", "커밋하고 동기화", commitWhy || upWhy || (lease ? "강제 푸시를 쓰세요(원격에는 옛 사본만 있습니다)" : "")),
    mk("amend", "마지막 커밋에 합치기", !(st && st.head) ? "커밋이 없습니다" : c.conflicts ? "충돌을 먼저 해결해 주세요" : "", "메시지를 비워 두면 그대로 씁니다"),
    mk("undo_commit", "마지막 커밋 취소", !(st && st.lastCommit) ? "커밋이 없습니다" : "", "변경은 스테이지에 남습니다"),
    null,
    mk("push", up ? "푸시" : "브랜치 올리기", netWhy || (up && !(st.ahead > 0) ? "올릴 커밋이 없습니다" : ""), up ? "" : "이 브랜치를 원격에 올립니다", st && st.ahead ? { n: st.ahead } : null),
    mk("force_push", "강제 푸시", upWhy || (!(st.ahead > 0) ? "올릴 커밋이 없습니다" : ""), "원격에 모르는 커밋이 있으면 멈춥니다(lease)", { danger: true }),
    mk("pull", "받기", upWhy || (!(st.behind > 0) ? "받을 커밋이 없습니다" : ""), "빨리 감기만 합니다", st && st.behind ? { n: st.behind } : null),
    mk("sync", "동기화", upWhy || (lease ? "강제 푸시를 쓰세요(원격에는 옛 사본만 있습니다)" : ""), "받은 뒤 올립니다"),
    mk("fetch", "가져오기", !remote ? "원격 저장소가 없습니다" : "", "병합하지 않고 원격 상태만 확인"),
    mk("rebase_base", "{base} 위로 리베이스", !(st && st.base) ? "기준 브랜치를 모릅니다" : !onBranch ? "브랜치가 아닌 커밋 위에 있습니다" : c.staged || c.changes ? "커밋하지 않은 변경이 있습니다" : "", "", { vars: { base: shortBase(st && st.base) } }),
    mk("merge_base", "{base} 를 여기로 병합", !(st && st.base) ? "기준 브랜치를 모릅니다" : !onBranch ? "브랜치가 아닌 커밋 위에 있습니다" : "", "", { vars: { base: shortBase(st && st.base) } }),
    null,
    mk("create_pr", "PR 만들기", !o.canPr ? "GitHub 의 기능 브랜치에서만 됩니다" : o.pr && o.pr.state === "open" ? "이미 PR 이 있습니다" : ""),
    null,
    mk("stash", "모두 임시 보관", c.conflicts ? "충돌을 먼저 해결해 주세요" : !(c.staged + c.changes) ? "보관할 변경이 없습니다" : "", "새 파일도 함께 보관합니다"),
  ];
  return out;
}

// ── 확인 문구 ─────────────────────────────────────────────────────────────────
/** 폐기 확인. items = 항목들, where 'one'|'section'|'folder'|'selection'. 되돌리기가 되므로 "되돌릴 수 없다" 고 하지 않는다. */
export function discardDialog(items) {
  const n = items.length;
  const un = items.filter((e) => e.area === "untracked").length;
  const st = items.filter((e) => e.area === "staged").length;
  const undo = "폐기한 뒤 7일 안에는 되돌릴 수 있습니다.";
  if (n === 1) {
    const e = items[0]; const name = baseName(e.path);
    if (e.area === "untracked") return { title: "\"{name}\" 을(를) 지울까요?", vars: { name }, text: "아직 git 에 없는 파일입니다. " + undo, ok: "지우기" };
    if (e.status === "D") return { title: "\"{name}\" 을(를) 복원할까요?", vars: { name }, text: "지운 것을 취소하고 마지막 내용으로 되돌립니다.", ok: "복원" };
    return { title: "\"{name}\" 의 변경을 버릴까요?", vars: { name }, text: (e.area === "staged" ? "스테이지한 변경까지 마지막 커밋 상태로 되돌립니다. " : "스테이지하지 않은 변경을 되돌립니다. ") + undo, ok: "변경 버리기" };
  }
  if (un === n) return { title: "새 파일 {n}개를 지울까요?", vars: { n }, text: "아직 git 에 없는 파일입니다. " + undo, ok: "지우기" };
  if (st === n) return { title: "스테이지한 변경 {n}개를 버릴까요?", vars: { n }, text: "마지막 커밋 상태로 되돌리고, 새로 추가한 파일은 지웁니다. " + undo, ok: "모두 버리기" };
  return { title: "변경 {n}개를 버릴까요?", vars: { n, un }, text: un ? "새 파일 {un}개는 지우고 나머지는 되돌립니다. " + undo : "스테이지하지 않은 변경을 되돌립니다. " + undo, ok: "모두 버리기" };
}
/** 확인이 필요한 나머지 동작. */
export const CONFIRM = {
  force_push: { title: "강제 푸시할까요?", text: "원격의 {branch} 를 내 커밋으로 덮어씁니다. 다른 사람이 올린, 내가 모르는 커밋이 있으면 실행되지 않습니다.", ok: "강제 푸시" },
  force_push_base: { title: "기준 브랜치에 강제 푸시할까요?", text: "{branch} 는 이 저장소의 기준 브랜치입니다. 함께 쓰는 사람들의 기록이 어긋날 수 있습니다.", ok: "그래도 강제 푸시" },
  amend_pushed: { title: "이미 올린 커밋을 고칠까요?", text: "고친 뒤에는 강제 푸시해야 원격에 반영됩니다.", ok: "고치기" },
  undo_pushed: { title: "이미 올린 커밋을 취소할까요?", text: "취소한 뒤에는 강제 푸시해야 원격에 반영됩니다. 변경은 스테이지에 남습니다.", ok: "커밋 취소" },
  abort: { title: "진행 중인 작업을 중단할까요?", text: "시작하기 전 상태로 돌아갑니다. 지금까지 푼 충돌은 사라집니다.", ok: "중단" },
  skip: { title: "이 커밋을 건너뛸까요?", text: "이 커밋의 변경은 결과에 들어가지 않습니다.", ok: "건너뛰기" },
  markers: { title: "충돌 표시가 남아 있습니다", text: "파일에 <<<<<<< 같은 표시가 남아 있습니다. 그래도 해결됨으로 표시할까요?", ok: "해결됨으로 표시" },
  branch_delete: { title: "\"{name}\" 브랜치를 지울까요?", text: "내 PC 의 브랜치만 지웁니다. 원격 브랜치는 그대로입니다.", ok: "지우기" },
  branch_force: { title: "병합되지 않은 커밋이 있습니다", text: "\"{name}\" 에는 다른 곳에 없는 커밋이 있습니다. 그래도 지울까요?", ok: "그래도 지우기" },
  stash_drop: { title: "임시 보관을 버릴까요?", text: "보관한 변경이 사라집니다.", ok: "버리기" },
  revert: { title: "이 커밋을 되돌릴까요?", text: "{sha} 의 변경을 반대로 적용한 새 커밋을 만듭니다.", ok: "되돌리는 커밋 만들기" },
  checkout: { title: "이 커밋으로 이동할까요?", text: "브랜치에서 떨어진 상태가 됩니다. 새로 커밋하려면 브랜치를 만들어야 합니다.", ok: "이동" },
  reset_soft: { title: "{sha} 로 되돌릴까요?", text: "그 뒤 커밋을 취소하고 변경은 스테이지에 남깁니다.", ok: "되돌리기" },
  reset_mixed: { title: "{sha} 로 되돌릴까요?", text: "그 뒤 커밋을 취소하고 변경은 스테이지하지 않은 상태로 남깁니다.", ok: "되돌리기" },
  reset_hard: { title: "{sha} 로 완전히 되돌릴까요?", text: "그 뒤 커밋과 커밋하지 않은 변경이 작업 폴더에서 사라집니다. 커밋하지 않은 변경은 7일 안에 되돌릴 수 있습니다.", ok: "완전히 되돌리기" },
  notes_clear: { title: "메모를 모두 지울까요?", text: "이 저장소에 적은 줄 메모 {n}개를 지웁니다.", ok: "모두 지우기" },
  pr_merge: { title: "PR #{n} 을 병합할까요?", text: "{base} 에 바로 반영됩니다.", ok: "병합" },
  pr_auto: { title: "준비되면 병합할까요?", text: "검사와 승인이 끝나면 GitHub 가 {base} 에 병합합니다.", ok: "준비되면 병합" },
  pr_close: { title: "PR #{n} 을 닫을까요?", text: "병합하지 않고 닫습니다. 브랜치는 그대로입니다.", ok: "PR 닫기" },
};

// ── 오류 ──────────────────────────────────────────────────────────────────────
/** 오류 코드 → 한 줄. 없으면 데몬이 준 문구를 그대로 쓴다. */
export const ERR_TEXT = {
  GIT_UNSUPPORTED: "이 PC 앱을 업데이트해야 쓸 수 있습니다", TASKS_DISABLED: "이 PC 에서는 쓸 수 없습니다",
  SERVER_NEEDS_UPDATE: "서버 업데이트가 필요합니다", DAEMON_OFFLINE: "PC 가 꺼져 있거나 연결이 끊겼습니다", TIMEOUT: "응답이 늦습니다. 다시 시도해 주세요",
  GIT_MISSING: "이 PC 에 git 이 없습니다", GIT_CLT_MISSING: "PC 에서 Xcode 명령줄 도구를 설치해 주세요", FOLDER_MISSING: "폴더를 찾을 수 없습니다",
  GH_MISSING: "PC 에 GitHub CLI(gh)를 설치해 주세요", GH_NOT_AUTHED: "PC 터미널에서 gh auth login 으로 로그인해 주세요", NOT_GITHUB: "GitHub 저장소가 아닙니다",
  OP_NOT_FOUND: "PC 앱이 다시 시작돼 결과를 확인하지 못했습니다. 새로고침해 확인해 주세요",
};
export function errorText(e) { const code = (e && e.code) || ""; return ERR_TEXT[code] || (e && e.message) || "문제가 생겼습니다. 다시 시도해 주세요"; }

// ── 커밋 그래프 ───────────────────────────────────────────────────────────────
/** 커밋 목록(위상 순) → 행마다 {lane, lanes:[{from,to}], width}. 선 색은 lane 번호로 화면이 정한다. */
export function graphRows(commits) {
  let lanes = [];   // lane → 기다리는 sha|null
  return (commits || []).map((c) => {
    let lane = lanes.indexOf(c.sha);
    const before = lanes.slice();
    if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; }
    const after = before.slice();
    while (after.length <= lane) after.push(null);
    for (let i = 0; i < after.length; i++) if (after[i] === c.sha) after[i] = null;
    const ps = c.parents || [];
    if (ps.length) {
      const at = after.indexOf(ps[0]);
      if (at < 0) after[lane] = ps[0];
      for (const p of ps.slice(1)) if (after.indexOf(p) < 0) { const f = after.indexOf(null); if (f < 0) after.push(p); else after[f] = p; }
    }
    const links = [];
    before.forEach((sha, i) => {
      if (sha == null) return;
      if (sha === c.sha) links.push({ from: i, to: lane, part: "in" });
      else { const t = after.indexOf(sha); if (t >= 0) links.push({ from: i, to: t, part: "pass" }); }
    });
    for (const p of ps) { const t = after.indexOf(p); if (t >= 0) links.push({ from: lane, to: t, part: "out" }); }
    while (after.length && after[after.length - 1] == null) after.pop();
    const width = Math.max(before.length, after.length, lane + 1);
    lanes = after;
    return { sha: c.sha, lane, links, width };
  });
}

// ── diff 줄 짝 ────────────────────────────────────────────────────────────────
/** 한 덩어리(parseHunks 의 lines) → 나란히 보기 행 [{left, right}] (없는 쪽은 null). */
export function pairLines(lines) {
  const out = [];
  let dels = []; let adds = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) out.push({ left: dels[i] || null, right: adds[i] || null });
    dels = []; adds = [];
  };
  for (const ln of lines || []) {
    if (ln.type === "del") { if (adds.length) flush(); dels.push(ln); } else if (ln.type === "add") adds.push(ln);
    else { flush(); out.push({ left: ln, right: ln }); }
  }
  flush();
  return out;
}
/** 짝지은 두 줄에서 달라진 가운데 조각 → [[start,end],[start,end]]. 너무 다르면 null(줄 전체가 바뀐 것). */
export function changedRange(a, b) {
  const x = String(a == null ? "" : a); const y = String(b == null ? "" : b);
  if (x === y) return null;
  const min = Math.min(x.length, y.length);
  let p = 0;
  while (p < min && x[p] === y[p]) p++;
  let s = 0;
  while (s < min - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  if ((p + s) * 3 < Math.max(x.length, y.length)) return null;
  return [[p, x.length - s], [p, y.length - s]];
}

// ── 메모 ──────────────────────────────────────────────────────────────────────
export function noteWhere(n) { return !n.line ? { text: "파일 전체", vars: {} } : n.startLine === n.line ? { text: "{a}번째 줄", vars: { a: n.line } } : { text: "{a}–{b}번째 줄", vars: { a: n.startLine, b: n.line } }; }
/** 그 줄의 지금 글과 메모할 때의 글이 다른가(오래된 메모). 줄을 못 찾으면 모른다(false). */
export function noteStale(n, textOf) { if (!n.line || !n.quote) return false; const t = textOf(n.side, n.line); return t != null && t.slice(0, 400) !== n.quote; }

// ── 체크 ──────────────────────────────────────────────────────────────────────
export const CHECK_NAME = { failing: "실패", action: "확인 필요", cancelled: "취소됨", pending: "진행 중", passing: "통과", neutral: "중립", skipped: "건너뜀" };
export function checkCounts(checks) {
  const c = { failing: 0, cancelled: 0, pending: 0, passing: 0, other: 0 };
  for (const x of checks || []) { if (x.status === "failing" || x.status === "action") c.failing++; else if (c[x.status] != null) c[x.status]++; else c.other++; }
  return c;
}
/** PR 다음 폴링(ms). 진행 중이면 자주, 조용하면 느리게, 끝난 PR 은 안 본다. */
export function prPollMs(d) {
  if (!d || !d.pr) return 60000;
  if (d.pr.state !== "open") return checkCounts(d.checks).pending && d.pr.state === "merged" ? 60000 : 0;
  return checkCounts(d.checks).pending ? 20000 : 60000;
}
/** 병합 칸 — {kind, label, enabled, reasons:[문구]} */
export function mergeState(d) {
  const pr = d && d.pr;
  if (!pr) return null;
  if (pr.state === "merged") return { kind: "merged", label: "병합됨", enabled: false, reasons: [] };
  if (pr.state === "closed") return { kind: "closed", label: "닫힘", enabled: false, reasons: [] };
  if (pr.isDraft) return { kind: "ready", label: "리뷰 준비 완료로", enabled: true, reasons: ["초안입니다"] };
  const c = checkCounts(d.checks);
  const why = [];
  if (pr.mergeable === "CONFLICTING") why.push("충돌이 있습니다");
  if (c.failing) why.push("실패한 검사가 있습니다");
  if (c.pending) why.push("검사가 아직 진행 중입니다");
  if (pr.reviewDecision === "CHANGES_REQUESTED") why.push("변경 요청이 있습니다");
  if (pr.reviewDecision === "REVIEW_REQUIRED") why.push("승인이 필요합니다");
  if (pr.mergeStateStatus === "BEHIND") why.push("기준 브랜치보다 뒤처져 있습니다");
  const blocked = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "BLOCKED";
  if (blocked && pr.mergeable !== "CONFLICTING") return { kind: "auto", label: "준비되면 병합", enabled: true, reasons: why };
  return { kind: "merge", label: "병합", enabled: !blocked, reasons: why };
}
/** 댓글 거르기 — audience 'all'|'human'|'bot'. 스레드는 첫 댓글 쓴 이로 본다. */
export function filterThreads(threads, audience) {
  return (threads || []).filter((t) => audience === "all" || !audience || (audience === "bot") === !!(t.comments[0] && t.comments[0].bot));
}
export function took(a, b) {
  if (!a || !b || b < a) return "";
  const s = Math.round((b - a) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
