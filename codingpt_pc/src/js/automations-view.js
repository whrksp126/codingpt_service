// automations-view.js — 자동화 장소(state.view === "automations"). 참고 앱 AutomationsPage 구조: 위 탭(자동화/실행 기록) · 표 · 상세 · 실행 상세 · 편집 대화상자.
//  정본은 고른 PC 의 데몬(auto.*). automations.changed 와 30초 폴링으로 맞춘다.
import { brandOf, localModelShort, isLocalModelId } from "./local-llm-model.js";
import { state } from "./state.js";
import * as S from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import * as i18n from "./i18n/index.js";
import { autoRpc, hostHasAuto, hostHasComputer } from "./automations-api.js";
import { loadAgents } from "./agents-view.js";
import { agentsRemote, isLocalHostId } from "./tasks-api.js";
import { computerOf } from "./computer-settings.js";
import { toast, openRunTerminal, openTasksDashboard, agentName } from "./tasks-view.js";
import { attachInputUndo } from "./undo-history.js";
import { showPopupMenu, confirmDialog } from "./sidebar.js";
import { isSeatOrWorktree } from "./issues-autosave.js";
import * as M from "./auto-model.js";

const t = (s, v) => i18n.t(s, v);
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const host = () => Number(S.activeDeviceId());
const when = (ms) => M.whenText(ms, Date.now(), i18n.getLang());
const data = new Map();     // host → { items, paused, tz, error, at, loading }
let el = null; let tab = "list"; let selId = null; let runId = null; let query = ""; let sort = "next";
let flt = { status: "", last: "", agent: "" }; let rq = ""; let rst = "all"; let kbKey = null;   // 목록 필터 · 실행 기록 검색/상태 · 키보드 선택
let runs = []; let detail = null; let runFull = null; let timer = null; let editor = null;

const chip = (s) => `<span class="au-st ${s.tone}"><i></i>${esc(t(s.text))}</span>`;
export const automationsCount = (h) => ((data.get(Number(h)) || {}).items || []).filter((a) => a.live || (a.lastRun && a.lastRun.needsInput)).length;

async function call(method, params, okMsg) {
  try { const r = await autoRpc(method, params || {}, host()); if (okMsg) toast(t(okMsg)); return r; } catch (e) { toast(t(M.autoErr(e))); return null; }
}
export async function refreshAutomations(h = host()) {
  if (!Number.isFinite(h) || h <= 0) return;
  const cur = data.get(h) || { items: [], at: 0 };
  if (cur.loading) { cur.again = true; return; }
  cur.loading = true; data.set(h, cur);
  if (hostHasAuto(h) === false) data.set(h, { ...cur, items: [], error: "AUTO_DISABLED", loading: false, at: Date.now() });
  else {
    try { const r = await autoRpc("auto.list", {}, h); data.set(h, { items: r.items || [], paused: !!r.paused, tz: r.tz, error: null, loading: false, at: Date.now() }); } catch (e) {
      data.set(h, { ...cur, error: /BAD_PARAMS|UNKNOWN/.test(e.code || "") ? "AUTO_DISABLED" : e.code || "ERROR", msg: e.message, loading: false, at: Date.now() });
    }
  }
  if (cur.again) { cur.again = false; return refreshAutomations(h); }
  if (state.view === "automations" && h === host()) { await loadSide(); draw(); }
  S.emit();
}
async function loadSide() {
  try {
    if (tab === "runs" && !selId) runs = (await autoRpc("auto.runs", { limit: 100 }, host())).runs || [];
    if (selId) { const r = await autoRpc("auto.get", { id: selId }, host()); detail = r; }
    if (runId) runFull = (await autoRpc("auto.run", { runId }, host())).run;
  } catch (e) { if (e.code === "NOT_FOUND") { if (runId) { runId = null; runFull = null; } else { selId = null; detail = null; } } }
}
let chTimer = null;
export function onAutomationsChanged(p) {
  const h = p && p.host != null ? Number(p.host) : host();
  clearTimeout(chTimer); chTimer = setTimeout(() => void refreshAutomations(h), 300);
}
export function openAutomations(o = {}) {
  if (o.host != null && String(o.host) !== String(S.activeDeviceId())) S.setActiveDevice(o.host);
  if (el) el.dataset.host = String(host());
  if (o.id) { selId = o.id; runId = null; detail = null; tab = "list"; }
  S.setView("automations");
  void refreshAutomations();
  if (!timer) timer = setInterval(() => { if (state.view === "automations" && !document.hidden) void refreshAutomations(); }, 30000);
  setTimeout(() => el?.focus?.(), 30);
}
export function closeAutomations() { S.setView("workspace"); }

