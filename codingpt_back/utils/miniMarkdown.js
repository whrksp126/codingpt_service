/** 공유 페이지용 작은 Markdown → HTML. 원문의 HTML 은 전부 글자로 보인다(escape 먼저). 링크는 http(s)·mailto 만. */
'use strict';
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safe = (u) => /^(https?:\/\/|mailto:|#)/i.test(u);

function inline(src) {
  const keep = [];
  const put = (h) => `\u0000${keep.push(h) - 1}\u0000`;
  let s = String(src).replace(/\u0000/g, '');
  s = s.replace(/`([^`\n]+)`/g, (_, c) => put(`<code>${esc(c)}</code>`));
  s = s.replace(/!\[([^\]\n]{0,300})\]\(([^)\s]{1,2000})(?:\s+"[^"\n]*")?\)/g, (m, a, u) => (/^https:\/\//i.test(u) ? put(`<img alt="${esc(a)}" src="${esc(u)}">`) : m));
  s = s.replace(/\[([^\]\n]{1,500})\]\(([^)\s]{1,2000})(?:\s+"[^"\n]*")?\)/g, (m, a, u) => (safe(u) ? put(`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">${esc(a)}</a>`) : m));
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>').replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)] || '');
}
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

function renderMarkdown(text) {
  const L = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < L.length) {
    const l = L[i];
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l);
    if (f) {
      const body = []; i += 1;
      while (i < L.length && !L[i].trim().startsWith(f[1])) body.push(L[i++]);
      i += 1; out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`); continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i += 1; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push('<hr>'); i += 1; continue; }
    if (/^\s*>/.test(l)) {
      const body = []; while (i < L.length && /^\s*>/.test(L[i])) body.push(inline(L[i++].replace(/^\s*>\s?/, '')));
      out.push(`<blockquote>${body.join('<br>')}</blockquote>`); continue;
    }
    if (l.includes('|') && i + 1 < L.length && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(L[i + 1])) {
      const head = cells(l); i += 2; const rows = [];
      while (i < L.length && L[i].includes('|') && L[i].trim()) rows.push(cells(L[i++]));
      out.push(`<table><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`); continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l);
    if (li) {
      const stack = [];
      while (i < L.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(L[i]); if (!m) break;
        const ind = m[1].replace(/\t/g, '    ').length; const tag = /\d/.test(m[2]) ? 'ol' : 'ul';
        while (stack.length && stack[stack.length - 1].ind > ind) out.push(`</${stack.pop().tag}>`);
        if (!stack.length || stack[stack.length - 1].ind < ind) { stack.push({ ind, tag }); out.push(`<${tag}>`); }
        const box = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
        out.push(`<li>${box ? `${box[1] === ' ' ? '☐' : '☑'} ${inline(box[2])}` : inline(m[3])}</li>`); i += 1;
      }
      while (stack.length) out.push(`</${stack.pop().tag}>`);
      continue;
    }
    if (!l.trim()) { i += 1; continue; }
    const p = [];
    while (i < L.length && L[i].trim() && !/^(#{1,6}\s|\s{0,3}(```|~~~)|\s*>|\s*([-*+]|\d+[.)])\s)/.test(L[i])) p.push(inline(L[i++]));
    if (!p.length) p.push(inline(L[i++]));
    out.push(`<p>${p.join('<br>')}</p>`);
  }
  return out.join('\n');
}
module.exports = { renderMarkdown, inline };
