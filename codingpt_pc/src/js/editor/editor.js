// 편집기 어댑터 — ide.js 는 이 뒤만 본다. 엔진은 Monaco(기본) 또는 CodeMirror 5(한 릴리스 동안 남긴 옛 편집기).
//  글(Doc)은 엔진을 모른다: 편집기에 처음 붙을 때 모델이 생긴다 → Monaco 를 파일을 처음 열 때만 불러올 수 있다.
import { cmThemeName, onAppearanceChange } from "../theme.js";
import { editorPrefs, onEditorPrefs } from "./editor-prefs.js";
import { loadMonaco, monacoNow, langOf, applyMonacoTheme, setSyntaxResolver } from "./monaco-load.js";
import { syntaxLang } from "./textmate.js";
import { minimalEdit, sameText, isGhostInput } from "./editor-model.js";
import { basename } from "../path-utils.js";
import * as i18n from "../i18n/index.js";
const CM = window.CodeMirror;
setSyntaxResolver(syntaxLang);
let docSeq = 0;

/** 열린 글 하나 — 여러 편집기 그룹이 같은 글을 함께 본다(되돌리기 기록도 하나). */
export class Doc {
  constructor(text, path, { diff = false } = {}) {
    this.text = String(text ?? ""); this.path = path || ""; this.name = basename(this.path) || this.path; this.diff = diff;
    this.id = ++docSeq; this.refs = 1; this.model = null; this.cmRoot = null; this.cmDocs = new Map();
  }
  share() { this.refs++; return this; }
  release() {
    if (--this.refs > 0) return;
    this.text = this.getValue();
    try { this.model?.dispose(); } catch (_) { /* 이미 치워짐 */ }
    this.model = null; this.cmRoot = null; this.cmDocs.clear();
  }
  getValue() {
    if (this.model && !this.model.isDisposed()) return this.model.getValue(undefined, true);
    if (this.cmRoot) return this.cmRoot.getValue();
    return this.text;
  }
  same(text) { return sameText(this.getValue(), text); }
  setValue(text) {
    const t = String(text ?? "");
    if (this.model && !this.model.isDisposed()) {
      const m = this.model, cur = m.getValue(); const bare = t.replace(/^﻿/, "");
      const e = minimalEdit(cur, /\r\n/.test(cur) === /\r\n/.test(bare) ? bare : bare.replace(/\r\n?/g, "\n").replace(/\n/g, m.getEOL()));
      if (!e) return;
      m.pushStackElement();
      const a = m.getPositionAt(e.start), b = m.getPositionAt(e.end);
      m.pushEditOperations([], [{ range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, text: e.text, forceMoveMarkers: true }], () => null);
      m.pushStackElement();
    } else if (this.cmRoot) this.cmRoot.setValue(t);
    else this.text = t;
  }
  monacoModel(monaco) {
    if (this.cmRoot) { this.text = this.cmRoot.getValue(); this.cmRoot = null; this.cmDocs.clear(); }
    if (!this.model || this.model.isDisposed()) {
      const uri = monaco.Uri.from({ scheme: "cpt", path: `/${this.id}/${this.name || "file"}` });
      this.model = monaco.editor.createModel(this.text, this.diff ? "diff" : langOf(this.name), uri);
      this.model.__cptName = this.diff ? "" : this.name;
    }
    return this.model;
  }
  cmDoc(ed, mode) {
    if (this.model) { this.text = this.getValue(); try { this.model.dispose(); } catch (_) { /* noop */ } this.model = null; }
    if (!this.cmRoot) { this.cmRoot = CM.Doc(this.text, mode); this.cmDocs.set(ed, this.cmRoot); }
    if (!this.cmDocs.has(ed)) this.cmDocs.set(ed, this.cmRoot.linkedDoc({ sharedHist: true, mode }));
    return this.cmDocs.get(ed);
  }
}

