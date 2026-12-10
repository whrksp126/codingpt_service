// channels-view.js — 봇 장소(state.view === "channels"). 2026-11-27 참고 앱 Bots 구조 1:1 재구성.
//  정본 참고 앱 화면: docs/assets/readme-features/bots.poster.jpg · src/renderer/src/components/bots 폴더.
//   · 사이드바 = sidebar.js 의 "봇" 섹션(botsForSidebar) — 아바타·상태 배지·이름·활동 줄.
//   · 가운데 = 봇의 홈 채팅. 사람 말은 오른쪽 말풍선, 봇 말은 본문 그대로, 알림·자동 실행·할 일 변화는 아이콘 활동 줄.
//   · 오른쪽 패널 = 탭 [홈 n] [자동화] [연결] + ⋯(설정). 홈 = 봇 머리(아바타·목적·실행 위치) + 결정 필요/진행/대기/계획/끝난 일,
//     할 일을 누르면 상세(#n 제목·상태 알약·완료 조건·활동·질문 카드).
//   · 새 봇 = 대화상자(사진 버튼+제목형 이름, 목적, 실행 위치 드롭다운 3개, 푸터 [템플릿][만들기]). 템플릿은 따로 갤러리.
//  정본 데이터 = back /api/daemon/channels(PC back_api 는 /api/daemon 아래만 연다). 실시간 = channel_event(ui-channel.js).
//  색 규율: 상태 신호(결정 필요=주황 점, 오류=빨강, 해결=초록)만 색. 나머지는 무채색 명암.
import { renderOutside } from "./outside-ui.js";
import { state } from "./state.js";
import * as S from "./state.js";
import { api } from "./api.js";
import { icons, agentMarkHtml } from "./icons.js";
import { loadAgents } from "./agents-view.js";
import { agentsRemote, isLocalHostId } from "./tasks-api.js";
import { localModelShort } from "./local-llm-model.js";
import * as i18n from "./i18n/index.js";
import { renderMarkdown } from "./chat-md.js";
const toast = (msg) => { import("./workspace-view.js").then((m) => m.wvToast(msg)).catch(() => {}); };
//  sidebar.js 가 이 모듈을 정적 import 한다 — 여기서는 쓸 때 불러온다(정적이면 순환).
const confirmDialog = ({ title, message, confirmLabel }) => import("./sidebar.js").then((m) => new Promise((ok) => m.confirmDialog({ title, lines: [message], confirmLabel, onConfirm: () => ok(true) })));
const repaintSidebar = () => { import("./sidebar.js").then((m) => m.updateSidebar && m.updateSidebar()).catch(() => {}); };

const t = (s, v) => i18n.t(s, v);
const BASE = "/api/daemon/channels";
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const MASCOTS = ["A1", "B1", "D1", "E1", "F1", "G1", "H1", "H2", "I1", "J1", "K2", "L2", "M1", "N1", "O1", "P3", "Q1", "R3", "S2", "T1"];
const MODE_OPTS = [["default", "매번 승인"], ["acceptEdits", "수정은 자동"], ["auto", "자동 — 위험한 일만 막거나 물어봄"], ["bypassPermissions", "전부 자동 — 묻지 않음"], ["plan", "계획만"]];
//  워크스페이스 localPath 는 홈 기준 상대경로, API 로 만든 봇의 폴더는 절대경로다(앱 channels/cwd.ts 와 같은 규칙).
const cwdToWire = (c) => (!c ? null : /^(\/|~|[A-Za-z]:)/.test(c) ? c : `~/${c}`);
function sameCwd(a, b) {
  const n = (v) => String(v || "").replace(/^~\/?/, "").replace(/\/+$/, "");
  const x = n(a); const y = n(b);
  if (x === y) return true;
  if (!x || !y || x.startsWith("/") === y.startsWith("/")) return false;
  const [abs, rel] = x.startsWith("/") ? [x, y] : [y, x];
  const m = /^\/(?:Users|home)\/[^/]+\/(.+)$/.exec(abs);
  return !!m && m[1] === rel;
}
const STATUS_TEXT = { needs_you: "결정 필요", in_progress: "진행 중", waiting: "기다리는 중", planned: "계획", done: "완료", canceled: "취소" };
const OPEN = ["needs_you", "in_progress", "waiting", "planned"];
const SECTIONS = [["needs_you", "결정 필요"], ["in_progress", "진행 중"], ["waiting", "기다리는 중"], ["planned", "다음에 할 일"]];
const DAY_TEXT = ["일", "월", "화", "수", "목", "금", "토"];
const MIN_LEVELS = [["info", "전부"], ["warning", "경고 이상"], ["error", "오류 이상"], ["critical", "긴급만"]];
const PROVIDERS = [["", "전부"], ["github", "GitHub"], ["linear", "Linear"], ["sentry", "Sentry"], ["vercel", "Vercel"]];
const ERR_TEXT = {
  DAEMON_OFFLINE: "PC 가 꺼져 있거나 CodingPT 가 연결되어 있지 않아요", NO_WORKSPACE: "봇이 일할 PC·폴더를 먼저 정하세요",
  AGENT_UNAVAILABLE: "이 PC 에서 claude 를 찾지 못했어요", LOGIN_NOT_FOUND: "로그인이 만료됐어요. 다시 시작하세요", BAD_REQUEST: "입력을 확인해 주세요",
  AGENT_NOT_LOGGED_IN: "PC 의 에이전트에 로그인돼 있지 않아요", TIMEOUT: "PC 응답이 늦어요. 잠시 뒤 확인하세요",
  REQ_NOT_PENDING: "이미 처리된 요청이에요", EXTERNAL_DISABLED: "이 PC 는 외부 연동을 꺼 두었어요",
  DEVICE_NOT_FOUND: "연결이 끊긴 PC 예요. 봇이 일할 PC 를 다시 고르세요",
};
function codeOf(e) { const m = /HTTP \d+ ([A-Z_]+)/.exec(String((e && e.message) || e || "")); return m ? m[1] : ""; }
const errText = (e) => {
  const c = codeOf(e);
  const said = c === "BAD_REQUEST" ? (/BAD_REQUEST:?\s*(.*[가-힣].*)$/.exec(String((e && e.message) || "")) || [])[1] : "";   // 서버가 말한 이유를 숨기지 않는다
  return said || t(ERR_TEXT[c] || "문제가 생겼어요. 다시 시도해 주세요");
};
const call = (method, path, body, secs) => api.backApiAsync(method, BASE + path, body, secs || 20);
const open = (url) => { try { api.openExternal ? api.openExternal(url) : window.open(url, "_blank"); } catch (_) { /* noop */ } };

// ── 상태 ──
const st = {
  channels: [], loaded: false, selected: null, messages: new Map(), hasMore: new Map(), activity: new Map(),
  refs: [], draft: "", items: new Map(), automations: new Map(), itemDrafts: new Map(),
  panel: "home", itemOpen: null, showClosed: false, templates: null,
};
let el = null;
let modal = null;
const sel = () => st.channels.find((c) => c.id === st.selected) || null;
const needsYou = (id) => (st.items.get(id) || []).filter((x) => x.status === "needs_you").length;

