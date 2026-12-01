// 실행 취소 기록 — 입력칸·편집기가 함께 쓰는 한 벌.
//  앱 메뉴에 Undo/Redo 가 없어 웹뷰가 ⌘Z 를 대신 해 주지 않는다 → 기록을 직접 쥔다.
//  ★ 묶는 기준 = **macOS 기본(NSTextView) 그대로**(2026-10-07 실측 + 사용자 확정 "네이티브와 동일하게"):
//    이어서 친 글·지운 글은 전부 한 단계다(낱말·줄바꿈·쉼으로 끊지 않는다. 한글도 같다).
//    단계가 끊기는 때는 커서를 옮겼을 때 · 붙여넣기/잘라내기 · 서식 같은 다른 편집뿐이다.
//  순수 로직(createHistory)은 DOM 을 모른다 — 상태는 부르는 쪽이 정한 값 그대로 보관만 한다.

/** 같은 종류 입력이 이 시간 안에 이어지면 한 단계로 묶는다 — macOS 기본은 시간으로 끊지 않는다. */
export const GROUP_MS = Infinity;
const MAX_STEPS = 300;

/**
 * 기록 한 벌. initial = 처음 상태(여기까지 되돌아간다).
 *  record(state, { kind, boundary, now }) — 편집 뒤의 상태를 적는다. kind 가 직전과 같고 GROUP_MS 안이면 한 단계로 묶고,
 *    boundary(띄어쓰기·줄바꿈)면 그 입력까지 담고 단계를 닫는다.
 *  seal() — 지금 단계를 닫는다(커서를 옮겼을 때·도구 버튼 앞).
 *  undo()/redo() → 돌아갈 상태 또는 null.
 */
export function createHistory(initial) {
  let stack = [initial];
  let cur = 0;
  let open = false;   // 맨 위 단계가 아직 이어 쓰는 중인가
  let lastKind = "";
  let lastT = 0;
  return {
    record(state, o = {}) {
      const kind = o.kind || "";
      const now = o.now == null ? Date.now() : o.now;
      const merge = open && cur > 0 && cur === stack.length - 1 && !!kind && kind === lastKind && now - lastT < GROUP_MS;
      if (merge) stack[cur] = state;
      else {
        stack = stack.slice(0, cur + 1);
        stack.push(state);
        if (stack.length > MAX_STEPS) stack.shift();
        cur = stack.length - 1;
      }
      open = !!kind && !o.boundary;
      lastKind = kind;
      lastT = now;
    },
    seal() { open = false; },
    undo() { open = false; if (cur <= 0) return null; cur -= 1; return stack[cur]; },
    redo() { open = false; if (cur >= stack.length - 1) return null; cur += 1; return stack[cur]; },
    canUndo: () => cur > 0,
    canRedo: () => cur < stack.length - 1,
    size: () => stack.length,
  };
}

/** input 이벤트 → { kind, boundary }. 치기와 지우기는 한 덩어리("type")로 이어지고, 나머지(붙여넣기·잘라내기·서식)는 늘 제 단계다. */
export function classifyInput(e) {
  const type = (e && e.inputType) || "";
  //  조합 입력(한글·일본어…) — 조합이 끝날 때 한 번만 적는다(받는 쪽이 composition 을 보고 건너뛴다).
  if (type === "insertCompositionText" || type === "insertFromComposition" || type === "deleteCompositionText") return { kind: "type", boundary: false, composition: true };
  if (type === "insertText" || type === "insertParagraph" || type === "insertLineBreak") return { kind: "type", boundary: false };
  if (type.startsWith("delete") && type !== "deleteByCut" && type !== "deleteByDrag") return { kind: "type", boundary: false };
  return { kind: "", boundary: true };
}

/** ⌘Z / ⇧⌘Z / ⌘Y 인가 — "undo" | "redo" | "". */
export function undoKeyOf(e) {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return "";
  const k = String(e.key || "").toLowerCase();
  if (k === "z") return e.shiftKey ? "redo" : "undo";
  if (k === "y" && !e.shiftKey) return "redo";
  return "";
}

const MOVE_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
/** 커서를 옮기는 키인가 — 옮기면 단계를 닫는다. */
export const isMoveKey = (e) => MOVE_KEYS.has(e.key);

/**
 * root 안의 모든 글 입력칸(input·textarea)에 실행 취소를 건다(위임 — 나중에 그려지는 칸도 된다).
 *  앱 메뉴에 Undo/Redo 가 없어(터미널·IDE 가 ⌘Z 를 직접 받게 하려고 뺐다) 웹뷰가 대신 해 주지 않는다.
 *  되돌린 뒤에는 input 이벤트를 다시 쏜다 — 검색칸처럼 값을 듣는 쪽이 따라오게.
 */
