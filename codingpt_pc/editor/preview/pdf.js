// 안드로이드 PDF — 워커 없이 같은 스레드에서 그린다. 보이는 쪽만 그려 큰 문서도 연다.
import * as worker from "pdfjs-dist/legacy/build/pdf.worker.mjs";
globalThis.pdfjsWorker = worker;
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
window.CptPdf = {
  async start(b64, host, onErr) {
    try {
      const bin = atob(b64); const data = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
      const doc = await pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: false, useSystemFonts: true }).promise;
      const first = await doc.getPage(1); const v0 = first.getViewport({ scale: 1 });
      const io = new IntersectionObserver((es) => es.forEach(async (e) => {
        const el = e.target; if (!e.isIntersecting) { const c = el.firstChild; if (c && Math.abs(e.boundingClientRect.top) > innerHeight * 4) { c.remove(); el.__on = false; } return; }
        if (el.__on) return; el.__on = true;
        const page = await doc.getPage(Number(el.dataset.n)); const dpr = Math.min(2.5, devicePixelRatio || 1);
        const w = el.clientWidth; const base = page.getViewport({ scale: 1 }); const vp = page.getViewport({ scale: (w / base.width) * dpr });
        const cv = document.createElement("canvas"); cv.width = vp.width; cv.height = vp.height; cv.style.cssText = "width:100%;display:block";
        el.style.height = (w * base.height) / base.width + "px";
        await page.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise; if (el.__on) el.replaceChildren(cv);
      }), { rootMargin: "100% 0px" });
      for (let n = 1; n <= doc.numPages; n++) { const d = document.createElement("div"); d.className = "pg"; d.dataset.n = String(n); host.appendChild(d); d.style.height = (d.clientWidth * v0.height) / v0.width + "px"; io.observe(d); }
      const lab = document.createElement("div"); lab.className = "lab"; document.body.appendChild(lab);
      const paint = () => { const els = [...host.children]; const i = els.findIndex((x) => x.getBoundingClientRect().bottom > innerHeight / 2); lab.textContent = (i < 0 ? els.length : i + 1) + " / " + els.length; };
      addEventListener("scroll", paint, { passive: true }); paint();
    } catch (e) { onErr(String((e && e.message) || e)); }
  },
};
