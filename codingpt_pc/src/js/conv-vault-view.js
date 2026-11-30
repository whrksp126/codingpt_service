// conv-vault-view.js — 세션 보관함(오른쪽 패널의 세 번째 탭)과 "다른 에이전트로 이어가기" 대화상자.
//  배치·순서는 Orca 의 right-sidebar/ai-vault · agent-session-continuation 을 따른다(MIT, stablyai/orca).
//  위에서 아래로: 찾기 칸 → 범위(이 폴더/모두)·에이전트·정렬 → 진행 띠 → 날짜 묶음 목록(줄을 누르면 펼쳐진다).
import { api } from "./api.js";
import { state } from "./state.js";
import * as S from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import { agentDisplayName } from "./chat-model.js";
import { fmtAgo, parseConvError, convErrorText, newClientId } from "./conv-model.js";
import { hitParts, dayBucket } from "./conv-extra.js";
import { el, esc, openDialog, btn, toast } from "./git-dialogs.js";
import * as i18n from "./i18n/index.js";

const t = (s, v) => i18n.t(s, v || undefined);
const PAGE = 60;
const KEY = "cpt.vault.view.v1";
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (_) { return {}; } };
const save = (v) => { try { localStorage.setItem(KEY, JSON.stringify({ scope: v.scope, agent: v.agent, sort: v.sort })); } catch (_) { /* noop */ } };

const views = new Map(); // wsId → 보기 상태(찾던 글·펼친 줄을 워크스페이스마다 기억)
const capsOf = new Map(); // host → conv.caps

async function call(method, params, host) {
  try {
    const r = await api.conv(method, params, host);
    if (r && r.success === false) throw Object.assign(new Error(r.message || ""), { code: (r.detail && r.detail.code) || "" });
    return r && r.success === true && r.data && typeof r.data === "object" ? r.data : r;
  } catch (e) {
    if (e && e.code) throw e;
    const p = parseConvError(e);
    throw Object.assign(new Error(p.message), { code: p.code });
  }
}
async function caps(host) {
  if (!capsOf.has(host)) capsOf.set(host, await call("conv.caps", {}, host));
  return capsOf.get(host);
}

export function renderVault(root, ws) {
  let v = views.get(ws.id);
  if (!v) { const p = load(); v = { ws, q: "", scope: p.scope || "all", agent: p.agent || "", sort: p.sort || "recent", items: null, total: 0, counts: {}, open: new Set(), shut: new Set(), err: "", seq: 0 }; views.set(ws.id, v); }
  v.ws = ws;
  if (v.root === root && root.firstChild) return;   // 이미 그려져 있다 — 다시 그리면 찾는 중인 글이 튄다
  v.root = root;
  build(v);
  void fetchList(v);
}

function build(v) {
  const root = v.root;
  root.innerHTML = "";
  const top = el("div", "cv-top");
  const box = el("label", "cv-search", icons.search({ size: 14 }));
  const inp = el("input"); inp.placeholder = t("모든 대화에서 찾기"); inp.value = v.q; inp.spellcheck = false;
  const clear = el("button", "git-ib", icons.x({ size: 13 })); clear.type = "button"; clear.title = t("지우기"); clear.style.visibility = v.q ? "" : "hidden";
  const onQ = () => { v.q = inp.value; clear.style.visibility = v.q ? "" : "hidden"; clearTimeout(v.timer); v.timer = setTimeout(() => void fetchList(v), 220); };
  inp.addEventListener("input", onQ);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && v.q && !e.isComposing) { e.preventDefault(); e.stopPropagation(); inp.value = ""; onQ(); }
    if (e.key === "ArrowDown") { e.preventDefault(); v.list.querySelector(".cv-row-h")?.focus(); }
  });
  clear.addEventListener("click", () => { inp.value = ""; onQ(); inp.focus(); });
  box.append(inp, clear);
  const bar = el("div", "cv-bar");
  v.bar = bar;
  top.append(box, bar);
  v.strip = el("div", "cv-strip hidden");
  v.list = el("div", "cv-list");
  v.list.addEventListener("keydown", (e) => {
    const rows = [...v.list.querySelectorAll(".cv-row-h")];
    const i = rows.indexOf(document.activeElement);
    if (i < 0) return;
    const n = e.key === "ArrowDown" ? rows[i + 1] : e.key === "ArrowUp" ? (rows[i - 1] || inp) : e.key === "Home" ? rows[0] : e.key === "End" ? rows[rows.length - 1] : null;
    if (n) { e.preventDefault(); n.focus(); }
  });
  root.append(top, v.strip, v.list);
  paintBar(v);
  paintList(v);
}

