// git-panel.js — 오른쪽 Git 패널(변경 · 체크). 배치·순서는 참고 앱의 right-sidebar/source-control 을 따른다(MIT).
//  위에서 아래로: 탭 → 도구 줄(거르기·⋯) → 브랜치 줄 → 메모 선반 → [충돌/진행 카드 → 커밋 칸 → 충돌·변경·스테이지 → 이 브랜치의 커밋] → 커밋 기록.
//  상태의 정본은 데몬(git-repo.js)이다 — 여기는 보이는 동안 물어보고(rev 로 바뀐 때만 받는다) 그린다.
import { activeWs, isThisHost } from "./state.js";
import * as S from "./state.js";
import { icons } from "./icons.js";
import { fileIcon } from "./fileicons.js";
import * as i18n from "./i18n/index.js";
import * as M from "./git-model.js";
import { gitCall, gitOp, gitCancel, hostHasGit } from "./git-api.js";
import { refreshHostCaps, onCapsChanged } from "./tasks-api.js";
import { el, esc, ask, askText, toast, sendToAgent } from "./git-dialogs.js";
import { openDiffStage, closeDiffStage, diffStageInfo, refreshDiffStage, onStageChange } from "./git-diff-view.js";
import { renderVault } from "./conv-vault-view.js";
import { renderNotes } from "./notes-view.js";
import { renderChecks, checksTick, checksBadge } from "./git-checks.js";

const t = (s, v) => i18n.t(s, v || undefined);
const LS = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (_) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) { /* noop */ } } };
const K = { tab: "cpt.git.tab", open: "cpt.git.open", width: "cpt.git.width", view: "cpt.git.view", order: "cpt.git.order", agent: "cpt.git.agent", hist: "cpt.git.histH" };
const ROW_CAP = 400;
const STATUS_CLS = { M: "m", A: "a", D: "d", R: "r", C: "r", U: "u", "!": "x" };

let root = null; let bodyEl = null; let ui = null;
let cur = null;           // 지금 보이는 워크스페이스의 저장소 상태
const stores = new Map(); // wsId → store
let timer = null;

// ── 열림·폭 ───────────────────────────────────────────────────────────────────
export function gitPanelOpen() { return LS.get(K.open, "0") === "1"; }
export function gitPanelTab() { return LS.get(K.tab, "changes"); }
export function toggleGitPanel(tab) {
  const open = gitPanelOpen();
  if (open && (!tab || gitPanelTab() === tab)) LS.set(K.open, "0");
  else { LS.set(K.open, "1"); if (tab) LS.set(K.tab, tab); }
  syncGitPanel(activeWs());
  S.emit();
}
export function showGitPanel(tab) { LS.set(K.open, "1"); if (tab) LS.set(K.tab, tab); syncGitPanel(activeWs()); S.emit(); }

export function mountGitPanel(panelEl) {
  root = panelEl;
  root.classList.add("git-panel");
  const clamp = (w) => Math.max(260, Math.min(Math.max(260, window.innerWidth - 420), Math.round(w)));
  root.style.width = clamp(parseInt(LS.get(K.width, "350"), 10) || 350) + "px";
  const grip = el("div", "git-grip");
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); grip.setPointerCapture(e.pointerId); grip.classList.add("dragging"); document.body.classList.add("resizing-col");
    const x0 = e.clientX; const w0 = root.getBoundingClientRect().width; let w = w0;
    const mv = (ev) => { w = clamp(w0 - (ev.clientX - x0)); root.style.width = w + "px"; };
    const up = () => { grip.classList.remove("dragging"); document.body.classList.remove("resizing-col"); grip.removeEventListener("pointermove", mv); grip.removeEventListener("pointerup", up); grip.removeEventListener("pointercancel", up); LS.set(K.width, String(w)); };
    grip.addEventListener("pointermove", mv); grip.addEventListener("pointerup", up); grip.addEventListener("pointercancel", up);
  });
  bodyEl = el("div", "git-root");
  root.append(grip, bodyEl);
  window.addEventListener("focus", () => void refresh());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
  S.onAgentTurnEnd((ev) => { if (cur && visible() && (!ev.cwd || ev.cwd === cur.ws.localPath || ev.cwd.startsWith((cur.ws.localPath || "") + "/"))) void refresh(); });
  onCapsChanged(() => { if (cur && visible()) paint(); });
  onStageChange(() => { if (cur && visible()) paintLists(); });
  bodyEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && cur && cur.sel.size) { cur.sel.clear(); paintLists(); e.stopPropagation(); }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing && gitPanelTab() === "changes" && cur) {
      const a = primary();
      if (a.enabled && a.kind === "commit") { e.preventDefault(); void runAction("commit"); }
    }
  });
}
function visible() { return !!root && root.offsetParent !== null && !document.hidden; }

export function syncGitPanel(ws) {
  if (!root) return;
  const show = !!ws && gitPanelOpen();
  root.style.display = show ? "" : "none";
  if (!ws || (diffStageInfo() && diffStageInfo().wsId !== ws.id)) closeDiffStage();
  if (!show) { clearTimeout(timer); timer = null; cur = null; return; }
  let st = stores.get(ws.id);
  if (!st) {
    st = { wsId: ws.id, st: null, err: null, loading: false, msg: "", filter: "", filterOpen: false, collapsed: new Set(), dirs: new Set(), sel: new Set(), anchor: null, shown: {},
      branch: null, log: null, logOpen: false, logFiles: new Map(), notes: [], notesOpen: false, busy: null, opErr: null, gen: null, pr: undefined, prData: null, prErr: null, lastMs: 0 };
    stores.set(ws.id, st);
  }
  st.ws = ws;
  st.ctx = { cwd: ws.localPath || "", host: ws.hostDeviceId };
  const changed = cur !== st;
  cur = st;
  if (changed) { paint(); void refresh(true); if (hostHasGit(ws.hostDeviceId) == null) void refreshHostCaps(); } else syncTab();
}
function schedule() {
  clearTimeout(timer);
  if (!cur) return;
  const base = isThisHost(cur.ws) ? 4000 : 10000;
  // 큰 저장소는 상태 한 번이 오래 걸린다 — 걸린 시간의 10배만큼 쉰다.
  timer = setTimeout(() => { if (visible()) void refresh(); else schedule(); }, Math.max(base, Math.min(300000, cur.lastMs * 10)));
}
/** 상태를 다시 묻는다. force 면 화면의 나머지(메모·PR)도. */
export async function refresh(force) {
  const s = cur;
  if (!s || !visible()) { schedule(); return; }
  if (s.loading) { s.again = true; return; }
  s.loading = true;
  const t0 = Date.now();
  try {
    const r = await gitCall(s.ctx, "git.repo.state", { ...(s.st && s.st.rev && !force ? { rev: s.st.rev } : {}), ...(s.base ? { base: s.base } : {}) });
    s.lastMs = Date.now() - t0;
    if (!r.unchanged) {
      const prev = s.st;
      s.st = r; s.err = null;
      for (const k of [...s.sel]) if (!r.entries || !r.entries.some((e) => M.entryKey(e) === k)) s.sel.delete(k);
      if (r.repo && (!prev || prev.head !== r.head || prev.base !== r.base || prev.branch !== r.branch)) { s.branch = null; s.log = null; s.logFiles.clear(); if (prev && prev.branch !== r.branch) { s.pr = undefined; s.prData = null; } }
      if (s === cur) { paint(); refreshDiffStage(); }
      if (r.repo) { void loadBranch(s); if (s.logOpen && !s.log) void loadLog(s); }
    } else if (s.err) { s.err = null; if (s === cur) paint(); }
    if (r.unchanged ? force : s.st.repo) void loadNotes(s);
    if (s.st && s.st.repo && (s.pr === undefined || force)) void checksTick(s, () => { if (s === cur) paint(); });
  } catch (e) {
    s.lastMs = Date.now() - t0;
    s.err = e;
    if (s === cur) paint();
  } finally {
    s.loading = false;
    if (s.again) { s.again = false; void refresh(); } else schedule();
  }
}
async function loadNotes(s) {
  try { const r = await gitCall(s.ctx, "git.note.list", {}); s.notes = r.items || []; if (s === cur) { paintNotes(); paintLists(); } } catch (_) { /* 메모는 없어도 된다 */ }
}
export function currentNotes() { return cur ? cur.notes : []; }
export async function reloadNotes() { if (cur) await loadNotes(cur); }
async function loadBranch(s) {
  const st = s.st;
  if (!st.base || !st.head || !(st.baseAhead > 0)) { s.branch = { key: "", files: [] }; if (s === cur) paintLists(); return; }
  const key = `${st.base}|${st.head}`;
  if (s.branch && s.branch.key === key) return;
  s.branch = { key, files: null };
  try {
    const r = await gitCall(s.ctx, "git.repo.diff", { scope: "branch", base: st.base, summary: true });
    if (s.branch && s.branch.key === key) s.branch = { key, files: r.files, total: r.total, additions: r.additions, deletions: r.deletions };
  } catch (e) { if (s.branch && s.branch.key === key) s.branch = { key, files: [], err: e }; }
  if (s === cur) { paintBranch(); paintLists(); }
}
async function loadLog(s, more) {
  if (s.logLoading) return;
  s.logLoading = true; paintHistory();
  try {
    const skip = more && s.log ? s.log.commits.length : 0;
    const r = await gitCall(s.ctx, "git.repo.log", { limit: 50, skip });
    s.log = skip ? { ...s.log, commits: [...s.log.commits, ...r.commits], more: r.more } : r;
  } catch (e) { s.log = s.log || { commits: [], err: e }; }
  s.logLoading = false;
  if (s === cur) paintHistory();
}