// ── 보기 도우미 ──
export function avatarSrc(a) { return MASCOTS.includes(a) ? `assets/bot-mascots/${a}.webp` : (a && /^https:\/\//.test(a) ? a : `assets/bot-mascots/${MASCOTS[0]}.webp`); }
/** 봇 얼굴 + 상태 배지(working=돌아가는 고리, needs=주황 점, error=빨강 점). */
export function botAvatarHtml(ch, size, badge) {
  const b = badge === "working" ? `<i class="bav-badge working">${icons.loader({ size: Math.max(9, Math.round(size * 0.38)), sw: 2.6 })}</i>`
    : badge === "needs" ? '<i class="bav-badge needs"></i>' : badge === "error" ? '<i class="bav-badge err"></i>' : "";
  return `<span class="bav" style="--s:${size}px"><img src="${esc(avatarSrc(ch && ch.avatar))}" alt="" draggable="false">${b}</span>`;
}
function badgeOf(c) {
  const a = st.activity.get(c.id);
  const ast = a ? a.state : c.agentState;
  if (needsYou(c.id) || ast === "waiting") return "needs";
  if (ast === "working") return "working";
  if (c.lastLevel === "error" || c.lastLevel === "critical") return c.unreadCount ? "error" : null;
  return null;
}
function activityLine(c) {
  const n = needsYou(c.id);
  if (n) return t("{n}개 결정 필요", { n });
  const a = st.activity.get(c.id);
  const ast = a ? a.state : c.agentState;
  if (ast === "working") return a && a.text ? a.text : t("일하는 중");
  if (ast === "waiting") return t("답을 기다려요");
  return c.lastPreview || (c.description || t("아직 대화가 없어요"));
}
function ago(iso) {
  if (!iso) return "";
  const d = Date.parse(iso); if (!d) return "";
  const s = Math.max(0, (Date.now() - d) / 1000);
  if (s < 60) return t("방금");
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
function clock(iso) {
  if (!iso) return "";
  const d = new Date(iso); if (isNaN(d.getTime())) return "";
  const p = (x) => String(x).padStart(2, "0");
  const hh = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? hh : `${d.getMonth() + 1}/${d.getDate()} ${hh}`;
}
function levelColor(l) { return l === "critical" || l === "error" ? "var(--error)" : l === "warning" ? "var(--warn)" : l === "success" ? "var(--success)" : null; }
function scheduleText(sc) {
  if (!sc) return "";
  const d = [...sc.days].sort().join(",");
  const days = sc.days.length === 7 ? t("매일") : d === "1,2,3,4,5" ? t("평일") : d === "0,6" ? t("주말") : sc.days.map((x) => t(DAY_TEXT[x])).join("·");
  return `${days} ${sc.time}`;
}
function eventText(f) {
  const lv = MIN_LEVELS.find((x) => x[0] === ((f && f.minLevel) || "error"));
  const pv = PROVIDERS.find((x) => x[0] === ((f && f.provider) || ""));
  return [t("알림이 오면"), lv ? t(lv[1]) : "", pv && pv[0] ? pv[1] : ""].filter(Boolean).join(" · ");
}
function docsUrlOf(u) { const m = /^(https?:\/\/[^/]+)/.exec(u || ""); return `${m ? m[1] : "https://codingpt-back.ghmate.com"}/api/v1/docs/channels`; }
function agentGuideText(ch) {
  return [
    `이 프로젝트에 문제가 생기면(서버 오류·크래시·배치 실패·헬스체크 실패 등) 내 CodingPT 앱의 「${ch.name}」 봇에게 알림이 가게 해 줘.`,
    `- 방법 문서(먼저 읽어): ${docsUrlOf(ch.webhookUrl)}`,
    `- 웹훅 URL: ${ch.webhookUrl}`,
    "  이 URL 은 비밀값이야. 서버 환경변수 CODINGPT_WEBHOOK_URL 에만 넣고 코드·커밋·로그에 남기지 마.",
    "문서의 규칙(실패는 무시·타임아웃 3초·dedupeKey 로 반복 묶기·비밀값/개인정보 제외)대로 붙이고, 테스트 알림 한 건을 보내 확인한 뒤 어떤 상황에 무엇을 보내게 했는지 표로 알려 줘.",
  ].join("\n");
}
/** 봇이 쓰는 AI — 'Claude' · 'Codex · gpt-5.5' · '로컬 모델 · qwen4'. */
function botAgentText(ch) {
  const a = ch.agent || "claude";
  const nm = a === "local" ? t("로컬 모델") : a === "codex" ? "Codex" : "Claude";
  const md = ch.agentModel ? (a === "local" ? localModelShort(ch.agentModel) : ch.agentModel) : "";
  return md ? `${nm} · ${md}` : nm;
}
function deviceName(id) { const d = S.pcDevices().find((x) => String(x.id) === String(id)); return d ? d.name : null; }
function runsOnText(ch) {
  if (!ch.deviceId || !ch.cwd) return t("일할 곳을 정하지 않았어요");
  const dn = deviceName(ch.deviceId);
  return [dn || t("연결이 끊긴 PC"), ch.cwd.split("/").pop(), botAgentText(ch), t((MODE_OPTS.find((m) => m[0] === ch.agentMode) || MODE_OPTS[0])[1])].join(" · ");
}

// ── 데이터 ──
function upsert(ch) {
  if (!ch) return;
  const c = state.view === "channels" && st.selected === ch.id ? { ...ch, unreadCount: 0 } : ch;
  const i = st.channels.findIndex((x) => x.id === ch.id);
  if (i >= 0) st.channels[i] = c; else st.channels.unshift(c);
  st.channels.sort((a, b) => (Date.parse(b.lastMessageAt || b.createdAt) || 0) - (Date.parse(a.lastMessageAt || a.createdAt) || 0));
}
export async function refreshChannels() {
  try { const r = await call("GET", ""); st.channels = r.channels || []; } catch (_) { /* 다음에 */ }
  st.loaded = true;
  //  사이드바 배지(결정 필요 수)를 위해 할 일도 미리 읽어 둔다.
  for (const c of st.channels) if (!st.items.has(c.id)) void loadItems(c.id, true);
  S.emit();
}
async function loadMessages(id) {
  try {
    const r = await call("GET", `/${id}/messages?limit=80`);
    st.messages.set(id, r.messages || []);
    st.hasMore.set(id, !!r.hasMore);
    upsert(r.channel);
    if (r.channel && r.channel.agentState && !st.activity.has(id)) st.activity.set(id, { state: r.channel.agentState, text: null });
    if (r.channel && r.channel.unreadCount) call("POST", `/${id}/read`).catch(() => {});
    draw(true);
    S.emit();
  } catch (e) { toast(errText(e)); }
}
async function loadItems(id, quiet) {
  try { const r = await call("GET", `/${id}/items`); st.items.set(id, r.items || []); if (!quiet) draw(); S.emit(); } catch (_) { /* 다음에 */ }
}
async function loadAutomations(id) {
  try { const r = await call("GET", `/${id}/automations`); st.automations.set(id, r.automations || []); draw(); } catch (_) { /* 다음에 */ }
}
function putItem(it) {
  const list = st.items.get(it.channelId) || [];
  const i = list.findIndex((x) => x.id === it.id);
  if (i >= 0) list[i] = it; else list.unshift(it);
  st.items.set(it.channelId, list);
}
function putAuto(a) {
  const list = st.automations.get(a.channelId) || [];
  const i = list.findIndex((x) => x.id === a.id);
  if (i >= 0) list[i] = a; else list.push(a);
  st.automations.set(a.channelId, list);
}
function putMessage(m) {
  const list = st.messages.get(m.channelId);
  if (!list) return;
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) list[i] = m; else { list.push(m); list.sort((a, b) => a.id - b.id); }
}
async function templates() {
  if (!st.templates) { try { st.templates = await call("GET", "/templates"); } catch (_) { st.templates = { templates: [], mcp: [] }; } }
  return st.templates;
}

/** 사이드바 배지 — 끄지 않은 봇의 미읽음 + 결정 필요 합. */
export function channelsUnread() { return st.channels.reduce((n, c) => n + (c.muted ? 0 : (c.unreadCount || 0)) + needsYou(c.id), 0); }
/** 사이드바 "봇" 섹션이 그리는 행. */
export function botsForSidebar() {
  return st.channels.map((c) => ({
    id: c.id, name: c.name, deviceId: c.deviceId ?? null, avatarHtml: botAvatarHtml(c, 28, badgeOf(c)), smallAvatarHtml: botAvatarHtml(c, 16, null), line: activityLine(c),
    time: ago(c.lastMessageAt || c.createdAt), count: needsYou(c.id) || (c.muted ? 0 : c.unreadCount || 0),
    active: state.view === "channels" && st.selected === c.id, needs: needsYou(c.id) > 0,
  }));
}
export function botsLoaded() { return st.loaded; }

/** ui-channel.js 의 channel_event. */
export function applyChannelEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.kind === "message" && ev.message) {
    putMessage(ev.message);
    if (ev.channel) upsert(ev.channel);
    if (state.view === "channels" && st.selected === ev.channelId && ev.channel && ev.channel.unreadCount) call("POST", `/${ev.channelId}/read`).catch(() => {});
    if (ev.message.role === "agent") st.activity.set(ev.channelId, { state: (st.activity.get(ev.channelId) || {}).state || null, text: null });
  } else if (ev.kind === "channel" && ev.channel) upsert(ev.channel);
  else if (ev.kind === "channel_removed") {
    st.channels = st.channels.filter((c) => c.id !== Number(ev.channelId));
    if (st.selected === Number(ev.channelId)) st.selected = null;
  } else if (ev.kind === "item" && ev.item) putItem(ev.item);
  else if (ev.kind === "automation" && ev.automation) putAuto(ev.automation);
  else if (ev.kind === "automation_removed") st.automations.set(Number(ev.channelId), (st.automations.get(Number(ev.channelId)) || []).filter((x) => x.id !== Number(ev.automationId)));
  else if (ev.kind === "agent" && ev.channelId != null) {
    st.activity.set(ev.channelId, { state: ev.state || null, text: ev.activity || null });
    const c = st.channels.find((x) => x.id === ev.channelId);
    if (c) c.agentState = ev.state || null;
  }
  if (state.view === "channels") draw(ev.kind === "message" && ev.channelId === st.selected);
  S.emit();
}

// ── 열고 닫기 ──
export function openChannels(channelId) {
  S.setView("channels");
  if (channelId != null) selectChannel(Number(channelId));
  else if (st.selected == null && st.channels.length) selectChannel(st.channels[0].id);
  void refreshChannels();
  setTimeout(() => el?.focus?.(), 30);
}
export function closeChannels() { S.setView("workspace"); }
export function openNewBot() { S.setView("channels"); openCreate(null); }
function selectChannel(id) {
  if (st.selected !== id) { st.refs = []; st.draft = ""; st.itemOpen = null; st.panel = "home"; }
  st.selected = id;
  draw();
  repaintSidebar();
  if (id != null) { void loadMessages(id); void loadItems(id); void loadAutomations(id); }
}

// ── 마운트 ──
export function mountChannelsView(container) {
  el = container;
  el.className = "channels-view bots-view";
  el.tabIndex = 0;
  el.addEventListener("click", onClick);
  el.addEventListener("change", onChange);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal) { if (st.itemOpen != null) { st.itemOpen = null; draw(); } else closeChannels(); }
    if (e.target.classList?.contains("bc-input") && e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); }
    if (e.target.classList?.contains("bp-reply-input") && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault(); const v = e.target.value.trim(); if (!v) return; if (e.target.dataset.n === "new") void addItem(v, !e.altKey); else void itemAnswer(e.target.dataset.n, { text: v });
    }
  });
  el.addEventListener("input", (e) => {
    if (e.target.classList?.contains("bp-reply-input")) st.itemDrafts.set(e.target.dataset.n, e.target.value);
    if (e.target.classList?.contains("bc-input")) {
      st.draft = e.target.value;
      e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 200) + "px";
      el.querySelector(".bc-send")?.classList.toggle("on", !!st.draft.trim());
    }
  });
  void refreshChannels();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshChannels(); });
}

export function updateChannelsView() {
  if (!el) return;
  const on = state.view === "channels";
  el.hidden = !on;
  if (!on) { closeModal(); return; }
  draw();
}

// ── 그리기 ──
let lastSig = "";
function draw(scrollEnd) {
  if (!el || el.hidden) return;
  const ch = sel();
  const msgs = ch ? st.messages.get(ch.id) : null;
  const act = ch ? st.activity.get(ch.id) : null;
  const sig = JSON.stringify([st.channels.length, st.loaded, ch, msgs, act, st.refs, i18n.getLang(), st.panel, st.itemOpen, st.showClosed,
    ch ? st.items.get(ch.id) : null, ch ? st.automations.get(ch.id) : null, S.pcDevices().length]);
  if (sig === lastSig && !scrollEnd) return;
  lastSig = sig;
  const body = el.querySelector(".bc-msgs");
  const atBottom = !body || body.scrollTop + body.clientHeight >= body.scrollHeight - 80;
  const focused = document.activeElement && document.activeElement.classList.contains("bc-input");
  const focusedItem = document.activeElement && document.activeElement.classList.contains("bp-reply-input") ? document.activeElement.dataset.n : null;
  if (!ch) { el.innerHTML = emptyHtml(); return; }
  el.innerHTML = `<div class="bots-main">${chatHtml(ch, msgs, act)}</div><aside class="bots-panel">${panelHtml(ch)}</aside>`;
  const input = el.querySelector(".bc-input");
  if (input) { input.value = st.draft; if (focused) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } }
  el.querySelectorAll(".bp-reply-input").forEach((x) => { x.value = st.itemDrafts.get(x.dataset.n) || ""; if (focusedItem === x.dataset.n) { x.focus(); x.setSelectionRange(x.value.length, x.value.length); } });
  const nb = el.querySelector(".bc-msgs");
  if (nb && (atBottom || scrollEnd)) nb.scrollTop = nb.scrollHeight;
  if (st.panel === "connect") { void paintMcp(false); const oh = el.querySelector("[data-outside]"); if (oh) renderOutside(oh, ch, (c) => { upsert(c); draw(); }); }
  if (st.panel === "files") paintFiles();
}

