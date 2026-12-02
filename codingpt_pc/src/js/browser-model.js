// browser-model.js — 브라우저 pane 다듬기(묶음 H #28)의 순수 판정 한 벌. 앱은 자동 복사본(scripts/sync-git-model.mjs).
// ── 공용 (아래는 앱 workspace/browser/browserModel.ts 로 복사된다)

/** 화면 크기 — 참고 앱 browser viewport presets. */
export const VIEWPORTS = [
  { id: "", w: 0, h: 0, label: "" },
  { id: "mobile-s", w: 320, h: 568, label: "Mobile S — 320 × 568" },
  { id: "mobile-m", w: 375, h: 667, label: "Mobile M — 375 × 667" },
  { id: "mobile-l", w: 425, h: 812, label: "Mobile L — 425 × 812" },
  { id: "tablet", w: 768, h: 1024, label: "Tablet — 768 × 1024" },
  { id: "laptop", w: 1024, h: 768, label: "Laptop — 1024 × 768" },
  { id: "laptop-l", w: 1440, h: 900, label: "Laptop L — 1440 × 900" },
  { id: "desktop", w: 1920, h: 1080, label: "Desktop — 1920 × 1080" },
];
export const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
export function zoomStep(z, dir) {
  const i = ZOOMS.findIndex((x) => x >= z - 0.001);
  const at = i < 0 ? ZOOMS.length - 1 : i;
  if (dir > 0) return ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS[at] > z + 0.001 ? at : at + 1)];
  return ZOOMS[Math.max(0, at - 1)];
}

/** 페이지 안에서 도는 찾기 스크립트(멱등). 페이지 DOM 은 바꾸지 않는다 — CSS 강조(Highlight)만 쓴다. */
export const FIND_JS = `(function(){if(window.__cptFind)return;var S={q:'',cs:false,list:[],i:-1};
var clear=function(){try{CSS.highlights.delete('cpt-find');CSS.highlights.delete('cpt-find-cur');}catch(e){}S={q:'',cs:false,list:[],i:-1};};
var style=function(){try{if(window.__cptFindSheet)return;var s=new CSSStyleSheet();s.replaceSync('::highlight(cpt-find){background:#ffe08a;color:#000}::highlight(cpt-find-cur){background:#ff9632;color:#000}');document.adoptedStyleSheets=document.adoptedStyleSheets.concat([s]);window.__cptFindSheet=s;}catch(e){}};
var scan=function(q,cs){var out=[],n,w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,{acceptNode:function(t){var p=t.parentElement;if(!p||/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName))return 2;return 1;}});
var nd=cs?q:q.toLowerCase();while((n=w.nextNode())&&out.length<1000){var t=cs?n.data:n.data.toLowerCase();if(t.length!==n.data.length)t=n.data;var a=-1;while((a=t.indexOf(nd,a+1))>=0&&out.length<1000){var r=document.createRange();r.setStart(n,a);r.setEnd(n,a+nd.length);var rc=r.getClientRects();if(rc.length)out.push(r);a+=nd.length-1;}}return out;};
window.__cptFind=function(q,cs,dir){try{if(!q){clear();return {n:0,i:-1};}
var same=S.q===q&&S.cs===cs&&S.list.length&&S.list[0].startContainer.isConnected;
if(same&&dir){S.i=(S.i+dir+S.list.length)%S.list.length;}else{var l=scan(q,cs);var k=0;for(var j=0;j<l.length;j++){if(l[j].getBoundingClientRect().top>=0){k=j;break;}}S={q:q,cs:cs,list:l,i:l.length?k:-1};}
style();try{CSS.highlights.set('cpt-find',new (Function.prototype.bind.apply(Highlight,[null].concat(S.list)))());CSS.highlights.set('cpt-find-cur',S.i>=0?new Highlight(S.list[S.i]):new Highlight());}catch(e){try{var s=getSelection();s.removeAllRanges();if(S.i>=0)s.addRange(S.list[S.i]);}catch(_){}}
if(S.i>=0){var b=S.list[S.i].getBoundingClientRect();if(b.top<60||b.bottom>innerHeight-40||b.left<0||b.right>innerWidth){var p=S.list[S.i].startContainer.parentElement;if(p)p.scrollIntoView({block:'center',inline:'nearest'});}}
return {n:S.list.length,i:S.i};}catch(e){return {n:0,i:-1};}};})();`;
export function findCall(q, cs, dir) { return `window.__cptFind?window.__cptFind(${JSON.stringify(String(q || ""))},${!!cs},${dir | 0}):{n:0,i:-1}`; }
export function findStatus(q, r) { return !q ? "0/0" : !r || !r.n ? null : `${r.i + 1}/${r.n}${r.n >= 1000 ? "+" : ""}`; }

/** 한 줄로(제어문자·줄바꿈 제거) — 페이지가 준 글은 길이를 제한하고 코드 울타리를 끊지 못하게 한다. */
export function inline(s, max = 300) { return String(s || "").replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").replace(/`/g, "'").trim().slice(0, max); }
export const NOTE_MAX = 20;
export const NOTE_TEXT_MAX = 2000;
/**
 * 주석 묶음 → 에이전트에게 줄 글(참고 앱 browser-annotation-output 의 구성).
 *  notes = [{ intent:"change"|"question", comment, url, selector, text, src:{file,line}, image, rect }]
 *  L = 화면 언어의 낱말 { title, page, change, question, element, source, shot, untrusted }
 */
export function notesText(notes, L) {
  const out = [`## ${L.title}`];
  let url = null;
  notes.forEach((n, i) => {
    if (n.url !== url) { url = n.url; out.push("", `**${L.page}:** ${inline(n.url, 500)}`); }
    out.push("", `### ${i + 1}. ${n.intent === "question" ? L.question : L.change}`);
    const c = String(n.comment || "").trim().slice(0, NOTE_TEXT_MAX);
    if (c) out.push(c);
    out.push(`- ${L.element}: \`${inline(n.selector)}\`${n.text ? ` "${inline(n.text, 80)}"` : ""}`);
    if (n.src && n.src.file) out.push(`- ${L.source}: \`${inline(n.src.file, 300)}${n.src.line ? ":" + n.src.line : ""}\``);
    if (n.rect) out.push(`- ${Math.round(n.rect.w)} × ${Math.round(n.rect.h)} @ ${Math.round(n.rect.x)}, ${Math.round(n.rect.y)}`);
    if (n.image) out.push(`- ${L.shot}: ${n.image}`);
  });
  out.push("", L.untrusted);
  return out.join("\n");
}
/** 방문 기록 거르기·묶기. now 기준 today / week / older. */
export function historyRows(list, q, now) {
  const s = String(q || "").trim().toLowerCase();
  const rows = (list || []).filter((e) => e && e.u && (!s || e.u.toLowerCase().includes(s) || String(e.t || "").toLowerCase().includes(s))).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  return rows.map((e) => ({ ...e, bucket: (e.ts || 0) >= d0.getTime() ? "today" : (e.ts || 0) >= d0.getTime() - 6 * 864e5 ? "week" : "older" }));
}
/** 지우기 범위 → 남길 것. range = hour | today | all */
export function historyAfterClear(list, range, now) {
  if (range === "all") return [];
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  const from = range === "hour" ? now - 3600e3 : d0.getTime();
  return (list || []).filter((e) => (e.ts || 0) < from);
}
