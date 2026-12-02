// markup.js — 화면 위에 그려서 보내기(참고 앱 MarkupOverlay). 펜·형광펜·화살표·사각형·원·글자, 되돌리기. 그림은 이 창에서만 산다.
import { openDialog, btn, el, toast } from "./git-dialogs.js";
import * as i18n from "./i18n/index.js";
const t = (s) => i18n.t(s);
const TOOLS = [["pen", "펜"], ["highlight", "형광펜"], ["arrow", "화살표"], ["rect", "사각형"], ["ellipse", "원"], ["text", "글자"]];
const COLORS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#007aff", "#ffffff", "#000000"];
const WIDTHS = [2, 4, 8];

/** 도형 하나를 그린다. 순수(ctx 에만). */
export function drawShape(g, s) {
  g.save();
  g.strokeStyle = g.fillStyle = s.color; g.lineWidth = s.width; g.lineCap = g.lineJoin = "round";
  const [a, b] = [s.pts[0], s.pts[s.pts.length - 1]];
  if (s.tool === "highlight") { g.globalAlpha = 0.35; g.lineWidth = s.width * 5; }
  if (s.tool === "pen" || s.tool === "highlight") { g.beginPath(); g.moveTo(a.x, a.y); for (const p of s.pts) g.lineTo(p.x, p.y); g.stroke(); }
  else if (s.tool === "rect") g.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  else if (s.tool === "ellipse") { g.beginPath(); g.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2); g.stroke(); }
  else if (s.tool === "arrow") {
    const th = Math.atan2(b.y - a.y, b.x - a.x); const h = 6 + s.width * 3;
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    for (const d of [2.6, -2.6]) { g.moveTo(b.x, b.y); g.lineTo(b.x + h * Math.cos(th + d), b.y + h * Math.sin(th + d)); }
    g.stroke();
  } else if (s.tool === "text") { g.font = `600 ${10 + s.width * 4}px sans-serif`; g.textBaseline = "top"; g.lineWidth = 3; g.strokeStyle = s.color === "#000000" ? "#fff" : "#000"; g.strokeText(s.text, a.x, a.y); g.fillText(s.text, a.x, a.y); }
  g.restore();
}

export async function openMarkup(src, onDone) {
  const img = new Image(); img.src = src;
  try { await img.decode(); } catch (_) { toast(t("화면을 읽지 못했어요")); return; }
  let tool = "pen"; let color = COLORS[0]; let width = WIDTHS[1]; let shapes = []; let redo = []; let cur = null;
  const d = openDialog({ title: t("화면에 그리기"), wide: true });
  const bar = el("div", "mk-bar"); const wrap = el("div", "mk-wrap"); const cv = el("canvas", "mk-cv");
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  const unit = Math.max(1, cv.width / 900);           // 화면에서 보이는 굵기가 일정하게
  const g = cv.getContext("2d");
  const draw = () => { g.drawImage(img, 0, 0); for (const s of shapes) drawShape(g, s); if (cur) drawShape(g, cur); undoB.disabled = !shapes.length; redoB.disabled = !redo.length; };
  const group = (list, get, set, paint) => { const w = el("div", "mk-g"); const bs = list.map((v) => { const b = el("button", "mk-b"); b.type = "button"; paint(b, v); b.onclick = () => { set(Array.isArray(v) ? v[0] : v); sync(); }; w.append(b); return [b, v]; }); const sync = () => bs.forEach(([b, v]) => b.classList.toggle("on", (Array.isArray(v) ? v[0] : v) === get())); sync(); bar.append(w); };
  group(TOOLS, () => tool, (v) => { tool = v; }, (b, v) => { b.textContent = t(v[1]); });
  group(COLORS, () => color, (v) => { color = v; }, (b, v) => { b.classList.add("c"); b.style.background = v; b.setAttribute("aria-label", v); });
  group(WIDTHS, () => width, (v) => { width = v; }, (b, v) => { b.textContent = String(v); b.title = t("굵기"); });
  const undo = () => { if (shapes.length) { redo.push(shapes.pop()); draw(); } };
  const doRedo = () => { if (redo.length) { shapes.push(redo.pop()); draw(); } };
  const undoB = btn(t("되돌리기"), "small ghost", undo); const redoB = btn(t("다시"), "small ghost", doRedo);
  bar.append(undoB, redoB, btn(t("모두 지우기"), "small ghost", () => { shapes = []; redo = []; draw(); }));
  const at = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) * cv.width / r.width, y: (e.clientY - r.top) * cv.height / r.height }; };
  const push = (s) => { shapes.push(s); redo = []; };
  cv.onpointerdown = (e) => {
    if (e.button) return;
    const p = at(e);
    if (tool === "text") {
      const i = el("input", "mk-in"); i.style.left = e.clientX - wrap.getBoundingClientRect().left + wrap.scrollLeft + "px"; i.style.top = e.clientY - wrap.getBoundingClientRect().top + wrap.scrollTop + "px"; i.style.color = color; i.placeholder = t("글자");
      wrap.append(i); setTimeout(() => i.focus(), 0);
      let done = false;
      const fin = () => { if (done) return; done = true; const v = i.value.trim(); i.remove(); if (v) { push({ tool: "text", color, width: width * unit, pts: [p], text: v }); draw(); } };
      i.onblur = fin; i.onkeydown = (k) => { k.stopPropagation(); if (k.key === "Enter" && !k.isComposing) fin(); else if (k.key === "Escape") { done = true; i.remove(); } };
      return;
    }
    cv.setPointerCapture(e.pointerId); cur = { tool, color, width: width * unit, pts: [p] };
  };
  cv.onpointermove = (e) => { if (!cur) return; const p = at(e); if (cur.tool === "pen" || cur.tool === "highlight") cur.pts.push(p); else cur.pts[1] = p; draw(); };
  cv.onpointerup = cv.onpointercancel = () => { if (!cur) return; if (cur.pts.length > 1) push(cur); cur = null; draw(); };
  wrap.append(cv); d.body.append(bar, wrap);
  d.body.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? doRedo() : undo(); } });
  const blob = () => new Promise((r) => cv.toBlob(r, "image/png"));
  d.foot.append(btn(t("취소"), "", d.close), btn(t("복사"), "", async () => { try { await navigator.clipboard.write([new ClipboardItem({ "image/png": blob() })]); toast(t("화면을 복사했어요")); } catch (_) { toast(t("복사하지 못했어요")); } }),
    btn(t("에이전트에 붙이기"), "primary", async () => { const b = cv.toDataURL("image/jpeg", 0.9).split(",")[1]; d.close(); try { await onDone(b); } catch (e) { toast(String((e && e.message) || e)); } }));
  draw();
}