// ── 변이 공통 ─────────────────────────────────────────────────────────────────
/** op 실행 + 바쁨 표시 + 실패 기록 + 새로고침. 실패하면 null. opts.quiet = 실패를 커밋 칸에 남기지 않고 던진다. */
async function act(kind, method, params, { quiet, onOp } = {}) {
  const s = cur;
  if (!s || s.busy) return null;
  s.busy = kind; s.opErr = null; paintCommit(); paintBranch();
  try {
    const r = await gitOp(s.ctx, method, params, { onOp });
    return r;
  } catch (e) {
    if (quiet) throw e;
    s.opErr = { kind, code: e.code, message: M.errorText(e), detail: e.detail || {} };
    return null;
  } finally {
    s.busy = null;
    if (s === cur) { paintCommit(); paintBranch(); }
    void refresh(true);
  }
}
function primary() { return M.primaryAction(cur && cur.st, { message: cur && cur.msg, busy: cur && cur.busy, pr: cur && cur.pr, canPr: canPr() }); }
function canPr() { const s = cur; return !!(s && s.prData && s.prData.github && !s.prData.onBase && s.st && s.st.branch); }
function forceSpec() {
  const s = cur.st; const isBase = M.shortBase(s.base).replace(/^[^/]+\//, "") === s.branch;
  return [isBase ? M.CONFIRM.force_push_base : M.CONFIRM.force_push, { vars: { branch: s.upstream || s.branch } }];
}
export async function runAction(id) {
  const s = cur;
  if (!s || !s.st || s.busy) return;
  const st = s.st;
  const pushThen = async (then) => {
    const r = await act("commit", "git.repo.commit", { message: s.msg, ...(then ? { then } : {}) });
    if (!r) return;
    setMsg(s, "");
    if (r.pushError) s.opErr = { kind: "push", code: r.pushError.code, message: r.pushError.message, detail: {}, committed: true };
    paintCommit();
  };
  switch (id) {
    case "commit": return pushThen(null);
    case "commit_push": {
      if (!st.leasePush) return pushThen("push");
      const [spec, o] = forceSpec(); if (!await ask(spec, o)) return undefined;
      await pushThen(null); if (!s.opErr) await act("push", "git.repo.push", { force: true, confirm: true });
      return undefined;
    }
    case "commit_sync": return pushThen("sync");
    case "stage": return void act("stage", "git.repo.stage", { all: true });
    case "publish": case "push": return void act("push", "git.repo.push", {});
    case "force_push": { const [spec, o] = forceSpec(); if (await ask(spec, o)) await act("push", "git.repo.push", { force: true, confirm: true }); return undefined; }
    case "pull": return void act("pull", "git.repo.pull", { mode: "ff" });
    case "pull_merge": return void act("pull", "git.repo.pull", { mode: "merge" });
    case "pull_rebase": return void act("pull", "git.repo.pull", { mode: "rebase" });
    case "sync": return void act("sync", "git.repo.sync", { mode: "ff" });
    case "sync_merge": return void act("sync", "git.repo.sync", { mode: "merge" });
    case "sync_rebase": return void act("sync", "git.repo.sync", { mode: "rebase" });
    case "fetch": { const r = await act("fetch", "git.repo.fetch", {}); if (r) toast(t("원격 상태를 확인했습니다")); return undefined; }
    case "rebase_base": return void act("rebase", "git.repo.merge", { ref: st.base, how: "rebase" });
    case "merge_base": return void act("merge", "git.repo.merge", { ref: st.base });
    case "stash": { const r = await act("stash", "git.repo.stash", { action: "push" }); if (r) toast(t("변경을 임시 보관했습니다"), { label: t("목록 보기"), run: () => void openStashes() }); return undefined; }
    case "create_pr": showGitPanel("checks"); s.prForm = s.prForm || { open: true }; s.prForm.open = true; paint(); return undefined;
    case "amend": {
      const msg = s.msg.trim() || [st.lastCommit.subject, st.lastCommit.body].filter(Boolean).join("\n\n");
      if (st.lastPushed && !await ask(M.CONFIRM.amend_pushed)) return undefined;
      const r = await act("commit", "git.repo.commit", { message: msg, amend: true, confirm: true });
      if (r) setMsg(s, "");
      return undefined;
    }
    case "undo_commit": {
      if (st.lastPushed && !await ask(M.CONFIRM.undo_pushed)) return undefined;
      const r = await act("commit", "git.repo.commit.undo", { confirm: true });
      if (r && !s.msg.trim()) setMsg(s, r.message || "");
      return undefined;
    }
    default: return undefined;
  }
}
function setMsg(s, v) { s.msg = v; if (s === cur && ui && ui.ta) { ui.ta.value = v; sizeTa(); } }

async function discard(items) {
  const s = cur;
  if (!items.length) return;
  const spec = M.discardDialog(items);
  if (!await ask(spec)) return;
  const r = await act("discard", "git.repo.discard", { items: items.map((e) => ({ path: e.path, area: e.area })), confirm: true });
  if (r) toast(t("변경 {n}개를 버렸습니다", { n: r.count }), { label: t("되돌리기"), run: () => void undoDiscard(s, r.backupId) });
}
async function undoDiscard(s, backupId) {
  if (s !== cur) return;
  const r = await act("discard", "git.repo.discard.undo", { backupId });
  if (r) toast(r.skipped && r.skipped.length ? t("{n}개를 되돌렸고, 그 사이 바뀐 {m}개는 그대로 뒀습니다", { n: r.restored, m: r.skipped.length }) : t("되돌렸습니다"));
}
const stage = (paths) => act("stage", "git.repo.stage", { paths });
const unstage = (paths) => act("stage", "git.repo.unstage", { paths });
async function resolveConflict(e, side) {
  try { const r = await act("resolve", "git.repo.resolve", { paths: [e.path], side }, { quiet: true }); if (r && r.backupId) toast(t("해결했습니다"), { label: t("되돌리기"), run: () => void undoDiscard(cur, r.backupId) }); } catch (er) {
    if (er.code === "MARKERS_LEFT" && await ask(M.CONFIRM.markers)) { await act("resolve", "git.repo.resolve", { paths: [e.path], side, confirm: true }); return; }
    if (er.code !== "MARKERS_LEFT") toast(t(M.errorText(er)));
  }
}

// ── 그리기 ────────────────────────────────────────────────────────────────────
function iconBtn(icon, title, fn, cls) {
  const b = el("button", "git-ib " + (cls || ""), icon); b.type = "button"; b.title = title; b.setAttribute("aria-label", title);
  b.addEventListener("click", (e) => { e.stopPropagation(); fn(e); });
  return b;
}
export function popMenu(at, items) {
  document.querySelectorAll(".pv-menu.git-menu").forEach((n) => n.remove());
  const m = el("div", "pv-menu git-menu"); m.setAttribute("role", "menu");
  for (const it of items) {
    if (!it) { m.append(el("div", "git-menu-sep")); continue; }
    if (it.head) { m.append(el("div", "git-menu-head", esc(it.head))); continue; }
    const r = el("button", "pv-menu-item git-mi" + (it.danger ? " danger" : "")); r.type = "button"; r.setAttribute("role", "menuitem");
    r.disabled = it.enabled === false;
    r.innerHTML = `<span class="git-mi-ck">${it.on ? icons.check({ size: 13 }) : ""}</span><span class="git-mi-b"><span>${esc(it.label)}</span>${it.hint ? `<small>${esc(it.hint)}</small>` : ""}</span>${it.count ? `<span class="git-mi-n">${esc(it.count)}</span>` : ""}`;
    r.addEventListener("click", () => { close(); it.run?.(); });
    m.append(r);
  }
  document.body.append(m);
  const w = m.offsetWidth; const h = m.offsetHeight;
  const r = at.getBoundingClientRect ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
  const x = at.getBoundingClientRect ? r.right - w : r.left;
  m.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x)) + "px";
  m.style.top = (r.bottom + 4 + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4) + "px";
  const close = () => { m.remove(); document.removeEventListener("mousedown", out, true); document.removeEventListener("keydown", key, true); };
  const out = (e) => { if (!m.contains(e.target)) close(); };
  const key = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); const f = [...m.querySelectorAll("button:not([disabled])")]; const i = f.indexOf(document.activeElement);
      f[(i + (e.key === "ArrowDown" ? 1 : -1) + f.length) % f.length]?.focus();
    }
  };
  setTimeout(() => { document.addEventListener("mousedown", out, true); document.addEventListener("keydown", key, true); }, 0);
}

