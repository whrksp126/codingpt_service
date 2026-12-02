// computer-settings.js — 설정 > Computer Use(참고 앱 ComputerUsePane 구조: 요약 · 권한 두 줄 · 켜기) + 상태바의 "조작 중 · 멈춤".
//  켜기·끄기·멈춤은 고른 PC 의 데몬 설정이다. 앱 조작 자체는 그 PC 의 터미널 에이전트만 한다(automation-computer-design.md §2).
import { state } from "./state.js";
import * as S from "./state.js";
import { icons } from "./icons.js";
import * as i18n from "./i18n/index.js";
import { autoRpc, hostHasComputer } from "./automations-api.js";
import { isLocalHostId } from "./tasks-api.js";
import { toast } from "./tasks-view.js";
import { confirmDialog, showPopupMenu } from "./sidebar.js";
import * as M from "./auto-model.js";

const t = (s, v) => i18n.t(s, v);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const byHost = new Map();   // host → status
let listeners = new Set();
const here = () => Number(state.daemon?.deviceId ?? S.activeDeviceId());

export const computerOf = (h) => byHost.get(Number(h)) || null;
export function onComputerStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }
async function read(h, o) {
  if (hostHasComputer(h) === false) return null;
  try { const r = await autoRpc("computer.status", o || {}, h, 20000); byHost.set(Number(h), { ...(byHost.get(Number(h)) || {}), ...r, permissions: r.permissions || (byHost.get(Number(h)) || {}).permissions }); for (const f of listeners) f(Number(h)); return r; } catch (_) { return null; }
}
let chT = null;
export function onComputerChanged(p) { const h = p && p.host != null ? Number(p.host) : here(); clearTimeout(chT); chT = setTimeout(() => void read(h), 300); }
export async function stopComputer(h) { try { await autoRpc("computer.stop", {}, h); toast(t("Computer Use 를 멈췄어요")); } catch (e) { toast(t(M.autoErr(e))); } await read(h); }
/** 상태바 조각 — 켜져 있고 최근 1분 안에 조작했거나 멈춰 있을 때만. */
export function computerChip(h) {
  const s = byHost.get(Number(h));
  if (!s || !s.enabled) return "";
  if (s.stopped) return `<button type="button" class="stb-btn" data-a="computer" title="${esc(t("Computer Use 가 멈춰 있어요"))}">${icons.pause({ size: 12 })}<span class="stb-tx">${esc(t("조작 멈춤"))}</span></button>`;
  if (!s.active || Date.now() - s.active.at > 60000) return "";
  return `<button type="button" class="stb-btn" data-a="computer-stop" title="${esc(t("누르면 바로 멈춰요 (⌃⌥⌘Esc)"))}"><span class="stb-dot"></span><span class="stb-tx">${esc(t("{app} 조작 중 · 멈춤", { app: s.active.app }))}</span></button>`;
}

