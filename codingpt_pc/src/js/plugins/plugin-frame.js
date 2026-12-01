// 화면 플러그인 틀 — 격리 iframe(sandbox="allow-scripts", 불투명 출처, CSP default-src 'none').
//  플러그인은 열린 글만 주고받는다. 경로·다른 파일·앱 명령에 닿는 길은 없다. 봉투는 보낸 창을 확인하고 크기·빈도를 제한한다.
import { taskRpc } from "../tasks-api.js";
import { state } from "../state.js";
import { resolvedTheme, onAppearanceChange } from "../theme.js";
import { SHELL } from "./frame-shell.generated.js";
import * as i18n from "../i18n/index.js";
const host = () => (state.daemon && state.daemon.deviceId != null ? Number(state.daemon.deviceId) : null);
const frames = new Set();
const CRASH = "cpt.plugins.frame";
// 연 지 15초 안에 앱이 죽으면(무한 루프 등) 다음 실행에서 화면 플러그인을 쉬게 한다.
let markT = null;
const mark = () => { clearTimeout(markT); try { if (frames.size) { localStorage.setItem(CRASH, "1"); markT = setTimeout(() => localStorage.removeItem(CRASH), 15000); } else localStorage.removeItem(CRASH); } catch (_) { /* noop */ } };
export function stopFrames(id) { for (const f of [...frames]) if (f.o.plugin === id) f.stop(); }
const entries = new Map();     // plugin|hash|entry → html
async function entryHtml(o) {
  const k = [o.plugin, o.hash, o.entry].join("|");
  if (entries.has(k)) return entries.get(k);
  const parts = []; let off = 0;
  for (;;) { const r = await taskRpc("task.plugin.file", { id: o.plugin, path: o.entry, offset: off }, host()); const bin = atob(r.base64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); parts.push(u); off += u.length; if (r.done || !u.length) break; }
  const html = new TextDecoder().decode(await new Blob(parts).arrayBuffer());
  entries.clear(); entries.set(k, html);
  return html;
}
const VARS = { background: "--base", foreground: "--text", card: "--elevated", "card-foreground": "--text", popover: "--elevated", "popover-foreground": "--text", primary: "--text", "primary-foreground": "--base", secondary: "--elevated2", "secondary-foreground": "--text", muted: "--elevated2", "muted-foreground": "--text3", accent: "--elevated2", "accent-foreground": "--text", destructive: "--error", "destructive-foreground": "--base", border: "--border-ctrl", input: "--border-ctrl", ring: "--border-strong" };
const tokens = () => { const cs = getComputedStyle(document.documentElement); return Object.entries(VARS).map(([k, v]) => `--orca-${k}:${cs.getPropertyValue(v).trim().replace(/[{}<>;]/g, "")}`).join(";") + ";--orca-radius:8px"; };
const size = (v) => { if (v == null) return 0; if (typeof v === "string") return v.length; if (v instanceof ArrayBuffer) return v.byteLength; try { return JSON.stringify(v).length; } catch (_) { return Infinity; } };
/**
 * 틀 하나. o = { plugin, hash, entry, title, surface:'editor'|'panel', storage }
 *  편집기: o.doc() → { version, readOnly, content, fileType } · o.edit({baseVersion, content}) → { version } 또는 던짐 · o.onSave()
 */
