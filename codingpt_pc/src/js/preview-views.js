// 미리보기 화면 조각 — 확대되는 그림·다이어그램·노트북·표(정렬·찾기). ide.js 의 _renderPreview 가 부른다.

import { renderMarkdown } from "./chat-md.js";
import { resolvedTheme } from "./theme.js";
import { colorizeLines } from "./editor/monaco-load.js";
import * as D from "./preview-docs.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const b64 = (s) => { const u = new TextEncoder().encode(s); let b = ""; for (let i = 0; i < u.length; i += 8192) b += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(b); };
export const svgUri = (s) => "data:image/svg+xml;base64," + b64(s);

/** 그림 보기 — 처음에는 창에 맞춤. ⌘/⌃+휠·핀치로 확대, 끌어서 이동, 두 번 눌러 맞춤 ↔ 실제 크기(참고 앱 ImageViewer). */
export function zoomImage(src, { small = false } = {}) {
  const box = el("div", "pvz" + (small ? " small" : "")); const stage = el("div", "pvz-stage"); const img = el("img", "pvz-img"); img.draggable = false;
  const bar = el("div", "pvz-bar"); const info = el("span", "pvz-info");
  let w = 0, h = 0, scale = 1, fit = true, x = 0, y = 0;
  const fitScale = () => Math.min(1, (stage.clientWidth - 24) / (w || 1), (stage.clientHeight - 24) / (h || 1)) || 1;
  const paint = () => { if (fit) { scale = fitScale(); x = y = 0; } img.style.width = w * scale + "px"; img.style.height = h * scale + "px"; img.style.transform = `translate(calc(-50% + ${x}px), calc(-50% + ${y}px))`; pct.textContent = Math.round(scale * 100) + "%"; stage.classList.toggle("pan", w * scale > stage.clientWidth || h * scale > stage.clientHeight); };
  const zoom = (f, cx = 0, cy = 0) => { const n = Math.max(0.05, Math.min(20, scale * f)); const k = n / scale; x = cx - (cx - x) * k; y = cy - (cy - y) * k; scale = n; fit = false; paint(); };
  const btn = (html, title, fn) => { const b = el("button", "pvz-b"); b.innerHTML = html; b.title = title; b.addEventListener("click", fn); bar.append(b); return b; };
  btn("−", t("축소"), () => zoom(1 / 1.25));
  const pct = btn("100%", t("실제 크기"), () => { fit = false; scale = 1; x = y = 0; paint(); });
  btn("+", t("확대"), () => zoom(1.25));
  btn(t("맞춤"), t("창에 맞춤"), () => { fit = true; paint(); });
  bar.append(info);
  img.onload = () => { w = img.naturalWidth || 800; h = img.naturalHeight || 600; info.textContent = `${w} × ${h}`; paint(); };
  img.onerror = () => { stage.replaceChildren(el("div", "ide-pv-note", t("그림을 그릴 수 없어요"))); };
  img.src = src; stage.append(img); box.append(stage, bar);
  stage.addEventListener("wheel", (e) => {
    const r = stage.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoom(Math.exp(-e.deltaY / 200), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2); }
    else if (stage.classList.contains("pan") && !small) { e.preventDefault(); x -= e.deltaX; y -= e.deltaY; fit = false; paint(); }
  }, { passive: false });
  let g0 = 1;
  stage.addEventListener("gesturestart", (e) => { e.preventDefault(); g0 = scale; }); stage.addEventListener("gesturechange", (e) => { e.preventDefault(); zoom((g0 * e.scale) / scale); });
  stage.addEventListener("dblclick", () => { if (fit) { fit = false; scale = 1; x = y = 0; } else fit = true; paint(); });
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return; const sx = e.clientX - x, sy = e.clientY - y; stage.setPointerCapture(e.pointerId);
    const mv = (ev) => { x = ev.clientX - sx; y = ev.clientY - sy; fit = false; paint(); };
    const up = () => { stage.removeEventListener("pointermove", mv); stage.removeEventListener("pointerup", up); stage.removeEventListener("pointercancel", up); };
    stage.addEventListener("pointermove", mv); stage.addEventListener("pointerup", up); stage.addEventListener("pointercancel", up);
  });
  new ResizeObserver(() => { if (w) paint(); }).observe(stage);
  return box;
}

