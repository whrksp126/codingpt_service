// 어디든 이동(⌘P) — PC 화면. 참고 앱 worktree-jump/cmd-j 의 구조(2026-11-30).
//
// **창은 하나다**(사용자 확정). 접두어 `>` 로 두 모드가 갈린다:
//  · 그냥 치면  → 모든 PC 의 탭·워크스페이스·대화·이슈·PC·봇 + 지금 워크스페이스의 파일 + 명령 + 새 작업
//  · `>` 로 치면 → 명령만
// 비어 있으면 최근 탭·최근 워크스페이스(⌘1~9 로 바로). 순위·섹션·필터 판정은 palette-jump.js(앱과 한 벌)가 한다.
//
// 앱(codingpt_app/src/workspace/PaletteSheet.tsx)이 이 화면의 미러다. 명령 표는 commands.js, 문구는 text/palette.js 를 공유한다.
import { state, activeWs, isThisHost, agentStates } from "./state.js";
import * as S from "./state.js";
import * as T from "./tiling.js";
import { api } from "./api.js";
import { makeRemoteFs } from "./remote-fs.js";
import { icons, agentMarkHtml } from "./icons.js";
import { agentGlyphHtml } from "./agent-glyph.js";
import { tx } from "./text/index.js";
import { PALETTE_TEXT } from "./text/palette.js";
import { commandsFor, formatCombo } from "./commands.js";
import { bindings, comboOf, IS_APPLE } from "./shortcuts.js";
import { isAvailable, runCommand } from "./command-run.js";
import * as M from "./palette-match.js";
import * as J from "./palette-jump.js";
import { tabKey, currentTabKey, visitedAt, noteCurrent } from "./visits.js";
import { basename, dirname } from "./path-utils.js";
import { openSurfaces, activateSurface, openFileSmart, openConvTab } from "./workspace-view.js";
import { tabSession } from "./orch-roles.js";
import { loadIssuesFor, issuesSnapshot, openIssueAt } from "./issues-view.js";
import { botsForSidebar, openChannels } from "./channels-view.js";
import { openNewTask, agentName, taskTitleForWs } from "./tasks-view.js";
import { displayTitle } from "./issues-autosave.js";
import * as i18n from "./i18n/index.js";

const TX = () => tx(PALETTE_TEXT);
const MAX_CMDS = 40;
const MAX_FILES = 40;
const isVmPath = (p) => /(?:^|\/)\.codingpt\/vm\/(macos|linux)\/ws\//.test(String(p || "") + "/");

let overlay = null;
let prevFocus = null;

// ── 파일 목록 캐시 ───────────────────────────────────────────────────────────
// 트리 조회는 원격이면 왕복이 붙는다(다른 PC 워크스페이스). 팔레트를 여닫을 때마다 다시 읽으면
//  느린 게 아니라 **매번 다르게 느려진다** — 캐시를 두되 짧게 잡아 새 파일이 오래 안 보이는 일도
//  막는다. 워크스페이스를 바꾸면 키가 달라져 자동으로 버려진다.
const CACHE_MS = 20000;
const fileCache = new Map(); // key → { at, files, truncated }

function cacheKey(ws) {
  return `${ws && ws.id}|${ws && ws.hostDeviceId}|${ws && ws.localPath}`;
}

function flattenTree(nodes, out) {
  for (const n of nodes || []) {
    if (n.dir) flattenTree(n.children, out);
    else if (basename(n.path) !== ".DS_Store") out.push(n.path); // macOS 잡동사니는 결과에서 뺀다
  }
  return out;
}