function emptyHtml() {
  if (!st.loaded) return `<div class="bots-empty"><span class="bc-spin">${icons.loader({ size: 18 })}</span></div>`;
  return `<div class="bots-empty"><div class="bots-empty-faces">${["A1", "E1", "M1"].map((a) => botAvatarHtml({ avatar: a }, 44)).join("")}</div>` +
    `<h2>${esc(st.channels.length ? t("왼쪽에서 봇을 고르세요") : t("봇에게 일을 맡기세요"))}</h2>` +
    `<p>${esc(t("봇은 내 PC 에서 일하는 담당 에이전트예요. 서비스 알림을 받아 스스로 조사하고 보고하며, 결정이 필요하면 물어봐요."))}</p>` +
    `<div class="bots-empty-acts"><button class="btn primary" data-act="new">${icons.plus({ size: 13 })}<span>${esc(t("새 봇"))}</span></button>` +
    `<button class="btn" data-act="templates">${icons.layoutTemplate({ size: 13 })}<span>${esc(t("템플릿에서"))}</span></button></div></div>`;
}

// ── 가운데: 홈 채팅 ──
function chatHtml(ch, msgs, act) {
  const ast = act ? act.state : ch.agentState;
  const working = ast === "working";
  const waiting = ast === "waiting";
  const head = `<div class="bc-head">${botAvatarHtml(ch, 20)}<b>${esc(ch.name)}</b><span class="bc-sep">${esc(t("홈 채팅"))}</span><span class="is-grow"></span>` +
    (ch.threadId ? `<button class="ic-btn" data-act="thread" title="${esc(t("전체 대화 열기"))}">${icons.messageSquare({ size: 14 })}</button>` : "") + `</div>`;
  const rows = !msgs ? `<div class="bc-loading">${icons.loader({ size: 16 })}</div>`
    : (msgs.length ? msgs.map((m, i) => { const p = msgs[i - 1]; const day = !p || dayOf(p.createdAt) !== dayOf(m.createdAt); return (day ? dayDivider(m.createdAt) : "") + msgHtml(ch, m, day || p.role !== "event"); }).join("") : `<div class="bc-hello">${botAvatarHtml(ch, 40)}<b>${esc(ch.name)}</b><span>${esc(ch.description || t("무엇이든 맡겨 보세요"))}</span></div>`);
  const status = working || waiting ? `<div class="bc-status"><span class="bc-spin">${icons.loader({ size: 13 })}</span><span>${esc(waiting ? t("답을 기다려요") : (act && act.text ? act.text : t("일하는 중")))}</span>` +
    (working ? `<button class="btn ghost small" data-act="interrupt">${icons.square({ size: 11 })}<span>${esc(t("멈추기"))}</span></button>` : "") + `</div>` : "";
  const setup = !ch.deviceId || !ch.cwd ? `<button class="bc-setup" data-act="settings">${icons.monitor({ size: 14 })}<span>${esc(t("봇이 일할 PC·폴더를 정하세요"))}</span><b>${esc(t("정하기"))}</b></button>` : "";
  const refMsgs = (msgs || []).filter((m) => st.refs.includes(m.id));
  const chips = refMsgs.length ? `<div class="bc-chips">${refMsgs.map((m) => `<span class="bc-chip">${levelColor(m.level) ? `<i style="background:${levelColor(m.level)}"></i>` : ""}<span>${esc(m.title || m.body || t("알림"))}</span><button data-act="unref" data-id="${m.id}">${icons.x({ size: 10 })}</button></span>`).join("")}</div>` : "";
  const composer = `<div class="bc-composer">${setup}${chips}<div class="bc-box"><textarea class="bc-input" rows="1" placeholder="${esc(t("{name}에게 무엇이든 맡기세요", { name: ch.name }))}"></textarea>` +
    `<div class="bc-box-row"><span class="bc-model">${icons.claudeMark ? icons.claudeMark({ size: 12 }) : ""}<span>Claude</span></span><span class="is-grow"></span>` +
    `<button class="bc-send${st.draft.trim() ? " on" : ""}" data-act="send" title="${esc(t("보내기"))}">${icons.sendUp({ size: 14, sw: 2.2 })}</button></div></div>` +
    `<div class="bc-foot">${esc(runsOnText(ch))}</div></div>`;
  return `${head}<div class="bc-msgs">${st.hasMore.get(ch.id) ? `<button class="btn ghost small bc-older" data-act="older">${esc(t("이전 대화 더 보기"))}</button>` : ""}<div class="bc-col">${rows}</div></div>${status}${composer}`;
}

const dayOf = (iso) => { const d = new Date(iso); return isNaN(d.getTime()) ? "" : d.toDateString(); };
function dayDivider(iso) {
  const d = new Date(iso);
  return `<div class="bc-day"><span>${esc(d.toDateString() === new Date().toDateString() ? t("오늘") : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`)}</span></div>`;
}
function line(icon, html, extra) { return `<div class="bc-line${extra ? " " + extra : ""}"><span class="bc-line-ic">${icon}</span><span class="bc-line-t">${html}</span></div>`; }
function itemTitle(chId, n) { const it = (st.items.get(chId) || []).find((x) => x.number === Number(n)); return it ? it.title : ""; }
function msgHtml(ch, m, head) {
  if (m.role === "event") {
    const col = levelColor(m.level);
    const picked = st.refs.includes(m.id);
    //  접지 않는다(눌러야 보이고 나갔다 오면 다시 접히던 것, 2026-11-30 지적) — 봇이 전하는 말 한 덩어리로 늘 다 보인다.
    return `<div class="bc-say">${head ? botAvatarHtml(ch, 28) : '<span class="bc-say-gap"></span>'}<div class="bc-say-main">${head ? `<b class="bc-say-nm">${esc(ch.name)}</b>` : ""}` +
      `<div class="bc-ev-top">${col ? `<i class="bc-dot" style="background:${col}"></i>` : ""}<span class="bc-src">${esc(m.source || t("웹훅"))}</span>${m.repeatCount > 1 ? `<span class="bc-rep">×${m.repeatCount}</span>` : ""}<span class="bc-ev-at">${esc(clock(m.updatedAt || m.createdAt))}</span></div>` +
      (m.title ? `<div class="bc-ev-ttl">${esc(m.title)}</div>` : "") + (m.body ? `<pre class="bc-ev-pre${/\n\s+at |Error|Exception|Traceback/.test(m.body) ? " mono" : ""}">${esc(m.body)}</pre>` : "") +
      ((m.fields || []).length ? `<div class="bc-fields">${m.fields.map((f) => `<span><em>${esc(f.label)}</em> ${esc(f.value)}</span>`).join("")}</div>` : "") +
      `<div class="bc-ev-acts"><button class="btn small" data-act="ask" data-id="${m.id}">${picked ? icons.check({ size: 12 }) : icons.reply({ size: 12 })}<span>${esc(picked ? t("지시에 붙임") : t("이 일 맡기기"))}</span></button>` +
      (m.url ? `<button class="btn ghost small" data-act="url" data-url="${esc(m.url)}">${icons.external({ size: 12 })}<span>${esc(t("열기"))}</span></button>` : "") + `</div></div></div>`;
  }
  if (m.meta && m.meta.event === "created") return line(botAvatarHtml(ch, 16), `<span class="bc-muted">${esc(t("봇을 만들었어요"))}</span><span class="bc-time">${esc(clock(m.createdAt))}</span>`, "muted");
  if (m.role === "user" && m.meta && m.meta.auto) {
    const a = m.meta.auto;
    if (a.kind === "schedule") return line(icons.calendarClock({ size: 14 }), `<span class="bc-src">${esc(t("예약"))}</span><span class="bc-sep">·</span>${esc(a.name || "")}<span class="bc-time">${esc(clock(m.createdAt))}</span>`);
    if (a.kind === "event") return line(icons.zap({ size: 14 }), `<span class="bc-src">${esc(t("자동 착수"))}</span><span class="bc-sep">·</span>${esc(a.name || "")}<span class="bc-time">${esc(clock(m.createdAt))}</span>`);
    if (a.kind === "item") return line(icons.reply({ size: 14 }), `${esc(t("할 일에 답함"))} <button class="bc-item-chip" data-act="item" data-n="${a.number}">#${a.number}</button><span class="bc-time">${esc(clock(m.createdAt))}</span>`);
    return line(icons.zap({ size: 14 }), esc(t("자동 지시")));
  }
  if (m.role === "user") {
    const n = (m.meta && m.meta.refs && m.meta.refs.length) || 0;
    return `<div class="bc-user"><div class="bc-bubble">${esc(m.body || "")}</div>${n ? `<div class="bc-meta">${esc(t("알림 {n}개와 함께", { n }))}</div>` : ""}</div>`;
  }
  if (m.role === "agent") {
    if (m.meta && m.meta.quiet) return line(icons.circleCheck({ size: 14 }), `<span class="bc-muted">${esc(m.body || t("확인함"))}</span><span class="bc-time">${esc(clock(m.createdAt))}</span>`, "muted");
    const tools = (m.meta && m.meta.tools) || 0;
    const items = (m.meta && m.meta.items) || [];
    const worked = tools ? `<button class="bc-worked" data-act="thread">${esc(t("도구 {n}번 사용", { n: tools }))}${icons.chevronRight({ size: 12 })}</button>` : "";
    return `<div class="bc-say">${botAvatarHtml(ch, 28)}<div class="bc-say-main"><div class="bc-say-top"><b class="bc-say-nm${m.level === "error" ? " err" : ""}">${esc(ch.name)}</b><span class="bc-ev-at">${esc(clock(m.createdAt))}</span></div><div class="bc-agent">${worked}<div class="chat-md">${renderMarkdown(m.body || "")}</div>` +
      items.map((n) => line('<i class="bc-dot needs"></i>', `${esc(t("결정을 물었어요"))} <button class="bc-item-chip" data-act="item" data-n="${n}">#${n} ${esc(itemTitle(ch.id, n))}</button>`)).join("") + `</div></div></div>`;
  }
  const req = m.meta && m.meta.event === "request" ? m.meta.request : null;
  if (req) {
    const pending = req.status === "pending";
    const q = req.kind === "question" && req.questions && req.questions.length === 1 ? req.questions[0] : null;
    const doneText = { allowed: "허용함", denied: "거절함", answered: "답함", expired: "만료됨" }[req.status] || "처리됨";
    let acts = "";
    if (pending) {
      if (q && q.options && q.options.length) acts = q.options.slice(0, 4).map((o) => `<button class="btn small" data-act="answer" data-id="${m.id}" data-label="${esc(o.label)}">${esc(o.label)}</button>`).join("");
      else if (req.kind === "question") acts = `<button class="btn small" data-act="thread">${esc(t("대화에서 답하기"))}</button>`;
      else acts = `<button class="btn primary small" data-act="allow" data-id="${m.id}">${esc(t("허용"))}</button><button class="btn small" data-act="deny" data-id="${m.id}">${esc(t("거절"))}</button><button class="btn ghost small" data-act="thread">${esc(t("자세히"))}</button>`;
    }
    return `<div class="bc-req${pending ? " pending" : ""}"><div class="bc-req-top"><i class="bc-dot${pending ? " needs" : ""}"></i><b>${esc(t(m.title || "승인을 기다려요"))}</b><span class="is-grow"></span><span class="bc-time">${esc(pending ? clock(m.createdAt) : t(doneText))}</span></div>` +
      (req.tool ? `<div class="bc-req-tool">${esc(req.tool)}</div>` : "") + (req.summary ? `<pre class="bc-req-sum">${esc(req.summary)}</pre>` : "") +
      (q ? `<div class="bc-req-q">${esc(q.question)}</div>` : "") + (acts ? `<div class="bc-req-acts">${acts}</div>` : "") + `</div>`;
  }
  return line(m.level === "error" ? '<i class="bc-dot" style="background:var(--error)"></i>' : '<i class="bc-dot muted"></i>', `<span class="bc-muted${m.level === "error" ? " err" : ""}">${esc(m.body ? t(m.body) : "")}</span><span class="bc-time">${esc(clock(m.createdAt))}</span>`, "muted");
}

