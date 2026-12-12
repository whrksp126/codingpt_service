// workspace-view.js — 활성 워크스페이스 헤더(폴더명) + 타일링 pane 그리드.
//  각 pane 은 자체 탭 헤더(cmux식)를 가진다. tiling 트리를 DOM 으로 조립하고 PaneView 를 재사용.
import { localModelsOf, localLaunch, LOCAL_TUI_NAME, LOCAL_TUI_MARK } from "./local-llm-model.js";
import { state, wsRuntime, activeWs, isLocal, isThisHost } from "./state.js";
import * as S from "./state.js";
import * as T from "./tiling.js";
import { PaneView, isTermTab, termTabLabel, surfaceLabel, surfaceIcon } from "./pane.js";
import { forPane } from "./approvals.js";
import { handleOsc } from "./notifications.js";
import { buildTopControls } from "./sidebar.js";
import { api } from "./api.js";
import { icons, agentMarkHtml } from "./icons.js";
import { cachedAgents, loadAgents } from "./agents-view.js";
import { tx } from "./text/index.js";
import * as i18n from './i18n/index.js';
import { openTasksDashboard, taskTitleForWs, tasksIcon } from "./tasks-view.js";
import { tt } from "./text/tasks.js";
import { hostCaps, serverHasCap, refreshHostCaps } from "./tasks-api.js";
import { pickConvTab, urlKey } from "./conv-model.js";
import { confirmEmulatorClose } from "./emulator-close.js";
import { noteClosed, takeClosed } from "./tab-extra.js";
import { IdeView } from "./ide.js";
import { makeRemoteFs } from "./remote-fs.js";
import { mountGitPanel, syncGitPanel, toggleGitPanel, gitPanelOpen, gitPanelTab } from "./git-panel.js";
import { mountDiffStage, diffStageOpen, closeDiffStage } from "./git-diff-view.js";

// 간단 토스트(스냅샷 결과 등) — 화면 하단 중앙 2.8s. punch-through 로 프리뷰 위에 뜬다.
export function wvToast(msg) {
  const d = document.createElement("div");
  d.className = "wv-toast";
  d.textContent = String(msg);
  document.body.appendChild(d);
  requestAnimationFrame(() => d.classList.add("show"));
  setTimeout(() => { d.classList.remove("show"); setTimeout(() => d.remove(), 220); }, 2800);
}

// 올리기 — 현재 프리뷰를 이 PC 워크스페이스에 스냅샷 저장.
export async function saveSnapshotAndToast() {
  const m = await import("./ui-channel.js");
  const r = await m.saveSnapshotPC();
  wvToast(r.ok ? (i18n.t('스냅샷 저장됨') + (r.label ? " · " + r.label : "")) : (r.error || i18n.t('저장 실패')));
}

// 내려받기 — PC 저장 스냅샷 목록 시트에서 선택해 활성 프리뷰로 복원.
export async function pickSnapshotAndApply() {
  const m = await import("./ui-channel.js");
  const list = await m.listSnapshotsPC();
  if (!list.length) { wvToast(i18n.t('저장된 스냅샷이 없어요 — 다른 기기에서 올리기로 저장해 보세요')); return; }
  const fmt = (t) => { const d = new Date(t); const p = (n) => String(n).padStart(2, "0"); return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  const applyOne = async (id) => { wvToast(i18n.t('불러오는 중…')); const r = await m.applySnapshotPC(id); if (!r.ok) wvToast(r.error || i18n.t('복원 실패')); };
  const overlay = document.createElement("div");
  overlay.className = "wv-sheet-overlay";
  const sheet = document.createElement("div");
  sheet.className = "wv-sheet";
  const title = document.createElement("div");
  title.className = "wv-sheet-title";
  title.textContent = i18n.t('이어할 스냅샷 선택');
  sheet.append(title);
  const close = () => overlay.remove();
  for (const s of list.slice(0, 12)) {
    const row = document.createElement("button");
    row.className = "wv-sheet-row";
    row.innerHTML = icons.globe({ size: 16 }) +
      '<span>' + (s.label || i18n.t('프리뷰')) + '<small style="opacity:.6"> · ' + (s.device || "") + " " + fmt(s.createdAt) + '</small></span>';
    row.addEventListener("click", async () => {
      close();
      await applyOne(s.id);
    });
    sheet.append(row);
  }
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  overlay.append(sheet);
  document.body.appendChild(overlay);
}

let hostEl = null;
let mainTop = null;
let mtDyn = null;        // main-top 동적 영역(매 렌더 재조립)
let gridEl = null;
let panes = new Map();
let lastSig = "";
let lastWsId = null;
let paneRects = {};

// ── 워크스페이스 화면 LRU 캐시(2026-08-15 성능 라운드) ─────────────────────────
// 예전엔 전환마다 disposeAll() — 모든 xterm/WebGL 파괴 → 복귀 시 재생성 + tmux 전체 리페인트로
//  전환이 "재기동"처럼 느렸다. 이제 최근 워크스페이스의 pane 트리를 **display:none 으로 눕혀 두고**
//  전환은 컨테이너 표시 토글이 된다(모바일 WorkspaceView 의 KEEP=3 겹침과 같은 결정).
//  · 숨김 컨테이너의 xterm 은 자체 IntersectionObserver 로 렌더를 멈춘다(파서 비용만 남음).
//  · 숨김 pane 은 fit/resize 를 안 쏘므로 다른 기기의 window-size latest 를 뺏지 않는다.
//  · WS_KEEP 초과분만 진짜 dispose — WebGL 컨텍스트 상한(~16)을 넘보지 않는 선.
const WS_KEEP = 3;                 // 활성 1 + 대기 2
const wsViewCache = new Map();     // wsId → { container, panes, sig, usedAt }
let activeContainer = null;        // 활성 워크스페이스의 pane 트리 컨테이너(gridEl 자식)

function ensureActiveContainer() {
  if (activeContainer) return activeContainer;
  activeContainer = document.createElement("div");
  activeContainer.className = "ws-stack";
  gridEl.appendChild(activeContainer);
  return activeContainer;
}
// 현 활성 화면을 캐시에 눕힌다(숨김) — 전환/비우기 공용.
function stashActive() {
  if (lastWsId != null && activeContainer) {
    activeContainer.style.display = "none";
    wsViewCache.set(lastWsId, { container: activeContainer, panes, sig: lastSig, usedAt: Date.now() });
  }
  activeContainer = null;
  panes = new Map();
  lastSig = "";
}
function evictLru() {
  while (wsViewCache.size > WS_KEEP - 1) {
    let oldK = null, oldT = Infinity;
    for (const [k, v] of wsViewCache) if (v.usedAt < oldT) { oldT = v.usedAt; oldK = k; }
    const v = wsViewCache.get(oldK);
    wsViewCache.delete(oldK);
    try { for (const p of v.panes.values()) p.dispose(); } catch (_) { /* noop */ }
    v.container.remove();
  }
}

/** 사용자가 pane 을 닫을 때 — 모바일 화면 기기가 켜져 있으면 끌지 먼저 묻는다(emulator-close.js).
 *  탭 이동·합치기처럼 "닫기가 아닌" 경로는 S.closePane 을 직접 부른다(묻지 않는다). */
export async function closePaneAsked(paneId, wsId = state.activeWsId) {
  const w = S.wsRuntime(wsId);
  const leaf = w && paneId ? T.findLeaf(w.layout, paneId) : null;
  if (leaf) {
    const ok = await confirmEmulatorClose(leaf, w.layout).catch(() => true);
    if (!ok) return false;
    noteClosed(wsId, leaf);
    for (const t of leaf.tabs || []) noteClosed(wsId, t);
  }
  S.closePane(wsId, paneId);
  return true;
}

// ── 파일 트리 패널(메인 영역 왼쪽) ──
//  워크스페이스마다 IdeView(treeOnly) 하나. 파일을 누르면 다른 pane 과 같은 등급의 파일 pane 으로 연다 —
//  이미 열려 있으면 그 pane/탭으로 포커스만 옮긴다.
let treePanelEl = null;
let treeView = null, treeWsId = null;
const TREE_KEY = "cpt.fileTreeOpen";
function treeOpen() { try { return localStorage.getItem(TREE_KEY) === "1"; } catch (_) { return false; } }
// 창이 다시 포커스되면 트리를 한 번 새로 고친다(다른 기기·터미널이 바꾼 파일 반영 — 주기 폴링은 뺐다).
window.addEventListener("focus", () => { try { treeView?.refreshTreeQuiet?.(); } catch (_) { /* noop */ } });
// 이 워크스페이스에서 에이전트가 한 턴을 마치면 한 번 — 에이전트가 고친 파일·git 표시가 곧 보이게(주기 폴링 대체).
S.onAgentTurnEnd((ev) => {
  const ws = activeWs();
  if (!treeView || !ws || treeWsId !== ws.id || document.visibilityState !== "visible") return;
  const lp = ws.localPath || "";
  if (ev.hostDeviceId != null && ws.hostDeviceId != null && Number(ev.hostDeviceId) !== Number(ws.hostDeviceId)) return;
  if (lp && ev.cwd !== lp && !ev.cwd.startsWith(lp + "/")) return;
  try { treeView.refreshTreeQuiet(); } catch (_) { /* noop */ }
});
export function toggleFileTree() {
  try { localStorage.setItem(TREE_KEY, treeOpen() ? "0" : "1"); } catch (_) { /* noop */ }
  syncTreePanel(activeWs());
  renderMainTop(activeWs());
}
/** 파일 트리를 연다(이미 열려 있으면 그대로) — 파일 pane 이 파일을 못 열었을 때 찾아 고르게. */
export function showFileTree() {
  if (treeOpen()) return;
  toggleFileTree();
}
function syncTreePanel(ws) {
  if (!treePanelEl) return;
  const show = !!ws && treeOpen();
  treePanelEl.style.display = show ? "" : "none";
  if (!show) return;
  if (treeView && treeWsId === ws.id) return;
  try { treeView?.dispose(); } catch (_) { /* noop */ }
  for (const c of [...treePanelEl.children]) if (!c.classList.contains("ws-tree-resizer")) c.remove(); // 그립은 남긴다
  treeWsId = ws.id;
  const fs = isThisHost(ws) ? null : makeRemoteFs(ws.hostDeviceId);
  treeView = new IdeView(ws.localPath || "", treePanelEl, {
    treeOnly: true,
    fs: fs || undefined,
    onOpenFile: (path, o) => (o && o.split ? smartAdd("ide", { openPath: path }) : openFileAsPane(path)),
    //  git 표시(변경 글자·무시 흐림) — 그 PC 데몬에 묻는다.
    gitFiles: (root) => import("./tasks-api.js").then((m) => m.taskRpc("git.files", { cwd: root }, ws.hostDeviceId)),
  });
  treeView.mount();
}
/** 파일을 파일 pane 으로 — 이미 열려 있으면 그 pane(탭)으로 포커스, 없으면 새 pane. */
export function openFileAsPane(path) {
  if (diffStageOpen()) closeDiffStage();
  const rt = wsRuntime(state.activeWsId);
  if (!rt || !rt.layout || !path) return null;
  let hit = null;
  T.eachLeaf(rt.layout, (l) => {
    if (hit) return;
    if (l.kind === "ide" && l.openPath === path) hit = { id: l.id, tab: -1 };
    else if (l.kind === "terminal") {
      const i = (l.tabs || []).findIndex((t) => t.kind === "ide" && t.openPath === path);
      if (i >= 0) hit = { id: l.id, tab: i };
    }
  });
  if (hit) {
    if (hit.tab >= 0) {
      const leaf = T.findLeaf(rt.layout, hit.id);
      leaf.active = hit.tab;
      panes.get(hit.id)?.buildHead?.();
      panes.get(hit.id)?.showActiveTab?.();
      S.emit();
    }
    S.focusPane(hit.id);
    return hit.id;
  }
  return smartAdd("ide", { openPath: path });
}

export function mountWorkspaceView(container) {
  hostEl = container;
  hostEl.innerHTML = "";
  mainTop = document.createElement("div");
  mainTop.className = "main-top";
  mainTop.setAttribute("data-tauri-drag-region", "");
  // main-top 은 두 층 구조를 **유지**한다: 매 렌더마다 다시 그리는 동적 부분(mtDyn)과, 헤더에 상주하는
  //  노드를 나중에 붙이더라도 매 렌더 소멸시키지 않기 위한 바깥 층. **mainTop 자체를 비우는 코드**를
  //  금지하는 회귀 핀이 걸려 있다(그 한 줄이 "렌더마다 자식 소멸 = 클릭 불가" 사고 계열의 씨앗이었다).
  mtDyn = document.createElement("div");
  mtDyn.className = "mt-dyn";
  mtDyn.setAttribute("data-tauri-drag-region", "");
  mainTop.append(mtDyn);
  //  창 폭이 바뀌면 오른쪽 도구 줄을 다시 접는다(렌더 없이도).
  if (typeof ResizeObserver === "function") new ResizeObserver(() => fitMainTop()).observe(mtDyn);
  gridEl = document.createElement("div");
  gridEl.className = "ws-grid";
  // 메인 영역 = [파일 트리 패널] + [pane 그리드]. 트리는 헤더 [목록] 버튼이 연다(IDE 해체, 2026-10).
  treePanelEl = document.createElement("div");
  treePanelEl.className = "ws-tree-panel";
  treePanelEl.style.display = "none";
  // 우측 테두리를 잡고 폭 조절 — 사이드바(.sb-resizer)와 같은 방식·같은 굵기·같은 클램프(2026-10 사용자 요청).
  const TW_KEY = "cpt:treeW";
  const clampTw = (w) => Math.max(160, Math.min(Math.round(window.innerWidth * 0.5), Math.round(w)));
  const savedTw = parseInt(localStorage.getItem(TW_KEY) || "", 10);
  treePanelEl.style.width = (savedTw ? clampTw(savedTw) : 240) + "px";
  const treeGrip = document.createElement("div");
  treeGrip.className = "ws-tree-resizer";
  treeGrip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    treeGrip.setPointerCapture(e.pointerId);
    treeGrip.classList.add("dragging");
    document.body.classList.add("resizing-col"); // 프리뷰 위로 지나가도 이벤트를 앱이 받는다(shield)
    const startX = e.clientX, startW = treePanelEl.getBoundingClientRect().width;
    let cur = startW;
    const move = (ev) => { cur = clampTw(startW + (ev.clientX - startX)); treePanelEl.style.width = cur + "px"; };
    const up = () => {
      treeGrip.classList.remove("dragging");
      document.body.classList.remove("resizing-col");
      treeGrip.removeEventListener("pointermove", move);
      treeGrip.removeEventListener("pointerup", up);
      try { localStorage.setItem(TW_KEY, String(Math.round(cur))); } catch (_) { /* noop */ }
    };
    treeGrip.addEventListener("pointermove", move);
    treeGrip.addEventListener("pointerup", up);
  });
  treePanelEl.appendChild(treeGrip);
  const bodyRow = document.createElement("div");
  bodyRow.className = "ws-body";
  // 가운데 = pane 그리드 + (열리면 그 위를 덮는) 합쳐 보기 · 오른쪽 = Git 패널(변경·체크).
  const diffEl = document.createElement("div");
  const gitEl = document.createElement("div");
  gitEl.style.display = "none";
  bodyRow.append(treePanelEl, gridEl, diffEl, gitEl);
  mountDiffStage(diffEl);
  // 사이드바에서 다른 곳(터미널·대화)을 고르면 합쳐 보기가 그 화면을 가리지 않게 닫는다.
  document.getElementById("sidebar")?.addEventListener("click", () => { if (diffStageOpen()) closeDiffStage(); });
  mountGitPanel(gitEl);
  hostEl.append(mainTop, bodyRow);
}

