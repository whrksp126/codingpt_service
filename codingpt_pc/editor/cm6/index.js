// 폰 편집기(CodeMirror 6) — CodeEditorWebView 의 HTML 안에서 돈다. 바깥 계약(window.__ide_* · post 메시지)은 옛 CodeMirror 5 판과 같다.
//  조합·커서·선택 손잡이는 OS 가 맡는다(contenteditable) → 옛 판의 손잡이·줄 번호 덧그림·숨은 입력칸 가로채기가 필요 없다.
import { EditorState, Compartment, StateEffect, StateField, RangeSetBuilder, Transaction, Prec } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, Decoration, gutter, GutterMarker, highlightSpecialChars } from "@codemirror/view";
import * as C from "@codemirror/commands";
import { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, syntaxTree, indentUnit, StreamLanguage } from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion, closeCompletion, acceptCompletion, moveCompletionSelection, completionStatus, completeAnyWord } from "@codemirror/autocomplete";
import { tags as t } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { markdown } from "@codemirror/lang-markdown";
import { xml } from "@codemirror/lang-xml";
import { sql } from "@codemirror/lang-sql";
import { php } from "@codemirror/lang-php";
import { yaml } from "@codemirror/lang-yaml";
import { sass } from "@codemirror/lang-sass";
import { vue } from "@codemirror/lang-vue";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { kotlin, csharp, dart } from "@codemirror/legacy-modes/mode/clike";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { properties } from "@codemirror/legacy-modes/mode/properties";

