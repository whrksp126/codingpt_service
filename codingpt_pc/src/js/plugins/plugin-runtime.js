// 켜진 플러그인을 화면에 입힌다 — 테마·터미널 색·아이콘·문법·편집기·패널. 정본은 이 PC 의 데몬(plugins.js).
//  고른 것은 이 PC 의 설정(cpt.plugins.v1). 꺼지거나 지워지면 그 자리에서 기본으로 돌아간다.
import { taskRpc, hostHasPlugins, onCapsChanged } from "../tasks-api.js";
import { state } from "../state.js";
import { setLook, getLook } from "../theme.js";
import { setIconPack } from "../fileicons.js";
import { setSyntaxes, onSyntaxStopped } from "../editor/textmate.js";
import { refreshLanguages } from "../editor/monaco-load.js";
import { mapTheme, pickEditor } from "./plugin-model.js";
import { stopFrames } from "./plugin-frame.js";
import { toast } from "../git-dialogs.js";
import * as i18n from "../i18n/index.js";
const KEY = "cpt.plugins.v1";
let pick = { light: null, dark: null, termLight: null, termDark: null, icons: null };   // "plugin|key"
try { pick = { ...pick, ...(JSON.parse(localStorage.getItem(KEY) || "{}") || {}) }; } catch (_) { /* 기본 */ }
let live = [];                 // task.plugin.data 의 선언
const cache = new Map();       // `${id}|${hash}|${kind}|${key}` → 내용
const subs = new Set();
export const picks = () => pick;
export const livePlugins = () => live;
export function onPlugins(f) { subs.add(f); return () => subs.delete(f); }
const emit = () => { for (const f of [...subs]) { try { f(); } catch (_) { /* noop */ } } };
export const localHost = () => (state.daemon && state.daemon.deviceId != null ? Number(state.daemon.deviceId) : null);
async function content(id, hash, kind, key) {
  const k = [id, hash, kind, key].join("|");
  if (!cache.has(k)) cache.set(k, await taskRpc("task.plugin.data", { id, kind, key }, localHost()));
  return cache.get(k);
}
// 색 글자(rgb()·oklch()…) → #rrggbb
let ctx = null;
function resolveColor(v) {
  if (/^#[0-9a-f]{6}$/i.test(v)) return v;
  ctx ||= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!CSS.supports("color", v)) return null;
  ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "#000"; ctx.fillStyle = v; ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return d[3] < 255 ? null : "#" + [d[0], d[1], d[2]].map((n) => n.toString(16).padStart(2, "0")).join("");
}
const find = (sel, kind) => { if (!sel) return null; const [id, key] = sel.split("|"); const p = live.find((x) => x.id === id); return p && p[kind].some((c) => c.id === key) ? { p, key } : null; };
let applying = 0;
async function applyAll() {
  const my = ++applying;
  const look = { vars: {}, term: {}, code: {} }; let any = false;
  for (const slot of ["light", "dark"]) {
    const h = find(pick[slot], "themes");
    if (h) { try { const th = await content(h.p.id, h.p.hash, "theme", h.key); const v = mapTheme(th, resolveColor); if (v) { look.vars[slot] = v; any = true; if (th.tokenColors.length) look.code[slot] = th.tokenColors; } else toast(i18n.t("이 테마는 글자가 잘 보이지 않아 입히지 않았어요")); } catch (_) { /* 기본 색 */ } }
    const t = find(pick[slot === "light" ? "termLight" : "termDark"], "terminalThemes");
    if (t) { try { look.term[slot] = (await content(t.p.id, t.p.hash, "terminal", t.key)).colors; any = true; } catch (_) { /* 기본 */ } }
  }
  if (my !== applying) return;
  const next = any ? look : null;
  if (JSON.stringify(next) !== JSON.stringify(getLook())) setLook(next);
  const ic = find(pick.icons, "iconThemes"); let pack = null;
  if (ic) { try { pack = await content(ic.p.id, ic.p.hash, "icons", ic.key); } catch (_) { pack = null; } }
  if (my !== applying) return;
  setIconPack(pack);
  const syn = [];
  for (const p of live) for (const s of p.syntaxes) { try { const d = await content(p.id, p.hash, "syntax", s.id); syn.push({ ...s, id: `${p.id}/${s.id}`, plugin: p.name, grammars: d.grammars, configuration: d.configuration }); } catch (_) { /* 그 문법만 빠진다 */ } }
  if (my !== applying) return;
  setSyntaxes(syn); refreshLanguages();
  emit();
}
let loading = null;
/** 데몬에서 다시 읽어 입힌다 — 시작할 때, 설치·켜기·끄기·지우기 뒤. */
export function refreshPlugins() {
  if (loading) return (loading = loading.then(run, run));
  return (loading = run());
}
async function run() {
  const h = localHost();
  if (h == null || hostHasPlugins(h) !== true) return;
  let r; try { r = await taskRpc("task.plugin.data", {}, h); } catch (_) { return; }   // 못 읽으면 지금 모습 그대로
  const gone = live.filter((p) => !r.plugins.some((x) => x.id === p.id && x.hash === p.hash)).map((p) => p.id);
  live = r.plugins;
  for (const id of gone) stopFrames(id);
  await applyAll();
}
/** 켜고 끄는 즉시(데몬 응답을 기다리는 사이에도 화면 플러그인은 멈춘다). */
export function dropPlugin(id) { live = live.filter((p) => p.id !== id); stopFrames(id); void applyAll(); }
export function setPick(slot, v) { pick = { ...pick, [slot]: v || null }; try { localStorage.setItem(KEY, JSON.stringify(pick)); } catch (_) { /* 이번 실행에만 */ } void applyAll(); }
/** 방금 설치한 것의 테마·아이콘을 바로 고른다(밝은/어두운 자리마다 첫 번째). */
export async function adopt(id) {
  const p = live.find((x) => x.id === id); if (!p) return;
  const n = { ...pick };
  for (const c of p.themes) { try { const th = await content(id, p.hash, "theme", c.id); if (!n[`_${th.base}`]) { n[th.base] = `${id}|${c.id}`; n[`_${th.base}`] = 1; } } catch (_) { /* 건너뜀 */ } }
  for (const c of p.terminalThemes) { try { const th = await content(id, p.hash, "terminal", c.id); const k = th.mode === "light" ? "termLight" : "termDark"; if (!n[`_${k}`]) { n[k] = `${id}|${c.id}`; n[`_${k}`] = 1; } } catch (_) { /* 건너뜀 */ } }
  if (p.iconThemes[0]) n.icons = `${id}|${p.iconThemes[0].id}`;
  for (const k of Object.keys(n)) if (k.startsWith("_")) delete n[k];
  pick = n; try { localStorage.setItem(KEY, JSON.stringify(pick)); } catch (_) { /* noop */ }
  await applyAll();
}
/** 테마·터미널 테마가 어느 자리(밝은/어두운)인지 — 고르기 목록용. */
export async function slotOf(p, kind, key) { try { const d = await content(p.id, p.hash, kind, key); return (kind === "theme" ? d.base : d.mode) || "dark"; } catch (_) { return "dark"; } }
// 화면 플러그인 쉬게 하기 — 켜진 채 앱이 죽었으면 다음 실행에서 한 번 쉰다.
const CRASH = "cpt.plugins.frame";
let resting = false;
try { resting = localStorage.getItem(CRASH) === "1"; if (resting) localStorage.removeItem(CRASH); } catch (_) { resting = false; }
export const framesResting = () => resting;
export function wakeFrames() { resting = false; emit(); }
/** 이 파일을 여는 편집기(없으면 null). 다른 PC 의 파일에는 쓰지 않는다(플러그인은 이 PC 것). */
export function editorFor(name) {
  if (resting) return null;
  return pickEditor(live.flatMap((p) => p.editors.filter((e) => e.priority !== "option").map((e) => ({ ...e, key: `${p.id}/${e.id}`, plugin: p.id, hash: p.hash, pluginName: p.name, storage: p.storage }))), name);
}
onSyntaxStopped((name) => toast(i18n.t("{name} 의 문법 강조가 멈춰 껐어요", { name })));
let booted = false;
export function bootPlugins() { if (booted) return; booted = true; const go = () => { if (hostHasPlugins(localHost()) === true && !live.length) void refreshPlugins(); }; onCapsChanged(go); go(); }
