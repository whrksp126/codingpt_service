// status-bar.js — 창 맨 아래 상태바(참고 앱 StatusBarSurface 구조, 2026-11-30). 왼쪽 = 고른 PC 의 구독 사용량(에이전트별), 오른쪽 = 입력 대기·작업 중 · 포트 · PC.
//  · 사용량은 데몬 conv.usage 의 최근 값(추정하지 않는다). 모르면 칩을 그리지 않는다. 색은 상태 신호(60%↑ 주황, 80%↑ 빨강)만.
//  · 좁아지면 재서 접는다(고정 폭 기준이 아니다): 막대 → 가장 찬 창 하나 → "+N" 으로 합치기 → 오른쪽은 아이콘만.
//  · 오른쪽 클릭 = 무엇을 보일지 고르는 메뉴(이 PC 의 설정).
import { api } from "./api.js";
import * as S from "./state.js";
import { state, subscribe, activeDeviceId, pcDevices } from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import { escapeHtml } from "./chat-md.js";
import { dashboard, scopedDashboard, needsInputPerHost, openTasksDashboard, agentName } from "./tasks-view.js";
import { showPopupMenu, refreshWsMeta } from "./sidebar.js";
import { collapseChips, usageTone as tone } from "./status-density.js";
import { computerChip, stopComputer, onComputerStatus } from "./computer-settings.js";
import * as i18n from "./i18n/index.js";

const POLL_MS = 60000;
const byHost = new Map();   // host → { agents, at, err }
let el = null, busy = false, sig = "";
let pop = null;             // { el, kind }
const HIDE_KEY = "cpt.stb.hidden.v1", MODE_KEY = "cpt.stb.usageMode";
let hidden = new Set();
try { hidden = new Set(JSON.parse(localStorage.getItem(HIDE_KEY) || "[]")); } catch (_) { /* 전부 보임 */ }
let compactUsage = localStorage.getItem(MODE_KEY) === "compact";

const host = () => activeDeviceId();
const t = (s, v) => i18n.t(s, v);

export function mountStatusBar(root) {
  el = root;
  if (!el) return;
  el.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-a]");
    if (!b) return;
    const a = b.dataset.a;
    if (a === "computer-stop") return void stopComputer(host());
    if (a === "computer") return void import("./settings.js").then((m) => m.openSettingsSection("computer"));
    if (a === "float") return void import("./float-term.js").then((m) => m.toggleFloatTerm());
    if (a === "refresh") void load(true);
    else if (a === "tasks") openTasksDashboard();
    else { e.stopPropagation(); togglePop(b, a); }
  });
  el.addEventListener("contextmenu", (e) => { e.preventDefault(); closePop(); visibilityMenu(e.clientX, e.clientY); });
  onComputerStatus(() => draw());
  setInterval(() => { if (el && el.querySelector("[data-a=computer-stop]")) draw(); }, 15000);   // 조작이 멎으면 표시를 내린다
  document.addEventListener("pointerdown", (e) => { if (pop && !pop.el.contains(e.target) && !e.target.closest(".stb-btn[data-a]")) closePop(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && pop) { e.stopPropagation(); closePop(); } }, true);
  subscribe(() => updateStatusBar());
  setInterval(() => { if (!document.hidden) void load(false); }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void load(false); });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => fit()).observe(el);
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
    byHost.set(String(h), { agents: cur ? cur.agents : [], at: Date.now(), okAt: cur ? cur.okAt || cur.at : 0, err: true });
  } finally { busy = false; draw(true); }
}

export function updateStatusBar() {
  if (!el) return;
  const h = host();
  const v = h != null ? byHost.get(String(h)) : null;
  if (h != null && (!v || Date.now() - v.at > POLL_MS) && state.authed !== false) void load(false);
  draw(false);
}

const maxPct = (a) => Math.max(0, ...(a.limits || []).map((l) => l.pct));
const show = (id) => !hidden.has(id);
function usageAgents() {
  const v = byHost.get(String(host()));
  return ((v && v.agents) || []).filter((a) => show("u:" + a.agent) && (a.limits || []).length);
}
/** 고른 PC 의 워크스페이스에서 열린 포트 — [{ w, ports }]. */
function portGroups() {
  return S.workspacesForDevice(host()).map((w) => ({ w, ports: (S.wsRuntime(w.id)?.ports || []) })).filter((g) => g.ports.length);
}

