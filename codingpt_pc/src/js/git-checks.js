// git-checks.js — 오른쪽 패널의 체크 탭(PR · 검사 · 리뷰 댓글). Orca 의 right-sidebar/checks-panel 을 따른다(MIT, stablyai/orca).
//  위에서 아래로: PR 머리(번호·상태·제목·행동) → 한눈 띠(실패/충돌 → 에이전트에게) → 검사 목록(펼치면 로그·주석) → 댓글(스레드·답글·해결·맡기기).
//  GitHub 에 쓰는 것(병합·닫기·답글·해결·다시 돌리기)은 전부 사용자가 누른 때만 한다.
import { api } from "./api.js";
import { icons } from "./icons.js";
import * as i18n from "./i18n/index.js";
import * as M from "./git-model.js";
import { renderMarkdown } from "./chat-md.js";
import { gitCall, gitOp, gitCancel } from "./git-api.js";
import { el, esc, ask, toast, sendToAgent, openDialog, btn } from "./git-dialogs.js";

const t = (s, v) => i18n.t(s, v || undefined);
let ui = null;   // { store, host }
let timer = null;

export function checksBadge(s) {
  const d = s.prData;
  if (!d || !d.pr || d.pr.state !== "open") return "";
  const c = M.checkCounts(d.checks);
  return c.failing || d.pr.mergeable === "CONFLICTING" ? "error" : c.pending ? "spin" : c.passing ? "cta" : "";
}
/** PR·검사를 한 번 묻는다. 겹치면 앞의 것을 기다린다. */
export function checksTick(s, done, force) {
  if (s.prLoading) return s.prLoading;
  if (!force && s.prAt && Date.now() - s.prAt < 8000) return Promise.resolve();
  s.prLoading = (async () => {
    try {
      const d = await gitCall(s.ctx, "git.repo.pr", {});
      s.prData = d; s.pr = d.pr || null; s.prErr = null;
    } catch (e) { s.prErr = e; if (s.pr === undefined) s.pr = null; }
    s.prAt = Date.now(); s.prLoading = null;
    done?.();
  })();
  if (force) done?.();
  return s.prLoading;
}
function schedule(s, env) {
  clearTimeout(timer);
  const ms = M.prPollMs(s.prData);
  if (!ms || s.prErr) return;
  timer = setTimeout(() => { if (ui && ui.store === s && ui.host.offsetParent !== null && !document.hidden) void checksTick(s, env.repaint, true); }, ms);
}
const ib = (icon, title, fn, cls) => { const b = el("button", "git-ib " + (cls || ""), icon); b.type = "button"; b.title = title; b.setAttribute("aria-label", title); b.addEventListener("click", (e) => { e.stopPropagation(); fn(e); }); return b; };
const DOT = { failing: "error", action: "warn", cancelled: "", pending: "spin", passing: "cta", neutral: "", skipped: "" };

