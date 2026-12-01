// scrollbars.js — 스크롤바를 **내용 위에 겹쳐** 그린다(자리를 차지하지 않는다).
//
// 자리를 차지하는 스크롤바는 생기고 사라질 때마다 안쪽 폭이 바뀌어 정렬이 흔들린다(2026-12-02 실기: 사이드바·모달·문서).
//  그래서 네이티브 막대는 styles.css 가 숨기고, 여기서 막대 두 개(세로·가로)만 화면에 띄워 지금 가리키거나 굴리는
//  상자에 맞춘다. 상자마다 무엇을 걸지 않으므로 새로 생기는 화면에도 그대로 듣는다.
const SKIP = ".xterm, .monaco-editor, .CodeMirror, [data-no-sb], .pane-tabs, .ide-tablist, .cp-chips, .git-tabs";
const MIN_THUMB = 28;
const HIDE_MS = 1000;
const THICK = 8;

let installed = false;
export function installScrollbars() {
  if (installed || typeof document === "undefined" || !document.body) return;
  installed = true;
  const mk = (axis) => {
    const el = document.createElement("div");
    el.className = `sb-thumb sb-${axis}`;
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
    return { axis, el, box: null, timer: null, near: false };
  };
  const bars = { v: mk("v"), h: mk("h") };
  let drag = null;
  let lastTarget = null;
  const offsets = new WeakMap();

  const can = (n, axis) => {
    const over = axis === "v" ? n.scrollHeight - n.clientHeight : n.scrollWidth - n.clientWidth;
    if (over <= 1) return false;
    const st = getComputedStyle(n);
    const o = axis === "v" ? st.overflowY : st.overflowX;
    return o === "auto" || o === "scroll";
  };
  const find = (from, axis) => {
    for (let n = from; n && n !== document.body && n.nodeType === 1; n = n.parentElement) if (can(n, axis)) return n;
    return null;
  };
  /** 상자에서 실제로 보이는 부분 — 바깥 상자에 잘린 것을 뺀다. */
  const visibleRect = (box) => {
    const r = box.getBoundingClientRect();
    let t = r.top, l = r.left, b = r.bottom, x = r.right;
    for (let n = box.parentElement; n && n !== document.body; n = n.parentElement) {
      if (n.scrollHeight <= n.clientHeight && n.scrollWidth <= n.clientWidth) continue;
      const st = getComputedStyle(n);
      if (st.overflowX === "visible" && st.overflowY === "visible") continue;
      const p = n.getBoundingClientRect();
      t = Math.max(t, p.top); l = Math.max(l, p.left); b = Math.min(b, p.bottom); x = Math.min(x, p.right);
    }
    return { full: r, top: Math.max(0, t), left: Math.max(0, l), bottom: Math.min(innerHeight, b), right: Math.min(innerWidth, x) };
  };
  const geom = (bar) => {
    const n = bar.box;
    if (!n || !n.isConnected || !can(n, bar.axis)) return null;
    const v = visibleRect(n);
    const len = bar.axis === "v" ? v.bottom - v.top : v.right - v.left;
    if (len < 24 || v.right - v.left < 24) return null;
    //  바깥 상자에 막대 자리가 가려졌으면 그리지 않는다(잘린 코드 상자의 가로 막대가 엉뚱한 곳에 뜨지 않게).
    if (bar.axis === "h" && v.full.bottom > v.bottom + 1) return null;
    if (bar.axis === "v" && v.full.right > v.right + 1) return null;
    const view = bar.axis === "v" ? n.clientHeight : n.clientWidth;
    const all = bar.axis === "v" ? n.scrollHeight : n.scrollWidth;
    const pos = bar.axis === "v" ? n.scrollTop : n.scrollLeft;
    const track = len - 4;
    const size = Math.max(MIN_THUMB, Math.min(track, (track * view) / all));
    const room = Math.max(1, track - size);
    const ratio = Math.max(0, Math.min(1, pos / Math.max(1, all - view)));
    return { v, size, room, at: 2 + room * ratio, range: all - view };
  };
  const hide = (bar) => { clearTimeout(bar.timer); bar.el.classList.remove("on", "near"); bar.near = false; if (!drag) bar.box = null; };
  const paint = (bar) => {
    const g = geom(bar);
    if (!g) { hide(bar); return null; }
    const s = bar.el.style;
    if (bar.axis === "v") {
      s.left = `${g.v.right - THICK - 1}px`; s.top = `${g.v.top + g.at}px`; s.height = `${g.size}px`; s.width = `${THICK}px`;
    } else {
      s.top = `${g.v.bottom - THICK - 1}px`; s.left = `${g.v.left + g.at}px`; s.width = `${g.size}px`; s.height = `${THICK}px`;
    }
    return g;
  };
  const show = (bar, box) => {
    bar.box = box;
    if (!paint(bar)) return;
    bar.el.classList.add("on");
    clearTimeout(bar.timer);
    bar.timer = setTimeout(() => { if (!drag && !bar.near) hide(bar); }, HIDE_MS);
  };

  let scrollRaf = 0;
  const scrolled = new Set();
  document.addEventListener("scroll", (e) => {
    const n = e.target;
    if (!n || n.nodeType !== 1 || n.closest(SKIP)) return;
    scrolled.add(n);
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      for (const box of scrolled) {
        const was = offsets.get(box) || { t: 0, l: 0 };
        const now = { t: box.scrollTop, l: box.scrollLeft };
        offsets.set(box, now);
        //  지금 가리키고 있는 상자가 아니면(대화가 스스로 아래로 흐르는 것 등) 띄우지 않는다.
        const mine = lastTarget && box.contains(lastTarget);
        if (drag ? drag.bar.box === box : mine) {
          if (now.t !== was.t) show(bars.v, box);
          if (now.l !== was.l) show(bars.h, box);
        }
      }
      scrolled.clear();
      for (const k of ["v", "h"]) if (bars[k].box && bars[k].el.classList.contains("on")) paint(bars[k]);
    });
  }, { capture: true, passive: true });

  let moveRaf = 0;
  let mx = 0, my = 0;
  document.addEventListener("pointermove", (e) => {
    if (drag || e.buttons) return;
    mx = e.clientX; my = e.clientY;
    const onThumb = e.target === bars.v.el || e.target === bars.h.el;
    if (!onThumb) lastTarget = e.target && e.target.nodeType === 1 ? e.target : null;
    if (moveRaf) return;
    moveRaf = requestAnimationFrame(() => {
      moveRaf = 0;
      if (onThumb || !lastTarget || lastTarget.closest(SKIP)) return;
      for (const axis of ["v", "h"]) {
        const bar = bars[axis];
        const box = find(lastTarget, axis);
        let near = false;
        if (box) {
          const r = box.getBoundingClientRect();
          near = axis === "v" ? mx > r.right - 16 && mx <= r.right : my > r.bottom - 14 && my <= r.bottom;
        }
        if (near) { bar.near = true; show(bar, box); bar.el.classList.add("near"); }
        else if (bar.near) { bar.near = false; bar.el.classList.remove("near"); clearTimeout(bar.timer); bar.timer = setTimeout(() => { if (!drag && !bar.near) hide(bar); }, 400); }
      }
    });
  }, { passive: true });

  for (const axis of ["v", "h"]) {
    const bar = bars[axis];
    bar.el.addEventListener("pointerdown", (e) => {
      const g = geom(bar);
      if (!g || e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      drag = { bar, start: axis === "v" ? e.clientY : e.clientX, from: axis === "v" ? bar.box.scrollTop : bar.box.scrollLeft, k: g.range / g.room };
      bar.el.classList.add("drag");
      try { bar.el.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
    });
    bar.el.addEventListener("pointermove", (e) => {
      if (!drag || drag.bar !== bar || !bar.box) return;
      const d = ((axis === "v" ? e.clientY : e.clientX) - drag.start) * drag.k;
      if (axis === "v") bar.box.scrollTop = drag.from + d; else bar.box.scrollLeft = drag.from + d;
      paint(bar);
    });
    const end = () => {
      if (!drag || drag.bar !== bar) return;
      drag = null; bar.near = false;
      bar.el.classList.remove("drag", "near");
      bar.timer = setTimeout(() => { if (!drag && !bar.near) hide(bar); }, HIDE_MS);
    };
    bar.el.addEventListener("pointerup", end);
    bar.el.addEventListener("lostpointercapture", end);
    bar.el.addEventListener("click", (e) => e.stopPropagation());
    bar.el.addEventListener("wheel", (e) => { if (bar.box) bar.box.scrollBy(e.deltaX, e.deltaY); }, { passive: true });
  }
  window.addEventListener("resize", () => { hide(bars.v); hide(bars.h); });
  //  화면이 바뀌어 상자가 사라지면 막대도 걷는다.
  document.addEventListener("pointerdown", (e) => { if (e.target !== bars.v.el && e.target !== bars.h.el) { hide(bars.v); hide(bars.h); } }, true);
}
