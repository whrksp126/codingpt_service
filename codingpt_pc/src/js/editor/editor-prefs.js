// 편집기 설정(이 PC). 엔진은 한 릴리스 동안 되돌릴 수 있다: 'monaco'(기본) | 'classic'(CodeMirror 5).
const KEY = "cpt.editor.v1";
const DEF = { engine: "monaco", wrap: false, minimap: false };
let cur = null;
const subs = new Set();
export function editorPrefs() {
  if (!cur) { try { cur = { ...DEF, ...(JSON.parse(localStorage.getItem(KEY) || "{}") || {}) }; } catch (_) { cur = { ...DEF }; } }
  return cur;
}
export function setEditorPref(k, v) {
  if (!(k in DEF)) return;
  cur = { ...editorPrefs(), [k]: v };
  try { localStorage.setItem(KEY, JSON.stringify(cur)); } catch (_) { /* 이번 실행에만 */ }
  for (const f of [...subs]) { try { f(cur, k); } catch (_) { /* 한 편집기가 실패해도 나머지는 바꾼다 */ } }
}
export function onEditorPrefs(f) { subs.add(f); return () => subs.delete(f); }