const sl = (m) => StreamLanguage.define(m);
function langFor(l) {
  switch (String(l || "").toLowerCase()) {
    case "js": case "mjs": case "cjs": case "javascript": case "jsx": return javascript({ jsx: true });
    case "ts": case "mts": case "cts": case "typescript": return javascript({ typescript: true });
    case "tsx": return javascript({ jsx: true, typescript: true });
    case "html": case "htm": case "svelte": case "astro": return html();
    case "vue": return vue();
    case "css": case "less": return css();
    case "scss": return sass();
    case "sass": return sass({ indented: true });
    case "json": case "jsonc": case "jsonl": case "ipynb": return json();
    case "py": case "python": return python();
    case "java": return java();
    case "c": case "h": case "cpp": case "cc": case "cxx": case "hpp": case "m": case "mm": return cpp();
    case "rs": case "rust": return rust();
    case "go": return go();
    case "md": case "markdown": case "mdx": return markdown();
    case "xml": case "svg": case "plist": return xml();
    case "sql": return sql();
    case "php": return php();
    case "yml": case "yaml": return yaml();
    case "sh": case "bash": case "zsh": case "shell": case "fish": return sl(shell);
    case "diff": case "patch": return sl(diff);
    case "toml": return sl(toml);
    case "rb": case "ruby": return sl(ruby);
    case "swift": return sl(swift);
    case "kt": case "kts": case "kotlin": case "gradle": return sl(kotlin);
    case "cs": return sl(csharp);
    case "dart": return sl(dart);
    case "dockerfile": return sl(dockerFile);
    case "ini": case "env": case "properties": case "conf": return sl(properties);
    default: return [];
  }
}
const PAL = {
  "material-darker": { dark: true, c: "#6f7a86", s: "#C3E88D", n: "#FF8A7A", k: "#C792EA", o: "#89DDFF", ty: "#FFCB6B", f: "#82AAFF", v: "#E6E6E6", p: "#9CDCFE", tag: "#F07178", at: "#C792EA", re: "#F78C6C", fg: "#EEFFFF", sel: "#3A5070", cur: "#FFCC00", ln: "#545454", add: "#C3E88D", del: "#FF5370", pop: "#262626", popfg: "#e6e6e6", popsel: "#3a3a3a" },
  "vscode-dark": { dark: true, c: "#6A9955", s: "#CE9178", n: "#B5CEA8", k: "#569CD6", o: "#D4D4D4", ty: "#4EC9B0", f: "#DCDCAA", v: "#9CDCFE", p: "#9CDCFE", tag: "#569CD6", at: "#9CDCFE", re: "#D16969", fg: "#D4D4D4", sel: "#264F78", cur: "#AEAFAD", ln: "#858585", add: "#89D185", del: "#F14C4C", pop: "#252526", popfg: "#D4D4D4", popsel: "#094771" },
  default: { dark: false, c: "#7a6a4f", s: "#a31515", n: "#116644", k: "#7a1fa2", o: "#454545", ty: "#00707a", f: "#1a4fc4", v: "#1E293B", p: "#0451a5", tag: "#117700", at: "#0000cc", re: "#b5520a", fg: "#1E293B", sel: "#BCD3F5", cur: "#0B8F63", ln: "#858585", add: "#1a7f37", del: "#cf222e", pop: "#FFFFFF", popfg: "#334155", popsel: "#DBEAFE" },
};
function themeOf(name, bg) {
  const p = PAL[name] || PAL["vscode-dark"];
  return [
    EditorView.theme({
      "&": { color: p.fg, backgroundColor: bg }, ".cm-content": { caretColor: p.cur }, ".cm-cursor, .cm-dropCursor": { borderLeftColor: p.cur },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: p.sel + " !important" }, ".cm-content ::selection": { backgroundColor: p.sel },
      ".cm-gutters": { backgroundColor: bg, color: p.ln, border: "none" }, ".cm-activeLine": { backgroundColor: p.dark ? "#ffffff0a" : "#0f172a0d" }, ".cm-activeLineGutter": { backgroundColor: "transparent" },
      ".cm-matchingBracket": { backgroundColor: "transparent !important", textDecoration: "underline" },
      ".cm-tooltip": { backgroundColor: p.pop, color: p.popfg, border: "1px solid " + (p.dark ? "#454545" : "#CBD4E0"), borderRadius: "6px" }, ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: p.popsel, color: p.popfg },
      ".cpt-debug-line": { backgroundColor: p.dark ? "#3A3000" : "#FFF3C4" }, ".cpt-goto-line": { backgroundColor: p.sel }, ".cpt-hl-range": { backgroundColor: "rgba(250,204,21,.22)" },
      ".cpt-find-match": { backgroundColor: "rgba(199,139,30,.30)" }, ".cpt-find-current": { backgroundColor: "rgba(199,139,30,.62)", outline: "1px solid #EAB308" },
    }, { dark: p.dark }),
    syntaxHighlighting(HighlightStyle.define([
      { tag: [t.comment, t.meta], color: p.c }, { tag: [t.string, t.special(t.brace)], color: p.s }, { tag: [t.number, t.bool, t.null, t.atom], color: p.n },
      { tag: [t.keyword, t.modifier, t.self], color: p.k }, { tag: [t.operator, t.punctuation], color: p.o }, { tag: [t.typeName, t.className, t.namespace], color: p.ty },
      { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: p.f }, { tag: t.variableName, color: p.v }, { tag: t.propertyName, color: p.p },
      { tag: t.tagName, color: p.tag }, { tag: t.attributeName, color: p.at }, { tag: [t.regexp, t.escape], color: p.re }, { tag: t.heading, color: p.k, fontWeight: "bold" },
      { tag: [t.link, t.url], color: p.p }, { tag: t.inserted, color: p.add }, { tag: t.deleted, color: p.del }, { tag: t.strong, fontWeight: "bold" }, { tag: t.emphasis, fontStyle: "italic" },
    ])),
  ];
}

// ── 표시(줄 강조·구간·찾기) ──
const setMarks = StateEffect.define();   // { key, ranges:[{from,to,cls}], lines:[{n,cls}] }
const markField = StateField.define({
  create: () => ({ groups: {}, deco: Decoration.none }),
  update(v, tr) {
    let groups = v.groups, changed = false;
    if (tr.docChanged) {
      groups = Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, g.map((r) => ({ ...r, from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) }))]));
      changed = true;
    }
    for (const e of tr.effects) if (e.is(setMarks)) { groups = { ...groups, [e.value.key]: e.value.ranges }; changed = true; }
    if (!changed) return v;
    const len = tr.state.doc.length; const list = [];
    for (const g of Object.values(groups)) for (const r of g) {
      if (r.line) { const l = tr.state.doc.lineAt(Math.min(r.from, len)); list.push(Decoration.line({ class: r.cls }).range(l.from)); }
      else if (r.to > r.from && r.to <= len) list.push(Decoration.mark({ class: r.cls }).range(r.from, r.to));
    }
    return { groups, deco: Decoration.set(list, true) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});
