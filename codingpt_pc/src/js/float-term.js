// float-term.js — 플로팅 터미널(묶음 H #16). 어느 화면에서든 띄우는 홈 폴더 터미널. 구조·수치는 참고 앱 floating-terminal.
//  · 작업공간 배치(tiling)와 따로 산다 — 홈 폴더 풀("")의 터미널만 쓴다. 그래서 작업공간의 리컨실러가 건드리지 않는다.
//  · 숨기기는 그림만 감춘다(프로세스·스트림 유지). 탭의 ✕ 만 터미널을 끝낸다.
import { PaneView } from "./pane.js";
import { api } from "./api.js";
import { icons } from "./icons.js";
import { state } from "./state.js";
import * as S from "./state.js";
import * as i18n from "./i18n/index.js";
import { el } from "./git-dialogs.js";
const t = (s) => i18n.t(s);
const KEY = "cpt.float.v1";
const W = 920, H = 560, MINW = 420, MINH = 280, TOP = 36, GAP = 24, BOTTOM = 84, EDGE = 8, MAXM = 12, MAXB = 36;
let box = null, pane = null, node = null, busy = false, lastFocus = null;
let st = { rect: null, max: false, tabs: [], active: 0 };
try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); if (j && typeof j === "object") st = { ...st, ...j, tabs: Array.isArray(j.tabs) ? j.tabs : [] }; } catch (_) { /* 기본 */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ rect: st.rect, max: st.max, active: node ? node.active : st.active, tabs: (node ? node.tabs : st.tabs).filter((x) => typeof x.win === "number").map((x) => ({ win: x.win, title: x.title || "" })) })); } catch (_) { /* noop */ } };

