// status-bar.js — 창 맨 아래 상태바(2026-11-30, Orca StatusBarSurface 구조). 왼쪽 = 고른 PC 의 구독 사용량(에이전트별), 오른쪽 = 입력 대기·작업 중.
//  사용량은 데몬 conv.usage 의 최근 값(추정하지 않는다). 모르면 칩을 그리지 않는다. 색은 상태 신호(75%↑ 주황, 90%↑ 빨강)만.
import { api } from "./api.js";
import { state, subscribe, activeDeviceId, pcDevices } from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import { escapeHtml } from "./chat-md.js";
import { dashboard, scopedDashboard, openTasksDashboard, agentName } from "./tasks-view.js";
import * as i18n from "./i18n/index.js";

const POLL_MS = 60000;
const byHost = new Map();   // host → { agents, at, err }
let el = null, busy = false, popEl = null, sig = "";

const host = () => activeDeviceId();
const tone = (p) => (p >= 90 ? "err" : p >= 75 ? "warn" : "");

export function mountStatusBar(root) {
  el = root;
  if (!el) return;
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-a]");
    if (!b) return;
    if (b.dataset.a === "usage") { e.stopPropagation(); togglePop(b); }
    else if (b.dataset.a === "refresh") void load(true);
    else if (b.dataset.a === "tasks") openTasksDashboard();
  });
  document.addEventListener("pointerdown", (e) => { if (popEl && !popEl.contains(e.target) && !e.target.closest('[data-a="usage"]')) closePop(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && popEl) closePop(); });
  subscribe(() => updateStatusBar());
  setInterval(() => { if (!document.hidden) void load(false); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void load(false); });
  updateStatusBar();
}

async function load(manual) {
  const h = host();
  if (h == null || busy || !el) return;
  busy = true;
  if (manual) draw(true);
  try {
    const r = await api.convUsage(h);
    // 다른 back RPC 처럼 봉투(success/data)로 올 수 있다
    const d = r && r.data && typeof r.data === "object" ? r.data : r;
    if (r && r.success === false) throw new Error(r.message || "usage");
    byHost.set(String(h), { agents: Array.isArray(d && d.agents) ? d.agents : [], at: Date.now() });
  } catch (_) {
    const cur = byHost.get(String(h));
    byHost.set(String(h), { agents: cur ? cur.agents : [], at: Date.now(), err: true });
  } finally { busy = false; draw(true); }
}

export function updateStatusBar() {
  if (!el) return;
  const h = host();
  const v = h != null ? byHost.get(String(h)) : null;
  if (h != null && (!v || Date.now() - v.at > POLL_MS) && state.authed !== false) void load(false);
  draw(false);
}

function draw(force) {
  if (!el) return;
  const h = host();
  const v = h != null ? byHost.get(String(h)) : null;
  let counts = { needs_input: 0, working: 0 };
  try { const d = scopedDashboard(dashboard()); counts = (d && d.counts) || counts; } catch (_) { /* 현황 모델 준비 전 */ }
  const dev = (pcDevices() || []).find((d) => String(d.id) === String(h));
  const next = JSON.stringify([h, v && v.agents, v && v.err, busy, counts.needs_input, counts.working, dev && dev.name, i18n.t('사용량')]);
  if (!force && next === sig) return;
  sig = next;
  const chips = ((v && v.agents) || []).map((a) => `<span class="stb-chip">${agentMarkHtml(a.agent, { size: 12 }) || ""}${a.limits.map((l) =>
    `<span class="stb-win"><span class="stb-lab">${escapeHtml(i18n.t(l.label))}</span><span class="stb-meter"><i class="${tone(l.pct)}" style="width:${Math.max(0, Math.min(100, l.pct))}%"></i></span><span class="stb-pct ${tone(l.pct)}">${Math.round(l.pct)}%</span></span>`).join("")}</span>`).join("");
  el.innerHTML = `
    <div class="stb-left">
      ${chips ? `<button type="button" class="stb-btn stb-usage" data-a="usage" title="${escapeHtml(i18n.t('사용량'))}">${chips}</button>` : `<span class="stb-none">${escapeHtml(i18n.t('사용량은 에이전트가 한 번 일하면 표시돼요'))}</span>`}
      <button type="button" class="stb-btn stb-ref${busy ? " spin" : ""}" data-a="refresh" title="${escapeHtml(i18n.t('새로고침'))}">${icons.refresh({ size: 12 })}</button>
    </div>
    <div class="stb-right">
      ${counts.needs_input ? `<button type="button" class="stb-btn" data-a="tasks"><span class="stb-dot"></span>${escapeHtml(i18n.t('입력 대기 {n}', { n: counts.needs_input }))}</button>` : ""}
      ${counts.working ? `<button type="button" class="stb-btn" data-a="tasks">${escapeHtml(i18n.t('작업 중 {n}', { n: counts.working }))}</button>` : ""}
      ${dev ? `<span class="stb-dev">${escapeHtml(dev.name || "")}</span>` : ""}
    </div>`;
  if (popEl) fillPop();
}

function closePop() { if (popEl) { popEl.remove(); popEl = null; } }
function togglePop(anchor) {
  if (popEl) { closePop(); return; }
  popEl = document.createElement("div");
  popEl.className = "stb-pop";
  popEl.style.left = `${Math.max(8, anchor.getBoundingClientRect().left)}px`;
  document.body.appendChild(popEl);
  fillPop();
}
function resetText(sec) {
  if (!sec) return "";
  const m = Math.max(0, Math.round((sec * 1000 - Date.now()) / 60000));
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  const left = d ? i18n.t('{d}일 {h}시간', { d, h: hh }) : hh ? i18n.t('{h}시간 {m}분', { h: hh, m: mm }) : i18n.t('{m}분', { m: mm });
  return i18n.t('{t} 뒤 초기화', { t: left });
}
function fillPop() {
  const v = byHost.get(String(host()));
  const list = (v && v.agents) || [];
  if (!list.length) { closePop(); return; }
  popEl.innerHTML = list.map((a) => `<div class="stb-card"><div class="stb-card-h">${agentMarkHtml(a.agent, { size: 14 }) || ""}<b>${escapeHtml(agentName(a.agent))}</b></div>${a.limits.map((l) =>
    `<div class="stb-row"><span>${escapeHtml(i18n.t(l.label))}</span><span class="stb-meter big"><i class="${tone(l.pct)}" style="width:${Math.max(0, Math.min(100, l.pct))}%"></i></span><span class="stb-pct">${Math.round(l.pct)}%</span></div><div class="stb-reset">${escapeHtml(resetText(l.resetsAt))}</div>`).join("")}</div>`).join("");
}
