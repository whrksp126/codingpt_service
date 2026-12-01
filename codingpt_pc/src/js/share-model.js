// share-model.js — 공유(묶음 I #22) 판정. 순수. 앱은 자동 복사본(shareModel.ts). 비밀값 규칙은 back utils/secretScan.js 와 같다.
// ── 공용
const RULES = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["aws", /\bAKIA[0-9A-Z]{16}\b/],
  ["github", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["slack", /\bxox[abeprs](?:\.xox[bp])?-[A-Za-z0-9-]{10,}/],
  ["openai-anthropic", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/],
  ["google", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["stripe", /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ["linear", /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/],
  ["codingpt", /\bcpt[dcx]_[A-Za-z0-9_-]{16,}/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["url-password", /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/'"]{1,60}:[^\s:@/'"]{4,}@/i],
  ["assignment", /(?:api[_-]?key|secret|passw(?:or)?d|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?(?=[^\s"']*\d)[A-Za-z0-9_\-/+=.]{12,}/i],
];
export const SECRET_LABEL = { "private-key": "개인 키", aws: "AWS 키", github: "GitHub 토큰", slack: "Slack 토큰", "openai-anthropic": "AI 서비스 키", google: "Google 키", stripe: "Stripe 키", linear: "Linear 키", codingpt: "CodingPT 토큰", jwt: "로그인 토큰", "url-password": "주소에 든 비밀번호", assignment: "비밀값처럼 보이는 설정" };
/** → [{kind, line}] — 값은 돌려주지 않는다(화면에 다시 보이지 않게). */
export function scanSecrets(text) {
  const s = String(text || "");
  const out = [];
  for (const [kind, re] of RULES) { const m = re.exec(s); if (m) out.push({ kind, line: s.slice(0, m.index).split("\n").length }); }
  return out;
}
export const SHARE_MAX = 2 * 1024 * 1024;
export const SHARE_DAYS = [1, 7, 30, 90];
export function shareKind(path) { return /\.(html?|xhtml)$/i.test(path) ? "html" : /\.(md|markdown|mdx)$/i.test(path) ? "markdown" : null; }
/** 이 파일 말고 옆 파일을 부르는 곳 수(그건 올라가지 않는다). */
export function localRefs(text, kind) {
  const set = new Set();
  const re = kind === "html" ? /\b(?:src|href)\s*=\s*["']([^"'#][^"']*)["']/gi : /\]\(([^)\s]+)\)/g;
  for (const m of String(text || "").matchAll(re)) if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(m[1])) set.add(m[1]);
  return set.size;
}
export function shareTitle(text, kind, name) {
  const m = kind === "html" ? /<title[^>]*>([^<]{1,160})<\/title>/i.exec(text) : /^#\s+(.{1,160})$/m.exec(text);
  return (m ? m[1].replace(/\s+/g, " ").trim() : "") || name;
}
/** 같은 파일이면 같은 열쇠(PC·폰이 같은 링크를 본다) — 이 글자의 sha256. */
export function shareSource(host, path) { return `${host}|${String(path).replace(/\\/g, "/").replace(/^~\//, "").replace(/^\/+|\/+$/g, "")}`; }
export function leftText(expiresAt, now) {
  const ms = Date.parse(expiresAt) - now;
  if (!(ms > 0)) return { key: "끝남", vars: {} };
  const h = Math.ceil(ms / 36e5);
  return h < 48 ? { key: "{n}시간 남음", vars: { n: h } } : { key: "{n}일 남음", vars: { n: Math.ceil(h / 24) } };
}
export function sizeText(n) { return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`; }
