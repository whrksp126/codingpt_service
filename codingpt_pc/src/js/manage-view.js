// manage-view.js — 설정의 새 화면들(묶음 F): AI 계정 · 사용 통계 · 정리·디스크 · 터미널 자원 · 시작 안내 · 저장소.
//  정본은 그 PC 의 데몬(manage.js). 여기는 그리기만 하고 판정은 manage-model.js 한 벌.
import { state } from "./state.js";
import * as S from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import { el, esc, btn, ask, askText, openDialog, toast } from "./git-dialogs.js";
import { taskRpc, hostHasManage, hostHasStart, agentsRemote, isLocalHostId } from "./tasks-api.js";
import { errText } from "./text/tasks.js";
import { openRunTerminal } from "./tasks-view.js";
import { loadAgents } from "./agents-view.js";
import { permGranted } from "./login-gate.js";
import { refreshNotificationPermission } from "./notification-prefs.js";
import {
  AGENT_NAMES, fmtTokens, fmtCost, fmtKb, fmtPct, baseOf, relPath, heatCells, dayBars,
  WARN_TEXT, BLOCK_TEXT, CLEAN_FAIL, STORE_TEXT, warnCount, cleanRows, defaultPick, removePlan, GUIDE_STEPS, guideDone,
} from "./manage-model.js";
import { brandKeyOfTag, localModelShort } from "./local-llm-model.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);

const FAIL = { ACCOUNT_NOT_FOUND: "계정을 찾을 수 없어요", CLEAN_BUSY: "이미 정리하는 중이에요", USAGE_SCAN_FAILED: "사용 기록을 읽지 못했어요", CONFIRM_REQUIRED: "확인이 필요해요" };
const failText = (e) => (FAIL[e && e.code] ? t(FAIL[e.code]) : errText(e && e.code === "BAD_PARAMS" ? "START_UNSUPPORTED" : e && e.code));
const fail = (e) => toast(failText(e));

// ── 어느 PC 의 설정인가 ───────────────────────────────────────────────────────
let scope = null;
export function scopeHost() {
  const list = S.pcDevices();
  if (scope != null && list.some((d) => Number(d.id) === scope)) return scope;
  const mine = state.daemon && state.daemon.deviceId != null ? Number(state.daemon.deviceId) : null;
  return mine != null ? mine : (list[0] ? Number(list[0].id) : null);
}
/** PC 가 둘 이상일 때만 보이는 고르기 줄. 꺼진 PC 는 고를 수 있지만 안내만 보인다. */
export function hostBar(box, redraw) {
  const list = S.pcDevices();
  if (list.length < 2) return;
  const h = scopeHost();
  const bar = el("div", "mg-host");
  bar.append(el("span", "mg-host-l", esc(t("설정할 PC"))));
  const seg = el("div", "mg-seg");
  for (const d of list) {
    const b = el("button", Number(d.id) === h ? "on" : "", `<i class="mg-dot${d.online === false ? "" : " on"}"></i>${esc(d.name || "PC")}`);
    b.type = "button";
    b.addEventListener("click", () => { scope = Number(d.id); redraw(); });
    seg.append(b);
  }
  bar.append(seg);
  box.append(bar);
}
/** 그 PC 가 이 화면을 쓸 수 있나 — 못 쓰면 이유를 그리고 true. */
function blocked(box) {
  const h = scopeHost();
  const d = S.pcDevices().find((x) => Number(x.id) === h);
  const why = h == null ? t("로그인하면 쓸 수 있어요") : d && d.online === false && !isLocalHostId(state, h) ? t("이 PC 가 꺼져 있어요") : hostHasManage(h) === false ? t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요") : null;
  if (why) box.append(el("div", "mg-empty", esc(why)));
  return !!why;
}
/** 화면 틀 — 다시 그리기·늦은 응답 버리기를 한 곳에서. draw(body, alive) */
export function mount(root, draw, host = true) {
  let gen = 0;
  const redraw = () => {
    const my = ++gen;
    root.innerHTML = "";
    if (host) hostBar(root, redraw);
    const body = el("div", "mg-body");
    root.append(body);
    if (host && blocked(body)) return;
    draw(body, () => my === gen && root.isConnected, redraw);
  };
  redraw();
}
const loading = (b, s) => { b.innerHTML = `<div class="mg-empty">${esc(s || t("불러오는 중…"))}</div>`; };
const errorBox = (b, e, again) => { b.innerHTML = ""; const d = el("div", "mg-empty", esc(failText(e))); d.append(btn(t("다시 시도"), "small", again)); b.append(d); };
const title = (s) => el("div", "sm-section-title", esc(s));
// 사용 통계 행의 마크 — 로컬(agent 'local')은 **실제 모델 회사 로고**(qwen 등), 모르는 회사는 올라마 마크.
const usageLogo = (x, n = 13) => (x.agent === "local" ? logo(brandKeyOfTag(String(x.model || "").replace(/^local:/, "")) || "local", n) : logo(x.agent, n));
const logo = (a, n = 17) => agentMarkHtml(a, { size: n }) || `<span class="ag-mono">${esc((AGENT_NAMES[a] || a || "?")[0])}</span>`;

