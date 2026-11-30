// visits.js — 이 PC 에서 마지막으로 본 시각(워크스페이스·탭). 팔레트의 "최근" 과 ⌃Tab 순서가 쓴다.
//  화면이 바뀌면 emit 이 오므로 구독 하나로 잡는다(탭 전환마다 손대지 않는다). 기기별 기록이라 동기화하지 않는다.
import { state, subscribe, wsRuntime } from "./state.js";
import * as T from "./tiling.js";
import { noteVisit } from "./palette-jump.js";

const KEY = "cpt.visits.v1";
let map = {};
try { map = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (_) { map = {}; }
let timer = null;
let last = "";

/** 탭 하나의 안정 열쇠 — 터미널은 번호, 채팅은 대화, 나머지는 탭/영역 id. */
export function tabKey(wsId, leaf, tab) {
  const h = tab || leaf;
  if (tab && typeof tab.win === "number") return `${wsId}|t:${tab.win}`;
  if (h.kind === "chat" && h.threadId) return `${wsId}|c:${h.threadId}`;
  return `${wsId}|p:${(tab && tab.tid) || leaf.id}`;
}
/** 지금 보이는 탭의 열쇠(없으면 null). */
export function currentTabKey() {
  const rt = wsRuntime(state.activeWsId);
  if (!rt || !rt.layout || state.view !== "workspace") return null;
  const leaf = T.findLeaf(rt.layout, rt.focusId) || null;
  if (!leaf) return null;
  if (leaf.kind === "terminal") {
    const t = (leaf.tabs || [])[leaf.active];
    return t ? tabKey(state.activeWsId, leaf, t) : null;
  }
  return tabKey(state.activeWsId, leaf, null);
}
export function visitedAt(key) { return map[key] || 0; }
export function noteCurrent() {
  if (state.view !== "workspace" || !state.activeWsId) return;
  const k = currentTabKey();
  const sig = `${state.activeWsId}\n${k}`;
  if (sig === last) return;
  last = sig;
  const now = Date.now();
  map = noteVisit(map, `${state.activeWsId}`, now, 300);
  if (k) map = noteVisit(map, k, now, 300);
  clearTimeout(timer);
  timer = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(map)); } catch (_) { /* 기록 실패는 순서만 잃는다 */ } }, 800);
}
export function startVisits() { subscribe(noteCurrent); noteCurrent(); }
