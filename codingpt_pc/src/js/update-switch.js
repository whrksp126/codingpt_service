// update-switch.js — 업데이트 방식(자동/물어보기·기다리기)과 다른 버전으로 바꾸기(되돌리기).
//  되돌린 뒤 자동 업데이트가 곧바로 다시 올리지 않게, 그때의 최신 버전을 '보류' 로 적어 둔다 — 그보다 새 버전이 나오면 다시 안내한다.
import { api } from "./api.js";
import { openDialog, btn, el, esc, ask, toast } from "./git-dialogs.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const KEY = "cpt.updatePolicy.v1";
export function updatePolicy() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (_) { p = {}; }
  return { mode: p.mode === "ask" ? "ask" : "auto", delayDays: [1, 3, 7].includes(p.delayDays) ? p.delayDays : 0, hold: typeof p.hold === "string" ? p.hold : null };
}
function save(p) { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (_) { /* noop */ } }
export function clearUpdateHold() { save({ ...updatePolicy(), hold: null }); }
/** 자동으로 받아도 되나 — check = update_check 의 응답(version, date). */
export function mayStage(check, p = updatePolicy(), now = Date.now()) {
  if (p.hold && check.version === p.hold) return false;
  const at = Date.parse(check.date || "");
  if (p.delayDays && Number.isFinite(at) && now - at < p.delayDays * 86400000) return false;
  return true;
}
export function bindUpdatePolicy(root) {
  const mode = root.querySelector("#updMode"), delay = root.querySelector("#updDelay"), hold = root.querySelector("#updHold"), pick = root.querySelector("#updPick");
  if (!mode || !delay || !pick) return;
  const paint = () => { const p = updatePolicy(); mode.value = p.mode; delay.value = String(p.delayDays); hold.textContent = p.hold ? t("{v} 은 보류했어요. 그보다 새 버전이 나오면 다시 알려드려요.", { v: p.hold }) : t("새 버전에 문제가 있으면 이전 버전으로 되돌릴 수 있어요."); };
  mode.addEventListener("change", () => save({ ...updatePolicy(), mode: mode.value }));
  delay.addEventListener("change", () => save({ ...updatePolicy(), delayDays: Number(delay.value) }));
  pick.addEventListener("click", () => openPicker(paint));
  paint();
}
async function openPicker(after) {
  const d = openDialog({ title: t("다른 버전으로 바꾸기") });
  d.foot.append(btn(t("닫기"), "", d.close));
  d.body.append(el("div", "mg-empty", esc(t("버전 목록을 불러오는 중…"))));
  let list, cur;
  try { [list, cur] = await Promise.all([api.updateBuilds(), api.appVersion()]); } catch (_) { d.body.innerHTML = ""; d.body.append(el("div", "mg-empty", esc(t("버전 목록을 불러오지 못했어요")))); return; }
  d.body.innerHTML = "";
  if (!list.length) d.body.append(el("div", "mg-empty", esc(t("바꿀 수 있는 버전이 아직 없어요"))));
  const latest = list[0] && list[0].version;
  for (const b of list) {
    const row = el("div", "sett-row", `<span class="sett-copy"><span class="sett-label">${esc(b.version)}${b.version === cur ? ` · ${esc(t("지금 버전"))}` : ""}</span><span class="sett-desc">${esc([b.date ? new Date(b.date).toLocaleDateString() : "", String(b.notes || "").split("\n")[0].slice(0, 100)].filter(Boolean).join(" · "))}</span></span>`);
    if (b.version !== cur) row.append(btn(t("바꾸기"), "small", async () => {
      if (!(await ask({ title: "{v} 으로 바꿀까요?", text: "앱을 다시 시작해요. 돌던 터미널은 그대로예요. 이전 버전은 나중에 생긴 설정과 기능을 모를 수 있어요.", ok: "바꾸기" }, { vars: { v: b.version }, danger: false }))) return;
      const before = updatePolicy();
      save({ ...before, hold: b.version === latest ? null : latest });
      d.body.innerHTML = ""; d.body.append(el("div", "mg-empty", esc(t("내려받는 중…"))));
      try { await api.updateSwitch(b.version); } catch (e) { save(before); d.close(); toast(t("바꾸지 못했어요: {e}", { e: String(e && e.message ? e.message : e).slice(0, 120) })); }
      after();
    }));
    d.body.append(row);
  }
}