// ── 오른쪽 패널 ──
function panelHtml(ch) {
  const n = needsYou(ch.id);
  const tabs = `<div class="bp-tabs">${[["home", icons.house({ size: 13 }), t("홈"), n], ["auto", icons.calendarClock({ size: 13 }), t("자동화"), 0], ["files", icons.folder({ size: 13 }), t("파일"), 0], ["connect", icons.plug({ size: 13 }), t("연결"), 0]]
    .map(([k, ic, l, c]) => `<button class="bp-tab${st.panel === k ? " on" : ""}" data-act="panel" data-tab="${k}">${ic}<span>${esc(l)}</span>${c ? `<i class="bp-count">${c}</i>` : ""}</button>`).join("")}` +
    `<span class="is-grow"></span><button class="ic-btn" data-act="settings" title="${esc(t("봇 설정"))}">${icons.ellipsis({ size: 15 })}</button></div>`;
  let body = "";
  if (st.panel === "auto") body = autosHtml(ch);
  else if (st.panel === "files") body = `<div data-bfiles></div>`;
  else if (st.panel === "connect") body = connectHtml(ch);
  else if (st.itemOpen != null) body = itemDetailHtml(ch, st.itemOpen);
  else body = homeHtml(ch);
  return `${tabs}<div class="bp-body">${body}</div>`;
}

function homeHtml(ch) {
  const list = st.items.get(ch.id);
  const head = `<div class="bp-bot">${botAvatarHtml(ch, 40)}<div class="bp-bot-main"><b>${esc(ch.name)}</b>${ch.description ? `<span>${esc(ch.description)}</span>` : ""}</div></div>` +
    `<button class="bp-runs" data-act="settings">${icons.monitor({ size: 12 })}<span>${esc(runsOnText(ch))}</span></button>`;
  const addRow = `<div class="bp-reply standalone bp-additem">${icons.plus({ size: 12 })}<input class="bp-reply-input" data-n="new" maxlength="200" placeholder="${esc(t("할 일 추가 — Enter 로 맡기기, ⌥Enter 로 나중에"))}"></div>`;
  if (!list) return head + `<div class="bc-loading">${icons.loader({ size: 16 })}</div>`;
  const row = (it) => `<button class="bp-row${it.status === "needs_you" ? " needs" : ""}" data-act="item" data-n="${it.number}">` +
    `<span class="bp-row-ic">${it.status === "needs_you" ? '<i class="bc-dot needs"></i>' : it.status === "in_progress" ? `<span class="bc-spin">${icons.loader({ size: 12 })}</span>` : it.status === "done" ? icons.circleCheck({ size: 13 }) : icons.circleDashed({ size: 13 })}</span>` +
    `<span class="bp-row-t">${esc(it.title)}</span><span class="bp-row-n">#${it.number}</span></button>`;
  let html = head + addRow;
  let any = false;
  for (const [s, label] of SECTIONS) {
    const items = list.filter((x) => x.status === s).sort((a, b) => b.number - a.number);
    if (!items.length) continue;
    any = true;
    html += s === "needs_you"
      ? `<div class="bp-sec"><div class="bp-sec-h">${esc(t(label))}<i class="bp-count">${items.length}</i></div>${items.map(needCardHtml).join("")}</div>`
      : `<div class="bp-sec"><div class="bp-sec-h">${esc(t(label))}</div>${items.map(row).join("")}</div>`;
  }
  const closed = list.filter((x) => !OPEN.includes(x.status));
  const next = (st.automations.get(ch.id) || []).filter((a) => a.enabled && a.kind === "schedule" && a.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt)).slice(0, 3);
  if (next.length) html += `<div class="bp-sec"><div class="bp-sec-h">${esc(t("다음 예정"))}</div>${next.map((a) => `<button class="bp-row" data-act="auto-edit" data-id="${a.id}"><span class="bp-row-ic">${icons.calendarClock({ size: 12 })}</span><span class="bp-row-t">${esc(a.name)}</span><span class="bp-row-n">${esc(clock(a.nextRunAt))}</span></button>`).join("")}</div>`;
  if (!any) html += `<div class="bp-none">${esc(t("열린 할 일이 없어요. 봇이 맡은 일과 결정이 필요한 일이 여기에 쌓여요."))}</div>`;
  if (closed.length) html += `<div class="bp-sec"><button class="bp-sec-h fold" data-act="closed">${st.showClosed ? icons.chevronDown({ size: 12 }) : icons.chevronRight({ size: 12 })}${esc(t("끝난 일"))}<i class="bp-count">${closed.length}</i></button>${st.showClosed ? closed.map(row).join("") : ""}</div>`;
  return html;
}

function askHtml(it) {
  if (!it.ask) return "";
  return `<div class="bp-ask"><div class="bp-ask-q"><i class="bc-dot needs"></i><span>${esc(it.ask.question)}</span></div>` +
    ((it.ask.options || []).length ? `<div class="bp-ask-opts">${it.ask.options.map((o, i) => `<button class="bp-opt" data-act="item-opt" data-n="${it.number}" data-v="${esc(o)}">${esc(o)}${it.ask.recommended === i + 1 ? `<em>${esc(t("추천"))}</em>` : ""}</button>`).join("")}</div>` : "") +
    `<div class="bp-reply">${icons.edit({ size: 12 })}<input class="bp-reply-input" data-n="${it.number}" placeholder="${esc(t("직접 답하기"))}"></div></div>`;
}
function needCardHtml(it) {
  return `<div class="bp-need"><button class="bp-need-title" data-act="item" data-n="${it.number}"><span>#${it.number} ${esc(it.title)}</span>${icons.chevronRight({ size: 12 })}</button>${askHtml(it)}</div>`;
}

function itemDetailHtml(ch, n) {
  const back = `<button class="bp-back" data-act="item-back">${icons.arrowLeft({ size: 13 })}<span>${esc(t("홈"))}</span></button>`;
  const it = (st.items.get(ch.id) || []).find((x) => x.number === Number(n));
  if (!it) return back;
  const done = !OPEN.includes(it.status);
  const who = (a) => (a === "owner" ? t("나") : a === "bot" ? ch.name : t("시스템"));
  const pill = `<span class="bp-pill s-${it.status}">${it.status === "needs_you" ? '<i class="bc-dot needs"></i>' : ""}${esc(t(STATUS_TEXT[it.status] || it.status))}</span>`;
  return back +
    `<div class="bp-item-h"><span class="bp-item-n">#${it.number}</span> ${esc(it.title)}</div>` +
    `<div class="bp-item-meta">${pill}<span>${esc(clock(it.createdAt))}</span></div>` +
    (it.url ? `<div class="bp-links"><button class="bp-link" data-act="url" data-url="${esc(it.url)}">${icons.external({ size: 11 })}<span>${esc(it.url.replace(/^https?:\/\//, "").slice(0, 48))}</span></button></div>` : "") +
    `<dl class="bp-kv"><dt>${esc(t("대화"))}</dt><dd><button class="bp-link" data-act="panel-chat">${icons.house({ size: 11 })}<span>${esc(t("홈 채팅"))}</span></button></dd>` +
    (it.doneMeans ? `<dt>${esc(t("완료 조건"))}</dt><dd>${esc(it.doneMeans)}</dd>` : "") + `</dl>` +
    `<div class="bp-sec-h">${esc(t("활동"))}</div><div class="bp-acts">` +
    `<div class="bp-act"><span class="bp-act-ic">${icons.plus({ size: 11 })}</span><div class="bp-act-main"><b>${esc(ch.name)}</b> ${esc(t("할 일을 만들었어요"))}</div><span class="bc-time">${esc(clock(it.createdAt))}</span></div>` +
    (it.notes || []).map((x) => `<div class="bp-act"><span class="bp-act-ic">${x.actor === "owner" ? icons.user({ size: 11 }) : x.actor === "bot" ? icons.bot({ size: 11 }) : '<i class="bc-dot muted"></i>'}</span><div class="bp-act-main"><b>${esc(who(x.actor))}</b><div class="chat-md">${renderMarkdown(x.text)}</div></div><span class="bc-time">${esc(clock(x.at))}</span></div>`).join("") +
    `</div>` + (it.status === "needs_you" ? askHtml(it) : "") +
    (!done ? `${it.status !== "needs_you" ? `<div class="bp-reply standalone"><input class="bp-reply-input" data-n="${it.number}" placeholder="${esc(t("봇에게 의견 남기기"))}"></div>` : ""}` +
      `<div class="bp-item-acts"><button class="btn ghost small" data-act="item-status" data-n="${it.number}" data-s="canceled">${esc(t("취소"))}</button><button class="btn small" data-act="item-status" data-n="${it.number}" data-s="done">${icons.check({ size: 12 })}<span>${esc(t("완료로"))}</span></button></div>` : "");
}