// ── TUI ↔ Chat 토글 동기화 ──────────────────────────────────────────────────
// 사용자 확정(2026-07-27): 토글은 **터미널 pane 본문 안 우측 상단**에 pane 마다 1개다(앱 헤더 아님 —
//  "메인 영역"을 앱 헤더로 읽어 전역 1개로 옮겼던 것은 오독이었다).
//  → 버튼 노드와 그리기는 **pane 이 소유**한다(pane.js 의 토글 빌더/싱크 메서드 참조).
//    여기서는 리컨실 후 "모든 pane 을 한 번 맞춰라"만 시킨다(빠뜨린 pane = 사라진 기능).
export function syncModeToggle() {
  for (const [, p] of panes) {
    p._syncModeToggle?.();
    // 빈 터미널 자리표시의 문구도 여기서 맞춘다 — 호스트 온/오프라인은 push(runner_status)로
    //  바뀌고 그때 showActiveTab 은 돌지 않는다(리컨실러 틱에서만 돈다). 그러면 PC 를 켰는데도
    //  "이 PC 가 꺼져 있어요" 가 몇 초 남는다. 판정은 pane 이 하고 여기선 "맞춰라"만 시킨다.
    p._paintEmptyState?.();
  }
}

function structureSig(node) {
  if (!node) return "∅";
  if (T.isLeaf(node)) return `L:${node.id}:${node.kind}`;
  return `B:${node.dir}(${structureSig(node.first)},${structureSig(node.second)})`;
}

function paneCtx(ws) {
  // ⚠️ isLocal/hostDeviceId 는 라이브 getter — 생성 시점 스냅샷으로 고정하면, 재클레임(스테일 호스트
  //  복구)으로 hostDeviceId 가 바뀌어도 기존 pane 이 죽은 기기로 계속 터미널을 요청(409 영구)하고,
  //  자기 PC 워크스페이스를 "원격"으로 착각해 릴레이 경로를 탄다(실측 — pane 을 옮기면(재생성) 정상).
  const live = () => state.workspaces.find((w) => w.id === ws?.id) || ws;
  return {
    wsId: ws?.id ?? null,
    localPath: ws?.localPath || "",
    get isLocal() { return isThisHost(live()); },
    get hostDeviceId() { return live()?.hostDeviceId ?? null; },
    // 그 워크스페이스를 들고 있는 PC 가 꺼져 있는가 — 빈 화면의 문구·버튼이 이걸 봐야 한다.
    //  ⚠ 라이브 getter 다: 호스트가 켜지면(runner_status push) 다음 렌더에서 바로 정상 문구로 돌아온다.
    get hostOffline() { const w = live(); return !!w && isLocal(w) && w.hostOnline === false; },
    onFocus: (id) => S.focusPane(id),
    // ws 는 클로저로 고정 — 알림이 늦게 와도 발생한 워크스페이스로 귀속(activeWsId 는 이미 딴 곳일 수 있음).
    onNotify: (paneId, win, title, body) => handleOsc(ws, paneId, win, title, body),
    // 터미널 탭 활성화 = 그 win 알림 읽음(서버 스코프). isThisHost 도 라이브(재클레임 반영).
    onTabActivated: (win) => {
      // 원격 PC 의 워크스페이스도 같다 — 알림은 서버 것이라 어느 PC 에서 봤든 읽음이다(예전 isThisHost 게이트가
      //  다른 PC 워크스페이스의 테두리를 클릭해도 안 꺼지게 했다).
      const cwd = live()?.localPath || ws?.localPath;
      if (!cwd || typeof win !== "number") return;
      // 승인 대기 테두리도 클릭으로 확인 처리(카드는 그대로 남는다) — 새 요청이 오면 다시 켜진다.
      let acked = false;
      for (const a of forPane(cwd, win)) if (!ackedApprovals.has(a.id)) { ackedApprovals.add(a.id); acked = true; }
      S.readScope(cwd, win);
      if (acked) updateUnreadRings(live());
    },
    onSurfacesChanged: () => {},
    onSurfaceClosed: (kind) => S.fireSurfaceClose(kind, ws.id),
    onClosePane: (paneId) => { void closePaneAsked(paneId); },
    paneCount: () => { const l = S.wsRuntime(ws?.id)?.layout; return l ? T.leafIds(l).length : 1; },
    onLanding: (paneId, kind, extra) => { if (state.activeWsId === ws?.id) { S.focusPane(paneId); smartAdd(kind, extra); } },
    layout: () => S.wsRuntime(state.activeWsId)?.layout || null,
    onMoveTab: (srcId, index, dstId) => moveTab(srcId, index, dstId),
    onTabDragStart: (paneId, index, e) => beginTabDrag(paneId, index, e),
    paneDropZone: (x, y) => paneDropZone(x, y),
    onFileSplit: (filePath, srcPaneId, targetPaneId, zone) => openFileInPane(filePath, srcPaneId, targetPaneId, zone),
    claimPoolWin: () => claimPoolWin(ws),
    // Chat 모드 토글 노출 판정(기능3 push 미러) — pane.js 가 state.js 를 직접 import 하면 순환이라
    //  여기서 주입한다. 아직 데몬이 agent_state 를 안 보내면 항상 null → tab.cmd 폴백이 판정한다.
    agentStateOf: (cwd, win) => S.agentStateOf(cwd, win),
    // Chat 의 tool 카드 "열기" → IDE 탭/분할(활성 pane 기준 자동 배치).
    //  이미 있는 IDE 를 먼저 쓴다(openFileSmart) — 파일을 누를 때마다 IDE 가 하나씩 늘지 않게.
    onOpenIde: (relPath, line) => { if (relPath) openFileSmart(relPath, line); },
    onOpenFileFailed: () => showFileTree(),
    // 대화 속 링크 → 브라우저 pane(같은 주소가 이미 열려 있으면 그 탭을 앞으로).
    onOpenUrl: (url) => !!openUrlSmart(url),
    // 채팅 v2 — 터미널로 넘기기(새 터미널에서 그 에이전트를 인자와 함께 실행) / 같은 대화가 열린 탭으로 가기 /
    //  터미널 탭의 대화를 채팅 탭으로 열기. 배치는 헤더 [+] 와 같은 규칙(smartAdd)이다.
    onOpenAgentTerminal: ({ agent, args }) => smartAdd("terminal", { launchAgent: agent, launchArgs: args || [] }),
    onFocusThread: (threadId, except) => focusConvTab(threadId, except),
    onOpenThread: (threadId, title) => openConvTab(threadId, title),
    convGate: () => convGate(live()),
    // (모드 토글은 pane 이 자기 본문 안에 소유한다 — ctx 주입 없음. workspace 는 리컨실 후 일괄 sync 만.)
    persist: () => S.emit(),
  };
}

// 풀의 미배치 터미널 입양 — 'new' 탭이 풀에 이미 있는 터미널을 놔두고 새로 만드는 것을 방지.
//  _claiming: 동시 다발 pane 들이 같은 window 를 이중 입양하지 않게 5초 예약.
const _claiming = new Set();
async function claimPoolWin(ws) {
  const rt = wsRuntime(state.activeWsId);
  if (!ws || !isLocal(ws) || !rt || !rt.layout) return null;
  try {
    const wins = (await api.listWindows(ws.localPath || "")) || [];
    const used = new Set();
    T.eachLeaf(rt.layout, (l) => { if (l.kind === "terminal") { for (const t of l.tabs) if (typeof t.win === "number") used.add(t.win); } });
    for (const w of wins) {
      if (!used.has(w.index) && !_claiming.has(w.index)) {
        _claiming.add(w.index);
        setTimeout(() => _claiming.delete(w.index), 5000);
        return { index: w.index, name: w.name || "" };
      }
    }
  } catch (_) { /* 오프라인 → 생성 폴백 */ }
  return null;
}

