// term-extra.js — 터미널 다듬기(묶음 H #26): 붙여넣기 준비·검색 판정(순수) + 검색 막대·오른쪽 클릭 메뉴.
//  구조는 참고 앱 TerminalSearch·TerminalContextMenu 를 따른다. 화면 정본은 데몬 VT 다 — 이 PC 의 xterm 만 지우는
//  "화면 지우기" 는 다른 기기와 어긋나므로 셸에 ⌃L 을 보낸다.
import { icons } from "./icons.js";
import * as i18n from "./i18n/index.js";

export const PASTE_MAX_BYTES = 16 * 1024 * 1024;   // 참고 앱 TERMINAL_PASTE_MAX_BYTES
const CHUNK = 16 * 1024;

/**
 * 붙여넣을 글 → 보낼 조각들. 순수.
 *  · 개행은 CR 하나(터미널 규칙).
 *  · 묶음(bracketed) 안의 글에 들어 있는 시작/끝 표식은 뺀다 — 남기면 거기서 묶음이 끝나 나머지가 명령으로 실행된다.
 *  · 조각 경계가 글자 하나(서로게이트 짝)를 가르지 않는다.
 */
export function pasteChunks(text, bracketed) {
  let s = String(text || "").replace(/\r\n|\n/g, "\r");
  if (bracketed) {
    let prev;
    do { prev = s; s = s.replace(/\x1b\[20[01]~/g, ""); } while (s !== prev);
    s = "\x1b[200~" + s + "\x1b[201~";
  }
  const out = [];
  for (let i = 0; i < s.length;) {
    let j = Math.min(s.length, i + CHUNK);
    const c = s.charCodeAt(j - 1);
    if (j < s.length && c >= 0xd800 && c <= 0xdbff) j -= 1;
    out.push(s.slice(i, j));
    i = j;
  }
  return out;
}
export function pasteTooLarge(text) { return String(text || "").length * 3 > PASTE_MAX_BYTES && new TextEncoder().encode(String(text)).length > PASTE_MAX_BYTES; }

/** 검색 개수 글. 강조 한도를 넘으면 xterm 이 index -1 을 준다 → "1000+". */
export function matchStatus(q, r) {
  if (!q) return "0/0";
  if (!r || !r.resultCount) return null;                 // null = 결과 없음
  return r.resultIndex === -1 ? `${r.resultCount}+` : `${r.resultIndex + 1}/${r.resultCount}`;
}
export function validRegex(q) { try { new RegExp(q); return true; } catch (_) { return false; } }

const DECO = { matchBackground: "#5c4a00", matchBorder: "#5c4a00", matchOverviewRuler: "#ffcc00", activeMatchBackground: "#c4580e", activeMatchBorder: "#ffcf6b", activeMatchColorOverviewRuler: "#ff9900" };

/** 검색 막대. pane 은 { body, term, searchAddon }. → { focus, next, prev, close } */
export function openTermSearch(pane, onClose) {
  const addon = pane.searchAddon;
  const t = i18n.t;
  const bar = document.createElement("div");
  bar.className = "pane-search";
  bar.innerHTML = `
    <span class="pane-search-ic">${icons.search({ size: 13 })}</span>
    <input class="pane-search-input" type="text" spellcheck="false" />
    <button class="pane-search-btn txt" data-a="case" aria-pressed="false">Aa</button>
    <button class="pane-search-btn txt" data-a="regex" aria-pressed="false">.*</button>
    <span class="pane-search-count">0/0</span>
    <button class="pane-search-btn" data-a="prev">${icons.chevronUp({ size: 14 })}</button>
    <button class="pane-search-btn" data-a="next">${icons.chevronDown({ size: 14 })}</button>
    <button class="pane-search-btn" data-a="close">${icons.x({ size: 14 })}</button>`;
  const $ = (a) => bar.querySelector(`[data-a="${a}"]`);
  const input = bar.querySelector(".pane-search-input");
  const count = bar.querySelector(".pane-search-count");
  input.placeholder = t('터미널 검색');
  for (const [a, s] of [["case", t('대소문자 구분')], ["regex", t('정규식')], ["prev", t('이전 (⇧Enter)')], ["next", t('다음 (Enter)')], ["close", t('닫기 (Esc)')]]) $(a).title = s;
  pane.body.appendChild(bar);
  pane.body.classList.add("search-open");
  let caseSensitive = false; let regex = false;
  const paint = (r) => {
    const s = regex && input.value && !validRegex(input.value) ? t('정규식 오류') : matchStatus(input.value, r);
    count.textContent = s === null ? t('결과 없음') : s;
    count.classList.toggle("none", s === null || (regex && !!input.value && !validRegex(input.value)));
  };
  const sub = addon.onDidChangeResults ? addon.onDidChangeResults(paint) : null;
  const clear = () => { try { addon.clearDecorations?.(); pane.term?.clearSelection?.(); } catch (_) { /* noop */ } };
  const find = (back, incremental) => {
    const q = input.value;
    if (!q || (regex && !validRegex(q))) { clear(); paint(null); return; }
    const o = { caseSensitive, regex, incremental: !!incremental, decorations: DECO };
    // 좁은 화면에서 강조 폭이 음수가 되면 애드온이 던진다 — 이동은 이미 끝난 뒤라 그 프레임 강조만 포기한다(참고 앱 safeFind).
    try { back ? addon.findPrevious(q, o) : addon.findNext(q, o); } catch (_) { /* noop */ }
  };
  const close = () => { try { sub?.dispose?.(); } catch (_) { /* noop */ } clear(); bar.remove(); pane.body?.classList.remove("search-open"); onClose(); };
  const toggle = (a, v) => { $(a).setAttribute("aria-pressed", String(v)); $(a).classList.toggle("on", v); find(false, true); input.focus(); };
  input.addEventListener("input", () => find(false, true));
  bar.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const g = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g";
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (g || (e.key === "Enter" && e.target === input)) { e.preventDefault(); e.stopPropagation(); find(e.shiftKey); }
  });
  $("case").onclick = () => { caseSensitive = !caseSensitive; toggle("case", caseSensitive); };
  $("regex").onclick = () => { regex = !regex; toggle("regex", regex); };
  $("prev").onclick = () => { find(true); input.focus(); };
  $("next").onclick = () => { find(false); input.focus(); };
  $("close").onclick = close;
  // 한 줄 선택이 있으면 그 글로 시작한다.
  const sel = String(pane.term?.getSelection?.() || "");
  if (sel && !sel.includes("\n") && sel.length <= 200) { input.value = sel; find(false, true); }
  setTimeout(() => { input.focus(); input.select(); }, 0);
  return { close, focus: () => { input.focus(); input.select(); }, next: () => find(false), prev: () => find(true) };
}