export class PluginFrame {
  constructor(parent, o) {
    this.o = o; this.dead = false; this.times = []; this.edits = []; this.flushes = new Map(); this.seq = 0; this.ready = false;
    this.el = document.createElement("div"); this.el.className = "plf"; parent.append(this.el);
    this.el.textContent = i18n.t("불러오는 중…");
    frames.add(this); mark();
    this._msg = (e) => { if (this.fr && e.source === this.fr.contentWindow) this._recv(e.data); };
    window.addEventListener("message", this._msg);
    this._off = onAppearanceChange(() => this._post({ kind: "evt", event: "theme", payload: this._theme() }));
    entryHtml(o).then((html) => {
      if (this.dead) return;
      const th = this._theme();
      const doc = SHELL[o.surface].replaceAll("__ORCA_COLOR_SCHEME__", th.colorScheme).replace("/*__ORCA_PANEL_TOKENS__*/", () => th.tokens) + html;
      const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-scripts"); f.setAttribute("referrerpolicy", "no-referrer"); f.setAttribute("allow", ""); f.className = "plf-frame"; f.title = o.title || "";
      f.srcdoc = doc; this.fr = f; this.el.replaceChildren(f);
      // 다른 주소로 옮겨 가면(틀 밖으로 나가면) 끝낸다.
      //  (칸을 옮겨 iframe 이 다시 읽히는 것은 ready 가 다시 온다 — 그때는 글을 다시 보내고 이어 간다.)
      let loads = 0; f.addEventListener("load", () => { if (++loads > 1) { this.ready = false; setTimeout(() => { if (!this.ready && !this.dead && f.isConnected) this.stop(i18n.t("플러그인이 다른 화면으로 옮겨 가려 해 멈췄어요")); }, 4000); } });
    }, (e) => { if (!this.dead) this.el.textContent = i18n.t("플러그인을 열 수 없어요") + " · " + String((e && e.message) || e).slice(0, 160); });
  }
  _theme() { return { colorScheme: resolvedTheme() === "light" ? "light" : "dark", tokens: tokens() }; }
  _post(m, tr) { try { this.fr?.contentWindow?.postMessage({ orca: 1, ...m }, "*", tr || []); } catch (_) { /* 치워짐 */ } }
  _fail(id, code, message) { this._post({ kind: "res", id, error: { code, message: message || code, retryable: code === "conflict" || code === "rate_limited" } }); }
  _rate(list, max) { const now = Date.now(); while (list.length && now - list[0] > 10000) list.shift(); if (list.length >= max) return false; list.push(now); return true; }
  async _recv(m) {
    if (this.dead || !m || typeof m !== "object" || m.orca !== 1) return;
    const isEdit = m.kind === "req" && m.method === "editor.applyEdit";
    if (!isEdit && size(m.kind === "req" ? m.params : m.payload ?? m.result) > 64 * 1024) { if (m.kind === "req") this._fail(m.id, "too_large"); return; }
    if (!this._rate(isEdit ? this.edits : this.times, isEdit ? 60 : 120)) { if (m.kind === "req") this._fail(m.id, "rate_limited"); return; }
    if (m.kind === "evt") {
      if (m.event === "ready") { this.ready = true; const methods = this.o.storage ? ["storage.get", "storage.set", "storage.delete", "storage.keys"] : []; this._post({ kind: "evt", event: "hello", payload: { protocol: 1, surface: this.o.surface, api: { major: 1, minor: 0 }, methods, theme: this._theme(), locale: document.documentElement.lang || navigator.language } }); this.sendDoc(); }
      else if (m.event === "editor.keydown" && this.o.surface === "editor") { const p = m.payload || {}; if ((p.metaKey || p.ctrlKey) && !p.altKey && !p.shiftKey && p.code === "KeyS") this.o.onSave?.(); }
      return;
    }
    if (m.kind === "res") { const f = this.flushes.get(m.id); if (f) { this.flushes.delete(m.id); f(); } return; }
    if (m.kind !== "req" || !Number.isSafeInteger(m.id)) return;
    if (isEdit) {
      if (this.o.surface !== "editor") { this._fail(m.id, "unknown_method"); return; }
      const p = m.params || {}, c = p.content || {};
      const good = Number.isSafeInteger(p.baseVersion) && ((c.kind === "text" && typeof c.text === "string") || (c.kind === "bytes" && c.bytes instanceof ArrayBuffer));
      if (!good) { this._fail(m.id, "invalid_params"); return; }
      if ((c.kind === "text" ? c.text.length : c.bytes.byteLength) > 64 * 1024 * 1024) { this._fail(m.id, "too_large"); return; }
      try { this._post({ kind: "res", id: m.id, result: this.o.edit(p) }); } catch (e) { this._fail(m.id, (e && e.code) || "action_failed", String((e && e.message) || e)); }
      return;
    }
    const s = /^storage\.(get|set|delete|keys)$/.exec(m.method || "");
    if (!s) { this._fail(m.id, "not_permitted", "CodingPT 는 이 기능을 제공하지 않아요"); return; }
    if (!this.o.storage) { this._fail(m.id, "capability_denied"); return; }
    try {
      const p = m.params || {}; const r = await taskRpc("task.plugin.storage", { id: this.o.plugin, op: s[1], key: p.key, value: p.value }, host());
      this._post({ kind: "res", id: m.id, result: s[1] === "get" ? r.value : s[1] === "keys" ? r.keys : null });
    } catch (e) { this._fail(m.id, "action_failed", String((e && e.message) || e)); }
  }
  /** 글을 보낸다(처음·바깥에서 바뀌었을 때). */
  sendDoc() { if (this.ready && this.o.surface === "editor") { const d = this.o.doc(); this._post({ kind: "evt", event: "editor.document", payload: d }); } }
  /** 저장 전에 아직 안 보낸 편집을 달라고 한다(1초). */
  flush() { if (!this.ready || this.dead) return Promise.resolve(); const id = ++this.seq; return new Promise((res) => { const t = setTimeout(() => { this.flushes.delete(id); res(); }, 1000); this.flushes.set(id, () => { clearTimeout(t); res(); }); this._post({ kind: "req", id, method: "editor.flush" }); }); }
  stop(note) {
    if (this.dead) return; this.dead = true;
    window.removeEventListener("message", this._msg); this._off();
    if (this.fr) { this.fr.srcdoc = ""; this.fr.remove(); this.fr = null; }
    frames.delete(this); if (!frames.size) mark();
    this.el.textContent = note || i18n.t("플러그인이 꺼졌어요"); this.o.onStop?.();
  }
}