// ── VS Code 식 탭 드래그 — 포인터 캡처 + 전체화면 오버레이(iframe/xterm 위에서도 이벤트 유실 없음).
//   드래그 중 실시간 예측 위치(존 인디케이터) 표시, 놓는 즉시 적용(추가 클릭 불필요).
let ghostEl = null;
let zoneEl = null;
let insEl = null;
function beginTabDrag(srcId, index, e) {
  const rt = wsRuntime(state.activeWsId);
  const src = rt && T.findLeaf(rt.layout, srcId);
  if (!src) return;
  // 터미널 = 탭 단위 이동, IDE/프리뷰 = pane 통째 이동(index<0).
  const wholePane = src.kind !== "terminal" || index < 0;
  const tab = wholePane ? null : src.tabs[index];
  const tabIsTerm = tab ? isTermTab(tab) : false;
  const kind = wholePane ? src.kind : (tabIsTerm ? "terminal" : tab?.kind);
  const label = tabIsTerm
    ? tab?.title || (typeof tab?.win === "number" ? i18n.t('터미널 ') + tab.win : i18n.t('터미널 '))
    : surfaceLabel(kind);
  const ghostIcon = tabIsTerm ? icons.terminal : surfaceIcon(kind, wholePane ? src : tab);
  const pointerId = e.pointerId;
  const startX = e.clientX, startY = e.clientY;
  let dragging = false;
  let drop = null; // { paneId, zone }
  let overlay = null;
  let srcTabEl = null; // 드래그 중 흐리게 표시할 원본 탭
  // 탭바 끝단 자동 스크롤 — 일반 DnD 처럼 끝에 대면 가려진 탭이 나타나 원하는 위치에 놓을 수 있다.
  let altHeld = false;     // ⌥ 누른 채 놓기 = 파일 pane 복제(VS Code 식)
  let lastEv = null;       // 마지막 포인터 좌표(정지 상태에서 스크롤 후 재판정용)
  let scrollEl = null;     // 스크롤 대상 .pane-tabs
  let scrollDir = 0;       // -1/0/1
  let scrollRaf = 0;

  const start = () => {
    dragging = true;
    document.body.classList.add("tab-dragging");
    // 잡힌 탭(원본)은 흐리게 — "이 자리는 비워질 것"을 표현(예상 위치 표시와 결과 일치감).
    const srcTabs = panes.get(srcId)?.el?.querySelectorAll(".pane-tabs .ptab");
    srcTabEl = srcTabs ? (wholePane ? srcTabs[0] : srcTabs[index]) : null;
    srcTabEl?.classList.add("drag-src");
    overlay = document.createElement("div");
    overlay.className = "drag-overlay";
    document.body.appendChild(overlay);
    try { overlay.setPointerCapture(pointerId); } catch (_) {}
    ghostEl = document.createElement("div");
    ghostEl.className = "tab-ghost";
    ghostEl.innerHTML = `<span class="tg-ic">${ghostIcon({ size: 13 })}</span>${escGhost(label)}`;
    document.body.appendChild(ghostEl);
    zoneEl = document.createElement("div");
    zoneEl.className = "drop-zone hidden";
    document.body.appendChild(zoneEl);
    insEl = document.createElement("div");
    insEl.className = "tab-insert hidden";
    document.body.appendChild(insEl);
    overlay.addEventListener("pointermove", onMove);
    overlay.addEventListener("pointerup", onUp);
    overlay.addEventListener("lostpointercapture", onUp);
    // 자동 스크롤 틱 — 포인터가 정지해도 계속 스크롤돼야 하므로 move 이벤트가 아닌 rAF 루프.
    const tick = () => {
      if (scrollDir && scrollEl) {
        const before = scrollEl.scrollLeft;
        scrollEl.scrollLeft = before + scrollDir * 9;
        if (scrollEl.scrollLeft !== before && lastEv) update(lastEv); // 탭 rect 가 밀렸으니 인서트 라인 재판정
      }
      scrollRaf = requestAnimationFrame(tick);
    };
    scrollRaf = requestAnimationFrame(tick);
  };
  const update = (ev) => {
    altHeld = !!ev.altKey;
    lastEv = { clientX: ev.clientX, clientY: ev.clientY };
    ghostEl.style.left = ev.clientX + 14 + "px";
    ghostEl.style.top = ev.clientY + 14 + "px";
    // 오버레이가 최상단이라 hit-test 방해 → 잠깐 통과시켜 아래 pane 탐지.
    overlay.style.pointerEvents = "none";
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    overlay.style.pointerEvents = "";
    const pane = el && el.closest && el.closest(".pane");
    scrollDir = 0; // 탭바 끝단에 있을 때만 아래에서 다시 세팅
    if (!pane) { zoneEl.classList.add("hidden"); insEl.classList.add("hidden"); drop = null; return; }
    const paneId = pane.dataset.paneId;
    const r = pane.getBoundingClientRect();
    const head = pane.querySelector(".pane-head");
    const headR = head ? head.getBoundingClientRect() : null;
    const headH = headR ? headR.height : 0;
    // 탭바 위 = 순서 재배치/편입. 삽입 위치 라인 표시.
    //  pane 통째 드래그도 다른 pane 탭바에 놓으면 "탭"으로 편입(혼합 탭).
    //  대상: 터미널 pane(join) + 탭이 될 수 있는 pane(merge — 탭 host 로 승격). 단 자기 자신 제외.
    //
    //  ★ 여기서도 **종류를 나열하지 않는다**(2026-08-06 실사고). 드롭 처리(onUp)는 이미 `TAB_KINDS`
    //   로 고쳤는데 **이 판정만** `ide || preview` 로 남아 있었다. 그래서 모바일 화면 pane 은
    //   탭바에 대도 삽입선이 안 뜨고(=탭바 드롭이 아예 성립 안 함) 가장자리 분할로 처리됐다 —
    //   "고쳐서 잘 되던 게 갑자기 이상해졌다" 의 정체. 판정의 정본은 `TAB_KINDS` 하나다.
    const targetLeaf = T.findLeaf(rt.layout, paneId);
    const canBeTab = (leaf) => !!leaf && (leaf.kind === "terminal" || T.TAB_KINDS.includes(leaf.kind));
    //  ★ 재발(2026-08-14): 위 주석대로 `mergeTabbar` 만 TAB_KINDS 로 고쳐졌고 **이 줄만** 다시
    //   `=== "terminal"` 로 남아 있었다. 그래서 **탭 하나를 프리뷰/IDE/시뮬레이터 pane 에 못 옮겼다**
    //   (받는 쪽이 터미널 pane 일 때만 성립). 단일 표면 pane 은 드롭 시 탭 host 로 승격시키면 되므로
    //   종류로 막을 이유가 없다 — 판정의 정본은 `canBeTab` 하나다.
    const termTabbar = !wholePane && canBeTab(targetLeaf);
    const mergeTabbar = wholePane && T.TAB_KINDS.includes(src.kind)
      && targetLeaf && paneId !== srcId && canBeTab(targetLeaf);
    if ((termTabbar || mergeTabbar) && headR && ev.clientY >= headR.top && ev.clientY <= headR.bottom) {
      const tabsRegion = pane.querySelector(".pane-tabs");
      // 끝단 자동 스크롤 판정 — 넘친 탭바에서만, 좌/우 36px 밴드.
      if (tabsRegion && tabsRegion.scrollWidth > tabsRegion.clientWidth + 1) {
        const tr2 = tabsRegion.getBoundingClientRect();
        scrollEl = tabsRegion;
        scrollDir = ev.clientX < tr2.left + 36 ? -1 : ev.clientX > tr2.right - 36 ? 1 : 0;
      }
      const tabEls = tabsRegion ? [...tabsRegion.querySelectorAll(".ptab")] : [];
      let ti = tabEls.length;
      for (let k = 0; k < tabEls.length; k++) {
        const tr = tabEls[k].getBoundingClientRect();
        if (ev.clientX < tr.left + tr.width / 2) { ti = k; break; }
      }
      drop = { paneId, zone: "tabbar", index: ti };
      zoneEl.classList.add("hidden");
      const lineX = ti < tabEls.length ? tabEls[ti].getBoundingClientRect().left : (tabEls.length ? tabEls[tabEls.length - 1].getBoundingClientRect().right : (tabsRegion ? tabsRegion.getBoundingClientRect().left : r.left));
      insEl.style.left = lineX - 1 + "px";
      insEl.style.top = headR.top + 4 + "px";
      insEl.style.height = headR.height - 8 + "px";
      insEl.classList.remove("hidden");
      return;
    }
    insEl.classList.add("hidden");
    let zone = "center";
    if (ev.clientY > r.top + headH) zone = dropZoneAt(ev.clientX, ev.clientY, r);
    drop = { paneId, zone };
    // 존 하이라이트 배치 — 표시는 "실제 드랍 결과" 기준으로 보정:
    //  · no-op 드랍(자기 pane 통째/단일 탭, 비터미널 pane 가운데로 탭 이동)은 숨김/제자리 표시
    //  · src pane 이 사라지는 드랍은 형제 확장 후(rectAfterRemoval)의 rect 로 그린다.
    const disp = displayDrop(rt.layout, src, wholePane, srcId, drop);
    if (!disp) { zoneEl.classList.add("hidden"); return; }
    const dr = disp.rect;
    let zx = dr.x, zy = dr.y, zw = dr.w, zh = dr.h;
    if (disp.zone === "left") zw = dr.w / 2;
    else if (disp.zone === "right") { zx = dr.x + dr.w / 2; zw = dr.w / 2; }
    else if (disp.zone === "top") zh = dr.h / 2;
    else if (disp.zone === "bottom") { zy = dr.y + dr.h / 2; zh = dr.h / 2; }
    zoneEl.style.left = zx + "px";
    zoneEl.style.top = zy + "px";
    zoneEl.style.width = zw + "px";
    zoneEl.style.height = zh + "px";
    zoneEl.classList.remove("hidden");
  };
  const finish = () => {
    window.removeEventListener("pointermove", preMove, true);
    window.removeEventListener("pointerup", preUp, true);
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    scrollDir = 0; scrollEl = null; lastEv = null;
    if (overlay) {
      overlay.removeEventListener("pointermove", onMove);
      overlay.removeEventListener("pointerup", onUp);
      overlay.removeEventListener("lostpointercapture", onUp);
      overlay.remove();
    }
    ghostEl?.remove();
    zoneEl?.remove();
    insEl?.remove();
    ghostEl = zoneEl = insEl = overlay = null;
    srcTabEl?.classList.remove("drag-src");
    srcTabEl = null;
    document.body.classList.remove("tab-dragging");
    if (dragging) {
      // 드래그 직후 발생하는 click(→ switchTab) 억제.
      const sc = (ce) => { ce.stopPropagation(); ce.preventDefault(); window.removeEventListener("click", sc, true); };
      window.addEventListener("click", sc, true);
    }
    // ⌥(Alt) 누른 채 놓기 — 파일 pane/탭은 옮기지 않고 **복제**해 그 자리에 하나 더 연다(VS Code 와 같다).
    const dupPath = !dragging || !drop || !altHeld ? null
      : wholePane ? (src.kind === "ide" ? src.openPath : null) : (tab && tab.kind === "ide" ? tab.openPath : null);
    if (dupPath) {
      openFileInPane(dupPath, null, drop.paneId, drop.zone === "tabbar" ? "center" : drop.zone);
    } else if (dragging && drop) {
      if (wholePane) {
        // IDE/프리뷰 pane 을 다른 pane 탭바/가운데에 드롭 = 그 pane 의 탭으로 편입(혼합 탭).
        //  대상이 터미널 = joinPaneAsTab, 대상이 IDE/프리뷰 = mergeAsTabs(탭 host 로 승격).
        const rt2 = wsRuntime(state.activeWsId);
        const tl = rt2 && T.findLeaf(rt2.layout, drop.paneId);
        //  ⚠ 종류를 손으로 나열하지 않는다 — `emulator` 가 여기 빠져 있어서 모바일 화면 pane 만
        //   다른 pane 안으로 안 들어갔다(잡히긴 하는데 스왑/분할로 처리돼 "안 되는" 것처럼 보였다).
        const mergeable = T.TAB_KINDS.includes(src.kind) && drop.paneId !== srcId &&
          tl && (drop.zone === "tabbar" || drop.zone === "center");
        if (mergeable && tl.kind === "terminal") {
          joinPaneAsTab(srcId, drop.paneId, drop.zone === "tabbar" ? drop.index : undefined);
        } else if (mergeable && T.TAB_KINDS.includes(tl.kind)) {
          mergeAsTabs(srcId, drop.paneId, drop.zone === "tabbar" ? drop.index : undefined);
        } else if (drop.paneId !== srcId) {
          // 가운데 = 스왑, 가장자리 = 그 방향 분할 이동.
          movePane(srcId, drop.paneId, drop.zone === "center" || drop.zone === "tabbar" ? null : drop.zone);
        }
      } else if (drop.zone === "tabbar") {
        if (drop.paneId === srcId) reorderTab(srcId, index, drop.index);
        else moveTabToIndex(srcId, index, drop.paneId, drop.index);
      } else if (drop.zone === "center") {
        if (drop.paneId !== srcId) moveTab(srcId, index, drop.paneId);
      } else if (!(drop.paneId === srcId && src.tabs.length <= 1)) {
        moveTabToNewSplit(srcId, index, drop.paneId, drop.zone);
      }
    }
    drop = null;
  };
  const onMove = (ev) => { if (dragging) update(ev); };
  const onUp = () => finish();
  // 임계 초과 전엔 오버레이가 없으므로 window 로 추적.
  const preMove = (ev) => {
    if (dragging) return;
    if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
    start();
    update(ev);
  };
  const preUp = () => finish();
  window.addEventListener("pointermove", preMove, true);
  window.addEventListener("pointerup", preUp, true);
}
function escGhost(s) {
  return String(s || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

// 드랍 예상 존의 "표시" 보정 — finish() 의 실제 결과와 일치시킨다(적용 로직은 그대로).
//  반환 null = 하이라이트 숨김(아무 일도 안 일어나는 드랍). rect 는 화면좌표 {x,y,w,h}.
function displayDrop(layout, src, wholePane, srcId, drop) {
  const dstLeaf = T.findLeaf(layout, drop.paneId);
  if (!dstLeaf) return null;
  const self = drop.paneId === srcId;
  const singleTab = src.kind === "terminal" && src.tabs.length <= 1;
  const rectOf = (id) => {
    const p = panes.get(id);
    if (!p) return null;
    const q = p.el.getBoundingClientRect();
    return { x: q.left, y: q.top, w: q.width, h: q.height };
  };
  let zone = drop.zone;
  let removed = false; // 이 드랍으로 src pane 이 사라지는가
  if (self) {
    // 자기 자신: 통째/단일 탭은 어디에 놓아도 no-op → "제자리"(pane 전체) 표시.
    //  다중 탭 pane 의 가장자리는 실제 분할이므로 그대로.
    if (wholePane || singleTab) zone = "center";
  } else if (wholePane) {
    //  탭이 될 수 있는 pane 을 다른 pane 가운데 = 탭 편입/병합(src 제거), 자기 자신 가운데 = 스왑(유지),
    //  가장자리 = movePane(src 제거 후 분할). 대상 종류와 무관하게 병합은 src 제거.
    //  ★ 종류 나열 금지 — 여기가 어긋나면 **드롭 미리보기만** 틀려서(실제 동작은 맞는데) 더 헷갈린다.
    const join = T.TAB_KINDS.includes(src.kind)
      && (dstLeaf.kind === "terminal" || T.TAB_KINDS.includes(dstLeaf.kind)) && zone === "center";
    removed = join || zone !== "center";
  } else {
    // 탭 드래그: 단일 표면 pane(preview/ide/emulator) 가운데도 이제 받는다(탭 host 로 승격).
    //  탭이 될 수 없는 종류만 no-op → 숨김.
    if (zone === "center" && !(dstLeaf.kind === "terminal" || T.TAB_KINDS.includes(dstLeaf.kind))) return null;
    removed = singleTab; // 마지막 탭 이동 = src pane 닫힘
  }
  const rect = removed ? T.rectAfterRemoval(layout, srcId, drop.paneId, rectOf) : rectOf(drop.paneId);
  if (!rect) return null;
  return { rect, zone };
}

// 탭을 새 분할 pane 으로 이동(방향). side: left/right/top/bottom.
//  공유 풀 모델: win(풀 인덱스)은 불변 — 새 pane 스트림이 열리며 링크 생성, src 뷰에서 unview.
//  IDE/프리뷰 혼합 탭은 그 kind 의 독립 pane 으로 승격(본문은 새 pane 에서 재생성).
async function moveTabToNewSplit(srcId, index, targetId, side) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  if (!src || src.kind !== "terminal" || index < 0 || index >= src.tabs.length) return;
  const tab = src.tabs[index];
  const isT = isTermTab(tab);
  const newId = T.newPaneId();
  const ws = activeWs();
  src.tabs.splice(index, 1);
  if (src.active >= src.tabs.length) src.active = Math.max(0, src.tabs.length - 1);
  //  표면 ID(tid)·메타 승계는 tabToLeaf 가 한다 — 같은 "pv-"+tid 로 재생성돼 webview 가 유지된다.
  const newLeaf = isT
    ? { id: newId, kind: "terminal", tabs: [tab], active: 0 }
    : T.tabToLeaf(tab, newId);
  if (!newLeaf) return;
  const dir = side === "left" || side === "right" ? "h" : "v";
  const before = side === "left" || side === "top";
  const r = T.split(rt.layout, targetId, dir, newLeaf, before);
  rt.layout = r.tree;
  rt.focusId = newLeaf.id;
  if (!isT) panes.get(srcId)?.disposeMixedTab?.(tab, true); // 이동 — webview 보존(새 pane 이 승계)
  if (!src.tabs.length) {
    // src 가 비면 닫기(형제 승격). 탭은 이미 새 leaf 로 옮겨져 터미널 kill 대상이 없다.
    S.closePane(state.activeWsId, srcId);
    return;
  }
  S.emit();
  // 재조립은 기존 pane 의 헤더를 다시 그리지 않으므로, 옮겨간 탭이 소스에 남아 보이는 것 방지.
  panes.get(srcId)?.buildHead();
  panes.get(srcId)?.showActiveTab?.();
  const w = src.tabs[src.active]?.win;
  if (typeof w === "number" && isThisHost(ws)) panes.get(srcId)?._reattach?.(w); // src 스트림을 남은 활성 탭으로
}

// IDE/프리뷰 pane 통째를 터미널 pane 의 "탭"으로 편입(혼합 탭) — src pane 은 제거.
function joinPaneAsTab(srcId, dstId, insertIndex) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  const dst = T.findLeaf(rt.layout, dstId);
  if (!src || !dst || dst.kind !== "terminal" || !T.TAB_KINDS.includes(src.kind)) return;
  const tab = T.leafToTab(src);
  if (!tab) return;
  const at = insertIndex == null ? dst.tabs.length : Math.max(0, Math.min(dst.tabs.length, insertIndex));
  dst.tabs.splice(at, 0, tab);
  dst.active = at;
  // src pane 제거 — 터미널 없는 pane 이라 풀 영향 없음(closePane 은 터미널 win 만 kill).
  //  프리뷰는 webview 를 닫지 않고 넘긴다(표면 승계 — dispose 가 _preservePreview 확인).
  const srcPane = panes.get(srcId);
  if (srcPane && src.kind === "preview") srcPane._preservePreview = true;
  S.closePane(state.activeWsId, srcId);
  const rt2 = wsRuntime(state.activeWsId);
  if (rt2) rt2.focusId = dstId;
  panes.get(dstId)?.buildHead();
  panes.get(dstId)?.showActiveTab?.();
  S.emit();
}

