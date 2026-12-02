// 설정 > 플러그인 — 카탈로그(찾기·거르기), 허락 받고 설치, 켜기·끄기·지우기, 색·아이콘 고르기.
import { el, esc, btn, ask, openDialog, toast } from "../git-dialogs.js";
import { taskRpc, hostHasPlugins } from "../tasks-api.js";
import { scopeHost, hostBar } from "../manage-view.js";
import { errText } from "../text/tasks.js";
import * as R from "./plugin-runtime.js";
import * as M from "./plugin-model.js";
import { PluginFrame } from "./plugin-frame.js";
import * as i18n from "../i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const failText = (e) => (M.UNSUPPORTED[e && e.message] ? t(M.UNSUPPORTED[e.message]) : M.FAIL_TEXT[e && e.code] ? t(M.FAIL_TEXT[e.code]) : errText(e && e.code === "BAD_PARAMS" ? "START_UNSUPPORTED" : e && e.code));
const EXEC = { data: "코드를 실행하지 않음", "sandboxed-ui": "격리 화면에서 실행" };
let filter = "all", query = "";
const slots = new Map();   // `${id}|${key}` → 'light'|'dark'

export function renderPlugins(root) {
  let gen = 0;
  const redraw = async (refresh) => {
    const my = ++gen; const h = scopeHost(); const mine = h != null && h === R.localHost();
    //  다시 그리는 동안 높이를 붙잡고 끝나면 스크롤을 되돌린다 — 설치·켜기 한 번에 맨 위로 튀지 않게.
    const sc = root.closest(".sm-content"); const top = sc ? sc.scrollTop : 0;
    root.style.minHeight = root.offsetHeight ? root.offsetHeight + "px" : "";
    const settle = () => { if (my !== gen) return; root.style.minHeight = ""; if (sc) sc.scrollTop = top; };
    root.innerHTML = ""; hostBar(root, () => void redraw());
    const body = el("div", "mg-body"); root.append(body);
    if (hostHasPlugins(h) !== true) { body.append(el("div", "mg-empty", esc(t(hostHasPlugins(h) === false ? "그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요" : "이 PC 가 꺼져 있어요")))); settle(); return; }
    body.append(el("div", "mg-empty", esc(t("불러오는 중…"))));
    let c;
    try { c = await taskRpc("task.plugin.catalog", { refresh: !!refresh }, h); }
    catch (e) {
      if (my !== gen) return;
      // 목록을 못 받아도 설치된 것은 다룬다.
      try { const l = await taskRpc("task.plugin.list", {}, h); c = { plugins: l.plugins.map((p) => ({ ...p, contributes: [], support: { ok: true }, preview: [], hash: p.hash, installed: { version: p.version, hash: p.hash, enabled: p.enabled, integrity: p.integrity } })), offline: failText(e) }; }
      catch (e2) { if (my === gen) { body.innerHTML = ""; const d = el("div", "mg-empty", esc(failText(e2))); d.append(btn(t("다시 시도"), "small", () => void redraw(true))); body.append(d); settle(); } return; }
    }
    if (my !== gen || !root.isConnected) return;
    body.innerHTML = "";
    if (mine && R.framesResting()) { const n = el("div", "sett-hint pl-rest", esc(t("지난번에 화면 플러그인을 연 채 앱이 꺼져 이번에는 쉬게 했어요."))); n.append(btn(t("다시 쓰기"), "small", () => { R.wakeFrames(); void redraw(); })); body.append(n); }
    if (mine) { const look = el("div"); body.append(look); void drawLook(look, () => my === gen); }
    body.append(el("div", "sm-section-title", esc(t("플러그인 찾기"))));
    const bar = el("div", "pl-bar"); const q = el("input", "tk-input pl-q"); q.placeholder = t("이름·확장자로 찾기"); q.value = query;
    const seg = el("div", "mg-seg");
    for (const [k, l] of M.FILTERS) { const b = el("button", filter === k ? "on" : "", esc(t(l))); b.addEventListener("click", () => { filter = k; seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); draw(); }); seg.append(b); }
    bar.append(q, seg, btn(t("새로고침"), "small ghost", () => void redraw(true))); body.append(bar);
    if (c.offline || c.stale) body.append(el("div", "sett-hint", esc(c.offline || t("인터넷에 연결되지 않아 저장해 둔 목록이에요"))));
    const list = el("div", "pl-list"); body.append(list);
    body.append(el("div", "sett-hint", esc(t("목록은 공개 플러그인 저장소에서 이 PC 가 직접 받아요. 커밋과 해시가 맞는 것만 설치되고, 설치 전에 무엇을 할 수 있는지 보여요."))));
    q.addEventListener("input", () => { query = q.value; draw(); });
    const draw = () => {
      list.innerHTML = "";
      const rows = M.listRows(c.plugins, filter, query);
      if (!rows.length) { list.append(el("div", "mg-empty", esc(t("찾는 플러그인이 없어요")))); return; }
      for (const p of rows) list.append(card(p, h, mine, redraw));
    };
    draw();
    settle();
  };
  void redraw();
}

