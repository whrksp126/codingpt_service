// 미리보기 순수 판정 — 노트북·다이어그램 조각·표. 앱 previewDocs.ts 는 자동 복사본(scripts/sync-git-model.mjs).
// ── 공용
const joinText = (v) => (Array.isArray(v) ? v.map((x) => String(x)).join("") : v == null ? "" : String(v));
/** 터미널 색 코드를 걷는다(노트북 오류·로그). */
export function stripAnsi(s) { return String(s || "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, ""); }
const MAX_CELLS = 500, MAX_OUT = 60000, MAX_IMG = 8 * 1024 * 1024;
/**
 * 노트북(.ipynb) → { ok, lang, cells:[{ kind:'markdown'|'code'|'raw', text, n, outputs:[{ kind:'text'|'error'|'image'|'html', … }] }], truncated }.
 *  모르는 모양은 원문을 보게 { ok:false }.
 */
export function parseNotebook(text) {
  let nb; try { nb = JSON.parse(text || ""); } catch (_) { return { ok: false, cells: [] }; }
  const list = nb && (Array.isArray(nb.cells) ? nb.cells : Array.isArray(nb.worksheets) && nb.worksheets[0] && nb.worksheets[0].cells);
  if (!Array.isArray(list)) return { ok: false, cells: [] };
  const meta = nb.metadata || {};
  const lang = String((meta.language_info && meta.language_info.name) || (meta.kernelspec && meta.kernelspec.language) || "python").toLowerCase();
  const cells = [];
  for (const c of list.slice(0, MAX_CELLS)) {
    if (!c || typeof c !== "object") continue;
    const kind = c.cell_type === "markdown" || c.cell_type === "heading" ? "markdown" : c.cell_type === "code" ? "code" : "raw";
    const outputs = [];
    for (const o of kind === "code" && Array.isArray(c.outputs) ? c.outputs.slice(0, 50) : []) {
      if (!o || typeof o !== "object") continue;
      if (o.output_type === "stream") { outputs.push({ kind: "text", text: stripAnsi(joinText(o.text)).slice(0, MAX_OUT), err: o.name === "stderr" }); continue; }
      if (o.output_type === "error") { outputs.push({ kind: "error", text: stripAnsi(joinText(o.traceback && o.traceback.length ? o.traceback.join("\n") : `${o.ename || ""}: ${o.evalue || ""}`)).slice(0, MAX_OUT) }); continue; }
      const d = o.data || {};
      const img = ["image/png", "image/jpeg", "image/gif", "image/webp"].find((m) => d[m]);
      if (img) { const b = joinText(d[img]).replace(/\s+/g, ""); if (b.length < MAX_IMG && /^[A-Za-z0-9+/=]+$/.test(b)) outputs.push({ kind: "image", mime: img, base64: b }); continue; }
      if (d["image/svg+xml"]) { outputs.push({ kind: "svg", text: joinText(d["image/svg+xml"]).slice(0, MAX_IMG) }); continue; }
      if (d["text/html"]) { outputs.push({ kind: "html", text: joinText(d["text/html"]).slice(0, 500000) }); continue; }
      if (d["text/markdown"]) { outputs.push({ kind: "markdown", text: joinText(d["text/markdown"]).slice(0, MAX_OUT) }); continue; }
      const t = d["application/json"] ? JSON.stringify(d["application/json"], null, 2) : joinText(d["text/plain"]);
      if (t) outputs.push({ kind: "text", text: stripAnsi(t).slice(0, MAX_OUT) });
    }
    cells.push({ kind, text: joinText(c.source), n: kind === "code" && c.execution_count != null ? Number(c.execution_count) : null, outputs });
  }
  return { ok: true, lang, cells, truncated: list.length > MAX_CELLS };
}
/** 격리 틀에 넣을 HTML — 스크립트·바깥 요청 없이 그림(data:)과 스타일만. */
export function safeHtmlDoc(html, dark) {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>body{margin:8px;font:12px -apple-system,sans-serif;color:${dark ? "#e6e6e6" : "#1a1a1a"};background:transparent}table{border-collapse:collapse}td,th{border:1px solid #8884;padding:3px 8px;text-align:left}</style>${String(html || "")}`;
}
/** 마크다운 → 글과 다이어그램 조각. */
export function splitDiagrams(md) {
  const out = []; const src = String(md || ""); const re = /^([ \t]*)(```|~~~)[ \t]*mermaid[^\n]*\n([\s\S]*?)^\1\2[ \t]*$/gim;
  let at = 0, m;
  while ((m = re.exec(src)) && out.length < 60) { if (m.index > at) out.push({ kind: "md", text: src.slice(at, m.index) }); out.push({ kind: "diagram", text: m[3] }); at = m.index + m[0].length; }
  if (at < src.length || !out.length) out.push({ kind: "md", text: src.slice(at) });
  return out;
}
/** 구분자 — 앞 20줄에서 줄마다 같은 수로 가장 많이 나오는 것. */
export function detectDelimiter(text, ext) {
  if (ext === "tsv") return "\t";
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best = ",", score = 0;
  for (const d of [",", "\t", ";", "|"]) {
    const n = lines.map((l) => l.replace(/"(?:[^"]|"")*"/g, "").split(d).length - 1);
    const same = n.filter((x) => x === n[0]).length / (n.length || 1);
    const s = n[0] > 0 ? n[0] * same : 0;
    if (s > score) { best = d; score = s; }
  }
  return best;
}
export function parseRows(text, sep, maxRows = 20000) {
  const rows = []; let row = [], f = "", q = false; const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"' && f === "") { q = true; continue; }
    if (c === sep) { row.push(f); f = ""; continue; }
    if (c === "\r") continue;
    if (c === "\n") { row.push(f); f = ""; rows.push(row); row = []; if (rows.length > maxRows) return { rows, truncated: true }; continue; }
    f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return { rows, truncated: false };
}
/** 보일 줄 번호 — 찾기 글자와 정렬. 첫 줄은 제목이라 빠진다. dir 0 = 원래 순서. */
export function viewRows(rows, query, col, dir) {
  const q = String(query || "").trim().toLowerCase(); const idx = [];
  for (let i = 1; i < rows.length; i++) if (!q || rows[i].some((c) => c.toLowerCase().includes(q))) idx.push(i);
  if (!dir) return idx;
  const num = (v) => { const t = String(v ?? "").trim().replace(/,/g, ""); return t !== "" && Number.isFinite(Number(t)) ? Number(t) : null; };
  return idx.sort((a, b) => {
    const x = rows[a][col] ?? "", y = rows[b][col] ?? "";
    if (x === "" || y === "") return (x === "" ? 1 : 0) - (y === "" ? 1 : 0) || a - b;      // 빈 칸은 늘 끝
    const nx = num(x), ny = num(y);
    const r = nx != null && ny != null ? nx - ny : nx != null ? -1 : ny != null ? 1 : String(x).localeCompare(String(y));
    return (dir > 0 ? r : -r) || a - b;
  });
}