export function mountAutomationsView(c) {
  el = c; el.className = "issues-view tasks-view au-view"; el.tabIndex = 0;
  attachInputUndo(el);
  el.addEventListener("keydown", (e) => {
    if (onKbd(e)) return;
    if (e.key !== "Escape" || editor) return;
    if (runId) go({ run: null }); else if (selId) go({ id: null }); else closeAutomations();
  });
  el.addEventListener("click", onClick);
  el.addEventListener("contextmenu", (e) => { const r = e.target.closest("[data-auto]"); if (r) { e.preventDefault(); menu(r.dataset.auto, e.clientX, e.clientY); } });
  el.addEventListener("input", (e) => {
    if (e.target.classList.contains("au-q")) { query = e.target.value; drawBody(); }
    if (e.target.classList.contains("au-rq")) { rq = e.target.value; drawBody(); }
  });
  el.addEventListener("change", (e) => { if (e.target.classList.contains("au-rst")) { rst = e.target.value; drawBody(); } });
}
export function updateAutomationsView() {
  if (!el) return;
  const on = state.view === "automations";
  el.hidden = !on;
  if (!on) { if (editor) editor(); return; }
  const d = data.get(host());
  if (el.dataset.host !== String(host())) { if (el.dataset.host) { selId = null; runId = null; detail = null; } el.dataset.host = String(host()); }
  if (!d || (!d.loading && Date.now() - d.at > 30000)) void refreshAutomations();
  draw();
}
async function go(o) {
  if ("tab" in o) { tab = o.tab; selId = null; runId = null; }
  if ("id" in o) { selId = o.id; detail = null; runId = null; runFull = null; }
  if ("run" in o) { runId = o.run; runFull = null; }
  draw(); await loadSide(); draw();
}
let sig = "";
function draw() {
  if (!el || el.hidden) return;
  const d = data.get(host()) || { items: [] };
  const a = selId ? d.items.find((x) => x.id === selId) || (detail && detail.automation) : null;
  const s = JSON.stringify([tab, selId, runId, a && a.name, d.paused, state.sidebarCollapsed, i18n.getLang(), flt]);
  if (s !== sig || !el.querySelector(".tv-top")) {
    sig = s;
    const crumbs = selId || runId
      ? `<button class="au-crumb" data-act="home">${esc(t("자동화"))}</button>${icons.chevronRight({ size: 12 })}${runId && a ? `<button class="au-crumb" data-act="back">${esc(a.name)}</button>${icons.chevronRight({ size: 12 })}` : ""}<span class="tv-title">${esc(runId ? t("실행") : a ? a.name : "")}</span>`
      : `<span class="tv-title">${esc(t("자동화"))}</span><span class="au-tabs"><button class="au-tab${tab === "list" ? " on" : ""}" data-tab="list">${esc(t("목록"))}</button><button class="au-tab${tab === "runs" ? " on" : ""}" data-tab="runs">${esc(t("실행 기록"))}</button></span>`;
    el.innerHTML = `<div class="tv-top">${crumbs}<span class="is-grow"></span>` +
      (selId || runId || tab !== "list" ? "" : `<span class="is-qwrap">${icons.search({ size: 13 })}<input class="tk-input is-q au-q" placeholder="${esc(t("검색"))}" value="${esc(query)}"></span>` +
        `<button class="tv-btn ghost au-fbtn" data-act="filter">${icons.listFilter({ size: 13 })}${esc(t("필터"))}${M.filterCount(flt) ? `<b>${M.filterCount(flt)}</b>` : ""}</button>`) +
      `<button class="ic-btn tv-ic" data-act="pauseAll" title="${esc(t(d.paused ? "모두 다시 시작" : "모두 멈추기"))}">${d.paused ? icons.play({ size: 14 }) : icons.pause({ size: 14 })}</button>` +
      `<button class="ic-btn tv-ic" data-act="refresh" title="${esc(t("새로고침"))}">${icons.refresh({ size: 14 })}</button>` +
      `<button class="ic-btn tv-ic" data-act="new" title="${esc(t("새 자동화"))}">${icons.plus({ size: 15 })}</button></div><div class="is-warn" hidden></div><div class="is-body au-body"></div>`;
    if (state.sidebarCollapsed) {
      const top = el.querySelector(".tv-top");
      import("./sidebar.js").then((m) => { if (!top.isConnected || top.querySelector(".mt-ctl")) return; const c = document.createElement("span"); c.className = "mt-ctl"; c.append(m.buildTopControls(false)); top.prepend(c); }).catch(() => {});
    }
  }
  drawBody();
}
function drawBody() {
  const body = el.querySelector(".au-body"); if (!body) return;
  const d = data.get(host()) || { items: [], loading: true };
  const warn = el.querySelector(".is-warn");
  warn.hidden = !d.error && !d.paused;
  warn.textContent = d.error ? t(M.autoErr({ code: d.error, message: d.msg })) : d.paused ? t("모든 자동화가 멈춰 있어요. 다시 시작하기 전에는 예약 실행이 돌지 않아요.") : "";
  const top = body.scrollTop;
  if (runId) body.innerHTML = runHtml();
  else if (selId) body.innerHTML = detailHtml(d);
  else if (tab === "runs") { drawRuns(body); markKb(); return; }
  else body.innerHTML = pillsHtml() + listHtml(d);
  body.scrollTop = top;
  markKb();
}
// ── 목록 필터(참고 앱 AutomationListFilterMenu + 필터 알약) ──
const FLT_TEXT = { status: "상태", last: "마지막 실행", agent: "에이전트" };
const fltValText = (k, v) => k === "agent" ? (agentName(v) || v) : t((M.AUTO_FILTERS[k].find(([x]) => x === v) || [, v])[1]);
function pillsHtml() {
  const on = Object.keys(FLT_TEXT).filter((k) => flt[k]);
  if (!on.length) return "";
  return `<div class="au-pills">${on.map((k) => `<span class="au-pill"><span>${esc(t(FLT_TEXT[k]))}</span><b>${esc(fltValText(k, flt[k]))}</b><button class="ic-btn" data-unf="${k}" title="${esc(t("필터 지우기"))}">${icons.x({ size: 11 })}</button></span>`).join("")}` +
    `<button class="tv-btn ghost au-pclear" data-unf="*">${esc(t("모두 지우기"))}</button></div>`;
}
function filterMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const agents = [...new Set(((data.get(host()) || {}).items || []).map((a) => brandOf(a.agent, a.model)))];
  const blank = `<span style="display:inline-block;width:15px"></span>`;
  const items = [];
  const group = (k, list) => {
    if (items.length) items.push({ type: "sep" });
    for (const [v, n] of list) items.push({ icon: flt[k] === v ? icons.check({ size: 15 }) : blank, label: `${t(FLT_TEXT[k])} · ${n}`, onClick: () => { flt = { ...flt, [k]: flt[k] === v ? "" : v }; draw(); } });
  };
  group("status", M.AUTO_FILTERS.status.map(([v, n]) => [v, t(n)]));
  group("last", M.AUTO_FILTERS.last.map(([v, n]) => [v, t(n)]));
  if (agents.length > 1) group("agent", agents.map((v) => [v, agentName(v) || v]));
  showPopupMenu(r.left, r.bottom + 4, items);
}
// ── 실행 기록 대시보드(참고 앱 AutomationRunsDashboard: 요약 카드 4장 · 검색 · 상태 필터 · 표) ──
function drawRuns(body) {
  const c = M.runCounts(runs, Date.now());
  const card = (l, v) => `<div class="au-card"><span class="au-cap">${esc(t(l))}</span><b>${v}</b></div>`;
  const cards = card("성공 · 24시간", c.ok24) + card("실패 · 24시간", c.fail24) + card("성공 · 7일", c.ok7) + card("실패 · 7일", c.fail7);
  const list = M.filterRuns(runs, { status: rst, q: rq });
  const table = !runs.length ? runsHtml([], true) : list.length ? runsHtml(list, true) : `<div class="tv-detail-empty">${esc(t("조건에 맞는 실행이 없어요"))}</div>`;
  if (!body.querySelector(".au-rdash")) {
    body.innerHTML = `<div class="au-rdash"><div class="au-cards"></div><div class="au-rbar"><span class="is-qwrap">${icons.search({ size: 13 })}<input class="tk-input is-q au-rq" placeholder="${esc(t("실행 검색"))}" value="${esc(rq)}"></span>` +
      `<select class="tk-input is-sel au-rst">${M.RUN_FILTERS.map(([v, n]) => `<option value="${v}"${v === rst ? " selected" : ""}>${esc(t(n))}</option>`).join("")}</select></div><div class="au-rlist"></div></div>`;
  }
  body.querySelector(".au-cards").innerHTML = cards;
  body.querySelector(".au-rlist").innerHTML = table;
}
// ── 키보드(참고 앱 automation-list-keyboard-navigation): ↑↓ 로 옮기고 Enter 로 연다 ──
const kbRows = () => [...(el?.querySelectorAll(".au-body .au-row[data-auto], .au-body .au-row[data-run]") || [])];
const keyOf = (r) => r.dataset.run || r.dataset.auto;
function markKb() { for (const r of kbRows()) r.classList.toggle("kb", !!kbKey && keyOf(r) === kbKey); }
function onKbd(e) {
  if (editor || e.isComposing || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName || "")) return false;
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return false;
  const rows = kbRows(); if (!rows.length) return false;
  let i = rows.findIndex((r) => keyOf(r) === kbKey);
  if (e.key === "Enter") { if (i < 0) return false; e.preventDefault(); rows[i].click(); return true; }
  e.preventDefault();
  i = i < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
  kbKey = keyOf(rows[i]); markKb(); rows[i].scrollIntoView({ block: "nearest" });
  return true;
}
function listHtml(d) {
  if (d.error && !d.items.length) return "";
  if (!d.items.length) {
    if (!d.at) return `<div class="tv-detail-empty">${esc(t("불러오는 중…"))}</div>`;
    return `<div class="au-tpls"><div class="au-tpls-h">${esc(t("템플릿으로 시작"))}</div>` + M.TEMPLATES.map((x) => `<button class="au-tpl" data-tpl="${x.id}"><span class="au-cap">${esc(t(x.category))}</span><b>${esc(t(x.label))}</b><span>${esc(t(x.desc))}</span></button>`).join("") +
      `<button class="tv-btn au-addnew" data-act="new">${icons.plus({ size: 14 })}${esc(t("새로 만들기"))}</button></div>`;
  }
  const list = M.sortAutos(M.filterAutos(d.items, flt), { field: sort, q: query });
  const th = (k, n) => `<span${k ? ` class="au-sort" data-sort="${k}"` : ""}>${esc(t(n))}${k && sort === k ? " ↓" : ""}</span>`;
  return `<div class="au-tbl"><div class="au-grid au-head">${th("name", "이름")}${th("", "일정")}${th("", "워크스페이스")}${th("next", "다음 실행")}${th("last", "마지막 실행")}${th("", "상태")}${th("", "에이전트")}<span></span></div>` +
    list.map((a) => `<div class="au-grid au-row${a.enabled ? "" : " off"}" data-auto="${a.id}"><span class="au-name">${esc(a.name)}${a.createdBy && a.createdBy.kind === "agent" ? `<em title="${esc(t("에이전트가 만들었어요"))}">${icons.bot({ size: 11 })}</em>` : ""}</span><span>${esc(M.scheduleText(a.schedule.cron, t))}</span><span>${esc(a.workspaceName)}</span>` +
      `<span>${a.enabled && !d.paused ? esc(when(a.nextRunAt)) : "—"}</span><span>${a.lastRun ? esc(when(a.lastRun.startedAt)) : "—"}</span><span>${chip(M.autoState(a, d.paused))}</span><span class="au-ag">${agentMarkHtml(brandOf(a.agent, a.model), { size: 14 }) || esc(a.agent)}</span>` +
      `<button class="ic-btn" data-more="${a.id}" title="${esc(t("더 보기"))}">${icons.dots({ size: 14 })}</button></div>`).join("") + `</div>` + (list.length ? "" : `<div class="tv-detail-empty">${esc(t("찾는 자동화가 없어요"))}${M.filterCount(flt) ? `<div><button class="tv-btn ghost" data-unf="*">${esc(t("필터 지우기"))}</button></div>` : ""}</div>`);
}
function runsHtml(list, named) {
  if (!list.length) return `<div class="tv-detail-empty">${esc(t("아직 실행한 적이 없어요"))}</div>`;
  return `<div class="au-tbl"><div class="au-rgrid au-head">${named ? `<span>${esc(t("자동화"))}</span>` : ""}<span>${esc(t("시작"))}</span><span>${esc(t("상태"))}</span><span>${esc(t("내용"))}</span><span></span></div>` +
    list.map((r) => `<div class="au-rgrid au-row" data-run="${r.id}" data-of="${r.automationId}">${named ? `<span class="au-name">${esc(r.name)}</span>` : ""}<span>${esc(when(r.startedAt))}${r.trigger === "manual" ? ` · ${esc(t("직접"))}` : ""}</span><span>${chip(M.runState(r))}</span><span class="au-dim">${esc(t(M.runReason(r)))}</span>` +
      `<span class="au-ract">${r.tid != null ? `<button class="ic-btn" data-term="${r.id}" title="${esc(t("터미널 열기"))}">${icons.terminal({ size: 13 })}</button>` : ""}${M.isLive(r) ? `<button class="ic-btn" data-stop="${r.id}" title="${esc(t("멈추기"))}">${icons.stop({ size: 13 })}</button>` : ""}</span></div>`).join("") + `</div>`;
}
const metric = (l, v) => `<div class="au-m"><span class="au-cap">${esc(t(l))}</span><b>${v}</b></div>`;
/** Computer Use 를 허용한 자동화인데 그 PC 에서 쓸 수 없는 상태 — 실행은 되지만 화면 조작은 전부 거절된다(2026-12-02 실기: 조용히 FAIL). */
function cuNote(a) {
  if (!a.computer) return "";
  const c = computerOf(host());
  if (!c) return "";
  const why = !c.enabled ? t("이 PC 의 Computer Use 가 꺼져 있어서 이 자동화의 화면 조작은 거절돼요.")
    : c.stopped ? t("Computer Use 가 멈춰 있어요.")
    : c.appScope === "list" && !(c.apps || []).length ? t("'고른 앱만' 인데 고른 앱이 없어서 예약 실행의 화면 조작은 거절돼요.") : "";
  return why ? `<div class="au-note">${esc(why)} <button class="tv-btn ghost" data-act="cu">${esc(t("Computer Use 설정"))}</button></div>` : "";
}
function detailHtml(d) {
  const a = d.items.find((x) => x.id === selId) || (detail && detail.automation);
  if (!a) return `<div class="tv-detail-empty">${esc(t("불러오는 중…"))}</div>`;
  const rs = (detail && detail.automation.id === selId && detail.runs) || [];
  return `<div class="au-detail"><div class="au-dh"><div><div class="au-dt">${esc(a.name)} ${chip(M.autoState(a, d.paused))}</div><div class="au-dim">${esc(a.workspaceName)} · ${esc(a.repo)}</div></div><span class="is-grow"></span>` +
    `<button class="tv-btn" data-do="runNow"${a.live ? " disabled" : ""}>${icons.play({ size: 13 })}${esc(t("지금 실행"))}</button><button class="ic-btn" data-do="edit" title="${esc(t("고치기"))}">${icons.edit({ size: 14 })}</button><button class="ic-btn" data-do="toggle" title="${esc(t(a.enabled ? "끄기" : "켜기"))}">${a.enabled ? icons.pause({ size: 14 }) : icons.play({ size: 14 })}</button><button class="ic-btn au-danger" data-do="remove" title="${esc(t("삭제"))}">${icons.trash({ size: 14 })}</button></div>` +
    cuNote(a) +
    (a.lastRun && a.lastRun.status === "failed" && a.offReason !== "failures" ? `<div class="au-note au-note-row"><span>${esc(t("지난 실행이 실패했어요."))} ${esc(t(M.runReason(a.lastRun)))}</span><button class="tv-btn ghost" data-run="${esc(a.lastRun.id)}" data-of="${esc(a.id)}">${esc(t("실행 보기"))}</button></div>` : "") +
    (a.offReason === "failures" ? `<div class="au-note">${esc(t("5번 잇달아 실패해서 꺼졌어요. 원인을 고친 뒤 다시 켜 주세요."))}</div>` : "") +
    `<div class="au-ms">${metric("일정", esc(M.scheduleText(a.schedule.cron, t)) + `<small>${esc(a.schedule.tz)}</small>`)}${metric("다음 실행", a.enabled && !d.paused ? esc(when(a.nextRunAt)) : esc(t("꺼짐")))}${metric("실행 위치", esc(t(a.mode === "new" ? "매번 새 작업 폴더" : "이 폴더에서")) + (a.mode === "new" && a.base ? `<small>${esc(a.base)}</small>` : ""))}` +
    `${a.mode === "existing" ? metric("세션", esc(t(a.reuse ? "살아 있으면 이어서" : "매번 새로"))) : ""}${metric("놓친 실행", a.graceMin ? esc(t("{n}분까지", { n: a.graceMin })) : esc(t("바로 건너뜀")))}${metric("검사 명령", a.precheck ? `<code>${esc(a.precheck.command)}</code>` : esc(t("없음")))}${metric("에이전트", `${agentMarkHtml(brandOf(a.agent, a.model), { size: 13 }) || ""} ${esc(t(agentName(brandOf(a.agent, a.model))) || a.agent)}${a.model ? `<small>${esc(isLocalModelId(a.model) ? localModelShort(a.model) : a.model)}</small>` : ""}`)}${metric("Computer Use", esc(t(a.computer ? "허용" : "안 씀")))}</div>` +
    `<details class="au-prompt"><summary>${esc(t("프롬프트"))}</summary><pre>${esc(a.prompt)}</pre></details><div class="au-sec">${esc(t("실행 기록"))}</div>${runsHtml(rs, false)}</div>`;
}
function runHtml() {
  const r = runFull;
  if (!r) return `<div class="tv-detail-empty">${esc(t("불러오는 중…"))}</div>`;
  const why = M.runReason(r);
  return `<div class="au-detail"><div class="au-dh"><div><div class="au-dt">${esc(r.name)} ${chip(M.runState(r))}</div><div class="au-dim">${esc(when(r.startedAt))}${r.endedAt ? ` → ${esc(when(r.endedAt))}` : ""} · ${esc(t(r.trigger === "manual" ? "직접 실행" : "예약 실행"))}${r.note === "reused" ? ` · ${esc(t("살아 있는 세션에 이어서"))}` : ""}</div></div><span class="is-grow"></span>` +
    (r.taskId ? `<button class="tv-btn" data-task="${esc(r.taskId)}">${esc(t("작업 보기"))}</button>` : "") + (r.tid != null ? `<button class="tv-btn" data-term="${r.id}">${icons.terminal({ size: 13 })}${esc(t("터미널 열기"))}</button>` : "") + (M.isLive(r) ? `<button class="tv-btn danger" data-stop="${r.id}">${esc(t("멈추기"))}</button>` : "") + `</div>` +
    (why ? `<div class="au-note">${esc(t(why))}</div>` : "") +
    (r.precheck ? `<div class="au-sec">${esc(t("검사 명령"))} · ${r.precheck.timedOut ? esc(t("시간 초과")) : `exit ${esc(r.precheck.exitCode)}`}</div><pre class="au-out">${esc(r.precheck.command)}\n\n${esc(r.precheck.output || "")}</pre>` : "") +
    (r.output ? `<div class="au-sec">${esc(t("끝났을 때의 화면"))}</div><pre class="au-out">${esc(r.output)}</pre>` : M.isLive(r) ? "" : `<div class="au-dim">${esc(t("남은 출력이 없어요"))}</div>`) + `</div>`;
}
const find = (id) => ((data.get(host()) || {}).items || []).find((x) => x.id === id);
function menu(id, x, y) {
  const a = find(id); if (!a) return;
  showPopupMenu(x, y, [
    { label: t("지금 실행"), onClick: () => act("runNow", a) }, { label: t("고치기"), onClick: () => openEditor(a) },
    { label: t(a.enabled ? "끄기" : "켜기"), onClick: () => act("toggle", a) }, { label: t("삭제"), danger: true, onClick: () => act("remove", a) },
  ]);
}
async function act(k, a) {
  if (k === "edit") return openEditor(a);
  if (k === "runNow") await call("auto.runNow", { id: a.id }, "시작했어요");
  if (k === "toggle") await call(a.enabled ? "auto.pause" : "auto.resume", { id: a.id });
  if (k === "remove") return confirmDialog({ title: t("'{name}' 을 지울까요?", { name: a.name }), lines: [t("실행 기록도 함께 지워져요. 실행이 만든 작업과 터미널은 그대로 남아요.")], confirmLabel: t("삭제"), onConfirm: async () => { if (await call("auto.remove", { id: a.id, confirm: true })) { selId = null; void refreshAutomations(); } } });
  return refreshAutomations();
}
async function openTerm(r) {
  if (r.taskId) return openTasksDashboard({ taskId: r.taskId, host: host() });
  const w = S.workspacesForDevice(host()).find((x) => x.localPath === r.cwd);
  return openRunTerminal(w && w.id, r.tid);
}
async function onClick(e) {
  const q = (s) => e.target.closest(s);
  let b;
  if ((b = q("[data-act]"))) {
    const k = b.dataset.act;
    if (k === "new") return openEditor(null);
    if (k === "refresh") return void refreshAutomations();
    if (k === "filter") { e.stopPropagation(); return filterMenu(b); }
    if (k === "cu") return void import("./settings.js").then((m) => m.openSettingsSection("computer"));
    if (k === "home") return void go({ id: null, run: null });
    if (k === "back") return void go({ run: null });
    if (k === "pauseAll") { const d = data.get(host()) || {}; await call("auto.pauseAll", { paused: !d.paused }); return void refreshAutomations(); }
  }
  if ((b = q("[data-unf]"))) { const k = b.dataset.unf; flt = k === "*" ? { status: "", last: "", agent: "" } : { ...flt, [k]: "" }; return draw(); }
  if ((b = q("[data-tab]"))) return void go({ tab: b.dataset.tab });
  if ((b = q("[data-sort]"))) { sort = b.dataset.sort; return drawBody(); }
  if ((b = q("[data-tpl]"))) return openEditor(null, M.TEMPLATES.find((x) => x.id === b.dataset.tpl));
  if ((b = q("[data-more]"))) { e.stopPropagation(); const r = b.getBoundingClientRect(); return menu(b.dataset.more, r.left, r.bottom + 4); }
  if ((b = q("[data-do]"))) { const a = find(selId); return a && act(b.dataset.do, a); }
  if ((b = q("[data-task]"))) return openTasksDashboard({ taskId: b.dataset.task, host: host() });
  const runOf = (id) => [runFull, ...runs, ...((detail && detail.runs) || [])].find((r) => r && r.id === id);
  if ((b = q("[data-term]"))) { const r = runOf(b.dataset.term); return r && openTerm(r); }
  if ((b = q("[data-stop]"))) { await call("auto.stop", { runId: b.dataset.stop }, "멈췄어요"); return void refreshAutomations(); }
  if ((b = q("[data-run]"))) { selId = b.dataset.of; return void go({ run: b.dataset.run }); }
  if ((b = q("[data-auto]"))) return void go({ id: b.dataset.auto });
}

