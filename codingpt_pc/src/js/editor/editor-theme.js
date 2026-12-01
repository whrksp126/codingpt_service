// Monaco 색 — 앱 토큰(styles.css)과 지금 쓰던 코드 색. 테마 플러그인의 tokenColors 가 있으면 그 위에 덮는다.
import { resolvedTheme, getLook } from "../theme.js";
import { tokenColorMap } from "./editor-model.js";
const DARK = { comment: "6f7a86", string: "C3E88D", number: "FF8A7A", keyword: "C792EA", operator: "89DDFF", type: "FFCB6B", function: "82AAFF", variable: "E6E6E6", property: "9CDCFE", tag: "F07178", attribute: "C792EA", regexp: "F78C6C", constant: "F78C6C", invalid: "FF5370", parameter: "E6E6E6", namespace: "FFCB6B" };
const LIGHT = { comment: "7a6a4f", string: "a31515", number: "116644", keyword: "7a1fa2", operator: "454545", type: "00707a", function: "1a4fc4", variable: "1a1a1a", property: "0451a5", tag: "117700", attribute: "0000cc", regexp: "b5520a", constant: "221199", invalid: "cc0000", parameter: "1a1a1a", namespace: "00707a" };
// Monaco(monarch) 토큰 이름 → 우리 종류
const MAP = { "string.key": "property", "attribute.name": "attribute", "attribute.value": "string", "string.escape": "regexp", "keyword.json": "constant", "number.hex": "number", "type.identifier": "type", metatag: "keyword", annotation: "attribute", "delimiter": "operator", identifier: "variable", predefined: "function", "string.link": "property", "variable.predefined": "variable", strong: "keyword", emphasis: "type" };
const toHex = (v, fb) => {
  const s = String(v || "").trim();
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) return "#" + [...s.slice(1)].map((c) => c + c).join("");
  const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?/i);
  if (!m) return fb;
  const h = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, "0");
  const a = m[4] == null ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : Number(m[4]);
  return "#" + h(m[1]) + h(m[2]) + h(m[3]) + (a < 1 ? h(a * 255) : "");
};
export function editorTheme() {
  const light = resolvedTheme() === "light";
  const cs = getComputedStyle(document.documentElement);
  const v = (n, fb) => toHex(cs.getPropertyValue(n), fb);
  const bg = v("--base", light ? "#ffffff" : "#1e1e1e"), fg = v("--text", light ? "#1a1a1a" : "#e6e6e6"), dim = v("--dim", "#6b6b6b");
  const look = getLook(); const tokenColors = look && look.code && look.code[light ? "light" : "dark"];
  const over = tokenColors ? tokenColorMap(tokenColors) : {};
  const pal = light ? LIGHT : DARK;
  const rules = [{ token: "", foreground: fg.slice(1, 7) }];
  const add = (token, kind) => { const o = over[kind]; rules.push({ token, foreground: (o && o.color) || pal[kind], ...(o && o.style ? { fontStyle: o.style } : {}) }); };
  for (const k of Object.keys(pal)) add(k, k);
  for (const [t, k] of Object.entries(MAP)) add(t, k);
  rules.push({ token: "diff.added", foreground: light ? "1a7f37" : "3fb950" }, { token: "diff.removed", foreground: light ? "cf222e" : "f85149" });
  const sel = light ? "#BCD3F5" : "#3A5070";
  return { base: light ? "vs" : "vs-dark", inherit: true, rules, colors: {
    "editor.background": bg, "editor.foreground": fg, "editorGutter.background": bg, "editorLineNumber.foreground": dim, "editorLineNumber.activeForeground": v("--text2", fg),
    "editorCursor.foreground": fg, "editor.selectionBackground": sel, "editor.inactiveSelectionBackground": sel + "90",
    "editor.lineHighlightBackground": light ? "#00000008" : "#ffffff08", "editor.lineHighlightBorder": "#00000000",
    "editorWidget.background": v("--elevated", bg), "editorWidget.border": v("--border-ctrl", dim), "editorSuggestWidget.background": v("--elevated", bg), "editorSuggestWidget.border": v("--border-ctrl", dim),
    "editorSuggestWidget.selectedBackground": v("--selected", sel), "input.background": v("--base", bg), "input.foreground": fg, "input.border": v("--border-ctrl", dim),
    "editorHoverWidget.background": v("--elevated", bg), "menu.background": v("--elevated", bg), "menu.foreground": fg, "menu.selectionBackground": v("--selected", sel), "menu.selectionForeground": fg,
    "editor.findMatchBackground": "#c78b1e9e", "editor.findMatchHighlightBackground": "#c78b1e4d", focusBorder: v("--border-strong", dim),
    "editorIndentGuide.background1": light ? "#00000012" : "#ffffff12", "scrollbarSlider.background": light ? "#00000026" : "#ffffff26", "scrollbar.shadow": "#00000000",
  } };
}
