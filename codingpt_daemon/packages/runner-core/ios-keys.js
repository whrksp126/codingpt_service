'use strict';
// ios-keys.js — iOS 시뮬레이터 HID 글자(묶음 H #29). usage 표는 Orca emulator-keyboard-frame.ts(MIT).
const ASCII = {};
for (let i = 0; i < 26; i += 1) { ASCII[String.fromCharCode(97 + i)] = [4 + i, false]; ASCII[String.fromCharCode(65 + i)] = [4 + i, true]; }
for (let i = 0; i < 10; i += 1) { ASCII['1234567890'[i]] = [30 + i, false]; ASCII['!@#$%^&*()'[i]] = [30 + i, true]; }
for (const [a, b, u] of [['-', '_', 45], ['=', '+', 46], ['[', '{', 47], [']', '}', 48], ['\\', '|', 49], [';', ':', 51], ["'", '"', 52], ['`', '~', 53], [',', '<', 54], ['.', '>', 55], ['/', '?', 56]]) { ASCII[a] = [u, false]; ASCII[b] = [u, true]; }
ASCII[' '] = [44, false]; ASCII['\n'] = [40, false]; ASCII['\t'] = [43, false];
const NAMED = { enter: 40, escape: 41, del: 42, tab: 43, right: 79, left: 80, down: 81, up: 82, forwardDel: 76, moveHome: 74, moveEnd: 77, pageUp: 75, pageDown: 78 };
const SHIFT = 225; const CMD = 227;
const tap = (usage, mod) => {
  const f = [{ type: 'down', usage }, { type: 'up', usage }];
  return mod ? [{ type: 'down', usage: mod }, ...f, { type: 'up', usage: mod }] : f;
};
/** 글 → 프레임. 표에 없는 글자(한글 등)가 있으면 null — 호출측이 클립보드 붙여넣기로 보낸다. */
function framesForText(text) {
  const out = [];
  for (const c of String(text || '')) { if (c === '\r') continue; const k = ASCII[c]; if (!k) return null; out.push(...tap(k[0], k[1] ? SHIFT : 0)); }
  return out;
}
function framesForKey(name) { const u = NAMED[name]; return u ? tap(u) : null; }
const pasteFrames = () => tap(25, CMD);   // ⌘V
module.exports = { framesForText, framesForKey, pasteFrames };