// ── 편집 ─────────────────────────────────────────────────────────────────────
export function openEditor(a, tpl) {
  if (editor) editor();
  const h = host();
  const wss = S.workspacesForDevice(h).filter((w) => w.localPath && !isSeatOrWorktree(w.localPath));
  const first = wss.find((w) => w.id === state.activeWsId) || wss[0];
  const d = M.draftOf(a, tpl, first && { id: first.id, localPath: first.localPath, name: S.wsDisplayName(first) }, (data.get(h) || {}).tz);
  const ov = document.createElement("div"); ov.className = "wv-sheet-overlay";
  const box = document.createElement("div"); box.className = "wv-sheet tk-sheet au-ed";
  const opt = (list, cur) => list.map(([v, n]) => `<option value="${esc(v)}"${String(v) === String(cur) ? " selected" : ""}>${esc(n)}</option>`).join("");
  const f = (l, html) => `<label class="is-prop"><span class="is-prop-l">${esc(t(l))}</span>${html}</label>`;
  // 로컬 모델 자동화는 claude + local:… 로 저장돼 있다 — 편집 화면에서는 '로컬 모델' 로 보인다.
  if (d.agent === "claude" && isLocalModelId(d.model)) d.agent = "local";
  // 에이전트·모델 — 그 PC 가 알려 준 목록(없으면 기본 3종 + 모델 직접 입력).
  let agList = null;
  void (isLocalHostId(state, h) ? loadAgents(false) : agentsRemote(h)).then((r) => {
    agList = ((r && r.agents) || []).filter((x) => x && x.installed && ["claude", "codex", "gemini", "local"].includes(x.id));
    if (box.isConnected) paint();
  }).catch(() => {});
  let busy = false;
  let pt = null;   // paint() 가 preview() 를 부르므로 먼저 선언한다 — 뒤에 두면 창만 뜨고 버튼이 하나도 안 걸린다
  function agentFields() {
    const ags = agList && agList.length ? agList : ["claude", "codex", "gemini"].map((x) => ({ id: x }));
    const agOpts = ags.map((x) => [x.id, t(agentName(x.id)) || x.id]);
    if (!ags.some((x) => x.id === d.agent)) agOpts.unshift([d.agent, t(agentName(d.agent)) || d.agent]);
    const cur = ags.find((x) => x.id === d.agent);
    const models = (cur && Array.isArray(cur.models)) ? cur.models : [];
    const mHtml = models.length
      ? `<select class="tk-input" data-k="model">${opt([...(d.agent === "local" ? [] : [["", t("기본값")]]), ...(d.model && !models.some((m) => m.id === d.model) ? [[d.model, d.model]] : []), ...models.map((m) => [m.id, m.label])], d.model || (d.agent === "local" ? models[0].id : ""))}</select>`
      : `<input class="tk-input" data-k="model" value="${esc(d.model)}">`;
    return f("에이전트", `<select class="tk-input" data-k="agent">${opt(agOpts, d.agent)}</select>`) + f(models.length ? "모델" : "모델(비우면 기본값)", mHtml);
  }
  function paint() {
    const comp = hostHasComputer(h) !== false;
    box.querySelector(".au-ed-side").innerHTML =
      agentFields() +
      f("워크스페이스", `<select class="tk-input" data-k="repo">${opt([...(wss.some((w) => w.localPath === d.repo) || !d.repo ? [] : [[d.repo, d.workspaceName]]), ...wss.map((w) => [w.localPath, S.wsDisplayName(w)])], d.repo)}</select>`) +
      f("실행 위치", `<select class="tk-input" data-k="mode">${opt([["new", t("매번 새 작업 폴더")], ["existing", t("이 폴더에서")]], d.mode)}</select>`) +
      (d.mode === "new" ? f("시작 브랜치(비우면 현재 브랜치)", `<input class="tk-input" data-k="base" value="${esc(d.base)}">`) + f("셋업 스크립트", `<select class="tk-input" data-k="setup">${opt([["auto", t("허락한 것만 실행")], ["skip", t("실행 안 함")]], d.setup)}</select>`) : f("세션", `<select class="tk-input" data-k="reuse">${opt([["", t("매번 새로")], ["1", t("살아 있으면 이어서")]], d.reuse ? "1" : "")}</select>`)) +
      f("일정", `<select class="tk-input" data-k="preset">${opt(M.PRESETS.map(([v, n]) => [v, t(n)]), d.preset)}</select>`) +
      (d.preset === "weekly" ? f("요일", `<select class="tk-input" data-k="day">${opt(M.DAYS.map((x, i) => [i, t(x + "요일")]), d.day)}</select>`) : "") +
      (d.preset === "custom" ? f("cron (분 시 일 월 요일)", `<input class="tk-input au-mono" data-k="custom" value="${esc(d.custom)}" spellcheck="false">`) : f(d.preset === "hourly" ? "몇 분에" : "시각", d.preset === "hourly" ? `<input class="tk-input" type="number" min="0" max="59" data-k="minute" value="${Number(d.time.slice(3))}">` : `<input class="tk-input" type="time" data-k="time" value="${esc(d.time)}">`)) +
      `<div class="au-next"></div>` +
      f("놓친 실행을 따라잡는 시간", `<select class="tk-input" data-k="graceMin">${opt([...(M.GRACE.some(([v]) => v === Number(d.graceMin)) ? [] : [[d.graceMin, t("{n}분", { n: d.graceMin })]]), ...M.GRACE.map(([v, n]) => [v, t(n)])], d.graceMin)}</select>`) +
      f("먼저 돌릴 검사 명령(실패하면 건너뜀)", `<textarea class="tk-input au-mono" rows="2" data-k="precheck" spellcheck="false">${esc(d.precheck)}</textarea>`) +
      (d.precheck.trim() ? f("검사 제한 시간(초)", `<input class="tk-input" type="number" min="5" max="600" data-k="precheckSec" value="${esc(d.precheckSec)}">`) : "") +
      (comp ? `<label class="tk-check"><input type="checkbox" data-k="computer"${d.computer ? " checked" : ""}> ${esc(t("이 자동화에서 Computer Use 허용"))}</label><div class="au-dim">${esc(t("어떤 앱을 쓸지는 설정 > Computer Use 의 '예약 실행에서 쓸 앱' 을 따라요(기본: 모든 앱)."))}</div>` : "");
    preview();
  }
  box.innerHTML = `<div class="is-sh-head"><input class="tk-input au-ed-name" data-k="name" placeholder="${esc(t("자동화 이름"))}" value="${esc(d.name)}"><button class="ic-btn" data-x="close" title="${esc(t("닫기"))}">${icons.x({ size: 14 })}</button></div>` +
    `<div class="au-ed-main"><div class="au-ed-doc"><textarea class="tk-input" data-k="prompt" placeholder="${esc(t("에이전트에게 시킬 일을 적어 주세요. 앞선 대화를 모르는 채로 시작하니 무엇을 보고하고 언제 아무것도 하지 않을지까지 적으면 좋아요."))}">${esc(d.prompt)}</textarea>` +
    (a || tpl ? "" : `<div class="au-ed-tpls"><span class="au-cap">${esc(t("템플릿"))}</span>${M.TEMPLATES.map((x) => `<button class="tv-btn ghost" data-t="${x.id}">${esc(t(x.label))}</button>`).join("")}</div>`) + `</div><aside class="au-ed-side"></aside></div>` +
    `<div class="au-ed-foot"><span class="au-err"></span><span class="is-grow"></span><button class="tv-btn ghost" data-x="close">${esc(t("취소"))}</button><button class="tv-btn" data-x="save">${esc(t(a ? "저장" : "만들기"))}</button></div>`;
  ov.append(box); document.body.append(ov); attachInputUndo(box); paint();
  const save = box.querySelector("[data-x=save]");
  const sync = () => { save.disabled = busy || !M.draftReady(d); };
  sync();
  function preview() {
    const n = box.querySelector(".au-next"); if (!n) return;
    clearTimeout(pt);
    const cron = M.cronOf(d);
    if (!M.cronHint(cron)) { n.textContent = t("다섯 칸(분 시 일 월 요일)으로 적어 주세요"); n.className = "au-next err"; return; }
    pt = setTimeout(async () => {
      try { const r = await autoRpc("auto.validate", { cron, tz: d.tz }, h); n.className = "au-next"; n.textContent = t("다음: {list}", { list: r.next.map(when).join(" · ") }) + (r.tz ? ` (${r.tz})` : ""); } catch (e) { n.className = "au-next err"; n.textContent = t(M.autoErr(e)); }
    }, 250);
  }
  function close() { ov.remove(); document.removeEventListener("keydown", key, true); clearTimeout(pt); editor = null; }
  function key(e) { if (e.key === "Escape" && !e.isComposing) { e.stopPropagation(); e.preventDefault(); close(); } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); void submit(); } }
  async function submit() {
    if (busy || !M.draftReady(d)) return;
    busy = true; sync();
    const err = box.querySelector(".au-err"); err.textContent = "";
    try {
      const r = a ? await autoRpc("auto.update", { id: a.id, patch: M.toDraft(d) }, h) : await autoRpc("auto.create", { opId, draft: M.toDraft(d) }, h);
      close(); selId = r.automation.id; detail = null; void refreshAutomations();
    } catch (e) { busy = false; sync(); err.textContent = t(M.autoErr(e)); }
  }
  const opId = "pc-" + Math.random().toString(36).slice(2);
  const REPAINT = new Set(["mode", "preset", "agent"]);
  const take = (e) => {
    const k = e.target.dataset.k; if (!k) return;
    const v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    if (k === "minute") d.time = "00:" + String(Math.max(0, Math.min(59, Number(v) || 0))).padStart(2, "0");
    else if (k === "reuse") d.reuse = v === "1";
    else if (k === "agent") { d.agent = v; const ag = (agList || []).find((x) => x.id === v); d.model = v === "local" && ag && ag.models && ag.models[0] ? ag.models[0].id : ""; }
    else if (k === "repo") { const w = wss.find((x) => x.localPath === v); d.repo = v; if (w) { d.workspaceId = w.id; d.workspaceName = S.wsDisplayName(w); } } else d[k] = v;
    if (e.type === "change" && REPAINT.has(k)) paint(); else if (["custom", "minute", "time", "day"].includes(k)) preview();
    sync();
  };
  box.addEventListener("input", take); box.addEventListener("change", take);
  box.addEventListener("click", (e) => {
    const x = e.target.closest("[data-x]"); if (x) return x.dataset.x === "save" ? void submit() : close();
    const tp = e.target.closest("[data-t]");
    if (tp) { const x2 = M.TEMPLATES.find((y) => y.id === tp.dataset.t); Object.assign(d, { name: t(x2.label), prompt: t(x2.prompt), preset: x2.preset, time: x2.time, graceMin: x2.graceMin }, x2.day != null ? { day: x2.day } : {}); box.querySelector("[data-k=name]").value = d.name; box.querySelector("[data-k=prompt]").value = d.prompt; paint(); sync(); }
  });
  ov.addEventListener("pointerdown", (e) => { if (e.target === ov && !d.name && !d.prompt) close(); });
  document.addEventListener("keydown", key, true);
  editor = close;
  setTimeout(() => box.querySelector(d.name ? "[data-k=prompt]" : "[data-k=name]").focus(), 30);
}
