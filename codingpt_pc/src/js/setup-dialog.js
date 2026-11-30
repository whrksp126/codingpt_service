// setup-dialog.js — 저장소별 셋업 스크립트(새 작업 폴더를 만든 뒤, 에이전트보다 먼저 도는 명령).
import { openDialog, btn, el, esc, toast } from "./git-dialogs.js";
import { taskRpc } from "./tasks-api.js";
import { errText } from "./text/tasks.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);

export async function openSetupDialog({ host, repo, name, onSaved }) {
  let s;
  try { s = await taskRpc("task.setup.get", { repo }, host); } catch (e) { toast(errText(e && (e.code === "BAD_PARAMS" ? "START_UNSUPPORTED" : e.code))); return; }
  const d = openDialog({ title: t("셋업 스크립트") + (name ? ` · ${name}` : ""), wide: true });
  const form = el("div", "tk-form");
  form.innerHTML = `<div class="tk-note">${esc(t("새 작업 폴더를 만든 뒤 그 안에서 실행해요. 에이전트는 끝난 다음 시작해요. 예: npm install"))}</div>` +
    `<textarea class="tk-input su-s" rows="8" spellcheck="false" maxlength="20000" placeholder="npm install">${esc(s.script)}</textarea>` +
    `<div class="tk-note">${esc(t("쓸 수 있는 값"))}: $CODINGPT_ROOT_PATH · $CODINGPT_WORKTREE_PATH · $CODINGPT_WORKSPACE_NAME · $CODINGPT_BRANCH</div>` +
    `<label class="tk-check"><input type="checkbox" class="su-p"${s.policy !== "skip" ? " checked" : ""}> ${esc(t("새 작업마다 실행"))}</label>` +
    `<label class="tk-check"><input type="checkbox" class="su-w"${s.wait ? " checked" : ""}> ${esc(t("끝날 때까지 에이전트를 기다리게 하기"))}</label>` +
    (s.shared ? `<div class="tk-field"><span class="tk-label">${esc(t("저장소에 든 스크립트"))} · ${esc(s.shared.file)}</span><pre class="su-pre">${esc(s.shared.script)}</pre>` +
      `<label class="tk-check"><input type="checkbox" class="su-t"${s.shared.trusted ? " checked disabled" : ""}> ${esc(s.shared.trusted ? t("허락한 내용이에요") : t("이 내용을 이 PC 에서 실행해도 돼요"))}</label>` +
      `<div class="tk-note">${esc(t("위에 내 스크립트를 적으면 저장소 것 대신 그것이 실행돼요"))}</div></div>` : "");
  d.body.append(form);
  const st = el("div", "tk-status err"); d.body.append(st);
  d.foot.append(btn(t("취소"), "ghost", d.close), btn(t("저장"), "primary", async () => {
    const tr = form.querySelector(".su-t");
    try {
      await taskRpc("task.setup.save", { repo, script: form.querySelector(".su-s").value, policy: form.querySelector(".su-p").checked ? "run" : "skip", wait: form.querySelector(".su-w").checked,
        ...(tr && tr.checked && !s.shared.trusted ? { trust: s.shared.hash } : {}) }, host);
      d.close(); onSaved?.();
    } catch (e) { st.textContent = errText(e && e.code); }
  }));
  form.querySelector(".su-s").focus();
}