function paint() {
  if (!bodyEl || !cur) return;
  if (!ui || ui.store !== cur) build();
  syncTab();
}
function build() {
  bodyEl.innerHTML = "";
  ui = { store: cur };
  const tabs = el("div", "git-tabs");
  const mkTab = (id, icon, label) => {
    const b = el("button", "git-tab"); b.type = "button"; b.dataset.tab = id; b.title = label;
    b.innerHTML = `${icon}<span>${esc(label)}</span><span class="git-tab-n"></span>`;
    b.addEventListener("click", () => { LS.set(K.tab, id); syncTab(); if (id === "checks") void checksTick(cur, () => paint(), true); });
    tabs.append(b); return b;
  };
  ui.tabChanges = mkTab("changes", icons.gitBranch({ size: 14 }), t("변경"));
  ui.tabChecks = mkTab("checks", icons.circleCheck({ size: 14 }), t("체크"));
  ui.tabVault = mkTab("vault", icons.history({ size: 14 }), t("보관함"));
  ui.tabNotes = mkTab("notes", icons.edit({ size: 14 }), t("메모"));
  tabs.append(el("span", "git-grow"), ui.refresh = iconBtn(icons.refresh({ size: 14 }), t("새로고침"), () => { void refresh(true); if (gitPanelTab() === "checks") void checksTick(cur, () => paint(), true); }), iconBtn(icons.x({ size: 14 }), t("닫기"), () => toggleGitPanel()));
  ui.changes = el("div", "git-changes"); ui.checks = el("div", "git-checks"); ui.vault = el("div", "cv-root"); ui.wsNotes = el("div", "nt-root");
  ui.tools = el("div", "git-tools"); ui.branchRow = el("div", "git-branchrow"); ui.notes = el("div", "git-notes");
  ui.scroll = el("div", "git-scroll"); ui.cards = el("div"); ui.commit = el("div", "git-commit"); ui.lists = el("div", "git-lists"); ui.notice = el("div", "git-notice");
  ui.hist = el("div", "git-hist"); ui.bulk = el("div", "git-bulk");
  ui.scroll.append(ui.cards, ui.commit, ui.notice, ui.lists);
  ui.changes.append(ui.tools, ui.branchRow, ui.notes, ui.scroll, ui.hist, ui.bulk);
  bodyEl.append(tabs, ui.changes, ui.checks, ui.vault, ui.wsNotes);
  buildCommit(); paintTools();
}
function syncTab() {
  if (!ui || !cur) return;
  const tab = gitPanelTab();
  ui.tabChanges.classList.toggle("on", tab === "changes"); ui.tabVault.classList.toggle("on", tab === "vault"); ui.tabNotes.classList.toggle("on", tab === "notes"); ui.tabChecks.classList.toggle("on", tab === "checks");
  const n = cur.st && cur.st.entries ? new Set(cur.st.entries.map((e) => e.path)).size : 0;
  ui.tabChanges.querySelector(".git-tab-n").textContent = n ? String(n) : "";
  const badge = checksBadge(cur);
  ui.tabChecks.querySelector(".git-tab-n").innerHTML = badge ? `<i class="tv-dot ${badge}"></i>` : "";
  ui.vault.style.display = tab === "vault" ? "" : "none";
  ui.wsNotes.style.display = tab === "notes" ? "" : "none";
  ui.refresh.style.display = tab === "vault" || tab === "notes" ? "none" : "";
  if (tab === "notes") { ui.changes.style.display = "none"; ui.checks.style.display = "none"; renderNotes(ui.wsNotes, cur.ws); return; }
  if (tab === "vault") { ui.changes.style.display = "none"; ui.checks.style.display = "none"; renderVault(ui.vault, cur.ws); return; }
  ui.changes.style.display = tab === "checks" ? "none" : ""; ui.checks.style.display = tab === "checks" ? "" : "none";
  const gate = tab === "checks" ? checksGate() || gateView() : gateView();
  if (gate) { const host = tab === "checks" ? ui.checks : ui.changes; ui.gated = true; host.innerHTML = ""; host.append(gate); return; }
  if (ui.gated) { ui.gated = false; build(); syncTab(); return; }
  if (tab === "checks") renderChecks(ui.checks, cur, { repaint: paint, refresh: () => refresh(true), showChanges: () => { LS.set(K.tab, "changes"); syncTab(); } });
  else { paintBranch(); paintNotes(); paintCards(); paintCommit(); paintLists(); paintHistory(); }
}
/** 체크 = 이 브랜치의 PR 에 걸린 CI·리뷰 결과. 저장소가 아니면 "변경" 과 같은 문구가 아니라 체크가 무엇이고
 *  왜 볼 게 없는지를 말한다(2026-12-02: 둘이 같은 화면이라 "체크가 고장났다" 로 읽혔다). */
function checksGate() {
  const s = cur;
  if (!(s.st && s.st.repo === false)) return null;
  const d = el("div", "empty git-empty");
  d.append(el("div", "empty-title", esc(t("볼 체크가 없어요"))));
  d.append(el("div", "empty-desc", esc(t("체크는 이 브랜치의 PR 에 걸린 CI·리뷰 결과를 보여 줘요. 이 폴더는 git 저장소가 아니라 PR 이 없어요. 저장소인 하위 폴더를 워크스페이스로 열면 거기서 보여요."))));
  return d;
}
function gateView() {
  const s = cur;
  const box = (title, text, b) => { const d = el("div", "empty git-empty"); d.append(el("div", "empty-title", esc(title))); if (text) d.append(el("div", "empty-desc", esc(text))); if (b) d.append(b); return d; };
  const retry = (label, fn) => { const b = el("button", "btn"); b.textContent = label; b.addEventListener("click", fn); return b; };
  if (hostHasGit(s.ws.hostDeviceId) === false && !s.st) return box(t("이 PC 앱을 업데이트해 주세요"), t("Git 패널은 새 버전에서 쓸 수 있습니다"));
  if (s.st && s.st.repo === false) {
    return box(t("git 저장소가 아닙니다"), t("이 폴더를 저장소로 만들면 변경을 기록할 수 있습니다"), retry(t("저장소 만들기"), async () => { const r = await act("init", "git.repo.init", {}); if (!r && s.opErr) toast(t(s.opErr.message)); }));
  }
  if (!s.st && s.err) return box(t(M.errorText(s.err)), "", retry(t("다시 시도"), () => void refresh(true)));
  if (!s.st) return box(t("불러오는 중…"));
  return null;
}
function paintTools() {
  const s = cur; const h = ui.tools; h.innerHTML = "";
  if (s.filterOpen) {
    const i = el("input", "git-filter"); i.placeholder = t("파일 거르기…"); i.value = s.filter; i.spellcheck = false;
    i.addEventListener("input", () => { s.filter = i.value.slice(0, 2048); paintLists(); });
    i.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); s.filter = ""; s.filterOpen = false; paintTools(); paintLists(); } });
    h.append(el("span", "git-filter-ic", icons.lcSearch({ size: 13 })), i, iconBtn(icons.x({ size: 13 }), t("거르기 닫기"), () => { s.filter = ""; s.filterOpen = false; paintTools(); paintLists(); }));
    i.focus();
    return;
  }
  const pr = s.prData && s.prData.pr;
  if (pr && pr.state === "open") { const b = el("button", "git-prlink", `${icons.gitBranch({ size: 12 })}<span>PR #${pr.number}</span>`); b.title = pr.title; b.addEventListener("click", () => { LS.set(K.tab, "checks"); syncTab(); }); h.append(b); } else if (canPr() && s.prData && !pr && (s.st.baseAhead || 0) > 0) { const b = el("button", "git-prlink", esc(t("PR 만들기"))); b.addEventListener("click", () => void runAction("create_pr")); h.append(b); }
  h.append(el("span", "git-grow"), iconBtn(icons.lcSearch({ size: 14 }), t("파일 거르기"), () => { s.filterOpen = true; paintTools(); }), iconBtn(icons.ellipsis({ size: 14 }), t("더 보기"), (e) => {
    const tree = LS.get(K.view, "list") === "tree"; const stagedFirst = LS.get(K.order, "changes") === "staged";
    popMenu(e.currentTarget, [
      { label: t("목록으로 보기"), on: !tree, run: () => { LS.set(K.view, "list"); paintLists(); } }, { label: t("폴더로 보기"), on: tree, run: () => { LS.set(K.view, "tree"); paintLists(); } }, null,
      { label: t("변경을 먼저"), on: !stagedFirst, run: () => { LS.set(K.order, "changes"); paintLists(); } }, { label: t("스테이지를 먼저"), on: stagedFirst, run: () => { LS.set(K.order, "staged"); paintLists(); } }, null,
      { label: t("모든 변경 한 화면에서 보기"), run: () => openAll("worktree") },
      { label: t("기준 브랜치 바꾸기…"), run: () => void pickBase() }, { label: t("임시 보관 목록…"), count: s.st && s.st.stashes ? String(s.st.stashes) : "", run: () => void openStashes() },
      { label: t("원격 상태 가져오기"), enabled: !s.busy && !!(s.st && s.st.remotes && s.st.remotes.length), run: () => void runAction("fetch") },
    ]);
  }));
}
function paintBranch() {
  const s = cur; const st = s.st; const h = ui.branchRow; h.innerHTML = "";
  if (!st || !st.repo) return;
  const b = el("button", "git-branch", `${icons.gitBranch({ size: 12 })}<span>${esc(st.branch || (st.head ? t("분리됨 {sha}", { sha: st.head.slice(0, 7) }) : t("커밋 없음")))}</span>${icons.chevronDown({ size: 11 })}`);
  b.title = t("브랜치 바꾸기"); b.addEventListener("click", () => void pickBranch());
  h.append(b);
  if (st.base && st.branch !== M.shortBase(st.base)) {
    const x = el("button", "git-base", esc(M.shortBase(st.base))); x.title = t("기준 브랜치 바꾸기"); x.addEventListener("click", () => void pickBase()); h.append(x);
    if (st.baseAhead) h.append(stat(`↑${st.baseAhead}`, t("{ref} 보다 커밋 {n}개 앞섬", { ref: M.shortBase(st.base), n: st.baseAhead })));
    if (st.baseBehind) h.append(stat(`↓${st.baseBehind}`, t("{ref} 보다 커밋 {n}개 뒤처짐", { ref: M.shortBase(st.base), n: st.baseBehind })));
    if (s.branch && s.branch.files && s.branch.files.length) { const c = el("button", "git-lines", `<i class="add">+${s.branch.additions}</i><i class="del">−${s.branch.deletions}</i>`); c.title = t("이 브랜치의 변경 모두 보기"); c.addEventListener("click", () => openAll("branch")); h.append(c); }
  }
  h.append(el("span", "git-grow"));
  if (st.upstream && !st.upstreamGone && (st.ahead || st.behind)) h.append(stat([st.behind ? `↓${st.behind}` : "", st.ahead ? `↑${st.ahead}` : ""].filter(Boolean).join(" "), t("원격 {ref}: 받을 것 {b}개, 올릴 것 {a}개", { ref: st.upstream, b: st.behind, a: st.ahead })));
  if (s.busy) h.append(el("span", "git-spin", icons.loader({ size: 12 })));
}
const stat = (text, title) => { const x = el("span", "git-stat"); x.textContent = text; x.title = title; return x; };

