// skills-view.js — 설정 > 스킬(묶음 H #36). 그 PC 와 지금 작업공간에 설치된 SKILL.md 를 보고 지운다. 실행하지 않는다.
import { taskRpc, hostHasNotes } from "./tasks-api.js";
import { el, esc, btn, toast, ask, openDialog } from "./git-dialogs.js";
import { errText } from "./text/tasks.js";
import { state } from "./state.js";
import { scopeHost, hostBar } from "./manage-view.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const AGENT = { claude: "Claude Code", codex: "Codex", gemini: "Gemini", shared: "~/.agents" };

export function renderSkills(host) {
  host.innerHTML = "";
  const h = scopeHost();
  hostBar(host, () => renderSkills(host));
  const q = el("input", "tk-input"); q.placeholder = t("스킬 찾기");
  const list = el("div", "sk-list");
  host.append(el("p", "gd-sub", esc(t("에이전트가 읽는 스킬(SKILL.md)이에요. 새 스킬은 각 에이전트의 방법으로 더하고, 여기서는 보고 정리합니다."))), q, list);
  const ws = state.workspaces.find((w) => w.id === state.activeWsId && Number(w.hostDeviceId) === Number(h));
  const cwd = ws ? ws.localPath || "" : "";
  let items = null;
  const draw = () => {
    list.innerHTML = "";
    if (!items) return;
    const s = q.value.trim().toLowerCase();
    const rows = items.filter((x) => !s || (x.name + " " + x.description).toLowerCase().includes(s));
    if (!rows.length) { list.append(el("div", "gd-note", esc(items.length ? t("맞는 스킬이 없어요") : t("설치된 스킬이 없어요")))); return; }
    for (const [scope, label] of [["project", t("이 작업공간")], ["user", t("내 PC")]]) {
      const g = rows.filter((x) => x.scope === scope); if (!g.length) continue;
      list.append(el("div", "pv-hist-h", esc(label)));
      for (const x of g) {
        const r = el("div", "sk-row", `<button class="sk-o"><b>${esc(x.name)}</b><small>${esc(AGENT[x.agent] || x.agent)}${x.link ? " · " + esc(t("링크")) : ""}${x.ours ? " · CodingPT" : ""}</small><span>${esc(x.description)}</span></button>`);
        r.querySelector("button").onclick = () => void open(x);
        list.append(r);
      }
    }
  };
  const open = async (x) => {
    const d = openDialog({ title: x.name, wide: true });
    d.body.append(el("div", "gd-sub", esc(`${x.path} · ${t("파일 {n}개", { n: x.files })}`)));
    const pre = el("pre", "bp-file"); pre.textContent = t("여는 중…"); d.body.append(pre);
    if (!x.ours) d.foot.append(btn(t("지우기"), "danger", async () => {
      if (!(await ask({ title: t("이 스킬을 지울까요?"), text: x.link ? t("{p} 링크만 없앱니다. 가리키는 폴더는 그대로예요.", { p: x.path }) : t("{p} 폴더(파일 {n}개)를 치웁니다. 30일 동안 ~/.codingpt/skill-trash 에 남아요.", { p: x.path, n: x.files }), ok: t("지우기") }))) return;
      try { const r = await taskRpc("task.skill.remove", { cwd, id: x.id, confirm: true }, h); d.close(); toast(r.linkOnly ? t("링크를 없앴어요") : t("치웠어요: {p}", { p: r.trash })); void load(); } catch (e) { toast(e && e.code === "SKILL_OURS" ? t("CodingPT 가 쓰는 스킬이라 지울 수 없어요") : errText(e && e.code)); }
    }));
    d.foot.append(btn(t("닫기"), "", d.close));
    try { pre.textContent = (await taskRpc("task.skill.get", { cwd, id: x.id }, h)).text; } catch (e) { pre.textContent = errText(e && e.code); }
  };
  const load = async () => {
    list.innerHTML = ""; list.append(el("div", "gd-note", esc(t("불러오는 중…"))));
    if (hostHasNotes(h) === false) { list.innerHTML = ""; list.append(el("div", "gd-note", esc(t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요")))); return; }
    try { items = (await taskRpc("task.skill.list", { cwd }, h)).items || []; draw(); } catch (e) { list.innerHTML = ""; list.append(el("div", "gd-note", esc(errText(e && e.code)))); }
  };
  q.oninput = draw;
  void load();
}