function paintBar(v) {
  const sel = (label, value, opts, on) => {
    const s = el("select", "cv-sel"); s.title = label; s.setAttribute("aria-label", label);
    for (const [id, name] of opts) { const o = el("option"); o.value = id; o.textContent = name; s.append(o); }
    s.value = value;
    s.addEventListener("change", () => { on(s.value); save(v); void fetchList(v); });
    return s;
  };
  const agents = [...new Set([...Object.keys(v.counts || {}), ...(v.agent ? [v.agent] : [])])];
  v.bar.replaceChildren(
    sel(t("범위"), v.scope, [["all", t("모든 폴더")], ["here", t("이 폴더만")]], (x) => { v.scope = x; }),
    sel(t("에이전트"), v.agent, [["", t("모든 에이전트")], ...agents.map((a) => [a, `${agentDisplayName(a) || a}${v.counts[a] != null && !v.agent ? ` ${v.counts[a]}` : ""}`])], (x) => { v.agent = x; }),
    sel(t("정렬"), v.sort, [["recent", t("최근 활동순")], ["created", t("만든 순")]], (x) => { v.sort = x; }),
    el("span", "git-grow"),
    (() => { const b = el("button", "git-ib", icons.refresh({ size: 14 })); b.type = "button"; b.title = t("새로고침"); b.addEventListener("click", () => void fetchList(v)); return b; })(),
  );
}

async function fetchList(v, more) {
  const seq = ++v.seq;
  const host = v.ws.hostDeviceId ?? null;
  clearTimeout(v.again);
  try {
    const c = await caps(host);
    if (!(c.features || []).includes("vault")) throw Object.assign(new Error(""), { code: "OLD" });
    const r = await call("conv.vault", { ...(v.q.trim() ? { q: v.q.trim() } : {}), ...(v.scope === "here" ? { cwd: v.ws.localPath || "" } : {}), ...(v.agent ? { agent: v.agent } : {}), sort: v.sort, limit: PAGE, offset: more ? v.items.length : 0 }, host);
    if (seq !== v.seq) return;
    v.items = more ? [...v.items, ...r.items.filter((x) => !v.items.some((y) => y.sid === x.sid))] : r.items;
    v.total = r.total; v.counts = r.counts || {}; v.err = "";
    v.strip.classList.toggle("hidden", !r.indexing);
    if (r.indexing) {
      v.strip.innerHTML = `${icons.loader({ size: 13 })}<span>${esc(t("대화를 읽는 중 · {n}개 남음", { n: r.indexing.left }))}</span>`;
      v.again = setTimeout(() => { if (v.root && v.root.offsetParent && !more) void fetchList(v); }, 2000);
    }
    paintBar(v);
  } catch (e) {
    if (seq !== v.seq) return;
    capsOf.delete(host);
    v.err = e.code === "OLD" || e.code === "SERVER_NEEDS_UPDATE" ? t("이 PC 의 앱을 업데이트하면 보관함을 쓸 수 있어요.") : convErrorText(e.code);
  }
  paintList(v);
}

const BUCKET = { today: "오늘", yesterday: "어제", week: "지난 7일", month: "지난 30일", older: "그 이전" };
function paintList(v) {
  const list = v.list;
  const keep = list.scrollTop;
  list.innerHTML = "";
  if (v.err && !v.items) { list.append(empty(v.err, () => void fetchList(v))); return; }
  if (!v.items) { list.append(el("div", "cv-empty", `${icons.loader({ size: 16 })}`)); return; }
  if (!v.items.length) { list.append(empty(v.q ? t("'{q}' 이(가) 들어간 대화가 없어요.", { q: v.q.trim() }) : t("아직 대화가 없어요."))); return; }
  const now = Date.now();
  let last = "";
  let box = null;
  const k = v.sort === "created" ? "createdAt" : "lastAt";
  for (const it of v.items) {
    const b = dayBucket(it[k] || 0, now);
    if (b !== last) {
      last = b;
      const shut = v.shut.has(b);
      const h = el("button", "cv-sec" + (shut ? " shut" : ""), `${icons.caretRight({ size: 11 })}<span>${esc(t(BUCKET[b]))}</span><em>${v.items.filter((x) => dayBucket(x[k] || 0, now) === b).length}</em>`);
      h.type = "button";
      h.addEventListener("click", () => { if (v.shut.has(b)) v.shut.delete(b); else v.shut.add(b); paintList(v); });
      list.append(h);
      box = shut ? null : list;
    }
    if (box) box.append(row(v, it, now));
  }
  if (v.items.length < v.total) {
    const m = el("button", "cv-more"); m.type = "button"; m.textContent = t("{n}개 더 보기", { n: v.total - v.items.length });
    m.addEventListener("click", () => { m.disabled = true; void fetchList(v, true); });
    list.append(m);
  }
  list.scrollTop = keep;
}
function empty(text, retry) {
  const d = el("div", "cv-empty"); const s = el("span"); s.textContent = text; d.append(s);
  if (retry) d.append(btn(t("다시 시도"), "small", retry));
  return d;
}
const mark = (s, q) => hitParts(s, q).map((p) => (p.hit ? `<mark>${esc(p.text)}</mark>` : esc(p.text))).join("");