// 메모 선반
function paintNotes() {
  const s = cur; if (!ui || ui.store !== s || !s.st || !s.st.repo) return;
  const h = ui.notes; h.innerHTML = ""; h.style.display = s.notes.length ? "" : "none";
  if (!s.notes.length) return;
  const head = el("div", "git-notes-h");
  const tg = el("button", "git-sec-t", `${chev(s.notesOpen)}<span>${esc(t("메모"))}</span><em>${s.notes.length}</em>`); tg.addEventListener("click", () => { s.notesOpen = !s.notesOpen; paintNotes(); });
  head.append(tg, el("span", "git-grow"), iconBtn(icons.sendUp({ size: 14 }), t("메모를 에이전트에게 보내기"), () => void sendNotes()), iconBtn(icons.copy({ size: 14 }), t("메모 모두 복사"), async () => {
    try { const r = await gitCall(s.ctx, "git.note.text", {}); await navigator.clipboard.writeText(r.text); toast(t("메모를 복사했습니다")); } catch (_) { toast(t("복사하지 못했습니다")); }
  }), iconBtn(icons.ellipsis({ size: 14 }), t("더 보기"), (e) => popMenu(e.currentTarget, [{ label: t("메모 모두 지우기…"), danger: true, run: async () => {
    if (!await ask(M.CONFIRM.notes_clear, { vars: { n: s.notes.length } })) return;
    try { await gitCall(s.ctx, "git.note.remove", { all: true, confirm: true }); } catch (er) { toast(t(M.errorText(er))); }
    await loadNotes(s); refreshDiffStage(true);
  } }])));
  h.append(head);
  if (!s.notesOpen) return;
  const by = new Map();
  for (const n of s.notes) { if (!by.has(n.path)) by.set(n.path, []); by.get(n.path).push(n); }
  for (const [p, list] of by) {
    h.append(el("div", "git-note-f", esc(p)));
    for (const n of list) {
      const w = M.noteWhere(n);
      const r = el("div", "git-note", `<button class="git-note-b"><small>${esc(t(w.text, w.vars))}</small><span>${esc(n.body)}</span></button>`);
      r.firstChild.addEventListener("click", () => openNote(n));
      r.append(iconBtn(icons.x({ size: 12 }), t("메모 지우기"), async () => { try { await gitCall(s.ctx, "git.note.remove", { ids: [n.id] }); } catch (er) { toast(t(M.errorText(er))); } await loadNotes(s); refreshDiffStage(true); }));
      h.append(r);
    }
  }
}
function openNote(n) {
  const scope = n.scope === "conflict" ? "worktree" : n.scope;
  openDiffStage({ ws: cur.ws, ctx: cur.ctx, scope, sha: n.sha, base: scope === "branch" ? cur.st.base : undefined, path: n.path, line: n.line, side: n.side });
}
export async function sendNotes(ids) {
  const s = cur; if (!s) return;
  let pack = null;
  const ok = await sendToAgent(s.ws, { title: t("메모를 에이전트에게 보내기"), load: async () => { pack = await gitCall(s.ctx, "git.note.text", ids ? { ids } : {}); return pack.text; } });
  if (!ok || !pack) return;
  // 보낸 메모는 치운다 — 보내는 사이 고친 메모는 데몬이 남긴다.
  try { await gitCall(s.ctx, "git.note.remove", { ids: pack.ids, stamps: pack.stamps }); } catch (_) { /* 남아도 다시 보낼 수 있다 */ }
  await loadNotes(s); refreshDiffStage(true);
}

// 카드(충돌·진행 중·잘림·오류)
function paintCards() {
  const s = cur; const st = s.st; const h = ui.cards; h.innerHTML = "";
  if (!st || !st.repo) return;
  const c = M.countsOf(st);
  const card = (cls, title, text, btns) => {
    const d = el("div", "git-card " + cls, `<div class="git-card-h">${icons.info({ size: 15 })}<b>${esc(title)}</b></div>${text ? `<div class="git-card-t">${esc(text)}</div>` : ""}`);
    for (const [label, cls2, fn, off] of btns) { const b = el("button", "btn small " + cls2); b.textContent = label; b.disabled = !!off || !!s.busy; b.addEventListener("click", fn); d.append(b); }
    h.append(d);
  };
  const op = st.operation;
  const name = op ? t(M.OP_NAME[op.kind] || "작업") : "";
  const abort = async () => { if (await ask(M.CONFIRM.abort)) await act("operation", "git.repo.operation", { action: "abort", confirm: true }); };
  const skip = async () => { if (await ask(M.CONFIRM.skip)) await act("operation", "git.repo.operation", { action: "skip", confirm: true }); };
  const withAi = () => void sendToAgent(s.ws, { title: t("충돌 해결을 에이전트에게 맡기기"), load: async () => (await gitCall(s.ctx, "git.repo.agentText", { kind: "conflicts" })).text });
  const step = op && op.total ? ` ${op.step || 1}/${op.total}` : "";
  if (c.conflicts) {
    card("warn", (op ? t("{name} 충돌", { name }) + step : t("충돌")) + ": " + t("{n}개 남음", { n: c.conflicts }), t("푼 파일은 충돌 목록에서 빠져 스테이지로 옮겨집니다"), [
      [t("에이전트에게 맡기기"), "primary", withAi], [t("충돌 파일 보기"), "", () => openAll("worktree")],
      ...(op ? [...(op.kind === "rebase" ? [[t("이 커밋 건너뛰기"), "", skip]] : []), [t("{name} 중단", { name }), "danger", abort]] : []),
    ]);
  } else if (op) {
    card("", t("{name} 진행 중", { name }) + step, "", [[op.kind === "merge" ? t("병합 마치기") : t("{name} 계속", { name }), "primary", () => void act("operation", "git.repo.operation", { action: "continue" })], ...(op.kind === "rebase" ? [[t("이 커밋 건너뛰기"), "", skip]] : []), [t("{name} 중단", { name }), "danger", abort]]);
  }
  if (st.truncated) card("", t("변경이 너무 많습니다"), t("앞의 {n}개만 보입니다", { n: st.entries.length }), [[t("모두 스테이지"), "", () => void runAction("stage")]]);
  if (s.err) card("warn", t("저장소를 읽지 못했습니다"), t(M.errorText(s.err)) + " " + t("보이는 내용이 낡았을 수 있습니다"), [[t("다시 시도"), "", () => void refresh(true)]]);
}