export function renderChecks(host, s, env) {
  // 답글·PR 글을 쓰는 중이면 다시 그리지 않는다(입력이 날아간다).
  const a = document.activeElement;
  if (ui && ui.store === s && ui.host === host && host.contains(a) && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.type !== "checkbox") { schedule(s, env); return; }
  const old = host.querySelector(".gc-scroll"); const top = old ? old.scrollTop : 0;
  ui = { store: s, host };
  s.ck = s.ck || { open: new Map(), audience: "all", resolvedOpen: false, checksOpen: true, pick: null, queue: new Set(), reply: new Map(), add: "" };
  host.innerHTML = "";
  const sc = el("div", "gc-scroll"); host.append(sc);
  const d = s.prData;
  const empty = (title, text, ...btns) => { const x = el("div", "empty git-empty"); x.append(el("div", "empty-title", esc(title))); if (text) x.append(el("div", "empty-desc", esc(text))); x.append(...btns); sc.append(x); };
  const retry = () => btn(t("다시 확인"), "", () => void checksTick(s, env.repaint, true));
  if (!d && s.prErr) { empty(t(M.errorText(s.prErr)), s.prErr.code === "GH_NOT_AUTHED" ? "gh auth login" : s.prErr.code === "GH_MISSING" ? "brew install gh" : "", retry()); return; }
  if (!d) { empty(t("PR 상태를 확인하는 중…")); if (!s.prLoading) void checksTick(s, env.repaint, true); return; }
  if (s.prErr) sc.append(el("div", "git-card warn", `<div class="git-card-t">${esc(t("새로고침하지 못했습니다"))} — ${esc(t(M.errorText(s.prErr)))}</div>`));
  if (s.prForm && s.prForm.open) { prForm(sc, s, env); schedule(s, env); return; }
  if (!d.pr) {
    if (!d.branch) empty(t("브랜치가 아닌 커밋 위에 있습니다"), t("브랜치를 만들면 PR 을 열 수 있습니다"));
    else if (d.onBase) empty(t("기준 브랜치입니다"), t("기능 브랜치로 바꾸면 PR 을 열 수 있습니다"));
    else empty(t("아직 PR 이 없습니다"), t("{branch} 의 변경으로 PR 을 만들 수 있습니다", { branch: d.branch }), btn(t("PR 만들기"), "primary", () => { s.prForm = { open: true }; env.repaint(); }), retry());
    schedule(s, env);
    return;
  }
  header(sc, s, env); triage(sc, s, env); checks(sc, s, env); comments(sc, s, env);
  sc.scrollTop = top;
  schedule(s, env);
}
async function run(s, env, method, params, msg) {
  if (s.ckBusy) return null;
  s.ckBusy = true; env.repaint();
  try { const r = await gitOp(s.ctx, method, params); if (msg) toast(msg); return r || {}; } catch (e) { toast(t(M.errorText(e))); return null; } finally { s.ckBusy = false; void checksTick(s, env.repaint, true); void env.refresh(); }
}
// ── PR 머리 ───────────────────────────────────────────────────────────────────
function header(sc, s, env) {
  const d = s.prData; const pr = d.pr; const m = M.mergeState(d);
  const h = el("div", "gc-head");
  const stName = pr.state === "merged" ? t("병합됨") : pr.state === "closed" ? t("닫힘") : pr.isDraft ? t("초안") : t("열림");
  const l1 = el("div", "gc-l1", `${icons.gitBranch({ size: 15 })}`);
  const num = el("button", "gc-num"); num.textContent = `#${pr.number}`; num.title = t("GitHub 에서 열기"); num.addEventListener("click", () => api.openExternal(pr.url).catch(() => {}));
  l1.append(num, el("span", `gc-badge ${pr.state}${pr.isDraft ? " draft" : ""}`, esc(stName)), el("span", "git-grow"),
    ib(s.prLoading ? `<span class="git-spin">${icons.loader({ size: 13 })}</span>` : icons.refresh({ size: 13 }), t("새로고침"), () => void checksTick(s, env.repaint, true)),
    ib(icons.ellipsis({ size: 14 }), t("더 보기"), async (e) => { const { popMenu } = await import("./git-panel.js"); popMenu(e.target.closest("button"), [
      { label: t("GitHub 에서 열기"), run: () => api.openExternal(pr.url).catch(() => {}) }, { label: t("주소 복사"), run: () => navigator.clipboard.writeText(pr.url).then(() => toast(t("복사했습니다")), () => {}) }, null,
      { label: t("제목·설명 고치기…"), enabled: pr.state === "open", run: () => editPr(s, env) },
      { label: t("PR 닫기…"), danger: true, enabled: pr.state === "open" && !s.ckBusy, run: async () => { if (await ask(M.CONFIRM.pr_close, { vars: { n: pr.number } })) await run(s, env, "git.repo.pr.action", { action: "close", number: pr.number, confirm: true }, t("PR 을 닫았습니다")); } },
      ...(pr.state !== "open" ? [{ label: t("새 PR 만들기"), run: () => { s.prForm = { open: true }; env.repaint(); } }] : []),
    ]); }));
  h.append(l1, el("div", "gc-title", esc(pr.title)), el("div", "gc-meta", `${esc(pr.head || "")} → ${esc(pr.base || "")} · <i class="add">+${pr.additions}</i> <i class="del">−${pr.deletions}</i> · ${esc(t("파일 {n}개", { n: pr.changedFiles }))}${pr.updatedAt ? ` · ${esc(new Date(pr.updatedAt).toLocaleString())}` : ""}`));
  if (pr.body) { const x = el("details", "gc-desc", `<summary>${esc(t("설명"))}</summary>`); const b = el("div", "gc-md"); b.innerHTML = renderMarkdown(pr.body); x.append(b); links(b); h.append(x); }
  if (pr.reviewers && pr.reviewers.length) h.append(el("div", "gc-meta", esc(t("리뷰 요청: {names}", { names: pr.reviewers.join(", ") }))));
  if (m && pr.state === "open") {
    if (m.reasons.length) h.append(el("div", "gc-why", m.reasons.map((x) => `<span>${esc(t(x))}</span>`).join("")));
    const row = el("div", "gc-acts");
    if (m.kind === "ready") row.append(act(t(m.label), "primary", () => run(s, env, "git.repo.pr.action", { action: "ready", number: pr.number }, t("리뷰 준비 완료로 바꿨습니다"))));
    else {
      const main = act(t(m.label), "primary", () => void mergeDialog(s, env, m.kind)); main.disabled = !m.enabled || !!s.ckBusy; row.append(main);
    }
    function act(label, cls, fn) { const b = btn(label, cls + " small", fn); b.disabled = !!s.ckBusy; return b; }
    h.append(row);
  }
  sc.append(h);
}
function links(node) { node.querySelectorAll("a[data-href]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); const u = a.getAttribute("data-href"); if (/^https?:/.test(u)) api.openExternal(u).catch(() => {}); })); }
async function mergeDialog(s, env, kind) {
  const pr = s.prData.pr; const spec = kind === "auto" ? M.CONFIRM.pr_auto : M.CONFIRM.pr_merge; const v = { n: pr.number, base: pr.base };
  const d = openDialog({ title: t(spec.title, v) });
  d.body.append(el("div", "gd-text", esc(t(spec.text, v))));
  let method = "squash"; const list = el("div", "gd-targets");
  const draw = () => { list.innerHTML = ""; for (const [id, name, hint] of [["squash", t("하나로 합쳐서"), "squash"], ["merge", t("병합 커밋으로"), "merge"], ["rebase", t("리베이스로"), "rebase"]]) { const r = el("button", "gd-target" + (method === id ? " on" : ""), `${method === id ? icons.check({ size: 13 }) : "<span style=\"width:13px\"></span>"}<span class="gd-target-nm">${esc(name)}</span><span class="gd-target-st">${hint}</span>`); r.type = "button"; r.addEventListener("click", () => { method = id; draw(); }); list.append(r); } };
  draw(); d.body.append(list);
  const c = M.checkCounts(s.prData.checks);
  if (c.failing && kind !== "auto") d.body.append(el("div", "gd-err", esc(t("실패한 검사가 {n}개 있습니다", { n: c.failing }))));
  d.foot.append(btn(t("취소"), "", d.close), btn(t(spec.ok), "primary", () => { d.close(); void run(s, env, "git.repo.pr.action", { action: kind === "auto" ? "auto" : "merge", number: pr.number, method, confirm: true }, kind === "auto" ? t("준비되면 병합됩니다") : t("병합했습니다")); }));
}
function editPr(s, env) {
  const pr = s.prData.pr; const d = openDialog({ title: t("PR #{n} 고치기", { n: pr.number }), wide: true });
  const ti = el("input", "tk-input"); ti.value = pr.title; const bo = el("textarea", "tk-input gd-prompt"); bo.rows = 14; bo.value = pr.body || "";
  d.body.append(el("label", "gd-label", esc(t("제목"))), ti, el("label", "gd-label", esc(t("설명"))), bo);
  d.foot.append(btn(t("취소"), "", d.close), btn(t("저장"), "primary", () => { if (!ti.value.trim()) return; const p = { action: "update", number: pr.number, title: ti.value.trim(), body: bo.value }; d.close(); void run(s, env, "git.repo.pr.action", p, t("저장했습니다")); }));
}
// ── PR 만들기 ─────────────────────────────────────────────────────────────────
function prForm(sc, s, env) {
  const f = s.prForm; const d = s.prData; const st = s.st;
  const box = el("div", "gc-form");
  const last = st.lastCommit || {};
  if (f.title == null) f.title = (st.baseAhead === 1 ? last.subject : "") || "";
  if (f.body == null) f.body = st.baseAhead === 1 ? last.body || "" : "";
  if (f.base == null) f.base = M.shortBase(st.base).replace(/^[^/]+\//, "") || d.base || "main";
  const l1 = el("div", "gc-l1", `<b>${esc(t("PR 만들기"))}</b>`);
  const ai = ib(f.gen ? `<span class="git-spin">${icons.loader({ size: 14 })}</span>` : icons.zap({ size: 14 }), f.gen ? t("쓰는 중입니다. 누르면 멈춥니다") : t("AI 로 제목·설명 쓰기(오른쪽 클릭: 에이전트 고르기)"), async () => {
    if (f.gen) { void gitCancel(s.ctx, f.gen.opId); return; }
    f.gen = { opId: null }; f.err = null; env.repaint();
    try {
      const { genOpts } = await import("./git-panel.js");
      const r = await gitOp(s.ctx, "git.repo.generate", { kind: "pr", base: st.base || f.base, title: f.title, body: f.body, ...genOpts() }, { onOp: (id) => { f.gen = { opId: id }; } });
      f.title = r.title || f.title; f.body = r.body || f.body; f.draft = f.draft || r.draft;
    } catch (e) { if (e.code !== "CANCELLED") f.err = M.errorText(e); }
    f.gen = null; document.activeElement?.blur?.(); env.repaint();
  });
  ai.addEventListener("contextmenu", async (e) => { e.preventDefault(); (await import("./git-panel.js")).pickGenAgent(ai); });
  l1.append(el("span", "git-grow"), ai, ib(icons.x({ size: 14 }), t("닫기"), () => { s.prForm.open = false; env.repaint(); }));
  const ti = el("input", "tk-input"); ti.placeholder = t("제목"); ti.value = f.title; ti.addEventListener("input", () => { f.title = ti.value; sync(); });
  const bo = el("textarea", "tk-input"); bo.rows = 12; bo.placeholder = t("설명 (마크다운)"); bo.value = f.body; bo.addEventListener("input", () => { f.body = bo.value; });
  const ba = el("input", "tk-input"); ba.value = f.base; ba.spellcheck = false; ba.addEventListener("input", () => { f.base = ba.value.trim(); sync(); });
  const dr = el("label", "tk-check"); const ck = el("input"); ck.type = "checkbox"; ck.checked = !!f.draft; ck.addEventListener("change", () => { f.draft = ck.checked; }); dr.append(ck, document.createTextNode(" " + t("초안으로 만들기")));
  const c = M.countsOf(st);
  const warn = [];
  if (c.changes + c.staged) warn.push(t("커밋하지 않은 변경 {n}개는 들어가지 않습니다", { n: c.changes + c.staged }));
  if (st.behind > 0) warn.push(t("원격에 받지 않은 커밋이 있습니다. 먼저 동기화해 주세요"));
  if (!st.upstream || st.ahead > 0) warn.push(t("만들기 전에 이 브랜치를 올립니다"));
  const go = btn(f.busy ? t("만드는 중…") : t("PR 만들기"), "primary", async () => {
    f.busy = true; f.err = null; document.activeElement?.blur?.(); env.repaint();
    try {
      const r = await gitOp(s.ctx, "git.repo.pr.create", { title: f.title.trim(), body: f.body, base: f.base, draft: !!f.draft });
      s.prForm = null; toast(r.existed ? t("이미 있던 PR #{n} 을 열었습니다", { n: r.number }) : t("PR #{n} 을 만들었습니다", { n: r.number }), { label: t("GitHub 에서 열기"), run: () => api.openExternal(r.url).catch(() => {}) });
    } catch (e) { f.err = M.errorText(e); }
    f.busy = false;
    await checksTick(s, env.repaint, true); env.repaint(); void env.refresh();
  });
  const sync = () => { go.disabled = !!f.busy || !!f.gen || !f.title.trim() || !f.base; };
  sync();
  box.append(l1, ti, bo, el("label", "gd-label", esc(t("기준 브랜치"))), ba, dr);
  for (const w of warn) box.append(el("div", "gd-sub", esc(w)));
  if (f.err) box.append(el("div", "gd-err", esc(t(f.err))));
  box.append(go); sc.append(box);
}
// ── 한눈 띠 ───────────────────────────────────────────────────────────────────
function triage(sc, s) {
  const d = s.prData; if (d.pr.state !== "open") return;
  const c = M.checkCounts(d.checks);
  const strip = (cls, icon, title, text, b) => { const x = el("div", "gc-strip " + cls, `${icon}<div><b>${esc(title)}</b><small>${esc(text)}</small></div>`); if (b) x.append(b); sc.append(x); };
  const fix = (label, title, kind, extra) => btn(label, "small", () => void sendToAgent(s.ws, { title, load: async () => (await gitCall(s.ctx, "git.repo.agentText", { kind, number: d.pr.number, ...(extra || {}) })).text }));
  if (d.pr.mergeable === "CONFLICTING") strip("err", icons.info({ size: 15 }), t("충돌이 이 PR 을 막고 있습니다"), t("기준 브랜치를 가져와 충돌을 풀어야 병합할 수 있습니다"), fix(t("맡기기"), t("PR 충돌을 에이전트에게 맡기기"), "conflicts"));
  if (c.failing) strip("err", icons.x({ size: 15 }), t("실패한 검사 {n}개", { n: c.failing }), t("로그를 보거나 에이전트에게 고치기를 맡기세요"), fix(t("맡기기"), t("실패한 검사를 에이전트에게 맡기기"), "checks"));
  else if (c.pending) strip("", `<span class="git-spin">${icons.loader({ size: 15 })}</span>`, t("진행 중인 검사 {n}개", { n: c.pending }), t("이 화면을 열어 두면 알아서 새로고침합니다"));
  else if (c.cancelled) strip("", icons.info({ size: 15 }), t("취소된 검사 {n}개", { n: c.cancelled }), t("필요하면 다시 돌려 주세요"));
  else if (d.pr.mergeable !== "CONFLICTING") strip("ok", icons.circleCheck({ size: 15 }), t("막고 있는 것이 없습니다"), t("아래에서 검사와 댓글을 볼 수 있습니다"));
}
// ── 검사 ──────────────────────────────────────────────────────────────────────
function checks(sc, s, env) {
  const d = s.prData; const list = d.checks || []; const c = M.checkCounts(list); const k = s.ck;
  const sum = el("div", "gc-sum");
  const tg = el("button", "git-sec-t", `<span class="git-chev${k.checksOpen ? " open" : ""}">${icons.caretRight({ size: 12 })}</span>${[["passing", "cta", t("통과")], ["failing", "error", t("실패")], ["cancelled", "", t("취소됨")], ["pending", "spin", t("진행 중")], ["other", "", t("기타")]].filter(([id]) => c[id]).map(([id, dot, name]) => `<span class="gc-chip"><i class="tv-dot ${dot}"></i>${c[id]} ${esc(name)}</span>`).join("") || `<span>${esc(t("검사"))}</span>`}`);
  tg.addEventListener("click", () => { k.checksOpen = !k.checksOpen; env.repaint(); });
  sum.append(tg, el("span", "git-grow"));
  const rerun = [...new Set(list.filter((x) => ["failing", "cancelled"].includes(x.status) && x.runId).map((x) => x.runId))];
  if (rerun.length && d.pr.state === "open") sum.append(ib(icons.repeat({ size: 14 }), t("실패한 검사 다시 돌리기"), () => void run(s, env, "git.repo.pr.action", { action: "rerun", number: d.pr.number, runIds: rerun }, t("다시 돌립니다"))));
  sc.append(sum);
  if (!k.checksOpen) return;
  if (!list.length) { sc.append(el("div", "git-hint", esc(t("설정된 검사가 없습니다")))); return; }
  for (const x of list) {
    const key = `${x.name}|${x.url || ""}`; const open = k.open.has(key);
    const r = el("div", "gc-check" + (open ? " open" : ""), `<span class="git-chev${open ? " open" : ""}">${icons.caretRight({ size: 11 })}</span><i class="tv-dot ${DOT[x.status] || ""}"></i><span class="gc-cn" title="${esc(x.workflow ? x.workflow + " / " : "")}${esc(x.name)}">${esc(x.name)}</span><small>${esc(x.status === "passing" ? "" : t(M.CHECK_NAME[x.status] || ""))} ${esc(M.took(x.startedAt, x.completedAt))}</small>`);
    r.tabIndex = 0;
    const toggle = async () => {
      if (open) { k.open.delete(key); env.repaint(); return; }
      k.open.set(key, null); env.repaint();
      await loadCheck(s, x, key); env.repaint();
    };
    r.addEventListener("click", () => void toggle()); r.addEventListener("keydown", (e) => { if (e.key === "Enter") void toggle(); });
    if (x.url) r.append(ib(icons.external({ size: 13 }), t("검사 화면 열기"), () => api.openExternal(x.url).catch(() => {})));
    sc.append(r);
    if (open) sc.append(checkDetail(s, env, x, k.open.get(key), key));
  }
}
async function loadCheck(s, x, key) {
  if (!x.runId) { s.ck.open.set(key, { available: false }); return; }
  try { s.ck.open.set(key, await gitCall(s.ctx, "git.repo.pr.check", { runId: x.runId, ...(x.jobId ? { jobId: x.jobId } : {}) })); } catch (e) { s.ck.open.set(key, { err: e }); }
}
const ERR_LINE = /##\[error\]|::error|\berror:|\bFAILED\b|exit code|ENOENT|EACCES|panic:|AssertionError/i;
function checkDetail(s, env, x, v, key) {
  const box = el("div", "gc-detail");
  if (!v) { box.append(el("div", "git-hint", esc(t("상세를 불러오는 중…")))); return box; }
  if (v.err) { box.append(el("div", "git-hint", esc(t(M.errorText(v.err)))), btn(t("다시 시도"), "small", async () => { s.ck.open.set(key, null); env.repaint(); await loadCheck(s, x, key); env.repaint(); })); return box; }
  if (!v.available) { box.append(el("div", "git-hint", esc(x.status === "action" ? t("GitHub 에서 직접 승인해야 하는 검사입니다") : t("여기서 볼 상세가 없습니다. 검사 화면을 열어 주세요")))); return box; }
  for (const j of v.jobs) {
    box.append(el("div", "gc-job", esc(j.name)));
    for (const p of j.steps) { const dot = p.conclusion === "success" ? "cta" : p.conclusion === "failure" ? "error" : p.status === "in_progress" ? "spin" : ""; box.append(el("div", "gc-step", `<i class="tv-dot ${dot}"></i>${esc(p.name)}`)); }
  }
  if (v.annotations.length) box.append(el("div", "gc-job", esc(t("주석"))));
  for (const a of v.annotations) {
    const r = el("button", "gc-ann", `<b>${esc(a.path || "")}${a.line ? ":" + a.line : ""}</b><span>${esc(a.message)}</span>`);
    if (a.path && !/^\.github$/.test(a.path)) r.addEventListener("click", () => { void import("./workspace-view.js").then((w) => w.openFileAsPane(`${s.st.top}/${a.path}`)); });
    box.append(r);
  }
  if (v.log && v.log.text) {
    const h = el("div", "gc-job", esc(v.log.truncated ? t("로그(끝부분)") : t("로그")));
    h.append(ib(icons.copy({ size: 12 }), t("로그 복사"), () => navigator.clipboard.writeText(v.log.text).then(() => toast(t("복사했습니다")), () => {})));
    const pre = el("pre", "gc-log"); const lines = v.log.text.split("\n"); let last = -1;
    lines.forEach((ln, i) => { if (ERR_LINE.test(ln)) last = i; });
    pre.innerHTML = lines.map((ln, i) => `<span class="${i === last ? "hit" : ""}">${esc(ln) || " "}</span>`).join("");
    box.append(h, pre);
    requestAnimationFrame(() => { const hit = pre.querySelector(".hit"); pre.scrollTop = hit ? hit.offsetTop - pre.offsetTop - pre.clientHeight / 3 : pre.scrollHeight; });
  } else if (v.logError) box.append(el("div", "git-hint", esc(t("로그를 불러오지 못했습니다"))));
  if (["failing", "cancelled", "action"].includes(x.status)) box.append(btn(t("이 검사만 에이전트에게 맡기기"), "small", () => void sendToAgent(s.ws, { title: t("실패한 검사를 에이전트에게 맡기기"), load: async () => (await gitCall(s.ctx, "git.repo.agentText", { kind: "checks", number: s.prData.pr.number, names: [x.name] })).text })));
  return box;
}
// ── 댓글 ──────────────────────────────────────────────────────────────────────
function comments(sc, s, env) {
  const d = s.prData; const k = s.ck; const pr = d.pr;
  const threads = M.filterThreads(d.threads, k.audience); const open = threads.filter((x) => !x.resolved); const done = threads.filter((x) => x.resolved);
  const talk = (d.comments || []).filter((x) => k.audience === "all" || (k.audience === "bot") === !!x.bot);
  for (const id of [...k.queue]) if (![...(d.threads || []), ...(d.comments || [])].some((x) => x.id === id)) k.queue.delete(id);
  const head = el("div", "gc-ch", `<b>${esc(t("댓글"))}</b>`);
  head.append(el("span", "git-grow"));
  const n = k.queue.size;
  const send = (ids) => void sendToAgent(s.ws, { title: t("리뷰 댓글을 에이전트에게 맡기기"), load: async () => (await gitCall(s.ctx, "git.repo.agentText", { kind: "comments", number: pr.number, ...(ids ? { ids } : {}) })).text }).then((ok) => { if (ok && ids) { for (const i of ids) k.queue.delete(i); env.repaint(); } });
  if (n) { head.append(btn(t("고른 {n}개 맡기기", { n }), "small primary", () => send([...k.queue])), ib(icons.x({ size: 13 }), t("고르기 해제"), () => { k.queue.clear(); env.repaint(); })); } else if (open.length) head.append(btn(t("미해결 모두 맡기기"), "small", () => send(null)));
  head.append(ib(icons.sliders({ size: 14 }), t("보기"), async (e) => { const { popMenu } = await import("./git-panel.js"); popMenu(e.target.closest("button"), [["all", t("모두")], ["human", t("사람만")], ["bot", t("봇만")]].map(([v, label]) => ({ label, on: k.audience === v, run: () => { k.audience = v; env.repaint(); } }))); }));
  sc.append(head);
  if (!threads.length && !talk.length) sc.append(el("div", "git-hint", esc(k.audience === "human" ? t("사람이 쓴 댓글이 없습니다") : k.audience === "bot" ? t("봇이 쓴 댓글이 없습니다") : t("댓글이 없습니다"))));
  if (open.length) sc.append(el("div", "gc-sec", esc(t("확인 필요")) + ` · ${open.length}`));
  for (const x of open) sc.append(threadEl(s, env, x));
  if (talk.length) sc.append(el("div", "gc-sec", esc(t("대화")) + ` · ${talk.length}`));
  for (const x of talk) sc.append(talkEl(s, env, x));
  if (done.length) {
    const tg = el("button", "gc-sec btnlike", `<span class="git-chev${k.resolvedOpen ? " open" : ""}">${icons.caretRight({ size: 11 })}</span>${esc(t("해결됨"))} · ${done.length}`); tg.addEventListener("click", () => { k.resolvedOpen = !k.resolvedOpen; env.repaint(); }); sc.append(tg);
    if (k.resolvedOpen) for (const x of done) sc.append(threadEl(s, env, x));
  }
  if (pr.state === "open") sc.append(replyBox(k.add, t("#{n} 에 댓글…", { n: pr.number }), t("댓글 달기"), (v) => { k.add = v; }, async (v) => { const r = await run(s, env, "git.repo.pr.thread", { action: "comment", number: pr.number, body: v }, t("댓글을 달았습니다")); if (r) k.add = ""; return !!r; }));
}
function cmt(c) {
  const b = el("div", "gc-c", `<div class="gc-who"><b>${esc(c.author)}</b>${c.bot ? `<i>${esc(t("봇"))}</i>` : ""}<small>${esc(c.at ? new Date(c.at).toLocaleString() : "")}</small></div>`);
  const md = el("div", "gc-md"); md.innerHTML = renderMarkdown(c.body || ""); links(md); b.append(md);
  return b;
}
function queueBtn(s, env, id) { const on = s.ck.queue.has(id); const b = btn(on ? t("골랐음") : t("맡길 것으로 고르기"), "small" + (on ? " on" : ""), () => { if (on) s.ck.queue.delete(id); else s.ck.queue.add(id); env.repaint(); }); return b; }
function threadEl(s, env, x) {
  const k = s.ck; const pr = s.prData.pr; const box = el("div", "gc-thread" + (x.resolved ? " done" : ""));
  const loc = el("button", "gc-loc", `${esc(x.path || "")}${x.line ? ":" + x.line : ""}${x.outdated ? ` <i>${esc(t("오래됨"))}</i>` : ""}`);
  if (x.path) loc.addEventListener("click", () => void import("./git-diff-view.js").then((m) => m.openDiffStage({ ws: s.ws, ctx: s.ctx, scope: "branch", base: s.st.base || pr.base, path: x.path, line: x.outdated ? null : x.line, side: x.side })));
  box.append(loc); for (const c of x.comments) box.append(cmt(c));
  const row = el("div", "gc-acts");
  row.append(queueBtn(s, env, x.id));
  if (k.reply.has(x.id)) box.append(replyBox(k.reply.get(x.id), t("{name} 에게 답글", { name: x.comments[0].author }), t("답글 달기"), (v) => k.reply.set(x.id, v), async (v) => { const r = await run(s, env, "git.repo.pr.thread", { action: "reply", number: pr.number, commentId: x.comments[0].id, body: v }, t("답글을 달았습니다")); if (r) k.reply.delete(x.id); return !!r; }, () => { k.reply.delete(x.id); document.activeElement?.blur?.(); env.repaint(); }));
  else row.append(btn(t("답글"), "small", () => { k.reply.set(x.id, ""); env.repaint(); }));
  if (x.canResolve) row.append(btn(x.resolved ? t("다시 열기") : t("해결"), "small", () => void run(s, env, "git.repo.pr.thread", { action: x.resolved ? "unresolve" : "resolve", number: pr.number, threadId: x.id })));
  const c0 = x.comments[0]; if (c0.url) row.append(ib(icons.external({ size: 13 }), t("GitHub 에서 열기"), () => api.openExternal(c0.url).catch(() => {})));
  box.append(row);
  return box;
}
function talkEl(s, env, x) {
  const box = el("div", "gc-thread"); const c = cmt(x);
  if (x.kind === "review") c.querySelector(".gc-who").insertAdjacentHTML("beforeend", `<i>${esc({ APPROVED: t("승인"), CHANGES_REQUESTED: t("변경 요청"), COMMENTED: t("리뷰") }[x.state] || "")}</i>`);
  box.append(c); const row = el("div", "gc-acts"); row.append(queueBtn(s, env, x.id)); if (x.url) row.append(ib(icons.external({ size: 13 }), t("GitHub 에서 열기"), () => api.openExternal(x.url).catch(() => {}))); box.append(row);
  return box;
}
function replyBox(value, placeholder, label, onInput, send, onCancel) {
  const box = el("div", "gc-reply"); const ta = el("textarea", "tk-input"); ta.rows = 2; ta.placeholder = placeholder; ta.value = value || "";
  const b = btn(label, "small primary", async () => { const v = ta.value.trim(); if (!v) return; b.disabled = true; ta.disabled = true; ta.blur(); const ok = await send(v); if (!ok) { b.disabled = false; ta.disabled = false; } });
  b.disabled = !ta.value.trim();
  ta.addEventListener("input", () => { onInput(ta.value); b.disabled = !ta.value.trim(); });
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) { e.preventDefault(); b.click(); } });
  const row = el("div", "gc-acts"); if (onCancel) row.append(btn(t("취소"), "small", onCancel)); row.append(b);
  box.append(ta, row);
  return box;
}