function row(v, it, now) {
  const open = v.open.has(it.sid);
  const d = el("div", "cv-row" + (open ? " open" : ""));
  const live = it.state === "working" ? `<i class="conv-dot working"></i>` : it.state === "waiting" ? `<i class="conv-dot attention"></i>` : it.owner === "terminal" ? `<span class="cv-tag">${esc(t("터미널"))}</span>` : "";
  const h = el("button", "cv-row-h", `<span class="cv-ic">${agentMarkHtml(it.agent, { size: 15 }) || icons.chat({ size: 15 })}</span>`
    + `<span class="cv-main"><span class="cv-t">${mark(it.title || it.first || t("새 대화"), v.q)}</span>`
    + `<span class="cv-sub">${esc(it.folder || it.dir || "")}${it.branch ? ` · ${esc(it.branch)}` : ""}${it.msgs ? ` · ${esc(t("말 {n}개", { n: it.msgs }))}` : ""}</span>`
    + (it.snippet ? `<span class="cv-snip"><b>${esc(it.snippet.role === "user" ? t("나") : agentDisplayName(it.agent) || it.agent)}</b> ${mark(it.snippet.text, v.q)}${it.hits > 1 ? `<em>${esc(t("{n}곳", { n: it.hits }))}</em>` : ""}</span>` : "")
    + `</span><span class="cv-r">${live}<span class="cv-time">${esc(fmtAgo(it.lastAt, now))}</span></span>`);
  h.type = "button"; h.setAttribute("aria-expanded", String(open));
  h.addEventListener("click", (e) => { if (e.detail === 2) { void openSession(v, it); return; } if (open) v.open.delete(it.sid); else v.open.add(it.sid); paintList(v); v.list.querySelector(`[data-sid="${CSS.escape(it.sid)}"] .cv-row-h`)?.focus({ preventScroll: true }); });
  d.dataset.sid = it.sid;
  d.append(h);
  if (!open) return d;
  const body = el("div", "cv-body");
  const part = (label, text) => { if (text) body.insertAdjacentHTML("beforeend", `<div class="cv-part"><label>${esc(label)}</label><p>${mark(text, v.q)}</p></div>`); };
  part(t("처음 한 말"), it.first);
  if (it.last && it.last !== it.first) part(t("마지막으로 한 말"), it.last);
  body.insertAdjacentHTML("beforeend", `<div class="cv-path">${esc(it.dir || "")}</div>`);
  const acts = el("div", "cv-acts");
  const b1 = btn(t("채팅으로 열기"), "small primary", () => void openSession(v, it));
  if (!it.openable) { b1.disabled = true; b1.title = t("작업 폴더가 없거나 홈 밖이라 열 수 없어요"); }
  const b2 = btn(t("다른 에이전트로 이어가기"), "small", async () => openHandoff({ host: v.ws.hostDeviceId ?? null, caps: await caps(v.ws.hostDeviceId ?? null).catch(() => null), src: { id: it.id, agent: it.agent, title: it.title || it.first, cwd: it.cwd }, cwd: it.cwd || v.ws.localPath || "", open: (id, title, cwd) => openThreadAt(v, cwd, id, title) }));
  const b3 = btn(t("세션 ID 복사"), "small", () => { navigator.clipboard?.writeText(it.sid).then(() => toast(t("복사했어요"))).catch(() => {}); });
  acts.append(b1, ...(it.openable ? [b2] : []), b3);
  body.append(acts);
  d.append(body);
  return d;
}

