// dictation.js — 받아쓰기(묶음 H #19). 전역 단축키 하나로 지금 초점이 있는 곳(채팅·터미널·글칸·편집기)에 말한 글을 넣는다.
//  엔진 = 번들 cpt-stt(이 Mac 의 음성 인식). 화면은 참고 앱 DictationIndicator 의 알약.
//  규율: ① 허락을 받은 뒤에만 켠다(설정에 남고 언제든 끌 수 있다) ② 듣는 동안 알약이 늘 보인다 ③ Esc·[취소]·단축키로 바로 끈다
//   ④ 창을 가리면·60초 조용하면·5분이 되면 스스로 끈다 ⑤ 소리는 저장하지도 CodingPT 서버로 보내지도 않는다 ⑥ 터미널에 Enter 를 치지 않는다.
import { api } from "./api.js";
import { icons } from "./icons.js";
import { getPane } from "./pane.js";
import { state, wsRuntime } from "./state.js";
import { openDialog, btn, el, toast } from "./git-dialogs.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const KEY = "cpt.dictation.v1";                     // "on" = 허락함
const LOCALES = { ko: "ko-KR", en: "en-US", ja: "ja-JP", "zh-CN": "zh-CN", es: "es-ES", de: "de-DE", fr: "fr-FR" };
const SILENCE_MS = 60000; const MAX_MS = 5 * 60000; const STOP_WAIT_MS = 3500;
export function dictationAllowed() { try { return localStorage.getItem(KEY) === "on"; } catch (_) { return false; } }
export function setDictationAllowed(on) { try { if (on) localStorage.setItem(KEY, "on"); else localStorage.removeItem(KEY); } catch (_) { /* noop */ } if (!on) cancel(); }
/** 처음이면 무엇을 하는지 보여 주고 허락을 받는다 → Promise<boolean>. */
export function ensureDictationConsent() {
  if (dictationAllowed()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let ok = false;
    const d = openDialog({ title: t("받아쓰기를 켤까요?"), onClose: () => resolve(ok) });
    for (const s of [t("말하는 동안만 마이크를 켜고, 듣는 중이면 화면에 늘 표시합니다."), t("이 Mac 의 음성 인식(Apple)이 글로 바꿉니다. 기기 안에서 할 수 없는 언어면 Apple 서버를 거칠 수 있어요."), t("CodingPT 는 녹음을 저장하거나 서버로 보내지 않습니다. 설정 > 받아쓰기에서 언제든 끌 수 있어요.")]) { const p = el("div", "gd-text"); p.textContent = "· " + s; d.body.append(p); }
    d.foot.append(btn(t("취소"), "", d.close), btn(t("허락하고 켜기"), "primary", () => { ok = true; setDictationAllowed(true); d.close(); }));
  });
}

let cur = null;   // { id, text, target, pill, unlisten, stopping, timers, lastAt, queue }
export function dictating() { return !!cur; }

/** 넣을 곳 — 시작할 때 한 번 정한다. 초점이 옮겨 가도 글은 처음 자리로 간다. */
function findTarget() {
  const a = document.activeElement;
  const paneEl = a && a.closest ? a.closest(".pane") : null;
  const rt = wsRuntime(state.activeWsId);
  const pane = paneEl ? getPane(paneEl.dataset.paneId) : (!a || a === document.body) && rt && rt.focusId ? getPane(rt.focusId) : null;
  if (pane) {
    const conv = pane.activeConv?.();
    if (conv && conv.composer && typeof conv.composer._toggleMic === "function") return { kind: "chat", mic: conv.composer };
    if (pane.node.kind === "terminal" && pane.term && (a === pane.term.textarea || !a || a === document.body) && !pane._chatActive?.()) return { kind: "terminal", name: t("터미널"), insert: (s) => { if (!pane._disposed && pane.term) pane.insertText(s); } };
  }
  if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && /^(text|search|url|email|)$/.test(a.type || "")) || a.isContentEditable) && !a.readOnly && !a.disabled) {
    const range = a.isContentEditable && window.getSelection().rangeCount ? window.getSelection().getRangeAt(0).cloneRange() : null;
    return { kind: "text", name: t("글칸"), insert: (s) => {
      if (!a.isConnected) { navigator.clipboard?.writeText(s).catch(() => {}); toast(t("넣을 곳이 닫혀 글을 클립보드에 복사했어요")); return; }
      a.focus();
      if (range) { try { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); } catch (_) { /* 끝에 넣는다 */ } }
      let lead = "";
      if (typeof a.selectionStart === "number") { const b = a.value.slice(0, a.selectionStart); if (/\S$/.test(b)) lead = " "; }
      document.execCommand("insertText", false, lead + s);
    } };
  }
  return null;
}