let mermaidP = null, seq = 0, queue = Promise.resolve();
const loadMermaid = () => (mermaidP ||= import(new URL("../vendor/mermaid/mermaid.js", import.meta.url).href).then((m) => m.default).catch((e) => { mermaidP = null; throw e; }));
/** 다이어그램 — 엄격 모드로 그려 **그림으로** 넣는다(글자는 SVG 글자라 스크립트·HTML 이 화면에 닿지 않는다). */
export function diagram(text, o = {}) {
  const box = el("div", "pvd"); box.append(el("div", "ide-pv-note", t("그리는 중…")));
  const job = async () => {
    try {
      const m = await loadMermaid(); const dark = resolvedTheme() === "dark";
      m.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: dark ? "dark" : "default", darkMode: dark, htmlLabels: false, flowchart: { htmlLabels: false }, fontFamily: "-apple-system, Apple SD Gothic Neo, sans-serif", maxTextSize: 100000 });
      let { svg } = await m.render("pvd" + ++seq, text);
      const vb = svg.match(/viewBox="([\d.\-\s]+)"/); if (vb) { const [, , w, h] = vb[1].trim().split(/\s+/).map(Number); svg = svg.replace(/<svg([^>]*?)\swidth="[^"]*"/, `<svg$1`).replace("<svg", `<svg width="${Math.ceil(w)}" height="${Math.ceil(h)}"`); if (o.small) box.style.height = Math.min(560, h + 60) + "px"; }
      box.replaceChildren(zoomImage(svgUri(svg), o));
    } catch (e) {
      const pre = el("pre", "pvd-src", text); const n = el("div", "ide-pv-note", t("다이어그램을 그릴 수 없어요") + " · " + String((e && e.message) || e).split("\n")[0].slice(0, 200));
      box.replaceChildren(n, pre);
    }
  };
  queue = queue.then(job, job);   // mermaid 는 한 번에 하나만 그릴 수 있다
  return box;
}
/** 마크다운 — 다이어그램 조각은 그려서 끼운다. */
export function markdown(text) {
  const box = el("div", "ide-pv-md");
  for (const p of D.splitDiagrams(text)) { if (p.kind === "diagram") box.append(diagram(p.text, { small: true })); else { const d = el("div"); d.innerHTML = renderMarkdown(p.text); box.append(d); } }
  return box;
}
export function notebook(text) {
  const nb = D.parseNotebook(text); const box = el("div", "pvn");
  if (!nb.ok) { box.append(el("div", "ide-pv-note", t("노트북 형식을 읽을 수 없어요. 원문으로 열어 보세요."))); return box; }
  if (!nb.cells.length) box.append(el("div", "ide-pv-note", t("셀이 없어요")));
  for (const c of nb.cells) {
    const row = el("div", "pvn-cell " + c.kind);
    const side = el("div", "pvn-n", c.kind === "code" ? `[${c.n ?? " "}]` : ""); const main = el("div", "pvn-main"); row.append(side, main);
    if (c.kind === "markdown") main.append(markdown(c.text));
    else {
      const pre = el("pre", "pvn-code", c.text); main.append(pre);
      if (c.kind === "code" && c.text) colorizeLines("a." + ({ python: "py", javascript: "js", typescript: "ts", r: "r", julia: "jl", rust: "rs" }[nb.lang] || nb.lang), c.text.split("\n")).then((rows) => { if (rows && pre.isConnected) pre.innerHTML = rows.join("\n"); }).catch(() => {});
      for (const o of c.outputs) {
        const w = el("div", "pvn-out " + o.kind + (o.err ? " err" : "")); main.append(w);
        if (o.kind === "image") { const im = el("img"); im.src = `data:${o.mime};base64,${o.base64}`; w.append(im); }
        else if (o.kind === "svg") { const im = el("img"); im.src = svgUri(o.text); w.append(im); }
        else if (o.kind === "markdown") w.append(markdown(o.text));
        else if (o.kind === "html") { const f = el("iframe"); f.setAttribute("sandbox", ""); f.srcdoc = D.safeHtmlDoc(o.text, resolvedTheme() === "dark"); f.style.height = Math.min(420, 60 + (o.text.match(/<tr/gi) || []).length * 26) + "px"; w.append(f); }
        else w.append(el("pre", "", o.text));
      }
    }
    box.append(row);
  }
  if (nb.truncated) box.append(el("div", "ide-pv-note", t("셀이 많아 앞부분만 보입니다")));
  return box;
}
export function table(text, ext) {
  const box = el("div", "pvt"); const head = el("div", "pvt-bar"); const q = el("input", "pvt-q"); q.placeholder = t("표에서 찾기"); const info = el("span", "pvt-info");
  const sel = el("select", "sett-select"); for (const [v, l] of [[",", t("쉼표")], ["\t", t("탭")], [";", t("세미콜론")], ["|", "|"]]) { const o = el("option", "", l); o.value = v; sel.append(o); }
  sel.value = D.detectDelimiter(text, ext); head.append(q, sel, info);
  const scroll = el("div", "pvt-scroll"); const tbl = el("table", "ide-pv-table"); const th = el("thead"), tb = el("tbody"); tbl.append(th, tb); scroll.append(tbl); box.append(head, scroll);
  let data, cols = 0, col = 0, dir = 0, idx = [], shown = 0;
  const more = () => { const f = document.createDocumentFragment(); for (const i of idx.slice(shown, shown + 200)) { const tr = el("tr"); tr.append(el("td", "pvt-n", String(i + 1))); for (let c = 0; c < cols; c++) tr.append(el("td", "", data.rows[i][c] ?? "")); f.append(tr); } shown = Math.min(idx.length, shown + 200); tb.append(f); };
  const view = () => { idx = D.viewRows(data.rows, q.value, col, dir); shown = 0; tb.replaceChildren(); more(); scroll.scrollTop = 0; info.textContent = t("{n}행 · {c}열", { n: idx.length, c: cols }) + (data.truncated ? " · " + t("앞부분만") : "");
    const tr = el("tr"); tr.append(el("th", "pvt-n", "#")); for (let c = 0; c < cols; c++) { const x = el("th", "", (data.rows[0] || [])[c] ?? ""); if (dir && c === col) x.append(el("span", "pvt-s", dir > 0 ? " ↑" : " ↓")); x.title = t("눌러서 정렬"); x.addEventListener("click", () => { if (col !== c) { col = c; dir = 1; } else dir = dir === 1 ? -1 : dir === -1 ? 0 : 1; view(); }); tr.append(x); } th.replaceChildren(tr); };
  const parse = () => { data = D.parseRows(text, sel.value); cols = Math.min(200, data.rows.reduce((m, r) => Math.max(m, r.length), 0)); dir = 0; view(); };
  sel.addEventListener("change", parse); let qt; q.addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(view, 120); });
  scroll.addEventListener("scroll", () => { if (shown < idx.length && scroll.scrollTop + scroll.clientHeight > scroll.scrollHeight - 400) more(); });
  parse();
  return box;
}

