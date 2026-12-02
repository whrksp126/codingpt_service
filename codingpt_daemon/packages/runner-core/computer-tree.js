/** computer-tree.js — 접근성 트리 글의 차이·좁히기(순수). 참고 앱(MIT) computer-snapshot-tree-diff·computer-use-tree-text 이식. */
const LINE = /^(\t*)(\d+)(?= |$)/u;
function parse(text) {
  const lines = String(text || '').split('\n');
  const first = lines.findIndex((l) => LINE.test(l));
  if (first < 0) return { header: lines, elements: [], footer: [] };
  let last = first;
  for (let i = lines.length - 1; i > first; i--) if (LINE.test(lines[i])) { last = i; break; }
  const blank = lines.indexOf('', last);
  const end = blank < 0 ? lines.length : blank;
  const elements = [];
  for (const line of lines.slice(first, end)) {
    const m = LINE.exec(line);
    if (m) elements.push({ index: Number(m[2]), depth: m[1].length, lines: [line] });
    else elements[elements.length - 1].lines.push(line);
  }
  return { header: lines.slice(0, first), elements, footer: lines.slice(end) };
}
function join(header, body, footer) {
  const h = [...header];
  while (h.length && h[h.length - 1] === '') h.pop();
  return [...h, '', ...body, ...footer].join('\n');
}
function parents(els) {
  const out = new Map(); const p = [];
  for (const e of els) { p.length = Math.min(p.length, e.depth); out.set(e.index, p[p.length - 1]); p[e.depth] = e.index; }
  return out;
}
/** 새로 생기거나 옮겨진 것이 있으면 null — 전체를 보여야 자리를 안다. */
function diff(prev, next) {
  const a = parse(prev); const b = parse(next);
  if (!a.elements.length || !b.elements.length) return null;
  const pa = parents(a.elements); const pb = parents(b.elements);
  const has = new Set(b.elements.map((e) => e.index));
  const kept = a.elements.filter((e) => has.has(e.index));
  const body = []; let changed = 0;
  for (let i = 0; i < b.elements.length; i++) {
    const e = b.elements[i]; const o = kept[i];
    if (!o || o.index !== e.index || o.depth !== e.depth || pa.get(e.index) !== pb.get(e.index)) return null;
    if (o.lines.join('\n') !== e.lines.join('\n')) { changed += 1; body.push(...e.lines.map((l) => `~ ${l}`)); }
  }
  const gone = a.elements.map((e) => e.index).filter((i) => !has.has(i));
  if (gone.length) body.push(`- ${gone.join(', ')}`);
  const text = join(b.header, body.length ? ['Changes since the previous snapshot (~ changed, - removed). Unchanged elements are omitted and keep their indexes.', ...body] : ['No change in the accessibility tree since the previous snapshot.'], b.footer);
  return text.length > String(next).length * 0.5 && body.length ? null : { changed, removed: gone.length, text };
}
/** query = 그 글자가 든 요소와 조상만 · maxElements = 앞에서부터 그만큼. 번호는 그대로다. */
function narrow(text, { query, maxElements } = {}) {
  const t = parse(text);
  if (!t.elements.length) return text;
  let els = t.elements;
  if (query) {
    const q = String(query).toLowerCase(); const par = parents(els); const keep = new Set();
    for (const e of els) if (e.lines.join('\n').toLowerCase().includes(q)) { let i = e.index; while (i != null && !keep.has(i)) { keep.add(i); i = par.get(i); } }
    els = els.filter((e) => keep.has(e.index));
    if (!els.length) return join(t.header, [`No element matches "${query}".`], t.footer);
  }
  const n = Number(maxElements);
  const cut = n > 0 && els.length > n;
  if (cut) els = els.slice(0, n);
  return join(t.header, [...els.flatMap((e) => e.lines), ...(cut ? [`… truncated at ${n} elements`] : [])], t.footer);
}
module.exports = { parse, diff, narrow };
