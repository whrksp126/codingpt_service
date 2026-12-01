/** 비밀값처럼 보이는 글 찾기 — 봇이 바깥으로 답장하기 전에 쓴다. 같은 규칙의 화면 판 = codingpt_pc/src/js/share-model.js(test/share.test.js 가 대조). */
'use strict';
const RULES = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws', /\bAKIA[0-9A-Z]{16}\b/],
  ['github', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['slack', /\bxox[abeprs](?:\.xox[bp])?-[A-Za-z0-9-]{10,}/],
  ['openai-anthropic', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/],
  ['google', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['stripe', /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ['linear', /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/],
  ['codingpt', /\bcpt[dcx]_[A-Za-z0-9_-]{16,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['url-password', /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/'"]{1,60}:[^\s:@/'"]{4,}@/i],
  ['assignment', /(?:api[_-]?key|secret|passw(?:or)?d|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?(?=[^\s"']*\d)[A-Za-z0-9_\-/+=.]{12,}/i],
];
const scanSecrets = (text) => RULES.filter(([, re]) => re.test(String(text || ''))).map(([k]) => k);
module.exports = { scanSecrets, RULES };