// 커밋 칸 — 글상자는 다시 만들지 않는다(입력·한글 조합이 끊긴다).
function buildCommit() {
  const s = cur; const h = ui.commit; h.innerHTML = "";
  ui.taWrap = el("div", "git-ta-w");
  ui.ta = el("textarea", "git-ta"); ui.ta.placeholder = t("커밋 메시지"); ui.ta.value = s.msg; ui.ta.setAttribute("aria-label", t("커밋 메시지"));
  ui.ta.addEventListener("input", () => { s.msg = ui.ta.value; sizeTa(); paintButtons(); });
  ui.ai = iconBtn(icons.zap({ size: 14 }), "", () => void genCommit(), "git-ai");
  ui.ai.addEventListener("contextmenu", (e) => { e.preventDefault(); pickGenAgent(ui.ai); });
  ui.taWrap.append(ui.ta, ui.ai);
  ui.btns = el("div", "git-btns");
  h.append(ui.taWrap, ui.btns);
  sizeTa();
}
function sizeTa() { const n = (ui.ta.value.slice(0, 65536).match(/\n/g) || []).length + 1; ui.ta.rows = Math.max(2, Math.min(12, n)); }
const PICON = { commit: "check", stage: "plus", push: "arrowUp", force_push: "arrowUp", sync: "repeat", publish: "cloud", create_pr: "gitBranch" };
function paintCommit() {
  const s = cur; const st = s.st;
  if (!ui || ui.store !== s || !st || !st.repo) return;
  const c = M.countsOf(st);
  const clean = !c.conflicts && !c.changes && !c.staged;
  // 병합류가 진행 중이면 커밋 칸 대신 위 카드가 다음 행동이다.
  ui.commit.style.display = st.operation || c.conflicts ? "none" : "";
  ui.taWrap.style.display = clean ? "none" : "";
  paintButtons();
  const n = ui.notice; n.innerHTML = "";
  const e = s.opErr;
  if (e) {
    const d = el("div", "git-err"); d.setAttribute("role", "alert");
    const hook = e.code === "COMMIT_HOOK_FAILED" || e.code === "PUSH_DENIED" || (e.kind === "push" && e.code === "GIT_FAILED");
    const title = e.code === "COMMIT_HOOK_FAILED" ? t("커밋이 훅에서 막혔습니다") : (e.committed ? t("커밋은 됐고, 푸시가 실패했습니다") + " — " : "") + t(e.message);
    d.append(el("div", "git-err-t", esc(title)));
    const files = (e.detail.files || []).slice(0, 8);
    if (files.length) d.append(el("div", "git-err-f", files.map(esc).join("<br>")));
    if (e.detail.stderrTail) { const x = el("details", "", `<summary>${esc(t("자세히"))}</summary><pre>${esc(e.detail.stderrTail)}</pre>`); d.append(x); }
    const row = el("div", "git-err-b");
    const add = (label, fn) => { const b = el("button", "btn small"); b.textContent = label; b.disabled = !!s.busy; b.addEventListener("click", fn); row.append(b); };
    if (hook && e.detail.stderrTail) add(t("에이전트에게 맡기기"), () => void sendToAgent(s.ws, { title: t("막힌 원인을 에이전트에게 맡기기"), load: async () => (await gitCall(s.ctx, "git.repo.agentText", { kind: "recovery", what: e.kind === "push" ? "push" : "commit", output: e.detail.stderrTail, files: (st.entries || []).filter((x) => x.area === "staged").map((x) => x.path).slice(0, 40) })).text }));
    if (e.code === "COMMIT_HOOK_FAILED") add(t("훅 건너뛰고 커밋"), async () => { const r = await act("commit", "git.repo.commit", { message: s.msg, noVerify: true }); if (r) setMsg(s, ""); });
    if (e.code === "PUSH_REJECTED") { add(t("받고 다시 올리기"), () => void runAction("sync")); }
    if (e.code === "DIVERGED") { const k = e.kind === "sync" ? "sync" : "pull"; add(t("병합으로 받기"), () => void runAction(`${k}_merge`)); add(t("리베이스로 받기"), () => void runAction(`${k}_rebase`)); }
    if (e.code === "LEASE_STALE") add(t("원격 상태 가져오기"), () => void runAction("fetch"));
    if (e.code === "DIRTY_OVERWRITE") add(t("임시 보관하고 다시"), async () => { const again = e.kind === "pull" || e.kind === "sync" ? e.kind : null; const r = await act("stash", "git.repo.stash", { action: "push" }); if (r && again) await runAction(again); else if (r) toast(t("변경을 임시 보관했습니다")); });
    add(t("닫기"), () => { s.opErr = null; paintCommit(); });
    d.append(row); n.append(d);
  }
  if (s.genErr) { const d = el("div", "git-err", `<div class="git-err-t">${esc(t(s.genErr))}</div>`); n.append(d); }
}
function paintButtons() {
  const s = cur; const st = s.st;
  if (!ui || ui.store !== s || !st) return;
  const a = primary(); const h = ui.btns; h.innerHTML = "";
  const p = el("button", "btn git-primary"); p.type = "button"; p.disabled = !a.enabled; p.title = t(a.title || "", a.vars);
  p.innerHTML = `${a.busy ? `<span class="git-spin">${icons.loader({ size: 13 })}</span>` : PICON[a.kind] ? icons[PICON[a.kind]]({ size: 14 }) : ""}<span>${esc(t(a.label, a.vars))}${a.kind === "push" && st.ahead ? ` ${st.ahead}` : a.kind === "pull" && st.behind ? ` ${st.behind}` : ""}</span>`;
  p.addEventListener("click", () => void runAction(a.kind));
  const more = el("button", "btn git-more", icons.chevronDown({ size: 13 })); more.type = "button"; more.title = t("커밋·원격 동작 더 보기"); more.setAttribute("aria-label", more.title);
  more.addEventListener("click", () => popMenu(more, M.actionMenu(st, { message: s.msg, busy: s.busy, pr: s.pr, canPr: canPr() }).map((m) => (m ? { ...m, label: t(m.label, m.vars), hint: m.hint ? t(m.hint) : "", count: m.n ? String(m.n) : "", run: () => void runAction(m.id) } : null))));
  h.append(p, more);
  const c = M.countsOf(st);
  const why = s.gen ? t("커밋 메시지를 쓰는 중입니다. 누르면 멈춥니다") : s.busy ? t("다른 git 작업이 진행 중…") : c.conflicts ? t("충돌을 먼저 해결해 주세요") : !(c.staged + c.changes) ? t("요약할 변경이 없습니다") : s.msg.trim() ? t("다시 쓰려면 메시지를 비워 주세요") : "";
  ui.ai.disabled = !s.gen && !!why; ui.ai.title = why || t("AI 로 커밋 메시지 쓰기(오른쪽 클릭: 에이전트 고르기)"); ui.ai.setAttribute("aria-label", ui.ai.title);
  ui.ai.innerHTML = s.gen ? `<span class="git-spin">${icons.loader({ size: 14 })}</span><span class="git-stop">${icons.stop({ size: 12 })}</span>` : icons.zap({ size: 14 });
  ui.ai.classList.toggle("busy", !!s.gen);
}
async function genCommit() {
  const s = cur;
  if (s.gen) { void gitCancel(s.ctx, s.gen.opId); return; }
  s.gen = { opId: null }; s.genErr = null; paintButtons(); paintCommit();
  try {
    const r = await gitOp(s.ctx, "git.repo.generate", { kind: "commit", ...genOpts() }, { onOp: (id) => { s.gen = { opId: id }; } });
    // 그 사이 손으로 쓴 글이 있으면 덮지 않는다.
    if (!s.msg.trim()) setMsg(s, r.message);
  } catch (e) { if (e.code !== "CANCELLED") s.genErr = M.errorText(e); }
  s.gen = null;
  if (s === cur) paintCommit();
}
export function genOpts() { let o = {}; try { o = JSON.parse(LS.get(K.agent, "{}")) || {}; } catch (_) { o = {}; } return { ...(o.agent ? { agent: o.agent } : {}), ...(o.lang ? { lang: o.lang } : {}) }; }
export function pickGenAgent(at) {
  let o = {}; try { o = JSON.parse(LS.get(K.agent, "{}")) || {}; } catch (_) { o = {}; }
  const set = (x) => LS.set(K.agent, JSON.stringify({ ...o, ...x }));
  popMenu(at, [{ head: t("초안을 쓸 에이전트") }, ...[["", t("자동")], ["claude", "Claude"], ["codex", "Codex"], ["gemini", "Gemini"]].map(([v, l]) => ({ label: l, on: (o.agent || "") === v, run: () => set({ agent: v }) })), null,
    { head: t("언어") }, ...[["", t("최근 커밋과 같게")], ["ko", "한국어"], ["en", "English"]].map(([v, l]) => ({ label: l, on: (o.lang || "") === v, run: () => set({ lang: v }) }))]);
}