export function attachInputUndo(root) {
  const hist = new WeakMap();
  const isField = (n) => !!n && !n.closest?.(".monaco-editor, .CodeMirror, .xterm, [data-own-undo]") && (n.tagName === "TEXTAREA" || (n.tagName === "INPUT" && /^(text|search|url|email|tel|)$/.test(n.getAttribute("type") || "")));
  const snap = (n) => ({ v: n.value, s: n.selectionStart, e: n.selectionEnd });
  const histOf = (n) => { let h = hist.get(n); if (!h) { h = createHistory(snap(n)); hist.set(n, h); } return h; };
  let replaying = false;
  let composing = false;
  let keepFocus = null;
  const last = new WeakMap();   // 칸 → 마지막으로 적은 값(같은 값이면 적지 않는다)
  const record = (n, o) => { const st = snap(n); if (last.get(n) === st.v) return; last.set(n, st.v); histOf(n).record(st, o); };
  root.addEventListener("focusin", (e) => { if (isField(e.target)) { histOf(e.target); if (!last.has(e.target)) last.set(e.target, e.target.value); } });
  //  한글(조합 입력) — 조합 중에는 적지 않고 음절이 확정될 때 한 번 적는다(편집기와 같은 규칙).
  root.addEventListener("compositionstart", (e) => { if (isField(e.target)) composing = true; });
  root.addEventListener("compositionend", (e) => { const n = e.target; if (!isField(n)) return; composing = false; setTimeout(() => { if (!composing) record(n, { kind: "type", boundary: false }); }, 0); });
  root.addEventListener("input", (e) => {
    const n = e.target;
    if (replaying || !isField(n)) return;
    const c = classifyInput(e);
    if (composing || c.composition) return;
    record(n, c);
  });
  root.addEventListener("mousedown", (e) => { if (isField(e.target)) histOf(e.target).seal(); });
  root.addEventListener("keydown", (e) => {
    const n = e.target;
    if (!isField(n)) return;
    if (e.defaultPrevented) return;   // 안쪽에서 이미 되돌렸다(화면마다 건 것 + 문서 전체)
    const k = undoKeyOf(e);
    if (!k) { if (isMoveKey(e)) histOf(n).seal(); return; }
    e.preventDefault(); e.stopPropagation();
    //  마지막 음절이 조합 중이면 확정시키고(포커스를 뗐다 붙인다) 그 글까지 적은 뒤 되돌린다 — 안 그러면 첫 ⌘Z 가 먹지 않는다.
    if (composing || e.isComposing) { keepFocus = n; n.blur(); composing = false; n.focus(); keepFocus = null; record(n, { kind: "type", boundary: false }); }
    record(n, { kind: "", boundary: true });   // 코드로 바뀐 값이 있으면 그것도 한 단계
    const st = k === "undo" ? histOf(n).undo() : histOf(n).redo();
    if (!st) return;
    n.value = st.v; last.set(n, st.v);
    try { n.setSelectionRange(st.s, st.e); } catch (_) { /* 선택을 못 잡는 칸 */ }
    replaying = true;
    try { n.dispatchEvent(new Event("input", { bubbles: true })); } finally { replaying = false; }
  });
  //  값을 코드로 바꾼 뒤(초기화·되돌리기) 그 칸의 기록을 새로 시작하게 한다.
  //  holding(n) — 조합을 확정시키려고 잠깐 포커스를 뗀 칸인가(그 blur 로 편집을 끝내면 안 되는 쪽이 묻는다).
  return { reset(n) { if (n) { hist.delete(n); last.delete(n); } }, holding: (n) => keepFocus === n };
}

// ── 글상자(contenteditable) — 채팅 입력칸 두 곳(conv-composer·chat-view)이 쓴다 ──
//  상태 = 안쪽 마크업 + 캐럿 자리(자식 순번 길). 마크업은 이 글상자에서 방금 읽은 것을 그대로 되돌릴 뿐이다.

const pathOf = (root, node, off) => {
  const path = [off];
  for (let n = node; n && n !== root; n = n.parentNode) { if (!n.parentNode) return null; path.unshift([...n.parentNode.childNodes].indexOf(n)); }
  return path;
};
const placeAt = (root, path) => {
  let n = root;
  for (let i = 0; i < path.length - 1; i++) { const c = n.childNodes[path[i]]; if (!c) return null; n = c; }
  const max = n.nodeType === 3 ? n.length : n.childNodes.length;
  return { n, o: Math.max(0, Math.min(path[path.length - 1], max)) };
};