function draw(force) {
  if (!el) return;
  const h = host();
  const v = h != null ? byHost.get(String(h)) : null;
  let counts = { needs_input: 0, working: 0 };
  try { const d = scopedDashboard(dashboard()); counts = (d && d.counts) || counts; } catch (_) { /* 현황 모델 준비 전 */ }
  const devs = pcDevices() || [];
  const dev = devs.find((d) => String(d.id) === String(h));
  const on = devs.filter((d) => d.online !== false).length;
  const nPorts = portGroups().reduce((n, g) => n + g.ports.length, 0);
  const agents = usageAgents();
  const next = JSON.stringify([computerChip(h), h, agents, v && v.err, busy, counts.needs_input, counts.working, dev && dev.name, devs.map((d) => [d.id, d.name, d.online]), nPorts, [...hidden], i18n.getLang?.()]);
  if (!force && next === sig) return;
  sig = next;
  const chips = agents.map((a) => {
    const top = maxPct(a);
    const wins = a.limits.map((l) => `<span class="stb-win${l.pct === top ? " top" : ""}"><span class="stb-lab">${escapeHtml(t(l.label))}</span><span class="stb-meter"><i class="${tone(l.pct)}" style="width:${Math.max(0, Math.min(100, l.pct))}%"></i></span><span class="stb-pct ${tone(l.pct)}">${Math.round(l.pct)}%</span></span>`);
    return `<span class="stb-chip" data-agent="${escapeHtml(a.agent)}" data-pct="${top}">${agentMarkHtml(a.agent, { size: 13 }) || ""}${wins.join("")}</span>`;
  }).join("");
  const anyUsage = !!(v && v.agents.length);
  el.innerHTML = `
    <div class="stb-left">
      ${chips ? `<button type="button" class="stb-btn stb-usage" data-a="usage" title="${escapeHtml(t('사용량'))}">${chips}<span class="stb-more" hidden></span></button>` : anyUsage ? "" : `<span class="stb-none">${escapeHtml(t('사용량은 에이전트가 한 번 일하면 표시돼요'))}</span>`}
      ${v && v.err && chips ? `<span class="stb-stale" title="${escapeHtml(t('새로 읽지 못해 마지막 값을 보여요'))}">${icons.alert ? icons.alert({ size: 11 }) : "!"}</span>` : ""}
      ${chips ? `<button type="button" class="stb-btn stb-ref${busy ? " spin" : ""}" data-a="refresh" title="${escapeHtml(t('사용량 새로고침'))}">${icons.refresh({ size: 11 })}</button>` : ""}
    </div>
    <div class="stb-right">
      ${computerChip(h)}
      ${counts.needs_input ? `<button type="button" class="stb-btn" data-a="tasks" title="${escapeHtml(t('입력 대기 {n}', { n: counts.needs_input }))}"><span class="stb-dot"></span><span class="stb-tx">${escapeHtml(t('입력 대기'))}</span><b>${counts.needs_input}</b></button>` : ""}
      ${counts.working ? `<button type="button" class="stb-btn" data-a="tasks" title="${escapeHtml(t('작업 중 {n}', { n: counts.working }))}">${icons.terminal({ size: 12 })}<span class="stb-tx">${escapeHtml(t('작업 중'))}</span><b>${counts.working}</b></button>` : ""}
      <button type="button" class="stb-btn" data-a="float" title="${escapeHtml(t('플로팅 터미널'))}">${icons.terminal({ size: 12 })}</button>
      ${show("ports") ? `<button type="button" class="stb-btn" data-a="ports" title="${escapeHtml(t('열린 포트 {n}개', { n: nPorts }))}">${icons.globe({ size: 12 })}<span class="stb-tx">${escapeHtml(t('포트'))}</span>${nPorts ? `<b>${nPorts}</b>` : ""}</button>` : ""}
      ${show("pcs") && devs.length ? `<button type="button" class="stb-btn" data-a="pcs" title="${escapeHtml(t('PC {a}대 중 {n}대 켜짐', { a: devs.length, n: on }))}">${icons.monitor({ size: 12 })}<span class="stb-tx stb-dev">${escapeHtml(dev ? dev.name || t('PC') : t('PC'))}</span>${devs.length > 1 ? `<b>${on}/${devs.length}</b>` : ""}</button>` : ""}
    </div>`;
  fit();
  if (pop) fillPop();
}

