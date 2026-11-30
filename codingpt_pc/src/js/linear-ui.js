// linear-ui.js — Linear 연결(이 PC 전용)과 이슈 상세의 Linear 칸(상태·담당자·댓글).
import { openDialog, btn, el, esc, toast, ask } from "./git-dialogs.js";
import { taskRpc, isLocalHostId } from "./tasks-api.js";
import { errText } from "./text/tasks.js";
import { state } from "./state.js";
import { api } from "./api.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const fail = (e) => toast(errText(e && e.code));

export async function openLinearDialog(host, onChanged) {
  const local = isLocalHostId(state, host);
  const d = openDialog({ title: "Linear" });
  const draw = async () => {
    let s;
    try { s = await taskRpc("task.linear.status", {}, host); } catch (e) { d.body.textContent = errText(e && (e.code === "BAD_PARAMS" ? "START_UNSUPPORTED" : e.code)); return; }
    d.body.innerHTML = ""; d.foot.innerHTML = "";
    const form = el("div", "tk-form");
    d.body.append(form);
    if (s.connected) {
      form.append(el("div", "tk-note", esc([s.workspace, s.user].filter(Boolean).join(" · "))));
      form.append(el("div", "tk-field", `<span class="tk-label">${esc(t("가져올 이슈"))}</span><select class="tk-input"><option value="all"${s.scope === "all" ? " selected" : ""}>${esc(t("볼 수 있는 이슈 전부"))}</option><option value="mine"${s.scope === "mine" ? " selected" : ""}>${esc(t("나에게 배정된 것만"))}</option></select>`));
      form.querySelector("select").addEventListener("change", async (e) => { try { await taskRpc("task.linear.scope", { scope: e.target.value }, host); onChanged?.(); } catch (x) { fail(x); } });
      if (local) d.foot.append(btn(t("연결 끊기"), "ghost", async () => {
        if (!(await ask({ title: t("Linear 연결을 끊을까요?"), text: t("이 PC 에 저장된 키를 지워요. Linear 의 이슈는 그대로예요."), ok: t("연결 끊기") }))) return;
        try { await taskRpc("task.linear.disconnect", {}, host); onChanged?.(); } catch (x) { fail(x); }
        void draw();
      }));
      else form.append(el("div", "tk-note", esc(t("연결을 끊는 것은 그 PC 에서 할 수 있어요"))));
    } else if (!local) {
      form.append(el("div", "tk-note", esc(errText("LINEAR_LOCAL_ONLY"))));
    } else {
      form.append(el("div", "tk-note", esc(t("Linear 설정 > Security & access > Personal API keys 에서 만든 키를 넣어 주세요. 키는 이 PC 에만 저장되고 서버로 보내지 않아요."))));
      const f = el("div", "tk-field", `<span class="tk-label">${esc(t("API 키"))}</span><input class="tk-input" type="password" autocomplete="off" spellcheck="false" placeholder="lin_api_…">`);
      const inp = f.querySelector("input");
      const st = el("div", "tk-status err");
      const go = btn(t("연결"), "primary", async () => {
        go.disabled = true; st.textContent = "";
        try { await taskRpc("task.linear.connect", { key: inp.value }, host, 20000); inp.value = ""; onChanged?.(); void draw(); } catch (e) { st.textContent = errText(e && e.code); go.disabled = false; }
      });
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) go.click(); });
      form.append(f, st);
      d.foot.append(btn(t("키 만들러 가기"), "ghost", () => api.openExternal("https://linear.app/settings/account/security").catch(() => {})), go);
      inp.focus();
    }
    d.foot.append(btn(t("닫기"), "ghost", d.close));
  };
  await draw();
}
/** 이슈 시트 오른쪽에 붙는 칸. box 에 채운다. */
export async function mountLinearFields(box, host, linId, onChanged) {
  box.innerHTML = `<div class="tk-note">${esc(t("불러오는 중"))}</div>`;
  let x;
  try { x = await taskRpc("task.linear.detail", { linId }, host); } catch (e) { box.innerHTML = `<div class="tk-note err">${esc(errText(e && e.code))}</div>`; return; }
  if (!box.isConnected) return;
  const opt = (list, cur, none) => (none ? `<option value="">${esc(none)}</option>` : "") + list.map((s) => `<option value="${esc(s.id)}"${s.id === cur ? " selected" : ""}>${esc(s.name)}</option>`).join("");
  box.innerHTML = `<label class="is-prop"><span class="is-prop-l">Linear ${esc(t("상태"))}</span><select class="tk-input l-st">${opt(x.states, x.state && x.state.id)}</select></label>` +
    `<label class="is-prop"><span class="is-prop-l">${esc(t("담당자"))}</span><select class="tk-input l-as">${opt(x.members, x.assigneeId, t("없음"))}</select></label>` +
    `<div class="lin-cs"><span class="is-prop-l">${esc(t("댓글 {n}", { n: x.comments.length }))}</span>${x.comments.map((c) => `<div class="lin-c"><b>${esc(c.by)}</b><span>${esc(c.body)}</span></div>`).join("")}</div>` +
    `<textarea class="tk-input l-ta" rows="2" placeholder="${esc(t("댓글 남기기"))}"></textarea><button class="tv-btn ghost l-go" disabled>${esc(t("댓글 남기기"))}</button>`;
  const set = async (p, sel, prev) => { sel.disabled = true; try { await taskRpc("task.linear.update", { linId, ...p }, host); onChanged?.(); } catch (e) { fail(e); sel.value = prev; } sel.disabled = false; };
  const st = box.querySelector(".l-st"); let s0 = st.value;
  st.addEventListener("change", async () => { await set({ stateId: st.value }, st, s0); s0 = st.value; });
  const as = box.querySelector(".l-as"); let a0 = as.value;
  as.addEventListener("change", async () => { await set({ assigneeId: as.value || null }, as, a0); a0 = as.value; });
  const ta = box.querySelector(".l-ta"); const go = box.querySelector(".l-go");
  ta.addEventListener("input", () => { go.disabled = !ta.value.trim(); });
  go.addEventListener("click", async () => {
    go.disabled = true;
    try { await taskRpc("task.linear.comment", { linId, body: ta.value }, host); void mountLinearFields(box, host, linId, onChanged); } catch (e) { fail(e); go.disabled = false; }
  });
}
