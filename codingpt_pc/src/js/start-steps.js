// start-steps.js — 작업 상세의 "시작 단계"(가져오기 → 폴더 → 셋업 → 에이전트)와 셋업 로그·재시도.
import { icons } from "./icons.js";
import { taskRpc } from "./tasks-api.js";
import { stepRows, showSteps, fmtMs, setupStuck } from "./start-model.js";
import { errText } from "./text/tasks.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICON = { running: () => `<span class="tv-dot spin"></span>`, done: () => icons.check({ size: 13 }), failed: () => icons.x({ size: 13 }), skipped: () => `<span class="ss-dash">–</span>`, pending: () => `<span class="tv-dot"></span>` };

export function renderSteps(host, task, run) {
  if (!showSteps(run)) return null;
  const box = document.createElement("div");
  box.className = "ss";
  const list = document.createElement("div");
  list.className = "ss-l";
  const paint = () => { list.innerHTML = stepRows(run, Date.now()).map((r) => `<div class="ss-r ${r.state}"><span class="ss-i">${(ICON[r.state] || ICON.pending)()}</span><span>${esc(t(r.label))}</span><span class="ss-m">${esc(fmtMs(r.ms))}</span></div>`).join(""); };
  paint();
  box.append(list);
  const hasSetup = !!run.setup && run.setup.state !== "skipped";
  let pre = null; let acts = null; let hash = null;
  if (hasSetup) {
    pre = document.createElement("pre"); pre.className = "ss-log"; pre.hidden = true;
    acts = document.createElement("div"); acts.className = "tvc-acts";
    box.append(pre, acts);
  }
  const err = document.createElement("div"); err.className = "tk-status err"; box.append(err);
  const call = async (action) => { err.textContent = ""; try { await taskRpc("task.run.setup", { taskId: task.id, runId: run.id, action, ...(action === "trust" ? { hash } : {}) }, host); } catch (e) { err.textContent = errText(e && e.code); } };
  const button = (label, cls, fn) => { const b = document.createElement("button"); b.className = "tv-btn " + cls; b.textContent = label; b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return b; };
  const stuck = setupStuck(run);
  if (acts) {
    if (stuck === "blocked") { const b = button(t("이 내용으로 실행"), "", () => void call("trust")); b.disabled = true; b.dataset.trust = "1"; acts.append(b); }
    if (stuck === "failed") acts.append(button(t("다시 실행"), "", () => void call("retry")));
    if (stuck) acts.append(button(t("건너뛰고 시작"), "ghost", () => void call("skip")));
    if (run.setup.state === "running") acts.append(button(t("셋업 멈추기"), "ghost", () => void call("stop")));
  }
  const load = async () => {
    if (!pre) return;
    try {
      const r = await taskRpc("task.run.log", { taskId: task.id, runId: run.id }, host);
      const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
      if (r.script) { hash = r.script.hash; pre.textContent = r.script.text; const b = acts.querySelector("[data-trust]"); if (b) b.disabled = false; }
      else pre.textContent = (r.truncated ? "…\n" : "") + r.text;
      pre.hidden = !pre.textContent;
      if (atEnd && !r.script) pre.scrollTop = pre.scrollHeight;
    } catch (_) { /* 다음 번에 */ }
  };
  void load();
  // 돌고 있는 동안만 — 화면에서 떨어지면 스스로 멈춘다.
  let n = 0;
  const tm = setInterval(() => {
    if (!box.isConnected && n > 0) { clearInterval(tm); return; }
    n++; paint();
    if (run.setup && run.setup.state === "running" && n % 2 === 0) void load();
    if (!["creating", "launching"].includes(run.state)) clearInterval(tm);
  }, 1000);
  return box;
}