/** 접힘 단계 — 0 전부 · 1 막대 빼기 · 2 가장 찬 창만 · 3 칩을 +N 으로 · 4 오른쪽은 아이콘만. 실제 폭을 재서 처음으로 들어가는 단계를 쓴다. */
function fit() {
  if (!el || !el.clientWidth) return;
  const left = el.querySelector(".stb-left"), right = el.querySelector(".stb-right");
  if (!left || !right) return;
  const chips = [...el.querySelectorAll(".stb-chip")];
  const more = el.querySelector(".stb-more");
  const cs = getComputedStyle(el);
  const avail = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  el.classList.add("measuring");
  const natural = () => left.scrollWidth + right.scrollWidth + 16;
  const reset = () => { chips.forEach((c) => { c.hidden = false; }); if (more) { more.hidden = true; more.textContent = ""; more.className = "stb-more"; } };
  for (let lv = 0; lv <= 4; lv++) {
    el.dataset.lv = String(lv);
    reset();
    if (natural() <= avail + 1) break;
    if (lv >= 3 && chips.length && more) {
      more.hidden = false; more.textContent = "+" + chips.length;
      const over = natural() - avail - 1;
      const list = chips.map((c) => ({ id: c.dataset.agent, pct: Number(c.dataset.pct), w: c.offsetWidth + 14 }));
      const drop = collapseChips(list, over);
      chips.forEach((c) => { c.hidden = drop.includes(c.dataset.agent); });
      const gone = list.filter((x) => drop.includes(x.id));
      more.hidden = !gone.length;
      if (gone.length) {
        more.textContent = "+" + gone.length;
        more.className = "stb-more " + tone(Math.max(...gone.map((x) => x.pct)));
        more.title = t('그 밖에') + ": " + gone.map((x) => `${agentName(x.id)} ${Math.round(x.pct)}%`).join(", ");
      }
      if (natural() <= avail + 1) break;
    }
  }
  el.classList.remove("measuring");
}

function visibilityMenu(x, y) {
  const flip = (id) => { if (hidden.has(id)) hidden.delete(id); else hidden.add(id); try { localStorage.setItem(HIDE_KEY, JSON.stringify([...hidden])); } catch (_) { /* noop */ } draw(true); visibilityMenu(x, y); };
  const v = byHost.get(String(host()));
  showPopupMenu(x, y, [
    ...((v && v.agents) || []).map((a) => ({ type: "check", on: show("u:" + a.agent), label: t('{name} 사용량', { name: agentName(a.agent) }), onClick: () => flip("u:" + a.agent) })),
    { type: "sep" },
    { type: "check", on: show("ports"), label: t('포트'), onClick: () => flip("ports") },
    { type: "check", on: show("pcs"), label: t('PC'), onClick: () => flip("pcs") },
  ]);
}