function autosHtml(ch) {
  const list = st.automations.get(ch.id) || [];
  return `<p class="bp-p">${esc(t("알림이 오면 할 일을 만들고 바로 착수하거나, 정해진 요일·시각에 일을 시켜요."))}</p>` +
    (!ch.deviceId || !ch.cwd ? `<p class="bp-p warn">${esc(t("봇이 일할 PC·폴더를 정해야 자동화가 돌아가요"))}</p>` : "") +
    list.map((a) => `<div class="bp-auto${a.enabled ? "" : " off"}"><span class="bp-auto-ic">${a.kind === "schedule" ? icons.calendarClock({ size: 14 }) : icons.zap({ size: 14 })}</span>` +
      `<button class="bp-auto-main" data-act="auto-edit" data-id="${a.id}"><b>${esc(a.name)}</b><span>${esc(a.kind === "schedule" ? scheduleText(a.schedule) : eventText(a.filter))}${a.kind === "schedule" && a.enabled && a.nextRunAt ? ` · ${esc(t("다음"))} ${esc(clock(a.nextRunAt))}` : ""}</span></button>` +
      `<button class="ic-btn" data-act="auto-run" data-id="${a.id}" title="${esc(t("지금 실행"))}">${icons.play({ size: 12 })}</button>` +
      `<label class="bp-switch" title="${esc(t("켜기"))}"><input type="checkbox" data-act="auto-toggle" data-id="${a.id}"${a.enabled ? " checked" : ""}><span></span></label></div>`).join("") +
    `<button class="bp-add" data-act="auto-new">${icons.plus({ size: 13 })}<span>${esc(t("자동화 추가"))}</span></button>`;
}

function connectHtml(ch) {
  const copyRow = (label, value, key) => `<div class="bp-field"><label>${esc(label)}</label><button class="bp-copy mono" data-copy="${key}"><span>${esc(value)}</span>${icons.copy({ size: 12 })}</button></div>`;
  return `<div class="bp-sec-h">${icons.webhook({ size: 12 })}${esc(t("받기 — 웹훅"))}</div>` +
    `<p class="bp-p">${esc(t("이 주소로 POST 하면 봇에게 알림이 와요. GitHub·Linear·Sentry·Vercel 에 그대로 넣어도 각 서비스의 원래 모양을 알아서 읽어요."))}</p>` +
    copyRow(t("웹훅 URL"), ch.webhookUrl, "url") +
    `<div class="bp-btns"><button class="btn small" data-copy="guide">${icons.copy({ size: 12 })}<span>${esc(t("에이전트용 안내문 복사"))}</span></button><button class="btn small" data-act="test">${esc(t("테스트 알림"))}</button><button class="btn ghost small" data-act="docs">${esc(t("문서"))}</button></div>` +
    `<label class="bp-check"><input type="checkbox" data-act="secret"${ch.webhookSecret ? " checked" : ""}><span>${esc(t("서명 검증"))}<em>${esc(t("켜면 서명이 맞는 요청만 받아요"))}</em></span></label>` +
    (ch.webhookSecret ? copyRow(t("서명 비밀값(서비스의 Secret 칸에)"), ch.webhookSecret, "secret") + `<div class="bp-btns"><input class="tk-input" data-own style="flex:1" placeholder="${esc(t("서비스가 정한 비밀값 넣기(Linear·Sentry·Vercel)"))}"><button class="btn small" data-act="own">${esc(t("바꾸기"))}</button></div>` : "") +
    `<button class="btn ghost small" data-act="rotate">${esc(t("URL 새로 만들기"))}</button>` +
    `<div class="bp-sec-h">${icons.reply({ size: 12 })}${esc(t("바깥에서 부르기"))}</div><div data-outside></div>` +
    (ch.deviceId ? `<div class="bp-sec-h">${icons.plug({ size: 12 })}${esc(t("행동 — 공식 MCP"))}<span class="is-grow"></span><button class="btn ghost small" data-act="mcp-refresh">${esc(t("다시 확인"))}</button></div>` +
      `<p class="bp-p">${esc(t("각 서비스가 운영하는 MCP 서버를 봇의 PC 에 있는 claude 에 붙여요. 로그인 정보는 그 PC 에만 남아요."))}</p><div class="bp-mcp" data-mcp></div>` : "");
}

// ── 동작 ──
async function send() {
  const ch = sel();
  const text = st.draft.trim();
  if (!ch || !text) return;
  if (!ch.deviceId || !ch.cwd) { openSettings(ch); return; }
  const keep = { draft: st.draft, refs: st.refs.slice() };
  st.draft = ""; st.refs = [];
  draw(true);
  try {
    const r = await call("POST", `/${ch.id}/messages`, { text, refs: keep.refs.length ? keep.refs : undefined }, 75);
    if (r.message) putMessage(r.message);
    if (r.channel) upsert(r.channel);
    draw(true);
  } catch (e) {
    st.draft = keep.draft; st.refs = keep.refs;
    toast(errText(e));
    void loadMessages(ch.id);
  }
}
function openThread() {
  const ch = sel();
  if (!ch || !ch.threadId) return;
  const w = state.workspaces.find((x) => String(x.hostDeviceId) === String(ch.deviceId) && sameCwd(x.localPath, ch.cwd)) || state.workspaces.find((x) => sameCwd(x.localPath, ch.cwd));
  if (!w) { toast(t("이 폴더가 워크스페이스에 없어요")); return; }
  S.setActive(w.id, { allowTask: true });
  S.setView("workspace");
  requestAnimationFrame(() => { import("./workspace-view.js").then((m) => m.openConvTab(String(ch.threadId), ch.name)).catch(() => {}); });
}
async function respond(msgId, decision, answers) {
  const ch = sel();
  const m = ch && (st.messages.get(ch.id) || []).find((x) => x.id === Number(msgId));
  const req = m && m.meta && m.meta.request;
  if (!req) return;
  try {
    await call("POST", `/${ch.id}/requests/${encodeURIComponent(req.id)}`, answers ? { decision: "answer", answers } : { decision }, 20);
    m.meta = { ...m.meta, request: { ...req, status: answers ? "answered" : (decision === "allow" ? "allowed" : "denied") } };
    draw();
  } catch (e) { toast(errText(e)); }
}
async function loadOlder() {
  const ch = sel();
  const cur = ch && st.messages.get(ch.id);
  if (!cur || !cur.length) return;
  try {
    const r = await call("GET", `/${ch.id}/messages?before=${cur[0].id}&limit=80`);
    st.messages.set(ch.id, [...(r.messages || []), ...cur]);
    st.hasMore.set(ch.id, !!r.hasMore);
    draw();
  } catch (e) { toast(errText(e)); }
}
async function addItem(title, start) {
  const ch = sel();
  if (!ch || !title) return;
  if (start && (!ch.deviceId || !ch.cwd)) { toast(t("봇이 일할 PC·폴더를 먼저 정해 주세요")); return; }
  try {
    const r = await call("POST", `/${ch.id}/items`, { title, start }, 40);
    if (r.item) putItem(r.item);
    st.itemDrafts.delete("new");
    toast(start ? t("봇에게 맡겼어요") : t("다음에 할 일에 넣었어요"));
  } catch (e) { toast(errText(e)); void loadItems(ch.id); }
  draw(); S.emit();
}

// ── 파일 — 봇이 일하는 폴더를 본다(읽기만) ──
const homeRel = (c) => String(c || "").replace(/^~\/?/, "").replace(/^\/(?:Users|home)\/[^/]+\/?/, "").replace(/\/+$/, "");
const bf = { chId: null, dir: "", cache: new Map(), err: "" };
async function paintFiles() {
  const ch = sel(); const host = el?.querySelector("[data-bfiles]");
  if (!ch || !host) return;
  if (!ch.deviceId || !ch.cwd) { host.innerHTML = `<p class="bp-p warn">${esc(t("봇이 일할 PC·폴더를 먼저 정해 주세요"))}</p>`; return; }
  if (bf.chId !== ch.id) { bf.chId = ch.id; bf.dir = ""; bf.cache.clear(); bf.err = ""; }
  const root = homeRel(ch.cwd);
  const key = bf.dir;
  if (!bf.cache.has("*")) {
    host.innerHTML = `<div class="bc-loading">${icons.loader({ size: 16 })}</div>`;
    try {
      const { makeRemoteFs } = await import("./remote-fs.js");
      const mine = state.daemon && Number(state.daemon.deviceId) === Number(ch.deviceId);
      bf.fs = mine ? api : makeRemoteFs(ch.deviceId);
      bf.cache.set("*", await bf.fs.fsTree(root, 6));
    } catch (e) { if (bf.chId === ch.id) host.innerHTML = `<p class="bp-p warn">${esc(errText(e))}</p><button class="btn ghost small" data-act="files-reload">${esc(t("다시 확인"))}</button>`; return; }
    if (bf.chId !== ch.id || !el?.querySelector("[data-bfiles]")) return;
  }
  let nodes = bf.cache.get("*") || [];
  for (const part of key ? key.split("/") : []) { const n = nodes.find((x) => x.name === part && x.dir); nodes = (n && n.children) || []; }
  const rows = nodes.slice().sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || String(a.name).localeCompare(b.name)).slice(0, 500);
  const h2 = el.querySelector("[data-bfiles]");
  h2.innerHTML = `<div class="bp-sec-h"><button class="bp-back" data-act="files-dir" data-d="" style="margin:0">${esc(root.split("/").pop() || "~")}</button>${key.split("/").filter(Boolean).map((p, i, a) => ` / <button class="bp-back" style="margin:0" data-act="files-dir" data-d="${esc(a.slice(0, i + 1).join("/"))}">${esc(p)}</button>`).join("")}<span class="is-grow"></span><button class="ic-btn" data-act="files-reload" title="${esc(t("다시 확인"))}">${icons.refresh({ size: 12 })}</button></div>` +
    (rows.length ? rows.map((n) => `<button class="bp-row" data-act="${n.dir ? "files-dir" : "files-open"}" data-d="${esc(key ? key + "/" + n.name : n.name)}"><span class="bp-row-ic">${(n.dir ? icons.folder : icons.file)({ size: 13 })}</span><span class="bp-row-t">${esc(n.name)}</span></button>`).join("") : `<div class="bp-none">${esc(t("빈 폴더예요"))}</div>`);
}
async function openBotFile(rel) {
  const ch = sel(); if (!ch || !bf.fs) return;
  const { openDialog, btn } = await import("./git-dialogs.js");
  const d = openDialog({ title: rel, wide: true });
  const pre = document.createElement("pre"); pre.className = "bp-file"; pre.textContent = t("여는 중…"); d.body.append(pre);
  d.foot.append(btn(t("닫기"), "", d.close));
  try { const s = String(await bf.fs.fsRead(`${homeRel(ch.cwd)}/${rel}`)); pre.textContent = s.length > 200000 ? s.slice(0, 200000) + "\n…" : s; }
  catch (e) { pre.textContent = String((e && e.message) || e); }
}