export function renderComputerSettings(box) {
  const h = here();
  const remote = !isLocalHostId(state, h);
  let disposed = false; let apps = null;
  const set = async (p) => { try { await autoRpc("computer.set", p, h); } catch (e) { toast(t(M.autoErr(e))); } await read(h, { log: true }); };
  //  예약 실행(사람 없이 도는 자동화)이 조작할 수 있는 앱 — 기본은 모든 앱(언제나 막히는 앱 제외), 원하면 고른 앱만.
  function appsHtml(s) {
    const scope = (s && s.appScope) === "list" ? "list" : "all";
    const opt = (k, l) => `<button type="button" class="scale-opt${scope === k ? " active" : ""}" data-scope="${k}">${esc(t(l))}</button>`;
    const list = (s && s.apps) || [];
    let h = `<div class="sm-section-title">${esc(t("예약 실행에서 쓸 앱"))}</div><div class="sm-card2">` +
      `<div class="sett-row"><span class="sett-copy"><span class="sett-label">${esc(t("조작할 수 있는 앱"))}</span><span class="sett-desc">${esc(t(scope === "all" ? "따로 고르지 않아도 모든 앱을 써요(암호 앱·키체인·시스템 설정·터미널은 빼고)." : "아래에 더한 앱만 써요."))}</span></span><span class="scale-seg">${opt("all", "모든 앱")}${opt("list", "고른 앱만")}</span></div>`;
    if (scope === "list") {
      h += list.map((a) => `<div class="sett-row"><span class="sett-copy"><span class="sett-label">${esc(a.name)}</span><span class="sett-desc">${esc(a.id)}</span></span><button class="ic-btn" data-rm="${esc(a.id)}" title="${esc(t("빼기"))}">${icons.x({ size: 13 })}</button></div>`).join("") +
        `<div class="sett-row">${list.length ? "" : `<span class="sett-desc">${esc(t("아직 고른 앱이 없어요 — 예약 실행의 화면 조작은 거절돼요."))}</span>`}<button class="sett-btn" data-x="add">${icons.plus({ size: 13 })}<span>${esc(t("앱 추가"))}</span></button></div>`;
    }
    return h + `</div><div class="sm-section-note">${esc(t("터미널에서 직접 부탁할 때는 이 설정과 상관없이 모든 앱을 써요. 자동화는 자동화마다 Computer Use 를 따로 켜야 해요."))}</div>`;
  }
  function draw() {
    if (disposed || !box.isConnected) return;
    if (hostHasComputer(h) === false) { box.innerHTML = `<div class="sm-section-note">${esc(t("이 PC 에서는 Computer Use 를 쓸 수 없어요. macOS 14 이상과 최신 PC 앱이 필요해요."))}</div>`; return; }
    const s = byHost.get(h); const sum = M.computerSummary(s); const p = (s && s.permissions) || {};
    const perm = (id, ic, name, desc) => `<div class="sett-row cu-perm"><span class="cu-ic">${ic}</span><span class="sett-copy"><span class="sett-label">${esc(t(name))} <em class="cu-badge${p[id] === "granted" ? " ok" : ""}">${esc(t(p[id] === "granted" ? "허용됨" : p[id] === "not-granted" ? "허용 안 됨" : "확인 중"))}</em></span><span class="sett-desc">${esc(t(desc))}</span></span>${p[id] === "granted" ? "" : `<button class="sett-btn" data-p="${id}">${esc(t("허용"))}</button>`}</div>`;
    const top = box.scrollTop;
    box.innerHTML = `<div class="sm-card2"><div class="sett-row"><span class="sett-copy"><span class="sett-label">${esc(t(sum.title))}</span><span class="sett-desc">${esc(t(sum.desc))}</span></span>` +
      (s && s.enabled ? (s.stopped ? `<button class="sett-btn" data-x="resume">${esc(t("다시 시작"))}</button>` : `<button class="sett-btn" data-x="stop">${esc(t("멈춤"))}</button>`) : "") + `</div>` +
      `<label class="sett-row"><span class="sett-copy"><span class="sett-label">${esc(t("Computer Use 켜기"))}</span><span class="sett-desc">${esc(t("이 Mac 의 CodingPT 터미널에서 도는 에이전트가 앱을 쓸 수 있어요. 어디서나 ⌃⌥⌘Esc 로 바로 멈춰요."))}</span></span><input type="checkbox" class="tgl" data-x="on"${s && s.enabled ? " checked" : ""}></label></div>` +
      `<div class="sm-section-title">${esc(t("macOS 권한"))}<button class="ic-btn cu-re" data-x="recheck" title="${esc(t("다시 확인"))}">${icons.refresh({ size: 12 })}</button></div><div class="sm-card2">${perm("accessibility", icons.user({ size: 15 }), "손쉬운 사용", "앱 화면을 읽고 누르고 입력해요")}${perm("screenshots", icons.camera({ size: 15 }), "화면 기록", "앱 창의 모습을 봐요")}</div>` +
      `<div class="sm-section-note">${esc(t("권한은 'CodingPT Computer Use' 라는 별도 앱만 받아요. [허용] 을 누르면 뜨는 창의 안내대로 시스템 설정 목록에 끌어 넣어 주세요."))}</div>` +
      appsHtml(s) +
      `<div class="sm-section-title">${esc(t("최근 조작"))}</div><div class="sm-card2 cu-log">` + (((s && s.log) || []).map((l) => `<div class="cu-l"><span>${esc(M.whenText(l.at, Date.now(), i18n.getLang()))}</span><b>${esc(l.app)}</b><span>${esc(t(M.ACT_TEXT[l.method] || l.method))}</span>${l.ok ? "" : `<em>${esc(l.code || t("실패"))}</em>`}</div>`).join("") || `<div class="sett-row"><span class="sett-desc">${esc(t("아직 없어요"))}</span></div>`) + `</div><div class="sm-section-note">${esc(t("암호 앱·키체인·시스템 설정·보안 확인 창·터미널·CodingPT 는 언제나 막혀요. 입력한 글자와 화면 내용은 기록하지 않아요."))}</div>`;
    box.scrollTop = top;
  }
  box.onclick = async (e) => {
    const b = e.target.closest("[data-p],[data-x],[data-rm],[data-scope]"); if (!b) return;
    if (b.dataset.scope) { if (((byHost.get(h) || {}).appScope || "all") !== b.dataset.scope) await set({ appScope: b.dataset.scope }); return; }
    if (b.dataset.p) { if (remote) return toast(t("그 Mac 앞에서 허용해 주세요")); await autoRpc("computer.permission", { id: b.dataset.p }, h).catch((er) => toast(t(M.autoErr(er)))); return; }
    if (b.dataset.rm) return void set({ apps: ((byHost.get(h) || {}).apps || []).filter((a) => a.id !== b.dataset.rm) });
    const x = b.dataset.x;
    if (x === "on") {
      e.preventDefault();
      const on = !!(byHost.get(h) || {}).enabled;
      if (on) return void set({ enabled: false });
      return confirmDialog({ title: t("Computer Use 를 켤까요?"), lines: [t(M.COMPUTER_CONFIRM)], confirmLabel: t("켜기"), onConfirm: () => set({ enabled: true, confirm: true }) });
    }
    if (x === "stop") return void stopComputer(h);
    if (x === "resume") { await autoRpc("computer.resume", {}, h).catch((er) => toast(t(M.autoErr(er)))); return void read(h, { log: true }); }
    if (x === "recheck") return void read(h, { permissions: true, force: true, log: true });
    if (x === "add") {
      const r = b.getBoundingClientRect();
      if (!apps) { try { apps = (await autoRpc("computer.apps", {}, h, 30000)).apps; } catch (er) { return toast(t(M.autoErr(er))); } }
      const has = new Set(((byHost.get(h) || {}).apps || []).map((a) => a.id));
      const rest = apps.filter((a) => !has.has(a.id));
      if (!rest.length) return toast(t("더할 앱이 없어요"));
      showPopupMenu(r.left, r.bottom + 4, rest.map((a) => ({ label: a.name, onClick: () => set({ apps: [...((byHost.get(h) || {}).apps || []), a] }) })));
    }
  };
  draw();
  const off = onComputerStatus((x) => { if (x === h) draw(); });
  void read(h, { permissions: true, log: true });
  //  시스템 설정에서 허용하고 돌아오면 바로 보이게 — 화면이 열려 있는 동안만 다시 확인한다.
  const tm = setInterval(() => { if (!box.isConnected) return dispose(); const p = (byHost.get(h) || {}).permissions; if (!document.hidden && p && (p.accessibility !== "granted" || p.screenshots !== "granted")) void read(h, { permissions: true }); }, 6000);
  function dispose() { disposed = true; off(); clearInterval(tm); box.onclick = null; }
  return dispose;
}
export function startComputerBackground() { void read(here()); }
