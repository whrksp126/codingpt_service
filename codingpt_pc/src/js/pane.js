// pane.js — pane 하나 = 자체 탭 헤더(cmux식) + 본문(터미널/프리뷰).
//  · 터미널 pane: 탭 배열(각 탭=tmux window), 활성 탭 window 를 grouped view 가 표시. 탭 전환=select-window.
//  · 헤더: [탭들][+] ......... [우측분할][하단분할][닫기]. 탭은 드래그해 다른 pane 으로 이동 가능.
//  · 프리뷰 pane: URL 바 + iframe.
//  로컬=Rust pty, 클라우드=백엔드 relay WS. OSC 9/777/99+벨 → 알림 콜백.
import { api } from "./api.js";
import { confirmEmulatorClose } from "./emulator-close.js";
import { icons, agentMarkHtml } from "./icons.js";
import { IdeView } from "./ide.js";
import { fileIcon } from "./fileicons.js";
import { makeRemoteFs } from "./remote-fs.js";
import lan from "./lan.js";
import { termFontPx, onScaleChange } from "./display-scale.js";
import { termTheme, monoFontStack, cmThemeName, onAppearanceChange, termMinContrast, getThemeMode } from "./theme.js";
import { toggleChiiDevtools, dtPageSlot, dtActive, dtOnPageLoaded, dtDispose, dtAttachHost } from "./devtools.js";
import { makeBrowserExtra } from "./browser-extra.js";
import { recordVisit, queryHistory, googleSuggest } from "./preview-history.js";
import { ChatView } from "./chat-view.js";
import { ConvView, adoptErrorText } from "./conv-view.js";
import { CHAT, chatBetaEnabled } from "./chat-model.js";
import { resolveAgentPresence, resolveToggleVisible, resolveChatReady, resolveAgentBrand, resolveDisplayBrand } from "./agent-signal.js";
import { paneApprovalCount } from "./approvals.js";
import { orchTabRole, tabSession, GLYPH_TEXT } from "./orch-roles.js";
import { attachTermLinks, splitPathLine } from "./term-links.js";
import { pasteChunks, pasteTooLarge, openTermSearch, termMenuItems } from "./term-extra.js";
import { opensInBrowserPane, termPathCandidates } from "./conv-model.js";
import { agentGlyphHtml } from "./agent-glyph.js";
import { workerGlyph } from "./orch-model.js";
import { ot } from "./text/orch.js";
import { buildCrewStrip } from "./crew-strip.js";
import { state as appState } from "./state.js";
import { shellQuote } from "./path-utils.js";
import { bindings, comboOf, IS_WINDOWS, IS_APPLE } from "./shortcuts.js";
import { commandForCombo, formatCombo } from "./commands.js";
import { tabPref, setTabPref, TAB_COLORS, noteClosed, hasClosed, takeClosed } from "./tab-extra.js";
import { cachedAgents, loadAgents } from "./agents-view.js";
import { LOCAL_AGENT, LOCAL_TUI_NAME, LOCAL_TUI_MARK, localAgentOf, localModelsOf, localLaunch, localModelShort } from "./local-llm-model.js";
import * as i18n from './i18n/index.js';
import { decodeTerminalFrameV3, TERMINAL_OPCODE_V3 } from './terminal-stream-v3.js';
import { createOwnerCover } from './owner-cover.js';

