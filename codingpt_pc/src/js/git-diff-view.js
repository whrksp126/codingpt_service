// git-diff-view.js — 합쳐 보기(모든 파일의 diff 를 한 화면에). Orca 의 editor/combined-diff + diff-comments 를 따른다(MIT, stablyai/orca).
//  가운데 자리(pane 그리드)를 덮는 화면 하나다. Esc·✕ 로 닫으면 하던 화면 그대로 돌아온다(터미널은 살아 있다).
//  · 줄 번호를 누르거나 끌면 그 줄(범위)에 메모 · 메모는 데몬에 저장돼 폰에서도 보인다 · 고른 에이전트에게 모아 보낸다.
//  · 큰 파일은 누를 때 받는다. 보이는 파일만 그린다(IntersectionObserver).
import { icons } from "./icons.js";
import { fileIcon } from "./fileicons.js";
import * as i18n from "./i18n/index.js";
import * as M from "./git-model.js";
import { colorizeLines } from "./editor/monaco-load.js";
import { parseHunks } from "./diff-parse.js";
import { gitCall } from "./git-api.js";
import { newOpId } from "./tasks-api.js";
import { el, esc, toast } from "./git-dialogs.js";

const t = (s, v) => i18n.t(s, v || undefined);
const LS = { get: (k) => { try { return localStorage.getItem(k) === "1"; } catch (_) { return false; } }, set: (k, v) => { try { localStorage.setItem(k, v ? "1" : "0"); } catch (_) { /* noop */ } } };
const PREF = { split: "cpt.git.split", wrap: "cpt.git.wrap", ws: "cpt.git.ws", tree: "cpt.git.dtree" };
const VIEWED = "cpt.git.viewed";
let host = null;      // .ws-body 안의 자리
let cur = null;       // { o, files, notes, el, … }
const subs = new Set();
export function onStageChange(fn) { subs.add(fn); }
const emit = () => subs.forEach((f) => { try { f(); } catch (_) { /* noop */ } });

export function mountDiffStage(node) { host = node; host.className = "gds"; host.style.display = "none"; }
export function diffStageInfo() { return cur ? { wsId: cur.o.ws.id, scope: cur.o.scope, path: cur.focusPath || null } : null; }
export function diffStageOpen() { return !!cur; }

export function openDiffStage(o) {
  if (!host) return;
  const same = cur && cur.o.ws.id === o.ws.id && cur.o.scope === o.scope && (cur.o.sha || "") === (o.sha || "") && (cur.o.base || "") === (o.base || "");
  if (same) { cur.o = { ...cur.o, path: o.path, line: o.line, side: o.side }; jump(); emit(); return; }
  closeDiffStage(true);
  cur = { o, files: null, notes: [], secs: new Map(), collapsed: new Set(), split: LS.get(PREF.split), wrap: LS.get(PREF.wrap), ws: LS.get(PREF.ws), tree: !LS.get(PREF.tree), filter: "", focusPath: o.path || null, ctx: new Map(), draft: null };
  host.style.display = "";
  host.parentElement?.classList.add("gds-open");
  build();
  void load();
  document.addEventListener("keydown", onKey, true);
  emit();
}
export function closeDiffStage(silent) {
  if (!cur) return;
  cur.obs?.disconnect();
  cur = null;
  document.removeEventListener("keydown", onKey, true);
  host.innerHTML = ""; host.style.display = "none";
  host.parentElement?.classList.remove("gds-open");
  if (!silent) { window.dispatchEvent(new Event("resize")); emit(); }
}
function onKey(e) {
  if (!cur || host.offsetParent === null || document.querySelector(".wv-sheet-overlay,.pv-menu,.cp-overlay")) return;
  const typing = /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable;
  if (e.key === "F7") { e.preventDefault(); step(e.shiftKey ? -1 : 1); return; }
  if (e.key === "Escape" && !typing && !e.isComposing) { e.preventDefault(); e.stopPropagation(); closeDiffStage(); }
}
const params = (extra) => ({ scope: cur.o.scope, ...(cur.o.sha ? { sha: cur.o.sha } : {}), ...(cur.o.base ? { base: cur.o.base } : {}), ...(cur.ws ? { ignoreWs: true } : {}), ...(extra || {}) });