// ── AI 계정 ───────────────────────────────────────────────────────────────────
export function renderAccounts(root) {
  mount(root, async (body, alive, redraw) => {
    loading(body);
    const h = scopeHost();
    let r;
    try { r = await taskRpc("task.acct.list", {}, h); } catch (e) { if (alive()) errorBox(body, e, redraw); return; }
    if (!alive()) return;
    body.innerHTML = "";
    const act = async (m, p) => { try { const x = await taskRpc(m, p, h); redraw(); return x; } catch (e) { fail(e); return null; } };
    for (const g of r.agents) {
      body.append(title(g.name));
      const card = el("div", "sm-card2");
      if (!g.installed) { card.append(el("div", "sett-hint", esc(t("이 PC 에 설치돼 있지 않아요")))); body.append(card); continue; }
      for (const a of g.accounts) {
        const row = el("div", "sett-row mg-acct" + (a.selected ? " on" : ""));
        const name = a.builtin ? t("기본 계정") : a.label;
        const st = a.login === "in" ? [a.who, a.plan].filter(Boolean).join(" · ") || t("로그인됨") : a.login === "out" ? t("로그인이 필요해요") : t("로그인 상태를 알 수 없어요");
        row.innerHTML = `<span class="mg-radio${a.selected ? " on" : ""}" role="radio" aria-checked="${a.selected}" tabindex="0" aria-label="${esc(name)}"></span><span class="sett-copy"><span class="sett-label">${esc(name)}</span><span class="sett-desc">${esc(st)}</span></span>`;
        const pick = () => {
          if (a.selected) return;
          void act("task.acct.select", { agent: g.agent, id: a.id }).then((x) => { if (x) toast(t("새로 시작하는 {agent} 부터 이 계정을 써요", { agent: g.name })); });
        };
        if (g.switchable) { row.querySelector(".mg-radio").addEventListener("click", pick); row.querySelector(".sett-copy").addEventListener("click", pick); row.querySelector(".mg-radio").addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); pick(); } }); }
        const right = el("span", "mg-acts");
        if (a.login !== "in") right.append(btn(t("로그인"), "small", () => login(h, g, a)));
        if (!a.builtin) {
          right.append(btn(t("이름"), "small ghost", async () => { const v = await askText({ title: t("계정 이름"), value: a.label, ok: t("저장") }); if (v) void act("task.acct.rename", { agent: g.agent, id: a.id, label: v }); }),
            btn(t("지우기"), "small ghost", async () => {
              if (!(await ask({ title: "이 계정을 이 PC 에서 지울까요?", text: "{agent} 에서 로그아웃하고 계정 폴더를 지워요. 대화 기록은 남아요. 이 계정만의 설정 파일과 MCP 서버는 함께 지워져요.", ok: "지우기" }, { vars: { agent: g.name } }))) return;
              const x = await act("task.acct.remove", { agent: g.agent, id: a.id, confirm: true });
              if (x && x.loggedOut === false) toast(t("계정 폴더는 지웠지만 로그아웃은 확인하지 못했어요"));
            }));
        }
        row.append(right);
        card.append(row);
      }
      const add = el("div", "sett-row");
      add.append(btn(t("계정 더하기"), "small", async () => {
        const v = await askText({ title: t("{agent} 계정 더하기", { agent: g.name }), label: t("구분할 이름(회사, 개인 …)"), ok: t("더하고 로그인") });
        if (!v) return;
        try { const x = await taskRpc("task.acct.add", { agent: g.agent, label: v }, h); redraw(); await login(h, g, { id: x.id }); } catch (e) { fail(e); }
      }));
      if (g.switchable) card.append(add);
      if (g.ownEnv) card.append(el("div", "sett-hint", esc(t("이 PC 에 계정 폴더가 환경 변수로 정해져 있어 그 값이 먼저예요."))));
      if (!g.switchable) card.append(el("div", "sett-hint", esc(t("계정 전환은 macOS·Linux 에서 쓸 수 있어요."))));
      body.append(card);
    }
    body.append(el("div", "sm-section-note", esc(t("로그인은 그 PC 의 터미널에서 에이전트가 직접 해요. CodingPT 는 토큰을 읽거나 옮기지 않아요. 대화 기록·설정·스킬은 모든 계정이 같이 쓰고, 이미 돌고 있는 에이전트는 시작할 때의 계정을 그대로 써요."))));
    const ref = btn(t("상태 새로고침"), "small ghost", async () => { try { await taskRpc("task.acct.list", { refresh: true }, h); redraw(); } catch (e) { fail(e); } });
    body.append(ref);
  });
}
async function login(h, g, a) {
  const ws = S.workspacesForDevice(h).find((w) => w.id === state.activeWsId) || S.workspacesForDevice(h)[0];
  if (!ws) { toast(t("먼저 그 PC 에 워크스페이스를 하나 여세요")); return; }
  try {
    const r = await taskRpc("task.acct.login", { agent: g.agent, id: a.id, cwd: ws.localPath || "", device: !isLocalHostId(state, h) }, h);
    S.setView("workspace");
    await openRunTerminal(ws.id, r && r.tid, {});
  } catch (e) { fail(e); }
}