function card(p, h, mine, redraw) {
  const d = el("div", "pl-card" + (p.support.ok ? "" : " off"));
  const sw = p.preview && p.preview[0] ? `<span class="pl-sw">${p.preview.slice(0, 4).map((x) => `<i style="background:${esc(x.background || "#888")}"><b style="background:${esc(x.accent || x.foreground || "#fff")}"></b></i>`).join("")}</span>` : `<span class="pl-mono">${esc((p.name || "?")[0])}</span>`;
  const kinds = [...new Set((p.contributes || []).map((x) => x.kind))].map((k) => t(M.KIND_TEXT[k] || k)).join(" · ");
  d.innerHTML = `${sw}<span class="sett-copy"><span class="sett-label">${esc(p.name)} <small>${esc(p.installed ? p.installed.version : p.version)}</small></span><span class="sett-desc">${esc(p.description || "")}</span><span class="pl-meta">${esc([kinds, t(EXEC[p.execution] || p.execution), p.license].filter(Boolean).join(" · "))}</span></span>`;
  const right = el("span", "mg-acts"); d.append(right);
  const act = async (m, v) => { try { const r = await taskRpc(m, v, h); if (mine) await R.refreshPlugins(); await redraw(); return r; } catch (e) { toast(failText(e)); return null; } };
  if (!p.installed) {
    if (!p.support.ok) right.append(el("span", "pl-no", esc(t(M.UNSUPPORTED[p.support.reason] || "지원하지 않아요"))));
    else right.append(btn(t("설치"), "small", () => void install(p, h, mine, redraw)));
    return d;
  }
  if (p.installed.integrity) right.append(el("span", "pl-no", esc(t("파일이 바뀌어 껐어요"))));
  if (M.hasUpdate(p)) right.append(btn(t("업데이트"), "small", () => void install(p, h, mine, redraw)));
  const panel = mine && p.installed.enabled ? R.livePlugins().find((x) => x.id === p.id) : null;
  if (panel && panel.panels.length && !R.framesResting()) right.append(btn(t("열기"), "small", () => openPanel(panel)));
  const tg = el("input", "tgl"); tg.type = "checkbox"; tg.checked = p.installed.enabled; tg.setAttribute("aria-label", t("켜기"));
  tg.addEventListener("change", () => { if (!tg.checked && mine) R.dropPlugin(p.id); void act("task.plugin.set", { id: p.id, enabled: tg.checked }).then((r) => { if (!r) tg.checked = !tg.checked; }); });
  right.append(tg, btn(t("지우기"), "small ghost", async () => {
    if (!(await ask({ title: "{name} 을 지울까요?", text: "이 PC 에서 플러그인 파일과 플러그인이 저장한 값을 지워요. 이 플러그인으로 고친 내 파일은 그대로예요.", ok: "지우기" }, { vars: { name: p.name } }))) return;
    if (mine) R.dropPlugin(p.id);
    void act("task.plugin.remove", { id: p.id, confirm: true });
  }));
  return d;
}