async function itemAnswer(n, body) {
  const ch = sel();
  if (!ch) return;
  try {
    const r = await call("POST", `/${ch.id}/items/${n}/answer`, body, 40);
    if (r.item) putItem(r.item);
    if (body.text) { st.itemDrafts.delete(String(n)); toast(t("봇에게 전했어요")); }
    draw(); S.emit();
  } catch (e) { toast(errText(e)); void loadItems(ch.id); }
}
async function copyText(v) { try { await navigator.clipboard.writeText(v); toast(t("복사했어요")); } catch (_) { toast(t("복사하지 못했어요")); } }

let mcpServers = null;
let mcpFor = null;
let mcpBusy = false;
async function paintMcp(refresh) {
  const ch = sel();
  const box = el && el.querySelector("[data-mcp]");
  if (!ch || !box) return;
  if (mcpFor !== ch.deviceId) { mcpServers = null; mcpFor = ch.deviceId; }
  const { mcp: catalog } = await templates();
  if (refresh || (mcpServers == null && !mcpBusy)) {
    mcpBusy = true;
    box.innerHTML = `<div class="bc-loading">${icons.loader({ size: 14 })}</div>`;
    try { const r = await api.backApiAsync("POST", "/api/daemon/mcp", { method: "mcp.list", params: {}, hostDeviceId: ch.deviceId }, 100); mcpServers = r.servers || []; } catch (e) { mcpServers = mcpServers || []; toast(errText(e)); }
    mcpBusy = false;
  }
  const find = (c) => (mcpServers || []).find((x) => x.name === c.id || (x.url && x.url.replace(/\/+$/, "") === c.url.replace(/\/+$/, "")));
  const stText = (x) => (x.status === "connected" ? t("연결됨") : x.status === "needs_auth" ? t("로그인 필요") : x.status === "failed" ? t("연결 실패") : t("확인 필요"));
  const cur = el && el.querySelector("[data-mcp]");
  if (!cur) return;
  cur.innerHTML = (catalog || []).map((c) => {
    const x = mcpServers ? find(c) : null;
    const dot = x ? `<i class="bc-dot" style="background:${x.status === "connected" ? "var(--success)" : x.status === "failed" ? "var(--error)" : "var(--warn)"}"></i><span class="bc-time">${esc(stText(x))}</span>` : "";
    const act = mcpServers == null ? "" : !x ? `<button class="btn small" data-mcp-add="${esc(c.id)}">${esc(t("추가"))}</button>`
      : (x.status === "needs_auth" || x.status === "failed") ? `<button class="btn small" data-mcp-login="${esc(x.name)}">${esc(t("로그인"))}</button>`
      : `<button class="ic-btn" data-mcp-rm="${esc(x.name)}" title="${esc(t("지우기"))}">${icons.trash({ size: 13 })}</button>`;
    return `<div class="bp-mcp-row"><div class="is-grow"><div class="bp-mcp-name"><b>${esc(c.name)}</b>${dot}</div><em>${esc(t(c.what))}</em></div>${act}</div>`;
  }).join("");
}
async function mcpAct(kind, name) {
  const ch = sel();
  if (!ch) return;
  const mcp = (method, params, secs) => api.backApiAsync("POST", "/api/daemon/mcp", { method, params, hostDeviceId: ch.deviceId }, secs);
  try {
    const { mcp: catalog } = await templates();
    if (kind === "add") { const c = catalog.find((x) => x.id === name); await mcp("mcp.add", { name: c.id, url: c.url, transport: c.transport || "http" }, 60); toast(t("PC 에 추가했어요. 로그인이 필요하면 로그인하세요")); }
    else if (kind === "login") { await mcp("mcp.loginStart", { name, browser: true }, 30); toast(t("PC 의 브라우저에서 로그인을 마치세요")); }
    else if (kind === "rm") await mcp("mcp.remove", { name }, 60);
  } catch (e) { toast(errText(e)); }
  await paintMcp(true);
}

function onChange(e) {
  const b = e.target;
  const ch = sel();
  if (!ch) return;
  if (b.dataset.act === "auto-toggle") {
    call("PATCH", `/${ch.id}/automations/${b.dataset.id}`, { enabled: b.checked }).then((r) => { putAuto(r.automation); draw(); }).catch((err) => { toast(errText(err)); draw(); });
  } else if (b.dataset.act === "secret") {
    call("PATCH", `/${ch.id}`, { webhookSecret: b.checked ? true : null }).then((r) => { upsert(r.channel); draw(); }).catch((err) => toast(errText(err)));
  }
}

function onClick(e) {
  const ch = sel();
  const cp = e.target.closest("[data-copy]");
  if (cp && ch) { const k = cp.dataset.copy; void copyText(k === "url" ? ch.webhookUrl : k === "secret" ? ch.webhookSecret : agentGuideText(ch)); return; }
  const add = e.target.closest("[data-mcp-add]"); if (add) { void mcpAct("add", add.dataset.mcpAdd); return; }
  const lg = e.target.closest("[data-mcp-login]"); if (lg) { void mcpAct("login", lg.dataset.mcpLogin); return; }
  const rm = e.target.closest("[data-mcp-rm]"); if (rm) { void mcpAct("rm", rm.dataset.mcpRm); return; }
  const b = e.target.closest("[data-act]");
  if (!b || b.tagName === "INPUT") return;
  switch (b.dataset.act) {
    case "new": openCreate(null); break;
    case "templates": void openTemplates(); break;
    case "settings": if (ch) openSettings(ch); break;
    case "send": void send(); break;
    case "thread": openThread(); break;
    case "older": void loadOlder(); break;
    case "interrupt": if (ch) call("POST", `/${ch.id}/interrupt`).catch((err) => toast(errText(err))); break;
    case "url": open(b.dataset.url); break;
    case "docs": if (ch) open(docsUrlOf(ch.webhookUrl)); break;
    case "test": if (ch) call("POST", `/${ch.id}/test`).then(() => toast(t("테스트 알림을 보냈어요"))).catch((err) => toast(errText(err))); break;
    case "rotate": if (ch) confirmDialog({ title: t("웹훅 URL 을 새로 만들까요?"), message: t("지금 URL 을 쓰는 서비스는 더 이상 보낼 수 없어요. 새 URL 로 바꿔 넣어야 해요."), confirmLabel: t("새로 만들기") })
      .then(() => call("POST", `/${ch.id}/token`)).then((r) => { upsert(r.channel); draw(); toast(t("새 URL 을 만들었어요")); }).catch((err) => toast(errText(err))); break;
    case "own": { const v = (el.querySelector("[data-own]")?.value || "").trim(); if (ch && v) call("PATCH", `/${ch.id}`, { webhookSecret: v }).then((r) => { upsert(r.channel); draw(); toast(t("저장했어요")); }).catch((err) => toast(errText(err))); break; }
    case "mcp-refresh": void paintMcp(true); break;
    case "unref": st.refs = st.refs.filter((x) => x !== Number(b.dataset.id)); draw(); break;
    case "ask": {
      const id = Number(b.dataset.id);
      if (!st.refs.includes(id)) st.refs = [...st.refs, id].slice(-5);
      if (!st.draft.trim()) st.draft = t("이 알림 원인을 찾아서 고쳐 줘");
      draw();
      const input = el.querySelector(".bc-input");
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      el.querySelector(".bc-send")?.classList.toggle("on", !!st.draft.trim());
      break;
    }
    case "files-dir": bf.dir = b.dataset.d || ""; void paintFiles(); break;
    case "files-open": void openBotFile(b.dataset.d); break;
    case "files-reload": bf.cache.clear(); void paintFiles(); break;
    case "panel": st.panel = b.dataset.tab; st.itemOpen = null; draw(); break;
    case "panel-chat": el.querySelector(".bc-input")?.focus(); break;
    case "item": st.panel = "home"; st.itemOpen = Number(b.dataset.n); draw(); break;
    case "item-back": st.itemOpen = null; draw(); break;
    case "closed": st.showClosed = !st.showClosed; draw(); break;
    case "item-opt": void itemAnswer(b.dataset.n, { text: b.dataset.v }); break;
    case "item-status": void itemAnswer(b.dataset.n, { status: b.dataset.s }); break;
    case "auto-new": if (ch) openAutomation(ch, null); break;
    case "auto-edit": { const a = ch && (st.automations.get(ch.id) || []).find((x) => x.id === Number(b.dataset.id)); if (a) openAutomation(ch, a); break; }
    case "auto-run": if (ch) call("POST", `/${ch.id}/automations/${b.dataset.id}/run`, null, 75).then(() => toast(t("봇에게 맡겼어요"))).catch((err) => toast(errText(err))); break;
    case "allow": void respond(b.dataset.id, "allow"); break;
    case "deny": void respond(b.dataset.id, "deny"); break;
    case "answer": {
      const m = ch && (st.messages.get(ch.id) || []).find((x) => x.id === Number(b.dataset.id));
      const q = m && m.meta && m.meta.request && m.meta.request.questions && m.meta.request.questions[0];
      if (q) void respond(b.dataset.id, "answer", { [q.question]: b.dataset.label });
      break;
    }
    default: break;
  }
}