// 목록
const chev = (open) => `<span class="git-chev${open ? " open" : ""}">${icons.caretRight({ size: 12 })}</span>`;
function paintLists() {
  const s = cur; const st = s.st;
  if (!ui || ui.store !== s || !st || !st.repo) return;
  const top = ui.scroll.scrollTop; const h = ui.lists; h.innerHTML = "";
  const secs = M.buildSections(st, { filter: s.filter, order: LS.get(K.order, "changes") });
  for (const sec of secs) h.append(sectionEl(sec));
  const bf = (s.branch && s.branch.files) || [];
  const q = s.filter.trim().toLowerCase();
  const bl = bf.filter((f) => !q || f.path.toLowerCase().includes(q)).map((f) => ({ ...f, area: "branch" }));
  if (bl.length) h.append(sectionEl({ id: "branch", title: "이 브랜치에서 커밋함", items: bl, hint: t("{ref} 와 비교해 파일 {n}개", { ref: M.shortBase(st.base), n: s.branch.total }) }));
  if (s.branch && s.branch.err) { const d = el("div", "git-card warn", `<div class="git-card-t">${esc(t("기준 브랜치와 비교하지 못했습니다"))}</div>`); const b = el("button", "btn small"); b.textContent = t("기준 브랜치 바꾸기"); b.addEventListener("click", () => void pickBase()); d.append(b); h.append(d); }
  if (!secs.length && !bl.length && !st.operation) {
    const d = el("div", "git-clean");
    d.append(el("b", "", esc(q ? t("맞는 파일이 없습니다") : t("변경이 없습니다"))), el("span", "", esc(q ? t("\"{q}\" 와 맞는 파일이 없습니다", { q: s.filter }) : st.base ? t("작업 폴더가 깨끗하고 {base} 보다 앞선 커밋이 없습니다", { base: M.shortBase(st.base) }) : t("작업 폴더가 깨끗합니다"))));
    h.append(d);
  }
  ui.scroll.scrollTop = top;
  paintBulk();
}
function sectionEl(sec) {
  const s = cur; const open = !s.collapsed.has(sec.id);
  const box = el("div", "git-sec " + sec.id);
  const head = el("div", "git-sec-h");
  const tg = el("button", "git-sec-t", `${chev(open)}<span>${esc(t(sec.title))}</span><em>${sec.items.length}</em>`);
  if (sec.hint) tg.title = sec.hint;
  tg.addEventListener("click", () => { if (open) s.collapsed.add(sec.id); else s.collapsed.delete(sec.id); paintLists(); });
  head.append(tg, el("span", "git-grow"));
  const acts = el("span", "git-sec-a");
  const busy = !!s.busy; const q = !!s.filter.trim();
  if (!q && !busy) {
    if (sec.id === "changes") acts.append(iconBtn(icons.rotate({ size: 14 }), t("모두 버리기"), () => void discard(sec.items.filter((e) => !e.submodule))), iconBtn(icons.plus({ size: 14 }), t("모두 스테이지"), () => void runAction("stage")));
    if (sec.id === "staged") acts.append(iconBtn(icons.rotate({ size: 14 }), t("모두 버리기"), () => void discard(sec.items.filter((e) => !e.submodule))), iconBtn(icons.collapseAll({ size: 14 }), t("모두 스테이지 해제"), () => void act("stage", "git.repo.unstage", { all: true })));
  }
  const va = el("button", "git-va"); va.textContent = t("모두 보기"); va.addEventListener("click", () => openAll(sec.id === "staged" ? "staged" : sec.id === "branch" ? "branch" : "unstaged")); acts.append(va);
  head.append(acts); box.append(head);
  if (!open) return box;
  const list = el("div", "git-rows"); list.setAttribute("role", "list");
  const rows = LS.get(K.view, "list") === "tree" ? M.buildTree(sec.items, new Set([...s.dirs].filter((d) => d.startsWith(sec.id + ":")).map((d) => d.slice(sec.id.length + 1)))) : sec.items.map((entry) => ({ type: "file", entry, depth: 0, flat: true }));
  const cap = (s.shown[sec.id] || 1) * ROW_CAP;
  for (const r of rows.slice(0, cap)) list.append(r.type === "dir" ? dirRow(sec, r) : fileRow(sec, r));
  if (rows.length > cap) { const b = el("button", "git-moreb"); b.textContent = t("{n}개 더 보기", { n: rows.length - cap }); b.addEventListener("click", () => { s.shown[sec.id] = (s.shown[sec.id] || 1) + 1; paintLists(); }); list.append(b); }
  box.append(list);
  return box;
}
function dirRow(sec, r) {
  const s = cur; const key = `${sec.id}:${r.key}`; const open = !s.dirs.has(key);
  const d = el("div", "git-row dir"); d.style.paddingLeft = r.depth * 12 + 8 + "px";
  d.innerHTML = `${chev(open)}${icons.folder({ size: 14 })}<span class="git-nm">${esc(r.name)}</span><span class="git-cnt">${r.count}</span>`;
  d.addEventListener("click", () => { if (open) s.dirs.add(key); else s.dirs.delete(key); paintLists(); });
  const a = el("span", "git-acts");
  if (!s.filter.trim() && !s.busy) {
    const paths = r.entries.map((e) => e.path);
    if (sec.id === "changes") a.append(iconBtn(icons.rotate({ size: 14 }), t("폴더의 변경 버리기"), () => void discard(r.entries.filter((e) => !e.submodule))), iconBtn(icons.plus({ size: 14 }), t("폴더 스테이지"), () => void stage(paths)));
    if (sec.id === "staged") a.append(iconBtn(icons.collapseAll({ size: 14 }), t("폴더 스테이지 해제"), () => void unstage(paths)));
  }
  if (a.childElementCount) d.append(a);
  return d;
}
function fileRow(sec, r) {
  const s = cur; const e = r.entry; const key = M.entryKey(e);
  const info = diffStageInfo();
  const opened = info && info.path === e.path && info.scope === scopeOf(e);
  const d = el("div", `git-row st-${STATUS_CLS[e.status] || "m"}${opened ? " open" : ""}${s.sel.has(key) ? " sel" : ""}`);
  d.setAttribute("role", "listitem"); d.tabIndex = 0;
  d.style.paddingLeft = (r.flat ? 12 : r.depth * 12 + 20) + "px";
  d.title = (e.oldPath ? `${e.oldPath} → ` : "") + e.path;
  const nNotes = s.notes.filter((n) => n.path === e.path).length;
  const dir = r.flat ? M.dirName(e.path) : "";
  d.innerHTML = `${fileIcon(e.path, 14)}<span class="git-nmw"><span class="git-nm${e.status === "D" ? " gone" : ""}">${esc(M.baseName(e.path))}</span>${dir ? `<span class="git-dir">${esc(dir)}</span>` : ""}${e.conflict ? `<small>${esc(t(M.CONFLICT_NAME[e.conflict] || ""))}</small>` : ""}</span>`
    + (nNotes ? `<span class="git-ncnt">${icons.messageSquare({ size: 10 })}${nNotes}</span>` : "")
    + (e.area === "conflict" ? `<span class="git-pill">${esc(t("미해결"))}</span>` : `${e.additions ? `<i class="add">+${e.additions}</i>` : ""}${e.deletions ? `<i class="del">−${e.deletions}</i>` : ""}<span class="git-let" title="${esc(t(M.STATUS_NAME[e.status] || ""))}">${esc(e.status)}</span>`);
  const a = el("span", "git-acts");
  if (!s.busy) {
    if (e.area === "conflict") a.append(iconBtn(icons.check({ size: 14 }), t("해결됨으로 표시"), () => void resolveConflict(e, "mark")), iconBtn(icons.ellipsis({ size: 14 }), t("더 보기"), (ev) => popMenu(ev.currentTarget, conflictItems(e))));
    if ((e.area === "unstaged" || e.area === "untracked") && !e.submodule) a.append(iconBtn(e.area === "untracked" ? icons.trash({ size: 14 }) : icons.rotate({ size: 14 }), e.area === "untracked" ? t("새 파일 지우기") : e.status === "D" ? t("파일 복원") : t("변경 버리기"), () => void discard([e])));
    if (e.area === "unstaged" || e.area === "untracked") a.append(iconBtn(icons.plus({ size: 14 }), t("스테이지"), () => void stage([e.path])));
    if (e.area === "staged") a.append(iconBtn(icons.collapseAll({ size: 14 }), t("스테이지 해제"), () => void unstage([e.path])));
  }
  if (a.childElementCount) d.append(a);
  d.addEventListener("click", (ev) => {
    if (sec.id === "branch") { openFile(e); return; }
    if (ev.metaKey || ev.ctrlKey) { if (s.sel.has(key)) s.sel.delete(key); else s.sel.add(key); s.anchor = key; paintLists(); return; }
    if (ev.shiftKey && s.anchor) {
      const flat = M.buildSections(s.st, { filter: s.filter, order: LS.get(K.order, "changes") }).flatMap((x) => x.items).map(M.entryKey);
      const i = flat.indexOf(s.anchor); const j = flat.indexOf(key);
      if (i >= 0 && j >= 0) { s.sel = new Set(flat.slice(Math.min(i, j), Math.max(i, j) + 1)); paintLists(); return; }
    }
    s.sel.clear(); s.anchor = key; openFile(e); paintLists();
  });
  d.addEventListener("dblclick", () => { if (e.status !== "D") editFile(e.path); });
  d.addEventListener("keydown", (ev) => {
    if (ev.target !== d) return;
    if (ev.key === "Enter") { ev.preventDefault(); openFile(e); }
    if (ev.key === " ") { ev.preventDefault(); if (e.area === "staged") void unstage([e.path]); else if (e.area !== "conflict" && sec.id !== "branch") void stage([e.path]); }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { ev.preventDefault(); const f = [...ui.lists.querySelectorAll(".git-row[tabindex]")]; f[f.indexOf(d) + (ev.key === "ArrowDown" ? 1 : -1)]?.focus(); }
  });
  d.addEventListener("contextmenu", (ev) => { ev.preventDefault(); popMenu({ x: ev.clientX, y: ev.clientY }, fileItems(sec, e)); });
  return d;
}
const scopeOf = (e) => (e.area === "conflict" ? "worktree" : e.area === "untracked" ? "unstaged" : e.area);
function conflictItems(e) {
  return [{ label: t("내 것으로"), hint: t("지금 브랜치의 내용을 씁니다"), run: () => void resolveConflict(e, "ours") }, { label: t("상대 것으로"), hint: t("들어오는 내용을 씁니다"), run: () => void resolveConflict(e, "theirs") }, { label: t("해결됨으로 표시"), run: () => void resolveConflict(e, "mark") }, null, { label: t("편집기에서 열기"), run: () => editFile(e.path) }];
}
function fileItems(sec, e) {
  const s = cur; const busy = !!s.busy;
  const copy = (x) => { navigator.clipboard.writeText(x).then(() => toast(t("복사했습니다")), () => toast(t("복사하지 못했습니다"))); };
  return [
    { label: t("변경 보기"), run: () => openFile(e) }, { label: t("편집기에서 열기"), enabled: e.status !== "D", run: () => editFile(e.path) }, null,
    ...(e.area === "conflict" ? [...conflictItems(e).slice(0, 3), null] : []),
    ...(sec.id !== "branch" && e.area !== "conflict" ? [e.area === "staged" ? { label: t("스테이지 해제"), enabled: !busy, run: () => void unstage([e.path]) } : { label: t("스테이지"), enabled: !busy, run: () => void stage([e.path]) }, { label: t("변경 버리기…"), danger: true, enabled: !busy && !e.submodule, run: () => void discard([e]) }, null] : []),
    ...(e.area === "untracked" ? [{ label: t(".gitignore 에 추가"), enabled: !busy, run: () => void act("ignore", "git.repo.ignore", { paths: [e.path] }) }] : []),
    { label: t("이 파일의 커밋 기록"), run: () => void fileLog(e.path) },
    { label: t("경로 복사"), run: () => copy(`${s.st.top}/${e.path}`) }, { label: t("상대 경로 복사"), run: () => copy(e.path) },
  ];
}
function editFile(path) { closeDiffStage(); void import("./workspace-view.js").then((m) => m.openFileAsPane(`${cur.st.top}/${path}`.replace(/^\.\//, ""))); }
function openFile(e) {
  const s = cur;
  if (e.area === "branch") { openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "branch", base: s.st.base, path: e.path }); return; }
  openDiffStage({ ws: s.ws, ctx: s.ctx, scope: e.area === "conflict" ? "worktree" : e.area === "staged" ? "staged" : "unstaged", path: e.path });
}
function openAll(scope) { const s = cur; openDiffStage({ ws: s.ws, ctx: s.ctx, scope, base: scope === "branch" ? s.st.base : undefined }); }
function paintBulk() {
  const s = cur; const h = ui.bulk; h.innerHTML = ""; const n = s.sel.size;
  h.style.display = n ? "" : "none"; ui.scroll.style.paddingBottom = n ? "50px" : "";
  if (!n) return;
  const items = s.st.entries.filter((e) => s.sel.has(M.entryKey(e)));
  const ch = items.filter((e) => e.area === "unstaged" || e.area === "untracked"); const sg = items.filter((e) => e.area === "staged");
  h.append(el("span", "git-bulk-n", esc(t("{n}개 선택", { n }))), el("span", "git-grow"));
  const add = (label, fn, danger) => { const b = el("button", "btn small" + (danger ? " danger" : "")); b.textContent = label; b.disabled = !!s.busy; b.addEventListener("click", async () => { await fn(); s.sel.clear(); paintLists(); }); h.append(b); };
  if (ch.length) add(t("스테이지") + ` (${ch.length})`, () => stage(ch.map((e) => e.path)));
  if (sg.length) add(t("해제") + ` (${sg.length})`, () => unstage(sg.map((e) => e.path)));
  if (ch.length) add(t("버리기"), () => discard(ch.filter((e) => !e.submodule)), true);
  h.append(iconBtn(icons.x({ size: 13 }), t("선택 해제"), () => { s.sel.clear(); paintLists(); }));
}

// 커밋 기록
function paintHistory() {
  const s = cur; const st = s.st;
  if (!ui || ui.store !== s || !st || !st.repo) return;
  const h = ui.hist; const keep = h.querySelector(".git-hist-b"); const top = keep ? keep.scrollTop : 0; h.innerHTML = "";
  const head = el("div", "git-hist-h");
  const tg = el("button", "git-sec-t", `${chev(s.logOpen)}<span>${esc(t("커밋 기록"))}</span>${s.log ? `<em>${s.log.commits.length}${s.log.more ? "+" : ""}</em>` : ""}`);
  tg.addEventListener("click", () => { s.logOpen = !s.logOpen; if (s.logOpen && !s.log) void loadLog(s); paintHistory(); });
  head.append(tg, el("span", "git-grow"));
  if (s.logOpen) head.append(iconBtn(s.logLoading ? `<span class="git-spin">${icons.loader({ size: 13 })}</span>` : icons.refresh({ size: 13 }), t("기록 새로고침"), () => { s.log = null; void loadLog(s); }));
  if (s.logOpen) {
    const grip = el("div", "git-hist-grip"); grip.title = t("높이 조절");
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault(); grip.setPointerCapture(e.pointerId); const b = h.querySelector(".git-hist-b"); const y0 = e.clientY; const h0 = b.offsetHeight; let v = h0;
      const mv = (ev) => { v = Math.max(96, Math.min(520, h0 - (ev.clientY - y0))); b.style.height = v + "px"; };
      const up = () => { grip.removeEventListener("pointermove", mv); grip.removeEventListener("pointerup", up); LS.set(K.hist, String(v)); };
      grip.addEventListener("pointermove", mv); grip.addEventListener("pointerup", up);
    });
    h.append(grip);
  }
  h.append(head);
  if (!s.logOpen) return;
  const b = el("div", "git-hist-b"); b.style.height = (parseInt(LS.get(K.hist, "256"), 10) || 256) + "px";
  const L = s.log;
  if (!L) b.append(el("div", "git-hint", esc(t("불러오는 중…"))));
  else if (L.err) b.append(el("div", "git-hint", esc(t(M.errorText(L.err)))));
  else if (!L.commits.length) b.append(el("div", "git-hint", esc(t("커밋이 없습니다"))));
  else {
    const g = M.graphRows(L.commits); const out = new Set(L.outgoing || []); const inc = new Set(L.incoming || []);
    const W = Math.min(8, Math.max(...g.map((x) => x.width)));
    L.commits.forEach((c, i) => b.append(commitRow(s, c, g[i], W, out.has(c.sha) ? "out" : inc.has(c.sha) ? "in" : "")));
    if (L.more) { const m = el("button", "git-moreb"); m.textContent = s.logLoading ? t("불러오는 중…") : t("더 보기"); m.addEventListener("click", () => void loadLog(s, true)); b.append(m); }
  }
  h.append(b); b.scrollTop = top;
}
export function graphSvg(row, W, H = 26) {
  const X = (i) => 7 + Math.min(i, W - 1) * 10; const col = (i) => `var(--git-lane-${i % 5})`;
  const p = row.links.map((l) => {
    const a = X(l.from); const z = X(l.to); const y0 = l.part === "out" ? H / 2 : 0; const y1 = l.part === "in" ? H / 2 : H;
    return `<path d="M${a} ${y0}${a === z ? `L${z} ${y1}` : `C${a} ${(y0 + y1) / 2} ${z} ${(y0 + y1) / 2} ${z} ${y1}`}" stroke="${col(l.part === "out" ? l.to : l.from)}" fill="none" stroke-width="1.5"/>`;
  }).join("");
  return `<svg width="${W * 10 + 6}" height="${H}" class="git-g">${p}<circle cx="${X(row.lane)}" cy="${H / 2}" r="3.2" fill="${col(row.lane)}"/></svg>`;
}
function commitRow(s, c, row, W, dirn) {
  const box = el("div");
  const refs = c.refs.map((r) => r.replace(/^HEAD -> /, "").replace(/^tag: /, "")).filter((r) => r !== "HEAD");
  const r = el("div", "git-cm" + (dirn ? " " + dirn : ""), `${graphSvg(row, W)}<span class="git-cm-s">${esc(c.subject)}</span><span class="git-cm-r">${refs.slice(0, 2).map((x) => `<i>${esc(x)}</i>`).join("")}${refs.length > 2 ? `<i>+${refs.length - 2}</i>` : ""}</span>`);
  r.tabIndex = 0;
  r.title = `${c.sha.slice(0, 10)} · ${c.author} · ${new Date(c.at).toLocaleString()}${dirn === "out" ? "\n" + t("아직 올리지 않음") : dirn === "in" ? "\n" + t("아직 받지 않음") : ""}\n\n${c.subject}${refs.length ? "\n" + refs.join(", ") : ""}`;
  const toggle = async () => {
    if (s.logFiles.has(c.sha)) { s.logFiles.delete(c.sha); paintHistory(); return; }
    s.logFiles.set(c.sha, null); paintHistory();
    try { s.logFiles.set(c.sha, await gitCall(s.ctx, "git.repo.commit.show", { sha: c.sha })); } catch (e) { s.logFiles.set(c.sha, { err: e }); }
    if (s === cur) paintHistory();
  };
  r.addEventListener("click", () => void toggle());
  r.addEventListener("keydown", (e) => { if (e.key === "Enter") void toggle(); });
  r.addEventListener("contextmenu", (e) => { e.preventDefault(); popMenu({ x: e.clientX, y: e.clientY }, commitItems(s, c)); });
  box.append(r);
  if (s.logFiles.has(c.sha)) {
    const f = s.logFiles.get(c.sha); const d = el("div", "git-cm-d");
    if (!f) d.append(el("div", "git-hint", esc(t("불러오는 중…"))));
    else if (f.err) d.append(el("div", "git-hint", esc(t(M.errorText(f.err)))));
    else {
      d.append(el("div", "git-cm-m", esc(f.message)), el("div", "git-cm-meta", `${esc(f.author)} · ${esc(new Date(f.at).toLocaleString())} · <code>${esc(f.sha.slice(0, 10))}</code>`));
      for (const x of f.files.slice(0, 200)) {
        const w = el("div", `git-row st-${STATUS_CLS[x.status] || "m"}`, `${fileIcon(x.path, 14)}<span class="git-nmw"><span class="git-nm">${esc(M.baseName(x.path))}</span><span class="git-dir">${esc(M.dirName(x.path))}</span></span>${x.additions ? `<i class="add">+${x.additions}</i>` : ""}${x.deletions ? `<i class="del">−${x.deletions}</i>` : ""}<span class="git-let">${esc(x.status)}</span>`);
        w.style.paddingLeft = "20px"; w.addEventListener("click", () => openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "commit", sha: c.sha, title: c.subject, path: x.path }));
        d.append(w);
      }
    }
    box.append(d);
  }
  return box;
}
function commitItems(s, c) {
  const sha = c.sha.slice(0, 7); const busy = !!s.busy || !!s.st.operation;
  const copy = (x) => navigator.clipboard.writeText(x).then(() => toast(t("복사했습니다")), () => toast(t("복사하지 못했습니다")));
  const ca = async (spec, params) => { if (spec && !await ask(spec, { vars: { sha } })) return; const r = await act("commit", "git.repo.commit.action", { sha: c.sha, confirm: true, ...params }); if (r && r.backupId) toast(t("되돌렸습니다"), { label: t("커밋 안 한 변경 되살리기"), run: () => void undoDiscard(s, r.backupId) }); if (!r && s.opErr) toast(t(s.opErr.message)); };
  return [
    { label: t("변경 보기"), run: () => openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "commit", sha: c.sha, title: c.subject }) }, { label: t("커밋 번호 복사"), run: () => copy(c.sha) }, { label: t("커밋 메시지 복사"), run: () => copy(c.subject) }, null,
    { label: t("에이전트에게 설명 부탁"), run: () => void sendToAgent(s.ws, { title: t("커밋 설명 부탁"), text: t("커밋 {sha} ({subject}) 이 무엇을 왜 바꿨는지 설명해 주세요. 코드는 고치지 마세요.", { sha: c.sha.slice(0, 12), subject: c.subject }) }) }, null,
    { label: t("여기서 브랜치 만들기…"), enabled: !busy, run: () => void newBranch(c.sha) }, { label: t("체리픽"), hint: t("이 커밋을 지금 브랜치에 적용"), enabled: !busy, run: () => void ca(null, { action: "cherry-pick" }) },
    { label: t("되돌리는 커밋 만들기…"), enabled: !busy, run: () => void ca(M.CONFIRM.revert, { action: "revert" }) }, { label: t("이 커밋으로 이동…"), enabled: !busy, run: () => void ca(M.CONFIRM.checkout, { action: "checkout" }) }, null,
    { label: t("여기로 되돌리기: 변경은 스테이지에…"), enabled: !busy, run: () => void ca(M.CONFIRM.reset_soft, { action: "reset", mode: "soft" }) }, { label: t("여기로 되돌리기: 변경은 남기기…"), enabled: !busy, run: () => void ca(M.CONFIRM.reset_mixed, { action: "reset", mode: "mixed" }) }, { label: t("여기로 완전히 되돌리기…"), danger: true, enabled: !busy, run: () => void ca(M.CONFIRM.reset_hard, { action: "reset", mode: "hard" }) },
  ];
}
async function fileLog(path) {
  const s = cur; const { openDialog } = await import("./git-dialogs.js");
  const d = openDialog({ title: t("{name} 의 커밋 기록", { name: M.baseName(path) }), wide: true });
  d.body.append(el("div", "git-hint", esc(t("불러오는 중…"))));
  try {
    const r = await gitCall(s.ctx, "git.repo.log", { path, limit: 100 });
    d.body.innerHTML = "";
    if (!r.commits.length) d.body.append(el("div", "git-hint", esc(t("커밋이 없습니다"))));
    for (const c of r.commits) { const b = el("button", "gd-target", `<span class="gd-target-nm">${esc(c.subject)}</span><span class="gd-target-st">${esc(c.author)} · ${esc(new Date(c.at).toLocaleDateString())}</span>`); b.addEventListener("click", () => { d.close(); openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "commit", sha: c.sha, title: c.subject, path }); }); d.body.append(b); }
  } catch (e) { d.body.innerHTML = ""; d.body.append(el("div", "git-hint", esc(t(M.errorText(e))))); }
}