async function load() {
  const c = cur;
  try {
    const [r, n] = await Promise.all([gitCall(c.o.ctx, "git.repo.diff", params()), gitCall(c.o.ctx, "git.note.list", {}).catch(() => ({ items: [] }))]);
    if (c !== cur) return;
    c.data = r; c.files = r.files; c.notes = n.items || []; c.err = null;
    c.sig = sigOf(r);
  } catch (e) { if (c !== cur) return; c.err = e; }
  paintAll();
  jump();
}
const sigOf = (r) => JSON.stringify(r.files.map((f) => [f.path, f.status, f.additions, f.deletions, (f.diffText || "").length, hash(f.diffText || "")]));
function hash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
/** 저장소가 바뀌었다 — 보고 있던 자리·쓰던 메모를 지키며 다시 받는다. 커밋·stash 는 바뀌지 않으므로 메모만. */
let refreshT = null;
export function refreshDiffStage(notesOnly) {
  if (!cur) return;
  clearTimeout(refreshT);
  refreshT = setTimeout(async () => {
    const c = cur; if (!c || !c.files) return;
    try {
      const fixed = c.o.scope === "commit" || c.o.scope === "stash";
      const n = await gitCall(c.o.ctx, "git.note.list", {});
      if (c !== cur) return;
      const noteSig = JSON.stringify(n.items); const notesChanged = noteSig !== JSON.stringify(c.notes); c.notes = n.items || [];
      // 메모를 쓰는 중이면 본문을 갈아엎지 않는다(다음 새로고침에 반영).
      if (!notesOnly && !fixed && !c.draft) {
        const r = await gitCall(c.o.ctx, "git.repo.diff", params());
        if (c !== cur) return;
        const sig = sigOf(r);
        if (sig !== c.sig) { c.sig = sig; c.data = r; c.files = r.files; paintAll(true); return; }
      }
      if (notesChanged) { for (const s of c.secs.values()) if (s.drawn && !(c.draft && c.draft.path === s.f.path)) drawBody(s); paintHead(); }
    } catch (_) { /* 다음 새로고침에 */ }
  }, 250);
}

// ── 머리 ──────────────────────────────────────────────────────────────────────
function build() {
  host.innerHTML = "";
  cur.head = el("div", "gds-head"); cur.main = el("div", "gds-main"); cur.treeEl = el("div", "gds-tree"); cur.list = el("div", "gds-list");
  cur.main.append(cur.treeEl, cur.list); host.append(cur.head, cur.main);
  cur.list.append(el("div", "git-hint", esc(t("불러오는 중…"))));
  paintHead();
}
function titleOf() {
  const o = cur.o;
  return { unstaged: t("변경"), staged: t("스테이지한 변경"), worktree: t("커밋하지 않은 모든 변경"), branch: t("{base} 와 비교", { base: M.shortBase(o.base) }), commit: o.title || t("커밋 {sha}", { sha: String(o.sha).slice(0, 7) }), stash: o.title || t("임시 보관") }[o.scope] || t("변경");
}
function tbtn(label, on, fn, title) { const b = el("button", "gds-tb" + (on ? " on" : "")); b.type = "button"; b.innerHTML = label; if (title) { b.title = title; b.setAttribute("aria-label", title); } if (on != null) b.setAttribute("aria-pressed", String(!!on)); b.addEventListener("click", fn); return b; }
function paintHead() {
  const c = cur; const h = c.head; h.innerHTML = "";
  h.append(tbtn(icons.arrowLeft({ size: 15 }), null, () => closeDiffStage(), t("닫기 (Esc)")), tbtn(icons.list({ size: 15 }), c.tree, () => { c.tree = !c.tree; LS.set(PREF.tree, !c.tree); paintHead(); paintTree(); }, t("파일 목록")));
  h.append(el("span", "gds-title", esc(titleOf())));
  if (c.data) h.append(el("span", "gds-sum", `${esc(t("파일 {n}개", { n: c.data.total }))} <i class="add">+${c.data.additions}</i> <i class="del">−${c.data.deletions}</i>`));
  h.append(el("span", "git-grow"));
  const n = c.notes.length;
  if (n) h.append(tbtn(`${icons.messageSquare({ size: 13 })}<span>${esc(t("메모 {n}개 보내기", { n }))}</span>`, null, () => import("./git-panel.js").then((m) => m.sendNotes()), t("메모를 에이전트에게 보내기")));
  if (c.o.scope === "unstaged" || c.o.scope === "staged") h.append(tbtn(esc(t("모든 변경")), null, () => openDiffStage({ ...c.o, scope: "worktree", path: null, line: null })));
  const all = c.files && c.files.every((f) => c.collapsed.has(f.path));
  h.append(tbtn(esc(all ? t("모두 펼치기") : t("모두 접기")), null, () => { if (all) c.collapsed.clear(); else for (const f of c.files || []) c.collapsed.add(f.path); for (const s of c.secs.values()) syncSec(s); paintHead(); }));
  h.append(tbtn(esc(c.split ? t("위아래로") : t("나란히")), null, () => { c.split = !c.split; LS.set(PREF.split, c.split); redraw(); paintHead(); }, t("보기 바꾸기")));
  h.append(tbtn(esc(t("줄바꿈")), c.wrap, () => { c.wrap = !c.wrap; LS.set(PREF.wrap, c.wrap); c.list.classList.toggle("wrap", c.wrap); paintHead(); }), tbtn(esc(t("공백 무시")), c.ws, () => { c.ws = !c.ws; LS.set(PREF.ws, c.ws); paintHead(); void load(); }));
  h.append(tbtn(icons.chevronUp({ size: 14 }), null, () => step(-1), t("이전 변경 (⇧F7)")), tbtn(icons.chevronDown({ size: 14 }), null, () => step(1), t("다음 변경 (F7)")));
  c.list.classList.toggle("wrap", c.wrap);
}
// 본 파일 — 내용(diff)이 바뀌면 다시 안 본 것이 된다.
function viewedMap() { try { return JSON.parse(localStorage.getItem(VIEWED) || "{}") || {}; } catch (_) { return {}; } }
const vKey = (f) => `${cur.o.ws.id}|${cur.o.scope}|${cur.o.sha || ""}|${f.path}`;
const vSig = (f) => `${f.status}${f.additions}.${f.deletions}.${hash(f.diffText || "")}`;
const isViewed = (f) => viewedMap()[vKey(f)] === vSig(f);
function setViewed(f, on) { const m = viewedMap(); delete m[vKey(f)]; if (on) m[vKey(f)] = vSig(f); const keys = Object.keys(m); for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete m[k]; try { localStorage.setItem(VIEWED, JSON.stringify(m)); } catch (_) { /* noop */ } }