export function cmModeFor(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  switch (ext) {
    case "js": case "mjs": case "cjs": return "javascript";
    case "ts": return { name: "javascript", typescript: true };
    case "jsx": case "tsx": return "jsx";
    case "json": return { name: "javascript", json: true };
    case "py": return "python";
    case "css": case "scss": case "less": return "css";
    case "html": case "htm": case "vue": case "svelte": return "htmlmixed";
    case "xml": case "svg": return "xml";
    case "md": case "markdown": return "markdown";
    case "sh": case "bash": case "zsh": return "shell";
    case "c": case "h": return "text/x-csrc";
    case "cpp": case "cc": case "hpp": return "text/x-c++src";
    case "java": return "text/x-java";
    case "go": return "text/x-go";
    case "rs": return "text/x-rustsrc";
    default: return "text/plain";
  }
}

/** 옛 편집기(CodeMirror 5) — 종전 ide.js 의 설정 그대로. */
class ClassicEditor {
  constructor(host, on) {
    this.kind = "classic"; this.doc = null;
    this.cm = CM(host, {
      value: "", mode: "javascript", theme: cmThemeName(),
      lineNumbers: true, autoCloseBrackets: true, matchBrackets: true, styleActiveLine: true,
      indentUnit: 2, tabSize: 2, lineWrapping: !!editorPrefs().wrap,
      hintOptions: { completeSingle: false },
      extraKeys: {
        "Cmd-S": () => on.save(), "Ctrl-S": () => on.save(),
        "Cmd-/": "toggleComment", "Ctrl-/": "toggleComment",
        "Ctrl-Space": "autocomplete", "Alt-/": "autocomplete",
        "Cmd-Z": (cm) => cm.undo(), "Ctrl-Z": (cm) => cm.undo(),
        "Shift-Cmd-Z": (cm) => cm.redo(), "Shift-Ctrl-Z": (cm) => cm.redo(),
        "Cmd-Y": (cm) => cm.redo(), "Ctrl-Y": (cm) => cm.redo(),
        // VSCode 식 줄 단위 undo — Enter 마다 병합 체인을 끊는다(CM5 는 1250ms 안 입력을 한 단계로 묶는다).
        "Enter": (cm) => { cm.execCommand("newlineAndIndent"); cm.getDoc().changeGeneration(true); },
      },
    });
    this.cm.on("change", () => on.change());
    this.cm.on("inputRead", (cm, change) => {
      if (cm.state.completionActive) return;
      const ch = change.text && change.text[change.text.length - 1];
      if (ch && /[\w.@$#-]/.test(ch) && cm.showHint) cm.showHint({ completeSingle: false });
    });
    this.cm.on("focus", () => on.focus());
  }
  show(doc, { readOnly = false } = {}) {
    this.doc = doc;
    const mode = doc.diff ? "diff" : cmModeFor(doc.name);
    this.cm.swapDoc(doc.cmDoc(this, mode));
    this.cm.setOption("mode", mode); this.cm.setOption("readOnly", !!readOnly);
    this.refresh();
  }
  clear() { this.doc = null; this.cm.swapDoc(CM.Doc("", "text/plain")); }
  refresh() { setTimeout(() => { try { this.cm.refresh(); } catch (_) { /* 치워짐 */ } }, 0); }
  focus() { this.cm.focus(); }
  selection() { return this.cm.getSelection(); }
  cursor() { const c = this.cm.getCursor(); return { line: c.line, ch: c.ch }; }
  goto(line) { this.cm.setCursor({ line, ch: 0 }); this.cm.scrollIntoView({ line, ch: 0 }, 120); this.cm.focus(); }
  view() { return { cur: this.cm.getCursor(), sc: this.cm.getScrollInfo() }; }
  restore(v) { try { this.cm.setCursor(v.cur); this.cm.scrollTo(v.sc.left, v.sc.top); } catch (_) { /* 줄이 줄었다 */ } }
  setTheme() { this.cm.setOption("theme", cmThemeName()); }
  find() { return false; }
  dispose() { const d = this.doc; try { const l = d && d.cmDocs.get(this); if (l && l !== d.cmRoot) d.cmRoot?.unlinkDoc(l); d?.cmDocs.delete(this); } catch (_) { /* noop */ } try { this.cm.getWrapperElement().remove(); } catch (_) { /* noop */ } }
}

class MonacoEditor {
  constructor(host, on) {
    this.kind = "monaco"; this.host = host; this.on = on; this.doc = null; this.ed = null; this.views = new WeakMap();
    this.pend = {};           // 아직 안 떴을 때 부탁받은 일: readOnly · focus · line
    this.note = null; this.dead = false;
  }
  async _boot() {
    if (this.ed || this._booting) return;
    this._booting = true;
    this.note = document.createElement("div"); this.note.className = "ide-ed-note"; this.note.textContent = i18n.t("편집기를 불러오는 중…");
    this.host.appendChild(this.note);
    let monaco;
    try { monaco = await loadMonaco(); }
    catch (e) {
      this._booting = false;
      if (this.dead) return;
      this.note?.remove(); this.note = null;
      this.on.fail?.(e); return;
    }
    this._booting = false;
    if (this.dead) return;
    this.note?.remove(); this.note = null;
    const p = editorPrefs();
    const el = this.box = document.createElement("div"); el.className = "ide-monaco"; this.host.appendChild(el);
    this.ed = monaco.editor.create(el, {
      model: null, theme: "cpt", automaticLayout: true, minimap: { enabled: !!p.minimap }, wordWrap: p.wrap ? "on" : "off",
      ...this._font(), tabSize: 2, detectIndentation: true, scrollBeyondLastLine: false, renderLineHighlight: "line", smoothScrolling: true, padding: { top: 0 },
      fixedOverflowWidgets: true, "semanticHighlighting.enabled": true, unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: true },
      find: { addExtraSpaceOnTop: false, autoFindInSelection: "never", seedSearchStringFromSelection: "selection" },
      wordBasedSuggestions: "currentDocument", accessibilitySupport: "off", stickyScroll: { enabled: false }, dropIntoEditor: { enabled: false }, overviewRulerLanes: 2,
    });
    const { KeyMod, KeyCode } = monaco;
    this.ed.addAction({ id: "cpt.save", label: i18n.t("저장"), keybindings: [KeyMod.CtrlCmd | KeyCode.KeyS], run: () => this.on.save() });
    this.ed.addAction({ id: "cpt.suggest", label: i18n.t("자동완성"), keybindings: [KeyMod.Alt | KeyCode.Slash, KeyMod.WinCtrl | KeyCode.Space], run: (e) => e.trigger("cpt", "editor.action.triggerSuggest", {}) });
    this.ed.onDidChangeModelContent((e) => {
      // 유령 문자 — 방향키·기능키가 글자로 들어온 것. 바로 되돌린다.
      if (!e.isUndoing && !e.isRedoing && e.changes.length && e.changes.every((c) => isGhostInput(c.text) && !c.rangeLength)) {
        const m = this.ed.getModel();
        m.pushEditOperations([], e.changes.map((c) => { const a = m.getPositionAt(c.rangeOffset), b = m.getPositionAt(c.rangeOffset + c.text.length); return { range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, text: "" }; }), () => null);
        return;
      }
      this.on.change();
    });
    this.ed.onDidFocusEditorText(() => this.on.focus());
    el.addEventListener("beforeinput", (e) => { if (isGhostInput(e.data)) { e.preventDefault(); e.stopPropagation(); } }, true);
    this._unsub = [onEditorPrefs((x) => this.ed?.updateOptions({ minimap: { enabled: !!x.minimap }, wordWrap: x.wrap ? "on" : "off" })), onAppearanceChange(() => this.refresh())];
    if (this.doc) this._attach();
  }
  _font() {
    const cs = getComputedStyle(document.documentElement);
    const size = parseFloat(cs.getPropertyValue("--cpt-ide-font")) || 12.5;
    return { fontSize: size, lineHeight: Math.ceil(size * 1.45), fontFamily: cs.getPropertyValue("--mono-font").trim() || "Menlo, monospace" };
  }
  show(doc, { readOnly = false } = {}) {
    this._keep();
    this.doc = doc; this.pend.readOnly = !!readOnly;
    if (this.ed) this._attach(); else void this._boot();
  }
  _keep() { try { const m = this.ed?.getModel(); if (m) this.views.set(m, this.ed.saveViewState()); } catch (_) { /* noop */ } }
  _attach() {
    const m = this.doc.monacoModel(monacoNow());
    if (this.ed.getModel() !== m) { this.ed.setModel(m); const v = this.views.get(m); if (v) this.ed.restoreViewState(v); }
    this.ed.updateOptions({ readOnly: !!this.pend.readOnly });
    this.box.style.display = "";
    if (this.pend.line != null) { const l = this.pend.line; this.pend.line = null; this.goto(l); }
    else if (this.pend.focus) this.ed.focus();
    this.pend.focus = false;
  }
  clear() { this._keep(); this.doc = null; this.pend = {}; try { this.ed?.setModel(null); } catch (_) { /* noop */ } }
  refresh() { setTimeout(() => { try { this.ed?.updateOptions(this._font()); this.ed?.layout(); } catch (_) { /* 치워짐 */ } }, 0); }
  focus() { if (this.ed && this.ed.getModel()) this.ed.focus(); else this.pend.focus = true; }
  selection() { const s = this.ed?.getSelection(), m = this.ed?.getModel(); return s && m ? m.getValueInRange(s) : ""; }
  cursor() { const p = this.ed?.getPosition(); return p ? { line: p.lineNumber - 1, ch: p.column - 1 } : { line: 0, ch: 0 }; }
  goto(line) {
    if (!this.ed || !this.ed.getModel()) { this.pend.line = line; return; }
    const n = Math.min(line + 1, this.ed.getModel().getLineCount());
    this.ed.setPosition({ lineNumber: n, column: 1 }); this.ed.revealLineInCenterIfOutsideViewport(n); this.ed.focus();
  }
  view() { return null; }      // 최소 편집으로 넣어 커서·스크롤이 저절로 남는다
  restore() {}
  setTheme() { applyMonacoTheme(); }
  find() { if (!this.ed || !this.ed.getModel()) return true; this.ed.focus(); this.ed.getAction("actions.find")?.run(); return true; }
  closeFind() { try { this.ed?.trigger("cpt", "closeFindWidget", {}); } catch (_) { /* noop */ } }
  dispose() { this.dead = true; (this._unsub || []).forEach((f) => f()); try { this.ed?.setModel(null); this.ed?.dispose(); } catch (_) { /* noop */ } this.box?.remove(); this.note?.remove(); }
}

/** 편집기 하나. Monaco 를 못 불러오면 그 자리에서 옛 편집기로 바꾼다(글은 그대로). */
export class Editor {
  constructor(host, on) {
    this.host = host; this.on = on;
    this.impl = editorPrefs().engine === "classic" ? new ClassicEditor(host, on)
      : new MonacoEditor(host, { ...on, fail: (e) => this._fallback(e) });
    this._off = onEditorPrefs((p, k) => { if (k === "engine") this.swap(p.engine); });
  }
  _fallback(e) {
    console.warn("monaco load failed", e);
    this.swap("classic"); this.on.notice?.(i18n.t("새 편집기를 불러오지 못해 이전 편집기로 열었어요."));
  }
  swap(engine) {
    const want = engine === "classic" ? "classic" : "monaco";
    if (this.impl.kind === want) return;
    const doc = this.impl.doc, opts = this.opts || {}, cur = this.impl.cursor();
    if (doc) doc.text = doc.getValue();
    this.impl.dispose();
    // 같은 글의 편집 내용을 새 엔진으로 — 되돌리기 기록은 엔진이 달라 새로 시작한다.
    if (doc) { if (want === "classic") { try { doc.model?.dispose(); } catch (_) { /* noop */ } doc.model = null; } else { doc.cmRoot = null; doc.cmDocs.clear(); } }
    this.impl = want === "classic" ? new ClassicEditor(this.host, this.on) : new MonacoEditor(this.host, { ...this.on, fail: (e) => this._fallback(e) });
    if (doc) { this.impl.show(doc, opts); this.impl.goto(cur.line); }
  }
  get cm() { return this.impl.cm || null; }   // 옛 편집기의 찾기만 쓴다
  show(doc, opts) { this.opts = opts || {}; this.impl.show(doc, opts); }
  clear() { this.impl.clear(); }
  refresh() { this.impl.refresh(); }
  focus() { this.impl.focus(); }
  selection() { return this.impl.selection(); }
  cursor() { return this.impl.cursor(); }
  goto(l) { this.impl.goto(l); }
  view() { return this.impl.view(); }
  restore(v) { if (v) this.impl.restore(v); }
  setTheme() { this.impl.setTheme(); }
  find() { return this.impl.find(); }
  closeFind() { this.impl.closeFind?.(); }
  dispose() { this._off(); this.impl.dispose(); }
}