/** 창 안으로 접은 자리. 순수. */
export function clampRect(r, vw, vh) {
  const width = Math.max(MINW, Math.min(r.width, Math.max(MINW, vw - EDGE * 2)));
  const height = Math.max(MINH, Math.min(r.height, Math.max(MINH, vh - TOP - EDGE)));
  return { width, height, left: Math.max(EDGE, Math.min(r.left, Math.max(EDGE, vw - width - EDGE))), top: Math.max(TOP, Math.min(r.top, Math.max(TOP, vh - height - EDGE))) };
}
function defRect() { const vw = innerWidth, vh = innerHeight; const width = Math.min(W, Math.max(MINW, vw - 48)); const height = Math.min(H, Math.max(MINH, vh - 96)); return { width, height, left: vw - width - GAP, top: vh - height - BOTTOM }; }
function place() {
  if (!box) return;
  const r = st.max ? { left: MAXM, top: TOP, width: innerWidth - MAXM * 2, height: innerHeight - TOP - MAXB } : clampRect(st.rect || defRect(), innerWidth, innerHeight);
  Object.assign(box.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  const b = box.querySelector('[data-a="max"]'); if (b) b.title = st.max ? t("되돌리기") : t("크게");
}
export function floatOpen() { return !!box && !box.classList.contains("hidden"); }
export function floatFocused() { return floatOpen() && box.contains(document.activeElement); }
export function floatPane() { return pane; }

function ctx() {
  return {
    wsId: "float", localPath: "", isLocal: true,
    get hostDeviceId() { return state.daemon ? state.daemon.deviceId ?? null : null; },
    hostOffline: false, onFocus: () => {}, onNotify: () => {}, onTabActivated: () => {}, onSurfacesChanged: save, onSurfaceClosed: () => {},
    onClosePane: () => hide(true), paneCount: () => 1, onLanding: () => {}, layout: () => null, onMoveTab: () => {}, onTabDragStart: () => {}, paneDropZone: () => null, onFileSplit: () => {},
    agentStateOf: (cwd, win) => S.agentStateOf(cwd, win), onOpenIde: (rel) => { void api.fsAbs(rel).then((p) => api.openPath(p)).catch(() => {}); },
    onOpenUrl: () => false, onOpenAgentTerminal: () => {}, onFocusThread: () => false, onOpenThread: () => {}, convGate: () => null, claimPoolWin: async () => null, persist: save,
  };
}
async function build() {
  box = el("div", "float-term"); box.setAttribute("role", "dialog"); box.setAttribute("aria-label", t("플로팅 터미널"));
  const bar = el("div", "ft-bar", `<span class="ft-t">${icons.terminal({ size: 13 })}<b></b></span><span class="git-grow"></span>`);
  bar.querySelector("b").textContent = t("플로팅 터미널");
  for (const [a, ic, title, fn] of [["new", "plus", t("새 터미널"), addTab], ["max", "fitScreen", t("크게"), () => { st.max = !st.max; place(); save(); }], ["hide", "x", t("숨기기"), () => hide()]]) {
    const b = el("button", "pane-ctrl", icons[ic]({ size: 14 })); b.type = "button"; b.dataset.a = a; b.title = title; b.onclick = () => void fn(); bar.append(b);
  }
  const host = el("div", "ft-host");
  box.append(bar, host);
  for (const d of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) { const g = el("i", "ft-g ft-" + d); g.addEventListener("pointerdown", (e) => drag(e, d)); box.append(g); }
  bar.addEventListener("pointerdown", (e) => { if (!e.target.closest("button")) drag(e, ""); });
  bar.addEventListener("dblclick", (e) => { if (!e.target.closest("button")) { st.max = !st.max; place(); save(); } });
  document.body.append(box); place();
  let wins = [];
  try { wins = (await api.listWindows("")) || []; } catch (_) { /* 데몬이 아직 없다 — 새로 만들며 알게 된다 */ }
  const live = st.tabs.filter((x) => wins.some((w) => w.index === x.win)).map((x) => ({ win: x.win, title: (wins.find((w) => w.index === x.win) || {}).name || x.title }));
  node = { id: "float", kind: "terminal", tabs: live.length ? live : [{ win: "new", fresh: true }], active: Math.max(0, Math.min(st.active || 0, Math.max(0, live.length - 1))) };
  pane = new PaneView(node, ctx());
  host.append(pane.el);
  await pane.mount();
  save();
}
async function addTab() {
  if (!pane || busy) return;
  busy = true;
  try { const r = await api.newWindow("", "float"); node.tabs.push({ win: r.index, title: r.name || "" }); pane.buildHead(); await pane.switchTab(node.tabs.length - 1); save(); } catch (e) { import("./workspace-view.js").then((m) => m.wvToast(String((e && e.message) || e))).catch(() => {}); }
  busy = false; pane.focus();
}
function drag(e, dir) {
  if (e.button !== 0) return;
  e.preventDefault();
  const r0 = box.getBoundingClientRect(); const x0 = e.clientX, y0 = e.clientY;
  if (st.max) { if (dir) return; st.max = false; st.rect = { left: r0.left, top: r0.top, width: Math.min(W, r0.width), height: Math.min(H, r0.height) }; }
  const tgt = e.currentTarget; tgt.setPointerCapture(e.pointerId); document.body.classList.add("resizing-col");
  const base = st.rect ? clampRect(st.rect, innerWidth, innerHeight) : { left: r0.left, top: r0.top, width: r0.width, height: r0.height };
  const mv = (ev) => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0; const r = { ...base };
    if (!dir) { r.left += dx; r.top += dy; }
    if (dir.includes("e")) r.width = Math.max(MINW, base.width + dx);
    if (dir.includes("s")) r.height = Math.max(MINH, base.height + dy);
    if (dir.includes("w")) { r.width = Math.max(MINW, base.width - dx); r.left = base.left + base.width - r.width; }
    if (dir.includes("n")) { r.height = Math.max(MINH, base.height - dy); r.top = base.top + base.height - r.height; }
    st.rect = r; place();
  };
  const up = () => { for (const [k, f] of [["pointermove", mv], ["pointerup", up], ["pointercancel", up]]) tgt.removeEventListener(k, f); document.body.classList.remove("resizing-col"); if (st.rect) st.rect = clampRect(st.rect, innerWidth, innerHeight); place(); save(); };
  tgt.addEventListener("pointermove", mv); tgt.addEventListener("pointerup", up); tgt.addEventListener("pointercancel", up);
}
/** 감춘다. gone = 탭이 다 닫혔다(다음에 열 때 새 터미널). */
function hide(gone) {
  if (!box) return;
  save();
  if (gone) { try { pane?.dispose?.(); } catch (_) { /* noop */ } box.remove(); box = pane = node = null; st.tabs = []; save(); } else box.classList.add("hidden");
  try { if (lastFocus && lastFocus.isConnected) lastFocus.focus(); } catch (_) { /* noop */ }
}
export async function toggleFloatTerm() {
  if (floatOpen()) { if (floatFocused()) hide(); else pane?.focus(); return; }
  lastFocus = document.activeElement;
  if (!box) { if (busy) return; busy = true; try { await build(); } finally { busy = false; } } else { box.classList.remove("hidden"); place(); requestAnimationFrame(() => pane?.refit()); }
  setTimeout(() => pane?.focus(), 60);
}
/** 플로팅 터미널에 초점이 있을 때의 명령. 처리했으면 true — 뒤의 작업공간을 조작하지 않게 한다. */
export function floatCommand(id) {
  if (!floatFocused() || !pane) return false;
  if (id === "ws.addTerminal") { void addTab(); return true; }
  if (id === "find.open") { pane.openSearch(); return true; }
  if (id === "pane.close") { const tab = node.tabs[node.active]; if (tab) void pane._askCloseTab(tab); return true; }
  return /^(pane\.|tab\.)/.test(id);
}
window.addEventListener("resize", () => { if (floatOpen()) place(); });