function paintTree() {
  const c = cur; const h = c.treeEl; h.style.display = c.tree ? "" : "none"; if (!c.tree || !c.files) return;
  const q0 = h.querySelector("input"); const keepFocus = q0 && document.activeElement === q0;
  h.innerHTML = "";
  const q = el("input", "git-filter"); q.placeholder = t("파일 거르기…"); q.value = c.filter; q.spellcheck = false;
  q.addEventListener("input", () => { c.filter = q.value.slice(0, 2048); paintTree(); });
  const seen = c.files.filter(isViewed).length;
  h.append(q, el("div", "gds-prog", esc(t("{a}/{b} 봤음", { a: seen, b: c.files.length }))));
  const k = c.filter.trim().toLowerCase();
  const list = el("div", "gds-files");
  for (const r of M.buildTree(c.files.filter((f) => !k || f.path.toLowerCase().includes(k)).map((f) => ({ ...f, area: "x" })))) {
    if (r.type === "dir") { const d = el("div", "git-row dir", `${icons.folder({ size: 13 })}<span class="git-nm">${esc(r.name)}</span>`); d.style.paddingLeft = r.depth * 12 + 8 + "px"; list.append(d); continue; }
    const f = r.entry; const v = isViewed(f);
    const d = el("div", `git-row st-${({ M: "m", A: "a", D: "d", R: "r", C: "r", U: "u" })[f.status] || "m"}${c.focusPath === f.path ? " open" : ""}${v ? " viewed" : ""}`, `${fileIcon(f.path, 13)}<span class="git-nmw"><span class="git-nm">${esc(M.baseName(f.path))}</span></span>${v ? icons.check({ size: 11 }) : ""}<span class="git-let">${esc(f.status)}</span>`);
    d.style.paddingLeft = r.depth * 12 + 20 + "px"; d.title = f.path;
    d.addEventListener("click", () => { c.o.path = f.path; c.o.line = null; jump(); });
    list.append(d);
  }
  h.append(list);
  if (keepFocus) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}