// ── 사용 통계 ─────────────────────────────────────────────────────────────────
let usageDays = 30;
export function renderUsage(root) {
  mount(root, async (body, alive, redraw) => {
    loading(body, t("이 PC 의 대화 기록에서 토큰 수를 세는 중…"));
    const h = scopeHost();
    let r;
    for (let i = 0; i < 60; i += 1) {
      try { r = await taskRpc("task.usage.stats", { days: usageDays }, h); } catch (e) { if (alive()) errorBox(body, e, redraw); return; }
      if (!alive()) return;
      if (r.totals) break;
      await new Promise((ok) => setTimeout(ok, 2500));
      if (!alive()) return;
    }
    if (!r || !r.totals) { errorBox(body, { code: "USAGE_SCAN_FAILED" }, redraw); return; }
    body.innerHTML = "";
    const bar = el("div", "mg-bar");
    const seg = el("div", "mg-seg");
    for (const [d, l] of [[7, "7일"], [30, "30일"], [90, "90일"], [0, "전체"]]) {
      const b = el("button", d === usageDays ? "on" : "", esc(t(l))); b.type = "button";
      b.addEventListener("click", () => { usageDays = d; redraw(); }); seg.append(b);
    }
    bar.append(seg, el("span", "mg-grow"), el("span", "mg-dim", esc(r.state === "scanning" ? t("새로 세는 중…") : t("{t} 기준", { t: new Date(r.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }))),
      btn(t("새로고침"), "small ghost", async () => { try { await taskRpc("task.usage.stats", { days: usageDays, refresh: true }, h); } catch (e) { fail(e); } redraw(); }));
    body.append(bar);
    const T = r.totals;
    if (!T.total) { body.append(el("div", "mg-empty", esc(t("이 기간에 쓴 기록이 없어요")))); return; }
    const stat = (l, v, s) => `<div class="mg-stat"><span>${esc(l)}</span><b>${esc(v)}</b>${s ? `<small>${esc(s)}</small>` : ""}</div>`;
    body.append(el("div", "mg-stats", stat(t("전체 토큰"), fmtTokens(T.total), t("응답 {n}번", { n: T.turns.toLocaleString() })) +
      stat(t("API 로 썼다면"), fmtCost(T.cost), T.unpriced ? t("단가를 모르는 {n} 제외", { n: fmtTokens(T.unpriced) }) : t("추정치 · 구독 요금과 달라요")) +
      stat(t("쓴 날"), t("{n}일", { n: r.activeDays }), r.streak > 1 ? t("{n}일째 이어서", { n: r.streak }) : "") +
      stat(t("캐시 재사용"), fmtPct(r.cacheRate), t("대화 {n}개", { n: r.sessionCount.toLocaleString() }))));
    // 하루 막대
    body.append(title(t("하루 사용량")));
    const days = dayBars(r.daily, usageDays, Date.now());
    const max = days.reduce((m, d) => Math.max(m, d.total), 1);
    const agents = r.agents.map((a) => a.agent);
    body.append(el("div", "mg-chart", days.map((d) => `<div class="mg-col" title="${esc(`${d.day} · ${fmtTokens(d.total)}${d.cost ? " · " + fmtCost(d.cost) : ""}`)}">${agents.map((a) => { const v = (d.by && d.by[a]) || 0; return v ? `<i class="mg-b ${esc(a)}" style="height:${Math.max(1, (v / max) * 100).toFixed(1)}%"></i>` : ""; }).join("")}</div>`).join("")));
    body.append(el("div", "mg-axis", `<span>${esc(days[0] ? days[0].day : "")}</span><span>${esc(days.length ? days[days.length - 1].day : "")}</span>`));
    body.append(el("div", "mg-legend", agents.map((a) => `<span><i class="mg-b ${esc(a)}"></i>${esc(AGENT_NAMES[a] || a)}</span>`).join("")));
    // 잔디
    const weeks = usageDays === 7 ? 4 : usageDays === 30 ? 6 : usageDays === 90 ? 14 : 26;
    body.append(title(t("날마다")));
    body.append(el("div", "mg-heat", heatCells(r.daily, weeks, Date.now()).map((c) => `<i class="l${c.lv}" title="${esc(`${c.day} · ${fmtTokens(c.total)}`)}"></i>`).join("")));
    // 구성
    body.append(title(t("토큰 구성")));
    const mix = [["새 입력", T.input], ["출력", T.output], ["캐시 읽기", T.cacheRead], ["캐시 쓰기", T.cacheWrite]];
    body.append(el("div", "sm-card2", mix.map(([l, v]) => `<div class="mg-mix"><span>${esc(t(l))}</span><i><u style="width:${((v / T.total) * 100).toFixed(1)}%"></u></i><b>${fmtTokens(v)}</b></div>`).join("")));
    const table = (head, rows) => { const c = el("div", "mg-table"); c.innerHTML = `<div class="mg-tr h">${head.map((x) => `<span>${esc(t(x))}</span>`).join("")}</div>` + rows.map((x) => `<div class="mg-tr">${x.map((y) => `<span title="${esc(y.title || "")}">${y.html || esc(y)}</span>`).join("")}</div>`).join(""); return c; };
    const cost = (x) => (x.cost ? fmtCost(x.cost) : "—");
    body.append(title(t("모델")), table(["모델", "토큰", "응답", "API 환산"], r.models.map((x) => [{ html: `${usageLogo(x)} ${esc(x.agent === "local" ? localModelShort(x.model) : (x.model || t("알 수 없음")))}` }, fmtTokens(x.total), x.turns.toLocaleString(), cost(x)])));
    body.append(title(t("폴더")), table(["폴더", "토큰", "응답", "API 환산"], r.projects.map((x) => [{ html: esc(x.path ? baseOf(x.path) : t("알 수 없음")), title: relPath(x.path, r.home) }, fmtTokens(x.total), x.turns.toLocaleString(), cost(x)])));
    body.append(title(t("최근 대화")), table(["대화", "모델", "토큰", "마지막"], r.sessions.map((x) => [{ html: `${usageLogo(x)} ${esc(baseOf(x.path) || x.id.slice(0, 8))}`, title: relPath(x.path, r.home) }, x.model || "—", fmtTokens(x.total), new Date(x.at).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })])));
    body.append(el("div", "sm-section-note", esc(t("이 PC 에 있는 Claude · Codex 대화 기록의 숫자만 세요. 대화 내용은 보내지 않아요."))));
  });
}