/** 캐럿이 보이게 글상자를 굴린다. 캐럿을 코드로 옮기면 웹뷰가 화면을 따라오게 하지 않는다. */
export function revealCaret(el) {
  const sel = window.getSelection();
  if (!el || !sel || !sel.focusNode || !el.contains(sel.focusNode) || el.scrollHeight <= el.clientHeight + 1) return;
  const n = sel.focusNode;
  const o = sel.focusOffset;
  const r = document.createRange();
  const rectOf = (a, b) => { try { r.setStart(n, a); r.setEnd(n, b); const l = r.getClientRects(); return l.length ? l[l.length - 1] : null; } catch (_) { return null; } };
  const len = n.nodeType === 3 ? n.length : n.childNodes.length;
  let box = rectOf(o, o);
  if ((!box || !box.height) && o < len) box = n.nodeType === 3 ? rectOf(o, o + 1) : n.childNodes[o].getBoundingClientRect?.() || rectOf(o, o + 1);
  if ((!box || !box.height) && o > 0) box = n.nodeType === 3 ? rectOf(o - 1, o) : n.childNodes[o - 1].getBoundingClientRect?.() || rectOf(o - 1, o);
  if ((!box || !box.height) && n !== el && n.nodeType === 1) box = n.getBoundingClientRect();
  if (!box || !box.height) return;
  const view = el.getBoundingClientRect();
  //  화면 확대(transform)가 걸려 있으면 화면 좌표와 스크롤 단위가 다르다.
  const k = el.offsetHeight ? view.height / el.offsetHeight : 1;
  const pad = 4 * k;
  if (box.top < view.top + pad) el.scrollTop -= (view.top + pad - box.top) / (k || 1);
  else if (box.bottom > view.bottom - pad) el.scrollTop += (box.bottom - view.bottom + pad) / (k || 1);
}

/**
 * 글상자에 실행 취소를 건다. onApply = 되돌린 뒤 부르는 쪽이 제 상태(초안·버튼·칩)를 맞추는 곳. busy = 지금은 되돌리지 않는다.
 *  코드로 바꾼 글(되부르기·명령 고르기·칩 넣기)은 다음 입력이나 ⌘Z 때 한 단계로 적는다.
 */
export function attachEditableUndo(el, { onApply, busy } = {}) {
  const snap = () => {
    const sel = window.getSelection();
    const inside = sel && sel.focusNode && el.contains(sel.focusNode);
    return { h: el.innerHTML, p: inside ? pathOf(el, sel.focusNode, sel.focusOffset) : null };
  };
  let hist = createHistory(snap());
  let last = el.innerHTML;
  let composing = false;
  let replaying = false;
  const record = (o) => { const st = snap(); if (st.h === last) return; last = st.h; hist.record(st, o); };
  el.addEventListener("compositionstart", () => { composing = true; });
  el.addEventListener("compositionend", () => { composing = false; setTimeout(() => { if (!composing && !busy?.()) record({ kind: "type", boundary: false }); }, 0); });
  el.addEventListener("input", (e) => {
    if (replaying || busy?.()) return;
    const c = classifyInput(e);
    if (composing || c.composition) return;
    record(c);
  });
  el.addEventListener("mousedown", () => hist.seal());
  el.addEventListener("paste", () => { if (!busy?.()) { record({ kind: "", boundary: true }); hist.seal(); } }, true);
  el.addEventListener("keydown", (e) => {
    const k = undoKeyOf(e);
    if (!k) { if (isMoveKey(e)) hist.seal(); return; }
    e.preventDefault(); e.stopImmediatePropagation();
    if (busy?.()) return;
    if (composing || e.isComposing) { el.blur(); composing = false; el.focus(); }
    record({ kind: "", boundary: true });
    const st = k === "undo" ? hist.undo() : hist.redo();
    if (!st) return;
    replaying = true;
    try {
      el.innerHTML = st.h; last = el.innerHTML;
      const at = st.p && placeAt(el, st.p);
      const sel = window.getSelection();
      const r = document.createRange();
      if (at) r.setStart(at.n, at.o); else { r.selectNodeContents(el); r.collapse(false); }
      r.collapse(true);
      sel.removeAllRanges(); sel.addRange(r);
      onApply?.();
      revealCaret(el);
    } finally { replaying = false; }
  }, true);
  return {
    seal: () => hist.seal(),
    /** 보내고 비운 뒤 — 기록을 새로 시작한다. */
    reset: () => { last = el.innerHTML; hist = createHistory(snap()); },
  };
}