// ── 팝오버 ──
function closePop() { if (pop) { pop.el.remove(); pop = null; } }
function togglePop(anchor, kind) {
  const same = pop && pop.kind === kind;
  closePop();
  if (same) return;
  const p = document.createElement("div");
  p.className = "stb-pop stb-pop-" + kind;
  p.setAttribute("role", "dialog");
  document.body.appendChild(p);
  pop = { el: p, kind, anchor: anchor.dataset.a };
  p.addEventListener("click", onPop);
  fillPop();
  if (kind === "ports") void refreshWsMeta().catch(() => {});
}
function place() {
  const a = el.querySelector(`button[data-a="${pop.anchor}"]`);
  if (!a) { closePop(); return; }
  const r = a.getBoundingClientRect();
  const w = pop.el.offsetWidth;
  pop.el.style.left = Math.max(8, Math.min(pop.kind === "usage" ? r.left : r.right - w, window.innerWidth - w - 8)) + "px";
}
function resetText(sec) {
  if (!sec) return "";
  const m = Math.max(0, Math.round((sec * 1000 - Date.now()) / 60000));
  const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  const left = d ? t('{d}일 {h}시간', { d, h: hh }) : hh ? t('{h}시간 {m}분', { h: hh, m: mm }) : t('{m}분', { m: mm });
  return t('{t} 뒤 초기화', { t: left });
}
function updatedText(at) {
  const m = Math.floor((Date.now() - at) / 60000);
  return m < 1 ? t('방금 갱신') : m < 60 ? t('{n}분 전 갱신', { n: m }) : t('{n}시간 전 갱신', { n: Math.floor(m / 60) });
}
const meter = (l) => `<span class="stb-meter big"><i class="${tone(l.pct)}" style="width:${Math.max(0, Math.min(100, l.pct))}%"></i></span>`;
function fillPop() {
  if (!pop) return;
  if (pop.kind === "usage") {
    const v = byHost.get(String(host()));
    const list = usageAgents().slice().sort((a, b) => maxPct(b) - maxPct(a));
    if (!list.length) { closePop(); return; }
    pop.el.innerHTML = `<div class="stb-pop-h"><b>${escapeHtml(t('사용량'))}</b><span>${escapeHtml((pcDevices().find((d) => String(d.id) === String(host())) || {}).name || "")}</span>` +
      `<span class="stb-seg"><button type="button" data-p="detail" class="${compactUsage ? "" : "on"}">${escapeHtml(t('자세히'))}</button><button type="button" data-p="compact" class="${compactUsage ? "on" : ""}">${escapeHtml(t('간단히'))}</button></span></div>` +
      (v && v.err ? `<div class="stb-err">${escapeHtml(t('새로 읽지 못해 마지막 값을 보여요'))}</div>` : "") +
      list.map((a) => {
        const top = a.limits.find((l) => l.pct === maxPct(a)) || a.limits[0];
        const head = `<div class="stb-card-h">${agentMarkHtml(a.agent, { size: 14 }) || ""}<b>${escapeHtml(agentName(a.agent))}</b><span class="stb-upd">${a.at ? escapeHtml(updatedText(a.at)) : ""}</span></div>`;
        if (compactUsage) return `<div class="stb-card one">${head}<span class="stb-lab">${escapeHtml(t(top.label))}</span><span class="stb-pct ${tone(top.pct)}">${Math.round(top.pct)}%</span></div>`;
        return `<div class="stb-card">${head}${a.limits.map((l) => `<div class="stb-row"><span>${escapeHtml(t(l.label))}</span>${meter(l)}<span class="stb-pct ${tone(l.pct)}">${Math.round(l.pct)}%</span></div><div class="stb-reset">${escapeHtml(resetText(l.resetsAt))}</div>`).join("")}</div>`;
      }).join("");
  } else if (pop.kind === "ports") {
    const gs = portGroups();
    const n = gs.reduce((k, g) => k + g.ports.length, 0);
    pop.el.innerHTML = `<div class="stb-pop-h">${icons.globe({ size: 14 })}<b>${escapeHtml(t('포트'))}</b><span>${escapeHtml(t('워크스페이스 {w} · 포트 {n}', { w: gs.length, n }))}</span></div><div class="stb-scroll">` +
      (gs.length ? gs.map((g) => `<div class="stb-grp">${escapeHtml(S.wsDisplayName(g.w))}</div>` + g.ports.map((p) => `<button type="button" class="stb-li" data-port="${escapeHtml(String(p))}" data-ws="${escapeHtml(String(g.w.id))}"><span class="stb-port">:${escapeHtml(String(p))}</span><em>${escapeHtml(t('브라우저로 열기'))}</em></button>`).join("")).join("")
        : `<div class="stb-mt">${escapeHtml(t('워크스페이스에서 열린 포트가 없어요'))}</div>`) + "</div>";
  } else if (pop.kind === "pcs") {
    let needs = {};
    try { needs = needsInputPerHost(dashboard()); } catch (_) { /* 준비 전 */ }
    const devs = pcDevices().slice().sort((a, b) => Number(a.online === false) - Number(b.online === false));
    pop.el.innerHTML = `<div class="stb-pop-h">${icons.monitor({ size: 14 })}<b>${escapeHtml(t('내 PC'))}</b></div><div class="stb-scroll">` +
      devs.map((d) => `<button type="button" class="stb-li${String(d.id) === String(host()) ? " cur" : ""}${d.online === false ? " off" : ""}" data-dev="${escapeHtml(String(d.id))}"><i class="stb-on${d.online === false ? "" : " on"}"></i><span>${escapeHtml(d.name || t('PC'))}</span>${needs[d.id] ? `<b class="stb-need">${needs[d.id]}</b>` : ""}<em>${escapeHtml(d.online === false ? t('꺼짐') : t('워크스페이스 {n}', { n: S.workspacesForDevice(d.id).length }))}</em></button>`).join("") +
      `</div><button type="button" class="stb-li stb-foot" data-manage="1">${escapeHtml(t('기기 관리'))}</button>`;
  }
  if (pop) place();
}
function onPop(e) {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.p) { compactUsage = b.dataset.p === "compact"; try { localStorage.setItem(MODE_KEY, b.dataset.p); } catch (_) { /* noop */ } fillPop(); return; }
  if (b.dataset.dev) { closePop(); S.setActiveDevice(pcDevices().find((d) => String(d.id) === b.dataset.dev)?.id ?? b.dataset.dev); return; }
  if (b.dataset.manage) { closePop(); import("./settings.js").then((m) => m.openAccountSection()).catch(() => S.setView("settings")); return; }
  if (b.dataset.port) {
    const ws = state.workspaces.find((w) => String(w.id) === b.dataset.ws);
    const port = b.dataset.port;
    closePop();
    if (!ws) return;
    S.setActive(ws.id);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (state.activeWsId !== ws.id) return;
      Promise.all([import("./workspace-view.js"), import("./ports.js")]).then(([wv, m]) => wv.openUrlSmart(m.portUrl(port))).catch(() => {});
    }));
  }
}