// ── 정리·디스크 ───────────────────────────────────────────────────────────────
const cv = { q: "", filter: "all", sort: "size", picked: null, host: null };
export function renderCleanup(root) {
  let poll = null;
  mount(root, async (body, alive, redraw) => {
    clearTimeout(poll);
    const h = scopeHost();
    if (cv.host !== h) { cv.host = h; cv.picked = null; }
    loading(body, t("작업 폴더를 살펴보는 중…"));
    let r = null;
    const repos = S.workspacesForDevice(h).map((w) => w.localPath).filter(Boolean);
    const read = async (refresh) => { r = await taskRpc("task.clean.scan", { repos, refresh: !!refresh }, h); if (!cv.picked) cv.picked = new Set(defaultPick(r.rows)); };
    try { await read(); } catch (e) { if (alive()) errorBox(body, e, redraw); return; }
    if (!alive()) return;
    const paint = () => {
      if (!alive()) return;
      const keep = document.activeElement && document.activeElement.classList.contains("mg-q");
      body.innerHTML = "";
      const plan = removePlan(r.rows, [...cv.picked]);
      const bar = el("div", "mg-bar");
      const q = el("input", "tk-input mg-q"); q.placeholder = t("이름·저장소·브랜치 찾기"); q.value = cv.q;
      q.addEventListener("input", () => { cv.q = q.value; if (!q.isComposing) paint(); });
      const sel = el("select", "tk-input mg-sel", [["all", "모두"], ["ready", "지워도 안전"], ["review", "확인 필요"], ["blocked", "지울 수 없음"]].map(([v, l]) => `<option value="${v}"${cv.filter === v ? " selected" : ""}>${esc(t(l))}</option>`).join(""));
      sel.addEventListener("change", () => { cv.filter = sel.value; paint(); });
      const sort = el("select", "tk-input mg-sel", [["size", "큰 것부터"], ["old", "오래된 것부터"], ["name", "이름순"]].map(([v, l]) => `<option value="${v}"${cv.sort === v ? " selected" : ""}>${esc(t(l))}</option>`).join(""));
      sort.addEventListener("change", () => { cv.sort = sort.value; paint(); });
      bar.append(q, sel, sort, btn(t("다시 훑기"), "small ghost", async () => { loading(body, t("작업 폴더를 살펴보는 중…")); try { await read(true); } catch (e) { fail(e); } paint(); tick(); }));
      body.append(bar);
      const stat = (l, v, s) => `<div class="mg-stat"><span>${esc(l)}</span><b>${esc(v)}</b>${s ? `<small>${esc(s)}</small>` : ""}</div>`;
      body.append(el("div", "mg-stats", stat(t("작업 폴더"), String(r.rows.length), fmtKb(r.total) + (r.sizing ? ` · ${t("크기 재는 중")}` : "")) +
        stat(t("지워도 안전"), String(r.rows.filter((x) => x.tier === "ready").length), fmtKb(r.rows.filter((x) => x.tier === "ready").reduce((a, b) => a + (b.kb || 0), 0))) +
        (r.disk ? stat(t("남은 디스크"), fmtKb(r.disk.freeKb), t("전체 {n}", { n: fmtKb(r.disk.totalKb) })) : "")));
      const rows = cleanRows(r.rows, cv);
      if (!rows.length) body.append(el("div", "mg-empty", esc(r.rows.length ? t("맞는 작업 폴더가 없어요") : t("정리할 작업 폴더가 없어요"))));
      const list = el("div", "mg-list");
      for (const x of rows) {
        const on = cv.picked.has(x.key) && x.tier !== "blocked";
        const row = el("label", "mg-item " + x.tier);
        const tags = [...x.blockers.map((b) => `<em class="bad">${esc(t(BLOCK_TEXT[b] || b))}</em>`), ...x.warns.map((w) => `<em${w === "dirty" || w === "unpushed" ? ' class="warn"' : ""}>${esc(t(WARN_TEXT[w] || w, { n: warnCount(x, w) }))}</em>`)];
        if (x.tier === "ready") tags.push(`<em>${esc(t("깨끗함 · {n}일 안 씀", { n: x.idleDays }))}</em>`);
        row.innerHTML = `<input type="checkbox"${on ? " checked" : ""}${x.tier === "blocked" ? " disabled" : ""}><span class="mg-it"><b>${esc(x.title)}</b><small>${esc([x.repo, x.branch, x.kind === "linked" ? t("직접 만든 작업 폴더") : x.kind === "orphan" ? t("기록이 없는 작업 폴더") : null].filter(Boolean).join(" · "))}</small><span class="mg-tags">${tags.join("")}</span></span><span class="mg-size" title="${esc((x.parts || []).map((p) => `${p.name} ${fmtKb(p.kb)}`).join("\n"))}">${esc(x.sized ? fmtKb(x.kb) : "…")}</span>`;
        row.querySelector("input").addEventListener("change", (e) => { if (e.target.checked) cv.picked.add(x.key); else cv.picked.delete(x.key); paint(); });
        list.append(row);
      }
      body.append(list);
      if (r.rows.length) {
        const foot = el("div", "mg-foot");
        foot.append(el("span", "mg-dim", esc(t("{n}개 고름 · {s}", { n: plan.picked.length, s: fmtKb(plan.kb) }))), el("span", "mg-grow"),
          btn(t("안전한 것만 고르기"), "small ghost", () => { cv.picked = new Set(defaultPick(r.rows)); paint(); }), btn(t("모두 해제"), "small ghost", () => { cv.picked = new Set(); paint(); }));
        const del = btn(t("{n}개 지우기…", { n: plan.picked.length }), "small danger", () => confirmRemove(h, plan, redraw)); del.disabled = !plan.picked.length;
        foot.append(del); body.append(foot);
      }
      body.append(title(t("CodingPT 가 쓰는 공간")));
      const sc = el("div", "sm-card2");
      for (const s of r.stores) {
        const [l, d] = STORE_TEXT[s.id] || [s.id, ""];
        const row = el("div", "sett-row", `<span class="sett-copy"><span class="sett-label">${esc(t(l))} · ${esc(s.kb == null ? "…" : fmtKb(s.kb))}</span><span class="sett-desc">${esc(t(d))}</span></span>`);
        if (s.clear) row.append(btn(t("비우기"), "small", async () => {
          if (!(await ask({ title: "{name} 을(를) 비울까요?", text: "{files}\n\n{desc} 되돌릴 수 없어요.", ok: "비우기" }, { vars: { name: t(l), desc: t(d), files: s.names.map((n) => "~/.codingpt/" + n).join("\n") } }))) return;
          try { await taskRpc("task.clean.store", { id: s.id, confirm: true }, h); await read(true); } catch (e) { fail(e); } paint(); tick();
        }));
        sc.append(row);
      }
      body.append(sc);
      if (keep) { const n = body.querySelector(".mg-q"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
    };
    const tick = () => { clearTimeout(poll); if (!alive() || !(r.sizing || r.stores.some((s) => s.kb == null))) return; poll = setTimeout(async () => { if (!alive()) return; try { await read(); } catch (_) { /* 다음에 */ } paint(); tick(); }, 3000); };
    paint(); tick();
  });
}
/** 확인 — 무엇이 지워지는지 하나하나. 잃을 수 있는 것이 있으면 따로 체크해야 눌린다. */
function confirmRemove(h, plan, after) {
  const d = openDialog({ title: t("작업 폴더 {n}개를 지울까요?", { n: plan.picked.length }), wide: true });
  const li = (x) => `<li><b>${esc(x.title)}</b> <small>~/${esc(x.path)} · ${esc(fmtKb(x.kb))}${x.kind === "task" && x.branch ? " · " + esc(t("브랜치 {b} 도 지움", { b: x.branch })) : x.branch ? " · " + esc(t("브랜치 {b} 는 남김", { b: x.branch })) : ""}</small>${x.needsForce ? `<em>${esc(x.warns.filter((w) => w === "dirty" || w === "unpushed").map((w) => t(WARN_TEXT[w], { n: warnCount(x, w) })).join(" · "))}</em>` : ""}</li>`;
  d.body.append(el("ul", "mg-plan", plan.picked.map(li).join("")));
  d.body.append(el("div", "gd-note", esc(t("폴더 안의 모든 파일이 지워져요(.env · node_modules 처럼 git 이 무시하는 파일 포함).") + (plan.terminals ? " " + t("열린 터미널 {n}개도 닫힐 수 있어요.", { n: plan.terminals }) : ""))));
  let chk = null;
  if (plan.risky.length) {
    const l = el("label", "tk-check mg-risk", `<input type="checkbox"> ${esc(t("저장 안 한 변경이나 푸시 안 한 커밋이 있는 {n}개도 지워요. 커밋과 변경은 저장소 안에 복구용으로 남지만 git 이 무시하는 파일은 남지 않아요.", { n: plan.risky.length }))}`);
    chk = l.querySelector("input"); d.body.append(l);
  }
  const ok = btn(t("지우기"), "danger solid", async () => {
    ok.disabled = true;
    let j;
    try { j = await taskRpc("task.clean.remove", { items: plan.items, confirm: true }, h); } catch (e) { fail(e); ok.disabled = false; return; }
    d.foot.innerHTML = ""; d.foot.append(btn(t("닫기"), "", d.close));
    const cur = el("div", "mg-empty"); d.body.innerHTML = ""; d.body.append(cur);
    for (;;) {
      let s;
      try { s = await taskRpc("task.clean.job", { jobId: j.jobId }, h); } catch (e) { cur.textContent = failText(e); return; }
      cur.textContent = s.state === "running" ? t("{a}/{n} 지우는 중 · {t}", { a: s.done + 1, n: s.total, t: s.current || "" }) + " — " + t("닫아도 계속돼요") : t("{n}개를 지웠어요", { n: s.results.filter((x) => x.ok).length });
      if (s.state !== "running") {
        const bad = s.results.filter((x) => !x.ok);
        if (bad.length) d.body.append(el("ul", "mg-plan", bad.map((x) => `<li><b>${esc(x.title)}</b> <em>${esc(CLEAN_FAIL[x.code] ? t(CLEAN_FAIL[x.code]) : x.message || t("지우지 못했어요"))}</em></li>`).join("")));
        const rec = s.results.filter((x) => x.ok && x.recovery);
        if (rec.length) d.body.append(el("div", "gd-note sel-text", esc(t("되살릴 때 쓰는 참조") + ": " + rec.map((x) => x.recovery).join(", "))));
        cv.picked = null; void S.loadWorkspaces().catch(() => {}); after();
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  });
  if (chk) { ok.disabled = true; chk.addEventListener("change", () => { ok.disabled = !chk.checked; }); }
  d.foot.append(btn(t("취소"), "", d.close), ok);
}

// ── 터미널 자원 ───────────────────────────────────────────────────────────────
export function renderResources(root) {
  mount(root, async (body, alive, redraw) => {
    loading(body);
    const h = scopeHost();
    const paint = async () => {
      let r;
      try { r = await taskRpc("task.res.list", {}, h); } catch (e) { if (alive()) errorBox(body, e, redraw); return; }
      if (!alive()) return;
      body.innerHTML = "";
      if (!r.supported) { body.append(el("div", "mg-empty", esc(t("이 PC 에서는 볼 수 없어요")))); return; }
      body.append(el("div", "mg-stats", `<div class="mg-stat"><span>${esc(t("터미널 메모리"))}</span><b>${fmtKb(r.totalKb)}</b><small>${esc(t("터미널 {n}개", { n: r.rows.length }))}</small></div><div class="mg-stat"><span>${esc(t("PC 메모리"))}</span><b>${fmtKb(r.memKb)}</b></div>${r.daemonKb ? `<div class="mg-stat"><span>${esc(t("CodingPT 백그라운드"))}</span><b>${fmtKb(r.daemonKb)}</b></div>` : ""}`));
      const list = el("div", "mg-list");
      const wss = S.workspacesForDevice(h);
      for (const x of r.rows) {
        const ws = wss.filter((w) => w.localPath != null && (x.cwd === w.localPath || String(x.cwd).startsWith(w.localPath + "/"))).sort((a, b) => b.localPath.length - a.localPath.length)[0];
        const row = el("button", "mg-item", `<span class="mg-it"><b>${esc(x.name || x.cmd)}</b><small>${esc([ws ? S.wsDisplayName(ws) : x.cwd, x.top || x.cmd, t("프로세스 {n}", { n: x.procs })].join(" · "))}</small></span><span class="mg-size">${fmtKb(x.kb)}<small>${x.cpu}%</small></span>`);
        row.type = "button";
        if (ws && x.tid != null) row.addEventListener("click", async () => { S.setView("workspace"); await openRunTerminal(ws.id, x.tid, { task: true }); }); else row.disabled = true;
        list.append(row);
      }
      body.append(list);
      setTimeout(() => { if (alive()) void paint(); }, 5000);
    };
    void paint();
  });
}

// ── 시작 안내 ─────────────────────────────────────────────────────────────────
const GUIDE = {
  agent: ["에이전트 연결하기", "Claude · Codex 같은 에이전트를 하나 이상 설치하고 연결해요", "agents"],
  notify: ["알림 허용하기", "일이 끝나거나 답이 필요할 때 알려 줘요", "notifications"],
  workspace: ["워크스페이스 열기", "일할 폴더를 하나 열어요", null],
  phone: ["휴대폰 연결하기", "밖에서도 같은 작업을 이어가요", "mobile"],
  task: ["첫 작업 맡기기", "전용 작업 폴더에서 에이전트에게 일을 시켜요", "@task"],
  setup: ["셋업 스크립트 적기", "새 작업 폴더가 바로 돌아가게 준비 명령을 적어요", "@repo"],
  git: ["GitHub 연결하기", "PR 과 체크를 앱 안에서 봐요", "@gh"],
  quick: ["빠른 명령 만들기", "자주 쓰는 명령을 한 번에 실행해요", "@repo"],
};
let guideCache = null;
export async function guideFacts() {
  const h = state.daemon && state.daemon.deviceId != null ? Number(state.daemon.deviceId) : null;
  const wss = h == null ? [] : S.workspacesForDevice(h);
  const f = { workspace: wss.length > 0, phone: (state.devices || []).some((d) => d && d.role === "controller") };
  const jobs = [
    loadAgents(false).then((r) => { f.agent = r.agents.some((a) => a.installed && a.wired); }),
    refreshNotificationPermission().then((p) => { f.notify = p === "granted" || (p === "unknown" && permGranted("notification")); }),
  ];
  if (h != null) {
    jobs.push(taskRpc("task.list", {}, h).then((r) => { f.task = !!(r && (r.tasks || r.items || []).length); }));
    const ws = wss.find((w) => w.id === state.activeWsId) || wss[0];
    if (ws) {
      jobs.push(taskRpc("git.gh.status", { cwd: ws.localPath || "" }, h).then((r) => { f.git = !!(r && (r.gh && r.gh.authenticated)); }));
      if (hostHasStart(h) !== false) {
        jobs.push(taskRpc("task.quick.list", { cwd: ws.localPath || "", all: true }, h).then((r) => { f.quick = !!(r && r.items && r.items.length); }));
        jobs.push(taskRpc("task.setup.get", { repo: ws.localPath || "" }, h).then((r) => { f.setup = !!(r && (r.script || r.shared)); }));
      }
    }
  }
  await Promise.allSettled(jobs);
  guideCache = guideDone(f);
  return guideCache;
}
export const guideLast = () => guideCache;
export function renderGuide(root, go) {
  mount(root, async (body, alive) => {
    const paint = (done) => {
      body.innerHTML = "";
      const n = done ? GUIDE_STEPS.filter((k) => done[k]).length : 0;
      body.append(el("div", "mg-guide-h", `<b>${esc(t("{a}/{n} 끝냈어요", { a: n, n: GUIDE_STEPS.length }))}</b><i><u style="width:${(n / GUIDE_STEPS.length) * 100}%"></u></i>`));
      for (const k of GUIDE_STEPS) {
        const [l, d, to] = GUIDE[k];
        const ok = done && done[k];
        const row = el("div", "mg-step" + (ok ? " done" : ""), `<span class="mg-check">${ok ? icons.check({ size: 13 }) : ""}</span><span class="sett-copy"><span class="sett-label">${esc(t(l))}</span><span class="sett-desc">${esc(t(d))}</span></span>`);
        if (!ok && done && k !== "git") row.append(btn(t("하기"), "small", () => go(to, k)));
        if (!ok && done && k === "git") row.append(el("code", "sel-text mg-dim", "gh auth login"));
        body.append(row);
      }
    };
    paint(guideCache);
    const d = await guideFacts();
    if (alive()) paint(d);
  }, false);
}

// ── 저장소(프로젝트) ──────────────────────────────────────────────────────────
export function renderRepo(root, ws) {
  mount(root, (body) => {
    const h = ws.hostDeviceId != null ? Number(ws.hostDeviceId) : scopeHost();
    const dev = S.pcDevices().find((d) => Number(d.id) === h);
    body.append(title(t("기본")));
    const c = el("div", "sm-card2", `<div class="sett-row"><span class="sett-label">${esc(t("이름"))}</span><span class="mg-acts"><span class="dim">${esc(S.wsDisplayName(ws))}</span></span></div><div class="sett-row"><span class="sett-label">${esc(t("폴더"))}</span><span class="dim sel-text">~/${esc(ws.localPath || "")}</span></div>${dev ? `<div class="sett-row"><span class="sett-label">PC</span><span class="dim">${esc(dev.name || "")}</span></div>` : ""}`);
    c.querySelector(".mg-acts").append(btn(t("바꾸기"), "small ghost", async () => { const v = await askText({ title: t("워크스페이스 이름"), value: S.wsDisplayName(ws), ok: t("저장") }); if (v) { S.renameWs(ws.id, v); renderRepo(root, ws); } }));
    body.append(c);
    body.append(title(t("일 시작")));
    const c2 = el("div", "sm-card2");
    const row = (l, d, b, fn) => { const r = el("div", "sett-row", `<span class="sett-copy"><span class="sett-label">${esc(t(l))}</span><span class="sett-desc">${esc(t(d))}</span></span>`); r.append(btn(t(b), "small", fn)); c2.append(r); };
    row("셋업 스크립트", "새 작업 폴더를 만든 뒤 에이전트보다 먼저 도는 명령이에요", "고치기", () => import("./setup-dialog.js").then((m) => m.openSetupDialog({ host: h, repo: ws.localPath || "", name: S.wsDisplayName(ws) })));
    row("빠른 명령", "이 저장소에서 자주 쓰는 명령과 프롬프트예요", "명령 추가", () => import("./quick-commands.js").then((m) => m.editQuick(ws, { action: "terminal-command" }, ws.localPath || "")));
    body.append(c2);
  }, false);
}
