// 문법 플러그인 ↔ Monaco — 색칠은 워커(vendor/monaco/w/textmate.js)가 하고 여기서는 semantic token 으로 넘긴다.
//  2초 동안 소식이 없거나 죽은 워커는 끝내고 그 언어는 색 없이 둔다(화면은 멈추지 않는다). 다시 켜면 새로 시작한다.
import { pickSyntax, KEEP_LANGS } from "./editor-model.js";
export const LEGEND = ["comment", "string", "number", "keyword", "operator", "type", "function", "variable", "property", "tag", "attribute", "regexp", "constant", "invalid", "parameter", "namespace"];
const MAX_CHARS = 500000, MAX_LINES = 20000, SILENCE = 2000;
let list = [];              // [{ id, lang, plugin, scope, extensions, filenames, grammars, configuration }]
let worker = null, seq = 0;
const wait = new Map();
const dead = new Set();     // 멈춘 언어
let onDead = () => {};
export function onSyntaxStopped(f) { onDead = f; }
const registered = new Set();
export function setSyntaxes(next) { list = (next || []).map((s) => ({ ...s, lang: "plug-" + s.id.replace(/[^a-z0-9]+/gi, "-") })); dead.clear(); killWorker(); }
export function syntaxLang(name, base) {
  if (KEEP_LANGS.has(base) && !/\.jspf?$/.test(name)) return null;
  const s = pickSyntax(list.filter((x) => !dead.has(x.lang)), name);
  return s ? s.lang : null;
}
function killWorker() { if (worker) { worker.terminate(); worker = null; } for (const [, w] of wait) { clearTimeout(w.t); w.res(null); } wait.clear(); }
function ask(s, text) {
  if (!worker) {
    worker = new Worker(new URL("../../vendor/monaco/w/textmate.js", import.meta.url).href);
    worker.onmessage = (ev) => {
      const w = wait.get(ev.data.id); if (!w) return;
      if (ev.data.beat) { arm(ev.data.id, w); return; }
      clearTimeout(w.t); wait.delete(ev.data.id); w.res(ev.data.data || null);
    };
    worker.onerror = () => killWorker();
  }
  return new Promise((res) => {
    const id = ++seq; const w = { res, lang: s.lang, plugin: s.plugin };
    wait.set(id, w);
    arm(id, w, 6000);          // 첫 글은 문법 컴파일까지
    worker.postMessage({ id, key: s.id, scope: s.scope, grammars: s.grammars, text });
  });
}
function arm(id, w, ms = SILENCE) {
  clearTimeout(w.t);
  w.t = setTimeout(() => { if (!wait.has(id)) return; dead.add(w.lang); onDead(w.plugin); killWorker(); }, ms);
}
export function registerTextmate(monaco) { resetTextmate(monaco); }
export function resetTextmate(monaco) {
  for (const s of list) {
    if (registered.has(s.lang)) continue;
    registered.add(s.lang);
    monaco.languages.register({ id: s.lang });
    const c = s.configuration;
    if (c && typeof c === "object") {
      const pair = (x) => (Array.isArray(x) && x.length === 2 && x.every((v) => typeof v === "string" && v.length < 20));
      const ap = (a) => (Array.isArray(a) ? a.map((x) => (pair(x) ? { open: x[0], close: x[1] } : x && typeof x.open === "string" && typeof x.close === "string" ? { open: x.open, close: x.close } : null)).filter(Boolean).slice(0, 40) : undefined);
      try {
        monaco.languages.setLanguageConfiguration(s.lang, { comments: c.comments ? { ...(typeof c.comments.lineComment === "string" ? { lineComment: c.comments.lineComment } : {}), ...(pair(c.comments.blockComment) ? { blockComment: c.comments.blockComment } : {}) } : undefined,
          brackets: Array.isArray(c.brackets) ? c.brackets.filter(pair).slice(0, 40) : undefined, autoClosingPairs: ap(c.autoClosingPairs), surroundingPairs: ap(c.surroundingPairs) });
      } catch (_) { /* 설정이 이상하면 색만 */ }
    }
    monaco.languages.registerDocumentSemanticTokensProvider(s.lang, {
      getLegend: () => ({ tokenTypes: LEGEND, tokenModifiers: [] }),
      provideDocumentSemanticTokens: async (model) => {
        const now = list.find((x) => x.lang === s.lang);
        if (!now || dead.has(s.lang) || model.getValueLength() > MAX_CHARS || model.getLineCount() > MAX_LINES) return { data: new Uint32Array(0) };
        const data = await ask(now, model.getValue());
        return data ? { data } : null;
      },
      releaseDocumentSemanticTokens: () => {},
    });
  }
}