// IDE/프리뷰 pane 두 개를 하나의 탭 host 로 병합 — 대상 leaf 를 "터미널-kind(터미널 탭 0개)" host 로
//  교체하고 두 표면을 혼합 탭으로 편입한다. 기존 혼합 탭 기계(터미널 pane 이 IDE/프리뷰 탭을 담는)를
//  그대로 재사용. 프리뷰 webview 는 tid("pv-"+tid) 승계로 보존(닫지 않음), IDE 는 openPath 로 재생성.
//  insertIndex: tabbar 드롭 위치(0=src 를 앞, 그 외=뒤). center 드롭이면 undefined(뒤).
function mergeAsTabs(srcId, dstId, insertIndex) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  const dst = T.findLeaf(rt.layout, dstId);
  if (!src || !dst || srcId === dstId) return;
  const mkTab = (leaf, pane) => {
    //  프리뷰는 webview 표면을 넘긴다 → 원본 pane 의 dispose 가 그걸 닫지 않게 표시해 둔다.
    if (leaf.kind === "preview" && pane) pane._preservePreview = true;
    return T.leafToTab(leaf);   // 터미널이면 null(이 경로로 오지 않는다)
  };
  const dstTab = mkTab(dst, panes.get(dstId));
  const srcTab = mkTab(src, panes.get(srcId));
  if (!dstTab || !srcTab) return;
  // dst 자리를 새 host leaf(새 id)로 교체 → 리컨실러가 dst/src PaneView 를 dispose 하고 host 를 생성.
  const before = insertIndex != null && insertIndex <= 0;
  const tabs = before ? [srcTab, dstTab] : [dstTab, srcTab];
  const host = { id: T.newPaneId(), kind: "terminal", tabs, active: tabs.indexOf(srcTab) };
  rt.layout = T.replaceLeaf(rt.layout, dstId, host);
  // src 제거(형제 승격) — 표면은 이미 host 탭으로 옮겨졌다.
  const r = T.closeLeaf(rt.layout, srcId);
  rt.layout = r.tree || T.leaf("terminal", { win: "new" });
  rt.focusId = host.id;
  S.emit();
}

// ⚠ 여기서 다시 그리는 것은 `mtDyn` 뿐이다 — `mainTop` 자체를 비우면 모드 토글 노드가 매 렌더마다
//   소멸해 클릭이 죽는다(pane.js `modeToggleState` 주석의 ② 항과 같은 사고).
function renderMainTop(ws) {
  mtDyn.innerHTML = "";
  if (state.sidebarCollapsed) {
    // 접힘 시 사이드바 상단 컨트롤(토글·알림)을 메인 상단바에 노출 — 워크스페이스 추가(+)는
    //  사이드바를 열어야 보인다(접힘 상태 축약).
    const ctl = document.createElement("span");
    ctl.className = "mt-ctl";
    ctl.append(buildTopControls(false));
    mtDyn.appendChild(ctl);
    const div = document.createElement("span");
    div.className = "mt-div";
    mtDyn.appendChild(div);
  }
  // 파일 트리 토글은 2026-12-02 오른쪽 도구 줄로 옮겼다(사용자 확정: 제목 왼쪽엔 이름만).
  const name = document.createElement("span");
  name.className = "mt-name";
  name.textContent = (ws && S.wsDisplayName(ws)) || i18n.t('워크스페이스');
  mtDyn.append(name);
  // `워크스페이스 - 작업` — 사이드바 트리의 "어느 자식을 보고 있는가"를 제목이 말한다(2026-10-02 QA).
  //  폴더에서 직접 작업하는 화면은 `로컬`. 작업(worktree) 워크스페이스는 아래 배지가 제목을 말한다.
  if (false) { // ` - 로컬` 꼬리는 뺐다(2026-10 사용자 확정: "[목록] | codingpt" 만)
    const sep = document.createElement("span");
    sep.className = "mt-name-sep";
    sep.textContent = "-";
    const sub = document.createElement("span");
    sub.className = "mt-name-sub";
    sub.textContent = tt("local");
    mtDyn.append(sep, sub);
  }
  // 작업 워크스페이스(Agent Tasks §4) — 이름은 의미 없는 식별자(<repoSlug>-<t6>-<k>)라 사람이 읽는 제목을
  //  배지로 붙이고, 사이드바에 없는 곳이므로 돌아갈 길([현황판])을 바로 옆에 둔다. 제목은 봉인 task.list 로만 온다.
  if (ws && S.isTaskWorkspace(ws)) {
    const title = taskTitleForWs(ws.id);
    if (title) {
      const badge = document.createElement("span");
      badge.className = "mt-task-badge";
      badge.textContent = tt("taskBadge", { name: title });
      mtDyn.append(badge);
    }
    const back = document.createElement("button");
    back.className = "mt-task-back";
    back.innerHTML = tasksIcon({ size: 13 }) + `<span>${tt("backToDashboard")}</span>`;
    back.addEventListener("click", (ev) => { ev.stopPropagation(); openTasksDashboard(); });
    mtDyn.append(back);
  }
  // 헤더 우측 = [찾기] │ [+] (2026-08-14 사용자 확정).
  //  예전엔 터미널·IDE·웹뷰·모바일화면 4개가 나란히 있었다. 아이콘 4개는 "무엇을 여는 버튼인지"를
  //  모양만으로 구분해야 해서 매번 툴팁을 읽어야 했고, 종류가 늘 때마다 헤더가 길어졌다.
  //  → 추가는 [+] 하나로 모으고, 무엇을 추가할지는 메뉴가 **이름으로** 말한다.
  //  ⚠ `data-cmd` 는 팔레트·단축키가 이 버튼을 찾아 하이라이트하는 열쇠다. 옛 4버튼의 명령
  //   (ws.addTerminal/ws.addIde/ws.ports/ws.addEmulator)은 그대로 살아 있고(팔레트에서 직접 실행),
  //   여기서는 [+] 하나가 `ws.add` 를 갖는다.
  if (ws) {
    const spacer = document.createElement("span");
    spacer.className = "mt-spacer";
    const adds = document.createElement("span");
    adds.className = "mt-adds";
    // 오른쪽 도구 줄 = [+][파일 트리][변경][체크][보관함][메모] (2026-12-02 사용자 확정).
    //  넷(변경·체크·보관함·메모)은 오른쪽 패널의 각 화면을 바로 여닫는다 — 예전엔 Git 버튼 하나 안에
    //  탭으로 모여 있어 "다른 기능이 Git 안에 숨어 있다" 로 읽혔다.
    //  폭이 모자라면 **왼쪽 것부터** [⋯] 안으로 들어간다(fitMainTop). `data-cmd` 는 팔레트·단축키의 열쇠.
    const panelOn = (tab) => gitPanelOpen() && gitPanelTab() === tab;
    const tools = [
      { id: "add", cmd: "ws.add", label: i18n.t("추가"), icon: icons.plus({ size: 16, sw: 1.9 }), on: false, run: (a) => openAddMenu(a) },
      { id: "tree", cmd: "ws.fileTree", label: i18n.t("파일 트리"), icon: icons.folder({ size: 15, sw: 1.7 }), on: treeOpen(), run: () => toggleFileTree() },
      { id: "changes", cmd: "git.changes", label: i18n.t("변경"), icon: icons.gitBranch({ size: 15, sw: 1.7 }), on: panelOn("changes"), run: () => toggleGitPanel("changes") },
      { id: "checks", cmd: "git.checks", label: i18n.t("체크"), icon: icons.circleCheck({ size: 15, sw: 1.7 }), on: panelOn("checks"), run: () => toggleGitPanel("checks") },
      { id: "vault", cmd: "git.vault", label: i18n.t("보관함"), icon: icons.history({ size: 15, sw: 1.7 }), on: panelOn("vault"), run: () => toggleGitPanel("vault") },
      { id: "notes", cmd: "git.notes", label: i18n.t("메모"), icon: icons.edit({ size: 15, sw: 1.7 }), on: panelOn("notes"), run: () => toggleGitPanel("notes") },
    ];
    const more = document.createElement("button");
    more.className = "pane-ctrl mt-more";
    more.title = i18n.t("더 보기");
    more.innerHTML = icons.ellipsis({ size: 16 });
    adds.append(more);
    for (const tl of tools) {
      const b = document.createElement("button");
      b.className = "pane-ctrl mt-tree-btn" + (tl.on ? " on" : "");
      b.title = tl.label;
      b.dataset.cmd = tl.cmd;
      b.dataset.tool = tl.id;
      b.innerHTML = tl.icon;
      b.addEventListener("click", (ev) => { ev.stopPropagation(); tl.run(b); });
      adds.append(b);
    }
    more.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const hidden = tools.filter((tl) => adds.querySelector(`[data-tool="${tl.id}"]`)?.hidden);
      const r = more.getBoundingClientRect();
      import("./sidebar.js").then((m) => m.showPopupMenu(r.left, r.bottom + 4, hidden.map((tl) => ({
        icon: tl.icon, label: tl.label + (tl.on ? " · " + i18n.t("열림") : ""), onClick: () => tl.run(more),
      })))).catch(() => {});
    });
    mtDyn.append(spacer, adds);
    fitMainTop();
  }
}