export async function toggleDictation() {
  if (cur) { finish(); return; }
  if (document.documentElement.dataset.os === "windows") { toast(t("이 PC 에서는 받아쓰기를 쓸 수 없어요")); return; }
  const target = findTarget();
  if (!target) { toast(t("글을 넣을 곳을 먼저 눌러 주세요")); return; }
  const back = document.activeElement;
  if (!(await ensureDictationConsent())) return;
  if (target.kind === "chat") { void target.mic._toggleMic(); return; }     // 채팅 입력칸은 자기 마이크 버튼이 표시한다
  if (cur) return;
  try { back?.focus?.(); } catch (_) { /* noop */ }
  const s = { id: 0, text: "", target, pill: null, unlisten: null, stopping: false, queue: [], timers: [], lastAt: Date.now(), ready: false };
  cur = s; draw(s);
  try {
    s.unlisten = await api.onStt((p) => { if (!s.id) s.queue.push(p); else on(s, p); });
    const id = await api.sttStart(LOCALES[i18n.getLang()] || "en-US");
    if (cur !== s) { api.sttCancel().catch(() => {}); s.unlisten?.(); return; }
    s.id = id; for (const p of s.queue.splice(0)) on(s, p);
    const tick = setInterval(() => { if (Date.now() - s.lastAt > SILENCE_MS) { toast(t("1분 동안 조용해서 받아쓰기를 멈췄어요")); finish(); } }, 2000);
    const max = setTimeout(() => { toast(t("5분이 되어 받아쓰기를 멈췄어요")); finish(); }, MAX_MS);
    s.timers.push(() => clearInterval(tick), () => clearTimeout(max));
  } catch (_) { end(s); toast(t("음성 인식을 시작할 수 없습니다.")); }
}
function on(s, p) {
  if (cur !== s || !p || p.id !== s.id) return;
  if (p.t === "ready") { s.ready = true; paint(s); } else if (p.t === "level") s.pill?.style.setProperty("--lv", String(Math.max(0, Math.min(1, Number(p.v) || 0))));
  else if (p.t === "text") { const v = String(p.text || ""); if (v !== s.text) s.lastAt = Date.now(); s.text = v; paint(s); }
  else if (p.t === "error") { const keep = s.text; end(s); if (keep) s.target.insert(keep); toast(p.code === "mic_denied" ? t("마이크 권한이 필요합니다.") : p.code === "speech_denied" ? t("음성 인식 권한이 필요합니다.") : t("음성 인식을 시작할 수 없습니다.")); }
  else if (p.t === "end" || p.t === "exit") deliver(s);
}
function deliver(s) { const v = s.text.trim(); end(s); if (v) s.target.insert(v); else if (!s.ready && !s.stopping) toast(t("음성 인식을 시작할 수 없습니다.")); }
/** 그만 듣고 들은 글을 넣는다. */
function finish() {
  const s = cur; if (!s || s.stopping) return;
  s.stopping = true; paint(s);
  api.sttStop().catch(() => {});
  const w = setTimeout(() => { if (cur === s) { api.sttCancel().catch(() => {}); deliver(s); } }, STOP_WAIT_MS);
  s.timers.push(() => clearTimeout(w));
}
/** 바로 끄고 들은 글을 버린다. */
export function cancel() { const s = cur; if (!s) return; api.sttCancel().catch(() => {}); end(s); }
function end(s) { for (const f of s.timers) f(); try { s.unlisten?.(); } catch (_) { /* noop */ } s.pill?.remove(); document.removeEventListener("keydown", onKey, true); if (cur === s) cur = null; }
function onKey(e) { if (e.key === "Escape" && cur && !e.isComposing) { e.preventDefault(); e.stopPropagation(); cancel(); } }
document.addEventListener("visibilitychange", () => { if (document.hidden && cur) finish(); });
window.addEventListener("beforeunload", () => cancel());

function draw(s) {
  const p = el("div", "dict-pill"); p.setAttribute("role", "status"); p.setAttribute("aria-live", "polite");
  p.innerHTML = `<span class="dict-ic">${icons.mic({ size: 14 })}</span><span class="dict-t"></span><button class="btn small ghost" data-a="x"></button><button class="btn small primary" data-a="ok"></button>`;
  p.querySelector('[data-a="x"]').textContent = t("취소"); p.querySelector('[data-a="x"]').title = "Esc"; p.querySelector('[data-a="ok"]').textContent = t("넣기");
  p.addEventListener("mousedown", (e) => e.preventDefault());   // 초점을 빼앗지 않는다
  p.querySelector('[data-a="x"]').onclick = () => cancel(); p.querySelector('[data-a="ok"]').onclick = () => finish();
  s.pill = p; document.body.append(p); document.addEventListener("keydown", onKey, true); paint(s);
}
function paint(s) { if (!s.pill) return; s.pill.classList.toggle("ready", s.ready && !s.stopping); s.pill.querySelector(".dict-t").textContent = s.stopping ? t("마무리하는 중…") : s.text || (s.ready ? t("듣는 중…") : t("마이크를 켜는 중…")); s.pill.querySelector('[data-a="ok"]').disabled = s.stopping; }

/** 설정 > 받아쓰기. */
export function renderDictation(host) {
  //  설정의 다른 화면과 같은 문법(sett-row · sett-label/desc · 아래 안내 note) — 2026-12-02 정리.
  host.innerHTML = "";
  const card = el("div", "sm-card2");
  const row = el("label", "sett-row");
  const copy = el("span", "sett-copy");
  const lb = el("span", "sett-label"); lb.textContent = t("받아쓰기");
  const ds = el("span", "sett-desc"); ds.textContent = t("말한 글을 지금 초점이 있는 곳에 넣습니다. 끄면 채팅의 마이크도 켜지지 않아요.");
  copy.append(lb, ds);
  const c = el("input", "tgl"); c.type = "checkbox"; c.checked = dictationAllowed();
  c.onchange = async () => { if (c.checked) c.checked = await ensureDictationConsent(); else setDictationAllowed(false); };
  row.append(copy, c); card.append(row);
  const ul = el("ul", "sm-section-note sm-bullets");
  for (const x of [t("단축키는 설정 > 단축키의 '받아쓰기' 에서 바꿀 수 있어요."), t("듣는 동안 화면 아래에 늘 표시되고, Esc 나 [취소] 로 바로 끕니다. 60초 조용하거나 5분이 지나거나 창을 가리면 스스로 꺼져요."), t("터미널에는 글만 넣고 Enter 는 치지 않습니다."), t("CodingPT 는 녹음을 저장하거나 서버로 보내지 않습니다.")]) { const li = el("li"); li.textContent = x; ul.append(li); }
  host.append(card, ul);
}