/** 그 폴더의 워크스페이스로 가서 대화를 연다. 워크스페이스가 없으면 지금 워크스페이스의 탭으로. */
function openThreadAt(v, cwd, id, title) {
  const host = v.ws.hostDeviceId ?? null;
  const target = cwd === (v.ws.localPath || "") ? v.ws : (state.workspaces || []).find((w) => (w.hostDeviceId ?? null) === host && (w.localPath || "") === cwd) || v.ws;
  const go = () => import("./workspace-view.js").then((m) => m.openConvTab(id, title || "")).catch(() => {});
  if (target.id === state.activeWsId && state.view === "workspace") { void go(); return; }
  S.setActive(target.id, { allowTask: true });
  setTimeout(go, 160);
}
async function openSession(v, it) {
  if (!it.openable || v.opening) return;
  v.opening = true;
  try {
    // 터미널이 지금 쓰는 대화는 열람만 된다(소유자는 항상 1명) — 열면 채팅이 "터미널에서 사용 중"을 말하고 가져오기를 낸다.
    const r = await call("conv.open", { threadId: it.id, cwd: it.cwd, agent: it.agent, limit: 1 }, v.ws.hostDeviceId ?? null);
    openThreadAt(v, it.cwd, (r.thread && r.thread.id) || it.id, (r.thread && r.thread.title) || it.title);
  } catch (e) { toast(convErrorText(e.code)); } finally { v.opening = false; }
}

/** 다른 에이전트로 이어가기(Orca AgentSessionContinuationDialog). o = { host, caps, src, cwd, open(id,title,cwd) } */
export function openHandoff(o) {
  const list = ((o.caps && o.caps.agents) || []).filter((a) => a.available);
  const others = list.filter((a) => a.id !== o.src.agent);
  let agent = (others[0] || list[0] || {}).id || "";
  let mode = "focused";
  const d = openDialog({ title: t("다른 에이전트로 이어가기"), wide: true });
  const src = el("div", "ho-src", `${agentMarkHtml(o.src.agent, { size: 15 }) || ""}<span><b>${esc(o.src.title || t("지금 대화"))}</b><em>${esc(t("원래 에이전트: {a}", { a: agentDisplayName(o.src.agent) || o.src.agent }))}</em></span>`);
  const lab = (s) => { const l = el("label", "gd-label"); l.textContent = s; return l; };
  const picks = el("div", "ho-agents");
  const draw = () => {
    picks.innerHTML = "";
    for (const a of list) {
      const b = el("button", "ho-agent" + (a.id === agent ? " on" : ""), `${agentMarkHtml(a.id, { size: 15 }) || icons.bot({ size: 15 })}<span>${esc(agentDisplayName(a.id) || a.label)}</span>`);
      b.type = "button"; b.setAttribute("aria-pressed", String(a.id === agent));
      b.addEventListener("click", () => { agent = a.id; draw(); });
      picks.append(b);
    }
    if (!list.length) picks.innerHTML = `<span class="gd-err">${esc(t("이 PC 에서 쓸 수 있는 에이전트가 없어요."))}</span>`;
    hint.textContent = mode === "full" ? t("새 에이전트가 원본 기록 전체를 읽고 시작합니다. 오래 걸리고 사용량을 많이 쓸 수 있어요.") : t("최근 대화와 지금 작업 폴더를 보고 시작하고, 필요할 때만 원본 기록을 읽습니다.");
  };
  const sel = el("select", "cv-sel wide");
  for (const [v, n] of [["focused", t("요점만 넘기기 (권장)")], ["full", t("기록 전체 읽히기")]]) { const op = el("option"); op.value = v; op.textContent = n; sel.append(op); }
  const hint = el("p", "ho-hint");
  sel.addEventListener("change", () => { mode = sel.value; draw(); });
  const extra = el("textarea", "tk-input gd-prompt"); extra.rows = 3; extra.placeholder = t("덧붙일 말 (선택)");
  const err = el("div", "gd-err");
  const clientId = newClientId();
  const go = btn(t("새 대화로 이어가기"), "primary", async () => {
    if (!agent || go.disabled) return;
    go.disabled = true; go.textContent = t("시작하는 중…"); err.textContent = "";
    try {
      const r = await call("conv.handoff", { threadId: o.src.id, srcAgent: o.src.agent, srcCwd: o.src.cwd, cwd: o.cwd, agent, mode, text: extra.value, clientId }, o.host);
      d.close();
      o.open(r.thread.id, r.thread.title || "", o.cwd);
    } catch (e) { err.textContent = convErrorText(e.code); go.disabled = false; go.textContent = t("새 대화로 이어가기"); }
  });
  d.body.append(src, lab(t("이어갈 에이전트")), picks, lab(t("넘길 내용")), sel, hint, extra, el("div", "ho-hint", `${esc(t("시작 폴더:"))} <code>${esc(o.cwd || "~")}</code>`), err);
  d.foot.append(btn(t("취소"), "", d.close), go);
  draw();
  go.focus();
}