// 오른쪽 도구 줄 접기 — 이름이 최소 폭(MIN_NAME)을 지키고 남는 폭에 들어가는 만큼만 보이고, 나머지는
//  왼쪽 것부터 [⋯] 로 간다. 단추 폭은 실측(24px + 간격)이라 아이콘을 바꿔도 그대로 맞는다.
const MIN_NAME = 96;
function fitMainTop() {
  const adds = mtDyn.querySelector(".mt-adds");
  if (!adds) return;
  const btns = [...adds.querySelectorAll("[data-tool]")];
  const more = adds.querySelector(".mt-more");
  btns.forEach((b) => { b.hidden = false; }); more.hidden = true;
  const step = (btns[0]?.offsetWidth || 24) + (parseFloat(getComputedStyle(adds).columnGap) || 6);
  let used = 0;
  for (const c of mtDyn.children) if (c !== adds && !c.classList.contains("mt-spacer") && !c.classList.contains("mt-name")) used += c.offsetWidth + 8;
  const avail = mtDyn.clientWidth - used - MIN_NAME;
  if (btns.length * step <= avail) return;
  const fit = Math.max(0, Math.floor(avail / step) - 1);   // [⋯] 한 칸
  more.hidden = false;
  btns.forEach((b, i) => { b.hidden = i < btns.length - fit; });
}

// "+" 메뉴 — 추가할 수 있는 표면 4종. 터미널·웹뷰는 곧바로 만들지 않고 **기존 드롭다운**으로
//  넘긴다(에이전트 목록 / 열린 포트 목록). 그 두 메뉴가 이 기능의 정본이라 여기서 다시 구현하지
//  않는다 — 두 벌이 되면 한쪽만 고쳐지는 결함이 된다.
//  · `›` 는 "여기서 끝나지 않는다"는 표시다. IDE·모바일 화면에는 없다(누르면 바로 생긴다).
function openAddMenu(anchor) {
  document.querySelectorAll(".pv-menu").forEach((el) => el.remove());
  const menu = document.createElement("div");
  menu.className = "pv-menu";
  menu.style.minWidth = "180px";

  // ── 하위 메뉴(캐스케이드) ────────────────────────────────────────────────
  //  ★ 2026-08-14 사용자 확정: "호버하면 옆에 나타나고, 기존 목록은 안 사라지게"(Windows 식).
  //   예전엔 클릭하면 이 메뉴를 지우고 하위 메뉴로 **교체**했다 — 어디로 왔는지 사라져 버린다.
  //  내용은 각각의 정본 함수가 그린다(openAddTermMenu / openPortsMenu 에 `into` 로 패널을 넘긴다).
  let sub = null;         // 지금 떠 있는 하위 패널
  let subRow = null;      // 그걸 연 행
  let hideTimer = null;   // 포인터가 부모→하위로 건너가는 동안의 유예
  const closeSub = () => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (sub) { sub._cptObs?.disconnect(); sub.remove(); sub = null; }
    if (subRow) { subRow.classList.remove("is-open"); subRow = null; }
  };
  const scheduleCloseSub = () => {
    if (hideTimer) clearTimeout(hideTimer);
    // 180ms — 행과 패널 사이 4px 틈을 대각선으로 건너가는 시간. 이보다 짧으면 도중에 닫힌다.
    hideTimer = setTimeout(closeSub, 180);
  };
  const keepSub = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };

  /** 행 옆에 하위 패널을 띄운다. `fill(panel, done)` 이 내용을 채운다. */
  const openSub = (rowEl, fill) => {
    if (subRow === rowEl && sub) { keepSub(); return; }  // 이미 그 행의 것이 떠 있다
    closeSub();
    subRow = rowEl;
    rowEl.classList.add("is-open");
    const panel = document.createElement("div");
    sub = panel;
    panel.className = "pv-menu pv-submenu";
    document.body.appendChild(panel);
    panel.addEventListener("mouseenter", keepSub);
    panel.addEventListener("mouseleave", scheduleCloseSub);
    // 위치: 기본은 부모 오른쪽. 오른쪽 공간이 모자라면 왼쪽으로 뒤집는다(Windows 동작).
    //  세로는 행 상단에 맞추되 화면 아래를 넘지 않게 끌어올린다.
    //  ⚠ requestAnimationFrame 으로 미루지 않는다 — 배경 탭에서는 rAF 가 아예 안 돌아 패널이
    //   영영 (0,0) 에 숨은 채로 남는다(하네스에서 실측). 이미 DOM 에 붙였으니 지금 재면 된다.
    const place = () => {
      if (panel !== sub || !panel.isConnected) return;   // 그 사이 다른 하위 메뉴로 바뀜
      const pr = menu.getBoundingClientRect();
      const rr = rowEl.getBoundingClientRect();
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const right = pr.right + 4;
      const left = right + w <= window.innerWidth - 8 ? right : Math.max(8, pr.left - 4 - w);
      let top = rr.top - 6;
      if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - h);
      panel.style.left = left + "px";
      panel.style.top = top + "px";
    };
    fill(panel, () => { closeSub(); close(); });
    place();
    // 목록이 늦게 오는 경우(에이전트 재조회·포트 조회)에는 높이가 변한다 → 내용이 바뀌면 다시 잡는다.
    //  그러지 않으면 아래로 자란 패널이 화면 밖으로 삐져나간다.
    const obs = new MutationObserver(place);
    obs.observe(panel, { childList: true, subtree: true });
    panel._cptObs = obs;
  };

  const close = () => {
    closeSub();
    menu.remove();
    document.removeEventListener("mousedown", closer, true);
  };
  const closer = (e) => {
    if (menu.contains(e.target) || anchor.contains(e.target)) return;
    if (sub && sub.contains(e.target)) return;   // 하위 패널 클릭은 바깥이 아니다
    close();
  };

  /**
   * @param fill 있으면 하위 메뉴가 있는 행 — 호버로 열리고, 클릭해도 같은 것이 열린다(닫히지 않는다).
   *             없으면 바로 실행하고 메뉴를 닫는다.
   */
  const row = (iconFn, label, { onClick, fill } = {}) => {
    const b = document.createElement("button");
    b.className = "pv-menu-item";
    b.innerHTML = `<span class="pvm-ic">${iconFn({ size: 15 })}</span><span class="pvm-label">${label}</span>`
      + (fill ? `<span class="pvm-more">${icons.chevronRight({ size: 13 })}</span>` : "");
    if (fill) {
      b.addEventListener("mouseenter", () => openSub(b, fill));
      b.addEventListener("mouseleave", scheduleCloseSub);
      b.addEventListener("click", (e) => { e.stopPropagation(); openSub(b, fill); });
    } else {
      // 하위 메뉴가 없는 행 위로 오면 열려 있던 하위 패널은 치운다(둘이 동시에 떠 있으면 헷갈린다).
      b.addEventListener("mouseenter", closeSub);
      b.addEventListener("click", () => { close(); onClick(); });
    }
    menu.appendChild(b);
  };

  row(icons.terminal, i18n.t('터미널'), {
    fill: (panel, done) => openAddTermMenu(anchor, { into: panel, onDone: done }),
  });
  row(icons.globe, i18n.t('브라우저'), {
    fill: (panel, done) => import("./ports.js").then((m) => m.openPortsMenu(anchor, {
      ws: activeWs(),
      onBlank: () => smartAdd("preview"),
      onPick: (port) => smartAdd("preview", { url: m.portUrl(port) }),
      into: panel,
      onDone: done,
    })),
  });
  // 모바일 화면 — 이 PC 에 붙어 있는 에뮬레이터·시뮬레이터·실기기를 여기서 본다.
  row(icons.smartphone, i18n.t('모바일 화면'), { onClick: () => smartAdd("emulator") });
  // 채팅(채팅 v2) — 그 PC 의 데몬과 서버가 **둘 다** conv.v1 을 광고할 때만 있다(chat-v2-design §9).
  //  모르는 동안에는 그리지 않는다: 눌러도 안 되는 메뉴보다 없는 메뉴가 낫다. 조회가 끝나면 다음에 열 때 나타난다.
  if (convGate(activeWs()) === true) row(icons.chat, i18n.t('채팅'), {
    // 무엇과 대화할지 — Claude·Codex·로컬 모델(받아 둔 모델마다 한 줄). 터미널 ›과 같은 하위 메뉴.
    fill: (panel, done) => {
      panel.innerHTML = "";
      const item = (logo, label, agent, model) => {
        const b = document.createElement("button");
        b.className = "pv-menu-item";
        b.innerHTML = `<span class="pvm-ic">${logo}</span><span class="pvm-label"></span>`;
        b.querySelector(".pvm-label").textContent = label;
        b.addEventListener("click", () => { done?.(); close(); void import("./conv-view.js").then((m) => { m.presetNewChat(agent, model); smartAdd("chat"); }); });
        panel.appendChild(b);
      };
      const ags = cachedAgents().agents.filter((a) => a.installed);
      for (const a of ags.filter((x) => ["claude", "codex", "gemini"].includes(x.id))) item(agentMarkHtml(a.id, { size: 15 }) || icons.chat({ size: 15 }), a.name, a.id, "");
      const lms = localModelsOf(ags.find((x) => x.id === "local"));
      for (const lm of lms) item(agentMarkHtml(LOCAL_TUI_MARK, { size: 15 }), lms.length === 1 ? LOCAL_TUI_NAME : `${LOCAL_TUI_NAME} · ${lm.label}`, "local", lm.id);
      if (!panel.children.length) item(icons.chat({ size: 15 }), i18n.t('채팅'), "", "");
    },
  });
  else if (convGate(activeWs()) == null) void refreshHostCaps();
  row(icons.zap, i18n.t('빠른 명령'), { onClick: () => import("./quick-commands.js").then((m) => m.openQuickMenu(anchor, activeWs(), null)) });
  // 새 작업은 뺐다(2026-10-05 사용자 확정) — 이 메뉴는 "지금 화면에 표면을 더하는 곳"이고, 작업은
  //  진행 현황·자동화·사이드바 워크스페이스 `⋯` 메뉴에서 만든다.

  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = r.bottom + 6 + "px";
  menu.addEventListener("mouseleave", scheduleCloseSub);
  setTimeout(() => document.addEventListener("mousedown", closer, true), 0);
}

