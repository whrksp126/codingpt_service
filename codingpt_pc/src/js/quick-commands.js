// quick-commands.js — 빠른 명령(묶음 D #15). 목록·실행·편집. 정본은 그 PC 의 데몬(task.quick.*) — 폰도 같은 것을 본다.
import { popMenu } from "./git-panel.js";
import { openDialog, btn, el, esc, toast, ask } from "./git-dialogs.js";
import { taskRpc, hostHasStart } from "./tasks-api.js";
import { quickBody, quickReady, QUICK_TEXT_MAX } from "./start-model.js";
import { errText } from "./text/tasks.js";
import { cachedAgents, loadAgents } from "./agents-view.js";
import { state } from "./state.js";
import { openRunTerminal } from "./tasks-view.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);

const fail = (e) => toast(errText(e && e.code));
/** 메뉴. ws = 워크스페이스 메타, tid = 지금 터미널(없으면 새 탭에서 돈다). */
export async function openQuickMenu(anchor, ws, tid) {
  if (!ws) return;
  const host = ws.hostDeviceId;
  if (hostHasStart(host) === false) { toast(errText("START_UNSUPPORTED")); return; }
  let r;
  try { r = await taskRpc("task.quick.list", { cwd: ws.localPath || "" }, host); } catch (e) { fail(e); return; }
  const items = (r && r.items) || [];
  const rows = [];
  if (items.length) {
    for (const c of items) rows.push({ label: c.label, hint: (c.action === "agent-prompt" ? c.agent + " · " : "") + quickBody(c).slice(0, 60), run: () => void runQuick(ws, c, tid) });
    rows.push(null);
  } else rows.push({ head: t("저장한 빠른 명령이 없어요") });
  rows.push({ label: t("명령 추가"), run: () => editQuick(ws, { action: "terminal-command" }, r.repo) });
  rows.push({ label: t("에이전트 프롬프트 추가"), run: () => editQuick(ws, { action: "agent-prompt" }, r.repo) });
  if (items.length) rows.push({ label: t("빠른 명령 관리"), run: () => manageQuick(ws) });
  popMenu(anchor, rows);
}
export async function runQuick(ws, c, tid) {
  try {
    const r = await taskRpc("task.quick.run", { id: c.id, cwd: ws.localPath || "", ...(Number.isInteger(tid) ? { tid } : {}) }, ws.hostDeviceId);
    if (r && r.created) await openRunTerminal(ws.id, r.tid, { task: true });
  } catch (e) { fail(e); }
}
async function manageQuick(ws) {
  const d = openDialog({ title: t("빠른 명령"), wide: true });
  const draw = async () => {
    let r;
    try { r = await taskRpc("task.quick.list", { cwd: ws.localPath || "", all: true }, ws.hostDeviceId); } catch (e) { fail(e); return; }
    d.body.innerHTML = "";
    if (!r.items.length) d.body.append(el("div", "gd-note", esc(t("저장한 빠른 명령이 없어요"))));
    for (const c of r.items) {
      const row = el("div", "qc-row", `<span class="qc-b"><b>${esc(c.label)}</b><small>${esc((c.action === "agent-prompt" ? c.agent + " · " : "") + quickBody(c))}</small></span><span class="qc-sc">${esc(c.scope.type === "repo" ? c.scope.cwd.split("/").pop() : t("모든 폴더"))}</span>`);
      row.append(btn(t("고치기"), "small ghost", () => { d.close(); editQuick(ws, c, r.repo, () => manageQuick(ws)); }),
        btn(t("지우기"), "small ghost", async () => {
          if (!(await ask({ title: t("이 빠른 명령을 지울까요?"), text: c.label, ok: t("지우기") }))) return;
          try { await taskRpc("task.quick.remove", { id: c.id }, ws.hostDeviceId); } catch (e) { fail(e); }
          void draw();
        }));
      d.body.append(row);
    }
  };
  d.foot.append(btn(t("닫기"), "ghost", d.close));
  void draw();
}
/** 편집 — 명령과 프롬프트는 초안을 따로 쥔다(종류를 바꿔도 서로의 글이 섞이지 않는다). */
export async function editQuick(ws, cmd, repo, after) {
  const st = { id: cmd.id, label: cmd.label || "", action: cmd.action || "terminal-command", command: cmd.command || "", appendEnter: cmd.appendEnter !== false, agent: cmd.agent || "claude", prompt: cmd.prompt || "", repo: cmd.scope ? cmd.scope.type === "repo" : true, scopeCwd: cmd.scope && cmd.scope.cwd };
  const agents = () => { const c = cachedAgents(); const a = ((c && c.agents) || (Array.isArray(c) ? c : [])).filter((x) => x.installed); return a.length ? a : [{ id: "claude", name: "Claude" }]; };
  void loadAgents(false).catch(() => {});
  const d = openDialog({ title: cmd.id ? t("빠른 명령 고치기") : t("빠른 명령 추가") });
  const draw = () => {
    const pr = st.action === "agent-prompt";
    d.body.innerHTML = `<div class="tk-form"><div class="tk-seg"><button data-a="terminal-command" class="${pr ? "" : "on"}">${esc(t("터미널 명령"))}</button><button data-a="agent-prompt" class="${pr ? "on" : ""}">${esc(t("에이전트 프롬프트"))}</button></div>` +
      `<div class="tk-field"><span class="tk-label">${esc(t("이름"))}</span><input class="tk-input q-l" maxlength="80" value="${esc(st.label)}"></div>` +
      (pr ? `<div class="tk-field"><span class="tk-label">${esc(t("에이전트"))}</span><select class="tk-input q-ag">${agents().map((a) => `<option value="${esc(a.id)}"${a.id === st.agent ? " selected" : ""}>${esc(a.name || a.id)}</option>`).join("")}</select></div>` : "") +
      `<div class="tk-field"><span class="tk-label">${esc(pr ? t("프롬프트") : t("명령"))}</span><textarea class="tk-input q-b" rows="5" maxlength="${QUICK_TEXT_MAX}" spellcheck="false">${esc(pr ? st.prompt : st.command)}</textarea></div>` +
      (pr ? "" : `<label class="tk-check"><input type="checkbox" class="q-e"${st.appendEnter ? " checked" : ""}> ${esc(t("바로 실행(Enter 까지 보내기)"))}</label>`) +
      `<label class="tk-check"><input type="checkbox" class="q-r"${st.repo ? " checked" : ""}> ${esc(t("이 폴더에서만 보이기"))}</label></div>`;
    d.body.querySelectorAll("[data-a]").forEach((b) => b.addEventListener("click", () => { st.action = b.dataset.a; draw(); }));
    d.body.querySelector(".q-l").addEventListener("input", (e) => { st.label = e.target.value; sync(); });
    d.body.querySelector(".q-b").addEventListener("input", (e) => { if (pr) st.prompt = e.target.value; else st.command = e.target.value; sync(); });
    d.body.querySelector(".q-ag")?.addEventListener("change", (e) => { st.agent = e.target.value; });
    d.body.querySelector(".q-e")?.addEventListener("change", (e) => { st.appendEnter = e.target.checked; });
    d.body.querySelector(".q-r").addEventListener("change", (e) => { st.repo = e.target.checked; });
    d.body.querySelector(".q-l").focus();
    sync();
  };
  const save = btn(t("저장"), "primary", async () => {
    try {
      await taskRpc("task.quick.save", { command: { ...st, scope: st.repo ? { type: "repo", cwd: st.scopeCwd || repo || ws.localPath } : { type: "global" } } }, ws.hostDeviceId);
      d.close(); after?.();
    } catch (e) { fail(e); }
  });
  const sync = () => { save.disabled = !quickReady(st); };
  d.foot.append(btn(t("취소"), "ghost", () => { d.close(); after?.(); }), save);
  draw();
}
/** 지금 보는 워크스페이스에서 열기(팔레트·단축키용). */
export function openQuickHere(anchor, tid) { return openQuickMenu(anchor || { x: window.innerWidth / 2, y: 90 }, state.workspaces.find((w) => w.id === state.activeWsId), tid); }
