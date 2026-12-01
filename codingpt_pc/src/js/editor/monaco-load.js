// Monaco 를 처음 쓸 때 한 번만 불러온다 — 워커·글꼴·문구 모두 앱 안의 파일(vendor/monaco).
import { getLangSetting, effectiveLang } from "../theme.js";
import { registerTextmate, resetTextmate } from "./textmate.js";
import { editorTheme } from "./editor-theme.js";
import { extraLang } from "./editor-model.js";
const BASE = new URL("../../vendor/monaco/", import.meta.url).href;
let loading = null;
let mod = null;
const css = () => new Promise((res) => {
  const l = document.createElement("link"); l.rel = "stylesheet"; l.href = BASE + "monaco.css";
  l.onload = l.onerror = () => res(); document.head.appendChild(l);
});
const script = (src) => new Promise((res) => { const s = document.createElement("script"); s.src = src; s.onload = s.onerror = () => res(); document.head.appendChild(s); });

export function monacoNow() { return mod; }
export function loadMonaco() {
  if (loading) return loading;
  loading = (async () => {
    const W = { json: "json", css: "css", scss: "css", less: "css", html: "html", handlebars: "html", razor: "html", typescript: "ts", javascript: "ts" };
    globalThis.MonacoEnvironment = { getWorker: (_id, label) => new Worker(`${BASE}w/${W[label] || "editor"}.js`) };
    let lang = ""; try { lang = effectiveLang(getLangSetting()); } catch (_) { /* 문구만 영어 */ }
    if (lang === "ko") await script(BASE + "nls.ko.js");
    await css();
    const m = await import(BASE + "monaco.js");
    // 한 파일만 보는 편집기다 — import 를 풀 수 없어 진단은 거짓 오류만 만든다(Orca 와 같은 설정).
    const diag = { noSemanticValidation: true, noSuggestionDiagnostics: true, noSyntaxValidation: true };
    for (const d of [m.typescriptDefaults, m.javascriptDefaults]) {
      try { d.setDiagnosticsOptions(diag); d.setCompilerOptions({ ...d.getCompilerOptions(), jsx: m.JsxEmit.Preserve }); } catch (_) { /* 색은 그대로 나온다 */ }
    }
    const { monaco } = m;
    monaco.languages.register({ id: "diff", extensions: [".diff", ".patch"] });
    monaco.languages.setMonarchTokensProvider("diff", { tokenizer: { root: [[/^(\+\+\+|---|diff |index ).*$/, "keyword"], [/^@@.*$/, "type"], [/^\+.*$/, "diff.added"], [/^-.*$/, "diff.removed"], [/^.*$/, ""]] } });
    mod = monaco;
    applyMonacoTheme();
    registerTextmate(monaco);
    return monaco;
  })();
  loading.catch(() => { loading = null; });   // 다음에 다시 시도
  return loading;
}
export function applyMonacoTheme() {
  if (!mod) return;
  mod.editor.defineTheme("cpt", editorTheme());
  mod.editor.setTheme("cpt");
}
/** 플러그인 문법이 바뀌었다 — 열려 있는 글의 언어를 다시 고른다. */
export function refreshLanguages() { if (!mod) return; resetTextmate(mod); for (const m of mod.editor.getModels()) { const n = m.__cptName; if (n) { const l = langOf(n); if (l !== m.getLanguageId()) mod.editor.setModelLanguage(m, l); } } }
let syntaxOf = () => null;
export function setSyntaxResolver(f) { syntaxOf = f; }
export function langOf(name) {
  if (!mod) return "plaintext";
  const n = String(name || "").toLowerCase();
  let base = extraLang(n);
  if (!base) {
    let len = 0;
    for (const l of mod.languages.getLanguages()) {
      if ((l.filenames || []).some((f) => f.toLowerCase() === n)) { base = l.id; break; }
      for (const e of l.extensions || []) if (n.endsWith(e.toLowerCase()) && e.length > len) { base = l.id; len = e.length; }
    }
  }
  return syntaxOf(n, base || "plaintext") || base || "plaintext";
}
/** 여러 줄을 색칠한 HTML(줄마다) — diff 화면용. 못 하면 null. */
export async function colorizeLines(name, lines) {
  if (lines.length > 4000) return null;
  const m = await loadMonaco();
  const lang = langOf(name);
  if (lang === "plaintext" || lang.startsWith("plug-")) return null;
  const html = await m.editor.colorize(lines.join("\n"), lang, { tabSize: 2 });
  const out = html.split("<br/>");
  return out.length >= lines.length ? out.slice(0, lines.length) : null;
}