// "터미널 추가 ▾" — [터미널] + 이 PC 에 설치된 에이전트. 스타일은 프리뷰 ⋯ 메뉴(.pv-menu) 재사용.
//  목록은 데몬 감지가 정본이라 **설치된 것만** 나온다(미설치를 회색으로 걸어두지 않는다 — 여기서
//  할 일은 "지금 띄우기"이고, 설치 안내는 설정 > 에이전트가 담당한다).
//  캐시가 비어 있으면 먼저 [터미널]만 그린 뒤 조회 결과가 오면 다시 그린다(메뉴가 늦게 뜨지 않게).
function openAddTermMenu(anchor, { into, onDone } = {}) {
  // `into` = **이미 만들어진 패널에 그려 넣는다**(헤더 [+] 의 `터미널 ›` 하위 메뉴). 이때는 자기
  //  위치를 잡지도, 바깥 클릭 감시를 걸지도 않는다 — 그건 부모 메뉴가 한다.
  //  이 옵션이 있는 이유: 설치된 에이전트 목록은 여기가 정본이라 하위 메뉴에서 다시 구현하면 두 벌이 된다.
  const nested = !!into;
  if (!nested) document.querySelectorAll(".pv-menu").forEach((el) => el.remove());
  const menu = into || document.createElement("div");
  if (!nested) { menu.className = "pv-menu"; menu.style.minWidth = "196px"; }
  const close = () => {
    if (nested) { onDone?.(); return; }
    menu.remove();
    document.removeEventListener("mousedown", closer, true);
  };
  const closer = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) close(); };
  const paint = () => {
    menu.innerHTML = "";
    const row = (html, onClick) => {
      const b = document.createElement("button");
      b.className = "pv-menu-item";
      b.innerHTML = html;
      b.addEventListener("click", () => { close(); onClick(); });
      menu.appendChild(b);
    };
    row(`<span class="pvm-ic">${icons.terminal({ size: 15 })}</span><span class="pvm-label">${i18n.t('터미널 ')}</span>`,
      () => smartAdd("terminal"));
    for (const a of cachedAgents().agents) {
      if (!a.installed || a.id === "opencode") continue;   // opencode = 엔진 호스트 — 사용자에겐 아래 Cpt 한 항목
      const logo = agentMarkHtml(a.id, { size: 15 }) || icons.terminal({ size: 15 });
      if (a.id === "local") {
        // 로컬 모델 — 이 PC 에 받아 둔 모델마다 한 줄(로고 + 모델 이름). 로고는 **모델 회사** 마크
        //  (데몬이 brand 를 싣는다 — 구 데몬이면 'local' 폴백, 2026-12-11).
        const lms = localModelsOf(a);
        for (const lm of lms) {
          const lmLogo = agentMarkHtml(LOCAL_TUI_MARK, { size: 15 }) || logo;
          const nm = lms.length === 1 ? LOCAL_TUI_NAME : `${LOCAL_TUI_NAME} · ${lm.label.replace(/[<>&"]/g, "")}`;
          row(`<span class="pvm-ic">${lmLogo}</span><span class="pvm-label">${nm}</span>`,
            () => smartAdd("terminal", localLaunch(lm.id)));
        }
        continue;
      }
      row(`<span class="pvm-ic">${logo}</span><span class="pvm-label">${a.name}</span>`,
        () => smartAdd("terminal", { launchAgent: a.id }));
    }
  };
  paint();
  if (!nested) {
    const r = anchor.getBoundingClientRect();
    menu.style.top = (r.bottom + 4) + "px";
    menu.style.right = Math.max(6, window.innerWidth - r.right) + "px";
    document.body.append(menu);
    setTimeout(() => document.addEventListener("mousedown", closer, true), 0);
  }
  // 목록이 없거나 낡았으면(4초 초과) 갱신 — 메뉴가 열린 동안 조용히 다시 그린다.
  if (!cachedAgents().agents.length || Date.now() - cachedAgents().at > 4000) {
    loadAgents(false).then(() => { if (menu.isConnected) paint(); }).catch(() => { /* 구 데몬 = 터미널만 */ });
  }
}

// 통합 추가 — 활성 pane 의 크기·비율로 배치를 자동 결정(모바일과 동일 규칙).
//  · 절반이 최소 크기 이상인 축을 분할(둘 다 되면 긴 축): 가로=우측, 세로=아래.
//  · 둘 다 부족하고 활성 pane 이 터미널 pane 이면 같은 영역에 탭으로 추가(혼합 탭 — IDE/웹뷰 포함).
//  extra: { url?, openPath? } — 원격 명령(ui-channel newPane)이 초기 URL/파일을 지정할 때 사용.
//  반환: 새 내용이 배치된 paneId(탭 추가면 기존 pane id) | null.
/** 터미널 pane 의 혼합 탭 한 칸 — 나눌 자리가 없을 때 쓰는 표현(kind 별 기본값이 여기 한 곳에 있다). */
function mixedTabFor(kind, extra) {
  //  leafToTab 과 같은 모양을 쓴다(새로 만드는 것이라 승계할 표면 ID 는 없다).
  //  ⚠ 모르는 종류에 기본값(프리뷰 등)을 주지 않는다 — 그런 "그럴듯한 기본값"이 바로
  //   [모바일 화면] 버튼이 터미널을 만들던 사고의 모양이다. 모르면 아무것도 안 한다.
  return T.leafToTab({ kind, ...(extra || {}) });
}

export function smartAdd(kind, extra) {
  if (diffStageOpen()) closeDiffStage(); // 새로 연 것이 합쳐 보기 뒤에 숨지 않게
  const rt = wsRuntime(state.activeWsId);
  if (!rt || !rt.layout) return null;
  const focusId = rt.focusId || T.firstLeafId(rt.layout);
  if (!focusId) return null;
  const focusLeaf = T.findLeaf(rt.layout, focusId);
  // 빈 자리 pane(터미널 0개 상태)이 활성이면 분할 대신 그 자리를 채운다.
  if (focusLeaf?.kind === "terminal" && !focusLeaf.tabs.length) {
    if (kind === "terminal") {
      panes.get(focusId)?.addTab(extra?.launchAgent, extra?.launchArgs);
    } else {
      const tab = mixedTabFor(kind, extra);
      if (!tab) return null;
      focusLeaf.tabs.push(tab);
      focusLeaf.active = 0;
      panes.get(focusId)?.buildHead();
      panes.get(focusId)?.showActiveTab?.();
      S.emit();
    }
    S.focusPane(focusId);
    return focusId;
  }
  const r = panes.get(focusId)?.el?.getBoundingClientRect();
  const MIN_W = 360, MIN_H = 240;
  const canH = !!r && r.width / 2 >= MIN_W;
  const canV = !!r && r.height / 2 >= MIN_H;
  let dir = null;
  if (canH && canV) dir = r.width >= r.height ? "h" : "v";
  else if (canH) dir = "h";
  else if (canV) dir = "v";
  if (!dir && focusLeaf?.kind === "terminal") {
    if (kind === "terminal") {
      panes.get(focusId)?.addTab(extra?.launchAgent, extra?.launchArgs);
      S.focusPane(focusId);
      return focusId;
    }
    const tab = mixedTabFor(kind, extra);
    if (!tab) return null;
    focusLeaf.tabs.push(tab);
    focusLeaf.active = focusLeaf.tabs.length - 1;
    panes.get(focusId)?.buildHead();
    panes.get(focusId)?.showActiveTab?.();
    S.focusPane(focusId);
    S.emit();
    return focusId;
  }
  const opts = kind === "preview"
    ? { url: extra?.url || "" }
    : kind === "terminal"
      ? { fresh: true, ...(extra?.launchAgent ? { launchAgent: extra.launchAgent, launchArgs: extra.launchArgs || [] } : {}) }
      : kind === "chat"
        //  열 대화를 미리 정한 경우(알림·터미널에서 이어가기) — 떨어뜨리면 빈 새 대화가 열린다.
        ? (extra?.threadId ? { threadId: extra.threadId, title: extra.title || "" } : undefined)
      : kind === "emulator"
        //  미리 고른 기기(에이전트 PC 등) — 분할 경로에서 떨어뜨리면 기기 목록으로 열린다(2026-09-17 실사고).
        ? (extra?.deviceId ? { deviceId: extra.deviceId, metaName: extra.metaName || "" } : undefined)
        : extra?.openPath ? { openPath: extra.openPath } : undefined;
  S.splitPane(focusId, dir || (r && r.height > r.width ? "v" : "h"), kind, opts);
  return wsRuntime(state.activeWsId)?.focusId || null;
}

// ── 채팅 v2(탭 종류 `chat`) ─────────────────────────────────────────────────────
/**
 * 그 워크스페이스에서 채팅을 쓸 수 있는가 — 데몬 caps ∩ 서버 caps 에 conv.v1(chat-v2-design §9).
 *  true/false, 아직 모르면 null. 출처는 자동화(auto.v1)와 같은 캐시다(GET /api/daemon/status).
 */
export function convGate(ws) {
  if (!ws || ws.hostDeviceId == null) return null;
  const h = hostCaps(ws.hostDeviceId);
  const s = serverHasCap("conv.v1");
  if (h == null || s == null) return null;
  return s && h.includes("conv.v1");
}

/** 명령(팔레트·단축키)으로 채팅 추가 — 못 쓰는 이유를 말한다(메뉴와 달리 명령은 숨길 수 없다). */
export function addChatGated() {
  const ws = activeWs();
  const g = convGate(ws);
  if (g === true) return smartAdd("chat");
  if (g == null) {
    void refreshHostCaps().then(() => {
      if (convGate(activeWs()) === true) smartAdd("chat");
      else wvToast(i18n.t('지금은 채팅을 쓸 수 없어요.'));
    });
    return null;
  }
  wvToast(serverHasCap("conv.v1") ? i18n.t('이 PC 앱을 업데이트해야 채팅을 쓸 수 있어요') : i18n.t('지금은 채팅을 쓸 수 없어요.'));
  return null;
}

function findConvTab(threadId, except) {
  const rt = wsRuntime(state.activeWsId);
  if (!threadId || !rt || !rt.layout) return null;
  let hit = null;
  T.eachLeaf(rt.layout, (l) => {
    if (hit) return;
    if (l.kind === "chat" && l.threadId === threadId && l !== except) hit = { leaf: l, index: -1 };
    else if (l.kind === "terminal") {
      const i = (l.tabs || []).findIndex((t) => t.kind === "chat" && t.threadId === threadId && t !== except);
      if (i >= 0) hit = { leaf: l, index: i };
    }
  });
  return hit;
}

/** 그 대화가 이미 열려 있으면 그 탭을 앞으로. 없으면 false. except = 부르는 탭 자신(자기를 찾지 않게). */
export function focusConvTab(threadId, except) {
  const hit = findConvTab(threadId, except);
  if (!hit) return false;
  const pane = panes.get(hit.leaf.id);
  if (hit.index >= 0 && hit.leaf.active !== hit.index) {
    if (pane) pane.switchTab(hit.index);
    else hit.leaf.active = hit.index;
  }
  S.focusPane(hit.leaf.id);
  pane?.focus?.();
  return true;
}

/** 지금 워크스페이스의 채팅 탭들(화면 순서) — conv-model.pickConvTab 의 후보. */
function convTabCands() {
  const rt = wsRuntime(state.activeWsId);
  const out = [];
  if (!rt || !rt.layout) return out;
  T.eachLeaf(rt.layout, (l) => {
    if (l.kind === "chat") out.push({ leaf: l, index: -1, holder: l, threadId: l.threadId || null, focused: rt.focusId === l.id });
    else if (l.kind === "terminal") {
      (l.tabs || []).forEach((t, i) => {
        if (t.kind === "chat") out.push({ leaf: l, index: i, holder: t, threadId: t.threadId || null, focused: rt.focusId === l.id && l.active === i });
      });
    }
  });
  return out;
}

/**
 * 그 대화를 채팅 탭으로 연다(알림 클릭·터미널에서 이어가기).
 *  ① 그 대화가 열린 탭이 있으면 그리로 ② 없으면 **아직 대화가 없는 빈 새 채팅 탭**을 쓴다
 *  ③ 그것도 없으면 새 탭. 다른 대화가 열린 탭은 갈아치우지 않는다(앱 실기 규칙과 같다 — conv-model.pickConvTab).
 */
export function openConvTab(threadId, title) {
  if (diffStageOpen()) closeDiffStage();
  if (!threadId) return null;
  const pick = pickConvTab(convTabCands(), threadId);
  if (pick.kind === "focus" && focusConvTab(threadId, null)) return wsRuntime(state.activeWsId)?.focusId || null;
  if (pick.kind === "reuse") {
    const { leaf, index, holder } = pick.target;
    const pane = panes.get(leaf.id);
    if (index >= 0 && leaf.active !== index) {
      if (pane) pane.switchTab(index);
      else leaf.active = index;
    }
    const conv = pane ? (index >= 0 ? pane._mixed?.get(holder.tid)?.conv : pane.conv) : null;
    if (conv) conv.openThread(threadId, title || "");
    else {
      // 뷰가 아직 없다(다른 워크스페이스에서 막 넘어옴) — 탭에 적어 두면 뷰가 생길 때 그 대화를 연다.
      holder.threadId = threadId;
      if (title) holder.title = title; else delete holder.title;
      S.emit();
    }
    S.focusPane(leaf.id);
    pane?.focus?.();
    return leaf.id;
  }
  return smartAdd("chat", { threadId, title: title || "" });
}

// ── 명령 팔레트가 쓰는 열기 동작 ──────────────────────────────────────────────
// 팔레트는 화면 조립을 모른다(알면 안 된다). "이 파일을 열어라 / 이 탭으로 가라"만 말하고,
//  **어디에 어떻게** 는 여기가 정한다 — 탭 클릭·드래그·Chat 의 "열기"와 같은 길을 타야
//  한 곳만 고쳐도 전부 맞는다.

