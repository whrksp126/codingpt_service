// 문법 플러그인(TextMate) 색칠 — 워커 안에서만 돈다(문법 정규식이 멈추면 화면이 아니라 워커가 멈추고, 화면이 워커를 끝낸다).
//  { id, scope, grammars:{scope:json}, text } → { id, data:Uint32Array }(Monaco semantic token 배열) | { id, error }
import { Registry, INITIAL, parseRawGrammar } from "vscode-textmate";
import { loadWASM, OnigScanner, OnigString } from "vscode-oniguruma";
// 색칠 종류 — src/js/editor/textmate.js 의 LEGEND 와 같은 순서.
export const LEGEND = ["comment", "string", "number", "keyword", "operator", "type", "function", "variable", "property", "tag", "attribute", "regexp", "constant", "invalid", "parameter", "namespace"];
const RULES = [
  [/^comment/, 0], [/^(string\.regexp|constant\.regexp)/, 11], [/^string/, 1], [/^constant\.numeric/, 2], [/^constant\.character\.escape/, 11],
  [/^constant/, 12], [/^keyword\.operator/, 4], [/^(keyword|storage)/, 3], [/^entity\.name\.(type|class|struct|enum|interface)|^support\.(type|class)/, 5],
  [/^(entity\.name\.function|support\.function|meta\.function-call)/, 6], [/^entity\.name\.tag/, 9], [/^entity\.other\.attribute/, 10],
  [/^entity\.name\.(namespace|module|section)/, 15], [/^variable\.parameter/, 14], [/^variable\.other\.(property|member)|^support\.variable\.property/, 8],
  [/^variable\.language/, 3], [/^(variable|support\.variable)/, 7], [/^markup\.heading/, 3], [/^invalid/, 13], [/^entity\.name/, 5],
];
const typeOf = (scopes) => { for (let i = scopes.length - 1; i >= 0; i--) for (const [re, t] of RULES) if (re.test(scopes[i])) return t; return -1; };
let wasm = null;
const regs = new Map();
async function registry(key, grammars) {
  if (!wasm) wasm = fetch(new URL("onig.wasm", self.location.href)).then((r) => r.arrayBuffer()).then((b) => loadWASM({ data: b }));
  await wasm;
  if (!regs.has(key)) regs.set(key, new Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p) => new OnigScanner(p), createOnigString: (s) => new OnigString(s) }),
    loadGrammar: async (s) => (grammars[s] ? parseRawGrammar(grammars[s], "g.json") : null),
  }));
  return regs.get(key);
}
self.onmessage = async (ev) => {
  const { id, key, scope, grammars, text } = ev.data;
  try {
    const g = await (await registry(key, grammars)).loadGrammar(scope);
    if (!g) throw new Error("no grammar");
    const lines = text.split(/\r\n|\r|\n/);
    const data = [];
    let stack = INITIAL, pl = 0, pc = 0, beat = Date.now();
    for (let l = 0; l < lines.length; l++) {
      if (lines[l].length > 1000) break;                   // 너무 긴 줄부터는 색 없이(Orca 와 같은 한도)
      const r = g.tokenizeLine(lines[l], stack, 50);
      if (r.stoppedEarly) break;
      stack = r.ruleStack;
      for (const t of r.tokens) {
        const k = typeOf(t.scopes); const len = Math.min(t.endIndex, lines[l].length) - t.startIndex;
        if (k < 0 || len <= 0) continue;
        data.push(l - pl, l === pl ? t.startIndex - pc : t.startIndex, len, k, 0);
        pl = l; pc = t.startIndex;
      }
      if (Date.now() - beat > 300) { beat = Date.now(); self.postMessage({ id, beat: 1 }); }
    }
    self.postMessage({ id, data: Uint32Array.from(data) });
  } catch (e) { self.postMessage({ id, error: String((e && e.message) || e) }); }
};
