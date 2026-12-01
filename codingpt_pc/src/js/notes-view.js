// notes-view.js — 작업공간 메모(묶음 H #18). 정본은 그 PC 의 데몬(task.notes.*) — 폰·에이전트(`cpt note`)와 같은 것을 본다.
import { taskRpc, hostHasNotes } from "./tasks-api.js";
import { el, esc, btn, toast, ask, sendToAgent } from "./git-dialogs.js";
import { icons } from "./icons.js";
import { errText } from "./text/tasks.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);

/** 고른 메모 → 에이전트에게 줄 글. 순수. */
export function notesPrompt(items, head) { return head + "\n\n" + items.map((x) => "- " + String(x.text).replace(/\n/g, "\n  ")).join("\n") + "\n"; }

const st = { key: "", items: null, err: "", sel: new Set(), draft: "", edit: null, host: null, ws: null, showDone: false, at: 0 };
const keyOf = (ws) => `${ws.hostDeviceId}|${ws.localPath || ""}`;

export function renderNotes(host, ws) {
  st.host = host; st.ws = ws;
  const k = keyOf(ws);
  if (st.key !== k) { st.key = k; st.items = null; st.err = ""; st.sel.clear(); st.edit = null; st.draft = ""; host.innerHTML = ""; }
  if (!host.querySelector(".nt-add")) build();
  if (Date.now() - st.at > 3000 || !st.items) void load();
  paint();
}
async function load() {
  const k = st.key; const ws = st.ws; st.at = Date.now();
  if (hostHasNotes(ws.hostDeviceId) === false) { st.err = t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요"); paint(); return; }
  try { const r = await taskRpc("task.notes.list", { cwd: ws.localPath || "" }, ws.hostDeviceId); if (st.key === k) { st.items = r.items || []; st.err = ""; } }
  catch (e) { if (st.key === k) st.err = errText(e && e.code); }
  if (st.key === k) paint();
}
async function call(method, params) {
  const k = st.key; const ws = st.ws;
  try { const r = await taskRpc(method, { cwd: ws.localPath || "", ...params }, ws.hostDeviceId); if (st.key === k) { st.items = r.items || []; for (const id of [...st.sel]) if (!st.items.some((x) => x.id === id)) st.sel.delete(id); paint(); } return r; }
  catch (e) { toast(e && e.code === "NOTE_GONE" ? t("다른 곳에서 지운 메모예요") : e && e.code === "NOTE_LIMIT" ? t("메모는 200개까지예요") : errText(e && e.code)); void load(); return null; }
}
let ui = null;
function build() {
  const host = st.host; host.innerHTML = "";
  ui = { input: el("textarea", "nt-add"), list: el("div", "nt-list"), foot: el("div", "nt-foot") };
  ui.input.rows = 2; ui.input.placeholder = t("메모 — Enter 로 더하기, ⇧Enter 줄바꿈"); ui.input.maxLength = 4000;
  ui.input.value = st.draft;
  ui.input.oninput = () => { st.draft = ui.input.value; };
  ui.input.onkeydown = async (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    const text = ui.input.value.trim(); if (!text) return;
    ui.input.value = ""; st.draft = "";
    if (!(await call("task.notes.save", { note: { text } })) && !ui.input.value) { ui.input.value = text; st.draft = text; }
  };
  host.append(ui.input, ui.list, ui.foot);
}
async function removeIds(ids) {
  const ws = st.ws;
  if (!(await ask({ title: t("메모를 지울까요?"), text: t("메모 {n}개를 이 PC 에서 지웁니다. 폰에서도 사라져요.", { n: ids.length }), ok: t("지우기") }))) return;
  const r = await call("task.notes.remove", { ids, confirm: true });
  if (r && r.removed && r.removed.length) toast(t("메모 {n}개를 지웠어요", { n: r.removed.length }), { label: t("되돌리기"), run: async () => { for (const n of r.removed) { try { await taskRpc("task.notes.save", { cwd: ws.localPath || "", note: { ...n, restore: true } }, ws.hostDeviceId); } catch (_) { /* 하나가 실패해도 나머지 */ } } st.at = 0; void load(); } });
}
function rowOf(x) {
  const r = el("div", "nt-row" + (x.done ? " done" : "") + (st.sel.has(x.id) ? " sel" : ""));
  const ck = el("button", "nt-ck"); ck.type = "button"; ck.setAttribute("role", "checkbox"); ck.setAttribute("aria-checked", String(!!x.done)); ck.title = x.done ? t("다시 열기") : t("끝냄"); ck.innerHTML = x.done ? icons.circleCheck({ size: 15 }) : icons.circleDashed({ size: 15 });
  ck.onclick = () => void call("task.notes.save", { note: { id: x.id, done: !x.done } });
  if (st.edit === x.id) {
    const ta = el("textarea", "nt-edit"); ta.value = x.text; ta.rows = Math.min(10, x.text.split("\n").length + 1); ta.maxLength = 4000;
    let done = false;
    const save = () => { if (done) return; done = true; st.edit = null; const v = ta.value.trim(); if (v && v !== x.text) void call("task.notes.save", { note: { id: x.id, text: v } }); else paint(); };
    ta.onblur = save;
    ta.onkeydown = (e) => { if (e.isComposing) return; if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); } else if (e.key === "Escape") { e.stopPropagation(); done = true; st.edit = null; paint(); } };
    r.append(ck, ta); setTimeout(() => ta.focus(), 0);
    return r;
  }
  const tx = el("button", "nt-tx"); tx.type = "button"; tx.textContent = x.text; tx.title = t("누르면 고치기");
  tx.onclick = () => { st.edit = x.id; paint(); };
  const pick = el("input"); pick.type = "checkbox"; pick.className = "nt-pick"; pick.checked = st.sel.has(x.id); pick.title = t("보낼 메모로 고르기");
  pick.onchange = () => { if (pick.checked) st.sel.add(x.id); else st.sel.delete(x.id); paint(); };
  const rm = el("button", "pane-search-btn", icons.x({ size: 13 })); rm.title = t("지우기"); rm.onclick = () => void removeIds([x.id]);
  r.append(ck, tx);
  if (x.by === "agent") r.append(el("span", "nt-by", icons.bot({ size: 12 })));
  r.append(pick, rm);
  return r;
}
function paint() {
  if (!ui || !st.host || !ui.list.isConnected) return;
  if (st.edit && ui.list.contains(document.activeElement)) return;   // 고치는 중에는 다시 그리지 않는다
  ui.input.disabled = !!st.err && !st.items;
  const items = st.items || []; const open = items.filter((x) => !x.done); const done = items.filter((x) => x.done);
  ui.list.innerHTML = "";
  if (st.err && !st.items) ui.list.append(el("div", "gd-note", esc(st.err)));
  else if (!st.items) ui.list.append(el("div", "gd-note", esc(t("불러오는 중…"))));
  else if (!items.length) ui.list.append(el("div", "gd-note", esc(t("이 작업공간에 남길 메모를 적어 두고, 골라서 에이전트에게 보낼 수 있어요. 에이전트도 cpt note 로 읽어요."))));
  for (const x of open) ui.list.append(rowOf(x));
  if (done.length) {
    const h = el("button", "nt-h"); h.type = "button"; h.textContent = `${st.showDone ? "▾" : "▸"} ${t("끝낸 메모")} ${done.length}`; h.onclick = () => { st.showDone = !st.showDone; paint(); };
    ui.list.append(h);
    if (st.showDone) for (const x of done) ui.list.append(rowOf(x));
  }
  ui.foot.innerHTML = "";
  const chosen = items.filter((x) => st.sel.has(x.id)); const send = chosen.length ? chosen : open;
  const b = btn(chosen.length ? t("고른 {n}개 보내기", { n: chosen.length }) : t("모두 보내기"), "small primary", async () => {
    const ok = await sendToAgent(st.ws, { title: t("메모 보내기"), text: notesPrompt(send, t("아래 메모를 처리해 줘.")) });
    if (ok) { st.sel.clear(); paint(); }
  });
  b.disabled = !send.length;
  ui.foot.append(b);
  if (chosen.length) ui.foot.append(btn(t("고른 것 지우기"), "small ghost", () => void removeIds(chosen.map((x) => x.id))));
  else if (done.length) ui.foot.append(btn(t("끝낸 것 지우기"), "small ghost", () => void removeIds(done.map((x) => x.id))));
}