// ── 대화상자 ──
function closeModal() { if (modal) { modal.remove(); modal = null; } }
function modalShell(title, inner, cls) {
  closeModal();
  modal = document.createElement("div");
  modal.className = "ch-modal-bd";
  modal.innerHTML = `<div class="ch-modal bm-modal ${cls || ""}" role="dialog"><div class="ch-modal-h"><b>${esc(title)}</b><button class="ic-btn" data-x>${icons.x({ size: 13 })}</button></div><div class="ch-modal-b">${inner}</div></div>`;
  modal.addEventListener("mousedown", (e) => { if (e.target === modal) closeModal(); });
  modal.querySelector("[data-x]").addEventListener("click", closeModal);
  modal.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeModal(); el?.focus?.(); } });
  document.body.appendChild(modal);
  return modal;
}
function opt(v, n, cur) { return `<option value="${esc(v)}"${String(cur) === String(v) ? " selected" : ""}>${esc(n)}</option>`; }
function foldersOf(dev) {
  return (dev ? S.workspacesForDevice(dev) : []).filter((w) => w.localPath && !/(^|\/)\.codingpt\//.test(w.localPath))
    .map((w) => ({ cwd: w.localPath, name: S.wsDisplayName(w) })).filter((x, i, a) => a.findIndex((y) => y.cwd === x.cwd) === i);
}
/** 실행 위치 — PC · 폴더 · 권한 드롭다운 세 개(참고 앱 "Runs on"). */
const BOT_AGENTS = ["claude", "codex", "local"];
function runsOnFields(deviceId, cwd, mode, agent = "claude", model = "") {
  const pcs = S.pcDevices().filter((d) => d.runnerKind !== "cloud");
  const stale = deviceId != null && !pcs.some((d) => String(d.id) === String(deviceId));
  const f = foldersOf(deviceId);
  const hit = cwd ? f.find((x) => sameCwd(x.cwd, cwd)) : null;
  if (hit) cwd = hit.cwd; else if (cwd) f.unshift({ cwd, name: cwd.split("/").pop() });
  return `<div class="bm-runs"><label class="bm-lbl">${esc(t("실행 위치"))}</label><div class="bm-runs-row">` +
    `<select class="tk-input" name="device">${opt("", t("정하지 않음 — 알림만 받기"), deviceId == null ? "" : deviceId)}${stale ? opt(deviceId, t("연결이 끊긴 PC"), deviceId) : ""}${pcs.map((d) => opt(d.id, `${d.name}${d.online ? "" : ` (${t("꺼져 있음")})`}`, deviceId)).join("")}</select>` +
    `<select class="tk-input" name="cwd"${deviceId == null ? " disabled" : ""}>${f.length ? f.map((x) => opt(x.cwd, x.name, cwd || f[0].cwd)).join("") : opt("", deviceId == null ? t("폴더") : t("워크스페이스가 없어요"), "")}</select>` +
    `<select class="tk-input" name="mode"${deviceId == null ? " disabled" : ""}>${MODE_OPTS.map(([v, n]) => opt(v, t(n), mode || "default")).join("")}</select></div>` +
    // 어떤 AI 로 일할지 — 그 PC 에 있는 것 중에서(Claude·Codex·로컬 모델 › 받아 둔 모델). 목록은 bindRunsOn 이 채운다.
    `<div class="bm-runs-row bm-agent-row" data-agent="${esc(agent || "claude")}" data-model="${esc(model || "")}"><span class="bm-ag-logo">${agentMarkHtml(agent || "claude", { size: 16 }) || ""}</span>` +
    `<select class="tk-input" name="agent"${deviceId == null ? " disabled" : ""}>${BOT_AGENTS.map((v) => opt(v, v === "local" ? t("로컬 모델") : v === "codex" ? "Codex" : "Claude", agent || "claude")).join("")}</select>` +
    `<select class="tk-input" name="model"${deviceId == null ? " disabled" : ""}>${opt(model || "", model ? (agent === "local" ? localModelShort(model) : model) : t("기본 모델"), model || "")}</select></div></div>`;
}
/** 그 PC 의 에이전트 목록(설치·모델)으로 에이전트/모델 칸을 채운다. 옛 데몬·꺼진 PC 면 지금 값만 남긴다. */
async function fillBotAgents(m, deviceId) {
  const row = m.querySelector(".bm-agent-row");
  if (!row || deviceId == null) return;
  let list = null;
  try { const r = isLocalHostId(state, deviceId) ? await loadAgents(false) : await agentsRemote(deviceId); list = (r && r.agents) || []; } catch (_) { return; }
  if (!row.isConnected) return;
  const agSel = row.querySelector("[name=agent]");
  const mSel = row.querySelector("[name=model]");
  const avail = list.filter((a) => a && a.installed && BOT_AGENTS.includes(a.id));
  const paintModels = () => {
    const a = agSel.value;
    row.querySelector(".bm-ag-logo").innerHTML = agentMarkHtml(a, { size: 16 }) || "";
    const ag = avail.find((x) => x.id === a);
    const models = (ag && ag.models) || [];
    const cur = row.dataset.agent === a ? row.dataset.model : "";
    const opts = [...(a === "local" ? [] : [["", t("기본 모델")]]), ...(cur && !models.some((x) => x.id === cur) ? [[cur, a === "local" ? localModelShort(cur) : cur]] : []), ...models.map((x) => [x.id, x.label])];
    mSel.innerHTML = opts.map(([v, n]) => opt(v, n, cur || (opts[0] ? opts[0][0] : ""))).join("");
    mSel.disabled = !opts.length;
  };
  if (avail.length) {
    const cur = agSel.value;
    agSel.innerHTML = avail.map((a) => opt(a.id, a.id === "local" ? t("로컬 모델") : a.name || a.id, cur)).join("") + (avail.some((a) => a.id === cur) ? "" : opt(cur, cur === "local" ? t("로컬 모델") : cur, cur));
  }
  agSel.addEventListener("change", paintModels);
  paintModels();
}
function bindRunsOn(m) {
  const dev = m.querySelector("[name=device]");
  dev.addEventListener("change", () => {
    const d = dev.value ? Number(dev.value) : null;
    m.querySelector(".bm-runs").outerHTML = runsOnFields(d, null, m.querySelector("[name=mode]").value, m.querySelector("[name=agent]")?.value || "claude", "");
    bindRunsOn(m);
  });
  const d0 = dev.value ? Number(dev.value) : null;
  void fillBotAgents(m, d0);
}
function readRunsOn(m) {
  const d = m.querySelector("[name=device]").value;
  const deviceId = d ? Number(d) : null;
  const ag = m.querySelector("[name=agent]");
  const md = m.querySelector("[name=model]");
  return { deviceId, cwd: deviceId ? cwdToWire(m.querySelector("[name=cwd]").value || null) : null, agentMode: m.querySelector("[name=mode]").value,
    ...(deviceId && ag ? { agent: ag.value || "claude", agentModel: (md && md.value) || null } : {}) };
}
function pictureButton(avatar) {
  return `<button type="button" class="bm-pic" data-pic title="${esc(t("프로필 바꾸기"))}">${botAvatarHtml({ avatar }, 56)}<i class="bm-pic-edit">${icons.edit({ size: 11 })}</i></button>`;
}
function bindPicture(m, get, set) {
  m.querySelector("[data-pic]").addEventListener("click", (e) => {
    e.preventDefault();
    const prev = m.querySelector(".bm-pics");
    if (prev) { prev.remove(); return; }
    const pop = document.createElement("div");
    pop.className = "bm-pics";
    pop.innerHTML = MASCOTS.map((a) => `<button type="button" data-a="${a}" class="${get() === a ? "on" : ""}">${botAvatarHtml({ avatar: a }, 40)}</button>`).join("");
    pop.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-a]"); if (!b) return;
      set(b.dataset.a);
      m.querySelector("[data-pic]").outerHTML = pictureButton(b.dataset.a);
      pop.remove();
      bindPicture(m, get, set);
    });
    m.querySelector(".bm-head").after(pop);
  });
}

/** 새 봇(참고 앱 NewBotDialog): 사진·이름(제목형) · 목적 · 실행 위치 · 푸터 [템플릿][만들기]. tpl = 템플릿에서 왔으면. */
function openCreate(tpl) {
  const pcs = S.pcDevices().filter((d) => d.runnerKind !== "cloud");
  let avatar = MASCOTS[Math.floor(Math.random() * MASCOTS.length)];
  const deviceId = pcs.length ? Number(S.activeDeviceId() || pcs[0].id) : null;
  const m = modalShell(t("새 봇"),
    `<div class="bm-head">${pictureButton(avatar)}<input class="bm-name" name="name" maxlength="60" placeholder="${esc(t("이름"))}" value="${esc(tpl ? t(tpl.name) : "")}" autocomplete="off" spellcheck="false"></div>` +
    `<textarea class="tk-input bm-purpose" name="purpose" rows="2" maxlength="300" placeholder="${esc(t("무슨 일을 맡길까요? 예: 결제 서버 오류가 오면 원인을 찾아 보고"))}">${esc(tpl ? t(tpl.line) : "")}</textarea>` +
    (tpl ? `<div class="bm-tpl">${icons.layoutTemplate({ size: 12 })}<span>${esc(t(tpl.name))}</span>${[...tpl.events, ...tpl.schedules].map((x) => `<em>${esc(t(x))}</em>`).join("")}</div>` : "") +
    runsOnFields(deviceId, null, "default") +
    `<div class="ch-modal-f">${tpl ? "" : `<button class="btn ghost" data-tpl>${icons.layoutTemplate({ size: 13 })}<span>${esc(t("템플릿"))}</span></button>`}<span class="is-grow"></span><button class="btn primary" data-save>${esc(t("만들기"))}</button></div>`, "bm-create");
  bindRunsOn(m);
  bindPicture(m, () => avatar, (a) => { avatar = a; });
  setTimeout(() => m.querySelector("[name=name]").focus(), 20);
  m.querySelector("[data-tpl]")?.addEventListener("click", () => { void openTemplates(); });
  const save = async (ev) => {
    if (ev) ev.preventDefault();
    const nm = m.querySelector("[name=name]");
    const name = nm.value.trim();
    if (!name) { nm.classList.add("invalid"); nm.focus(); return; }
    const body = { name, description: m.querySelector("[name=purpose]").value.trim() || undefined, avatar, ...readRunsOn(m) };
    if (tpl) { body.template = tpl.id; try { body.tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) { /* noop */ } }
    const btn = m.querySelector("[data-save]"); btn.disabled = true;
    try {
      const r = await call("POST", "", body);
      upsert(r.channel); closeModal(); selectChannel(r.channel.id); S.emit();
    } catch (e) { btn.disabled = false; toast(errText(e)); }
  };
  m.querySelector("[data-save]").addEventListener("click", save);
  m.querySelector("[name=name]").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) void save(e); });
}