/** 오른쪽 클릭 메뉴 항목. h = { selection, copy, quote, selectAll, paste, quick, adopt, splitRight, splitDown, rename, copyId, clear, redraw, close, keys } */
export function termMenuItems(h) {
  const t = i18n.t; const k = h.keys || {};
  const it = (icon, label, onClick, key, off) => ({ icon: icons[icon]({ size: 15 }), label: label + (key ? `  ${key}` : ""), onClick, disabled: !!off });
  return [
    it("copy", t('복사'), h.copy, k.copy, !h.selection),
    ...(h.quote ? [it("chat", t('에이전트에게 보내기'), h.quote, "", !h.selection)] : []),
    it("viewList", t('전체 선택'), h.selectAll, k.selectAll),
    it("file", t('붙여넣기'), h.paste, k.paste),
    ...(h.quick ? [it("zap", t('빠른 명령'), h.quick)] : []),
    ...(h.adopt ? [it("handoffIn", t('채팅으로 이어가기'), h.adopt)] : []),
    ...(h.splitRight ? [{ type: "sep" }, it("splitRight", t('오른쪽으로 나누기'), h.splitRight, k.splitRight), it("splitDown", t('아래로 나누기'), h.splitDown, k.splitDown)] : []),
    { type: "sep" },
    it("search", t('터미널 검색'), h.find, k.find),
    it("edit", t('이름 변경'), h.rename),
    it("copy", t('터미널 번호 복사'), h.copyId),
    { type: "sep" },
    it("trash", t('화면 지우기'), h.clear, "", h.alt),
    it("refresh", t('화면 다시 그리기'), h.redraw),
    ...(h.close ? [{ type: "sep" }, it("x", t('닫기'), h.close, k.close)] : []),
  ];
}