// ── 본문 ──────────────────────────────────────────────────────────────────────
function paintAll(keep) {
  const c = cur; if (!c) return;
  const top = c.list.scrollTop;
  // 쓰고 있던 메모는 되살린다(파일이 남아 있으면).
  c.obs?.disconnect(); c.secs.clear(); c.list.innerHTML = "";
  if (c.err) { const d = el("div", "git-hint", esc(t(M.errorText(c.err)))); const b = el("button", "btn small"); b.textContent = t("다시 시도"); b.addEventListener("click", () => void load()); d.append(document.createElement("br"), b); c.list.append(d); paintHead(); return; }
  if (!c.files) return;
  if (!c.files.length) c.list.append(el("div", "git-hint", esc(t("볼 변경이 없습니다"))));
  c.obs = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { const s = e.target._sec; if (s && !s.drawn && !c.collapsed.has(s.f.path)) drawBody(s); } }, { root: c.list, rootMargin: "800px 0px" });
  for (const f of c.files) addSec(f);
  if (c.data.truncated) c.list.append(el("div", "git-hint", esc(t("파일이 너무 많아 앞의 {n}개만 보입니다", { n: c.files.length }))));
  paintHead(); paintTree();
  if (keep) c.list.scrollTop = top;
}
function redraw() { for (const s of cur.secs.values()) if (s.drawn) drawBody(s); }
function addSec(f) {
  const c = cur; const box = el("section", "gds-sec"); const s = { f, box, drawn: false };
  box._sec = s; box.dataset.path = f.path;
  if (isViewed(f)) c.collapsed.add(f.path);
  const head = el("div", "gds-fh");
  const dir = M.dirName(f.path);
  head.innerHTML = `<button class="gds-fold" aria-label="${esc(t("접기/펼치기"))}">${icons.chevronDown({ size: 14 })}</button>${fileIcon(f.path, 14)}<button class="gds-path" title="${esc(t("경로 복사"))}">${f.oldPath ? `<s>${esc(f.oldPath)}</s> → ` : ""}${dir ? `<em>${esc(dir)}/</em>` : ""}${esc(M.baseName(f.path))}</button><span class="gds-st">${esc(t(M.STATUS_NAME[f.status] || ""))}</span><i class="add">+${f.additions}</i><i class="del">−${f.deletions}</i><span class="git-grow"></span>`;
  const toggle = () => { if (c.collapsed.has(f.path)) c.collapsed.delete(f.path); else c.collapsed.add(f.path); syncSec(s); };
  head.querySelector(".gds-fold").addEventListener("click", toggle);
  head.querySelector(".gds-path").addEventListener("click", () => navigator.clipboard.writeText(f.path).then(() => toast(t("경로를 복사했습니다")), () => {}));
  const ib = (icon, title, fn) => { const b = el("button", "git-ib", icon); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.addEventListener("click", fn); head.append(b); return b; };
  ib(icons.messageSquare({ size: 14 }), t("파일 전체에 메모"), () => { c.collapsed.delete(f.path); syncSec(s); startNote(s, { side: "new", a: 0, b: 0 }); });
  if (f.status !== "D") ib(icons.external({ size: 14 }), t("편집기에서 열기"), () => { const ws = c.o.ws; closeDiffStage(); void import("./git-panel.js").then((m) => { const g = m.currentGit(); if (g && g.ws.id === ws.id) void import("./workspace-view.js").then((w) => w.openFileAsPane(`${g.st.top}/${f.path}`)); }); });
  const v = el("label", "gds-viewed"); const ck = el("input"); ck.type = "checkbox"; ck.checked = isViewed(f); v.append(ck, document.createTextNode(t("봤음")));
  ck.addEventListener("change", () => { setViewed(f, ck.checked); if (ck.checked) c.collapsed.add(f.path); else c.collapsed.delete(f.path); syncSec(s); paintTree(); });
  head.append(v);
  s.head = head; s.body = el("div", "gds-fb");
  // 안 그린 동안의 자리 — 스크롤바가 튀지 않게 대략의 높이를 준다.
  s.body.style.minHeight = Math.min(1600, 24 + (Math.min(80, f.additions + f.deletions + 6)) * 19) + "px";
  box.append(head, s.body); c.list.append(box); c.secs.set(f.path, s);
  syncSec(s);
  c.obs.observe(box);
}
function syncSec(s) {
  const shut = cur.collapsed.has(s.f.path);
  s.box.classList.toggle("shut", shut);
  if (!shut && !s.drawn) { const r = s.box.getBoundingClientRect(); const L = cur.list.getBoundingClientRect(); if (r.top < L.bottom + 800 && r.bottom > L.top - 800) drawBody(s); }
}
function drawBody(s) {
  const c = cur; const f = s.f; const b = s.body;
  s.drawn = true; b.innerHTML = ""; b.style.minHeight = "";
  const note = (text, btnLabel, fn) => { const d = el("div", "git-hint", esc(text)); if (btnLabel) { const x = el("button", "btn small"); x.textContent = btnLabel; x.addEventListener("click", fn); d.append(document.createElement("br"), x); } b.append(d); };
  const fileNotes = c.notes.filter((n) => n.path === f.path && !n.line);
  for (const n of fileNotes) b.append(noteCard(s, n));
  if (c.draft && c.draft.path === f.path && !c.draft.b) b.append(composer(s));
  if (f.binary) { b.append(imageDiff(s)); return; }
  if (f.omitted && f.diffText == null) { note(t("큰 변경은 눌러야 불러옵니다"), t("diff 불러오기"), () => void fetchOne(s)); return; }
  if (s.loading) { note(t("불러오는 중…")); return; }
  const hunks = parseHunks(f.diffText || "");
  if (!hunks.length) { note(f.status === "R" ? t("이름만 바뀌었습니다") : f.status === "U" || f.status === "A" ? t("빈 파일입니다") : c.ws ? t("공백만 바뀌었습니다") : t("내용 변경이 없습니다(권한 등)")); return; }
  s.textAt = new Map();
  for (const h of hunks) for (const ln of h.lines) { if (ln.newNo != null) s.textAt.set(`new:${ln.newNo}`, ln.text); if (ln.oldNo != null) s.textAt.set(`old:${ln.oldNo}`, ln.text); }
  const table = el("div", "gds-t" + (c.split ? " split" : ""));
  hunks.forEach((h, i) => {
    const hd = el("div", "gds-hunk", `<span>${esc(h.header.replace(/^(@@ [^@]* @@).*$/, "$1"))}</span><small>${esc(h.header.replace(/^@@ [^@]* @@ ?/, ""))}</small>`);
    if (!i || hunks.length > 1) { const x = el("button", "gds-more"); x.textContent = c.ctx.get(f.path) ? t("앞뒤 줄이기") : t("앞뒤 더 보기"); x.addEventListener("click", () => { if (c.ctx.get(f.path)) c.ctx.delete(f.path); else c.ctx.set(f.path, 25); void fetchOne(s); }); hd.append(x); }
    table.append(hd);
    const pairs = M.pairLines(h.lines);
    if (c.split) for (const p of pairs) table.append(splitRow(s, p));
    else {
      // 위아래 보기 — 지운 줄 뭉치 다음에 더한 줄 뭉치(원래 순서).
      const mate = new Map(); for (const p of pairs) if (p.left && p.right && p.left !== p.right) { mate.set(p.left, p.right); mate.set(p.right, p.left); }
      for (const ln of h.lines) table.append(unifiedRow(s, ln, mate.get(ln)));
    }
  });
  b.append(table);
  void paintSyntax(f.path, table);
  placeNotes(s, table);
  // 나타나지 않은 줄(접힌 곳)의 메모도 잃지 않게 아래에 모은다.
  const lost = c.notes.filter((n) => n.path === f.path && n.line && !n._placed);
  for (const n of c.notes) delete n._placed;
  if (lost.length) { b.append(el("div", "gds-lost", esc(t("지금 diff 에 없는 줄의 메모")))); for (const n of lost) b.append(noteCard(s, n)); }
  if (f.truncated) note(t("파일이 커서 앞부분만 보입니다"), f._full ? "" : t("더 불러오기"), () => { f._full = true; void fetchOne(s); });
}
async function fetchOne(s) {
  const c = cur; s.loading = true; drawBody(s);
  try {
    const r = await gitCall(c.o.ctx, "git.repo.diff", params({ path: s.f.path, ...(c.ctx.get(s.f.path) ? { context: c.ctx.get(s.f.path) } : {}) }));
    if (c !== cur) return;
    const g = r.files[0]; s.f.diffText = g.diffText || ""; s.f.truncated = !!g.truncated; s.f.omitted = false;
  } catch (e) { toast(t(M.errorText(e))); }
  s.loading = false;
  if (c === cur) drawBody(s);
}
function imageDiff(s) {
  const f = s.f; const ext = (f.path.split(".").pop() || "").toLowerCase(); const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon" };
  if (!MIME[ext]) return el("div", "git-hint", esc(t("바이너리 파일입니다")));
  const box = el("div", "gds-img", `<div><small>${esc(t("이전"))}</small><span></span></div><div><small>${esc(t("지금"))}</small><span></span></div>`);
  const c = cur; const o = c.o;
  const refs = o.scope === "commit" || o.scope === "stash" ? [null, o.sha] : o.scope === "staged" ? ["HEAD", "index"] : o.scope === "branch" ? [c.data.mergeBase, "HEAD"] : ["HEAD", "worktree"];
  [0, 1].forEach(async (i) => {
    const slot = box.children[i].lastChild;
    if (!refs[i] || (i === 0 && (f.status === "A" || f.status === "U")) || (i === 1 && f.status === "D")) { slot.textContent = t("없음"); return; }
    try { const r = await gitCall(o.ctx, "git.repo.blob", { path: i === 0 && f.oldPath ? f.oldPath : f.path, ref: refs[i] }); if (r.base64) { const im = el("img"); im.src = `data:${MIME[ext]};base64,${r.base64}`; slot.append(im); } else slot.textContent = r.tooLarge ? t("파일이 너무 큽니다") : t("없음"); } catch (_) { slot.textContent = t("불러오지 못했습니다"); }
  });
  return box;
}
/** 구문 색 — 편집기와 같은 엔진으로. 지운 줄·더한 줄을 따로 이어 칠하고, 바뀐 글자 강조(<b>)는 그대로 둔다. */
async function paintSyntax(path, table) {
  for (const side of ["old", "new"]) {
    const cells = [...table.querySelectorAll(".gds-c")].filter((x) => x.__ln && x.__side === side);
    if (!cells.length) continue;
    let rows = null;
    try { rows = await colorizeLines(path.split("/").pop(), cells.map((x) => x.__ln.text)); } catch (_) { rows = null; }
    if (!rows || !table.isConnected) return;
    cells.forEach((c, i) => {
      if (!c.__ln.text) return;
      const mark = c.querySelector("b"); let a = -1, z = -1;
      if (mark) { a = 0; for (let n = mark.previousSibling; n; n = n.previousSibling) a += n.textContent.length; z = a + mark.textContent.length; }
      const tpl = document.createElement("template"); tpl.innerHTML = rows[i];
      if (tpl.content.textContent.replace(/\u00a0/g, " ") !== c.__ln.text.replace(/\t/g, "  ") && tpl.content.textContent.length !== c.__ln.text.length) return;   // 탭 폭 등으로 자리가 다르면 그대로 둔다
      if (a >= 0) {
        let at = 0;
        const w = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT); const ns = []; while (w.nextNode()) ns.push(w.currentNode);
        for (const n of ns) {
          const s0 = at, e0 = at + n.data.length; at = e0;
          const x = Math.max(a, s0), y = Math.min(z, e0);
          if (y <= x) continue;
          let t = n; if (x > s0) t = t.splitText(x - s0); if (y < e0) t.splitText(y - x);
          const bb = document.createElement("b"); t.replaceWith(bb); bb.append(t);
        }
      }
      c.replaceChildren(tpl.content);
    });
  }
}
function codeCell(ln, mate, side) { const c = el("span", "gds-c", code(ln, mate)); c.__ln = ln; c.__side = side; return c; }
function code(ln, mate) {
  if (!ln) return "";
  if (!ln.text) return "&nbsp;";
  const r = mate && ln.type === "del" ? M.changedRange(ln.text, mate.text) : mate && ln.type === "add" ? M.changedRange(mate.text, ln.text) : null;
  if (!r) return esc(ln.text);
  const [a, z] = ln.type === "del" ? r[0] : r[1];
  return z > a ? `${esc(ln.text.slice(0, a))}<b>${esc(ln.text.slice(a, z))}</b>${esc(ln.text.slice(z))}` : esc(ln.text);
}
function gutter(s, ln, side, cls) {
  const no = side === "old" ? ln.oldNo : ln.newNo;
  const g = el("span", "gds-no " + cls); g.textContent = no == null ? "" : no;
  if (no != null && ln.type !== "meta") { g.dataset.side = side; g.dataset.no = no; g.title = t("눌러서 메모 · 끌어서 여러 줄"); g.addEventListener("pointerdown", (e) => beginRange(s, side, no, e)); }
  return g;
}
function unifiedRow(s, ln, mate) {
  const r = el("div", "gds-l " + ln.type);
  r.append(gutter(s, ln, "old", "o"), gutter(s, ln, "new", "n"), el("span", "gds-sg", ln.type === "add" ? "+" : ln.type === "del" ? "−" : ""), codeCell(ln, mate, ln.type === "del" ? "old" : "new"));
  if (ln.newNo != null) r.dataset.n = ln.newNo; if (ln.oldNo != null) r.dataset.o = ln.oldNo;
  r.append(plus(s, ln.type === "del" ? "old" : "new", ln.type === "del" ? ln.oldNo : ln.newNo, ln));
  return r;
}
function splitRow(s, p) {
  const r = el("div", "gds-l2"); const L = p.left; const R = p.right;
  const a = el("div", "gds-h " + (L ? (L === R ? "ctx" : "del") : "none")); const z = el("div", "gds-h " + (R ? (L === R ? "ctx" : R.type === "meta" ? "meta" : "add") : "none"));
  if (L) { a.append(gutter(s, L, "old", "o"), codeCell(L, L !== R ? R : null, "old")); if (L.oldNo != null) r.dataset.o = L.oldNo; if (L.type === "del") a.append(plus(s, "old", L.oldNo, L)); }
  if (R) { z.append(gutter(s, R, "new", "n"), codeCell(R, L !== R ? L : null, "new")); if (R.newNo != null) r.dataset.n = R.newNo; z.append(plus(s, "new", R.newNo, R)); }
  r.append(a, z);
  return r;
}
function plus(s, side, no, ln) {
  const b = el("button", "gds-plus", icons.plus({ size: 12 })); b.type = "button"; b.title = t("메모 달기"); b.setAttribute("aria-label", b.title); b.tabIndex = -1;
  if (no == null || ln.type === "meta") { b.style.display = "none"; return b; }
  b.addEventListener("click", (e) => { e.stopPropagation(); startNote(s, { side, a: no, b: no }); });
  return b;
}
// 줄 번호 끌기 → 범위
function beginRange(s, side, no, e) {
  if (e.button !== 0) return;
  e.preventDefault();
  let a = no; let b = no;
  const mark = () => { const lo = Math.min(a, b); const hi = Math.max(a, b); s.body.querySelectorAll(`.gds-no[data-side="${side}"]`).forEach((n) => n.classList.toggle("rng", +n.dataset.no >= lo && +n.dataset.no <= hi)); };
  const mv = (ev) => {
    const L = cur.list.getBoundingClientRect();
    if (ev.clientY < L.top + 24) cur.list.scrollTop -= 12; else if (ev.clientY > L.bottom - 24) cur.list.scrollTop += 12;
    const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".gds-l,.gds-l2");
    if (!hit || !s.body.contains(hit)) return;
    const v = side === "old" ? hit.dataset.o : hit.dataset.n;
    if (v != null) { b = +v; mark(); }
  };
  const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); s.body.querySelectorAll(".rng").forEach((n) => n.classList.remove("rng")); startNote(s, { side, a: Math.min(a, b), b: Math.max(a, b) }); };
  mark(); window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
}
// ── 메모 ──────────────────────────────────────────────────────────────────────
function startNote(s, { side, a, b, id, body }) {
  const c = cur;
  if (c.draft && c.draft.text.trim() && !id && (c.draft.path !== s.f.path || c.draft.b !== b)) { toast(t("쓰던 메모를 먼저 저장하거나 취소해 주세요")); return; }
  const prev = c.draft && c.secs.get(c.draft.path);
  c.draft = { path: s.f.path, side, a, b, id: id || null, text: body || "", newId: newOpId() };
  if (prev && prev !== s && prev.drawn) drawBody(prev);
  drawBody(s);
  const ta = s.body.querySelector(".gds-note textarea"); ta?.focus({ preventScroll: false }); ta?.scrollIntoView({ block: "nearest" });
}
function composer(s) {
  const c = cur; const dr = c.draft; const w = M.noteWhere({ line: dr.b, startLine: dr.a });
  const box = el("div", "gds-note edit", `<div class="gds-note-l">${esc(t(w.text, w.vars))}${dr.side === "old" ? ` · ${esc(t("이전 내용"))}` : ""}</div>`);
  const ta = el("textarea"); ta.placeholder = t("에이전트에게 전할 메모"); ta.rows = 3; ta.value = dr.text;
  const save = el("button", "btn small primary"); save.textContent = dr.id ? t("저장") : t("메모 달기");
  const cancel = el("button", "btn small"); cancel.textContent = t("취소");
  const sync = () => { dr.text = ta.value; save.disabled = !ta.value.trim(); ta.style.height = "auto"; ta.style.height = Math.min(240, ta.scrollHeight + 2) + "px"; };
  ta.addEventListener("input", sync);
  const done = () => { c.draft = null; drawBody(s); };
  const go = async () => {
    const body = ta.value.trim(); if (!body || save.disabled) return;
    save.disabled = true; save.textContent = t("저장 중…");
    try {
      const quote = (dr.b && s.textAt && s.textAt.get(`${dr.side}:${dr.b}`)) || "";
      const p = dr.id ? { id: dr.id, body } : { newId: dr.newId, path: s.f.path, side: dr.side, startLine: dr.a, line: dr.b, body, quote, scope: c.o.scope === "stash" ? "commit" : c.o.scope, ...(c.o.sha ? { sha: c.o.sha } : {}) };
      const r = await gitCall(c.o.ctx, "git.note.save", p);
      c.notes = [...c.notes.filter((n) => n.id !== r.note.id), r.note];
      done(); paintHead();
      void import("./git-panel.js").then((m) => m.reloadNotes());
    } catch (e) { save.disabled = false; save.textContent = t("메모 달기"); toast(t(M.errorText(e))); }
  };
  ta.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(); }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void go(); }
  });
  save.addEventListener("click", () => void go()); cancel.addEventListener("click", done);
  const row = el("div", "gds-note-b"); row.append(el("small", "", esc(t("Enter 저장 · ⇧Enter 줄바꿈"))), el("span", "git-grow"), cancel, save);
  box.append(ta, row); setTimeout(sync, 0); sync();
  return box;
}
function noteCard(s, n) {
  const c = cur;
  if (c.draft && c.draft.id === n.id) return composer(s);
  const w = M.noteWhere(n); const stale = M.noteStale(n, (side, line) => (s.textAt ? s.textAt.get(`${side}:${line}`) : null));
  const box = el("div", "gds-note", `<div class="gds-note-l">${esc(t("메모"))} · ${esc(t(w.text, w.vars))}${n.side === "old" ? ` · ${esc(t("이전 내용"))}` : ""}${stale ? ` · <em>${esc(t("줄이 바뀜"))}</em>` : ""}</div><div class="gds-note-t">${esc(n.body)}</div>`);
  const acts = el("div", "gds-note-a");
  const ib = (icon, title, fn) => { const b = el("button", "git-ib", icon); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.addEventListener("click", fn); acts.append(b); };
  ib(icons.sendUp({ size: 13 }), t("이 메모만 보내기"), () => void import("./git-panel.js").then((m) => m.sendNotes([n.id])));
  ib(icons.edit({ size: 13 }), t("메모 고치기"), () => startNote(s, { side: n.side, a: n.startLine, b: n.line, id: n.id, body: n.body }));
  ib(icons.trash({ size: 13 }), t("메모 지우기"), async () => {
    try { await gitCall(c.o.ctx, "git.note.remove", { ids: [n.id] }); } catch (e) { toast(t(M.errorText(e))); return; }
    c.notes = c.notes.filter((x) => x.id !== n.id); drawBody(s); paintHead(); void import("./git-panel.js").then((m) => m.reloadNotes());
  });
  box.append(acts);
  return box;
}
/** 이 화면에 놓을 메모인가 — 커밋 메모는 그 커밋에서만, 나머지는 작업 폴더 쪽 화면에서. */
const noteHere = (n) => (n.sha ? cur.o.sha && (n.sha === cur.o.sha) : cur.o.scope !== "commit" && cur.o.scope !== "stash");
function placeNotes(s, table) {
  const c = cur; const rows = [...table.children];
  const find = (side, no) => rows.find((r) => (side === "old" ? r.dataset.o : r.dataset.n) === String(no) && (side === "new" || r.classList.contains("gds-l2") || r.classList.contains("del") || r.classList.contains("ctx")));
  for (const n of c.notes.filter((x) => x.path === s.f.path && x.line)) {
    if (!noteHere(n)) { n._placed = true; continue; }
    let at = find(n.side, n.line); if (!at) continue;
    while (at.nextSibling && at.nextSibling.classList?.contains("gds-note")) at = at.nextSibling;
    at.after(noteCard(s, n)); n._placed = true;
  }
  const d = c.draft;
  if (d && d.path === s.f.path && d.b && !d.id) { const at = find(d.side, d.b); if (at) at.after(composer(s)); else table.append(composer(s)); }
}
// ── 이동 ──────────────────────────────────────────────────────────────────────
function jump() {
  const c = cur; if (!c || !c.files || !c.o.path) return;
  const s = c.secs.get(c.o.path);
  if (!s) { if (c.data && c.data.files.length) toast(t("그 파일의 변경이 이미 없습니다")); return; }
  c.focusPath = c.o.path; c.collapsed.delete(c.o.path); syncSec(s); if (!s.drawn) drawBody(s);
  s.box.scrollIntoView({ block: "start" });
  if (c.o.line) { const r = s.body.querySelector(c.o.side === "old" ? `[data-o="${c.o.line}"]` : `[data-n="${c.o.line}"]`); if (r) { r.scrollIntoView({ block: "center" }); r.classList.add("flash"); setTimeout(() => r.classList.remove("flash"), 1500); } }
  paintTree(); emit();
}
function step(d) {
  const c = cur; if (!c) return;
  const marks = [...c.list.querySelectorAll(".gds-hunk")]; const top = c.list.getBoundingClientRect().top + 40;
  const pos = marks.map((m) => m.getBoundingClientRect().top - top);
  const i = d > 0 ? pos.findIndex((y) => y > 4) : pos.reduce((k, y, j) => (y < -4 ? j : k), -1);
  if (i >= 0 && marks[i]) c.list.scrollTop += pos[i];
}
