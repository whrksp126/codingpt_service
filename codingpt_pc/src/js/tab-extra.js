// tab-extra.js — 탭의 부가 기능(2026-11-30, Orca tab-bar 구조): 이름·색·고정(이 PC 의 설정), 닫은 탭 다시 열기, ⌃Tab 최근 탭 전환.
//  터미널 탭을 닫으면 그 터미널이 끝나므로(전 기기 공통) 다시 열 수 있는 것은 파일·브라우저·채팅·모바일 화면뿐이다.
import { state, wsRuntime } from "./state.js";
import * as T from "./tiling.js";
import { icons } from "./icons.js";
import { tabKey, visitedAt, noteCurrent, currentTabKey } from "./visits.js";
import * as i18n from "./i18n/index.js";

const KEY = "cpt.tabPrefs.v1";
let prefs = {};
try { prefs = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (_) { prefs = {}; }
export const TAB_COLORS = [["없음", ""], ["파랑", "#60a5fa"], ["보라", "#a78bfa"], ["분홍", "#f472b6"], ["빨강", "#f87171"], ["주황", "#fb923c"], ["노랑", "#facc15"], ["초록", "#30D158"], ["청록", "#2dd4bf"], ["회색", "#9ca3af"]];

export function tabPref(wsId, leaf, tab) { return prefs[tabKey(wsId, leaf, tab)] || null; }
export function setTabPref(wsId, leaf, tab, patch) {
  const k = tabKey(wsId, leaf, tab);
  const next = { ...(prefs[k] || {}), ...patch, at: Date.now() };
  for (const f of ["name", "color", "pin"]) if (!next[f]) delete next[f];
  if (next.name || next.color || next.pin) prefs[k] = next; else delete prefs[k];
  const ks = Object.keys(prefs);
  if (ks.length > 400) { ks.sort((a, b) => (prefs[a].at || 0) - (prefs[b].at || 0)); for (const x of ks.slice(0, ks.length - 400)) delete prefs[x]; }
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (_) { /* noop */ }
}

// ── 닫은 탭 ──
const closed = []; // { wsId, kind, opts }
export function noteClosed(wsId, x) {
  if (!x || !T.TAB_KINDS.includes(x.kind)) return;
  const opts = x.kind === "ide" ? { openPath: x.openPath } : x.kind === "preview" ? { url: x.url }
    : x.kind === "chat" ? { threadId: x.threadId, title: x.title } : { deviceId: x.deviceId, metaName: x.metaName };
  if (!Object.values(opts).some(Boolean)) return;   // 빈 탭은 다시 열 것이 없다
  closed.push({ wsId, kind: x.kind, opts });
  if (closed.length > 30) closed.shift();
}
export function hasClosed(wsId) { return closed.some((c) => c.wsId === wsId); }
export function takeClosed(wsId) {
  for (let i = closed.length - 1; i >= 0; i--) if (closed[i].wsId === wsId) return closed.splice(i, 1)[0];
  return null;
}

// ── ⌃Tab — 누르고 있는 동안 최근 순 목록, 놓으면 이동(Orca RecentTabSwitcher) ──
let sw = null; // { el, rows, i }
function closeSwitcher(commit) {
  if (!sw) return;
  const { el, rows, i, go } = sw;
  sw = null;
  el.remove();
  if (commit && rows[i]) go(rows[i]);
}
/** deps = { surfaces(): openSurfaces(), activate(paneId,index) } — 화면 모듈을 직접 import 하면 순환이 생긴다. */
export function initTabSwitcher(deps) {
  const step = (d) => { sw.i = (sw.i + d + sw.rows.length) % sw.rows.length; paint(); };
  const paint = () => {
    [...sw.el.querySelectorAll(".tsw-row")].forEach((r, k) => { r.classList.toggle("sel", k === sw.i); if (k === sw.i) r.scrollIntoView({ block: "nearest" }); });
  };
  const open = (d) => {
    const rt = wsRuntime(state.activeWsId);
    if (!rt || !rt.layout || state.view !== "workspace") return false;
    noteCurrent();
    const cur = currentTabKey();
    const rows = deps.surfaces().map((s, n) => {
      const leaf = T.findLeaf(rt.layout, s.paneId);
      const key = tabKey(state.activeWsId, leaf, s.index >= 0 ? leaf.tabs[s.index] : null);
      return { ...s, key, n, at: key === cur ? Infinity : visitedAt(key) };
    }).sort((a, b) => b.at - a.at || a.n - b.n);
    if (rows.length < 2) return false;
    const el = document.createElement("div");
    el.className = "tsw";
    el.innerHTML = `<div class="tsw-card"><div class="tsw-h"></div><div class="tsw-l"></div></div>`;
    el.querySelector(".tsw-h").textContent = i18n.t('탭 전환');
    const IC = { ide: "code", preview: "globe", chat: "chat", emulator: "smartphone", terminal: "terminal" };
    rows.forEach((r, k) => {
      const b = document.createElement("div");
      b.className = "tsw-row";
      b.innerHTML = `<span>${(icons[IC[r.kind]] || icons.terminal)({ size: 13 })}</span><em></em>`;
      b.querySelector("em").textContent = r.label;
      b.addEventListener("mousedown", (e) => { e.preventDefault(); sw.i = k; closeSwitcher(true); });
      el.querySelector(".tsw-l").appendChild(b);
    });
    document.body.appendChild(el);
    sw = { el, rows, i: d > 0 ? 1 : rows.length - 1, go: (r) => deps.activate(r.paneId, r.index) };
    paint();
    return true;
  };
  window.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) {
      if (deps.blocked()) return;
      if (sw) step(e.shiftKey ? -1 : 1);
      else if (!open(e.shiftKey ? -1 : 1)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      return;
    }
    if (!sw) return;
    if (e.key === "Control" || e.key === "Shift") return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.key === "Escape") closeSwitcher(false);
    else if (e.key === "ArrowDown") step(1);
    else if (e.key === "ArrowUp") step(-1);
    else if (e.key === "Enter") closeSwitcher(true);
  }, true);
  window.addEventListener("keyup", (e) => { if (sw && e.key === "Control") closeSwitcher(true); }, true);
  window.addEventListener("blur", () => closeSwitcher(false));
}