/** 열려 있는 표면 목록(팔레트 "열린 탭" 구역 — 다른 워크스페이스도). 화면에 보이는 순서 그대로. */
export function openSurfaces(wsId = state.activeWsId) {
  const rt = wsRuntime(wsId);
  if (!rt || !rt.layout) return [];
  const out = [];
  T.eachLeaf(rt.layout, (leaf) => {
    if (leaf.kind === "ide") { out.push({ paneId: leaf.id, index: -1, kind: "ide", label: "IDE" }); return; }
    if (leaf.kind === "preview") { out.push({ paneId: leaf.id, index: -1, kind: "preview", label: leaf.url || i18n.t('프리뷰') }); return; }
    if (leaf.kind === "emulator") { out.push({ paneId: leaf.id, index: -1, kind: "emulator", label: leaf.metaName || i18n.t('모바일 화면') }); return; }
    if (leaf.kind === "chat") { out.push({ paneId: leaf.id, index: -1, kind: "chat", agent: leaf.agent || "claude", label: leaf.title || i18n.t('채팅') }); return; }
    (leaf.tabs || []).forEach((t, i) => {
      const kind = t.kind === "ide" ? "ide" : t.kind === "preview" ? "preview" : t.kind === "emulator" ? "emulator"
        : t.kind === "chat" ? "chat" : "terminal";
      const label = kind === "terminal" ? termTabLabel(t)
        : kind === "chat" ? (t.title || i18n.t('채팅'))
        : kind === "ide" ? "IDE"
          : kind === "emulator" ? (t.metaName || i18n.t('모바일 화면')) : (t.url || i18n.t('프리뷰'));
      out.push({ paneId: leaf.id, index: i, kind, label, active: leaf.active === i, ...(kind === "chat" ? { agent: t.agent || "claude" } : {}) });
    });
  });
  return out;
}

/** 팔레트에서 고른 표면으로 이동. 탭 클릭과 같은 경로(switchTab)를 탄다. */
export function activateSurface(paneId, index) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt || !rt.layout || !T.findLeaf(rt.layout, paneId)) return;
  const p = panes.get(paneId);
  if (p && index >= 0) p.switchTab(index);
  S.focusPane(paneId);
}

/** 파일 열기 — 이미 있는 IDE 를 먼저 쓰고, 없을 때만 새로 만든다. */
export function openFileSmart(rel, line) {
  const rt = wsRuntime(state.activeWsId);
  if (!rel || !rt || !rt.layout) return null;
  const focusId = rt.focusId || T.firstLeafId(rt.layout);
  if (focusId && panes.get(focusId)?.openFileHere?.(rel, line)) { S.focusPane(focusId); return focusId; }
  for (const id of T.leafIds(rt.layout)) {
    if (id === focusId) continue;
    if (panes.get(id)?.openFileHere?.(rel, line)) { S.focusPane(id); return id; }
  }
  const made = smartAdd("ide", { openPath: rel });
  // 새 파일 영역은 본문이 뜬 뒤에 줄로 간다.
  if (line) setTimeout(() => { for (const p of panes.values()) if (p.node && p.node.kind === "ide" && p.node.openPath === rel) { p.openFileHere?.(rel, line); break; } }, 600);
  return made;
}

/** 주소 열기 — 같은 주소의 브라우저가 이미 있으면 그리로 가고, 없으면 새 브라우저 pane 을 더한다. */
export function openUrlSmart(url) {
  const rt = wsRuntime(state.activeWsId);
  if (!url || !rt || !rt.layout) return null;
  const want = urlKey(url);
  let hit = null;
  T.eachLeaf(rt.layout, (l) => {
    if (hit) return;
    if (l.kind === "preview" && urlKey(l.url) === want) hit = { id: l.id, index: -1 };
    else if (l.kind === "terminal") {
      const i = (l.tabs || []).findIndex((t) => t.kind === "preview" && urlKey(t.url) === want);
      if (i >= 0) hit = { id: l.id, index: i };
    }
  });
  if (hit) { activateSurface(hit.id, hit.index); return hit.id; }
  return smartAdd("preview", { url });
}

/** 헤더 버튼 찾기 — 팔레트·단축키가 같은 자리에서 같은 메뉴를 열 수 있게. */
export function headerButton(which) {
  return mtDyn ? mtDyn.querySelector(`.mt-adds [data-cmd="${which}"]`) : null;
}

/**
 * "웹뷰 추가" 메뉴 — [빈 웹뷰] + **지금 열려 있는 포트**. 프리뷰 탭이 없을 때도 포트 목록에 닿는
 *  유일한 자리다(주소창 드롭다운은 프리뷰가 이미 열려 있어야 보인다).
 *  헤더 [+] 의 `웹뷰 ›` 행과 명령(`ws.ports`)이 **같은 함수**를 부른다 — 두 벌이 되면 한쪽만 낡는다.
 *  anchor 를 안 주면 헤더의 [+] 에 건다(명령/단축키 경로).
 */
export function openWebviewMenu(anchor) {
  const at = anchor || headerButton("ws.add");
  if (!at) return;
  import("./ports.js").then((m) => m.openPortsMenu(at, {
    ws: activeWs(),
    onBlank: () => smartAdd("preview"),
    onPick: (port) => smartAdd("preview", { url: m.portUrl(port) }),
  }));
}

export function updateWorkspaceView() {
  const ws = activeWs();
  const rt = ws ? wsRuntime(ws.id) : null;
  if (!ws || !rt) {
    renderMainTop(null);
    syncGitPanel(null);
    disposeAll(); // 워크스페이스가 정말 없다 — 캐시까지 전부 정리
    if (gridEl) gridEl.innerHTML = `<div class="ws-empty empty"><div class="empty-title">${i18n.t('워크스페이스를 선택하거나 추가하세요')}</div></div>`; // 빈 상태 단일 패턴(.empty)
    return;
  }
  renderMainTop(ws);
  syncTreePanel(ws);
  syncGitPanel(ws);
  const ctx = paneCtx(ws);

  if (lastWsId !== ws.id) {
    stashActive();
    // 빈 상태 안내가 남아 있으면 걷어낸다(캐시 컨테이너와 공존 금지).
    const emptyEl = gridEl.querySelector(":scope > .ws-empty");
    if (emptyEl) emptyEl.remove();
    const hit = wsViewCache.get(ws.id);
    if (hit) {
      wsViewCache.delete(ws.id);
      activeContainer = hit.container;
      panes = hit.panes;
      lastSig = hit.sig;
      activeContainer.style.display = "";
      // 숨겨진 사이 창/글꼴 크기가 바뀌었을 수 있다 — 보이는 프레임에서 한 번 재맞춤.
      requestAnimationFrame(() => refitAll());
    }
    lastWsId = ws.id;
    evictLru();
  }
  ensureActiveContainer();

  // reconcile
  const wanted = new Map();
  T.eachLeaf(rt.layout, (l) => wanted.set(l.id, l));
  for (const [id, p] of panes) {
    if (!wanted.has(id)) {
      p.dispose();
      panes.delete(id);
    }
  }
  const fresh = [];
  for (const [id, node] of wanted) {
    if (!panes.has(id)) {
      const pv = new PaneView(node, ctx);
      panes.set(id, pv);
      fresh.push(pv);
    } else {
      panes.get(id).node = node;
    }
  }

  const sig = structureSig(rt.layout);
  if (sig !== lastSig) {
    lastSig = sig;
    activeContainer.innerHTML = "";
    activeContainer.appendChild(buildNode(rt.layout, []));
    fresh.forEach((p) => p.mount());
    requestAnimationFrame(() => refitAll());
  }

  for (const [id, p] of panes) p.el.classList.toggle("focused", id === rt.focusId);
  // 모드 토글 갱신 — 리컨실러가 tab.cmd 를 채우거나(claude 실행/종료) 기능3 push 가 오면 emit 이
  //  오므로, 여기서 매번 동기화하면 "claude 를 띄운 탭에만 토글" 이 자동으로 맞는다.
  //  (pane 마다 1개. 노드는 보존하고 상태·글리프만 갱신한다 — 글리프는 바뀔 때만.)
  syncModeToggle();
  updateUnreadRings(ws);
  // measureRects 는 여기서 부르지 않는다(2026-08-15 성능 라운드) — 매 렌더 모든 pane 의
  //  getBoundingClientRect = 강제 동기 레이아웃이었고, 결과는 focusNeighbor(방향키 이동)만 쓴다.
  //  → 쓰는 순간(focusNeighbor)에 재서 항상 정확한 값을 쓴다.
}

// 미읽음 알림 강조 테두리 — **지금 보이는 탭**의 것만(2026-07-28 사용자 확정).
//  예전에는 pane 의 아무 탭에나 미읽음이 있으면 본문에 테두리를 둘렀는데, 그 탭은 다른 탭에 가려져
//  화면에 없다 — 보이지도 않는 것을 가리키는 테두리라 어디를 보라는 건지 알 수 없었다.
//  가려진 탭은 **탭의 점**(pane.js ptab-wait)이 맡는다. 읽기 전까지 유지 — 모바일과 같은 규칙.
const ackedApprovals = new Set(); // 사용자가 pane 을 클릭해 확인한 승인 요청 id(테두리만 끈다)
function updateUnreadRings(ws) {
  const cwd = ws?.localPath || "";
  const unreadWins = new Set(
    cwd
      ? state.notifications
          .filter((n) => !n.read && n.cwd === cwd && typeof n.win === "number")
          .map((n) => n.win)
      : []
  );
  for (const [, p] of panes) {
    const act = p.node.kind === "terminal" ? (p.node.tabs || [])[p.node.active] : null;
    // 승인 대기는 **알림과 무관하게** 테두리를 켠다(2026-07-29). 예전엔 미읽음 알림에만 의존했는데,
    //  알림이 이미 읽음이거나(다른 기기에서 읽음·목록에서 훑음) 생성에 실패하면 "에이전트가 답을
    //  기다리는 중"인데도 테두리가 꺼져 있었다 — TUI 는 프롬프트가 떠 있는 한 계속 강조하는데
    //  같은 요청을 채팅으로 보면 강조가 없던 비대칭의 원인이다. 대기 자체가 근거여야 한다.
    const on = !!act && typeof act.win === "number"
      && (unreadWins.has(act.win)
        || forPane(cwd, act.win).some((a) => (!a.deadlineAt || a.deadlineAt > Date.now()) && !ackedApprovals.has(a.id)));
    const was = p.el.classList.contains("notif-unread");
    if (on) {
      p.el.classList.add("notif-unread");
      p.el.classList.remove("notif-clearing");
    } else {
      p.el.classList.remove("notif-unread");
      // on→off(읽음) 순간 = 두 번 깜빡이고 소멸(cmux 식). animationend 에서 클래스 제거.
      if (was && !p.el.classList.contains("notif-clearing")) {
        p.el.classList.add("notif-clearing");
        const done = () => { p.el.classList.remove("notif-clearing"); p.el.removeEventListener("animationend", done); };
        p.el.addEventListener("animationend", done);
      }
    }
  }
}

function buildNode(node, path) {
  if (T.isLeaf(node)) {
    const pv = panes.get(node.id);
    const wrap = document.createElement("div");
    wrap.className = "pane-slot";
    if (pv) wrap.appendChild(pv.el);
    return wrap;
  }
  const box = document.createElement("div");
  box.className = "split split-" + node.dir;
  const firstWrap = document.createElement("div");
  firstWrap.className = "split-child";
  firstWrap.style.flexBasis = node.ratio * 100 + "%";
  firstWrap.appendChild(buildNode(node.first, [...path, "first"]));
  const divider = document.createElement("div");
  divider.className = "divider divider-" + node.dir;
  const secondWrap = document.createElement("div");
  secondWrap.className = "split-child";
  secondWrap.style.flexBasis = (1 - node.ratio) * 100 + "%";
  secondWrap.appendChild(buildNode(node.second, [...path, "second"]));
  attachDrag(divider, box, firstWrap, secondWrap, node.dir, path);
  box.append(firstWrap, divider, secondWrap);
  return box;
}