/** 내려받아 검사 → 무엇을 할 수 있는지 → 허락 → 설치. */
async function install(p, h, mine, redraw) {
  let gone = false;
  const dlg = openDialog({ title: t("{name} 설치", { name: p.name }), onClose: () => { gone = true; } });
  const b = dlg.body; b.append(el("div", "mg-empty", esc(t("내려받아 확인하는 중…"))));
  let r;
  try { for (let i = 0; i < 18; i++) { r = await taskRpc("task.plugin.inspect", { id: p.id }, h); if (gone) return; if (!r.pending) break; } if (r.pending) throw Object.assign(new Error(""), { code: "PLUGIN_NETWORK" }); }
  catch (e) { if (!gone) { b.innerHTML = ""; b.append(el("div", "mg-empty", esc(failText(e)))); } return; }
  b.innerHTML = "";
  b.append(el("div", "pl-ask", esc(t("이 플러그인은 다음을 할 수 있어요"))));
  for (const g of M.grantLines(r.grants, t)) b.append(el("div", "pl-grant" + (g.warn ? " warn" : ""), `<b>${esc(g.text)}</b><span>${esc(g.detail || "")}</span>`));
  if (r.skipped.length) b.append(el("div", "sett-hint", esc(t("CodingPT 에서 쓰지 않는 항목") + ": " + r.skipped.join(", "))));
  b.append(el("div", "pl-meta", esc([`${r.name} ${r.version}`, r.license || t("라이선스 표기 없음"), t("파일 {n}개", { n: r.files }), Math.max(1, Math.round(r.bytes / 1024)) + "KB"].join(" · "))), el("div", "pl-hash", esc("sha256 " + r.hash.slice(0, 16) + "… · " + r.repository)));
  const foot = dlg.foot; foot.innerHTML = ""; const go = btn(t(p.installed ? "허락하고 업데이트" : "허락하고 설치"), "primary", async () => {
    go.disabled = true;
    try {
      if (mine) R.dropPlugin(p.id);
      await taskRpc("task.plugin.install", { id: p.id, hash: r.hash, confirm: true }, h);
      if (mine) { await R.refreshPlugins(); if (!p.installed) await R.adopt(p.id); }
      dlg.close(); toast(t("{name} 을 설치했어요", { name: p.name })); await redraw();
    } catch (e) { go.disabled = false; toast(failText(e)); if (mine) void R.refreshPlugins(); }
  });
  foot.append(btn(t("취소"), "ghost", () => dlg.close()), go);
}

async function drawLook(box, alive) {
  const live = R.livePlugins(); const has = (k) => live.some((p) => p[k].length);
  if (!has("themes") && !has("terminalThemes") && !has("iconThemes")) return;
  const rows = [["light", "themes", "theme", "밝은 화면 색"], ["dark", "themes", "theme", "어두운 화면 색"], ["termLight", "terminalThemes", "terminal", "밝은 터미널 색"], ["termDark", "terminalThemes", "terminal", "어두운 터미널 색"], ["icons", "iconThemes", "", "파일 아이콘"]];
  for (const p of live) for (const [list, kind] of [["themes", "theme"], ["terminalThemes", "terminal"]]) for (const c of p[list]) { const k = [p.id, kind, c.id].join("|"); if (!slots.has(k)) slots.set(k, await R.slotOf(p, kind, c.id)); }
  if (!alive() || !box.isConnected) return;
  box.append(el("div", "sm-section-title", esc(t("색과 아이콘")))); const card = el("div", "sm-card2"); box.append(card);
  for (const [slot, list, kind, label] of rows) {
    const want = /light/i.test(slot) ? "light" : "dark";
    const opts = live.flatMap((p) => p[list].filter((c) => !kind || slots.get([p.id, kind, c.id].join("|")) === want).map((c) => [`${p.id}|${c.id}`, c.title]));
    if (!opts.length) continue;
    const row = el("div", "sett-row", `<span class="sett-copy"><span class="sett-label">${esc(t(label))}</span></span>`); const s = el("select", "sett-select");
    for (const [v, l] of [["", t("기본")], ...opts]) { const o = el("option", "", esc(l)); o.value = v; s.append(o); }
    s.value = opts.some((o) => o[0] === R.picks()[slot]) ? R.picks()[slot] : "";
    s.addEventListener("change", () => R.setPick(slot, s.value)); row.append(s); card.append(row);
  }
}
function openPanel(p) {
  const c = p.panels[0]; let fr = null;
  const dlg = openDialog({ title: c.title, wide: true, onClose: () => fr?.stop() });
  const host = el("div", "pl-panel"); dlg.body.append(host);
  dlg.foot.append(btn(t("닫기"), "ghost", () => dlg.close()));
  fr = new PluginFrame(host, { plugin: p.id, hash: p.hash, entry: c.entry, title: c.title, surface: "panel", storage: p.storage, onStop: () => {} });
}