class Dot extends GutterMarker { toDOM() { const d = document.createElement("div"); d.style.cssText = "width:8px;height:8px;border-radius:50%;background:#E51400;margin:6px 2px 0 3px"; return d; } }
class Arrow extends GutterMarker { toDOM() { const d = document.createElement("div"); d.textContent = "▶"; d.style.cssText = "color:#FFCB6B;font-size:9px;margin:3px 2px 0"; return d; } }
const setBp = StateEffect.define();
const bpField = StateField.define({ create: () => ({ lines: [], active: 0 }), update: (v, tr) => { for (const e of tr.effects) if (e.is(setBp)) v = { ...v, ...e.value }; return v; } });
const bpGutter = gutter({
  markers: (view) => {
    const b = new RangeSetBuilder(); const { lines, active } = view.state.field(bpField); const n = view.state.doc.lines;
    for (const l of [...new Set([...lines, active])].filter((x) => x >= 1 && x <= n).sort((x, y) => x - y)) { const at = view.state.doc.line(l).from; b.add(at, at, l === active ? new Arrow() : new Dot()); }
    return b.finish();
  },
});

function start(cfg) {
  const post = cfg.post;
  const c = { wrap: new Compartment(), nums: new Compartment(), theme: new Compartment() };
  const numsExt = (on) => (on ? [lineNumbers({ domEventHandlers: { click: (view, l) => { post({ type: "breakpointToggle", line: view.state.doc.lineAt(l.from).number }); return false; } } }), highlightActiveLineGutter()] : []);
  let vmods = {}, chordAt = 0;
  const chordOn = () => !!(vmods.ctrl || vmods.meta);
  const runChord = (ch) => { const k = String(ch || "").toLowerCase(); if (!/[a-z]/.test(k)) return; api.shortcut(k === "z" && vmods.shift ? "y" : k); chordAt = Date.now(); post({ type: "vmodConsume" }); };
  let changeT = null, selT = null, ctxT = null, lastSel = "", hintOpen = false;
  const text = () => view.state.doc.toString();
  let eol = /\r\n/.test(cfg.value) ? "\r\n" : "\n";
  const outText = () => text().split("\n").join(eol);
  const api = {};
  const view = new EditorView({
    parent: cfg.parent,
    state: EditorState.create({
      doc: cfg.value,
      extensions: [
        c.nums.of(numsExt(cfg.lineNumbers)), bpField, bpGutter, markField,
        highlightSpecialChars(), C.history({ newGroupDelay: 800, joinToEvent: (tr, adj) => { if (!adj) return false; let nl = false; tr.changes.iterChanges((_a, _b, _c, _d, ins) => { if (ins.lines > 1) nl = true; }); return !nl; } }),
        drawSelection(), EditorState.allowMultipleSelections.of(false), indentOnInput(), indentUnit.of("  "), bracketMatching(), closeBrackets(), highlightActiveLine(),
        autocompletion({ activateOnTyping: true, icons: false }), EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
        langFor(cfg.language), c.wrap.of(cfg.wrap ? EditorView.lineWrapping : []), c.theme.of(themeOf(cfg.theme, cfg.bg)),
        EditorState.readOnly.of(!!cfg.readOnly), EditorView.editable.of(!cfg.readOnly),
        EditorView.contentAttributes.of({ autocorrect: "off", autocapitalize: "off", autocomplete: "off", spellcheck: "false" }),
        // 특수키 패널에서 ⌃/⌘ 를 켠 채 글자를 치면 단축키 — 조합 입력(삼성 IME)은 취소할 수 없어 편집 자체를 버린다.
        EditorState.transactionFilter.of((tr) => {
          if (!tr.docChanged || !tr.isUserEvent("input")) return tr;
          if (chordOn()) {
            let ch = ""; tr.changes.iterChanges((fa, ta, _fb, _tb, ins) => { const was = tr.startState.sliceDoc(fa, ta), now = ins.toString(); let i = 0; while (i < was.length && was[i] === now[i]) i++; ch = now.slice(i).slice(-1) || ch; });
            if (Date.now() - chordAt > 220) setTimeout(() => runChord(ch), 0);
            return [];
          }
          if (Date.now() - chordAt < 220) return [];
          return tr;
        }),
        Prec.highest(EditorView.domEventHandlers({
          keydown: (e) => {
            if (!(e.ctrlKey || e.metaKey)) return false;
            const k = e.key && e.key.length === 1 ? e.key.toLowerCase() : "";
            if ("azyscfdxv".indexOf(k) < 0 && typeof window.__cptAppKey === "function") { const ak = window.__cptAppKey(e); if (ak) { e.preventDefault(); post({ type: "appKey", combo: ak }); return true; } }
            if (/^[a-z]$/.test(k) && "azyscfdxv".indexOf(k) >= 0) { e.preventDefault(); api.shortcut(k === "z" && e.shiftKey ? "y" : k); return true; }
            return false;
          },
          beforeinput: (e) => { if (chordOn() && e.inputType === "insertText" && /^[a-z]$/i.test(e.data || "")) { e.preventDefault(); runChord(e.data); return true; } return false; },
          focus: () => { post({ type: "focus", focused: true }); return false; },
          blur: () => { post({ type: "focus", focused: false }); return false; },
        })),
        keymap.of([...closeBracketsKeymap, ...completionKeymap, C.indentWithTab, ...C.defaultKeymap, ...C.historyKeymap]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) { clearTimeout(changeT); changeT = setTimeout(() => { changeT = null; post({ type: "change", value: outText() }); }, 150); if (find.q) { find.list = scan(find.q, find.cs); } }
          if (u.selectionSet || u.docChanged) { clearTimeout(selT); selT = setTimeout(emitSel, 120); clearTimeout(ctxT); ctxT = setTimeout(emitCtx, 100); }
          const open = completionStatus(u.state) === "active";
          if (open !== hintOpen) { hintOpen = open; post({ type: "hint", open }); }
        }),
      ],
    }),
  });
  // 화면이 사라지기 직전(탭 전환) 마지막 글자를 잃지 않게.
  window.addEventListener("pagehide", () => { if (changeT) post({ type: "change", value: outText() }); });

  const emitSel = () => {
    const s = view.state.selection.main;
    if (!s.empty) { const d = view.state.doc; post({ type: "selection", startLine: d.lineAt(s.from).number, endLine: d.lineAt(s.to).number, code: view.state.sliceDoc(s.from, s.to) }); lastSel = "1"; }
    else if (lastSel) { post({ type: "selection", startLine: 0, endLine: 0, code: "" }); lastSel = ""; }
  };
  const modeOf = () => {
    const l = String(cfg.language || "").toLowerCase();
    if (/^(html?|xml|svg|vue|svelte|plist)$/.test(l)) return "xml"; if (/^(css|scss|less|sass)$/.test(l)) return "css";
    if (/^(m?[jt]sx?|cjs|cts|javascript|typescript)$/.test(l)) return "javascript"; if (/^(py|python)$/.test(l)) return "python"; if (/^jsonc?$/.test(l)) return "json"; return "plaintext";
  };
  const classify = () => {
    try {
      const head = view.state.selection.main.head; const ln = view.state.doc.lineAt(head); const before = ln.text.slice(0, head - ln.from);
      const names = []; let openTag = "";
      for (let n = syntaxTree(view.state).resolveInner(head, -1); n; n = n.parent) {
        names.push(n.name);
        if (!openTag && n.name === "Element") { const tn = n.firstChild && n.firstChild.getChild("TagName"); if (tn) openTag = view.state.sliceDoc(tn.from, tn.to); }
      }
      const has = (re) => names.some((x) => re.test(x));
      let mode = modeOf();
      if (mode === "xml" && names.includes("Script")) mode = "javascript"; else if (mode === "xml" && names.includes("StyleSheet")) mode = "css";
      const tt = has(/Comment/) ? "comment" : has(/^RegExp|TemplateString/) ? "string-2" : has(/^(String|AttributeValue|StringLiteral)/) ? "string" : null;
      const out = { mode, scope: "unknown", tokenType: tt };
      if (mode === "xml") {
        if (openTag) { out.tagName = openTag; out.closeTag = "</" + openTag + ">"; }
        const inTag = has(/^(OpenTag|SelfClosingTag|StartTag)$/);
        out.scope = /<\/[A-Za-z0-9-]*$/.test(before) ? "before-close" : /<[A-Za-z0-9-]*$/.test(before) ? "tag-open" : has(/AttributeValue/) ? "attr-value" : has(/AttributeName/) ? "attr-name" : inTag ? "inside-tag" : "tag-content";
      } else if (mode === "css") {
        if (tt === "string") out.scope = "css-string";
        else {
          const seg = view.state.sliceDoc(Math.max(0, head - 2000), head).replace(/\/\*[^]*?\*\//g, ""); const last = Math.max(seg.lastIndexOf("{"), seg.lastIndexOf("}"), seg.lastIndexOf(";"));
          out.scope = seg.lastIndexOf("{") <= seg.lastIndexOf("}") ? "selector" : seg.slice(last + 1).includes(":") ? "value" : "property-name";
        }
      } else if (mode === "javascript") {
        out.scope = tt === "comment" ? "comment" : tt === "string" ? "string" : tt === "string-2" ? (has(/TemplateString/) ? "template-literal" : "regex")
          : /[A-Za-z0-9_$\)\]]\s*\.[A-Za-z_$]*$/.test(before) ? "member-access" : /(\(|,|=|\[|:|return)\s*\{[^{}]*$/.test(before) ? "object-literal" : has(/ArgList/) || /\([^()]*$/.test(before) ? "call-args" : "statement";
      } else if (mode === "python") out.scope = tt === "comment" ? "comment" : tt === "string" ? "string" : "statement";
      return out;
    } catch (_) { return { mode: "plaintext", scope: "unknown", tokenType: null }; }
  };
  let ctxKey = "";
  const emitCtx = () => { const x = classify(); const k = [x.mode, x.scope, x.tokenType, x.closeTag].join("|"); if (k === ctxKey) return; ctxKey = k; post({ type: "ctx", ...x }); };

  // ── 파일 안 찾기 ──
  const find = { q: "", cs: false, list: [], i: -1 };
  function scan(q, cs) { if (!q) return []; const hay = cs ? text() : text().toLowerCase(); const n = cs ? q : q.toLowerCase(); const out = []; for (let p = hay.indexOf(n); p >= 0 && out.length < 5000; p = hay.indexOf(n, p + (n.length || 1))) out.push({ from: p, to: p + q.length }); return out; }
  const paintFind = (go = true) => {
    view.dispatch({ effects: setMarks.of({ key: "find", ranges: find.list.map((r, i) => ({ ...r, cls: i === find.i ? "cpt-find-current" : "cpt-find-match" })) }), annotations: Transaction.addToHistory.of(false) });
    const m = find.list[find.i]; if (m && go) view.dispatch({ selection: { anchor: m.from }, effects: EditorView.scrollIntoView(m.from, { y: "center" }) });
    post({ type: "find", idx: find.list.length ? find.i + 1 : 0, total: find.list.length });
  };
  const step = (d) => { if (!find.list.length) return; find.i = (find.i + d + find.list.length) % find.list.length; paintFind(); };
  const marks = (key, ranges) => view.dispatch({ effects: setMarks.of({ key, ranges }) });
  const posOf = (line, col) => { const l = view.state.doc.line(Math.max(1, Math.min(line | 0, view.state.doc.lines))); return Math.min(l.to, l.from + Math.max(0, (col | 0) - 1)); };
  const run = (cmd) => { cmd(view); view.focus(); };

  Object.assign(api, {
    insert(s, caret) { const r = view.state.selection.main; const ins = String(s).replace(/\r\n?/g, "\n"); view.dispatch({ changes: { from: r.from, to: r.to, insert: ins }, selection: { anchor: Math.max(0, r.from + ins.length + (typeof caret === "number" ? caret : 0)) }, scrollIntoView: true, annotations: Transaction.userEvent.of("paste") }); view.focus(); emitCtx(); },
    move(d) { run({ left: C.cursorCharLeft, right: C.cursorCharRight, up: C.cursorLineUp, down: C.cursorLineDown }[d] || C.cursorCharRight); emitCtx(); },
    setVmods(m) { vmods = m || {}; },
    focus() { view.focus(); }, blur() { view.contentDOM.blur(); },
    setImeSuppressed(on) { view.contentDOM.setAttribute("inputmode", on ? "none" : "text"); },
    refocusKeyboard() { view.contentDOM.blur(); setTimeout(() => view.focus(), 0); },
    key(name, m, os) {
      m = m || {}; const mac = os === "mac"; const word = mac ? !!m.alt : !!(m.ctrl || m.alt), line = mac && !!m.meta, doc = !!(m.ctrl || m.meta), s = !!m.shift;
      if (name === "Escape") { if (!closeCompletion(view)) C.simplifySelection(view); view.focus(); return; }
      if (name === "Tab") { if (!m.shift && acceptCompletion(view)) return; run(m.shift ? C.indentLess : view.state.selection.main.empty ? C.insertTab : C.indentMore); return; }
      if (name === "Enter") { run(C.insertNewlineAndIndent); return; }
      if (name === "Backspace") { run(word ? C.deleteGroupBackward : C.deleteCharBackward); return; }
      if (name === "Delete") { run(word ? C.deleteGroupForward : C.deleteCharForward); return; }
      const p = (a, b) => (s ? b : a);
      const cmd = { ArrowLeft: line ? p(C.cursorLineBoundaryLeft, C.selectLineBoundaryLeft) : word ? p(C.cursorGroupLeft, C.selectGroupLeft) : p(C.cursorCharLeft, C.selectCharLeft),
        ArrowRight: line ? p(C.cursorLineBoundaryRight, C.selectLineBoundaryRight) : word ? p(C.cursorGroupRight, C.selectGroupRight) : p(C.cursorCharRight, C.selectCharRight),
        ArrowUp: line ? p(C.cursorDocStart, C.selectDocStart) : p(C.cursorLineUp, C.selectLineUp), ArrowDown: line ? p(C.cursorDocEnd, C.selectDocEnd) : p(C.cursorLineDown, C.selectLineDown),
        Home: doc ? p(C.cursorDocStart, C.selectDocStart) : p(C.cursorLineBoundaryLeft, C.selectLineBoundaryLeft), End: doc ? p(C.cursorDocEnd, C.selectDocEnd) : p(C.cursorLineBoundaryRight, C.selectLineBoundaryRight),
        PageUp: p(C.cursorPageUp, C.selectPageUp), PageDown: p(C.cursorPageDown, C.selectPageDown) }[name];
      if (cmd) { run(cmd); emitCtx(); }
    },
    shortcut(a0) {
      const a = String(a0 || "").toLowerCase(); const sel = view.state.selection.main;
      if (a === "a" || a === "selectall") C.selectAll(view);
      else if (a === "z" || a === "undo") C.undo(view);
      else if (a === "y" || a === "redo") C.redo(view);
      else if (a === "s" || a === "save") { if (changeT) { clearTimeout(changeT); changeT = null; post({ type: "change", value: outText() }); } post({ type: "shortcut", action: "save" }); }
      else if (a === "f" || a === "find") post({ type: "shortcut", action: "find" });
      else if (a === "d" || a === "dup") C.copyLineDown(view);
      else if (a === "c" || a === "copy" || a === "x" || a === "cut") { if (!sel.empty) { post({ type: "clip", op: "write", text: view.state.sliceDoc(sel.from, sel.to) }); if (a === "x" || a === "cut") view.dispatch(view.state.replaceSelection("")); } }
      else if (a === "v" || a === "paste") post({ type: "clip", op: "read" });
      view.focus();
    },
    // 바깥 변경 — 다른 가운데만 바꿔 커서·스크롤·되돌리기 기록을 남긴다.
    setValue(s) {
      if (/\r\n/.test(s)) eol = "\r\n"; else if (/\n/.test(s)) eol = "\n";
      const b = String(s).replace(/\r\n?/g, "\n"), a = text(); if (a === b) return;
      const max = Math.min(a.length, b.length); let i = 0; while (i < max && a[i] === b[i]) i++; let e = 0; while (e < max - i && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
      view.dispatch({ changes: { from: i, to: a.length - e, insert: b.slice(i, b.length - e) } });
    },
    setWrap(on) { view.dispatch({ effects: c.wrap.reconfigure(on ? EditorView.lineWrapping : []) }); },
    setLineNumbers(on) { view.dispatch({ effects: c.nums.reconfigure(numsExt(on)) }); },
    setFont(px) { view.dom.style.fontSize = px + "px"; view.requestMeasure(); },
    setFontFamily(ff) { const ap = () => { view.scrollDOM.style.fontFamily = ff; view.contentDOM.style.fontFamily = ff; view.requestMeasure(); }; if (document.fonts && document.fonts.load) document.fonts.load("13px " + ff).then(ap).catch(ap); else ap(); },
    setTheme(name, bg) { document.documentElement.style.background = bg; document.body.style.background = bg; view.dispatch({ effects: c.theme.reconfigure(themeOf(name, bg)) }); },
    highlightLine(n) { const ok = n >= 1 && n <= view.state.doc.lines; view.dispatch({ effects: [setBp.of({ active: ok ? n : 0 }), setMarks.of({ key: "debug", ranges: ok ? [{ from: posOf(n), to: posOf(n), line: true, cls: "cpt-debug-line" }] : [] }), ...(ok ? [EditorView.scrollIntoView(posOf(n), { y: "center" })] : [])] }); },
    clearHighlight() { api.highlightLine(0); },
    gotoLine(l, col) { const p = posOf(l, col); view.dispatch({ selection: { anchor: p }, effects: [EditorView.scrollIntoView(p, { y: "center" }), setMarks.of({ key: "goto", ranges: [{ from: p, to: p, line: true, cls: "cpt-goto-line" }] })] }); setTimeout(() => marks("goto", []), 1300); },
    find(q, o) { find.q = q || ""; find.cs = !!(o && o.caseSensitive); find.list = scan(find.q, find.cs); find.i = find.list.length ? 0 : -1; paintFind(); },
    findNext() { step(1); }, findPrev() { step(-1); },
    replaceCurrent(s) { const m = find.list[find.i]; if (!m) return; view.dispatch({ changes: { ...m, insert: s || "" } }); find.list = scan(find.q, find.cs); find.i = find.list.length ? Math.min(find.i, find.list.length - 1) : -1; paintFind(); },
    replaceAll(s) { if (!find.list.length) return; view.dispatch({ changes: find.list.map((m) => ({ ...m, insert: s || "" })) }); find.list = scan(find.q, find.cs); find.i = find.list.length ? 0 : -1; paintFind(); },
    clearSearch() { find.q = ""; find.list = []; find.i = -1; paintFind(false); },
    setHighlights(rs) { const a = (rs || []).map((r) => ({ from: posOf(r.startLine, r.startColumn), to: posOf(r.endLine, r.endColumn), cls: "cpt-hl-range" })); marks("hl", a); if (a.length) view.dispatch({ effects: EditorView.scrollIntoView(a[0].from, { y: "center" }) }); },
    setBreakpoints(ls) { view.dispatch({ effects: setBp.of({ lines: ls || [] }) }); },
    triggerHint() { startCompletion(view); },
    hintNav(a) { if (a === "up") moveCompletionSelection(false)(view); else if (a === "down") moveCompletionSelection(true)(view); else if (a === "pick") acceptCompletion(view); else if (a === "close") closeCompletion(view); },
  });
  for (const k of Object.keys(api)) window["__ide_" + k] = (...args) => { try { return api[k](...args); } catch (e) { post({ type: "error", message: k + ": " + String((e && e.message) || e) }); } };
  let lastIx = 0;
  document.addEventListener("touchstart", () => { const n = Date.now(); if (n - lastIx > 1200) { lastIx = n; post({ type: "interact" }); } }, true);
  emitCtx();
  return view;
}
window.CptEditor6 = { start };