function attachDrag(divider, box, firstWrap, secondWrap, dir, path) {
  divider.addEventListener("mousedown", (e) => {
    e.preventDefault();
    document.body.classList.add(dir === "h" ? "resizing-col" : "resizing-row");
    divider.classList.add("dragging"); // 드래그 중 포인터가 벗어나도 굵은 하이라이트 유지
    const rect = box.getBoundingClientRect();
    let ratio =
      firstWrap.getBoundingClientRect()[dir === "h" ? "width" : "height"] / (dir === "h" ? rect.width : rect.height);
    let raf = 0;
    const move = (ev) => {
      let r = dir === "h" ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
      r = Math.max(0.1, Math.min(0.9, r));
      ratio = r;
      firstWrap.style.flexBasis = r * 100 + "%";
      secondWrap.style.flexBasis = (1 - r) * 100 + "%";
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; refitAll(); });
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.classList.remove("resizing-col", "resizing-row");
      divider.classList.remove("dragging");
      S.setRatio(path, ratio);
      refitAll();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

// 탭 하나를 **단일 표면 pane**(preview/ide/emulator)에 떨어뜨린 경우 — 그 pane 을 탭 host 로
//  승격시켜 받는다. "모든 표면 탭은 모든 pane 으로 옮길 수 있다"의 하부 구현이며, 승격 방식은
//  mergeAsTabs(pane 통째 병합)와 동일하게 맞춘다(두 경로가 갈라지면 또 종류별로 어긋난다).
//
//  ★ 승격은 dst 자리를 **새 id 의 host leaf** 로 교체한다 → 기존 dst PaneView 는 리컨실러가
//   dispose 한다. 그러므로 이 함수에서 panes.get(dstId) 의 갱신 메서드를 부르면 안 된다
//   (곧 사라질 뷰를 건드리는 것 = 표면이 두 번 생성되거나 프리뷰 webview 가 닫힌다).
async function moveTabIntoSurfacePane(srcId, index, dstId, insertIndex) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  const dst = T.findLeaf(rt.layout, dstId);
  if (!src || !dst || srcId === dstId) return;
  if (src.kind !== "terminal" || !T.TAB_KINDS.includes(dst.kind)) return;
  if (index < 0 || index >= src.tabs.length) return;
  const moved = src.tabs[index];
  // dst 표면을 탭으로 — 프리뷰는 webview 를 닫지 않고 승계한다(dispose 가 이 표식을 본다).
  if (dst.kind === "preview") {
    const dp = panes.get(dstId);
    if (dp) dp._preservePreview = true;
  }
  const dstTab = T.leafToTab(dst);
  if (!dstTab) return;
  const ws = activeWs();
  src.tabs.splice(index, 1);
  if (src.active >= src.tabs.length) src.active = Math.max(0, src.tabs.length - 1);
  // host 는 탭이 둘뿐이므로 삽입 위치는 앞/뒤 둘 중 하나다(탭바 좌측 절반 = 앞).
  const before = insertIndex != null && insertIndex <= 0;
  const tabs = before ? [moved, dstTab] : [dstTab, moved];
  const host = { id: T.newPaneId(), kind: "terminal", tabs, active: tabs.indexOf(moved) };
  rt.layout = T.replaceLeaf(rt.layout, dstId, host);
  rt.focusId = host.id;
  // 옮긴 것이 혼합 탭(비터미널 표면)이면 src 쪽 본문 정리 — 프리뷰는 보존·승계.
  if (!isTermTab(moved)) panes.get(srcId)?.disposeMixedTab?.(moved, true);
  if (!src.tabs.length) {
    S.closePane(state.activeWsId, srcId);
    return; // closePane → emit → 재렌더
  }
  panes.get(srcId)?.buildHead();
  panes.get(srcId)?.showActiveTab?.();
  const w = src.tabs[src.active].win;
  if (typeof w === "number" && isThisHost(ws)) panes.get(srcId)?._reattach?.(w); // src 스트림을 남은 활성 탭으로
  S.emit();
}

// 탭을 다른 pane 으로 이동(드롭). src 가 비면 pane 닫기.
//  전용 세션 모델: 탭(win=tid) 데이터만 이동 — dst 는 activateWin(재attach), src 는 남은 탭 재attach.
async function moveTab(srcId, index, dstId) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  const dst = T.findLeaf(rt.layout, dstId);
  if (!src || !dst || src.kind !== "terminal") return;
  // 받는 쪽이 아직 단일 표면 pane 이면 탭 host 로 승격해서 받는다(종류로 거절하지 않는다).
  if (dst.kind !== "terminal") return moveTabIntoSurfacePane(srcId, index, dstId, null);
  if (index < 0 || index >= src.tabs.length) return;
  const tab = src.tabs[index];
  const isT = isTermTab(tab);
  const ws = activeWs();
  src.tabs.splice(index, 1);
  if (src.active >= src.tabs.length) src.active = Math.max(0, src.tabs.length - 1);
  // dst 에 이미 같은 탭이 있으면(중복 방지) 그 탭 활성화로 대체.
  const exist = isT
    ? dst.tabs.findIndex((t) => isTermTab(t) && t.win === tab.win)
    : dst.tabs.findIndex((t) => !isTermTab(t) && !!tab.tid && t.tid === tab.tid);
  if (exist >= 0) dst.active = exist;
  else { dst.tabs.push(tab); dst.active = dst.tabs.length - 1; }
  panes.get(dstId)?.buildHead();
  if (isT) panes.get(dstId)?.activateWin(tab.win);
  panes.get(dstId)?.showActiveTab?.();
  if (!isT) panes.get(srcId)?.disposeMixedTab?.(tab, true); // 본문은 dst 에서 재생성 — 프리뷰 webview 는 보존·승계
  if (!src.tabs.length) {
    S.closePane(state.activeWsId, srcId);
    return; // closePane → emit → 재렌더
  }
  panes.get(srcId)?.buildHead();
  panes.get(srcId)?.showActiveTab?.();
  const w = src.tabs[src.active].win;
  if (typeof w === "number" && isThisHost(ws)) panes.get(srcId)?._reattach?.(w); // src 스트림을 남은 활성 탭으로
  S.emit();
}

// 같은 pane 내 탭 순서 재배치.
function reorderTab(paneId, from, insertIndex) {
  const rt = wsRuntime(state.activeWsId);
  const p = rt && T.findLeaf(rt.layout, paneId);
  if (!p || p.kind !== "terminal" || from < 0 || from >= p.tabs.length) return;
  let to = insertIndex > from ? insertIndex - 1 : insertIndex;
  to = Math.max(0, Math.min(p.tabs.length - 1, to));
  if (to === from) return;
  const active = p.tabs[p.active];
  const [t] = p.tabs.splice(from, 1);
  p.tabs.splice(to, 0, t);
  p.active = p.tabs.indexOf(active);
  panes.get(paneId)?.buildHead();
  S.emit();
}

// 다른 터미널 pane 의 특정 위치로 탭 이동.
//  전용 세션 모델: 탭(win=tid) 데이터만 이동 — dst 는 activateWin(재attach), src 는 남은 탭 재attach.
async function moveTabToIndex(srcId, index, dstId, insertIndex) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const src = T.findLeaf(rt.layout, srcId);
  const dst = T.findLeaf(rt.layout, dstId);
  if (!src || !dst || src.kind !== "terminal") return;
  // 받는 쪽이 아직 단일 표면 pane 이면 탭 host 로 승격해서 받는다(종류로 거절하지 않는다).
  if (dst.kind !== "terminal") return moveTabIntoSurfacePane(srcId, index, dstId, insertIndex);
  if (index < 0 || index >= src.tabs.length) return;
  const tab = src.tabs[index];
  const isT = isTermTab(tab);
  const ws = activeWs();
  src.tabs.splice(index, 1);
  if (src.active >= src.tabs.length) src.active = Math.max(0, src.tabs.length - 1);
  const exist = isT
    ? dst.tabs.findIndex((t) => isTermTab(t) && t.win === tab.win)
    : dst.tabs.findIndex((t) => !isTermTab(t) && !!tab.tid && t.tid === tab.tid);
  if (exist >= 0) dst.active = exist;
  else {
    const at = Math.max(0, Math.min(dst.tabs.length, insertIndex));
    dst.tabs.splice(at, 0, tab);
    dst.active = at;
  }
  panes.get(dstId)?.buildHead();
  if (isT) panes.get(dstId)?.activateWin(tab.win);
  panes.get(dstId)?.showActiveTab?.();
  if (!isT) panes.get(srcId)?.disposeMixedTab?.(tab, true); // 이동 — 프리뷰 webview 보존
  if (!src.tabs.length) { S.closePane(state.activeWsId, srcId); return; }
  panes.get(srcId)?.buildHead();
  panes.get(srcId)?.showActiveTab?.();
  const w = src.tabs[src.active].win;
  if (typeof w === "number" && isThisHost(ws)) panes.get(srcId)?._reattach?.(w); // src 스트림을 남은 활성 탭으로
  S.emit();
}

/** 드롭 존 — 네 변 10% 안쪽은 가운데(합치기). 바깥은 왼쪽 1/3·오른쪽 1/3·위/아래(참고 앱 tab-drop-zone). */
export function dropZoneAt(x, y, r) {
  const fx = (x - r.left) / r.width, fy = (y - r.top) / r.height;
  if (fx > 0.1 && fx < 0.9 && fy > 0.1 && fy < 0.9) return "center";
  return fx < 1 / 3 ? "left" : fx > 2 / 3 ? "right" : fy < 0.5 ? "top" : "bottom";
}
/** 닫은 탭 다시 열기 — 지금 워크스페이스에서 가장 최근에 닫은 것. */
export function reopenClosedTab() {
  const c = takeClosed(state.activeWsId);
  if (!c) { wvToast(i18n.t('다시 열 탭이 없어요')); return; }
  smartAdd(c.kind, c.opts);
}

// 좌표 아래 pane 의 드롭 존(center/edges) 계산 — IDE 파일탭 드래그아웃 등 공용.
export function paneDropZone(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  const pane = el && el.closest && el.closest(".pane");
  if (!pane) return null;
  const r = pane.getBoundingClientRect();
  const head = pane.querySelector(".pane-head");
  const headH = head ? head.getBoundingClientRect().height : 0;
  let zone = "center";
  if (clientY > r.top + headH) zone = dropZoneAt(clientX, clientY, r);
  return { paneId: pane.dataset.paneId, zone, rect: { left: r.left, top: r.top, width: r.width, height: r.height }, headH };
}

// IDE 파일탭을 pane 밖으로 드래그 → 그 파일을 새 IDE pane(방향분할) 혹은 대상 IDE pane 에 연다.
//  반환 true = 소스 IDE 에서 해당 파일 탭을 닫아도 됨(이동 성공).
function openFileInPane(filePath, srcPaneId, targetPaneId, zone) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return false;
  const targetLeaf = T.findLeaf(rt.layout, targetPaneId);
  void targetLeaf; // 파일은 한 pane 에 하나 — 가운데에 놓아도 옆에 새 파일 pane 으로 연다(IDE 해체, 2026-10)
  const side = zone === "center" ? "right" : zone;
  const leaf = { id: T.newPaneId(), kind: "ide", openPath: filePath };
  const dir = side === "left" || side === "right" ? "h" : "v";
  const before = side === "left" || side === "top";
  const r = T.split(rt.layout, targetPaneId, dir, leaf, before);
  rt.layout = r.tree;
  rt.focusId = leaf.id;
  S.emit();
  return true;
}

// IDE/프리뷰 pane 통째 이동(스왑 또는 방향 분할). leaf 객체 재사용 → 상태 보존.
function movePane(srcId, targetId, side) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt) return;
  const r = T.moveLeaf(rt.layout, srcId, targetId, side);
  if (!r.movedId) return;
  rt.layout = r.tree;
  rt.focusId = r.movedId;
  S.emit();
}

function refitAll() {
  for (const p of panes.values()) p.refit?.();
}
function measureRects() {
  paneRects = {};
  for (const [id, p] of panes) {
    const r = p.el.getBoundingClientRect();
    paneRects[id] = { x: r.left, y: r.top, w: r.width, h: r.height };
  }
}
export function focusNeighbor(dir) {
  const rt = wsRuntime(state.activeWsId);
  if (!rt || !rt.focusId) return;
  measureRects(); // 호출 시점 측정 — 렌더마다 재는 것보다 싸고(빈도 차이) 항상 정확하다
  const id = T.neighbor(paneRects, rt.focusId, dir);
  if (id) {
    S.focusPane(id);
    panes.get(id)?.focus();
  }
}
export function focusCurrentPane() {
  const rt = wsRuntime(state.activeWsId);
  panes.get(rt?.focusId)?.focus();
}
function disposeAll() {
  // 활성 + LRU 캐시 전부 파괴 — "워크스페이스 없음" 같은 진짜 리셋에서만 부른다(전환은 stashActive).
  for (const p of panes.values()) p.dispose();
  panes.clear();
  lastSig = "";
  lastWsId = null;
  if (activeContainer) { activeContainer.remove(); activeContainer = null; }
  for (const v of wsViewCache.values()) {
    try { for (const p of v.panes.values()) p.dispose(); } catch (_) { /* noop */ }
    v.container.remove();
  }
  wsViewCache.clear();
}