/** 템플릿 갤러리 — 카드에서 고르면 새 봇 대화상자가 채워져 열린다. */
async function openTemplates() {
  const { templates: list } = await templates();
  const m = modalShell(t("템플릿"),
    `<div class="bm-gallery">${(list || []).map((x) => `<button class="bm-card" data-id="${esc(x.id)}"><b>${esc(t(x.name))}</b><span>${esc(t(x.line))}</span>` +
      `<em>${[...x.events, ...x.schedules].map((y) => esc(t(y))).join(" · ") || esc(t("직접 시킬 때만 일해요"))}</em></button>`).join("")}</div>`, "bm-wide");
  m.querySelector(".bm-gallery").addEventListener("click", (e) => {
    const b = e.target.closest("[data-id]"); if (!b) return;
    openCreate((list || []).find((x) => x.id === b.dataset.id));
  });
}

/** 봇 설정 — 사진·이름·목적 · 실행 위치 · 브랜치·푸시 · 성격·기억(접힘) · 지우기. */
function openSettings(ch) {
  let avatar = ch.avatar;
  const m = modalShell(t("봇 설정"),
    `<div class="bm-head">${pictureButton(avatar)}<input class="bm-name" name="name" maxlength="60" value="${esc(ch.name)}" autocomplete="off" spellcheck="false"></div>` +
    `<textarea class="tk-input bm-purpose" name="purpose" rows="2" maxlength="300" placeholder="${esc(t("무슨 일을 맡길까요?"))}">${esc(ch.description || "")}</textarea>` +
    `<label class="bm-lbl">${esc(t("성격·일하는 방식(SOUL)"))}</label><textarea class="tk-input" name="soul" rows="4" maxlength="8000" placeholder="${esc(t("비워 두면 봇이 첫 일을 마친 뒤 스스로 적어요"))}">${esc(ch.soul || "")}</textarea>` +
    `<label class="bm-lbl">${esc(t("기억(MEMORY)"))}</label><textarea class="tk-input mono" name="memory" rows="4" placeholder="${esc(t("봇이 배운 규칙·선호가 줄 단위로 쌓여요"))}">${esc(ch.memory || "")}</textarea>` +
    runsOnFields(ch.deviceId, ch.cwd, ch.agentMode, ch.agent || "claude", ch.agentModel || "") +
    `<label class="bp-check"><input type="checkbox" name="worktree"${ch.useWorktree ? " checked" : ""}><span>${esc(t("새 브랜치에서 작업"))}<em>${esc(t("지금 작업 중인 폴더를 건드리지 않아요(git 저장소만)"))}</em></span></label>` +
    `<label class="bp-check"><input type="checkbox" name="muted"${ch.muted ? " checked" : ""}><span>${esc(t("푸시 끄기"))}<em>${esc(t("알림은 쌓이고 폰은 울리지 않아요"))}</em></span></label>` +
    `<div class="ch-modal-f"><button class="btn ghost danger" data-del>${esc(t("봇 지우기"))}</button><span class="is-grow"></span><button class="btn primary" data-save>${esc(t("저장"))}</button></div>`);
  bindRunsOn(m);
  bindPicture(m, () => avatar, (a) => { avatar = a; });
  m.querySelector("[data-save]").addEventListener("click", async (ev) => {
    const name = m.querySelector("[name=name]").value.trim();
    if (!name) { m.querySelector("[name=name]").focus(); return; }
    const body = {
      name, description: m.querySelector("[name=purpose]").value.trim() || null, avatar, ...readRunsOn(m),
      useWorktree: m.querySelector("[name=worktree]").checked, muted: m.querySelector("[name=muted]").checked,
      soul: m.querySelector("[name=soul]").value.trim() || null, memory: m.querySelector("[name=memory]").value.trim() || null,
    };
    //  실행 위치는 바뀌었을 때만 보낸다(앱과 같은 규칙)
    if (body.deviceId === ch.deviceId && sameCwd(body.cwd, ch.cwd)) { delete body.deviceId; delete body.cwd; }
    ev.target.disabled = true;
    try { const r = await call("PATCH", `/${ch.id}`, body); upsert(r.channel); closeModal(); toast(t("저장했어요")); draw(); S.emit(); }
    catch (e) { ev.target.disabled = false; toast(errText(e)); }
  });
  m.querySelector("[data-del]").addEventListener("click", async () => {
    const ok = await confirmDialog({ title: t("이 봇을 지울까요?"), message: t("웹훅 URL 도 더 이상 받지 않아요. 대화·할 일·자동화도 함께 지워져요."), confirmLabel: t("지우기") });
    if (!ok) return;
    try {
      await call("DELETE", `/${ch.id}`);
      st.channels = st.channels.filter((c) => c.id !== ch.id);
      st.selected = st.channels[0] ? st.channels[0].id : null;
      closeModal(); draw(); S.emit();
    } catch (e) { toast(errText(e)); }
  });
}

function openAutomation(ch, a) {
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul"; } catch (_) { return "Asia/Seoul"; } })();
  const kind0 = a ? a.kind : "event";
  const days = (a && a.schedule && a.schedule.days) || [1, 2, 3, 4, 5];
  const m = modalShell(a ? t("자동화 고치기") : t("자동화 추가"),
    (a ? "" : `<div class="bm-seg"><label><input type="radio" name="kind" value="event"${kind0 === "event" ? " checked" : ""}><span>${icons.zap({ size: 12 })}${esc(t("알림이 오면"))}</span></label><label><input type="radio" name="kind" value="schedule"${kind0 === "schedule" ? " checked" : ""}><span>${icons.calendarClock({ size: 12 })}${esc(t("정해진 시각에"))}</span></label></div>`) +
    `<label class="bm-lbl">${esc(t("이름"))}</label><input class="tk-input" name="name" maxlength="80" value="${esc(a ? a.name : "")}" placeholder="${esc(t("예: 오류가 오면 원인 조사"))}">` +
    `<div class="k-event"><div class="bm-runs-row two"><div><label class="bm-lbl">${esc(t("어떤 알림에"))}</label><select class="tk-input" name="minLevel">${MIN_LEVELS.map(([v, n]) => opt(v, t(n), (a && a.filter && a.filter.minLevel) || "error")).join("")}</select></div>` +
    `<div><label class="bm-lbl">${esc(t("보낸 곳"))}</label><select class="tk-input" name="provider">${PROVIDERS.map(([v, n]) => opt(v, v ? n : t(n), (a && a.filter && a.filter.provider) || "")).join("")}</select></div></div>` +
    `<div class="ch-hint">${esc(t("같은 문제가 반복되면 열린 할 일에 기록만 하고, 더 심각해졌을 때만 다시 깨워요. 10분에 6번까지만 자동 착수해요."))}</div></div>` +
    `<div class="k-schedule"><label class="bm-lbl">${esc(t("요일"))}</label><div class="bot-days">${DAY_TEXT.map((d, i) => `<label><input type="checkbox" name="day" value="${i}"${days.includes(i) ? " checked" : ""}><span>${esc(t(d))}</span></label>`).join("")}</div>` +
    `<label class="bm-lbl">${esc(t("시각"))}</label><input class="tk-input" name="time" type="time" value="${esc((a && a.schedule && a.schedule.time) || "09:00")}" style="width:140px"><div class="ch-hint">${esc(t("시간대"))} · ${esc((a && a.schedule && a.schedule.tz) || tz)}</div></div>` +
    `<label class="bm-lbl">${esc(t("봇에게 시킬 일"))}</label><textarea class="tk-input" name="prompt" rows="4" maxlength="4000" placeholder="${esc(t("예: 원인을 찾아 보고해. 코드는 내가 동의하기 전에는 고치지 마."))}">${esc(a ? a.prompt : "")}</textarea>` +
    `<div class="ch-modal-f">${a ? `<button class="btn ghost danger" data-del>${esc(t("지우기"))}</button>` : ""}<span class="is-grow"></span><button class="btn primary" data-save>${esc(t("저장"))}</button></div>`);
  const kindOf = () => (a ? a.kind : m.querySelector("[name=kind]:checked").value);
  const sync = () => { m.querySelector(".k-event").hidden = kindOf() !== "event"; m.querySelector(".k-schedule").hidden = kindOf() !== "schedule"; };
  sync();
  m.querySelectorAll("[name=kind]").forEach((x) => x.addEventListener("change", sync));
  m.querySelector("[data-del]")?.addEventListener("click", async () => {
    try { await call("DELETE", `/${ch.id}/automations/${a.id}`); st.automations.set(ch.id, (st.automations.get(ch.id) || []).filter((x) => x.id !== a.id)); closeModal(); draw(); } catch (e) { toast(errText(e)); }
  });
  m.querySelector("[data-save]").addEventListener("click", async (ev) => {
    const kind = kindOf();
    const body = { kind, name: m.querySelector("[name=name]").value.trim() || (kind === "schedule" ? t("예약 실행") : t("알림이 오면 착수")), prompt: m.querySelector("[name=prompt]").value.trim() };
    if (kind === "schedule") {
      const ds = [...m.querySelectorAll("[name=day]:checked")].map((x) => Number(x.value));
      const time = m.querySelector("[name=time]").value;
      if (!ds.length || !/^\d{2}:\d{2}$/.test(time)) { toast(t("요일과 시각을 정하세요")); return; }
      body.schedule = { days: ds, time, tz: (a && a.schedule && a.schedule.tz) || tz };
    } else {
      const provider = m.querySelector("[name=provider]").value;
      body.filter = { minLevel: m.querySelector("[name=minLevel]").value, ...(provider ? { provider } : {}) };
    }
    ev.target.disabled = true;
    try {
      const r = a ? await call("PATCH", `/${ch.id}/automations/${a.id}`, body) : await call("POST", `/${ch.id}/automations`, body);
      putAuto(r.automation); closeModal(); draw(); toast(t("저장했어요"));
    } catch (e) { ev.target.disabled = false; toast(errText(e)); }
  });
}