// 브랜치·기준·임시 보관
async function newBranch(from) {
  const s = cur;
  const name = await askText({ title: t("새 브랜치"), label: from ? t("{sha} 에서 만듭니다", { sha: String(from).slice(0, 7) }) : t("지금 위치에서 만듭니다"), placeholder: "feat/…", ok: t("만들기"), check: (v) => (/[\s~^:?*[\\]|\.\.|^-|^\/|\/$|\.lock$|@\{/.test(v) ? t("브랜치 이름으로 쓸 수 없습니다") : "") });
  if (!name) return;
  const r = await act("branch", "git.repo.branch.create", { name, ...(from ? { from } : {}) });
  if (!r && s.opErr) toast(t(s.opErr.message));
}
async function checkout(branch) {
  const s = cur;
  const go = (dirty) => act("checkout", "git.repo.checkout", { branch, ...(dirty ? { dirty } : {}) }, { quiet: true });
  try { await go(); } catch (e) {
    if (e.code === "DIRTY_OVERWRITE") {
      const n = M.countsOf(s.st); const ok = await ask({ title: "변경을 임시 보관하고 바꿀까요?", text: "커밋하지 않은 변경 {n}개가 \"{branch}\" 의 파일과 겹칩니다. 임시 보관 목록에 넣고 브랜치를 바꿉니다.", ok: "보관하고 바꾸기" }, { vars: { n: n.changes + n.staged, branch }, danger: false });
      if (!ok) return;
      try { await go("stash"); toast(t("변경을 임시 보관했습니다"), { label: t("목록 보기"), run: () => void openStashes() }); } catch (er) { toast(t(M.errorText(er))); }
    } else toast(t(M.errorText(e)));
  }
}
/** 브랜치 고르기 — 지금·내 브랜치(최근 커밋순)·원격. 없는 이름을 치면 만들기. */
async function pickBranch() {
  const s = cur; const { openDialog } = await import("./git-dialogs.js");
  const d = openDialog({ title: t("브랜치"), wide: true });
  const q = el("input", "tk-input"); q.placeholder = t("브랜치 찾기 또는 새 이름"); q.spellcheck = false;
  const warn = el("div", "gd-sub"); const list = el("div", "gd-targets tall");
  d.body.append(q, warn, list); q.focus();
  const st = s.st; const busyAgent = (await import("./git-dialogs.js")).agentTargets(s.ws).some((x) => x.state === "working");
  const block = st.operation ? t("{name} 을(를) 끝내거나 중단한 뒤 바꿀 수 있습니다", { name: t(M.OP_NAME[st.operation.kind] || "작업") }) : M.countsOf(st).conflicts ? t("충돌을 먼저 해결해 주세요") : "";
  warn.textContent = block || (busyAgent ? t("이 폴더에서 에이전트가 작업 중입니다. 지금 바꾸면 에이전트가 다른 브랜치에서 이어서 작업합니다") : "");
  let B = null;
  const draw = () => {
    list.innerHTML = "";
    if (!B) { list.append(el("div", "git-hint", esc(t("불러오는 중…")))); return; }
    const k = q.value.trim(); const lk = k.toLowerCase();
    const rank = (n) => { const x = n.toLowerCase(); return x === lk ? 0 : x.startsWith(lk) ? 1 : 2; };
    const hit = (b) => !lk || b.name.toLowerCase().includes(lk);
    const local = B.local.filter(hit).sort((a, b) => (b.current - a.current) || (lk ? rank(a.name) - rank(b.name) : 0)).slice(0, 50);
    const names = new Set(B.local.map((b) => b.name));
    const remote = B.remote.filter((b) => hit(b) && !names.has(b.name.slice(b.name.indexOf("/") + 1))).slice(0, 50);
    const row = (b, sub, fn, off, menu) => {
      const r = el("div", "gd-target row" + (b.current ? " on" : "") + (off ? " off" : ""), `${b.current ? icons.check({ size: 13 }) : icons.gitBranch({ size: 13 })}<span class="gd-target-nm">${esc(b.name)}</span><span class="gd-target-st">${esc(sub)}</span>`);
      if (!off && !b.current) r.addEventListener("click", () => { d.close(); void fn(); });
      if (menu) r.append(iconBtn(icons.ellipsis({ size: 13 }), t("더 보기"), (e) => popMenu(e.currentTarget, menu)));
      list.append(r);
    };
    const cp = (x) => navigator.clipboard.writeText(x).then(() => toast(t("복사했습니다")), () => {});
    for (const b of local) row(b, b.worktree ? t("{dir} 에서 사용 중", { dir: b.worktree }) : b.current ? t("지금") : [b.ahead ? `↑${b.ahead}` : "", b.behind ? `↓${b.behind}` : "", b.gone ? t("원격에서 사라짐") : ""].filter(Boolean).join(" "), () => checkout(b.name), !!b.worktree || !!block, [
      { label: t("이름 복사"), run: () => cp(b.name) },
      { label: t("이름 바꾸기…"), enabled: !b.worktree, run: async () => { d.close(); const to = await askText({ title: t("브랜치 이름 바꾸기"), label: b.name, value: b.name, ok: t("바꾸기") }); if (to && to !== b.name) { const r = await act("branch", "git.repo.branch.rename", { name: b.name, to }); if (!r && s.opErr) toast(t(s.opErr.message)); } } },
      { label: t("이 브랜치를 여기로 병합"), enabled: !b.current && !block, run: async () => { d.close(); const r = await act("merge", "git.repo.merge", { ref: b.name }); if (!r && s.opErr) toast(t(s.opErr.message)); } },
      { label: t("지우기…"), danger: true, enabled: !b.current && !b.worktree, run: async () => {
        d.close(); if (!await ask(M.CONFIRM.branch_delete, { vars: { name: b.name } })) return;
        const del = (force) => act("branch", "git.repo.branch.delete", { name: b.name, force, confirm: true }, { quiet: true });
        try {
          let r = null;
          try { r = await del(false); } catch (e) { if (e.code !== "NOT_MERGED") throw e; if (!await ask(M.CONFIRM.branch_force, { vars: { name: b.name } })) return; r = await del(true); }
          if (r) toast(t("브랜치를 지웠습니다"), { label: t("되살리기"), run: () => void act("branch", "git.repo.branch.create", { name: r.name, from: r.sha, checkout: false }) });
        } catch (e) { toast(t(M.errorText(e))); }
      } }]);
    for (const b of remote) row(b, t("원격"), () => checkout(b.name), !!block, null);
    if (k && !names.has(k) && !/[\s~^:?*[\\]|\.\.|^-|^\/|\/$|\.lock$|@\{/.test(k)) { const r = el("div", "gd-target row", `${icons.plus({ size: 13 })}<span class="gd-target-nm">${esc(t("\"{name}\" 브랜치 만들기", { name: k }))}</span><span class="gd-target-st">${esc(st.branch || "")}</span>`); r.addEventListener("click", async () => { d.close(); const x = await act("branch", "git.repo.branch.create", { name: k }); if (!x && s.opErr) toast(t(s.opErr.message)); }); list.append(r); }
    if (!list.childElementCount) list.append(el("div", "git-hint", esc(t("맞는 브랜치가 없습니다"))));
  };
  q.addEventListener("input", draw);
  q.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) list.querySelector(".gd-target:not(.off):not(.on)")?.click(); });
  draw();
  try { B = await gitCall(s.ctx, "git.repo.branches", {}); draw(); } catch (e) { list.innerHTML = ""; list.append(el("div", "git-hint", esc(t(M.errorText(e))))); }
}
async function pickBase() {
  const s = cur; const { openDialog } = await import("./git-dialogs.js");
  const d = openDialog({ title: t("기준 브랜치"), wide: true });
  d.body.append(el("div", "gd-sub", esc(t("이 브랜치의 변경을 무엇과 비교할지 고릅니다"))));
  const list = el("div", "gd-targets tall"); d.body.append(list);
  try {
    const B = await gitCall(s.ctx, "git.repo.branches", {});
    for (const b of [...B.remote, ...B.local.filter((x) => !x.current)]) { const r = el("button", "gd-target" + (b.name === s.st.base ? " on" : ""), `${icons.gitBranch({ size: 13 })}<span class="gd-target-nm">${esc(b.name)}</span>`); r.addEventListener("click", () => { s.base = b.name; d.close(); void refresh(true); }); list.append(r); }
  } catch (e) { list.append(el("div", "git-hint", esc(t(M.errorText(e))))); }
}
async function openStashes() {
  const s = cur; const { openDialog } = await import("./git-dialogs.js");
  const d = openDialog({ title: t("임시 보관"), wide: true }); const list = el("div", "gd-targets tall"); d.body.append(list);
  const load = async () => {
    list.innerHTML = "";
    try {
      const r = await gitCall(s.ctx, "git.repo.stashes", {});
      if (!r.items.length) list.append(el("div", "git-hint", esc(t("보관한 변경이 없습니다"))));
      for (const x of r.items) {
        const row = el("div", "gd-target row", `<span class="gd-target-nm">${esc(x.subject)}</span><span class="gd-target-st">${esc(new Date(x.at).toLocaleString())}</span>`);
        row.addEventListener("click", () => { d.close(); openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "stash", sha: x.sha, title: x.subject }); });
        const run = async (action, extra) => { const q = await act("stash", "git.repo.stash", { action, sha: x.sha, ...(extra || {}) }); if (q) { toast(action === "drop" ? t("버렸습니다") : t("꺼냈습니다")); if (action === "apply") d.close(); else await load(); } else if (s.opErr) toast(t(s.opErr.message)); };
        const mk = (label, fn) => { const b = el("button", "btn small"); b.textContent = label; b.addEventListener("click", (e) => { e.stopPropagation(); void fn(); }); row.append(b); };
        mk(t("꺼내기"), () => run("pop")); mk(t("적용만"), () => run("apply")); mk(t("버리기"), async () => { if (await ask(M.CONFIRM.stash_drop)) await run("drop", { confirm: true }); });
        list.append(row);
      }
    } catch (e) { list.append(el("div", "git-hint", esc(t(M.errorText(e))))); }
  };
  await load();
}
export const currentGit = () => cur;

/** 작업 상세의 행동 바 — 그 작업 폴더의 Git 패널로 가는 버튼. openWs(wsId) → Promise<boolean>. */
export function addTaskButtons(bar, run, openWs) {
  if (!run.workspaceId) return;
  const add = (label, tab) => {
    const b = el("button", "tv-btn ghost"); b.type = "button"; b.textContent = label;
    b.addEventListener("click", async (e) => { e.stopPropagation(); if (await openWs(run.workspaceId)) showGitPanel(tab); });
    bar.append(b);
  };
  add(t("Git 패널"), "changes");
  if (run.pr) add(t("검사·댓글 자세히"), "checks");
}