/** 워크스페이스 루트 기준 상대경로 목록. 실패는 던진다(조용히 빈 목록을 주지 않는다). */
async function loadFiles(ws) {
  const key = cacheKey(ws);
  const hit = fileCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const fs = isThisHost(ws) ? api : makeRemoteFs(ws.hostDeviceId);
  const root = (ws && ws.localPath) || "";
  const tree = await fs.fsTree(root, 8);
  const abs = flattenTree(tree, []);
  const prefix = root ? root.replace(/\/+$/, "") + "/" : "";
  const files = abs.map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
  // 데몬 fs.tree 는 상한(4000개/깊이 8)이 있다. 상한에 닿았으면 "전부 찾은 게 아니다"라고
  //  말해야 한다 — 없는 파일을 없다고 단정하면 사용자는 엉뚱한 곳을 뒤진다.
  const rec = { at: Date.now(), files, truncated: files.length >= 4000, prefix };
  fileCache.set(key, rec);
  return rec;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const hl = (text, term) => J.marks(text, term).map((m) => (m.hit ? `<b>${esc(m.t)}</b>` : esc(m.t))).join("");

// ── 지난 대화(모든 PC) — 팔레트를 열 때 한 번, 30초 캐시 ──────────────────────
const convCache = new Map(); // host → { at, threads }
async function loadConvs(host) {
  const c = convCache.get(String(host));
  if (c && Date.now() - c.at < 30000) return;
  try {
    const r = await api.convList({ limit: 200 }, host);
    const d = r && r.data && typeof r.data === "object" ? r.data : r;
    convCache.set(String(host), { at: Date.now(), threads: Array.isArray(d && d.threads) ? d.threads : [] });
  } catch (_) {
    convCache.set(String(host), { at: Date.now(), threads: c ? c.threads : [] }); // 채팅을 모르는 PC·꺼진 PC — 대화 줄만 없다
  }
}

// ── 항목 모으기 ──────────────────────────────────────────────────────────────
//  항목 = palette-jump 의 { key, kind, label, keywords, host, wsId, at, current, attention } + 그리기용 { icon, sub, loc, hint, run }.
const hostNm = (id) => { const d = S.pcDevices().find((x) => String(x.id) === String(id)); return d ? d.name || "" : ""; };
const hostOfWs = (w) => w.hostDeviceId ?? S.pcDevices().find((d) => d.isCurrent)?.id ?? state.currentDeviceId ?? null;
const wsByCwd = (cwd, host) => state.workspaces.find((w) => w.localPath === cwd && (host == null || !host || w.hostDeviceId == null || String(w.hostDeviceId) === String(host)));
const agentDot = (st) => (st === "working" ? agentGlyphHtml("working") : st === "permission" || st === "needsInput" ? agentGlyphHtml("waiting") : "");

/** 그 워크스페이스를 연 다음(그려진 뒤) 실행한다. 이미 보고 있으면 바로. */
function inWs(wsId, fn) {
  const here = state.activeWsId === wsId && state.view === "workspace";
  if (!here) S.setActive(wsId, { allowTask: true });
  if (state.activeWsId !== wsId) return;            // 오프라인 등으로 못 열었다(이유는 setActive 가 말한다)
  if (here) fn(); else requestAnimationFrame(() => requestAnimationFrame(fn));
}

function tabItems() {
  const out = [];
  const seen = new Set();
  const cur = currentTabKey();
  for (const w of state.workspaces) {
    if (isVmPath(w.localPath)) continue;
    const rt = S.wsRuntime(w.id);
    if (!rt || !rt.layout) continue;
    const host = hostOfWs(w);
    const wsName = S.isTaskWorkspace(w) ? (taskTitleForWs(w.id) || S.wsDisplayName(w)) : S.wsDisplayName(w);
    for (const s of openSurfaces(w.id)) {
      const leaf = T.findLeaf(rt.layout, s.paneId);
      const tab = leaf && s.index >= 0 ? leaf.tabs[s.index] : null;
      if (!leaf) continue;
      const key = tabKey(w.id, leaf, tab);
      if (seen.has(key)) continue;
      seen.add(key);
      const win = tab && typeof tab.win === "number" ? tab.win : null;
      const st = win != null ? S.agentStateOf(w.localPath || "", win) : null;
      const sess = win != null ? tabSession(host, w.localPath || "", { win }) : null;
      const ag = (st && st.agent) || (s.kind === "chat" ? s.agent || "claude" : sess ? sess.agent : null);
      // 로고 = 표시 브랜드(push.brand → tab.agentBrand/tab.brand → 실행 신정) — 로컬 모델은 모델 회사 마크.
      const brand = (st && st.brand) || (tab && (tab.agentBrand || tab.brand)) || ag;
      const attention = !!st && (st.state === "permission" || st.state === "needsInput");
      out.push({
        key: "tab:" + key, kind: "tab", wsId: w.id, host, at: visitedAt(key), current: key === cur, attention,
        label: (sess && sess.title) || s.label, keywords: `${wsName} ${s.kind} ${ag ? agentName(ag) : ""} ${attention ? TX().agentIdle : st && st.state === "working" ? TX().agentWorking : ""}`,
        icon: (brand && agentMarkHtml(brand, { size: 15 })) || (s.kind === "ide" ? icons.code({ size: 15 }) : s.kind === "preview" ? icons.globe({ size: 15 })
          : s.kind === "chat" ? icons.chat({ size: 15 }) : s.kind === "emulator" ? icons.smartphone({ size: 15 }) : icons.terminal({ size: 15 })),
        dot: st ? agentDot(st.state) : "", badge: key === cur ? TX().nowTab : "", loc: wsName, color: S.wsColor(w.id),
        run: () => inWs(w.id, () => activateSurface(s.paneId, s.index)),
      });
    }
  }
  // 이 PC 에서 아직 안 열어 본 워크스페이스의 에이전트(다른 PC 등) — 탭 배치를 몰라도 그 터미널로 갈 수 있다.
  for (const [k, v] of agentStates) {
    const bar = k.lastIndexOf("|");
    const cwd = typeof v.cwd === "string" ? v.cwd : k.slice(0, bar);
    const win = Number(k.slice(bar + 1));
    if (!v.agent || !Number.isFinite(win) || !S.agentStateOf(cwd, win)) continue;
    const w = wsByCwd(cwd, v.hostDeviceId);
    if (!w || isVmPath(w.localPath) || seen.has(`${w.id}|t:${win}`)) continue;
    seen.add(`${w.id}|t:${win}`);
    const attention = v.state === "permission" || v.state === "needsInput";
    const name = S.wsDisplayName(w);
    out.push({
      key: `tab:${w.id}|t:${win}`, kind: "tab", wsId: w.id, host: hostOfWs(w), at: visitedAt(`${w.id}|t:${win}`) || v.at || 0, attention,
      // 라벨·로고 모두 표시 브랜드 우선 — 로컬 모델 행에 "Claude" 가 남지 않게(2026-12-11).
      label: agentName(v.brand || v.agent), keywords: name, icon: agentMarkHtml(v.brand || v.agent, { size: 15 }) || icons.terminal({ size: 15 }), dot: agentDot(v.state),
      loc: name, color: S.wsColor(w.id),
      run: () => import("./tasks-view.js").then((m) => m.openRunTerminal(w.id, win, { task: S.isTaskWorkspace(w) })),
    });
  }
  return out;
}
function wsItems() {
  return S.sortedWorkspaces().filter((w) => S.isLocal(w) && !isVmPath(w.localPath)).map((w) => {
    const host = hostOfWs(w);
    const cur = w.id === state.activeWsId && state.view === "workspace";
    const missing = !!w.git?.missing;
    return {
      key: "ws:" + w.id, kind: "ws", wsId: w.id, host, at: visitedAt(w.id), current: cur, label: S.wsDisplayName(w),
      keywords: `${w.localPath || ""} ${w.git?.branch || ""}`, icon: icons.folder({ size: 15 }), color: S.wsColor(w.id),
      badge: cur ? TX().nowTab : "", sub: [w.git?.branch, w.localPath ? "~/" + w.localPath : ""].filter(Boolean).join(" · "),
      off: w.hostOnline === false || missing, disabled: missing, hint: missing ? TX().missing : "", run: () => S.setActive(w.id),
    };
  });
}
function convItems(openKeys) {
  const out = [];
  for (const [host, c] of convCache) {
    for (const t of c.threads) {
      const w = wsByCwd(t.cwd, host);
      if (!w || isVmPath(w.localPath) || openKeys.has(`tab:${w.id}|c:${t.id}`)) continue;  // 열려 있으면 탭 줄이 대신한다
      const label = String(t.title || t.preview || "").trim();
      if (!label) continue;
      const name = S.wsDisplayName(w);
      out.push({ key: `conv:${host}:${t.id}`, kind: "conv", wsId: w.id, host, at: t.lastAt || t.createdAt || 0, label,
        keywords: `${name} ${t.title ? String(t.preview || "").slice(0, 160) : ""}`, icon: agentMarkHtml(t.brand || t.agent || "claude", { size: 15 }) || icons.chat({ size: 15 }),
        loc: name, color: S.wsColor(w.id), run: () => inWs(w.id, () => openConvTab(t.id, t.title || "")) });
    }
  }
  return out;
}
function issueItems() {
  const out = [];
  for (const d of S.pcDevices()) {
    const snap = issuesSnapshot(d.id);
    for (const x of (snap && snap.issues) || []) {
      if (x.status === "done") continue;
      const w = wsByCwd(x.cwd, d.id);
      out.push({ key: `issue:${d.id}:${x.id}`, kind: "issue", wsId: w ? w.id : null, host: d.id, at: Date.parse(x.updatedAt) || 0,
        label: displayTitle(x, i18n.t("제목 없음")), keywords: `${x.key || ""} ${w ? S.wsDisplayName(w) : ""} ${(x.labels || []).join(" ")}`,
        icon: icons.tasksList({ size: 15 }), pre: x.key || "", loc: w ? S.wsDisplayName(w) : "", issue: { host: d.id, id: x.id, title: x.title || "" },
        run: () => openIssueAt(d.id, x.id) });
    }
  }
  return out;
}
function placeItems() {
  const T_ = TX();
  const out = S.pcDevices().map((d) => ({ key: "host:" + d.id, kind: "host", host: d.id, label: d.name || T_.pc, keywords: "pc", icon: icons.monitor({ size: 15 }),
    tag: T_.pc, off: d.online === false, hint: d.online === false ? T_.offline : "", current: String(d.id) === String(S.activeDeviceId()), run: () => S.setActiveDevice(d.id) }));
  for (const b of botsForSidebar()) {
    out.push({ key: "bot:" + b.id, kind: "bot", host: b.deviceId ?? null, label: b.name, keywords: b.line, icon: b.smallAvatarHtml || icons.bot({ size: 15 }),
      tag: T_.bot, attention: b.needs, run: () => openChannels(b.id) });
  }
  return out;
}
function commandItems() {
  const T_ = TX();
  const binds = bindings();
  return commandsFor("pc").filter((c) => c.palette).map((c) => ({
    key: "cmd:" + c.id, kind: "cmd", label: T_.cmd[c.id] || c.id, keywords: `${T_.group[c.group] || c.group} ${c.id}`, icon: "",
    hint: binds[c.id] ? formatCombo(binds[c.id], IS_APPLE) : "", sub: T_.group[c.group] || c.group, disabled: !isAvailable(c.id), run: () => runCommand(c.id),
  }));
}

/** `>` 모드 — 예전과 같은 순위(앱과 대조 테스트). */
function commandRows(term) {
  const rows = [];
  for (const it of commandItems()) {
    const score = M.scoreLabeled(it.label, it.keywords, term);
    if (score != null) rows.push({ ...it, score, sortKey: it.label });
  }
  return M.rankRows(rows, term, MAX_CMDS);
}

// ── 화면 ─────────────────────────────────────────────────────────────────────

export function isPaletteOpen() { return !!overlay; }

export function closePalette({ restore = true } = {}) {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  const f = prevFocus;
  prevFocus = null;
  // 고르지 않고 닫았으면 열기 전에 있던 자리(터미널·입력칸)로 손을 돌려준다.
  if (restore && f && f.isConnected) requestAnimationFrame(() => { try { f.focus({ preventScroll: true }); } catch (_) { /* noop */ } });
}

export function openPalette(initial) {
  if (overlay) { overlay.querySelector(".cp-input")?.focus(); return; }
  noteCurrent();
  const T_ = TX();
  const ws = activeWs();
  prevFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;

  overlay = document.createElement("div");
  overlay.className = "cp-overlay";
  overlay.innerHTML = `
    <div class="cp-card" role="dialog" aria-modal="true" aria-label="${esc(T_.open)}">
      <div class="cp-inputrow">
        <span class="cp-ic">${icons.search({ size: 16 })}</span>
        <input class="cp-input" placeholder="${esc(T_.placeholder)}" spellcheck="false" autocomplete="off" />
        <button type="button" class="cp-filter" hidden></button>
      </div>
      <div class="cp-chips" hidden></div>
      <div class="cp-list" role="listbox"></div>
      <div class="cp-foot"><span class="cp-foot-l"></span><span class="cp-foot-r"></span></div>
    </div>`;
  document.body.appendChild(overlay);
  const my = overlay;

  const card = overlay.querySelector(".cp-card");
  const input = overlay.querySelector(".cp-input");
  const listEl = overlay.querySelector(".cp-list");
  const footL = overlay.querySelector(".cp-foot-l");
  const footR = overlay.querySelector(".cp-foot-r");
  const filterBtn = overlay.querySelector(".cp-filter");
  const chipsEl = overlay.querySelector(".cp-chips");

  let rows = [];            // 그리는 줄: { head } | { more, id, n } | 항목
  let sel = -1;
  let moved = false;        // 사람이 화살표로 옮겼는가(늦게 온 결과가 커서를 빼앗지 않게)
  let files = null, filesErr = null, truncated = false;
  let more = {};
  let filter = { hosts: [], wsIds: [] };
  let pop = null;
  let lastQ = null;

  // 최근 순서는 여는 순간으로 고정한다 — 떠 있는 동안 에이전트 상태가 바뀌어도 줄이 움직이지 않게.
  let base = { tabs: tabItems(), ws: wsItems(), place: placeItems(), cmd: commandItems() };
  const openKeys = new Set(base.tabs.map((x) => x.key));
  const manyPc = S.pcDevices().length >= 2;
  const canFilter = manyPc || base.ws.length >= 2;

  const close = (o) => { closePop(); closePalette(o); };
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
    else if (pop && !pop.contains(e.target) && !filterBtn.contains(e.target)) closePop();
  });

  function allItems(term) {
    const out = [...base.tabs, ...base.ws];
    if (term) {
      out.push(...convItems(openKeys), ...base.place, ...base.cmd, ...issueItems());
      const host = ws ? hostOfWs(ws) : null;
      for (const p of M.rankPaths(files || [], term, MAX_FILES)) {
        out.push({ key: "file:" + p, kind: "file", wsId: ws && ws.id, host, label: basename(p), keywords: dirname(p), icon: icons.file ? icons.file({ size: 15 }) : icons.code({ size: 15 }),
          sub: dirname(p), run: () => inWs(ws.id, () => openFileSmart(p)) });
      }
    }
    return out.filter((x) => J.passFilter(x, filter));
  }

  function build() {
    const q = input.value;
    const { mode, term } = M.parseQuery(q);
    if (q !== lastQ) { more = {}; moved = false; lastQ = q; }
    const keep = moved && rows[sel] ? rows[sel].key : null;
    rows = [];
    const SEC = { tab: T_.secOpenTabs, ws: T_.secWorkspaces, conv: T_.secConvs, file: T_.secFiles, place: T_.secPlaces, cmd: T_.secCommands, issue: T_.secIssues };
    const REC = { tab: T_.secRecentTabs, ws: T_.secRecentWs };
    if (mode === M.MODE_COMMAND) {
      const list = commandRows(term);
      if (list.length) rows.push({ head: T_.secCommands }, ...list);
      footL.textContent = "";
    } else {
      const items = allItems(term);
      const secs = term ? J.querySections(items, term, Date.now(), more) : J.recentSections(items, more);
      let n = 0;
      for (const s of secs) {
        rows.push({ head: (term ? SEC : REC)[s.id] });
        for (const it of s.items) { n++; rows.push(!term && n <= J.CAPS.digits ? { ...it, digit: n } : it); }
        if (s.hidden > 0) rows.push({ key: "more:" + s.id, more: true, id: s.id, n: s.hidden, label: "" });
      }
      const url = J.isTaskUrl(term);
      if (term && term.length <= 400) {
        const make = { key: "create", create: true, label: url ? T_.createFromUrl : `${T_.createTask} “${term}”`, icon: icons.plus({ size: 15 }), run: () => makeTask(term) };
        if (url) rows.unshift(make); else rows.push({ head: "" }, make);
      }
      footL.textContent = filesErr ? "" : files === null ? T_.loading : truncated ? T_.truncated : "";
    }
    let at = keep ? rows.findIndex((r) => r.key === keep) : -1;
    //  자유 글은 "새 작업" 을 미리 고르지 않는다(무심코 Enter 로 작업이 생기지 않게). 이슈 주소면 그 줄이 먼저다.
    if (at < 0) at = rows.findIndex((r) => pickable(r) && !(r.create && !J.isTaskUrl(term)) && !r.more);
    sel = at;
    paint();
  }
  const pickable = (r) => r && r.head === undefined && !r.disabled;

  /** 새 작업 — 필터로 고른 워크스페이스가 하나면 그곳, 아니면 지금 워크스페이스. */
  function makeTask(text) {
    const one = filter.wsIds.length === 1 ? state.workspaces.find((w) => String(w.id) === filter.wsIds[0]) : null;
    const w = one || (ws && !S.isTaskWorkspace(ws) && S.isLocal(ws) ? ws : null);
    openNewTask({ ...(w ? { wsId: w.id, host: w.hostDeviceId ?? state.daemon?.deviceId } : {}), prompt: text });
  }

  function rowHtml(r, term) {
    if (r.more) return `<span class="cp-more-n">${esc(T_.moreN.replace("{n}", r.n))}</span><span class="cp-more-btn">${esc(T_.seeMore)}</span>`;
    const age = J.ageToken(r.at, Date.now());
    const right = (r.loc ? `<span class="cp-loc">${r.color ? `<i style="background:${esc(r.color)}"></i>` : ""}${hl(r.loc, "")}</span>` : "")
      + (manyPc && r.host != null && r.kind !== "host" && hostNm(r.host) ? `<span class="cp-host${r.off ? " off" : ""}">${icons.monitor({ size: 11 })}${esc(hostNm(r.host))}</span>` : "")
      + (r.tag ? `<span class="cp-tag">${esc(r.tag)}</span>` : "")
      + (r.disabled && r.kind === "cmd" ? `<span class="cp-row-hint txt">${esc(T_.unavailable)}</span>` : r.hint ? `<span class="cp-row-hint${r.kind === "cmd" ? "" : " txt"}">${esc(r.hint)}</span>` : "")
      + (r.digit ? `<span class="cp-row-hint">${esc(formatCombo("Mod+" + r.digit, IS_APPLE))}</span>` : "");
    return `<span class="cp-row-dot">${r.dot || ""}</span><span class="cp-row-ic">${r.icon || ""}</span>`
      + (r.pre ? `<span class="cp-row-pre">${hl(r.pre, term)}</span>` : "")
      + `<span class="cp-row-label">${r.create ? esc(r.label) : hl(r.label, term)}</span>`
      + (age && r.kind !== "cmd" ? `<span class="cp-age">${age}</span>` : "")
      + (r.badge ? `<span class="cp-badge">${esc(r.badge)}</span>` : "")
      + `<span class="cp-row-sub">${r.sub ? hl(r.sub, term) : ""}</span>` + `<span class="cp-right">${right}</span>`;
  }

  function paint() {
    const { mode, term } = M.parseQuery(input.value);
    const top = listEl.scrollTop;
    listEl.innerHTML = "";
    paintChips();
    if (!rows.some((r) => r.head === undefined)) {
      const d = document.createElement("div");
      d.className = "cp-empty";
      const filtered = J.filterCount(filter) > 0;
      const [a, b] = filtered ? [T_.emptyFilter, T_.emptyFilterSub]
        : mode === M.MODE_COMMAND || term ? [T_.empty, T_.emptySub] : [T_.emptyRecent, T_.emptyRecentSub];
      d.innerHTML = `<b>${esc(a)}</b><span>${esc(b)}</span>`;
      listEl.appendChild(d);
    }
    rows.forEach((r, i) => {
      if (r.head !== undefined) {
        const h = document.createElement("div");
        h.className = r.head ? "cp-sec" : "cp-div";
        h.textContent = r.head;
        listEl.appendChild(h);
        return;
      }
      const el = document.createElement("button");
      el.type = "button";
      el.tabIndex = -1;
      el.dataset.i = String(i);
      el.setAttribute("role", "option");
      el.className = "cp-row" + (i === sel ? " sel" : "") + (r.disabled ? " off" : "") + (r.off ? " dim" : "") + (r.more ? " more" : "") + (r.create ? " create" : "");
      el.innerHTML = rowHtml(r, mode === M.MODE_COMMAND ? "" : term);
      el.addEventListener("mousemove", () => { if (sel !== i && pickable(r)) { sel = i; moved = true; paintSel(false); } });
      el.addEventListener("mousedown", (e) => e.preventDefault());   // 입력칸 포커스를 지킨다
      el.addEventListener("click", (e) => choose(i, e.metaKey || e.ctrlKey));
      listEl.appendChild(el);
    });
    listEl.scrollTop = moved ? top : 0;
    paintSel(true);
  }

  function paintSel(scroll) {
    let cur = null;
    listEl.querySelectorAll(".cp-row").forEach((el) => {
      const on = Number(el.dataset.i) === sel;
      el.classList.toggle("sel", on);
      el.setAttribute("aria-selected", on ? "true" : "false");
      if (on) cur = el;
    });
    if (scroll && cur && moved) cur.scrollIntoView({ block: "nearest" });
    const r = rows[sel];
    const key = (k, label) => `<span class="cp-key">${esc(k)}</span>${esc(label)}`;
    footR.innerHTML = [r && r.issue ? key(formatCombo("Mod+Enter", IS_APPLE), T_.fCreate) : "", key("Enter", T_.fOpen), key("↑↓", T_.fMove),
      canFilter ? key("Tab", T_.filter) : "", key("Esc", T_.fClose)].filter(Boolean).join("");
  }

  function move(d, n = 1) {
    if (!rows.some(pickable)) return;
    moved = true;
    for (let s = 0; s < n; s++) {
      let i = sel;
      for (let k = 0; k < rows.length; k++) {
        const raw = i + d;
        if (n > 1 && (raw < 0 || raw >= rows.length)) { i = sel; break; }   // PageUp/Down 은 감아 돌지 않는다
        i = (raw + rows.length) % rows.length;
        if (pickable(rows[i])) break;
      }
      sel = i;
    }
    paintSel(true);
  }
  function edge(last) {
    moved = true;
    const idx = rows.map((r, i) => (pickable(r) ? i : -1)).filter((i) => i >= 0);
    if (idx.length) sel = last ? idx[idx.length - 1] : idx[0];
    paintSel(true);
  }

  function choose(i, mod) {
    const r = rows[i];
    if (!pickable(r)) return;
    if (r.more) {
      more = { ...more, [r.id]: (more[r.id] || 0) + J.CAPS.step };
      const keepTop = listEl.scrollTop;
      moved = true;
      build();
      listEl.scrollTop = keepTop;
      input.focus();
      return;
    }
    close({ restore: false });      // 먼저 닫는다 — 실행이 포커스를 가져가야 하는데 팔레트가 물고 있으면 못 가져간다
    try {
      if (mod && r.issue) { const x = r.issue; const w = r.wsId; openNewTask({ ...(w ? { wsId: w } : {}), host: Number(x.host), prompt: r.label }); } else r.run();
    } catch (_) { /* 실행부가 자기 방식으로 알린다 */ }
  }

  // ── 필터(PC·워크스페이스) ──
  function paintChips() {
    const n = J.filterCount(filter);
    filterBtn.hidden = !canFilter;
    filterBtn.classList.toggle("on", n > 0);
    filterBtn.innerHTML = `${icons.sliders({ size: 13 })}<span>${esc(T_.filter)}</span>${n ? `<b>${n}</b>` : ""}`;
    chipsEl.hidden = !n;
    if (!n) { chipsEl.innerHTML = ""; return; }
    const chip = (axis, id, label) => `<button type="button" class="cp-chip" data-axis="${axis}" data-id="${esc(id)}" title="${esc(label)}"><span>${esc(label)}</span>${icons.x({ size: 10 })}</button>`;
    chipsEl.innerHTML = filter.hosts.map((id) => chip("hosts", id, hostNm(id) || T_.pc)).join("")
      + filter.wsIds.map((id) => { const w = state.workspaces.find((x) => String(x.id) === id); return chip("wsIds", id, w ? S.wsDisplayName(w) : id); }).join("")
      + `<button type="button" class="cp-clear">${esc(T_.clearAll)}</button>`;
  }
  chipsEl.addEventListener("click", (e) => {
    const c = e.target.closest(".cp-chip");
    if (c) filter = J.toggleFilter(filter, c.dataset.axis, c.dataset.id);
    else if (e.target.closest(".cp-clear")) filter = { hosts: [], wsIds: [] };
    else return;
    build(); input.focus();
  });
  function closePop() { if (pop) { pop.remove(); pop = null; input.focus(); } }
  function openPop() {
    if (pop) { closePop(); return; }
    pop = document.createElement("div");
    pop.className = "cp-pop";
    card.appendChild(pop);
    const axes = [...(manyPc ? [{ id: "hosts", label: T_.axisHosts }] : []), ...(base.ws.length >= 2 ? [{ id: "wsIds", label: T_.axisWs }] : [])];
    let axis = axes.length === 1 ? axes[0].id : null;
    let q = "";
    let cur = 0;
    const opts = () => (axis === "hosts" ? S.pcDevices().map((d) => ({ id: String(d.id), label: d.name || T_.pc }))
      : S.sortedWorkspaces().filter((w) => S.isLocal(w) && !isVmPath(w.localPath) && (!filter.hosts.length || filter.hosts.includes(String(hostOfWs(w)))))
        .map((w) => ({ id: String(w.id), label: S.wsDisplayName(w), sub: manyPc ? hostNm(hostOfWs(w)) : "" })))
      .filter((o) => !q || o.label.toLowerCase().includes(q.toLowerCase()));
    const draw = () => {
      if (!pop) return;
      if (!axis) {
        pop.innerHTML = axes.map((a, i) => `<button type="button" class="cp-opt${i === cur ? " sel" : ""}" data-axis="${a.id}"><span>${esc(a.label)}</span>${filter[a.id].length ? `<b>${filter[a.id].length}</b>` : ""}${icons.chevronRight({ size: 12 })}</button>`).join("");
        pop.tabIndex = -1; pop.focus();
      } else {
        const list = opts();
        cur = Math.max(0, Math.min(cur, list.length - 1));
        pop.innerHTML = `<div class="cp-pop-h">${axes.length > 1 ? `<button type="button" class="cp-back">${icons.chevronLeft ? icons.chevronLeft({ size: 13 }) : "‹"}</button>` : ""}<input class="cp-pop-q" placeholder="${esc(T_.filterSearch)}" spellcheck="false" /></div><div class="cp-pop-l">`
          + (list.length ? list.map((o, i) => `<button type="button" class="cp-opt${i === cur ? " sel" : ""}" data-id="${esc(o.id)}"><i class="cp-ck">${filter[axis].includes(o.id) ? icons.check({ size: 12 }) : ""}</i><span>${esc(o.label)}</span>${o.sub ? `<em>${esc(o.sub)}</em>` : ""}</button>`).join("") : `<div class="cp-pop-e">${esc(T_.empty)}</div>`) + "</div>";
        const qi = pop.querySelector(".cp-pop-q");
        qi.value = q;
        qi.focus();
        qi.addEventListener("input", () => { if (qi.isComposing) return; q = qi.value; cur = 0; draw(); });
        qi.addEventListener("compositionend", () => { q = qi.value; cur = 0; draw(); });
        pop.querySelector(".cp-opt.sel")?.scrollIntoView({ block: "nearest" });
      }
    };
    pop.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.classList.contains("cp-back")) { axis = null; q = ""; cur = 0; }
      else if (b.dataset.axis) { axis = b.dataset.axis; cur = 0; }
      else { filter = J.toggleFilter(filter, axis, b.dataset.id); build(); }
      draw();
    });
    pop.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      e.stopPropagation();
      const btns = [...pop.querySelectorAll(".cp-opt")];
      if (e.key === "Escape") { e.preventDefault(); if (axis && axes.length > 1) { axis = null; q = ""; cur = 0; draw(); } else closePop(); return; }
      if (e.key === "Tab") { e.preventDefault(); closePop(); return; }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!btns.length) return;
        cur = (cur + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length;
        btns.forEach((b, i) => b.classList.toggle("sel", i === cur));
        btns[cur].scrollIntoView({ block: "nearest" });
        return;
      }
      if (e.key === "Enter") { e.preventDefault(); btns[cur]?.click(); }
    });
    draw();
  }
  filterBtn.addEventListener("click", openPop);

  input.addEventListener("input", build);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;          // 한글 조합 중 Enter 는 글자 확정이지 선택이 아니다
    const mod = IS_APPLE ? e.metaKey : e.ctrlKey;
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); move(-1); return; }
    if (e.key === "PageDown") { e.preventDefault(); move(1, 8); return; }
    if (e.key === "PageUp") { e.preventDefault(); move(-1, 8); return; }
    if (e.key === "Home" && mod) { e.preventDefault(); edge(false); return; }
    if (e.key === "End" && mod) { e.preventDefault(); edge(true); return; }
    if (e.key === "Enter") { e.preventDefault(); choose(sel, mod); return; }
    if (e.key === "Tab" && !e.shiftKey && canFilter) { e.preventDefault(); openPop(); return; }
    if (mod && !e.shiftKey && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      const n = Number(e.code.slice(5));
      const i = rows.findIndex((r) => r.digit === n);
      e.preventDefault();
      if (i >= 0) choose(i, false);
      return;
    }
    // 연 키를 한 번 더 누르면 닫힌다(사용자가 바꾼 조합도).
    const combo = comboOf(e);
    if (combo && combo === bindings()["palette.open"]) { e.preventDefault(); close(); }
  });

  input.value = initial || "";
  build();
  input.focus();
  if (input.value) input.setSelectionRange(input.value.length, input.value.length);

  // 나머지는 창을 띄운 **뒤** 읽는다. 읽는 동안에도 탭·워크스페이스·명령은 이미 쓸 수 있다.
  const again = () => { if (overlay === my && !input.dataset.composing) build(); };
  input.addEventListener("compositionstart", () => { input.dataset.composing = "1"; });
  input.addEventListener("compositionend", () => { delete input.dataset.composing; build(); });
  if (ws) {
    loadFiles(ws)
      .then((r) => { files = r.files; truncated = r.truncated; again(); })
      .catch((e) => { files = []; filesErr = String((e && e.message) || e); again(); });
  } else {
    files = [];
  }
  if (state.paired && !state.wsStale) {
    for (const d of S.pcDevices()) {
      if (d.online === false) continue;
      void loadConvs(d.id).then(again);
      void loadIssuesFor(d.id).then(again);
    }
  }
}

/** 명령 모드로 바로 열기(설정·다른 곳에서 "명령 찾기"를 부를 때). */
export function openCommandPalette() {
  openPalette("> ");
}