import { createChannel as e2eeChannel } from "../vendor/e2ee/stream-codec.js";
// 봉인 소켓 — 다른 PC 터미널 스트림(릴레이 경유)의 모든 프레임을 이 연결의 채널로 봉인/해제한다.
//  문자열 = 제어 JSON(ctrl), 바이트 = 입력(data). 첫 프레임은 뷰어가(데몬이 connId 를 학습) — open 직후 keepalive.
//  봉인 모드에서 평문 프레임·복호 실패 프레임은 버린다(데몬 pty.js wsPtyIo 의 거울상).
function e2eeWrapSocket(sock, keys) {
  if (!keys) return sock;
  const ch = e2eeChannel(keys);
  const rawSend = sock.send.bind(sock);
  sock.send = (d) => rawSend(ch.seal(typeof d === "string" ? d : (d instanceof ArrayBuffer ? new Uint8Array(d) : d)));
  let onMsg = null;
  Object.defineProperty(sock, "onmessage", { configurable: true, get: () => onMsg, set: (f) => { onMsg = f; } });
  sock.addEventListener("message", (ev) => {
    if (typeof ev.data === "string" || !onMsg) return;
    let r = null;
    try { r = ch.open(new Uint8Array(ev.data)); } catch (_) { r = null; }
    if (!r) return;
    if (r.kind === 1) { onMsg.call(sock, { data: ch.text(r.payload) }); return; }
    const b = r.payload;
    onMsg.call(sock, { data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  });
  sock.addEventListener("open", () => { try { sock.send(JSON.stringify({ type: "keepalive" })); } catch (_) { /* noop */ } });
  return sock;
}
// ⚠ state.js 를 직접 import 하지 않는다 — state.js 가 이미 pane.js 를 import 하므로 순환이 된다.
//  에이전트 상태 조회는 ctx.agentStateOf(워크스페이스 뷰가 주입)로 받는다.

const Terminal = window.Terminal;
const FitAddon = window.FitAddon.FitAddon;
const SearchAddon = window.SearchAddon?.SearchAddon;

// 라이브 격자의 스크롤백 = 과거 전부(데몬 VT 의 CPT_TERM_SCROLLBACK·tmux history-limit 과 같은 값).
//  ★ 2026-09-10: 뷰어는 과거를 따로 물어보지 않는다. 스냅샷의 `ansi`(serializeRepaint)가 이미
//   **스크롤백 통째**를 담고 있어서(실측: 과거 301줄+화면 24줄 = 2.8KB) 여기에 그대로 쌓인다.
//   그래서 위로 스크롤은 그냥 xterm 자체 스크롤 — 일반 터미널과 동치다.
const LIVE_SCROLLBACK = 10000;
// 이 PC 가 tmux 백엔드인가 = 로컬 터미널의 과거 정본이 tmux 인가. win32 는 term-host 라 아니다.
const localTmuxBackend = () => document.documentElement.dataset.os !== "windows";

// (구) 프리뷰 프리즈/모달 숨김은 punch-through 전환으로 폐지 — 웹뷰가 앱 UI 아래층이라
//  DOM 모달·메뉴가 자연히 위에 그려지고, 오버레이 중 이벤트만 preview_shield 로 차단한다.

const registry = new Map();
export function getPane(paneId) {
  return registry.get(paneId) || null;
}
// 채팅 모드(베타) 토글처럼 **모든 pane 의 본문 표시를 즉시** 다시 정해야 하는 설정 변경용.
//  emit() 만으로는 부족하다: 워크스페이스 렌더는 토글 글리프만 동기화하고, 본문 전환은
//  showActiveTab 이 하는데 그건 리컨실러 틱에서야 돈다(설정을 껐다 켠 사용자에겐 "몇 초 뒤 반영").
export function refreshPaneSurfaces() {
  for (const [, p] of registry) {
    try { p.showActiveTab?.(); p._syncModeToggle?.(); } catch (_) { /* 하나가 실패해도 나머지는 갱신 */ }
  }
}
// 현재 살아있는 terminal-kind pane 목록 — OS 파일 드롭 좌표가 pane 을 못 짚을 때 폴백용.
export function terminalPanes() {
  const out = [];
  for (const [, p] of registry) if (p.node?.kind === "terminal") out.push(p);
  return out;
}
// 프리뷰 표면 id("pv-…")를 소유한 pane/탭 역매핑 — 사용자가 프리뷰 native webview 내부를 클릭했을 때
//  그 pane/탭을 포커스하기 위한 순수 조회(상태 의존 없음 — 포커스 적용은 호출측이 S 로 수행).
//  반환: { pane, tabIndex } (독립 프리뷰 pane 은 tabIndex=-1, 혼합 프리뷰 탭은 그 탭 index) | null.
export function paneForPreviewId(pvId) {
  if (!pvId) return null;
  for (const [, p] of registry) {
    if (p.node.kind === "preview" && p._pvId === pvId) return { pane: p, tabIndex: -1 };
    if (p.node.kind === "terminal" && p._mixed) {
      for (const [tid, m] of p._mixed) {
        if (m.preview && m.preview.id === pvId) {
          const idx = (p.node.tabs || []).findIndex((t) => t.tid === tid && t.kind === "preview");
          return { pane: p, tabIndex: idx };
        }
      }
    }
  }
  return null;
}
// 표시 배율 변경 → 열려있는 모든 pane 즉시 반영.
//  터미널: fontSize 교체 + fit 재실행(cols/rows 재계산 → _fitNow 가 기존 경로로 리사이즈 전송).
//  IDE: CSS 변수(--cpt-ide-font)는 display-scale.js 가 이미 바꿈 → CodeMirror refresh 만 필요.
onScaleChange(() => {
  const px = termFontPx();
  for (const [, p] of registry) {
    try {
      if (p.term) {
        // 비소유자는 _applyScale 이 배율 기준(termFontPx)에서 다시 줄여 준다 — 여기서 직접 넣지 않는다.
        if (p._grid && !p._isOwner) { p._applyScale(); }
        else { p.term.options.fontSize = px; p._fitNow(); }
      }
      p.ide?.refresh();
      p._mixed?.forEach((m) => m.ide?.refresh());
    } catch (_) {}
  }
});
// 모양(테마/글꼴/터미널 스킴) 변경 → 열려있는 모든 터미널(xterm 팔레트·폰트)과 에디터(CM 테마) 즉시 반영.
//  웹폰트(@font-face)는 사용 시점까지 lazy-load — 로드 완료를 기다렸다 적용해야 폴백 글꼴로 굳지 않는다.
onAppearanceChange(() => {
  const theme = termTheme();
  const mono = monoFontStack();
  const cmName = cmThemeName();
  const apply = () => {
    for (const [, p] of registry) {
      try {
        if (p.term) {
          p.term.options.theme = theme;
          p.term.options.fontFamily = mono;
          p.term.options.minimumContrastRatio = termMinContrast();
          if (p.termEl) p.termEl.style.background = theme.background || "";
          p._fitNow();
        }
        p.ide?.setTheme(cmName);
        p._mixed?.forEach((m) => m.ide?.setTheme(cmName));
      } catch (_) {}
    }
  };
  try {
    if (document.fonts?.load) document.fonts.load("13px " + mono).then(apply).catch(apply);
    else apply();
  } catch (_) { apply(); }
});
export function dispatchData(paneId, b64) {
  registry.get(paneId)?._onData(b64);
}
export function dispatchExit(paneId) {
  registry.get(paneId)?._onExit();
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// 혼합 탭 — 터미널 pane 의 탭은 터미널(tmux window) 외에 IDE/프리뷰일 수도 있다.
//  kind 미지정 = 터미널(하위호환 — 기존 영속 레이아웃의 탭은 전부 터미널).
/**
 * pane/탭 종류의 **이름과 아이콘** — pane 헤더와 드래그 고스트가 같은 표를 본다.
 *  예전엔 `kind === "ide" ? … : 프리뷰` 식 삼항이 두 곳에 흩어져 있었고, 그래서 모바일 화면 pane 이
 *  "프리뷰" 라는 이름과 지구본 아이콘을 달고 다녔다(2026-08-05).
 */
export function surfaceLabel(kind, node) {
  //  파일 pane — 그 파일 이름이 제목이다(IDE 해체, 2026-10).
  if (kind === "ide") return (node && node.openPath ? String(node.openPath).split("/").pop() : "") || i18n.t('파일');
  //  채팅(채팅 v2) — 대화 제목이 탭 제목이다. 아직 첫 메시지를 안 보냈으면 종류 이름.
  if (kind === "chat") return (node && node.title) || i18n.t('채팅');
  //  ★ 기기를 고르면 **그 기기 이름**이 탭 제목이다(2026-08-06 사용자 확정). 탭이 여러 개일 때
  //   전부 "모바일 화면" 이면 어느 게 어느 기기인지 알 수가 없다. 아직 안 골랐으면 종류 이름.
  if (kind === "emulator") return (node && node.metaName) || i18n.t('모바일 화면');
  return (node && node.metaTitle) || i18n.t('프리뷰');
}
export function surfaceIcon(kind, node) {
  //  파일 pane — 파일 트리와 같은 Material 아이콘(2026-10).
  if (kind === "ide") return (o) => fileIcon((node && node.openPath) || "", (o && o.size) || 14);
  //  채팅 = 그 대화를 돌리는 에이전트의 로고(Claude·Codex…). 대화 전(새 채팅)은 기본 에이전트(claude) — 지금 채팅 엔진이 claude 만 띄운다.
  //  ★ brand(데몬 계산 — 로컬 모델이면 모델 회사 로고)이 agent 보다 위(2026-12-11): 실행은 claude 로 남아도
  //   탭 로고는 실제 정체성(Qwen 등)을 보여 준다.
  if (kind === "chat") return (o) => agentMarkHtml((node && node.brand) || (node && node.agent) || "claude", o) || icons.chat(o);
  if (kind === "emulator") return icons.smartphone;
  return icons.globe;
}

export function isTermTab(t) {
  return !t || !t.kind || t.kind === "term";
}
let _tidSeq = 1;
export function newTid() {
  return "mx" + _tidSeq++ + "-" + Date.now().toString(36);
}

// 터미널 탭 라벨 = window name 그대로(cmux 와 동일).
//  자동 개명이 대기=폴더명 / 실행=앱 OSC 타이틀(claude 상태 등) or 명령을 이미 담으므로
//  `· 명령` 부제는 노이즈("… · 2.1.211")라 제거 — 수동 이름 창도 이름만 표시.
//  win 은 안정 터미널 ID(큰 숫자)라 라벨엔 안 쓴다 — 이름은 리컨실러가 곧 채운다.
// ★ 에이전트 상태 글리프(`✳ `/`⠹ `/`✦ ` 등)는 **라벨에서 걷어낸다**(사용자 확정 2026-07-27):
//  같은 정보를 탭 좌측 브랜드 로고가 이미 (그리고 더 정확하게) 나타내므로 글자로 또 붙으면 중복이고
//  긴 제목의 앞자리를 먹는다. 우리가 넣은 것이 아니라 claude 가 pane_title 에 직접 쓰는 접두사다.
//  ⚠ 판정(agent-signal.agentTitleStatus)은 **원본 title** 을 계속 본다 — 여기서 지우는 것은 표시뿐이다.
//  ⚠ "글리프+공백" 이 **여러 번** 반복될 수 있다(실측: `✳ ✳ Claude Code`) → 그룹 자체를 반복시킨다.
export const AGENT_TITLE_GLYPH_RE = /^(?:[\s]*(?:[✳✦✧◇◆✋⏲⏳]|[\u2800-\u28ff])+)+[\s]*/;
export function stripAgentGlyph(name) {
  const s = String(name == null ? "" : name);
  const out = s.replace(AGENT_TITLE_GLYPH_RE, "");
  return out.trim() || s.trim();   // 글리프만 있는 제목이면 원본을 남긴다(빈 라벨 금지)
}
export function termTabLabel(t) {
  // opencode 가 OSC 로 거는 제목("OpenCode" · "OC | <세션 제목>")은 엔진 이름이라 사용자에게 보이지 않는다 → Cpt.
  const ti = stripAgentGlyph(t.title);
  if (/^(opencode|oc)(\s*\|\s*.*)?$/i.test(ti || "")) return LOCAL_TUI_NAME;
  return ti || i18n.t('터미널');
}

// ── 원격 워크스페이스 프리뷰 — 로컬 포트 포워더 우선, back HTTP 프록시 폴백 ──
//  1순위(포워딩): 사이드카 데몬이 이 기기의 127.0.0.1:<port> 리스너 → back WS → 대상 PC 로
//    raw TCP 파이프. 성공하면 원본 localhost URL 을 그대로 로드 — 주소창/영속 표기와 실주소가
//    일치해 치환/_proxyDisplay 역매핑이 아예 불필요하다.
//  폴백(프록시): 기존 back HTTP 프록시 URL 치환(모바일 PaneView 와 동일 모델 — 표시는 localhost,
//    로드만 프록시). 이 PC 의 같은 포트를 자기 dev 서버가 점유(EADDRINUSE)했을 때 등.
const LOCAL_PREVIEW_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(?::(\d{2,5}))?([/?#].*)?$/i;
const _proxyDisplay = new Map(); // 절대 프록시 base → "http://localhost:<port>" (주소창 역매핑)

// (hostDeviceId, port)별 포워더 성공 캐시 — 매 내비게이션마다 backApi/invoke 왕복을 반복하지 않되,
//  토큰 TTL(서버 1시간)보다 훨씬 짧은 10분 주기로 재발급+forward_start 재호출해 만료를 선제 갱신.
const FORWARD_REFRESH_MS = 10 * 60 * 1000;
const _forwards = new Map(); // `${hostDeviceId}:${port}` → { at, promise, port, hostDeviceId }
function ensureLocalForward(port, hostDeviceId) {
  const key = hostDeviceId + ":" + port;
  const hit = _forwards.get(key);
  if (hit && Date.now() - hit.at < FORWARD_REFRESH_MS) return hit.promise;
  const promise = (async () => {
    // 종단 간 암호화 — 이 PC 데몬이 뷰어 오퍼를 만들고 수용까지 한다(봉인도 데몬 forward.js 가). 미지원 = 평문.
    const client = appState.currentDeviceId != null ? `pc-${appState.currentDeviceId}` : "pc";
    let off = null;
    try {
      const o = await api.e2eeLocal("e2ee.viewerOffer", { purpose: "tcp", hostDeviceId, client, routing: { port } });
      if (o && o.ok && o.offer) off = o;
    } catch (_) { off = null; }
    const r = await api.backApi("POST", "/api/daemon/forward/start", { port, hostDeviceId, client, ...(off ? { e2ee: off.offer } : {}) });
    if (!r?.token) throw new Error(i18n.t('포워딩 토큰 발급 실패'));
    let e2ee = null;
    if (off && r.e2ee && typeof r.e2ee === "object") {
      const acc = await api.e2eeLocal("e2ee.viewerAccept", { pid: off.pid, answer: r.e2ee });
      if (!acc || !acc.ok || !acc.sid) throw new Error(i18n.t('포워딩 토큰 발급 실패'));
      e2ee = { sid: acc.sid };
    }
    // LAN 직결(기능4) — 같은 Wi-Fi 면 직결 좌표를 함께 넘긴다. 데몬이 **연결마다** 직결을 먼저 쓰고,
    //  실패하면 버퍼를 승계해 그 연결만 릴레이(token)로 넘긴다 → 사용자 무자각.
    //  grant 취득 실패/미지원은 null 이라 여기서 아무 일도 일어나지 않는다(기존 동작 그대로).
    let upstream = null;
    try { upstream = await lan.upstreamFor(hostDeviceId, port); } catch (_) { upstream = null; }
    const fr = await api.forwardStart(port, r.token, upstream, e2ee);
    void lan.refreshStatus(hostDeviceId); // 배지(직결) 갱신 — 실패는 조용히 무시
    if (fr?.ok !== true) {
      if (fr?.error === "EADDRINUSE") console.warn(`[preview] 이 PC 의 포트 ${port} 가 사용 중이라 프록시 모드로 엽니다`);
      return false;
    }
    return true;
  })();
  _forwards.set(key, { at: Date.now(), promise, port, hostDeviceId });
  // 실패(false/throw)는 캐시하지 않는다 — 다음 내비게이션이 재시도(포트가 비면 포워딩으로 복귀).
  promise.then((ok) => { if (!ok) _forwards.delete(key); }, () => _forwards.delete(key));
  return promise;
}
// 내비게이션 없이 열어둔 프리뷰도 토큰 TTL 을 넘기지 않게 주기 점검 — 10분 경과분만 재발급된다
//  (리스너 자체는 데몬이 유지하므로 재발급 실패 엔트리는 캐시에서 빠져 다음 사용 때 재시도).
setInterval(() => {
  for (const f of [..._forwards.values()]) ensureLocalForward(f.port, f.hostDeviceId).catch(() => {});
}, 60 * 1000);

async function remotePreviewUrl(url, ctx) {
  if (!url || !ctx || ctx.isLocal || ctx.hostDeviceId == null) return url;
  const m = LOCAL_PREVIEW_RE.exec(String(url).trim());
  if (!m) return url; // 외부 URL 은 프록시 불필요
  const port = m[1] ? parseInt(m[1], 10) : 80;
  // 1) 로컬 포워더 — 성공이면 원본 localhost URL 그대로 반환(치환 불필요).
  try {
    if (await ensureLocalForward(port, ctx.hostDeviceId)) return url;
  } catch (_) { /* 토큰 발급/데몬 invoke 실패(사이드카 미기동 등) — 아래 프록시 폴백 */ }
  // 2) 폴백: back HTTP 프록시(기존 경로 유지). 결정론 토큰이라 재시작해도 동일 URL —
  //    매 내비게이션마다 start 를 다시 쳐서 TTL 을 연장한다.
  const r = await api.backApi("POST", "/api/daemon/preview/start", { port, hostDeviceId: ctx.hostDeviceId });
  const base = (await api.backBase()) + String(r?.url || "").replace(/\/+$/, "");
  _proxyDisplay.set(base, `http://localhost:${port}`);
  return base + (m[2] || "/");
}
// webview 가 보고한 실제 URL(프록시)을 사용자 표시용 localhost URL 로 되돌린다.
function displayPreviewUrl(u) {
  for (const [base, local] of _proxyDisplay) {
    if (u && u.startsWith(base)) return local + (u.slice(base.length) || "/");
  }
  return u;
}

// ── 프리뷰 툴바(cmux식): ‹ › ↻ [주소창] ☀(테마) 🛠(개발자도구) ↗(외부) — 혼합 탭/독립 pane 공용 ──
const previewBars = new Map(); // previewId → 툴바 컨트롤러(Rust page-load 이벤트 라우팅)
api.onPreviewLoaded?.((p) => { previewBars.get(p?.pane)?.onLoaded(p?.url || ""); });

// 스마트 주소: URL/로컬/호스트:포트/도메인이면 이동, 아니면 웹 검색. (ui-channel 원격 명령도 재사용)
export function smartUrl(raw) {
  let u = (raw || "").trim();
  if (!u) return "";
  const isUrl = /^https?:\/\//i.test(u);
  const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)([:/]|$)/i.test(u);
  const isHostPort = /^[\w-]+:\d+([/?#]|$)/.test(u);
  const isDomain = /^[\w-]+(\.[\w-]+)+([:/?#]|$)/.test(u);
  if (isUrl || isLocal || isHostPort || isDomain) return isUrl ? u : (isLocal || isHostPort ? "http://" + u : "https://" + u);
  return "https://www.google.com/search?q=" + encodeURIComponent(u);
}

// 새 프리뷰의 초기 화면 — 빈 안내 대신 구글 메인(2026-10-02 QA). dev 열기·내려받기는 ⋯ 메뉴로 옮겼다.
const DEFAULT_PREVIEW_URL = "https://www.google.com/";

function makePreviewBar({ getId, getHost, getCtx, initialUrl, initialTheme, onNavigate, onMeta, onThemeChange }) {
  const bar = document.createElement("div");
  bar.className = "preview-bar";
  const mk = (iconFn, title) => {
    const b = document.createElement("button");
    b.className = "pane-ctrl";
    b.title = title;
    b.innerHTML = iconFn({ size: 14 });
    return b;
  };
  const back = mk(icons.chevronLeft, i18n.t('뒤로'));
  const fwd = mk(icons.chevronRight, i18n.t('앞으로'));
  const reload = mk(icons.refresh, i18n.t('새로고침'));
  const input = document.createElement("input");
  input.className = "preview-url";
  input.placeholder = i18n.t('URL 또는 검색어 (예: localhost:3000 · 날씨)');
  // macOS 자동수정/자동대문자 제안 풍선이 추천 드롭다운 위에 겹치는 것 방지.
  input.setAttribute("autocorrect", "off");
  input.setAttribute("writingsuggestions", "false"); // macOS 인라인 예측 끔(lib.rs disable_inline_predictions 와 이중)
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("spellcheck", "false");
  input.setAttribute("autocomplete", "off");
  input.value = initialUrl || "";
  // 테마·개발자도구·올리기·외부열기 → ⋯ 메뉴 하나로 통합.
  const more = mk(icons.dots, i18n.t('더보기'));
  bar.append(back, fwd, reload, input, more);

  const st = { url: initialUrl || "", theme: initialTheme || "", disposed: false, meta: { title: "", favicon: "" } };
  const extra = makeBrowserExtra({ getId, getHost: () => getHost?.(), getCtx: () => getCtx?.(), getUrl: () => st.rawUrl || st.url, bar, navigate: (u) => navTo(u) });
  const setNavState = (b, f) => { back.disabled = !b; fwd.disabled = !f; };
  setNavState(false, false);
  back.addEventListener("click", () => api.previewControl(getId(), "back").catch(() => {}));
  fwd.addEventListener("click", () => api.previewControl(getId(), "forward").catch(() => {}));
  reload.addEventListener("click", () => { if (st.url) api.previewControl(getId(), "reload").catch(() => {}); });

  // 메뉴 액션들 —
  // 웹뷰 테마 — 실제 브라우저처럼 웹뷰 외형(prefers-color-scheme)을 바꾼다(색 반전 필터 폐기, 2026-10-02).
  //  st.theme 이 비어 있으면(사용자가 ⋯ 에서 안 골랐으면) 앱의 테마 설정(시스템/다크/라이트)을 그대로 따른다.
  const effTheme = () => st.theme || getThemeMode();
  const applyTheme = () => { api.previewControl(getId(), "theme_" + effTheme()).catch(() => {}); };
  const stopAppearance = onAppearanceChange(() => { if (!st.theme && !st.disposed) applyTheme(); });
  const doTheme = (v) => {
    const before = effTheme();
    st.theme = v;
    applyTheme();
    // 유튜브처럼 색 구성을 로드 때 한 번만 읽는 사이트가 있다 — 실제로 바뀌었으면 다시 불러 반영한다.
    if (st.url && effTheme() !== before) setTimeout(() => api.previewControl(getId(), "reload").catch(() => {}), 60);
    onThemeChange?.(v);
  };
  const doTools = (alt) => {
    if (!st.url) return;
    if (!alt && getHost) { toggleChiiDevtools(getId(), getHost()).catch(() => {}); return; }
    api.previewControl(getId(), "devtools").catch(() => {});
    if (bar.getBoundingClientRect().width < 840) {
      setTimeout(() => api.previewControl(getId(), "devtools_fit").catch(() => {}), 900);
      setTimeout(() => api.previewControl(getId(), "devtools_fit").catch(() => {}), 2200);
    }
  };
  const doExt = () => { if (st.url) api.openExternal(st.rawUrl || st.url).catch(() => {}); };
  const doSave = async () => { try { const wv = await import("./workspace-view.js"); await wv.saveSnapshotAndToast(); } catch (_) { /* noop */ } };

  // ⋯ 메뉴 — 평범한 DOM(punch-through 로 프리뷰 위에 뜬다). 행 = 왼쪽 아이콘 + 텍스트,
  //  다크 모드/개발자 도구는 설정 모달과 동일한 토글(.tgl) — 토글 행은 메뉴를 닫지 않는다.
  const openMoreMenu = () => {
    document.querySelectorAll(".pv-menu").forEach((el) => el.remove());
    const menu = document.createElement("div");
    menu.className = "pv-menu";
    const close = () => { menu.remove(); document.removeEventListener("mousedown", closer, true); };
    const row = (iconFn, label, opt) => {
      const b = document.createElement("button");
      b.className = "pv-menu-item";
      b.innerHTML = `<span class="pvm-ic">${iconFn({ size: 15 })}</span><span class="pvm-label">${label}</span>`;
      let tgl = null;
      if (opt.check) {
        const mk = document.createElement("span");
        mk.className = "pvm-check";
        mk.innerHTML = opt.check() ? icons.check({ size: 14 }) : "";
        b.appendChild(mk);
      }
      if (opt.toggle) {
        tgl = document.createElement("input");
        tgl.type = "checkbox";
        tgl.className = "tgl";
        tgl.checked = !!opt.toggle.get();
        tgl.tabIndex = -1;
        b.appendChild(tgl);
      }
      b.addEventListener("click", () => {
        if (opt.toggle) {
          opt.toggle.set();
          // 상태 반영은 마이크로태스크 뒤(데브툴 토글이 비동기 경계를 가질 수 있음).
          Promise.resolve().then(() => { if (tgl) tgl.checked = !!opt.toggle.get(); });
        } else {
          close();
          opt.onClick();
        }
      });
      menu.appendChild(b);
    };
    // 예전 빈 화면 중앙의 두 버튼 — 항상 여기서 연다.
    row(icons.globe, i18n.t('dev 열기'), {
      onClick: async () => {
        try {
          const m = await import("./ports.js");
          const uic = await import("./ui-channel.js");
          m.openPortsMenu(more, { onPick: (port) => uic.openPortPC(port) });
        } catch (_) { /* noop */ }
      },
    });
    row(icons.handoffIn || icons.handoffOut, i18n.t('내려받기 (이어하기)'), {
      onClick: async () => {
        try { const wv = await import("./workspace-view.js"); await wv.pickSnapshotAndApply(); } catch (_) { /* noop */ }
      },
    });
    // 테마 — 한 줄에 라벨 + 설정 모달(모양 > 테마)과 같은 아이콘 탭 3개(시스템/라이트/다크). 눌러도 메뉴는 닫지 않는다.
    {
      const r = document.createElement("div");
      r.className = "pv-menu-item pv-menu-seg";
      r.innerHTML = `<span class="pvm-ic">${icons.palette({ size: 15 })}</span><span class="pvm-label">${i18n.t('테마')}</span>`
        + `<span class="scale-seg seg-ic">`
        + `<button class="scale-opt" data-v="system" title="${i18n.t('시스템')}" aria-label="${i18n.t('시스템')}">${icons.monitor({ size: 15 })}</button>`
        + `<button class="scale-opt" data-v="light" title="${i18n.t('라이트')}" aria-label="${i18n.t('라이트')}">${icons.sun({ size: 15 })}</button>`
        + `<button class="scale-opt" data-v="dark" title="${i18n.t('다크')}" aria-label="${i18n.t('다크')}">${icons.moon({ size: 15 })}</button>`
        + `</span>`;
      const paint = () => r.querySelectorAll(".scale-opt").forEach((o) => o.classList.toggle("active", o.dataset.v === effTheme()));
      r.addEventListener("click", (e) => {
        const o = e.target.closest(".scale-opt");
        if (!o) return;
        doTheme(o.dataset.v);
        paint();
      });
      paint();
      menu.appendChild(r);
    }
    row(icons.tools, i18n.t('개발자 도구'), { toggle: { get: () => dtActive(getId()), set: () => doTools(false) } });
    // Design Mode — 1회성 요소 선택(토글 아님): 선택 → 소스 위치+크롭샷을 터미널에 [디자인] 줄로 첨부.
    row(icons.crosshair, i18n.t('요소 선택'), {
      onClick: () => {
        const ctx = getCtx?.();
        import("./design-pick.js")
          .then((d) => d.startDesignPick({ pvId: getId(), localPath: ctx?.localPath || "" }))
          .catch(() => {});
      },
    });
    row(icons.messageSquare, i18n.t('주석 더하기'), { onClick: () => void extra.annotate() });
    row(icons.edit, i18n.t('화면에 그리기'), { onClick: () => void extra.markup() });
    row(icons.camera, i18n.t('화면 복사'), { onClick: () => void extra.copyShot() });
    row(icons.search, i18n.t('페이지에서 찾기'), { onClick: () => extra.openFind() });
    row(icons.smartphone, i18n.t('화면 크기') + (extra.viewport().w ? ` · ${extra.viewport().w} × ${extra.viewport().h}` : ""), { onClick: () => extra.pickViewport(more) });
    {
      const r = document.createElement("div");
      r.className = "pv-menu-item pv-menu-seg";
      r.innerHTML = `<span class="pvm-ic">${icons.fitScreen({ size: 15 })}</span><span class="pvm-label">${i18n.t('확대/축소')}</span><span class="scale-seg"><button class="scale-opt" data-v="out" aria-label="${i18n.t('축소')}">−</button><button class="scale-opt" data-v="reset" title="${i18n.t('원래 크기')}"></button><button class="scale-opt" data-v="in" aria-label="${i18n.t('확대')}">+</button></span>`;
      const paintZ = () => { r.querySelector('[data-v="reset"]').textContent = Math.round(extra.zoom() * 100) + "%"; };
      r.addEventListener("click", (e) => { const v = e.target.closest(".scale-opt")?.dataset.v; if (v === "in") extra.zoomIn(); else if (v === "out") extra.zoomOut(); else if (v === "reset") extra.zoomReset(); paintZ(); });
      paintZ();
      menu.appendChild(r);
    }
    row(icons.history, i18n.t('방문 기록'), { onClick: () => extra.openHistory() });
    row(icons.copy, i18n.t('주소 복사'), { onClick: () => void extra.copyUrl() });
    row(icons.handoffOut, i18n.t('스냅샷 등록'), { onClick: doSave });
    row(icons.external, i18n.t('외부 열기'), { onClick: doExt });
    const r = more.getBoundingClientRect();
    menu.style.top = (r.bottom + 4) + "px";
    menu.style.right = Math.max(6, window.innerWidth - r.right) + "px";
    document.body.append(menu);
    const closer = (e) => { if (!menu.contains(e.target) && e.target !== more) close(); };
    setTimeout(() => document.addEventListener("mousedown", closer, true), 0);
  };

  more.addEventListener("click", () => openMoreMenu());
  // ── 방문 기록 + 검색어 추천 드롭다운(크롬식) — DOM 이라 punch-through 로 프리뷰 위에 뜬다.
  //  포커스=최근 방문, 타이핑=기록 매칭 + Google Suggest. ↑↓/Enter/Esc/클릭.
  let sugEl = null, sugItems = [], sugSel = -1, sugSeq = 0, sugTimer = 0;
  const closeSug = () => { sugEl?.remove(); sugEl = null; sugItems = []; sugSel = -1; sugSeq++; };
  const navTo = (u) => {
    if (!u) return;
    closeSug();
    st.url = u;
    input.value = u;
    input.blur();
    onNavigate(u);
  };
  const markSel = () => { if (sugEl) [...sugEl.children].forEach((c, j) => c.classList.toggle("sel", j === sugSel)); };
  const renderSug = () => {
    if (!sugItems.length) { closeSug(); return; }
    if (!sugEl) {
      sugEl = document.createElement("div");
      sugEl.className = "pv-suggest";
      document.body.append(sugEl);
    }
    const r = input.getBoundingClientRect();
    sugEl.style.left = r.left + "px";
    sugEl.style.top = (r.bottom + 4) + "px";
    sugEl.style.width = Math.min(Math.max(r.width, 280), window.innerWidth - r.left - 8) + "px";
    sugEl.innerHTML = "";
    sugItems.forEach((it, i) => {
      const row = document.createElement("div");
      row.className = "pvs-row" + (i === sugSel ? " sel" : "");
      if (it.kind === "h") {
        row.innerHTML =
          (it.f ? `<img class="pvs-fav" src="${escapeHtml(it.f)}" onerror="this.style.visibility='hidden'">` : `<span class="pvs-ic">${icons.globe({ size: 13 })}</span>`) +
          `<span class="pvs-title">${escapeHtml(it.t || displayPreviewUrl(it.u))}</span><span class="pvs-url">${escapeHtml(displayPreviewUrl(it.u))}</span>`;
      } else if (it.kind === "p") {
        // 열린 포트 — 기록/검색보다 위에 온다. 지금 실제로 떠 있는 것이라 가장 확실한 후보다.
        row.innerHTML =
          `<span class="pvs-ic">${icons.globe({ size: 13 })}</span>`
          + `<span class="pvs-title">localhost:${it.port}</span>`
          + `<span class="pvs-url">${escapeHtml(it.command || "")}${it.other ? i18n.t(" · 다른 곳") : ""}</span>`;
      } else {
        row.innerHTML = `<span class="pvs-ic">${icons.search({ size: 13 })}</span><span class="pvs-title">${escapeHtml(it.q)}</span><span class="pvs-url">${i18n.t('Google 검색')}</span>`;
      }
      const pick = () => navTo(it.kind === "h" ? it.u : it.kind === "p" ? `http://localhost:${it.port}` : smartUrl(it.q));
      row.addEventListener("mousedown", (e) => { e.preventDefault(); pick(); });
      row.addEventListener("mousemove", () => { if (sugSel !== i) { sugSel = i; markSel(); } });
      sugEl.append(row);
    });
  };
  const refreshSug = async () => {
    const seq = ++sugSeq;
    const q = input.value.trim();
    const typed = !!q && q !== st.url && q !== (st.rawUrl || "");
    // 포트는 **지금 실제로 떠 있는 것**이라 기록·검색추천보다 확실한 후보다 → 맨 위.
    //  실패해도 나머지는 그대로 뜬다(ports.js 가 빈 배열로 떨어진다).
    const portsMod = await import("./ports.js").catch(() => null);
    const [ports, hist, sugg] = await Promise.all([
      portsMod ? portsMod.portSuggestItems(getCtx?.(), typed ? q : "") : Promise.resolve([]),
      queryHistory(getCtx?.(), typed ? q : "", 5),
      typed ? googleSuggest(q, 5) : Promise.resolve([]),
    ]);
    if (seq !== sugSeq || document.activeElement !== input) return;
    sugItems = [
      ...ports,
      ...hist.map((e) => ({ kind: "h", u: e.u, t: e.t, f: e.f })),
      ...sugg.map((t) => ({ kind: "s", q: t })),
    ];
    sugSel = -1;
    renderSug();
  };
  const queueSug = () => { clearTimeout(sugTimer); sugTimer = setTimeout(refreshSug, 180); };
  // 브라우저식 입력칸: 클릭·더블클릭·Tab 진입 = 전체 선택, ⌘Z/⇧⌘Z = 실행취소/다시실행.
  //  (앱 메뉴에서 Undo/Redo 를 뺐기 때문에 웹뷰가 ⌘Z 를 처리해 주지 않는다 → 직접 execCommand.)
  let mouseFocus = false;
  input.addEventListener("mousedown", () => { mouseFocus = document.activeElement !== input; });
  input.addEventListener("mouseup", (e) => { if (mouseFocus) { e.preventDefault(); input.select(); } mouseFocus = false; });
  input.addEventListener("dblclick", () => input.select());
  input.addEventListener("focus", () => { if (!mouseFocus) input.select(); });
  input.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      document.execCommand(e.shiftKey ? "redo" : "undo");
    }
  });
  input.addEventListener("focus", queueSug);
  input.addEventListener("input", queueSug);
  input.addEventListener("blur", () => setTimeout(closeSug, 120));
  input.addEventListener("keydown", (e) => {
    if (sugEl && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const n = sugItems.length;
      sugSel = e.key === "ArrowDown" ? (sugSel + 1) % n : (sugSel - 1 + n) % n;
      markSel();
      return;
    }
    if (e.key === "Escape" && sugEl) { e.preventDefault(); closeSug(); return; }
    if (e.key !== "Enter") return;
    if (sugEl && sugSel >= 0 && sugItems[sugSel]) {
      const it = sugItems[sugSel];
      navTo(it.kind === "h" ? it.u : it.kind === "p" ? `http://localhost:${it.port}` : smartUrl(it.q));
      return;
    }
    const u = smartUrl(input.value);
    if (!u) return;
    closeSug();
    st.url = u;
    input.value = u;
    onNavigate(u);
  });

  // 현재 페이지 정보(주소/제목/히스토리) → 주소창·버튼·탭 메타. 메타는 변한 것만 통지.
  const refreshInfo = async () => {
    if (st.disposed || !st.url) return;
    try {
      const info = await api.previewInfo(getId());
      if (st.disposed || !info) return;
      setNavState(!!info.can_back, !!info.can_fwd);
      if (info.url) {
        st.rawUrl = info.url;
        const disp = displayPreviewUrl(info.url);
        st.url = disp;
        if (document.activeElement !== input) input.value = disp;
      }
      let fav = "";
      try { fav = new URL(st.rawUrl || st.url).origin + "/favicon.ico"; } catch (_) {}
      const title = info.title || "";
      if (title !== st.meta.title || fav !== st.meta.favicon) {
        st.meta = { title, favicon: fav };
        onMeta?.({ title, favicon: fav, url: info.url || st.url });
      }
      // 방문 기록 적재 — url 확정 시 1회, 제목이 늦게 오면 제목 확보 시 한 번 더(같은 url 병합).
      if (info.url && (st._recUrl !== info.url || (!st._recTitled && title))) {
        st._recUrl = info.url;
        st._recTitled = !!title;
        recordVisit(getCtx?.(), { url: info.url, title, favicon: fav });
      }
    } catch (_) { /* webview 미생성 등 */ }
  };
  const ctl = {
    el: bar,
    extra,
    get url() { return st.url; },
    onLoaded(u) {
      if (st.disposed) return;
      extra.loaded();
      if (u) {
        st.rawUrl = u;
        const disp = displayPreviewUrl(u);
        st.url = disp;
        if (document.activeElement !== input) input.value = disp;
      }
      applyTheme();
      dtOnPageLoaded(getId()); // 크롬 데브툴 열려 있으면 chobitsu 재주입 + enable 리플레이
      setTimeout(refreshInfo, 250);
    },
    refreshInfo,
    dispose() { extra.dispose(); st.disposed = true; stopAppearance(); previewBars.delete(getId()); },
  };
  previewBars.set(getId(), ctl);
  return ctl;
}

// 혼합 탭용 프리뷰 표면 — 표준 프리뷰 pane(_buildFrame/_startPreviewSync)과 동일 동작을
//  탭 host 안에 캡슐화. webview id 는 탭 tid 기반(pane 당 여러 프리뷰 탭 공존 가능).
class PreviewSurface {
  constructor(parent, tid, tab, persist, onMeta, ctx) {
    this.id = "pv-" + tid;
    this.tab = tab;
    this.ctx = ctx || null;
    // 빈 탭도 구글 주소를 **탭 모델에 실제로 적어 둔다** — 직접 입력해 연 탭과 같은 상태가 되게(2026-10-02:
    //  "구글 초기 화면에서 클릭·스크롤이 안 됨" — 빈 url 로 열린 탭만의 차이를 없앤다).
    if (!tab.url) { tab.url = DEFAULT_PREVIEW_URL; persist?.(); }
    this.url = tab.url;
    // webview 에 실제로 로드할 URL — 원격 워크스페이스의 localhost 는 back 프록시로 치환(비동기).
    this.effUrl = this.url;
    this._applyEff(this.url);
    this.bar = makePreviewBar({
      getId: () => this.id,
      getHost: () => this.host,
      getCtx: () => this.ctx,
      initialUrl: this.url,
      onNavigate: (u) => {
        this.tab.url = u;
        this.url = u;
        this._applyEff(u, true);
        persist?.();
      },
      onMeta: (m) => {
        this.tab.metaTitle = m.title || "";
        this.tab.metaFav = m.favicon || "";
        onMeta?.(m);
        persist?.(); // 탭 메타는 레이아웃과 함께 영속(복원 시 라벨 유지)
      },
      initialTheme: tab.theme || (tab.dark ? "dark" : ""),
      onThemeChange: (v) => { this.tab.theme = v; delete this.tab.dark; persist?.(); },
    });
    this.host = document.createElement("div");
    this.host.className = "preview-host";
    // Win32에서 버튼은 커서 아래 입력 오버레이 HWND가 받지만, 휠은 포커스된 앱 WebView2가
    // 받아 이 DOM 슬롯으로 온다. 네이티브 프리뷰로 되돌려 보내야 실제 페이지가 스크롤된다.
    // macOS는 네이티브 WKWebView가 직접 받으므로 호출하면 이중 스크롤 — 반드시 win32만.
    this._onWheel = (e) => {
      if (document.documentElement.dataset.os !== "windows" || !this._visible) return;
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 120
        : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 360 : 1;
      const dx = Math.round(e.deltaX * unit);
      const dy = Math.round(e.deltaY * unit);
      if (!dx && !dy) return;
      e.preventDefault();
      api.previewWheel(this.id, dx, dy).catch(() => {});
    };
    this.host.addEventListener("wheel", this._onWheel, { passive: false });
    parent.append(this.bar.el, this.host);
    dtAttachHost(this.id, this.host); // 승계된 데브툴 세션이 있으면 새 host 에 재부착
    this._visible = false;
    this._key = "";
    this._disposed = false;
    this._forceTick = 0;
    const tick = () => {
      if (this._disposed) return;
      const h = this.host;
      if (h && document.body.contains(h)) {
        // 인스펙터 attach 등 네이티브 쪽이 webview 프레임을 바꿔도(DOM rect 는 그대로라 key 불변)
        //  주기적으로 강제 재적용해 pane 영역에 다시 고정한다 → 인스펙터도 pane 안에 갇힌다.
        if (++this._forceTick >= 45) { this._forceTick = 0; this._key = ""; }
        // 크롬 데브툴 열림 = 프론트엔드가 알려준 "페이지 자리"(슬롯)에 webview 를 겹친다.
        const r = (dtPageSlot(this.id) || h).getBoundingClientRect();
        // punch-through: 웹뷰는 앱 UI "아래" 라 DOM 모달/메뉴가 자연히 위에 그려진다 — 숨김 불필요.
        //  (오버레이 중 이벤트 차단은 main.js 의 preview_shield 가 담당) 드래그 중만 숨김 유지.
        // URL 로드됐으면 빈 상태 placeholder 만 제거 — innerHTML="" 전체 소거는 재부착된
        //  데브툴 UI(wrap/slot)까지 날려 웹뷰가 죽은 슬롯(0×0)을 따라가 영영 숨는다(실측).
        if (this.effUrl) h.querySelector(".preview-empty")?.remove();
        // punch-through: 드래그 중에도 숨기지 않는다 — DOM(고스트/드롭존)이 위층이라 가릴 게 없고,
        //  숨기면 배치 조정 중 웹이 사라져 보인다(실측). 이벤트는 shield 가 차단.
        const visible = this._visible && r.width > 2 && r.height > 2;
        const key = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), visible, this.effUrl].join("|");
        if (key !== this._key) {
          this._key = key;
          if (this.effUrl) api.previewSync(this.id, this.effUrl, r.left, r.top, r.width, r.height, visible).catch(() => {});
        }
        // 안 보이는 프리뷰(가려진 탭·숨은 워크스페이스)는 60fps 로 rect 를 잴 이유가 없다 —
        //  300ms 저속으로 내려 강제 레이아웃/CPU 를 줄인다(2026-08-15 성능 라운드). 다시 보이는
        //  전환 프레임은 다음 저속 틱(≤300ms)에서 잡혀 즉시 고속으로 복귀한다.
        if (!visible) {
          this._raf = null;
          this._slowTimer = setTimeout(() => { this._slowTimer = null; this._raf = requestAnimationFrame(tick); }, 300);
          return;
        }
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
    // SPA 제목 변경 등 대비 — 표시 중일 때 저빈도 정보 갱신.
    this._infoTimer = setInterval(() => { if (this._visible && this.url) this.bar.refreshInfo(); }, 4000);
  }
  // 원격이면 프록시 URL 확보 후 반영(로컬/외부 URL 은 그대로). navigate=true 면 즉시 이동까지.
  _applyEff(u, navigate) {
    remotePreviewUrl(u, this.ctx)
      .catch(() => u) // 대상 데몬 오프라인 등 — 원본 URL 로 폴백(에러 페이지로 상황 노출)
      .then((eff) => {
        if (this._disposed) return;
        this.effUrl = eff;
        this._key = "";
        if (navigate) api.previewNavigate(this.id, eff).catch(() => {});
      });
  }
  setVisible(v) { this._visible = v; }
  // keepWebview=true — 탭 이동(다른 pane 재생성 예정): 네이티브 webview 를 닫지 않고 넘긴다.
  //  같은 표면 ID("pv-"+tid)로 재생성되면 기존 webview 에 재부착 → 페이지·테마·인스펙터 유지.
  dispose(keepWebview) {
    this._disposed = true;
    this.host?.removeEventListener("wheel", this._onWheel);
    cancelAnimationFrame(this._raf);
    clearTimeout(this._slowTimer);
    clearInterval(this._infoTimer);
    this.bar.dispose();
    dtDispose(this.id, keepWebview, this.host);
    if (!keepWebview) api.previewClose(this.id).catch(() => {});
  }
}
function escapeHtml(s) {
  return String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
// 프리뷰 탭 아이콘 — 페이지 파비콘(로드 실패 시 지구본 폴백. cmux 처럼 탭이 열린 페이지를 표현).
function previewTabIconHtml(fav) {
  if (!fav) return icons.globe({ size: 13 });
  return `<img class="ptab-fav" src="${escapeHtml(fav)}" onerror="this.style.display='none';this.nextSibling.style.display=''"><span style="display:none">${icons.globe({ size: 13 })}</span>`;
}
function headBtn(iconFn, title, onClick) {
  const b = document.createElement("button");
  b.className = "pane-ctrl";
  b.title = title;
  b.innerHTML = iconFn({ size: 15 });
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}

export class PaneView {
  // node: tiling leaf, ctx: { localPath, isLocal, onFocus, onNotify, onSurfacesChanged,
  //   onClosePane(paneId), onMoveTab(srcId,index,dstId), persist }
  constructor(node, ctx) {
    this.node = node;
    this.id = node.id;
    this.ctx = ctx;
    this.mounted = false;
    this.term = null;
    this.fit = null;
    this.ws = null;
    this.ro = null;
    this.el = document.createElement("div");
    this.el.className = "pane";
    this.el.dataset.paneId = this.id;
    this.el.addEventListener("mousedown", (e) => {
      this.ctx.onFocus?.(this.id);
      // 사용자가 이 pane 을 실제로 클릭 = 이 터미널을 봤다 → 활성 터미널 탭의 미읽음 알림을 읽음
      //  처리(= 강조 테두리 소멸).
      //  ★ 예전엔 이 판정이 **터미널 본문(termEl)** 에만 걸려 있었다. 그래서 같은 탭이라도
      //   **채팅 모드**로 보고 있으면(본문이 채팅 뷰) 아무리 읽고 답해도 테두리가 안 꺼졌다
      //   (2026-08-14 실사고). 읽음의 근거는 "사용자가 봤다"이지 어느 레이어를 눌렀냐가 아니다 →
      //   판정 자리는 pane 전체 하나다.
      //  "프로그램적 포커스로는 읽음 처리하지 않는다"(state.focusPane 주석)는 그대로다 — 그 경로는
      //   S.focusPane() 직접 호출이라 애초에 DOM 이벤트를 만들지 않는다. 이 앱에서 pane 에 합성
      //   mousedown 을 쏘는 곳은 없다(page-agent 의 합성 클릭은 **프리뷰 안 페이지** 대상이다).
      if (this.node.kind !== "terminal") return;
      const at = this.node.tabs?.[this.node.active];
      if (at && isTermTab(at) && typeof at.win === "number") this.ctx.onTabActivated?.(at.win);
    }, true);
    registry.set(this.id, this);

    this.head = document.createElement("div");
    this.head.className = "pane-head";
    this.body = document.createElement("div");
    this.body.className = "pane-body";
    this.el.append(this.head, this.body);
    this._mixed = new Map(); // 혼합 탭(IDE/프리뷰) 본문 — tid → { host, ide?, preview? }

    if (node.kind === "terminal") this._buildTerminal();
    else if (node.kind === "ide") this._buildIde();
    else if (node.kind === "emulator") this._buildEmulator();
    else if (node.kind === "chat") this._buildConv();
    else this._buildFrame(node.kind);
    this.buildHead();
  }

  // ── 헤더(탭 + 컨트롤) ──
  buildHead() {
    if (this._renamingTab) return;   // 이름을 치는 중 — 다시 그리면 글자가 사라진다(끝나면 그린다)
    this.head.innerHTML = "";
    const tabsEl = document.createElement("div");
    tabsEl.className = "pane-tabs";
    // 탭이 넘치면 가로 스크롤(overflow-x) — 세로 휠도 가로 스크롤로 변환(마우스 사용자용).
    tabsEl.addEventListener("wheel", (e) => {
      if (tabsEl.scrollWidth <= tabsEl.clientWidth) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; // 트랙패드 가로 제스처는 기본 동작
      e.preventDefault();
      tabsEl.scrollLeft += e.deltaY;
    }, { passive: false });
    if (this.node.kind === "terminal") {
      this.node.tabs.forEach((t, i) => {
        const tab = document.createElement("div");
        tab.className = "ptab" + (i === this.node.active ? " active" : "");
        tab.draggable = true;
        const isT = isTermTab(t);
        // 프리뷰 탭은 열린 페이지의 메타(파비콘+제목)로 표현(cmux 미러).
        //  터미널 탭은 **에이전트를 특정할 수 있을 때만** 그 로고로 바꾼다(모르면 터미널 글리프 유지 —
        //  모양은 사실 주장이므로 추측 금지. 판정 = agent-signal.resolveAgentBrand, 앱과 동치).
        const iconHtml = isT ? (this._tabAgentMark(t) || icons.terminal({ size: 13 }))
          : t.kind === "ide" ? fileIcon(t.openPath || "", 14)
          : t.kind === "emulator" ? surfaceIcon("emulator", t)({ size: 13 })
          : t.kind === "chat" ? surfaceIcon("chat", t)({ size: 13 })
          : previewTabIconHtml(t.metaFav);
        // 로컬 모델 터미널(2026-12-12) — 탭 타이틀은 실행 신정("Claude Code")이 아니라 **모델 이름**.
        //  사용자가 직접 건 pref.name 이 항상 이기고, 이름(모델 카탈로그 name)을 못 얻으면 태그 약칭.
        const label = isT
          ? ((t.agentModel && LOCAL_TUI_NAME) || termTabLabel(t))
          : t.kind === "ide" ? surfaceLabel("ide", t)
            : t.kind === "emulator" ? surfaceLabel("emulator", t)
              : t.kind === "chat" ? surfaceLabel("chat", t)
              : (t.metaTitle || i18n.t('프리뷰'));
        // chat 모드 탭은 라벨 뒤에 작은 말풍선 글리프만 덧붙인다 — 탭 자체가 "다른 종류"로 보이면
        //  드래그/닫기 의미(터미널 탭=완전 삭제)를 오해하게 된다(부록 B).
        // ★ 탭 우측의 채팅 글리프는 **폐기**했다(사용자 확정 2026-07-27): 좌측 로고 + pane 안의 토글로
        //  이미 모드가 드러나고, 탭마다 작은 글리프가 하나 더 붙으면 라벨 폭만 먹는다.
        const modeGlyph = "";
        // 탭의 점 = "이 탭이 나를 부른다" **하나의 신호**. 두 가지를 합친다:
        //  · 대기 중인 승인/질문(카드는 그 탭을 열었을 때만 뜬다)
        //  · 미읽음 알림(본문 테두리는 보이는 탭만 그리므로, 가려진 탭은 여기서만 드러난다)
        //  활성 탭에는 안 찍는다 — 지금 보이고 있어서 본문이 이미 말하고 있다.
        const twin = isT && typeof t.win === "number" ? t.win : null;
        const tcwd = this.ctx.localPath || "";
        const waiting = (twin != null && i !== this.node.active && (
          paneApprovalCount(tcwd, twin) > 0
          || (!!tcwd && (appState.notifications || []).some((n) => !n.read && n.cwd === tcwd && n.win === twin))
        ))
          // 채팅 탭 — 답을 기다리는 요청이 있다(본문을 한 번이라도 띄운 탭만 안다. 그 전에는 알림이 알린다).
          || (t.kind === "chat" && i !== this.node.active && !!this._mixed.get(t.tid)?.conv?.needsAttention());
        // 에이전트 상태 표식 + 제목 — 사이드바 에이전트 행과 **같은 표식·같은 제목**을 쓴다(2026-10-07 사용자 요청).
        //  워커·코디네이터는 맡은 일의 제목, 채팅은 대화 제목. 에이전트가 없는 터미널에는 아무것도 안 단다.
        const sess = twin != null ? tabSession(this.ctx.hostDeviceId, tcwd, { win: twin })
          : t.kind === "chat" && t.threadId ? tabSession(this.ctx.hostDeviceId, tcwd, { threadId: t.threadId }) : null;
        const pref = tabPref(this.ctx.wsId, this.node, t);
        const shown = (pref && pref.name) || (sess && sess.title) || label;
        const oroleHtml = sess
          ? `<span class="ptab-orch">${agentGlyphHtml(sess.glyph, sess.worker ? ot("roleWorkerTip", { name: sess.title || "" }) : (GLYPH_TEXT[sess.glyph] ? ot(GLYPH_TEXT[sess.glyph]) : ""))}</span>`
          : "";
        tab.title = shown;
        tab.innerHTML = (pref && pref.color ? `<span class="ptab-color" style="background:${escapeHtml(pref.color)}"></span>` : "") + `<span class="ptab-ic">${iconHtml}</span><span class="ptab-title">${escapeHtml(shown)}</span>${modeGlyph}${oroleHtml}`
          + (waiting ? `<span class="ptab-wait" title="${i18n.t('응답을 기다리는 중')}"></span>` : "");
        const x = document.createElement("span");
        if (pref && pref.pin) {
          // 고정한 탭 — 닫기 대신 핀. 가운데 클릭·"다른 탭 닫기" 로도 안 닫힌다.
          x.className = "ptab-pin";
          x.title = i18n.t('고정됨');
          x.innerHTML = icons.pin({ size: 11 });
        } else {
          x.className = "ptab-x";
          x.innerHTML = icons.x({ size: 11 });
          x.addEventListener("click", (e) => { e.stopPropagation(); void this._askCloseTab(t); });
        }
        tab.appendChild(x);
        tab.addEventListener("contextmenu", (e) => this._openTabMenu(e, t));
        // 가운데 클릭 = 닫기(자동 스크롤은 막는다).
        tab.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); });
        tab.addEventListener("auxclick", (e) => { if (e.button === 1) { e.preventDefault(); if (!tabPref(this.ctx.wsId, this.node, t)?.pin) void this._askCloseTab(t); } });
        tab.addEventListener("click", (e) => {
          if (e.target.closest?.(".ptab-rename")) return;
          // 두 번 누르기 = 이름 바꾸기. 첫 클릭이 머리를 다시 그려 dblclick 은 오지 않을 수 있다 → 누른 횟수로 본다.
          if (e.detail === 2) { this._renameTab(t); return; }
          this.switchTab(i);
          // 사용자가 탭을 직접 클릭 = 그 터미널을 봄 → 알림 읽음(프로그램적 전환은 안 읽음).
          const tt = this.node.tabs[i];
          if (isTermTab(tt) && typeof tt.win === "number") this.ctx.onTabActivated?.(tt.win);
        });
        // 포인터 기반 드래그(WKWebView 에서 HTML5 draggable 불안정 → 텍스트 드래그 방지).
        tab.addEventListener("pointerdown", (e) => {
          if (e.button !== 0 || e.pointerType === "touch" || e.target.closest(".ptab-x, .ptab-rename")) return;
          // 탭 헤더 클릭 시에도 pane 포커스 — pointerdown preventDefault 가 pane 의 focus용 mousedown(l.341)을
          //  억제해 탭을 눌러도 활성 pane 이 안 바뀌던 문제. 여기서 직접 포커스한다.
          this.ctx.onFocus?.(this.id);
          e.preventDefault(); // 텍스트 선택/네이티브 드래그 차단
          this.ctx.onTabDragStart?.(this.id, i, e);
        });
        tabsEl.appendChild(tab);
      });
    } else {
      //  ⚠ 종류를 여기서 다시 나열하지 않는다 — 예전엔 `isIde ? … : 프리뷰` 라서 모바일 화면 pane 이
      //   "프리뷰" 라는 이름과 지구본 아이콘을 달고 다녔다(2026-08-05). 이름·아이콘 표는 한 벌이다.
      const kind = this.node.kind;
      const lbl = document.createElement("div");
      lbl.className = "ptab active static";
      const icHtml = kind === "preview"
        ? previewTabIconHtml(this.node.metaFav)
        : surfaceIcon(kind, this.node)({ size: 13 });
      const lblText = surfaceLabel(kind, this.node);
      lbl.innerHTML = `<span class="ptab-ic">${icHtml}</span><span class="ptab-title">${escapeHtml(lblText)}</span>`;
      const x = document.createElement("span");
      x.className = "ptab-x";
      x.innerHTML = icons.x({ size: 11 });
      x.addEventListener("click", (e) => { e.stopPropagation(); this.ctx.onClosePane?.(this.id); });
      lbl.appendChild(x);
      // IDE/프리뷰 탭도 잡아 pane 통째 이동(index<0).
      lbl.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.pointerType === "touch" || e.target.closest(".ptab-x")) return;
        this.ctx.onFocus?.(this.id); // 탭 클릭 시 pane 포커스(mousedown 억제 보완)
        e.preventDefault();
        this.ctx.onTabDragStart?.(this.id, -1, e);
      });
      tabsEl.appendChild(lbl);
    }

    // 추가류 버튼(새 터미널/분할/IDE/프리뷰)은 상단 워크스페이스 헤더의 통합 추가 버튼으로 이동
    //  (활성 pane 기준 자동 배치) — pane 헤더에는 pane 전용 컨트롤만 남긴다. 단축키(⌘D 등)는 유지.
    const ctrls = document.createElement("div");
    ctrls.className = "pane-ctrls";
    // 탐색기 토글은 IDE 파일 탭 바 맨 우측으로 이동(ide.js) — 혼합 탭으로 들어가도 보이게.
    const actTab = this.node.kind === "terminal" ? (this.node.tabs || [])[this.node.active] : null;
    if (actTab && isTermTab(actTab)) { // 탭이 하나도 없는 칸도 정상이다(isTermTab(undefined) 은 true)
      const win = typeof actTab.win === "number" ? actTab.win : null;
      const qb = headBtn(icons.zap, i18n.t("빠른 명령"), () => import("./quick-commands.js").then((m) => m.openQuickMenu(qb, appState.workspaces.find((w) => w.id === appState.activeWsId), win)));
      ctrls.append(qb);
    }
    this.head.append(tabsEl, ctrls);
    this._drawCrew(actTab);
    // 활성 탭이 스크롤 밖이면 보이게(탭 전환/추가 직후) — 레이아웃 확정 후 한 프레임 뒤.
    const act = tabsEl.querySelector(".ptab.active");
    if (act) requestAnimationFrame(() => { try { act.scrollIntoView({ inline: "nearest", block: "nearest" }); } catch (_) {} });
  }

  /** 코디네이터 터미널이면 탭바 아래에 워커 띠. 본문은 flex 로 줄고 ResizeObserver 가 다시 맞춘다. */
  _drawCrew(tab) {
    this._crewEl?.remove(); this._crewEl = null;
    if (!tab || typeof tab.win !== "number" || !isTermTab(tab) || tab.mode === "chat") return;
    const strip = buildCrewStrip({ host: this.ctx.hostDeviceId, cwd: this.ctx.localPath || "", win: tab.win, insert: (s) => { this.insertText(s); this.focus(); }, redraw: () => this._drawCrew(tab) });
    if (!strip) return;
    this._crewEl = strip;
    this.head.after(strip);
  }

  // ── 터미널 본문 ──
  _buildTerminal() {
    this.termEl = document.createElement("div");
    this.termEl.className = "pane-term";
    // 터미널 스킴 배경을 pane 여백까지 — 프리셋 배경이 앱 배경과 다를 때 띠가 지지 않게.
    try { this.termEl.style.background = termTheme().background || ""; } catch (_) {}
    this.body.appendChild(this.termEl);
    // 비소유자 표시(가림막 + "이 기기에 맞추기") — 크기 소유권은 사용자가 명시적으로 가져온다(설계 §1).
    //  모양·깜빡임 방지 판정은 owner-cover.js. 맞춘 뒤에는 바로 타이핑할 수 있게 터미널로 포커스를 준다.
    this.ownerCover = createOwnerCover({
      guardEl: this.termEl,
      onClaim: () => { this._claimOwnership(); try { this.term?.focus(); } catch (_) { /* noop */ } },
      onPeek: () => { try { this.term?.focus(); } catch (_) { /* noop */ } },
    });
    this.ownerPill = this.ownerCover.el;
    this.body.appendChild(this.ownerPill);
    this._grid = null; this._owner = null; this._isOwner = true; this._ownerFree = true; this._v3Seq = 0; this._v3Epoch = null;
    // 터미널 0개 상태의 자리 표시(자동 생성 금지 — 사용자가 명시적으로 추가).
    this.emptyEl = document.createElement("div");
    this.emptyEl.className = "pane-term-empty empty"; // 빈 상태 단일 패턴(.empty) — 모양은 styles.css 프리미티브 절
    this.emptyEl.style.display = "none";
    const msg = document.createElement("div");
    msg.className = "pane-term-empty-msg empty-title";
    msg.textContent = i18n.t('열린 터미널이 없습니다');
    // 안내 문구만 — 터미널 추가는 우측 상단 [+] 로(2026-10-02 QA: "필요한 건 사용자가 알아서").
    this.emptyEl.append(msg);
    this._emptyMsg = msg;
    this.body.appendChild(this.emptyEl);
    this.term = new Terminal({
      cursorBlink: true,
      fontSize: termFontPx(), // 기본 13px × 표시 배율(이 기기 로컬 설정)
      fontFamily: monoFontStack(), // 코드·터미널 글꼴 설정(theme.js) — 변경은 onAppearanceChange 가 반영
      // ★ 과거는 여기 그대로 쌓인다 — 일반 터미널과 같다(2026-09-10).
      //  v2(tty attach) 때는 tmux 가 리사이즈마다 pane 을 다시 그려서(`\e[K`+`\r\n` 반복) 스크롤백에
      //  "재도장 잔재"가 쌓였고, 그래서 여기를 0 으로 죽이고 별도 과거 오버레이를 그렸다. v3
      //  control mode 는 tty 를 안 그린다 — 리사이즈 3회 실측에서 %output 재도장 바이트 0(2026-09-10).
      //  게다가 재접속·탭전환 스냅샷(serializeRepaint)이 스크롤백까지 통째로 실어 오므로, 이 버퍼는
      //  어느 기기에서 언제 붙어도 데몬 VT 와 같은 과거를 갖는다.
      scrollback: LIVE_SCROLLBACK,
      convertEol: false,
      theme: termTheme(),
      // 최소 대비 자동 보정 — 프롬프트(p10k 등)가 팔레트 밖 256색 배경을 써도 글자가 항상 읽히게.
      minimumContrastRatio: termMinContrast(),
      // ★ TUI 가 마우스를 잡고 있어도 ⌥(Option)+드래그면 **우리 선택**을 만든다(2026-08-15).
      //  claude·vim 처럼 마우스 리포팅을 켠 앱이 떠 있으면 드래그가 전부 그 앱으로 가서, 화면에
      //  보이는 하이라이트는 **그 앱이 칠한 색**이다. claude 가 쓰던 256색 66번(#5F8787 세이지)은
      //  트루컬러 강등 산물이라 (a) 데몬의 COLORTERM/RGB 광고로 근본 차단하고 (b) theme.extendedAnsi
      //  가 66번을 선택색으로 리맵해(기존 세션용) 화면에선 항상 일반 선택색으로 보인다.
      macOptionClickForcesSelection: true,
      allowProposedApi: true,
      // OSC 8 하이퍼링크(에이전트 CLI 가 밑줄로 그리는 주소·파일) — 기본 동작은 웹뷰에서 아무 일도 안 한다.
      linkHandler: { allowNonHttpProtocols: true, activate: (e, uri) => this._openTermLink(uri, e) },
    });
    // 맨 글자 주소·경로도 누를 수 있게(term-links.js). 여는 곳은 채팅과 같다: 주소 → 브라우저 pane, 파일 → IDE.
    try { attachTermLinks(this.term, { url: (href, e) => this._openTermLink(href, e), path: (pth, line, e) => void this._openTermPath(pth, line, e) }); } catch (_) { /* 링크 없이도 터미널은 돈다 */ }
    // (여기 있던 CSI 2J 훅은 제거했다 — **한 번도 발화한 적이 없다**. tmux 는 `clear` 를 클라이언트에
    //  `\e[H\e[J`(ED 0)로 다시 그려 보내지 2J 를 보내지 않는다(pty 원시 바이트로 실측 2026-09-04).
    //  `clear` 가 과거까지 지우는 건 이제 tmux.conf 의 `scroll-on-clear off` 가 보장한다 — 그쪽이
    //  정본이라 세 기기(PC·안드로이드·iPad)가 같이 비워진다.)
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    if (SearchAddon) {
      try {
        this.searchAddon = new SearchAddon();
        this.term.loadAddon(this.searchAddon);
      } catch (_) {}
    }
    this.term.onData((d) => this._write(d));
    this.termEl?.addEventListener("contextmenu", (e) => this._openTermMenu(e));
    // 탭 제목의 원천 = 풀 window 이름("터미널 N", 전 기기 공유) — xterm 타이틀 이벤트로 덮지 않는다.
    // OSC 9;4 = 진행 표시(ConEmu) — 알림이 아니다. 시작 직후 벨(TUI 가 켜질 때 울리는 것)도 링을 그리지 않는다.
    this._bornAt = Date.now();
    this._registerOsc(9, (data) => { if (/^4;/.test(String(data))) return; this.ctx.onNotify?.(this.id, this._streamWin(), "", data); });
    this._registerOsc(777, (data) => {
      const parts = String(data).split(";");
      if (parts[0] === "notify") this.ctx.onNotify?.(this.id, this._streamWin(), parts[1] || "", parts.slice(2).join(";"));
    });
    this._registerOsc(99, (data) => this.ctx.onNotify?.(this.id, this._streamWin(), "", String(data).replace(/^.*?;/, "")));
    if (this.term.onBell) this.term.onBell(() => Date.now() - this._bornAt > 6000 && this.ctx.onNotify?.(this.id, this._streamWin(), "", i18n.t('알림')));
    this._buildChat();
    this._buildModeToggle();
  }

  // ── TUI ↔ Chat 토글(이 pane 본문 안, 우측 상단) ──────────────────────────────
  // 사용자 확정(2026-07-27): 토글은 **터미널 pane 본문 안 우측 상단**(탭바 아래, 터미널 내용 위)이다.
  //  "메인 영역"을 앱 헤더로 읽어 `.main-top` 으로 옮겼던 것은 오독이었다 → 되돌린다.
  //
  // ★ 과거 사고 2건을 이 구조가 막는다(둘 다 라이브 실증 — docs/구현설계-2026-07-25/15).
  //  ① 배치: 구버전 주석은 `.pane-body` 기준이라 적혀 있었지만 `.pane-body` 에 `position` 이 없어 실제
  //     오프셋 부모는 `.pane` 이었고, `top:6px` 이 30px 짜리 `.pane-head`(탭바) 안으로 들어가 탭을 덮었다.
  //     → `styles.css` 의 `.pane-body { position: relative }` 가 이 계약의 절반이다(지우면 재발).
  //  ② 클릭 영구 사문화: 매 렌더마다 버튼의 innerHTML 을 다시 써서 자식 SVG 를 교체했고, pane 내부
  //     mousedown(capture)이 `focusPane()`→`emit()` 을 발화하므로 mousedown 타깃이 mouseup 전에 소멸 →
  //     WebKit 이 `click` 을 아예 디스패치하지 않았다(중앙 3회 무반응 / 모서리 1회 성공으로 실증).
  //     → 이 노드는 **한 번만 만들고 절대 remove 하지 않는다**(숨김은 `.hidden` 클래스), 글리프는
  //       `_modeGlyph !== want` 일 때만 다시 쓴다. `focusPane` 의 "무변화면 emit 생략" 가드도 유지.
  _buildModeToggle() {
    const b = document.createElement("button");
    b.className = "pane-mode-toggle hidden";
    b.type = "button";
    this._modeGlyph = "";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      // TUI → 채팅(v2) 이어가기 — 옛 채팅 보기(v1)가 꺼진 지금 TUI 쪽 토글의 정본 행동이다.
      if (this._modeAdopt) {
        const t = this.node.tabs?.[this.node.active];
        if (t && isTermTab(t)) void this._adoptToChat(t);
        return;
      }
      this.toggleMode();
    });
    this._modeBtn = b;
    this.body.appendChild(b);
  }

  // 노출/모드 상태를 버튼에 반영. 판정은 `modeToggleState()`(정본 = agent-signal.js)가 전담한다.
  _syncModeToggle() {
    const b = this._modeBtn;
    if (!b) return;
    const st = this.modeToggleState();
    // 채팅 v2 로 이어가기(conv.adopt) — 채팅 탭의 "터미널에서 이어가기"의 반대 방향. 탭 우클릭 메뉴에만 있던 것을
    //  같은 자리의 토글로 꺼낸다(2026-12-07 사용자 요청: TUI ↔ 채팅 쌍방 전환). 조건은 탭 메뉴와 같다.
    const tab = this.node.tabs?.[this.node.active];
    const adopt = !st.on && this.node.kind === "terminal" && !!tab && isTermTab(tab) && typeof tab.win === "number"
      && this._agentOn(tab) && this.ctx.convGate?.() === true;
    this._modeAdopt = adopt;
    b.classList.toggle("hidden", !st.on && !adopt);
    if (!st.on && !adopt) return;
    // ★ 채팅 모드를 **색으로** 표시하지 않는다(사용자 확정 2026-07-27). 액센트 배경은 "선택된 필터"처럼
    //  읽혀 상태와 행동이 헷갈렸다 → 상태 표현은 글리프 교체 하나로만 한다(같은 이유로 `.active` 도 제거).
    // 이름은 설정 항목과 **한 벌**이다 — 설정에서 켠 것이 화면의 무엇인지 이어지지 않으면 토글이다.
    b.title = adopt ? i18n.t('채팅으로 이어가기') : st.chat ? i18n.t('터미널(TUI) 보기') : i18n.t('채팅 모드로 보기 (베타)');
    // ★ 글리프는 **실제로 바뀔 때만** 다시 쓴다(매번 쓰면 클릭이 죽는다 — ② 항).
    //  크기 16 = 워크스페이스 헤더 추가 버튼과 같은 값(앱은 자기 헤더 기준 19).
    const want = st.chat ? "term" : "chat";
    if (this._modeGlyph !== want) {
      this._modeGlyph = want;
      b.innerHTML = st.chat ? icons.terminal({ size: 16 }) : icons.chat({ size: 16 });
    }
  }

  // ── Chat 모드 본문(터미널 탭의 하위 모드 — 새 pane kind 가 아니다) ──
  //  호스트만 미리 만들고 ChatView 는 첫 진입 때 lazy 생성한다(에이전트를 안 쓰는 pane 에 비용 0).
  //  ★ 터미널 레이어는 언마운트하지 않는다 — display:none 으로 가리기만(혼합 탭과 동일 경로).
  //    언마운트하면 스트림이 끊기고 재연결 카운터가 소진돼 복귀 시 수 초 공백 + 고아 터미널이 생긴다.
  _buildChat() {
    this.chatHost = document.createElement("div");
    this.chatHost.className = "pane-chat";
    this.chatHost.style.display = "none";
    this.body.appendChild(this.chatHost);
  }

  // 활성 탭이 "에이전트가 붙은 터미널 탭"인가 — 판정 사다리 정본 = agent-signal.js(앱 agentPresence.ts 미러).
  //  ① push(agent_state) → 셸 확정만 항상-숨김 → ② 데몬 정규화 신호(목록 agent) → ③ tab.cmd 이름 →
  //  ③' 제목 글리프 → ④ 신호 없으면 **켠다**. push 가 비는 모든 순간(15분 스테일·WS 재접속 폐기·호스트
  //  오프라인·데몬 재기동·agentstate.v1 미선언)에 토글이 사라지던 것이 사용자 신고 증상이었고, ④ 가
  //  기본 ON 이라 ①→② 하강 전이에서 OFF 가 나올 수 없다(근거는 resolveAgentPresence 주석 ★ 항).
  // 탭 좌측 로고 — 붙어 있는 에이전트를 특정할 수 있을 때만 HTML, 모르면 null(호출측이 터미널 글리프).
  //  판정 입력은 _agentOn 과 **같은 재료**를 쓴다(신호 출처가 갈라지면 아이콘과 토글이 서로 다른 사실을
  //  주장한다 — 이 라운드 직전에 겪은 "표시와 클릭이 다른 대상" 사고와 같은 계열).
  _tabAgentMark(tab) {
    if (!tab || !isTermTab(tab) || typeof tab.win !== "number") return null;
    const cwd = this.ctx.localPath || "";
    // resolveDisplayBrand(표시 전용 사다리 — push.brand → tab.agentBrand → resolveAgentBrand).
    //  로컬 모델 터미널은 실행 신정이 claude 여도 모델 회사 로고를 그린다(2026-12-11).
    const brand = resolveDisplayBrand({
      push: this.ctx.agentStateOf?.(cwd, tab.win) || null,
      tab: { cmd: tab.cmd, title: tab.title, agent: tab.agent, agentName: tab.agentName, agentState: tab.agentState, mode: tab.mode, agentBrand: tab.agentBrand, agentModel: tab.agentModel },
    });
    // opencode(엔진 호스트) 마크는 보이지 않는다 — 연결된 모델이 알려지기 전에는 Cpt 마크(알려지면 push.brand 가 모델 회사 마크로 이긴다).
    const isOc = brand === "opencode" || (!brand && /^(opencode|oc)(\s*\|.*)?$/i.test(stripAgentGlyph(tab.title) || ""));
    return agentMarkHtml(isOc ? LOCAL_TUI_MARK : brand, { size: 13 });
  }

  _agentOn(tab) {
    if (!tab || !isTermTab(tab) || typeof tab.win !== "number") return false;
    const cwd = this.ctx.localPath || "";
    return resolveAgentPresence({
      push: this.ctx.agentStateOf?.(cwd, tab.win) || null,
      tab: {
        cmd: tab.cmd,
        // 판정 입력은 앱과 **같은 재료**여야 한다(교차 테스트가 이걸 고정한다) → window name 하나만.
        //  pane_title 원본을 폴백으로 두는 코드가 있었지만 도달 불가였다(자동 개명 포맷은 셸=폴더명 /
        //  그 외=pane_title|pane_current_command 로 항상 비지 않고, 수동 rename 은 사용자 이름이 얼어붙는다)
        //  → 이름이 얼어붙은 터미널의 글리프 소실은 사다리 ④(기본 ON)가 흡수한다.
        title: tab.title,
        agent: tab.agent,          // 데몬 정규화 플래그(additive — 구 데몬/Rust 목록엔 없다 = 모름)
        agentState: tab.agentState,
        mode: tab.mode,
      },
    }).on;
  }
  _chatReady(tab) {
    if (!tab || !isTermTab(tab) || typeof tab.win !== "number") return false;
    return resolveChatReady({
      push: this.ctx.agentStateOf?.(this.ctx.localPath || "", tab.win) || null,
      tab: { cmd: tab.cmd, title: tab.title, agent: tab.agent, agentName: tab.agentName, agentReady: tab.agentReady },
    });
  }
  _activeAgentBrand() {
    const tab = this.node.tabs?.[this.node.active];
    if (!tab || !isTermTab(tab) || typeof tab.win !== "number") return null;
    return resolveDisplayBrand({ // _tabAgentMark 와 같은 사다리(표시 전용) — 로컬 모델은 모델 회사 로고
      push: this.ctx.agentStateOf?.(this.ctx.localPath || "", tab.win) || null,
      tab: { cmd: tab.cmd, title: tab.title, agent: tab.agent, agentName: tab.agentName, agentState: tab.agentState, mode: tab.mode, agentBrand: tab.agentBrand, agentModel: tab.agentModel },
    });
  }
  // 지금 이 pane 이 Chat 모드를 그리고 있는가(리사이즈/크기주장 억제 판정의 단일 기준).
  //  ⚠ 판정은 **표시 조건(showActiveTab 의 chat)과 정확히 같아야 한다.** 여기에 _agentOn 을 AND 로 걸면
  //  claude 가 종료된 뒤에도 화면은 Chat 인데 억제 가드만 풀려, 창/분할 리사이즈 시 display:none 인 xterm 의
  //  스테일 cols/rows 로 ptyResize 를 보내고(_fitNow) 크기 주장(_claimSize)까지 되살아난다 —
  //  다른 기기가 쓰는 tmux 창 크기를 뺏는 과거 사고(12R·17R) 계열의 재발 경로다.
  _chatActive() {
    const tab = this.node.tabs?.[this.node.active];
    // 베타가 꺼져 있으면 mode 가 'chat' 이어도 화면은 터미널이다 → 여기서도 chat 이 아니다.
    //  (tab.mode 는 지우지 않는다 — 다시 켜면 보던 탭이 그대로 채팅으로 돌아온다.)
    return !!(tab && isTermTab(tab) && tab.mode === "chat" && chatBetaEnabled());
  }

  // TUI ↔ Chat 토글의 **노출/모드 판정**(그리기는 `_syncModeToggle` — 같은 pane 안이지만 분리해 둔다:
  //  판정은 앱과 동치 검증되는 순수 규칙, 그리기는 DOM 수명 규율이라 성격이 다르다).
  //  이 판정 경로(resolveToggleVisible/resolveAgentPresence)는 `test/agent-toggle.mjs` 가 앱과
  //  69,300 조합 동치로 고정한다 — 인라인 규칙으로 되돌리면 그 즉시 터진다.
  modeToggleState() {
    if (this.node.kind !== "terminal") return { on: false, chat: false };
    const tab = this.node.tabs?.[this.node.active];
    const chat = !!(tab && isTermTab(tab) && tab.mode === "chat");
    // 혼합 탭(IDE/프리뷰)이 활성이면 숨김 · win 미확정('new')이면 숨김(chat 스냅샷 키가 없다) ·
    //  이미 chat 모드면 에이전트가 사라져도 계속 표시(대화 기록을 읽고 TUI 로 돌아갈 길).
    //  ★ 이 세 규칙은 앱 `agentPresence.resolveToggleVisible` 과 **같은 함수**여야 한다(미러 = agent-signal.js).
    const on = resolveToggleVisible({
      isTerm: !!tab && isTermTab(tab),
      win: tab && isTermTab(tab) ? tab.win : null,
      chatMode: chat,
      agentOn: this._agentOn(tab),
      chatReady: this._chatReady(tab),
      betaOn: chatBetaEnabled(), // 베타 꺼짐 = 토글 자체가 없다(설정 > 작업 환경 > 채팅 모드)
    });
    return { on, chat };
  }

  // main-top 토글 클릭 → 이 pane 의 활성 터미널 탭 모드 전환.
  toggleMode() {
    const t = this.node.tabs?.[this.node.active];
    if (!t || !isTermTab(t)) return;
    this.setMode(t, t.mode === "chat" ? "tui" : "chat");
  }

  // 모드 전환 — tab 객체에 얹으므로 영속(pc-ui.json layout)·탭 이동(객체 참조 이동) 모두 자동 승계.
  //  기기 간 전파는 하지 않는다(세션 매니페스트 동기화는 폐지 상태 — 모드는 기기 로컬 규율).
  setMode(tab, mode) {
    if (!tab || !isTermTab(tab)) return;
    const next = mode === "chat" ? "chat" : "tui";
    if ((tab.mode || "tui") === next) return;
    tab.mode = next;
    if (next === "tui") delete tab.mode; // 기본값은 저장하지 않는다(하위호환 = 미지정도 tui)
    this._syncModeToggle();
    this.buildHead();
    this.showActiveTab();
    // 알림을 통해 채팅 모드로 들어와 내용을 확인한 것도 실제 열람이다. TUI 탭 클릭만 읽음으로
    // 처리하면 채팅을 다 보고도 알림 배지와 링이 남는다.
    if (next === "chat" && typeof tab.win === "number") this.ctx.onTabActivated?.(tab.win);
    // TUI 복귀 시 fit 은 showActiveTab 이 이미 1회 수행한다(여기서 또 부르면 리사이즈가 2회 나간다 —
    //  하네스에서 실측). 포커스만 터미널로 돌린다.
    if (next === "tui") this.focus();
    this.ctx.persist?.();
  }
  // 이 pane 터미널 스트림의 현재 win(tid) — 실제 attach 중인 터미널이 정본, 없으면 탭에서 유추.
  _streamWin() {
    if (typeof this._attachedWin === "number") return this._attachedWin;
    const a = this.node.tabs?.[this.node.active];
    if (a && isTermTab(a) && typeof a.win === "number") return a.win;
    const t = this.node.tabs?.find((x) => isTermTab(x) && typeof x.win === "number");
    return t ? t.win : null;
  }
  _registerOsc(ident, cb) {
    try {
      this.term.parser.registerOscHandler(ident, (data) => {
        try {
          cb(data);
        } catch (_) {}
        return true;
      });
    } catch (_) {}
  }
  _refreshTabLabels() {
    const titles = this.head.querySelectorAll(".ptab .ptab-title");
    this.node.tabs.forEach((t, i) => {
      if (titles[i]) titles[i].textContent = isTermTab(t) ? termTabLabel(t) : titles[i].textContent;
    });
  }

  // 내장 IDE(파일트리 + CodeMirror).
  // 파일 전송 계층 — 이 호스트면 로컬 fsapi(기본), 다른 PC 워크스페이스면 back fs 릴레이(원격 IDE).
  _ideFs() {
    return this.ctx.isLocal ? null : makeRemoteFs(this.ctx.hostDeviceId);
  }

  // 모바일 화면 — 프리뷰와 달리 네이티브 웹뷰가 아니라 그냥 <img> 다(겹침·좌표 보정이 없다).
  _buildEmulator() {
    import("./emulator-view.js").then((m) => {
      if (this._disposed) return;
      this.emu = new m.EmulatorView(this.body, {
        deviceId: this.node.deviceId || null,
        onDeviceChange: (id, name) => {
          this.node.deviceId = id;
          this.node.metaName = name || "";
          this.ctx.persist?.();
          this.buildHead();               // 탭 제목이 곧 기기명 — 고른 즉시 반영한다
        },
      });
    }).catch(() => { /* 모듈 로드 실패 = 화면이 비어 있을 뿐 — pane 전체를 죽이지 않는다 */ });
  }

  // ── 채팅 v2(탭 종류 `chat`) ──
  //  holder = 그 대화를 들고 있는 것(혼합 탭 객체 또는 독립 pane 의 node). 필드는 threadId·title·draft 뿐이고
  //  대화 본문은 레이아웃에 넣지 않는다(데몬이 정본). ctx 는 전부 라이브 getter — ChatView 와 같은 이유다.
  _convCtx(holder) {
    return {
      cwd: () => this.ctx.localPath || "",
      hostDeviceId: () => this.ctx.hostDeviceId ?? null,
      isLocal: () => !!this.ctx.isLocal,
      hostOffline: () => !!this.ctx.hostOffline,
      deviceName: () => appState.daemon?.device_name || "",
      tab: () => holder,
      // 값이 undefined 면 그 필드를 지운다(저장본에 빈 필드를 남기지 않는다).
      //  quiet = 초안처럼 화면에 안 보이는 값 — 헤더를 다시 그리지 않는다(입력 중 포커스를 건드리지 않게).
      patchTab: (p, o) => {
        let changed = false;
        for (const [k, v] of Object.entries(p || {})) {
          if (v === undefined || v === "") { if (k in holder) { delete holder[k]; changed = true; } }
          else if (holder[k] !== v) { holder[k] = v; changed = true; }
        }
        if (!changed) return;
        if (!(o && o.quiet)) this.buildHead();
        this.ctx.persist?.();
      },
      refreshHead: () => this.buildHead(),
      openFile: (rel) => this.ctx.onOpenIde?.(rel),
      openUrl: (url) => !!this.ctx.onOpenUrl?.(url),   // 대화 속 링크 → 이 워크스페이스의 브라우저 pane
      fs: () => this._ideFs() || api,
      openTerminal: (o) => this.ctx.onOpenAgentTerminal?.(o),
      markRead: (threadId) => { import("./state.js").then((S) => S.readThread(threadId)).catch(() => {}); },
      focusThread: (id) => !!this.ctx.onFocusThread?.(id, holder),
      openThreadTab: (id, title) => this.ctx.onOpenThread?.(id, title),
    };
  }

  /** 터미널에서 누른 주소 — http(s) 는 이 워크스페이스의 브라우저 pane, file:// 은 IDE, 그 밖(mailto 등)과 ⌘/Ctrl+클릭은 시스템. */
  _openTermLink(href, e) {
    const u = String(href || "").trim();
    if (!u) return;
    if (/^file:\/\//i.test(u)) { const pl = splitPathLine(u); void this._openTermPath(pl.path, pl.line, e); return; }
    const ext = () => api.openExternal(u).catch(() => {});
    if ((e && (e.metaKey || e.ctrlKey)) || !opensInBrowserPane(u) || !this.ctx || !this.ctx.onOpenUrl) { ext(); return; }
    try { if (!this.ctx.onOpenUrl(u)) ext(); } catch (_) { ext(); }
  }
  /** 터미널에서 누른 경로 — IDE 로(홈 안의 파일). 홈 밖이고 이 PC 의 파일이면 시스템 기본 앱. 없는 파일이면 조용히 무시. */
  async _openTermPath(pth, line, _e) {
    if (!pth || !this.ctx) return;
    const local = this.ctx.hostDeviceId == null || (appState.daemon && appState.daemon.deviceId === this.ctx.hostDeviceId);
    let home = "";
    if (local) { try { home = String(await api.fsAbs("") || ""); } catch (_) { home = ""; } }
    const cands = termPathCandidates(pth, { home, cwd: this.ctx.localPath || "" });
    //  후보마다 실제로 있는지 본다(그 폴더 목록 한 번) — 없는 곳을 열면 빈 파일 pane 만 남는다.
    const fs = this._ideFs() || api;
    const exists = async (rel) => {
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      try { const list = await fs.fsTree(parent, 1); return (Array.isArray(list) ? list : []).some((n) => n && n.path === rel); } catch (_) { return false; }
    };
    let rel = null;
    for (const c of cands) { if (await exists(c)) { rel = c; break; } }
    if (!rel) rel = cands[0] || null;   // 못 찾아도 연다 — 파일 pane 이 "열 수 없어요" 와 파일 트리로 안내한다
    if (rel) { this.ctx.onOpenIde?.(rel, line); return; }
    if (local) api.openPath(pth).catch(() => {});
  }

  _buildConv() {
    const host = document.createElement("div");
    host.className = "pane-conv";
    this.body.appendChild(host);
    this.conv = new ConvView(host, this._convCtx(this.node));
  }

  /** 지금 보이는 채팅 v2 뷰(없으면 null) — OS 드롭·포커스가 묻는다. */
  activeConv() {
    if (this.node.kind === "chat") return this.conv || null;
    if (this.node.kind !== "terminal") return null;
    const t = this.node.tabs?.[this.node.active];
    return t && t.kind === "chat" ? this._mixed.get(t.tid)?.conv || null : null;
  }

  // 터미널 탭 우클릭 메뉴 — 지금은 한 줄("채팅으로 이어가기"). 조건이 안 되면 메뉴를 띄우지 않는다
  //  (눌러도 안 되는 메뉴를 만들지 않는다): 에이전트가 붙어 있고, 이 PC 와 서버가 conv.v1 을 광고할 때만.
  /** 탭 메뉴(참고 앱 SortableTabContextMenu 순서) — 채팅으로 이어가기 · 고정 · 닫기들 · 이름 · 색. */
  _openTabMenu(e, tab) {
    e.preventDefault();
    e.stopPropagation();
    const ws = this.ctx.wsId;
    const pref = tabPref(ws, this.node, tab) || {};
    const others = this.node.tabs.filter((t) => t !== tab && !tabPref(ws, this.node, t)?.pin).length;
    const adopt = isTermTab(tab) && typeof tab.win === "number" && this._agentOn(tab) && this.ctx.convGate?.() === true;
    const items = [
      ...(adopt ? [{ icon: icons.chat({ size: 15 }), label: i18n.t('채팅으로 이어가기'), onClick: () => { void this._adoptToChat(tab); } }, { type: "sep" }] : []),
      { icon: icons.pin({ size: 15 }), label: pref.pin ? i18n.t('고정 해제') : i18n.t('고정'), onClick: () => { setTabPref(ws, this.node, tab, { pin: !pref.pin }); this.buildHead(); } },
      { type: "sep" },
      ...(pref.pin ? [] : [{ icon: icons.x({ size: 15 }), label: i18n.t('닫기'), onClick: () => { void this._askCloseTab(tab); } }]),
      ...(others ? [{ icon: icons.x({ size: 15 }), label: i18n.t('다른 탭 닫기'), onClick: () => this._closeOthers(tab) }] : []),
      ...((this.ctx.paneCount?.() || 1) > 1 ? [{ icon: icons.x({ size: 15 }), label: i18n.t('영역 닫기'), onClick: () => this.ctx.onClosePane?.(this.id) }] : []),
      { type: "sep" },
      { icon: icons.edit({ size: 15 }), label: i18n.t('이름 변경'), onClick: () => this._renameTab(tab) },
      ...(pref.name ? [{ icon: icons.refresh({ size: 15 }), label: i18n.t('원래 이름으로'), onClick: () => { setTabPref(ws, this.node, tab, { name: "" }); this.buildHead(); } }] : []),
      { type: "colors", icon: icons.palette({ size: 15 }), label: i18n.t('색상'), colors: TAB_COLORS.map(([title, c]) => ({ title, c, sel: (pref.color || "") === c, onClick: () => { setTabPref(ws, this.node, tab, { color: c }); this.buildHead(); } })) },
    ];
    import("./sidebar.js").then((m) => m.showPopupMenu(e.clientX, e.clientY, items)).catch(() => {});
  }

  // 터미널 → 채팅(§6.2). 데몬이 TUI 를 끝내고(소유자는 항상 1명) 그 대화를 채팅의 것으로 만든다.
  //  실패하면 아무것도 바뀌지 않는다 — 이유만 말한다(문구가 아니라 오류 code 로 고른다).
  async _adoptToChat(tab) {
    if (this._adopting) return;
    this._adopting = true;
    const toast = async (msg) => { try { (await import("./workspace-view.js")).wvToast(msg); } catch (_) { /* noop */ } };
    try {
      const r = await api.convAdopt({ cwd: this.ctx.localPath || "", tid: tab.win }, this.ctx.hostDeviceId ?? null);
      const th = (r && r.thread) || (r && r.data && r.data.thread) || null;
      if (!th || !th.id) { await toast(i18n.t('이 터미널에서 이어갈 대화를 찾지 못했어요')); return; }
      this.ctx.onOpenThread?.(th.id, th.title || "");
    } catch (err) {
      const m = /^HTTP \d{3}(?: ([A-Z][A-Z0-9_]+))?/.exec(String((err && err.message) || err || ""));
      await toast(adoptErrorText(m && m[1] ? m[1] : /^HTTP 409/.test(String(err)) ? "DAEMON_OFFLINE" : ""));
    } finally {
      this._adopting = false;
    }
  }

  _buildIde() {
    this.ide = new IdeView(this.ctx.localPath || "", this.body, {
      openPath: this.node.openPath || null,
      paneId: this.id,
      paneDropZone: this.ctx.paneDropZone,
      onFileSplit: this.ctx.onFileSplit,
      fs: this._ideFs(),
      single: true, // 파일 pane — 트리는 메인 영역 왼쪽 패널
      onOpenFailed: (rel) => this.ctx.onOpenFileFailed?.(rel),   // 못 열었으면 파일 트리를 연다
    });
  }

  // preview pane — 네이티브 임베디드 webview(iframe 아님 → X-Frame-Options 무관, 구글 등 다 뜸).
  //  툴바(DOM) + host(DOM placeholder) 위에 Rust 가 webview 를 얹어 위치/가시성 동기화.
  _buildFrame() {
    // 표면 ID — 탭↔독립 pane 전환에도 동일("pv-"+tid)해서 네이티브 webview 를 승계한다.
    this._pvId = "pv-" + (this.node.tid || this.id);
    this.previewBar = makePreviewBar({
      getId: () => this._pvId,
      getHost: () => this.previewHost,
      getCtx: () => this.ctx,
      initialUrl: this.node.url || DEFAULT_PREVIEW_URL,
      initialTheme: this.node.theme || (this.node.dark ? "dark" : ""),
      onThemeChange: (v) => { this.node.theme = v; delete this.node.dark; this.ctx.persist?.(); },
      onNavigate: (u) => {
        this.node.url = u;
        this.previewUrl = u;
        this._applyPvEff(u, true);
        this.ctx.persist?.();
      },
      onMeta: (m) => {
        this.node.metaTitle = m.title || "";
        this.node.metaFav = m.favicon || "";
        this._refreshStaticTabMeta();
        this.ctx.persist?.();
      },
    });
    const host = document.createElement("div");
    host.className = "preview-host";
    this.previewHost = host;
    if (!this.node.url) { this.node.url = DEFAULT_PREVIEW_URL; this.ctx.persist?.(); }
    this.previewUrl = this.node.url;
    // webview 로드용 실효 URL(원격이면 프록시로 치환) — 복원된 URL 도 즉시 매핑.
    this._pvEffUrl = this.previewUrl;
    if (this.previewUrl) this._applyPvEff(this.previewUrl, false);
    this.body.append(this.previewBar.el, host);
    dtAttachHost(this._pvId, host); // 승계된 데브툴 세션이 있으면 새 host 에 재부착
  }

  // 독립 프리뷰 pane 의 실효 URL 반영(PreviewSurface._applyEff 와 동일 규칙).
  _applyPvEff(u, navigate) {
    remotePreviewUrl(u, this.ctx)
      .catch(() => u)
      .then((eff) => {
        if (this.node.kind !== "preview") return;
        this._pvEffUrl = eff;
        this._previewKey = ""; // 강제 재동기화(없으면 생성)
        if (navigate) api.previewNavigate(this._pvId, eff).catch(() => {});
      });
  }
  // 독립 프리뷰 pane 의 정적 탭 라벨을 페이지 메타(제목/파비콘)로 갱신.
  _refreshStaticTabMeta() {
    if (this.node.kind !== "preview") return;
    const t = this.head.querySelector(".ptab-title");
    if (t) t.textContent = this.node.metaTitle || i18n.t('프리뷰');
    const ic = this.head.querySelector(".ptab-ic");
    if (ic) ic.innerHTML = previewTabIconHtml(this.node.metaFav);
  }

  // ── 마운트 ──
  async mount() {
    if (this.mounted) return;
    this.mounted = true;
    if (this.node.kind === "ide") {
      this.ide.mount();
      this.ro = new ResizeObserver(() => this.ide.refresh());
      this.ro.observe(this.el);
      return;
    }
    if (this.node.kind === "preview") {
      this._startPreviewSync();
      return;
    }
    if (this.node.kind === "chat") {
      this.conv?.mount();
      this.conv?.setVisible(true);
      return;
    }
    if (this.node.kind !== "terminal") return;
    this.term.open(this.termEl);
    this._loadRenderer();
    this._setupInput();
    this._fitNow();
    // 폰트 lazy-load 대응 — xterm 은 open() 시점 폰트로 글자폭을 캐시한다. 웹폰트가 그 뒤에
    //  로드되면 셀 폭이 변하는데(실측 7.559→7.724) 재측정 없이는 낡은 폭으로 잡은 cols 가
    //  유지돼 마지막 열이 잘린다. fontFamily 재할당이 강제 재측정 트리거다(모바일과 동일 수법).
    try {
      document.fonts?.ready?.then(() => {
        if (this._disposed || !this.term) return;
        const fam = this.term.options.fontFamily;
        this.term.options.fontFamily = "monospace";
        this.term.options.fontFamily = fam;
        this._fitNow();
        this.term.refresh(0, this.term.rows - 1);
      });
    } catch (_) {}
    // 스트림은 "터미널" 탭 기준 — 활성 탭이 IDE/프리뷰(혼합 탭)여도 백그라운드 터미널은 유지.
    //  터미널 탭이 하나도 없으면 채널 없이 혼합 탭 본문만 표시.
    const active = this.node.tabs[this.node.active];
    const termTab = (isTermTab(active) && active) || this.node.tabs.find((t) => isTermTab(t));
    if (termTab) {
      const win = await this._ensureWin(termTab);
      if (typeof win === "number") this._openChannel(win); // 확보 실패(탭 회수)면 빈 상태 유지
    }
    this.showActiveTab();
    // Chat 모드 중 창/분할 리사이즈로는 tmux window 를 건드리지 않는다(검증 게이트 4: 전후 동일).
    //  복귀 시 setMode 가 1회 fit 하므로 크기는 그때 맞는다.
    this.ro = new ResizeObserver(() => {
      if (!this._chatActive()) this._fitNow();
      this._mixed.forEach((m) => m.ide?.refresh());
    });
    this.ro.observe(this.el);
  }

  // GPU 렌더러(webgl→canvas→dom 폴백) — 마지막 열 잘림의 근본 수정(2026-07-27 픽셀 실측).
  //  DOM 렌더러는 WebKit 텍스트 레이아웃(letter-spacing 서브픽셀 라운딩)에 의존해 행 끝으로
  //  갈수록 글리프가 오른쪽으로 밀리고, 마지막 열 글리프가 클립 밖으로 나가 아예 안 그려진다
  //  (버퍼엔 │ 가 있는데 세로선 픽셀 0 — 가로 ─ 는 셀을 가득 채워 선이 이어져 보여 오진 유발).
  //  webgl/canvas 는 셀을 디바이스 픽셀 격자에 직접 그려 드리프트 자체가 없다. 모바일
  //  TerminalWebView 가 같은 구성으로 무증상임을 확인하고 이식했다.
  _loadRenderer() {
    const useCanvas = () => {
      try {
        const c = new window.CanvasAddon.CanvasAddon();
        this.term.loadAddon(c);
        return true;
      } catch (_) { return false; }
    };
    try {
      const gl = new window.WebglAddon.WebglAddon();
      gl.onContextLoss(() => { try { gl.dispose(); } catch (_) {} useCanvas(); });
      this.term.loadAddon(gl);
    } catch (_) { useCanvas(); }
  }

  async _ensureWin(tab) {
    if (this.ctx.isLocal && isTermTab(tab) && (tab.win === "new" || tab.win == null)) {
      try {
        // 풀의 미배치 터미널 먼저 입양(첫 진입 시 남발 방지) → 없으면 풀에 새 터미널 생성(전 기기 공유).
        //  '+'로 만든 탭(fresh)은 입양 없이 반드시 새로 생성(사용자가 새 터미널을 명시 요청).
        const r = (!tab.fresh && (await this.ctx.claimPoolWin?.())) || (await api.newWindow(this.ctx.localPath || "", this.id));
        tab.win = r.index;
        if (r.name) tab.title = r.name;
      } catch (e) {
        // 확보 실패 = 탭 회수. 과거의 win=0 폴백은 어떤 목록에도 없는 유령 win 이라
        //  리컨실러 탭 제거의 씨앗이었다(실제 저장본 [0] 흔적). 'new' 로 남기는 것도
        //  pending 가드가 리컨실을 정지시키므로 금물 — 깨끗이 걷어내고 로그만 남긴다.
        api.debugLog(`ensureWin: 터미널 확보 실패 pane=${this.id} — 탭 회수 (${e})`);
        const i = this.node.tabs.indexOf(tab);
        if (i >= 0) {
          this.node.tabs.splice(i, 1);
          this.node.active = Math.max(0, Math.min(this.node.tabs.length - 1, this.node.active));
          this.buildHead();
          this.showActiveTab();
        }
        delete tab.fresh;
        this.ctx.onSurfacesChanged?.();
        this.ctx.persist?.();
        return null;
      }
      delete tab.fresh;
      this.ctx.onSurfacesChanged?.();
    }
    // "터미널 추가 ▾ → Claude" — tid 를 아는 **유일한 지점**이 여기다(탭 추가·분할 두 경로가 모두
    //  이 함수를 지난다). 명령 타이핑 자체는 데몬(agents.launch)이 한다: 새 셸이 사용자 rc 를 다
    //  읽기 전에 키를 보내면 씹히는데, 그 준비 판정을 클라마다 구현하면 한쪽만 고쳐지는 결함이 된다.
    //  ⚠ 반드시 지운다 — 영속(pc-ui.json)에 남으면 앱을 켤 때마다 에이전트가 저절로 실행된다.
    if (tab && tab.launchAgent) {
      const agentId = tab.launchAgent;
      const args = Array.isArray(tab.launchArgs) ? tab.launchArgs.filter((x) => typeof x === "string" && x) : [];
      delete tab.launchAgent;
      delete tab.launchArgs;
      if (tab.win != null && tab.win !== "new") {
        api.agentsLocal("agents.launch", { cwd: this.ctx.localPath || "", index: tab.win, id: agentId, ...(args.length ? { args, fresh: true } : {}) })
          .catch((e) => api.debugLog(`agents.launch 실패 pane=${this.id} agent=${agentId} — ${e}`));
      }
    }
    return tab.win;
  }

  // 크기 주장(스로틀) — 사용자가 이 pane 을 실제로 만질 때(클릭/포커스/타이핑), 표시 창이 다른
  //  기기 크기로 잡혀 있으면 Rust 가 클라이언트 nudge 로 회수한다(이미 내 크기면 no-op).
  //  모바일은 키보드 노출 등 실 리사이즈가 자연 클레임을 만들지만 PC 는 이 훅이 유일한 계기다.
  _claimSize(sync = false) {
    if (!this.ctx.isLocal || this.node.kind !== "terminal" || localTmuxBackend()) return;
    // Chat 모드는 터미널을 "보고 있지 않다" = 크기 주장 자격이 없다. 여기서 주장하면 다른 기기가
    //  실제로 쓰고 있는 창 크기를 놀고 있는 화면이 뺏는다(PaneView.tsx:540 주석과 같은 사고).
    if (this._chatActive()) return;
    const n = Date.now();
    if (n - (this._lastClaim || 0) < 1200) return;
    this._lastClaim = n;
    api.ptyClaim(this.id, sync).catch(() => {});
  }

  // 이 pane 의 attach 를 지정 터미널(tid)로 재수립 — 전용 세션 모델의 탭 전환/드롭 이동 공용.
  //  이미 그 터미널에 붙어 있으면 no-op. 로컬 tmux attach 라 전환은 즉시(전체 화면 재그리기).
  async _reattach(win) {
    if (typeof win !== "number" || !this.ctx.isLocal || this.node.kind !== "terminal") return;
    if (this._attachedWin === win) return;
    // 의도된 교체 — 구 attach 의 exit 이벤트가 "[세션 종료]" 안내/재연결 루프를 타지 않게 표식.
    //  반드시 시간 제한(2s) — 닫을 채널이 없던 경우 exit 이 안 와서 표식이 남으면, 이후의 "진짜"
    //  종료 이벤트를 삼켜 pane 이 죽은 채 침묵(입력 무반응·복구 루프 미작동)하는 사고가 났다.
    this._expectExit = true;
    clearTimeout(this._expectExitTimer);
    this._expectExitTimer = setTimeout(() => { this._expectExit = false; }, 2000);
    // pty_close 왕복을 기다리지 않는다(2026-08-15 성능 라운드) — pty_open(replace=true)이 Rust 안에서
    //  구 attach 를 원자적으로 교체한다. IPC 1왕복 = 탭 전환 즉시성.
    this._openChannel(win, true);
  }

  // ── 탭 조작 ──
  // launchAgent: 'claude' | 'codex' | … — 새 터미널이 준비되면 그 명령을 타이핑해 실행한다(§_ensureWin).
  // launchArgs: 그 실행에 붙일 인자(채팅 v2 → 터미널 이어가기의 `--resume <id>`). launchAgent 없이는 뜻이 없다.
  async addTab(launchAgent, launchArgs) {
    if (this.node.kind !== "terminal" || !this.ctx.isLocal) return;
    const tab = {
      win: "new", title: "", fresh: true,
      ...(launchAgent ? { launchAgent, ...(Array.isArray(launchArgs) && launchArgs.length ? { launchArgs } : {}) } : {}),
    };
    this.node.tabs.push(tab);
    this.node.active = this.node.tabs.length - 1;
    this.buildHead();
    this.showActiveTab(); // 빈 상태 자리표시 → 터미널 본문 전환
    const win = await this._ensureWin(tab);
    // await 사이 탭이 다른 pane 으로 드래그돼 사라졌을 수 있음 → 아직 이 pane 소속일 때만 반영.
    if (!this.node.tabs.includes(tab)) return;
    this.buildHead(); // 자동 개명이 부여한 이름 반영
    this._reattach(win);
    this.ctx.persist?.();
    this.ctx.onSurfacesChanged?.();
    this.focus();
  }
  /**
   * 이 pane 에서 파일을 연다(명령 팔레트의 파일 열기). 열 수 있으면 true.
   *  **이미 있는 IDE 를 먼저 쓴다** — 파일 하나 열 때마다 IDE 를 새로 만들면 화면이 순식간에
   *  IDE 로 뒤덮인다(cmux 를 쓰는 사람이 가장 싫어하는 결과).
   */
  openFileHere(rel, line) {
    if (!rel) return false;
    if (this.node.kind === "ide" && this.ide) {
      try { this.ide.openFile(rel, line || undefined)?.catch?.(() => {}); } catch (_) { /* noop */ }
      return true;
    }
    const i = (this.node.tabs || []).findIndex((t) => t.kind === "ide");
    if (i < 0) return false;
    const tab = this.node.tabs[i];
    tab.openPath = rel;                       // 아직 본문이 없으면 mount 때 이 경로로 연다
    const after = () => {
      const m = this._mixed.get(tab.tid);
      if (m && m.ide) { try { m.ide.openFile(rel, line || undefined)?.catch?.(() => {}); } catch (_) { /* noop */ } }
    };
    if (this.node.active !== i) this.switchTab(i).then(after, after);
    else after();
    return true;
  }

  async switchTab(i) {
    if (i === this.node.active) {
      this.focus();
      return;
    }
    this.node.active = i;
    this.buildHead();
    const tab = this.node.tabs[i];
    if (isTermTab(tab)) {
      const win = await this._ensureWin(tab);
      if (this.node.tabs[this.node.active] === tab) this._reattach(win);
      // 읽음 처리 없음 — switchTab 은 프로그램적으로도 호출된다(알림 활성화/점프). 읽음은
      //  사용자가 탭/터미널을 직접 클릭할 때만(buildHead 탭 클릭·_setupInput mousedown).
    }
    this.showActiveTab();
    this.ctx.persist?.();
    this.focus();
  }
  /** 닫기 — 모바일 화면 탭이면 켜진 기기를 끌지 먼저 묻는다(emulator-close.js). 취소면 그대로. */
  async _askCloseTab(tab) {
    if (tab.kind === "emulator") {
      const ok = await confirmEmulatorClose(tab, this.ctx.layout?.() || null).catch(() => true);
      if (!ok) return;
    }
    const at = this.node.tabs.indexOf(tab); // 묻는 사이 탭 순서가 바뀌었을 수 있다
    if (at >= 0) this.closeTab(at);
  }
  /** 다른 탭 닫기 — 고정한 것은 남긴다. 터미널이 끼어 있으면(완전히 끝난다) 한 번 묻는다. */
  _closeOthers(tab) {
    const victims = this.node.tabs.filter((t) => t !== tab && !tabPref(this.ctx.wsId, this.node, t)?.pin);
    const terms = victims.filter((t) => isTermTab(t)).length;
    const run = async () => { for (const t of victims) await this._askCloseTab(t); };
    if (!terms) { void run(); return; }
    import("./sidebar.js").then((m) => m.confirmDialog({
      title: i18n.t('다른 탭 닫기'),
      lines: [i18n.t('터미널 {n}개가 완전히 끝나요. 실행 중인 작업도 멈춰요.', { n: terms })],
      confirmLabel: i18n.t('닫기'),
      onConfirm: () => { void run(); },
    })).catch(() => {});
  }
  _renameTab(tab) {
    const i = this.node.tabs.indexOf(tab);
    const el = this.head.querySelectorAll(".pane-tabs .ptab")[i]?.querySelector(".ptab-title");
    if (!el || this._renamingTab) return;
    const input = document.createElement("input");
    input.className = "ptab-rename";
    input.value = el.textContent;
    input.spellcheck = false;
    el.replaceWith(input);
    this._renamingTab = true;
    const done = (save) => {
      if (!this._renamingTab) return;
      this._renamingTab = false;
      if (save) setTabPref(this.ctx.wsId, this.node, tab, { name: input.value.trim().slice(0, 80) });
      this.buildHead();
      if (document.activeElement === document.body) this.focus();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); done(true); } else if (e.key === "Escape") { e.preventDefault(); done(false); }
    });
    input.addEventListener("blur", () => done(true));
    for (const ev of ["pointerdown", "mousedown", "click", "dblclick"]) input.addEventListener(ev, (e) => e.stopPropagation());
    requestAnimationFrame(() => { input.focus(); input.select(); });
  }
  closeTab(i) {
    const tab = this.node.tabs[i];
    if (isTermTab(tab)) {
      // 터미널 탭 = 완전 삭제(전 기기 공통) — 전용 세션 kill. 목록에서도, 실체도 사라진다.
      if (this.ctx.isLocal && typeof tab.win === "number") api.killWindow(this.ctx.localPath || "", tab.win).catch(() => {});
      if (this._attachedWin === tab.win) this._attachedWin = null; // 죽은 attach — 아래서 갈아탐
    } else {
      // IDE/프리뷰 탭 = 이 기기 뷰만 닫힘. 프리뷰면 다른 기기도 같이 닫도록 신호(원격 적용 중이면 재전파 안 함).
      noteClosed(this.ctx.wsId, tab);
      this.disposeMixedTab(tab);
      if (tab.kind === "preview") this.ctx.onSurfaceClosed?.("preview");
    }
    this.node.tabs.splice(i, 1);
    if (!this.node.tabs.length) {
      this.ctx.onClosePane?.(this.id);
      return;
    }
    if (this.node.active >= this.node.tabs.length) this.node.active = this.node.tabs.length - 1;
    this.buildHead();
    const at = this.node.tabs[this.node.active];
    if (at && isTermTab(at)) this._reattach(at.win);
    this.showActiveTab();
    this.ctx.onSurfacesChanged?.();
    this.ctx.persist?.();
  }

  // ── 혼합 탭(IDE/프리뷰) 본문 관리 ──
  _ensureMixed(tab) {
    if (!tab.tid) tab.tid = newTid();
    let m = this._mixed.get(tab.tid);
    if (m) return m;
    const host = document.createElement("div");
    host.className = "pane-mixed";
    this.body.appendChild(host);
    m = { host };
    if (tab.kind === "ide") {
      m.ide = new IdeView(this.ctx.localPath || "", host, {
        openPath: tab.openPath || null,
        paneId: this.id,
        paneDropZone: this.ctx.paneDropZone,
        onFileSplit: this.ctx.onFileSplit,
        fs: this._ideFs(),
        single: true,
      });
      m.ide.mount();
    } else if (tab.kind === "chat") {
      host.classList.add("pane-conv");
      m.conv = new ConvView(host, this._convCtx(tab));
      m.conv.mount();
    } else if (tab.kind === "emulator") {
      // 동적 import 라 탭 객체에 먼저 자리를 잡아 둔다 — 로드 전에 showActiveTab 이 돌아도
      //  `m.emu?.setVisible` 이 조용히 넘어가고, 로드되면 그때의 가시성으로 시작한다.
      import("./emulator-view.js").then((mod) => {
        if (!this._mixed.has(tab.tid)) return;   // 그 사이 닫혔다
        m.emu = new mod.EmulatorView(host, {
          deviceId: tab.deviceId || null,
          onDeviceChange: (id, name) => {
            tab.deviceId = id;
            tab.metaName = name || "";
            this.ctx.persist?.();
            this.buildHead();
          },
        });
        m.emu.setVisible(host.style.display !== "none");
      }).catch(() => { /* 모듈 로드 실패 = 탭이 비어 있을 뿐 — pane 전체를 죽이지 않는다 */ });
    } else {
      m.preview = new PreviewSurface(host, tab.tid, tab, () => this.ctx.persist?.(), () => this.buildHead(), this.ctx);
    }
    this._mixed.set(tab.tid, m);
    return m;
  }
  disposeMixedTab(tab, keepWebview) {
    const m = tab && tab.tid ? this._mixed.get(tab.tid) : null;
    if (!m) return;
    m.ide?.dispose();
    m.emu?.dispose();
    m.conv?.dispose();
    m.preview?.dispose(keepWebview);
    m.host.remove();
    this._mixed.delete(tab.tid);
  }
  // 활성 탭 kind 에 맞춰 본문 표시 전환(터미널 ↔ IDE/프리뷰). 터미널 스트림은 숨겨도 유지.
  showActiveTab() {
    if (this.node.kind !== "terminal" || !this.termEl) return;
    const tab = this.node.tabs[this.node.active];
    // 표시 대상이 **실제로 바뀌었을 때만** 과거 보기를 접는다(가려진 채 남으면 유령 화면이 된다).
    const sig = `${this.node.active}|${tab ? tab.tid || tab.win : ""}|${tab ? tab.kind || "term" : ""}|${tab ? tab.mode || "tui" : ""}|${this.node.tabs.length}`;
    if (this._surfaceSig !== sig) this._surfaceSig = sig;
    const isT = isTermTab(tab);
    if (!isT && tab) this._ensureMixed(tab);
    const empty = !this.node.tabs.length;
    // Chat 모드 = 터미널 탭이지만 본문은 채팅. 터미널 레이어는 살아 있는 채로 가려진다.
    // 베타 꺼짐 → 채팅 본문을 띄우지 않는다(토글도 없으므로 돌아올 길 없는 화면이 되면 안 된다).
    const chat = !empty && isT && !!tab && tab.mode === "chat" && chatBetaEnabled();
    if (chat) this._ensureChat();
    if (this.emptyEl) {
      this.emptyEl.style.display = empty ? "flex" : "none";
      // ★ 호스트가 꺼져 있으면 "열린 터미널이 없습니다 + [새 터미널]" 을 보여 주지 않는다
      //  (2026-08-14 사용자 지적: "안 켜진 PC 인데?"). 그건 **모른다는 사실을 아는 것처럼** 말하는
      //  화면이다 — 데몬이 없으니 터미널이 있는지 없는지 알 수 없고, 버튼을 눌러도 만들 수 없다.
      if (empty) this._paintEmptyState();
    }
    this.termEl.style.display = !empty && isT && !chat ? "" : "none";
    this._syncOwnerCtx();
    if (this.chatHost) this.chatHost.style.display = chat ? "flex" : "none";
    this.chat?.setVisible(chat);
    if (chat) {
      this.chat?.retarget();                       // 활성 터미널 탭이 바뀌었으면 그 대화로 재타깃
      this.chat?.setAgentGone(!this._agentOn(tab)); // 종료돼도 자동 전환하지 않고 배너만(§6-4)
    }
    for (const [tid, m] of this._mixed) {
      const on = !isT && tab && tab.tid === tid;
      m.host.style.display = on ? "flex" : "none";
      if (on && m.ide) m.ide.refresh();
      m.emu?.setVisible(!!on);
      m.conv?.setVisible(!!on);
      m.preview?.setVisible(!!on);
    }
    // ★ Chat 모드에서는 fit 을 부르지 않는다 — fit → ptyResize → tmux window 리사이즈가 되고,
    //   그게 "프롬프트 무한누적"(17R) 계열 사고의 진범이었다. 복귀 시 setMode 가 1회만 맞춘다.
    if (isT && !chat) this._fitNow();
    this._syncModeToggle();
  }

  /** 빈 칸 — 무엇을 열지 고르는 자리(참고 앱 SplitPaneLanding). 호스트가 꺼져 있으면 "만들 수 있다"고 말하지 않는다. */
  _paintEmptyState() {
    const off = !!this.ctx.hostOffline;
    const agents = off ? [] : cachedAgents().agents.filter((a) => a.installed && a.id !== "local" && a.id !== "opencode").slice(0, 3);   // opencode 는 엔진 호스트 — 사용자에겐 LOCAL_TUI_NAME 한 항목
    const lAg = off ? null : localAgentOf(cachedAgents().agents);
    const lModels = lAg && lAg.installed ? localModelsOf(lAg) : [];
    const sig = JSON.stringify([off, agents.map((a) => a.id), lModels.map((m) => m.id), hasClosed(this.ctx.wsId), this.ctx.paneCount?.() > 1, this.ctx.convGate?.() === true, i18n.getLang?.()]);
    if (this._emptyOff === sig) return;   // 바뀔 때만 손댄다(매 렌더 DOM 수정 금지)
    this._emptyOff = sig;
    if (!this._emptyMsg) return;
    this._emptyMsg.textContent = off ? i18n.t('이 PC가 꺼져 있어요 · 켜면 여기에 터미널이 나타나요') : i18n.t('이 자리에 열기');
    this.emptyEl.querySelector(".pane-land")?.remove();
    if (off) return;
    if (!cachedAgents().agents.length) loadAgents(false).then(() => { if (this.emptyEl?.isConnected && !this.node.tabs.length) this._paintEmptyState(); }).catch(() => {});
    const land = document.createElement("div");
    land.className = "pane-land";
    const binds = bindings();
    const row = (icon, label, run, cmd) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "pane-land-row";
      b.innerHTML = `<span class="pl-ic">${icon}</span><span class="pl-nm"></span>` + (cmd && binds[cmd] ? `<kbd>${escapeHtml(formatCombo(binds[cmd], IS_APPLE))}</kbd>` : "");
      b.querySelector(".pl-nm").textContent = label;
      b.addEventListener("click", () => { this.ctx.onFocus?.(this.id); run(); });
      land.appendChild(b);
    };
    const open = (kind, extra) => this.ctx.onLanding?.(this.id, kind, extra);
    // 로컬 모델 항목의 로고 = **모델 회사** 마크(데몬이 brand 를 싣는다 — 구 데몬이면 'local' 폴백).
    const agentBrandOf = (a) => (a && a.id === LOCAL_AGENT && lModels.length ? (lModels[0].brand || LOCAL_AGENT) : (a && a.id) || null);
    for (const a of agents) row(agentMarkHtml(agentBrandOf(a), { size: 16 }) || icons.terminal({ size: 16 }), a.name, () => open("terminal", { launchAgent: a.id }));
    // 로컬 모델(설정 › 로컬 AI 에서 받아 둔 것) — 하나면 바로, 여럿이면 이 PC 의 모델 중에서 고른다.
    if (lModels.length) {
      row(agentMarkHtml(LOCAL_TUI_MARK, { size: 16 }), lModels.length === 1 ? LOCAL_TUI_NAME : LOCAL_TUI_NAME + " ›", () => {
        if (lModels.length === 1) { open("terminal", localLaunch(lModels[0].id)); return; }
        const b = land.querySelector(".pane-land-row.pl-local") || land;
        const r = b.getBoundingClientRect();
        void import("./sidebar.js").then((m) => m.showPopupMenu(r.right - 8, r.top, lModels.map((lm) => ({ icon: agentMarkHtml(LOCAL_TUI_MARK, { size: 14 }), label: `${LOCAL_TUI_NAME} · ${lm.label}`, onClick: () => open("terminal", localLaunch(lm.id)) }))));
      });
      land.lastElementChild?.classList.add("pl-local");
    }
    row(icons.terminal({ size: 16 }), i18n.t('터미널'), () => open("terminal"), "ws.addTerminal");
    // 채팅 — 터미널처럼 무엇과 대화할지 고른다(Claude·Codex·로컬 모델 › 이 PC 의 모델). 고를 것이 하나면 바로 연다.
    if (this.ctx.convGate?.() === true) {
      const CHAT_AGENTS = ["claude", "codex", "gemini"];
      const chatAgents = off ? [] : cachedAgents().agents.filter((a) => a.installed && CHAT_AGENTS.includes(a.id));
      const picks = [...chatAgents.map((a) => ({ icon: agentMarkHtml(a.id, { size: 14 }) || "", label: a.name, agent: a.id, model: "" })),
        ...lModels.map((lm) => ({ icon: agentMarkHtml(LOCAL_TUI_MARK, { size: 14 }), label: lModels.length === 1 ? LOCAL_TUI_NAME : `${LOCAL_TUI_NAME} · ${lm.label}`, agent: LOCAL_AGENT, model: lm.id }))];
      const openChat = (p) => { void import("./conv-view.js").then((m) => { if (p) m.presetNewChat(p.agent, p.model); open("chat"); }); };
      row(icons.chat({ size: 16 }), picks.length > 1 ? i18n.t('채팅') + " ›" : i18n.t('채팅'), () => {
        if (picks.length <= 1) { openChat(picks[0]); return; }
        const b = land.querySelector(".pane-land-row.pl-chat") || land;
        const r = b.getBoundingClientRect();
        void import("./sidebar.js").then((m) => m.showPopupMenu(r.right - 8, r.top, picks.map((p) => ({ icon: p.icon, label: p.label, onClick: () => openChat(p) }))));
      });
      land.lastElementChild?.classList.add("pl-chat");
    }
    row(icons.globe({ size: 16 }), i18n.t('브라우저'), () => open("preview"), "ws.addPreview");
    row(icons.search({ size: 16 }), i18n.t('파일로 가기'), () => import("./palette.js").then((m) => m.openPalette()).catch(() => {}), "palette.open");
    row(icons.smartphone({ size: 16 }), i18n.t('모바일 화면'), () => open("emulator"));
    if (hasClosed(this.ctx.wsId)) {
      const hr = document.createElement("i"); hr.className = "pl-hr"; land.appendChild(hr);
      row(icons.refresh({ size: 16 }), i18n.t('닫은 탭 다시 열기'), () => { const c = takeClosed(this.ctx.wsId); if (c) open(c.kind, c.opts); }, "tab.reopen");
    }
    if ((this.ctx.paneCount?.() || 1) > 1) {
      const c = document.createElement("button");
      c.type = "button"; c.className = "pane-land-close"; c.textContent = i18n.t('영역 닫기');
      c.addEventListener("click", () => this.ctx.onClosePane?.(this.id));
      land.appendChild(c);
    }
    land.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const rows = [...land.querySelectorAll("button")];
      const at = rows.indexOf(document.activeElement);
      e.preventDefault();
      rows[(at + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
    });
    this.emptyEl.appendChild(land);
  }

  // 첫 chat 진입 시에만 ChatView 생성(lazy). ctx 는 전부 라이브 getter — 재클레임으로 host 가 바뀌거나
  //  활성 탭이 바뀌어도 생성 시점 스냅샷에 고착되지 않게(paneCtx 의 isLocal/hostDeviceId 와 같은 규율).
  _ensureChat() {
    if (this.chat || !this.chatHost) return this.chat;
    this.chat = new ChatView(this.chatHost, {
      cwd: () => this.ctx.localPath || "",
      // 로컬(이 PC)이든 원격(다른 PC)이든 **항상** 명시한다. 미지정이면 back 이 "활성 러너"로
      //  라우팅하는데, 여러 PC 가 붙어 있으면 다른 PC 의 트랜스크립트를 읽어오는 오배달이 된다
      //  (승인 resolve 가 runnerId 를 필수로 두는 이유와 같다).
      hostDeviceId: () => this.ctx.hostDeviceId ?? null,
      // 이 PC 의 터미널인가 — 맞으면 채팅 조회/모드를 **사이드카 데몬 직결**로 보낸다(back 왕복 제거).
      //  라이브 getter 인 이유는 hostDeviceId 와 같다(재클레임으로 로컬/원격이 바뀔 수 있다).
      isLocal: () => !!this.ctx.isLocal,
      tid: () => {
        const t = this.node.tabs?.[this.node.active];
        return t && isTermTab(t) && typeof t.win === "number" ? t.win : null;
      },
      getDraft: () => {
        const t = this.node.tabs?.[this.node.active];
        return (t && t.chatDraft) || "";
      },
      setDraft: (s) => {
        const t = this.node.tabs?.[this.node.active];
        if (!t || !isTermTab(t)) return;
        if (s) t.chatDraft = String(s).slice(0, CHAT.DRAFT_MAX);
        else delete t.chatDraft;
        this.ctx.persist?.();
      },
      exitChat: () => {
        const t = this.node.tabs?.[this.node.active];
        if (t) this.setMode(t, "tui");
      },
      // 이 터미널에서 도는 CLI — 데몬이 어느 대화 로그를 읽을지 정하는 근거다. **탭 로고와 같은
      //  사다리**(resolveAgentBrand)를 쓴다: 두 곳이 갈라지면 '탭엔 codex 로고인데 채팅은 claude 대화'
      //  가 된다(2026-07-28 실사고). 모르면 null → 데몬 기본값(claude).
      agent: () => {
        const t = this.node.tabs?.[this.node.active];
        if (!t || !isTermTab(t) || typeof t.win !== "number") return null;
        return resolveAgentBrand({
          push: this.ctx.agentStateOf?.(this.ctx.localPath || "", t.win) || null,
          tab: { cmd: t.cmd, title: t.title, agent: t.agent, agentName: t.agentName, agentState: t.agentState, mode: t.mode },
        });
      },
      // 서버 경로(chat.input)가 막혔을 때의 폴백 — 이 pane 은 이미 그 터미널에 붙어 있으므로
      //  같은 규칙(bracketed paste + 지연 Enter)으로 로컬 채널로 보낸다. 같은 claude 세션이다.
      sendFallback: (text) => {
        if (!this.term) return false;
        this.insertText(text);
        setTimeout(() => { try { this._write("\r"); } catch (_) {} }, CHAT.SEND_ENTER_DELAY_MS);
        return true;
      },
      openFile: (rel) => this.ctx.onOpenIde?.(rel),
      openUrl: (url) => !!this.ctx.onOpenUrl?.(url),
      // 컴포저 `+` 파일 목록의 출처 — IDE 트리와 **같은 제공자**(로컬 api / 원격 makeRemoteFs).
      //  라이브 getter 인 이유는 `_ideFs()` 와 동일: 재클레임으로 host 가 바뀌면 그때의 값이어야 한다.
      fs: () => this._ideFs() || api,
    });
    this.chat.mount();
    return this.chat;
  }
  // 리컨실러가 매 틱 호출하는 자가치유 워치독 — 빈 pane 에 터미널이 편입됐거나, 어떤 경로로든
  //  채널이 죽은 채 방치돼 있으면(_attachedWin 낙관 상태가 스테일해도 Rust 에 실제 생존을 물어
  //  진실 기준) 활성 터미널 탭으로 재attach 한다. 빈 상태 자리표시 토글도 갱신.
  async ensureAttached() {
    if (this.node.kind !== "terminal" || !this.mounted) return;
    this.showActiveTab();
    if (!this.ctx.isLocal) return;
    if (typeof this._attachedWin === "number") {
      const alive = localTmuxBackend() ? !!(this.ws && this.ws.readyState === 1) || !!this._remoteReopenTimer : await api.ptyAlive(this.id).catch(() => true);
      if (alive) return;
      this._attachedWin = null; // 죽었는데 낙관 상태만 남음(이벤트 유실 등) — 아래서 재attach
    }
    const active = this.node.tabs?.[this.node.active];
    const tab = (isTermTab(active) && active) || this.node.tabs?.find((t) => isTermTab(t));
    if (tab && typeof tab.win === "number") this._reattach(tab.win);
  }

  // 드롭으로 이동해 온 탭을 활성화(이 pane 스트림을 그 터미널로 재attach).
  async activateWin(win) {
    this._reattach(win);
    this.buildHead();
    this.focus();
  }

  // xterm 만 실측 재맞춤(PTY 로 resize 를 보내지 않는다) — 채널을 열기 **전에** 크기를 확정하는 용도.
  //  ★ 왜 필요한가(2026-07-27 실측): `addTab` 은 `showActiveTab()` 직후 `_reattach` → `_openChannel` 로
  //   가는데, 그 시점 `this.term.cols/rows` 는 **이전(또는 빈 상태 자리표시) 치수**다. 그 값으로
  //   `pty_open` 을 부르면 tmux window 가 그 크기로 만들어지고 — 라이브 실측에서 **42x15** 였다 —
  //   그 안에서 뜬 TUI(claude 환영 박스)가 좁은 폭으로 그려진다. tmux 는 히스토리를 리플로우하지
  //   않으므로 나중에 창을 넓혀도 **그 화면은 영구히 어긋난 채 남는다**(사용자 신고: "우측이 잘린다").
  //  `_fitNow` 대신 이것을 쓰는 이유: 아직 채널이 없어 resize 를 보낼 대상이 없다.
  _fitLocalOnly() {
    if (!this.term || !this.termEl) return;
    // 숨겨진 동안 측정하면 0 이 나와 오히려 망친다(컴포저 붕괴와 같은 계열의 함정).
    if (this.termEl.offsetParent === null || !this.termEl.clientWidth) return;
    try { this.fit.fit(); } catch (_) { /* noop */ }
    this._correctFit();
  }

  // ── 채널 — v3(CPT3): 로컬·원격 모두 데몬(정본)에 WS 뷰어로 붙는다 ─────────────────────
  //  docs: codingpt_daemon/docs/terminal-v3-design.md. 정본은 데몬 VT 하나, 크기는 소유자 1명.
  //  이 pane 은 뷰어다: 소유자면 컨테이너에 fit 해 resize 를 보내고, 아니면 소유자 격자를 축소해 본다.
  //  (win32/term-host 는 아직 v3 미지원 → _openChannelLegacyLocal.)
  async _openChannel(win, replace) {
    if (this.ctx.isLocal && !localTmuxBackend()) return this._openChannelLegacyLocal(win, replace);
    this._fitLocalOnly();          // 첫 resize 를 스테일 치수로 보내지 않는다
    for (const delay of [250, 1200]) {
      setTimeout(() => { if (this.term && this._attachedWin === win) this._fitNow(); }, delay);
    }
    // 이전 채널 정리(탭 전환·재연결) — 소켓은 하나만.
    try { this.ws?.close(); } catch (_) { /* noop */ }
    this.ws = null;
    if (this._remoteKa) { clearInterval(this._remoteKa); this._remoteKa = null; }
    this._attachedWin = typeof win === "number" ? win : this._attachedWin;
    this._v3Seq = 0;
    // 열기 세대 — 아래 await(엔드포인트/토큰 조회) 사이에 탭을 또 바꾸면 열기가 겹친다. 세대가 없으면
    //  먼저 시작한 쪽이 **나중에** 소켓을 만들어 this.ws 를 덮거나(마지막에 누른 탭이 아닌 화면),
    //  덮인 소켓이 안 닫힌 채 같은 xterm 에 계속 써서 두 터미널 출력이 섞인다. 마지막 요청만 연결한다.
    const gen = (this._chanGen = (this._chanGen || 0) + 1);
    try {
      let url;
      let e2eeKeys = null;
      if (this.ctx.isLocal) {
        const ep = await api.terminalLocalEndpoint();
        if (gen !== this._chanGen) return;
        this._selfDevice = { deviceId: ep.client, name: ep.device_name || "" };
        const q = new URLSearchParams({
          token: ep.token, cwd: this.ctx.localPath || "", paneId: this.id, client: ep.client,
          cols: String(this.term.cols || 80), rows: String(this.term.rows || 24), deviceName: ep.device_name || "",
        });
        // pin=1 — "이 win 이 지금 보려는 탭" 이라는 명시(2026-10-08 이슈 #10). 이게 없으면 데몬은 이 pane 이
        //  **처음 붙었던 터미널**(paneCurrent)을 요청 win 보다 우선해, 탭을 바꿔 다시 열어도 같은 화면만
        //  돌려준다(탭 표시는 바뀌는데 본문은 그대로). PC 는 열 때마다 그 순간의 활성 탭으로 URL 을 새로
        //  만들므로 win 이 항상 정답이다. 데몬 쪽 계약: runner-core/pty.js attachPty · terminal-local.js.
        if (typeof win === "number") { q.set("win", String(win)); q.set("pin", "1"); }
        url = `ws://127.0.0.1:${ep.port}/v3/terminal?${q}`;
      } else {
        // 종단 간 암호화(D단계) — 다른 PC 의 터미널은 릴레이를 거친다. 이 PC 데몬이 오퍼를 만들고(MK 는 데몬만),
        //  수용 뒤 받은 세션키로 여기서 프레임을 봉인/해제한다 → 릴레이는 암호문만 본다. 미지원·실패 = 평문.
        const client = appState.currentDeviceId != null ? `pc-${appState.currentDeviceId}` : "pc";
        const host = this.ctx.hostDeviceId ?? null;
        let off = null;
        try {
          const r = await api.e2eeLocal("e2ee.viewerOffer", { purpose: "pty", hostDeviceId: host, client, routing: { cwd: this.ctx.localPath || "", paneId: this.id, win: null } });
          if (r && r.ok && r.offer) off = r;
        } catch (_) { off = null; }
        const started = await api.cloudTerminalStart(this.ctx.localPath || "", host, this.id, { client, e2ee: off ? off.offer : null });
        if (gen !== this._chanGen) return;
        url = `${started.wsBase}/api/daemon/terminal/${started.token}`;
        if (off && started.e2ee && typeof started.e2ee === "object") {
          const acc = await api.e2eeLocal("e2ee.viewerAccept", { pid: off.pid, answer: started.e2ee, wantKeys: true });
          if (!acc || !acc.ok || !acc.keys) throw new Error(i18n.t("터미널 연결 실패: ") + ((acc && acc.code) || "E2EE"));
          e2eeKeys = acc.keys;
        }
        if (gen !== this._chanGen) return;
      }
      this._v3Connect(url, e2eeKeys);
    } catch (e) {
      if (gen !== this._chanGen) return;     // 이미 다른 열기가 진행 중 — 옛 실패를 화면에 찍지 않는다
      this.term.write(i18n.t("\n\x1b[31m터미널 연결 실패: ") + e + "\x1b[0m\r\n");
      this._scheduleRemoteReopen();
    }
  }

  _v3Connect(url, e2eeKeys) {
    const ws = e2eeWrapSocket(new WebSocket(url), e2eeKeys);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this._remoteTries = 0;
      // 이어받기: 이미 받은 seq 가 있으면 hello 로 이어 달라 한다(링버퍼 밖이면 데몬이 스냅샷을 보낸다).
      if (this._v3Seq > 0) { try { ws.send(JSON.stringify({ type: "hello", lastSeq: this._v3Seq, epoch: this._v3Epoch })); } catch (_) { /* noop */ } }
      // 25초 keepalive — 데몬이 살아 있는 뷰어와 릴레이만 남은 유령을 구분하는 근거.
      this._remoteKa = setInterval(() => {
        if (ws.readyState !== 1) return;
        try { ws.send(JSON.stringify({ type: "keepalive" })); } catch (_) { /* noop */ }
      }, 25000);
      // 소유자면(또는 아직 아무도 아니면) 컨테이너 크기를 주장한다.
      this._fitNow(true);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;                 // 교체된 소켓의 잔여 프레임 — 새 탭 화면에 섞지 않는다
      if (typeof e.data === "string") { this._termOut(e.data); return; }
      const f = decodeTerminalFrameV3(e.data);
      if (!f) { this._termOut(new Uint8Array(e.data)); return; }   // 구 데몬(v1 raw) 폴백
      const json = () => { try { return JSON.parse(new TextDecoder().decode(f.payload)); } catch (_) { return null; } };
      switch (f.opcode) {
        case TERMINAL_OPCODE_V3.OUTPUT: {
          // seq 구멍 = 릴레이가 프레임을 떨어뜨렸다 → 데몬에 이어 달라고 한다(스냅샷/리플레이는 데몬 판단).
          if (this._v3Seq && f.seq !== this._v3Seq + 1 && f.seq > this._v3Seq) {
            try { ws.send(JSON.stringify({ type: "hello", lastSeq: this._v3Seq, epoch: this._v3Epoch })); } catch (_) { /* noop */ }
          }
          if (f.seq > this._v3Seq) { this._v3Seq = f.seq; this._termOut(f.payload); }
          return;
        }
        case TERMINAL_OPCODE_V3.SNAPSHOT: { const m = json(); this._v3Live = true; if (m) this._applySnapshot(m); return; }
        case TERMINAL_OPCODE_V3.RESIZED: { const m = json(); if (m) this._setGrid(m.cols, m.rows); return; }
        case TERMINAL_OPCODE_V3.OWNER: { const m = json(); if (m) this._setOwner(m); return; }
        // HISTORY_PAGE 는 더 쓰지 않는다 — 과거는 스냅샷 ansi 로 통째 오고 라이브 버퍼에 쌓인다.
        //  (데몬은 구버전 클라를 위해 아직 응답한다.)
        case TERMINAL_OPCODE_V3.EXIT: {
          // 결정적 종료(터미널 닫힘 / 이 워크스페이스에 터미널 0개) — 데몬은 이 프레임 직후 소켓을 닫는다.
          //  그 close 는 "끊김"이 아니라 이 EXIT 의 마무리다 → onclose 가 "연결 끊김" 을 찍고 원격 재접속
          //  루프를 돌리지 않게 표시해 둔다(2026-09-16 재부팅 뒤 두 줄씩 무한 출력되던 루프의 진범).
          //  복구는 _onExit → _scheduleReopen(목록에 터미널이 생길 때까지 조용히 대기)이 맡는다.
          this._v3Seq = 0;
          this._exitClose = true;
          this._onExit();
          return;
        }
        case TERMINAL_OPCODE_V3.ERROR: { const m = json(); this.term.write(`\r\n\x1b[31m${(m && m.message) || "error"}\x1b[0m\r\n`); return; }
        default: return;
      }
    };
    ws.onclose = () => {
      if (this._remoteKa) { clearInterval(this._remoteKa); this._remoteKa = null; }
      if (this.ws !== ws) return;                 // 의도된 교체(탭 전환)
      this.ws = null;
      const wasLive = !!this._v3Live;
      this._v3Live = false;
      if (this._exitClose) { this._exitClose = false; return; }   // EXIT 의 마무리 close — 재접속 루프 금지
      if (this._reopenStop || !this.mounted) return;
      // "연결 끊김" 은 **붙어 있던** 채널이 끊겼을 때만 말한다. 한 프레임도 못 받고 닫힌 건(데몬 기동 중·
      //  거절 등) 끊김이 아니라 아직 못 붙은 것 — 매 시도마다 화면에 찍지 않고 조용히 백오프한다.
      if (wasLive) this.term.write(i18n.t("\n\x1b[90m[연결 끊김 — 재연결 중…]\x1b[0m\n"));
      this._scheduleRemoteReopen();
    };
  }

  // 스냅샷 = 소유자 격자 크기 + 입력 모드 + 화면 ANSI. 라이브 격자를 통째로 갈아끼운다.
  _applySnapshot(m) {
    this._v3Seq = Number(m.seq) || 0;
    // 세대 — 데몬이 재시작하면 seq 가 0 부터 다시 세므로, 이걸 같이 보내야 이어받기 오판(=화면 정지)이 없다.
    this._v3Epoch = m.epoch || null;
    this._setOwner(m);
    this._setGrid(m.cols, m.rows, true);
    try { this.term.reset(); } catch (_) { /* noop */ }
    // 입력 모드는 스냅샷 본문(화면)에 없다 — DECSET 으로 먼저 복원해야 alt-screen 앱·마우스 TUI 가
    //  뷰어 xterm 에서도 같은 상태가 된다(shpool 의 "복원 시 입력 모드 재생" 교훈).
    const md = m.modes || {};
    let pre = "";
    if (md.altScreen) pre += "\x1b[?1049h";
    if (md.appCursor) pre += "\x1b[?1h";
    if (md.bracketedPaste) pre += "\x1b[?2004h";
    if (md.mouseTracking) pre += "\x1b[?1000h\x1b[?1006h";
    this.term.write(pre + (m.ansi || ""));
    this._applyScale();
  }

  // 격자 = 소유자 크기. 뷰어 xterm 은 항상 정확히 이 크기다(다른 크기로는 절대 만들지 않는다).
  _setGrid(cols, rows, silent) {
    const c = Math.max(2, cols | 0), r = Math.max(2, rows | 0);
    this._grid = { cols: c, rows: r };
    if (this.term && (this.term.cols !== c || this.term.rows !== r)) {
      try { this.term.resize(c, r); } catch (_) { /* noop */ }
    }
    this._sentCols = c; this._sentRows = r;
    if (!silent) this._applyScale();
  }

  _setOwner(m) {
    this._owner = m.owner || null;
    this._isOwner = !!m.self || !!m.free;
    this._ownerFree = !!m.free;
    this._syncOwnerUi();
    this._applyScale();
    if (this._isOwner) this._fitNow(true);
  }

  // 비소유자 뷰: 소유자 격자를 컨테이너 폭에 맞춰 축소(세로는 스크롤). 참고 앱 desktop-fit 과 같은 방식.
  /** 소유자일 때의 글꼴 = 사용자 표시 배율 정본. 축소는 여기서 아래로만 간다. */
  _baseFontPx() { return termFontPx(); }

  /**
   * 비소유자 뷰 — 소유자 격자를 폭에 맞춰 **글꼴 크기**로 줄인다. 격자(cols/rows)는 안 바꾼다.
   *
   * ⚠ CSS transform 으로 줄이지 말 것(2026-09-06 안드로이드 실기 회귀). Android WebView 는 WebGL
   *  캔버스를 별도 하드웨어 레이어로 합성해 조상의 transform 배율을 먹지 않는다 — iPad 는 줄어드는데
   *  안드로이드만 원래 크기로 그려져 오른쪽이 잘렸다. 글꼴을 줄이면 xterm 이 실제로 작은 셀로 다시
   *  그리므로 렌더러와 무관하고, 늘린 비트맵이 아니라 또렷하다. 앱과 같은 계약이다.
   */
  _applyScale() {
    const el = this.termEl?.querySelector(".xterm");
    if (!this.term) return;
    // 예전 transform 방식의 잔재 제거(구버전에서 올라온 화면).
    if (el) { el.style.transform = ""; el.style.transformOrigin = ""; el.style.width = ""; el.style.height = ""; }
    const viewer = !this._isOwner && !!this._grid;
    this.termEl?.classList.toggle("scaled", viewer);   // 세로 넘침은 스크롤로 본다
    const base = this._baseFontPx();
    let want = base;
    if (viewer) {
      let cell = null;
      try { const d = this.term._core?._renderService?.dimensions?.css?.cell; if (d && d.width > 0 && d.height > 0) cell = d; } catch (_) { cell = null; }
      const availW = Math.max(1, (this.termEl?.clientWidth || 0) - 10);
      const cur = this.term.options.fontSize || base;
      const perPx = cell ? cell.width / cur : 0;       // 글꼴 1px 당 셀 폭 — 필요한 글꼴을 역산
      if (perPx > 0) want = Math.max(4, Math.min(base, Math.floor(((availW / this._grid.cols) / perPx) * 2) / 2));
    }
    const now = this.term.options.fontSize || base;
    if (Math.abs(want - now) < 0.25) return;           // 수렴 — 재적용 루프 방지
    try {
      this.term.options.fontSize = want;
      if (viewer) this.term.resize(this._grid.cols, this._grid.rows);
    } catch (_) { /* noop */ }
  }

  _syncOwnerUi() {
    if (!this.ownerCover) return;
    this._syncOwnerCtx();
    const name = (this._owner && (this._owner.name || this._owner.deviceId)) || "";
    this.ownerCover.setOwner({ viewer: !this._isOwner && this.node.kind === "terminal", name });
  }
  // 가림막이 볼 맥락 — 지금 보는 터미널(탭)과 본문 표시 여부. 탭이 바뀌면 새 판정이 올 때까지 가림막은 숨는다.
  _syncOwnerCtx() {
    if (!this.ownerCover) return;
    const t = this.node.tabs?.[this.node.active];
    const key = t && isTermTab(t) && typeof t.win === "number" ? t.win : null;
    this.ownerCover.setContext({ key, visible: !!this.termEl && this.termEl.style.display !== "none" });
  }

  // "내 크기로 맞추기" — 소유권을 가져온 뒤 내 컨테이너 크기를 주장한다. 자동 탈취는 없다(설계 §1).
  _claimOwnership() {
    if (!this.ws || this.ws.readyState !== 1) return;
    try { this.ws.send(JSON.stringify({ type: "claim" })); } catch (_) { /* noop */ }
    this._isOwner = true;          // 낙관 — OWNER 프레임이 곧 확정한다
    this._syncOwnerUi();
    this._applyScale();
    this._fitNow(true);
  }

  // win32(term-host) 전용 구 경로 — Rust 가 term-host 에 직접 붙는다. v3 term-host 백엔드가 생기면 제거.
  _openChannelLegacyLocal(win, replace) {
    this._fitLocalOnly();
    const { cols, rows } = this.term;
    {
      this._attachedWin = typeof win === "number" ? win : null;
      this._sentCols = cols || 80;   // ptyOpen 이 이미 이 크기를 전달했다 → 직후 no-op 을 걸러내게
      this._sentRows = rows || 24;
      api.ptyOpen(this.id, this.ctx.localPath || "", win ?? 0, cols || 80, rows || 24, !!replace).then((resolved) => {
        // 요청 tid 가 스테일(닫힘/구버전 인덱스)이면 Rust 가 첫 터미널로 폴백해 실제 attach 한
        //  tid 를 돌려준다 — 탭을 실체에 맞게 보정(리컨실러가 목록은 따로 정리).
        if (typeof resolved !== "number") return;
        this._attachedWin = resolved;
        if (resolved !== win) {
          const t = this.node.tabs?.find((x) => isTermTab(x) && x.win === win);
          if (t) { t.win = resolved; this.buildHead(); this.ctx.persist?.(); this.ctx.onSurfacesChanged?.(); }
        }
      }).catch((e) => {
        this._attachedWin = null;
        this.term.write(i18n.t("\n\x1b[31m터미널 연결 실패: ") + e + "\x1b[0m\r\n");
        this._scheduleReopen(2500); // 일시 오류(서버 재기동 중 등)에 고착되지 않게 자동 재시도
      });
    }
  }

  // 재연결 — 지수 백오프, _openChannel 이 새 토큰/엔드포인트를 받는다.
  _scheduleRemoteReopen() {
    if (this._reopenStop || !this.mounted) return;
    clearTimeout(this._remoteReopenTimer);
    this._remoteTries = (this._remoteTries || 0) + 1;
    const delay = Math.min(2000 * this._remoteTries, 15000);
    this._remoteReopenTimer = setTimeout(() => {
      if (this._reopenStop || !this.mounted) return;
      this._openChannel(this._attachedWin);
    }, delay);
  }
  _write(d) {
    // 일반 터미널 규칙 — 뭔가 입력하면 맨 아래(라이브)로 돌아온다. xterm 의 scrollOnUserInput 은
    //  xterm 자신의 키 핸들러를 탈 때만 도는데, macOS 입력은 IME/단축키 보존을 위해 그걸 우회해
    //  PTY 로 직행한다(입력을 xterm 이 모른다) → 여기서 명시적으로 내린다.
    try { this.term?.scrollToBottom(); } catch (_) { /* noop */ }
    // shift+tab(CSI Z) = 에이전트 모드 순환. **로컬 터미널은 tmux 직결**이라 데몬이 이 키를 못 본다
    //  → 데몬에 즉시 재확인을 알려 이 PC·폰의 모드 알약이 3초 폴링을 기다리지 않게 한다(2026-08-02).
    //  원격 터미널은 입력이 데몬 pty 를 지나가므로 데몬이 알아서 감지한다(중복 통지 불필요).
    if (this.ctx.isLocal && typeof d === "string" && d.includes("\x1b[Z")) this._pokeMode();
    if (this.ctx.isLocal && !localTmuxBackend()) { api.ptyWrite(this.id, d).catch(() => {}); return; }
    if (this.ws && this.ws.readyState === 1) this.ws.send(new TextEncoder().encode(d));
  }
  _pokeMode() {
    const t = this.node.tabs?.[this.node.active];
    const win = t && isTermTab(t) && typeof t.win === "number" ? t.win : null;
    if (win == null) return;
    api.modePoke(this.ctx.localPath || "", win).catch(() => { /* 폴링이 안전망 */ });
  }
  _resize(cols, rows) {
    if (this.ctx.isLocal && !localTmuxBackend()) { api.ptyResize(this.id, cols, rows).catch(() => {}); return; }
    // 크기는 소유자만 주장한다(설계 §1). 비소유자는 격자를 바꾸지 않고 축소해서 본다.
    if (!this._isOwner && !this._ownerFree) return;
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }
  // ── 입력 인터셉트 — WKWebView(사파리 엔진) 한글 IME 깨짐의 근본 해법 ──
  //  xterm 기본 키 처리는 macOS IME 조합 키에도 개입(preventDefault/keyup 의 textarea.value 클리어)해
  //  조합을 키마다 강제 커밋시킨다("실시간"→"ㅅ시가"). 모바일 TerminalWebView 에서 검증된 방식 이식:
  //  xterm 키보드를 전부 끄고(attachCustomKeyEventHandler=false + document 캡처 단계에서 input/
  //  composition 차단), textarea 'input' 의 증가분(delta)만 직접 전송한다 — 조합 중에도 백스페이스-
  //  치환으로 실시간 반영되고, 조합 자체는 맨 textarea 처럼 IME 가 온전히 소유한다.
  //  ⌘ 조합은 통과 — 앱 단축키(⌘F/⌘D/⌘1-8)와 복사/붙여넣기(xterm paste 핸들러)가 그대로 동작.
  _setupInput() {
    const ta = this.term?.textarea;
    if (!ta) return;
    // win32(WebView2=Chromium): WKWebView 한글 IME 우회가 필요 없다 — xterm 표준 키 경로를
    //  그대로 쓴다(계약 5). 아래 macOS 델타 경로는 한 줄도 건드리지 않는다(회귀 0 원칙).
    if (IS_WINDOWS) { this._setupInputWin(ta); return; }
    this.term.attachCustomKeyEventHandler(() => false); // xterm 키 처리 비활성(전송은 아래가 전담)
    this._sentBuf = "";
    const SEQ = {
      Enter: "\r", Tab: "\t", Backspace: "\x7f", Escape: "\x1b", Delete: "\x1b[3~",
      ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
      Home: "\x1b[H", End: "\x1b[F", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
    };
    const resetBuf = () => { this._sentBuf = ""; try { ta.value = ""; } catch (_) {} };
    // ⌘/⌥ 편집 조합 — textarea 기본동작(delta 의존)이 아니라 셸 표준 시퀀스를 직접 보낸다.
    //  탭 자동완성·히스토리(↑) 등으로 셸 라인과 textarea 미러가 어긋나 있어도 항상 동작.
    const EDIT_COMBO = {
      "meta:Backspace": "\x15",      // 라인 앞쪽 전체 삭제(^U)
      "alt:Backspace": "\x1b\x7f",   // 단어 삭제
      "meta:ArrowLeft": "\x01",      // 라인 처음(^A)
      "meta:ArrowRight": "\x05",     // 라인 끝(^E)
      "alt:ArrowLeft": "\x1bb",      // 단어 왼쪽
      "alt:ArrowRight": "\x1bf",     // 단어 오른쪽
      "alt:Enter": "\x1b\r",         // 멀티라인 개행(Claude Code 등 REPL)
    };
    const onKeydown = (e) => {
      if (e.target !== ta) return;
      this._claimSize(); // 타이핑 = 이 pane 크기 주장(스로틀·창이 내 크기면 no-op)
      if (e.isComposing || e.keyCode === 229) return; // 조합 중 키는 IME 소유(Enter=확정 포함)
      const mod = e.metaKey ? "meta" : e.altKey ? "alt" : null;
      if (mod && !(e.metaKey && e.altKey)) {
        const seq = EDIT_COMBO[mod + ":" + e.key];
        if (seq) {
          this._write(seq); resetBuf();
          e.preventDefault(); e.stopImmediatePropagation(); return;
        }
      }
      // 터미널엔 텍스트 실행취소 개념이 없다 — ⌘Z/⌘⇧Z/⌘Y 는 xterm 숨은 textarea 에 네이티브 undo 를
      //  걸어 그 델타가 셸로 새어 입력라인을 오염시킨다(IDE undo 가 터미널로 새는 것처럼 보임). 삼킨다.
      if (e.metaKey && (e.key === "z" || e.key === "Z" || e.key === "y" || e.key === "Y")) {
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      if (e.metaKey) return;                          // ⌘ = 앱 단축키/브라우저 기본(복사·붙여넣기)
      if (e.ctrlKey && e.key && e.key.length === 1) {
        const c = e.key.toLowerCase().charCodeAt(0);
        if (c >= 97 && c <= 122) {
          this._write(String.fromCharCode(c - 96)); resetBuf();
          e.preventDefault(); e.stopImmediatePropagation(); return;
        }
      }
      if (e.shiftKey && (e.key === "PageUp" || e.key === "PageDown")) { // 로컬 스크롤백
        this.term.scrollPages(e.key === "PageUp" ? -1 : 1);
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      if (e.shiftKey && e.key === "Enter") {            // 멀티라인 개행(Claude Code 등 REPL)
        this._write("\x1b\r"); resetBuf();
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      if (e.shiftKey && e.key === "Tab") {              // 역탭(CSI Z) — Claude Code 모드 전환 등
        this._write("\x1b[Z"); resetBuf();
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      const seq = SEQ[e.key];
      if (seq) {
        this._write(seq); resetBuf();
        e.preventDefault(); e.stopImmediatePropagation(); return;
      }
      // 인쇄 가능한 글자는 기본 흐름(textarea 삽입 → input 델타)에 맡긴다.
    };
    const onInput = (e) => {
      if (e.target !== ta) return;
      e.stopImmediatePropagation(); // xterm 의 input 핸들러 차단(중복 전송 방지)
      const v = ta.value || "";
      if (v === this._sentBuf) return;
      let i = 0;
      const n = Math.min(v.length, this._sentBuf.length);
      while (i < n && v.charAt(i) === this._sentBuf.charAt(i)) i++;
      let out = "";
      for (let k = this._sentBuf.length; k > i; k--) out += "\x7f"; // 바뀐/지운 뒷부분 제거
      out += v.slice(i);                                            // 새 꼬리 전송
      if (out) this._write(out);
      this._sentBuf = v;
    };
    // 붙여넣기 — 우리가 직접 1회만 전송하고 두 중복 경로를 모두 차단한다.
    //  (버그: xterm 자체 paste 핸들러 onData→_write 와, textarea 에 붙은 텍스트의 input 델타→_write 가
    //   동시에 발화해 붙여넣기가 2번 들어갔다. preventDefault 로 네이티브 삽입(→input) 차단 +
    //   stopImmediatePropagation 으로 xterm paste 핸들러 차단 → 여기서 한 번만 보낸다.)
    //  우선순위: 파일 참조(Finder ⌘C → '경로' 인용 삽입, OS 드롭과 동일 규칙) > 이미지 데이터
    //  (스크린샷 → 임시 PNG 경로) > plain text. Finder 복사는 text/plain 에 파일명이 실릴 수
    //  있어 경로 확인이 텍스트보다 항상 선행돼야 한다(네이티브 pasteboard 를 invoke 로 조회).
    const shqp = shellQuote; // 대상 셸별 인용(path-utils — macOS 에선 종전 POSIX 인용과 동일 문자열)
    const onPaste = (e) => {
      if (e.target !== ta) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
      (async () => {
        let paths = [];
        try { paths = await api.clipboardPaths(); } catch (_) { /* noop */ }
        if (!Array.isArray(paths) || !paths.length) {
          let img = null;
          try { img = await api.clipboardImagePng(); } catch (_) { /* noop */ }
          if (img) paths = [img];
        }
        if (paths.length) { this.insertText(paths.map(shqp).join(" ") + " "); return; }
        if (!text) return;
        this._pasteText(text);
        resetBuf();                                                 // textarea 미변경 → 미러(_sentBuf) 동기 유지
      })();
    };
    // xterm CompositionHelper 차단 — 조합 표시는 위 델타 에코가 터미널 안에서 직접 보여준다(모바일 동일).
    const onComp = (e) => { if (e.target === ta) e.stopImmediatePropagation(); };
    const onCompEnd = (e) => {
      if (e.target !== ta) return;
      e.stopImmediatePropagation();
      // 확정 직후 input(확정 텍스트 반영)이 처리된 다음 틱에 버퍼 리셋 — 다음 입력은 새로 시작.
      setTimeout(() => resetBuf(), 0);
    };
    // xterm 은 blur 시 textarea.value 를 비운다 — 미러(_sentBuf)도 함께 비워야
    //  복귀 후 첫 입력의 델타가 "옛 텍스트 길이만큼 백스페이스"를 쏘지 않는다.
    const onBlur = () => resetBuf();
    ta.addEventListener("blur", onBlur);
    const onFocus = () => this._claimSize(true);
    ta.addEventListener("focus", onFocus);
    const onMouseDown = () => {
      // 사용자가 실제로 터미널을 클릭 = 이 터미널을 봄 → 활성 탭 win 알림 읽음(프로그램적 포커스 제외).
      const at = this.node.tabs?.[this.node.active];
      if (at && isTermTab(at) && typeof at.win === "number") this.ctx.onTabActivated?.(at.win);
      this._claimSize(true); // 클릭 = 크기 주장 + PC 정본 화면 동기화
    };
    this.termEl?.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeydown, true);
    document.addEventListener("input", onInput, true);
    document.addEventListener("paste", onPaste, true);
    document.addEventListener("compositionstart", onComp, true);
    document.addEventListener("compositionupdate", onComp, true);
    document.addEventListener("compositionend", onCompEnd, true);
    const disposeTuiWheel = this._bindWheelRouting();
    this._inputDispose = () => {
      disposeTuiWheel();
      ta.removeEventListener("blur", onBlur);
      ta.removeEventListener("focus", onFocus);
      this.termEl?.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeydown, true);
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("paste", onPaste, true);
      document.removeEventListener("compositionstart", onComp, true);
      document.removeEventListener("compositionupdate", onComp, true);
      document.removeEventListener("compositionend", onCompEnd, true);
    };
  }
  // ── win32 입력 배선(계약 5) — xterm 표준 키 경로 + 앱 예약 조합만 위로 흘린다 ──
  //  · Chromium(WebView2) IME 는 표준 경로에서 한글이 정상이라 WKWebView 델타 우회가 필요 없다.
  //  · attachCustomKeyEventHandler: 예약 조합(현재 바인딩 표에 걸린 것)이면 false → xterm 이
  //    무시하고 이벤트가 버블 → main.js 전역 단축키 핸들러가 실행한다. 나머지(Ctrl+* 포함)는
  //    true → xterm 이 제어문자로 변환해 셸로 보낸다. AltGr(ctrl+alt 동시)는 comboOf 가
  //    null 을 돌려줘 항상 문자 입력으로 통과한다(유럽 자판 보호).
  //  · 입력 전송은 xterm 정본(onData → _write, mount 에서 이미 배선됨). Shift+Tab(CSI Z)·
  //    Shift+PageUp/Down 스크롤백도 xterm 기본 동작이다.
  _setupInputWin(ta) {
    this.term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      this._claimSize(); // 타이핑 = 이 pane 크기 주장(mac 경로와 동일 규칙)
      if (ev.shiftKey && ev.key === "Enter" && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        // 멀티라인 개행(Claude Code 등 REPL) — 3플랫폼 공통 UX(mac 경로와 동일 시퀀스).
        ev.preventDefault();
        this._write("\x1b\r");
        return false;
      }
      const combo = comboOf(ev);
      if (combo && commandForCombo(bindings(), combo)) return false; // 앱 예약 → 전역 핸들러 몫
      return true; // 그 외 전부 xterm 표준 경로(제어문자·IME 포함)
    });
    // 붙여넣기 — mac 과 같은 우선순위(파일 참조 > 이미지 데이터 > plain text). 경로/이미지 확인이
    //  비동기라 기본 paste 를 막고 여기서 1회만 보낸다(중복 전송 방지 규칙 동일). 네이티브 클립보드
    //  조회가 이 플랫폼 빌드에 없으면 조용히 텍스트로 폴백한다.
    const onPaste = (e) => {
      if (e.target !== ta) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
      (async () => {
        let paths = [];
        try { paths = await api.clipboardPaths(); } catch (_) { /* noop */ }
        if (!Array.isArray(paths) || !paths.length) {
          let img = null;
          try { img = await api.clipboardImagePng(); } catch (_) { /* noop */ }
          if (img) paths = [img];
        }
        if (paths.length) { this.insertText(paths.map((p) => shellQuote(p)).join(" ") + " "); return; }
        if (!text) return;
        this._pasteText(text);
      })();
    };
    document.addEventListener("paste", onPaste, true);
    const onFocus = () => this._claimSize(true);
    ta.addEventListener("focus", onFocus);
    const onMouseDown = () => {
      const at = this.node.tabs?.[this.node.active];
      if (at && isTermTab(at) && typeof at.win === "number") this.ctx.onTabActivated?.(at.win);
      this._claimSize(true);
    };
    this.termEl?.addEventListener("mousedown", onMouseDown);
    const disposeTuiWheel = this._bindWheelRouting();
    this._inputDispose = () => {
      disposeTuiWheel();
      ta.removeEventListener("focus", onFocus);
      this.termEl?.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("paste", onPaste, true);
    };
  }
  // 풀스크린 TUI 휠 보완 — 두 입력 경로(mac/win)가 공유한다.
  //  vim·less 처럼 마우스 추적을 안 켜는 풀스크린 앱은 휠을 돌려도 xterm 이 "일반 셸 스크롤백"으로
  //  처리해 화면이 안 움직인다 → 방향키로 바꿔 보낸다. 판정은 브랜드(codex 등)가 아니라 모드로 한다.
  //  ⚠ 마우스 추적이 켜져 있으면 손대지 않는다 — 그건 xterm 이 이미 휠 리포트로 보낸다.
  //  (v2 시절엔 tmux.conf 의 smcup@ 때문에 1049 가 클라이언트에 안 와서 서버에 물어봐야 했다.
  //   v3 는 %output 원시 바이트라 로컬 xterm 이 직접 안다 — smcup@ 도 2026-09-06 제거됐다.)
  _bindWheelRouting() {
    // v3: 원시 PTY 바이트가 그대로 오므로 alt-screen(1049)·마우스 모드를 **로컬 xterm 이 안다**.
    //  서버에 물어보던 modes 조회(TTL 캐시·타이머)는 사라졌다. (win32 legacy 만 pty_modes 폴백.)
    const modes = { altScreen: false, at: 0 };
    const refresh = () => {
      if (localTmuxBackend() || !this.ctx.isLocal) { modes.altScreen = this.term?.buffer?.active?.type === "alternate"; return; }
      if (Date.now() - modes.at < 700) return;
      modes.at = Date.now();
      api.ptyModes(this.id).then((m) => { modes.altScreen = !!(m && m.altScreen); }).catch(() => {});
    };
    const onWheel = (e) => {
      refresh();
      // ① 마우스 추적 TUI(claude·codex 등) — xterm 이 이미 휠 리포트를 보낸다. 손대지 않는다.
      const tracking = this.term?.modes?.mouseTrackingMode && this.term.modes.mouseTrackingMode !== "none";
      if (tracking) return;
      const dy = Number(e.deltaY) || 0;
      if (!dy) return;
      const count = Math.max(1, Math.min(6, Math.ceil(Math.abs(dy) / 36)));
      e.preventDefault();
      e.stopPropagation();
      // ② 풀스크린 앱(vim·less) — 방향키로 바꿔 앱에 준다. tmux 가 smcup@ 라 xterm 은 1049 를
      //    못 봐서 스스로는 알 수 없다. 판정은 tmux 정본(pty_modes)이지 브랜드가 아니다.
      if (modes.altScreen) {
        const app = !!this.term?.modes?.applicationCursorKeysMode;
        this._write((dy < 0 ? (app ? "\x1bOA" : "\x1b[A") : (app ? "\x1bOB" : "\x1b[B")).repeat(count));
        return;
      }
      // ③ 일반 셸 — 이 버퍼가 곧 과거다(스냅샷이 스크롤백을 통째로 실어 온다). 일반 터미널처럼 스크롤.
      try { this.term?.scrollLines(dy < 0 ? -count : count); } catch (_) { /* noop */ }
    };
    const opt = { capture: true, passive: false };
    this.termEl?.addEventListener("wheel", onWheel, opt);
    return () => {
      this.termEl?.removeEventListener("wheel", onWheel, { capture: true });
    };
  }
  /** 붙여넣기 한 곳 — 안전 처리·조각 내기는 term-extra.js. */
  _pasteText(text) {
    if (!text) return;
    if (pasteTooLarge(text)) { this._toast(i18n.t('16MB 보다 큰 글은 붙여넣을 수 없어요')); return; }
    const parts = pasteChunks(text, !!this.term?.modes?.bracketedPasteMode);
    // 구 로컬 경로(win32)는 호출이 비동기라 조각 순서가 보장되지 않는다 → 한 번에.
    if (this.ctx.isLocal && !localTmuxBackend()) { this._write(parts.join("")); return; }
    for (const p of parts) this._write(p);
  }
  _toast(msg) { import("./workspace-view.js").then((m) => m.wvToast(msg)).catch(() => {}); }
  async _pasteClipboard() {
    let paths = [];
    try { paths = await api.clipboardPaths(); } catch (_) { /* noop */ }
    if (!Array.isArray(paths) || !paths.length) { let img = null; try { img = await api.clipboardImagePng(); } catch (_) { /* noop */ } paths = img ? [img] : []; }
    let text = "";
    if (paths.length) text = paths.map((p) => shellQuote(p)).join(" ") + " ";
    else { try { text = await api.clipboardText(); } catch (_) { try { text = await navigator.clipboard.readText(); } catch (_e) { text = ""; } } }
    if (text) this.insertText(text);
    this.term?.focus();
  }
  /** 화면이 깨졌을 때 — 채널을 다시 열면 데몬이 화면 전체를 다시 준다(프로세스는 그대로). */
  _redraw() {
    const tab = this.node.tabs?.[this.node.active];
    if (!tab || typeof tab.win !== "number") return;
    try { this.term?.clearTextureAtlas?.(); } catch (_) { /* noop */ }
    this._openChannel(tab.win, true);
  }
  _openTermMenu(e) {
    if (this._chatActive()) return;
    const tab = this.node.tabs?.[this.node.active];
    if (!tab || !isTermTab(tab)) return;
    e.preventDefault(); e.stopPropagation();
    const x = e.clientX; const y = e.clientY;
    const sel = String(this.term?.getSelection?.() || "");
    const tid = typeof tab.win === "number" ? tab.win : null;
    const b = bindings();
    const key = (id) => (b[id] ? formatCombo(b[id], IS_APPLE) : "");
    const mod = (c) => formatCombo("Mod+" + c, IS_APPLE);
    const ws = appState.workspaces.find((w) => w.id === this.ctx.wsId);
    const run = (id) => import("./command-run.js").then((m) => { this.ctx.onFocus?.(this.id); m.runCommand(id); }).catch(() => {});
    const items = termMenuItems({
      selection: sel,
      alt: this.term?.buffer?.active?.type === "alternate",
      keys: { copy: mod("C"), paste: mod("V"), selectAll: mod("A"), splitRight: key("pane.splitRight"), splitDown: key("pane.splitDown"), find: key("find.open"), close: key("pane.close") },
      copy: () => { navigator.clipboard?.writeText(sel).catch(() => {}); this.term?.focus(); },
      quote: !ws ? null : () => import("./git-dialogs.js").then((m) => m.sendToAgent(ws, { title: i18n.t('에이전트에게 보내기'), text: "```\n" + sel.replace(/\s+$/gm, "") + "\n```\n" })).catch(() => {}),
      selectAll: () => this.term?.selectAll(),
      paste: () => void this._pasteClipboard(),
      quick: ws ? () => import("./quick-commands.js").then((m) => m.openQuickMenu({ x, y }, ws, tid)).catch(() => {}) : null,
      adopt: tid != null && this._agentOn(tab) && this.ctx.convGate?.() === true ? () => void this._adoptToChat(tab) : null,
      splitRight: ws ? () => run("pane.splitRight") : null, splitDown: () => run("pane.splitDown"),
      find: () => this.openSearch(),
      rename: () => this._renameTab(tab),
      copyId: () => navigator.clipboard?.writeText(String(tid ?? "")).catch(() => {}),
      clear: () => { this._write("\x0c"); this.term?.focus(); },
      redraw: () => this._redraw(),
      close: tabPref(this.ctx.wsId, this.node, tab)?.pin ? null : () => void this._askCloseTab(tab),
    });
    import("./sidebar.js").then((m) => m.showPopupMenu(x, y, items)).catch(() => {});
  }
  // 프로그램적 텍스트 삽입(OS 파일 드롭 등) — 붙여넣기(onPaste)와 동일 규칙:
  //  개행→CR, bracketed paste 지원 시 감쌈, textarea 미변경이므로 미러(_sentBuf) 리셋으로 동기 유지.
  insertText(text) {
    if (this.node.kind !== "terminal" || !text) return;
    this._pasteText(text);
    this._sentBuf = "";
    try { const ta = this.term?.textarea; if (ta) ta.value = ""; } catch (_) {}
  }
  _termOut(data) {
    this.term?.write(data);
  }
  _onData(b64) {
    this._termOut(b64ToBytes(b64));
  }
  // attach 가 끊겼다 — 정상 원인은 둘뿐: 이 터미널이 (다른 기기에서) 닫혔거나, 탭 전환(_reattach)의
  //  의도된 교체. 전자는 남은/새 터미널로 갈아타고, 목록이 비어 있으면 생길 때까지 대기만 한다
  //  (여기서 창을 만들면 기기 간 생성 레이스로 유령 터미널이 생긴다).
  _onExit() {
    if (this.node.kind !== "terminal") return;
    if (this._expectExit) { this._expectExit = false; return; } // 탭 전환의 의도된 교체 — 무시
    this.term?.write(i18n.t("\n\x1b[90m[세션 종료 — 재연결 대기]\x1b[0m\n"));
    this._attachedWin = null;
    this._reopenTries = 0;
    this._scheduleReopen(1500);
  }
  _scheduleReopen(delay) {
    clearTimeout(this._reopenTimer);
    this._reopenTimer = setTimeout(async () => {
      if (this._reopenStop || !this.mounted) return;
      if (typeof this._attachedWin === "number") return; // 이미 다른 경로(_reattach 등)로 복구됨
      // 재연결 대상은 "터미널" 탭 — 활성 탭이 IDE/프리뷰(혼합 탭)여도 백그라운드 터미널을 복구.
      const active = this.node.tabs?.[this.node.active];
      const tab = (isTermTab(active) && active) || this.node.tabs?.find((t) => isTermTab(t));
      if (!tab) return;
      let wins = [];
      try { wins = (await api.listWindows(this.ctx.localPath || "")) || []; } catch (_) { /* 서버 다운 */ }
      if (this._reopenStop) return;
      if (!wins.length) {
        this._reopenTries = (this._reopenTries || 0) + 1;
        this._scheduleReopen(Math.min(1500 * this._reopenTries, 10000));
        return;
      }
      // 닫힌 터미널(tid 부재)은 첫 터미널로 갈아탄다(리컨실러가 탭 목록은 따로 정리).
      if (typeof tab.win !== "number" || !wins.some((w) => w.index === tab.win)) {
        tab.win = wins[0].index;
        if (wins[0].name) tab.title = wins[0].name;
        this.buildHead();
        this.ctx.persist?.();
      }
      this._attachedWin = tab.win;
      this._openChannel(tab.win);
      this.term?.write(i18n.t("\x1b[90m[재연결됨]\x1b[0m\n"));
    }, delay);
  }
  _fitNow(force) {
    if (!this.term) return;
    // v3 비소유자: 격자는 소유자 것이라 fit 하지 않는다 — 컨테이너에 맞춰 축소만 다시 계산.
    if (this._grid && !this._isOwner && !this._ownerFree) {
      if (this.term.cols !== this._grid.cols || this.term.rows !== this._grid.rows) { try { this.term.resize(this._grid.cols, this._grid.rows); } catch (_) {} }
      this._applyScale();
      return;
    }
    try {
      this.fit.fit();
    } catch (_) {}
    this._correctFit();
    this._applyScale();
    if (force) { this._sentCols = -1; this._sentRows = -1; }
    // ★ 퇴화 크기는 절대 보내지 않는다. 격자가 숨겨진 상태에서 fit 하면 FitAddon 이 자기 최소값
    //   (2x1)을 돌려주는데, 그게 공유 tmux window 로 나가면 **모든 기기의 터미널이 2x1 로 접힌다**
    //   (2026-09-05 안드로이드 실기 실측 — 앱의 과거 오버레이가 라이브 격자를 display:none 할 때 발생).
    //   PC 는 오버레이가 visibility 만 감춰 레이아웃이 남지만, 창 최소화·탭 전환 등 0 크기 순간은
    //   언제든 생기므로 같은 방어선을 둔다.
    if (this.term.cols < 8 || this.term.rows < 3) return;
    const { cols, rows } = this.term;
    if (!cols || !rows) return;
    // ★ 값이 안 바뀌었으면 보내지 않는다. 라이브 로그로 드러난 것: `_fitNow` 가 **7초마다**(리컨실
    //  틱) 같은 결과로 재실행되며 매번 `ptyResize` 를 보냈다. tmux 는 `window-size latest` 라 그
    //  resize 가 곧 **창 크기 재클레임**이다 → 폰이 같은 터미널을 보고 있으면 PC 가 7초마다 폰의
    //  크기를 뺏는다(12R 에서 "포그라운드+입력포커스만 주장"으로 좁혀 놓은 규율을 무의미하게 만든다).
    //  no-op 를 걸러내면 사용자가 실제로 창을 바꿀 때만 주장한다.
    if (this._sentCols === cols && this._sentRows === rows) return;
    this._sentCols = cols;
    this._sentRows = rows;
    this._resize(cols, rows);
  }

  // fit() 결과의 실측 검산 — FitAddon 은 "부모 computed 폭"(border-box 라 padding 포함) 에서
  //  스크롤바만 빼서 cols 를 정하는데, 그 내용을 실제로 보여주는 영역은 `.xterm-viewport` 의
  //  clientWidth(스크롤바 제외)다. 두 값이 다르므로 마지막 열이 스크롤바 아래로 잘린다
  //  ★ 내부 API(`_core._renderService.dimensions`)는 벤더 업그레이드로 사라질 수 있으므로 전부 방어적으로
  //   읽고, 하나라도 비면 **보정을 건너뛴다**(조용히 죽지 않게 = 기존 동작 유지).
  //  ★ 루프 상한 2회. 보정 resize 는 셀 폭을 소수점 셋째 자리에서 다시 계산하므로(canvas.width/cols)
  //   한 번 더 검산할 여지만 주고, 변화가 없으면 즉시 끝낸다(무한 루프 구조적 불가).
  _correctFit() {
    const t = this.term;
    if (!t || !this.termEl) return;
    // ★ 비교 대상 = **필요한 내용 폭(cols×cellW) vs `.xterm-screen` 의 폭**.
    //  여기까지 오는 데 네 번 틀렸다. 틀린 대리 지표들:
    //   ① FitAddon 제안값 ② `.xterm-viewport.clientWidth` ③ 거기서 스크롤바 폭 추정치를 뺀 값
    //   ④ `.xterm-screen` 의 **rect 를 `.pane-term` 의 rect 와 비교** ← 이게 특히 나빴다:
    //      `.xterm-screen` 이 **바로 그 클립 경계**이므로 pane 과 비교하면 항상 "여유 있음"이 나온다.
    //  실기기 픽셀 분석으로 확정한 실제 모습(2026-07-27):
    //    셀1 시작 744.0 · 가로 테두리는 **1188.0 에서 끊김** · `.xterm-screen` 폭 445
    //    필요한 폭 58×7.724 = 448.0 → **초과 3.0px** → 58번째 셀이 절반만 보인다.
    //    `─` 는 왼쪽 절반이 보여 살아남고, `│` 는 세로 획이 셀 **가운데**(≈1188.2)라 통째로 사라진다
    //    → "박스 우측 테두리만 없다"로 보였다. 버퍼에는 `│` 가 온전히 있었다(capture-pane 확인).
    for (let pass = 0; pass < 3; pass++) {
      let cols = t.cols, rows = t.rows;
      try {
        const cell = t._core?._renderService?.dimensions?.css?.cell;
        const screen = this.termEl.querySelector(".xterm-screen");
        if (!cell || !screen || !cell.width || !cell.height) return; // 벤더 구조 변경 → 보정 없음
        const sw = screen.getBoundingClientRect().width;
        const sh = screen.getBoundingClientRect().height;
        if (!sw || !sh) return;                                       // 레이아웃 미확정 → 다음 기회
        // 0.5px 여유(rect 는 소수, 셀 폭은 canvas.width/cols 로 흔들린다).
        const overX = t.cols * cell.width - (sw + 0.5);
        const overY = t.rows * cell.height - (sh + 0.5);
        if (overX > 0) cols = Math.max(2, t.cols - Math.ceil(overX / cell.width));
        if (overY > 0) rows = Math.max(1, t.rows - Math.ceil(overY / cell.height));
        if (pass === 0) {
          const winW = document.documentElement.clientWidth;
          const paneR = (this.el || this.termEl).getBoundingClientRect().right;
          const line = `fit pane=${this.id} ${t.cols}x${t.rows} cell=${cell.width.toFixed(3)}`
            + ` need=${(t.cols * cell.width).toFixed(1)} screenW=${sw.toFixed(1)}`
            + ` over=${overX.toFixed(1)},${overY.toFixed(1)} paneR=${paneR.toFixed(0)} winW=${winW}`
            + ` → ${cols}x${rows}`;
          if (line !== this._lastFitLog) { this._lastFitLog = line; api.debugLog(line); }
        }
      } catch (_) { return; }
      if (cols === t.cols && rows === t.rows) return;   // 더 줄일 것 없음
      try { t.resize(cols, rows); } catch (_) { return; }
    }
  }

  // 프리뷰 webview 위치/가시성을 rAF 로 DOM host 에 맞춰 동기화(항상 최상단이라 위치 추적 필요).
  _startPreviewSync() {
    this._disposed = false;
    this._previewKey = "";
    this._previewForceTick = 0;
    const tick = () => {
      if (this._disposed || this.node.kind !== "preview") return;
      const host = this.previewHost;
      if (host && document.body.contains(host)) {
        // 인스펙터 attach 등 네이티브 프레임 변경 복구용 주기 강제 재적용(위 PreviewSurface 와 동일).
        if (++this._previewForceTick >= 45) { this._previewForceTick = 0; this._previewKey = ""; }
        // 크롬 데브툴 열림 = 프론트엔드가 알려준 "페이지 자리"(슬롯)에 webview 를 겹친다.
        const r = (dtPageSlot(this._pvId) || host).getBoundingClientRect();
        // punch-through: 웹뷰는 앱 UI "아래" — DOM 모달/메뉴가 자연히 위. 드래그 중만 숨김 유지.
        // placeholder 만 제거(innerHTML="" 는 데브툴 UI 까지 소거 — 위 PreviewSurface 와 동일 규칙).
        if (this._pvEffUrl) host.querySelector(".preview-empty")?.remove();
        // punch-through: 드래그 중에도 숨기지 않는다(위 PreviewSurface 와 동일 규칙 — shield 가 이벤트 차단).
        const visible = r.width > 2 && r.height > 2;
        const key = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), visible, this._pvEffUrl].join("|");
        if (key !== this._previewKey) {
          this._previewKey = key;
          if (this._pvEffUrl) {
            api.previewSync(this._pvId, this._pvEffUrl, r.left, r.top, r.width, r.height, visible).catch(() => {});
          }
        }
        // 안 보일 땐 300ms 저속(위 PreviewSurface 와 동일 규칙 — 숨은 워크스페이스 CPU 절약).
        if (!visible) {
          this._previewRaf = null;
          this._previewSlowTimer = setTimeout(() => { this._previewSlowTimer = null; this._previewRaf = requestAnimationFrame(tick); }, 300);
          return;
        }
      }
      this._previewRaf = requestAnimationFrame(tick);
    };
    this._previewRaf = requestAnimationFrame(tick);
    // SPA 제목 변경 등 대비 — 저빈도 정보 갱신(주소/제목/히스토리 버튼).
    this._previewInfoTimer = setInterval(() => { if (!this._disposed && this.previewUrl) this.previewBar?.refreshInfo(); }, 4000);
  }

  focus() {
    // 채팅 탭이 보이고 있으면 입력칸으로 — 가려진 터미널에 포커스를 주면 타이핑이 안 보이는 셸로 들어간다.
    const conv = this.activeConv();
    if (conv) { conv.focus(); return; }
    this.term?.focus();
  }

  // ── 활성 영역 검색(⌘F/Ctrl+F) — 터미널은 스크롤백, IDE 는 열린 파일 내부 ──
  openSearch() {
    if (this.node.kind === "ide") { this.ide?.openSearch(); return; }
    if (this.node.kind === "preview") { this.previewBar?.extra?.openFind(); return; }
    // 채팅 v2 탭(독립 pane·혼합 탭 모두) — 대화 안 검색. 가려진 터미널을 검색하지 않는다.
    const conv = this.activeConv();
    if (conv) { conv.openSearch?.(); return; }
    if (this.node.kind === "terminal") {
      // 혼합 탭: 활성 탭이 IDE/프리뷰면 그쪽으로 — IDE 는 파일 내 찾기(VS Code 동작).
      const at = this.node.tabs?.[this.node.active];
      if (at && at.kind === "ide") { this._mixed.get(at.tid)?.ide?.openSearch(); return; }
      if (at && at.kind === "preview") { this._mixed.get(at.tid)?.preview?.bar?.extra?.openFind(); return; }
      // Chat 모드에서 터미널 검색을 열면 "보이지도 않는 스크롤백"을 검색하게 된다(혼란).
      //  채팅 내 검색은 v1 범위 제외(§6-8) → 아무 것도 하지 않는다.
      if (this._chatActive()) return;
      this._openTermSearch();
      return;
    }
  }

  // 검색 대상 = 라이브 격자 하나. 스크롤백(과거)까지 한 버퍼라 ⌘F 가 과거도 함께 찾는다.
  _activeSearchAddon() {
    return this.searchAddon || null;
  }
  _openTermSearch() {
    if (!this._activeSearchAddon()) return;
    if (this._search) { this._search.focus(); return; }
    this._search = openTermSearch(this, () => { this._search = null; this.term?.focus(); });
  }
  _closeSearch() { this._search?.close(); }
  refit() {
    if (this.term) this._fitNow();
    this.ide?.refresh();
  }
  dispose() {
    registry.delete(this.id);
    this._reopenStop = true;
    this._chanGen = (this._chanGen || 0) + 1;   // 진행 중이던 열기(_openChannel 의 await)가 닫힌 pane 에 소켓을 만들지 않게
    clearTimeout(this._reopenTimer);
    clearTimeout(this._remoteReopenTimer);
    for (const [, m] of this._mixed) {
      //  하나가 던져도 나머지를 놓치지 않게 따로 감싼다. emu 는 프레임 루프, conv 는 폴링·전역 리스너를 들고 있다
      //   (예전엔 ide/preview 만 해제해서 혼합 탭의 모바일 화면이 pane 을 닫은 뒤에도 프레임을 계속 받았다).
      for (const k of ["ide", "preview", "emu", "conv"]) {
        try { m[k]?.dispose(); } catch (_) { /* noop */ }
      }
    }
    this._mixed.clear();
    try { this.chat?.dispose(); } catch (_) {}
    this.chat = null;
    // 모바일 화면 — 프레임 루프가 계속 돌면 pane 을 닫아도 데이터를 계속 먹는다.
    try { this.emu?.dispose(); } catch (_) {}
    this.emu = null;
    try { this.conv?.dispose(); } catch (_) {}
    this.conv = null;
    try { this._inputDispose?.(); } catch (_) {}
    try { this._search?.close(); } catch (_) {}
    try {
      this.ro?.disconnect();
    } catch (_) {}
    this.ide?.dispose();
    if (this.node.kind === "preview") {
      this._disposed = true;
      if (this._previewRaf) cancelAnimationFrame(this._previewRaf);
      if (this._previewSlowTimer) clearTimeout(this._previewSlowTimer);
      if (this._previewInfoTimer) clearInterval(this._previewInfoTimer);
      this.previewBar?.dispose();
      // 탭 편입(joinPaneAsTab/mergeAsTabs) 등 표면 승계 경로에선 webview 를 닫지 않는다.
      //  단, 이 pane 의 rAF 동기화가 멈추므로 webview 를 즉시 숨겨 "부유"(다른 pane 위 덮힘)를 막고,
      //  승계한 host 의 PreviewSurface 가 활성화될 때 올바른 위치/가시성으로 다시 동기화하게 한다.
      dtDispose(this._pvId, this._preservePreview, this.previewHost);
      if (this._preservePreview) api.previewSync(this._pvId, this._pvEffUrl || this.previewUrl || "", 0, 0, 0, 0, false).catch(() => {});
      else api.previewClose(this._pvId).catch(() => {});
    }
    if (this.ctx.isLocal && this.node.kind === "terminal" && !localTmuxBackend()) api.ptyClose(this.id).catch(() => {});
    try {
      this.ws?.close();
    } catch (_) {}
    try {
      this.term?.dispose();
    } catch (_) {}
    this.el.remove();
  }
}
