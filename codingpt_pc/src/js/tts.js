// tts.js — 채팅 답변 [읽어 주기]. 엔진 = 웹뷰의 speechSynthesis(macOS 음성, 기기 안에서만 돈다).
//  목소리 = 설치된 것 중 최고 품질(premium/enhanced) 자동 선택 · 문장 단위 큐(긴 글 끊김 방지).
//  앱 services/tts.ts 와 같은 규칙: 한 번에 하나만, 코드 블록은 읽지 않음, 한글이 섞이면 한국어 목소리.
const S = typeof window !== "undefined" ? window.speechSynthesis : null;
let current = null;
try { S && S.getVoices(); } catch (_) { /* 목소리 목록 미리 로드(첫 호출은 비어 있을 수 있다) */ }
const subs = new Set();
function set(id) { if (current === id) return; current = id; subs.forEach((fn) => { try { fn(current); } catch (_) { /* noop */ } }); }

export function ttsAvailable() { return !!(S && typeof window.SpeechSynthesisUtterance === "function"); }

/** 마크다운 → 소리 내어 읽을 평문. 앱 speakable 과 같다. */
export function speakable(md) {
  return String(md || "")
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*\|?\s*:?-{2,}.*$/gm, "")
    .replace(/\|/g, ", ")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
export function langOf(text) {
  const ko = (text.match(/[가-힣]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return ko > 0 && ko * 3 >= latin ? "ko-KR" : "en-US";
}
export function stopSpeaking() { set(null); try { S && S.cancel(); } catch (_) { /* noop */ } }
// 그 언어의 가장 좋은 목소리. WebKit 은 macOS 목소리를 voiceURI 로 드러낸다:
//  com.apple.voice.premium.* > enhanced.* > compact.* / 장난감(speech.synthesis.voice.*)·Eloquence 는 제외.
//  사용자가 시스템 설정 > 손쉬운 사용 > 읽기 및 말하기 에서 받은 고급 음성이 있으면 그것을 쓴다.
function voiceScore(v, lang) {
  const uri = String(v.voiceURI || "") + " " + String(v.name || "");
  let s = 0;
  if (/premium|프리미엄/i.test(uri)) s += 300;
  else if (/enhanced|고급|향상/i.test(uri)) s += 200;
  else s += 100;
  if (/siri/i.test(uri)) s += 250;
  if (/speech\.synthesis\.voice|eloquence/i.test(uri)) s -= 1000;
  if (String(v.lang || "").replace("_", "-").toLowerCase() === lang.toLowerCase()) s += 20;
  if (v.localService) s += 5;
  return s;
}
export function bestVoice(lang) {
  const base = lang.slice(0, 2).toLowerCase();
  const vs = ((S && S.getVoices()) || []).filter((x) => String(x.lang || "").toLowerCase().startsWith(base));
  let best = null, bs = -Infinity;
  for (const v of vs) { const sc = voiceScore(v, lang); if (sc > bs) { bs = sc; best = v; } }
  return best;
}
// WebKit 은 긴 발화 하나를 도중에 끊거나 멈추는 일이 있다 — 문장 단위(최대 ~220자) 조각으로 큐에 넣는다.
function chunks(text) {
  const out = [];
  for (const para of text.split(/\n+/)) {
    const sents = para.match(/[^.!?。！？…]+[.!?。！？…]*["')\]]*\s*/g) || [para];
    let cur = "";
    for (const s of sents) {
      if ((cur + s).length > 220 && cur) { out.push(cur.trim()); cur = ""; }
      cur += s;
      while (cur.length > 220) { out.push(cur.slice(0, 220)); cur = cur.slice(220); }
    }
    if (cur.trim()) out.push(cur.trim());
  }
  return out.filter(Boolean);
}
export function speak(id, md) {
  if (!ttsAvailable()) return;
  const text = speakable(md);
  if (!text) return;
  try { S.cancel(); } catch (_) { /* noop */ }
  const lang = langOf(text);
  const voice = bestVoice(lang);
  const parts = chunks(text);
  const done = () => { if (current === id) set(null); };
  set(id);
  parts.forEach((p, i) => {
    const u = new window.SpeechSynthesisUtterance(p);
    u.lang = lang; u.rate = 1; u.pitch = 1;
    if (voice) u.voice = voice;
    if (i === parts.length - 1) u.onend = done;
    u.onerror = (e) => { if (e && e.error === "interrupted") return; done(); };
    S.speak(u);
  });
}
export function toggleSpeak(id, md) { if (current === id) stopSpeaking(); else speak(id, md); }
export function speakingId() { return current; }
/** 지금 읽는 id 가 바뀔 때 — 반환값으로 구독 해제. */
export function onSpeaking(fn) { subs.add(fn); return () => subs.delete(fn); }
