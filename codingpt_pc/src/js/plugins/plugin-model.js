// 플러그인 순수 판정 — 문구·토큰 옮기기·고르기. 앱 pluginModel.ts 는 자동 복사본(scripts/sync-git-model.mjs).
// ── 공용
const rgb = (h) => { const s = String(h || "").replace("#", ""); const x = s.length === 3 ? [...s].map((c) => c + c).join("") : s.slice(0, 6); if (!/^[0-9a-f]{6}$/i.test(x)) return null; const n = parseInt(x, 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const toHex = (a) => "#" + a.map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")).join("");
/** a 를 p(0~1)만큼 b 위에. */
export function mix(a, b, p) { const x = rgb(a), y = rgb(b); return x && y ? toHex(x.map((v, i) => v * p + y[i] * (1 - p))) : null; }
const lum = (h) => { const c = rgb(h); if (!c) return 0; const f = c.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
export function contrast(a, b) { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
/**
 * 참고 앱 테마 토큰 → 우리 토큰(#hex). resolve = 색 글자를 #rrggbb 로 바꾸는 함수(못 바꾸면 null).
 *  바탕·글자가 없거나 대비 4.5 아래면 null(읽을 수 없는 테마는 입히지 않는다).
 */
export function mapTheme(theme, resolve) {
  const T = (theme && theme.tokens) || {}; const g = (...ks) => { for (const k of ks) { const v = T[k] && resolve(T[k]); if (v && rgb(v)) return toHex(rgb(v)); } return null; };
  const bg = g("--background"), fg = g("--foreground");
  if (!bg || !fg || contrast(bg, fg) < 4.5) return null;
  const ok = (c, on, min) => (c && contrast(c, on) >= min ? c : null);
  const base = ok(g("--editor-surface"), fg, 4.5) || bg;
  const surface = ok(g("--worktree-sidebar", "--sidebar"), fg, 4.5) || mix(fg, bg, 0.04);
  const card = ok(g("--popover", "--card"), fg, 4.5) || mix(fg, bg, 0.05);
  const muted = ok(g("--muted-foreground"), bg, 3);
  const out = { "--base": base, "--surface": surface, "--elevated": card, "--elevated2": ok(g("--secondary", "--muted"), fg, 3) || mix(fg, bg, 0.12), "--hover": fg + "0f", "--selected": fg + "16", "--pressed": fg + "20",
    "--border": g("--border") || mix(fg, bg, 0.14), "--border-ctrl": g("--input", "--border") || mix(fg, bg, 0.2), "--border-strong": mix(fg, bg, 0.34), "--text": fg, "--text2": mix(fg, bg, 0.76), "--text3": muted || mix(fg, bg, 0.6), "--dim": muted ? mix(muted, bg, 0.82) : mix(fg, bg, 0.45) };
  const link = ok(g("--text-link"), base, 4.5); if (link) out["--info"] = link;
  const add = ok(g("--git-decoration-added", "--diff-added"), surface, 3), del = ok(g("--git-decoration-deleted", "--diff-removed"), surface, 3);
  if (add) out["--success"] = add; if (del) out["--error"] = del;
  return out;
}
export const UNSUPPORTED = { engine: "더 새로운 버전이 필요해요", worker: "코드를 실행하는 플러그인은 지원하지 않아요", vm: "가상 머신 플러그인은 지원하지 않아요", isolated: "격리 창이 필요한 편집기라 아직 지원하지 않아요", kinds: "CodingPT 에서 쓸 수 있는 것이 없어요", blocked: "문제가 알려져 막힌 플러그인이에요" };
export const FAIL_TEXT = { PLUGIN_NETWORK: "GitHub 에서 받지 못했어요. 인터넷 연결을 확인해 주세요.", PLUGIN_INTEGRITY: "내려받은 파일이 목록과 달라 설치하지 않았어요", PLUGIN_INVALID: "플러그인 파일이 올바르지 않아요", PLUGIN_UNSUPPORTED: "지원하지 않는 플러그인이에요", PLUGIN_NOT_FOUND: "플러그인을 찾을 수 없어요", PLUGIN_CHANGED: "그 사이 목록이 바뀌었어요. 다시 확인해 주세요.", PLUGIN_TOO_LARGE: "플러그인이 너무 커요", PLUGIN_DISABLED: "꺼져 있는 플러그인이에요", CONFIRM_REQUIRED: "허락이 필요해요" };
/** 허락 화면의 "할 수 있는 일" — [{ text, detail, warn }]. t = 번역. */
export function grantLines(grants, t) {
  return (grants || []).map((g) => {
    const list = (g.list || []).slice(0, 14).join(" ") + ((g.list || []).length > 14 ? " …" : "");
    if (g.k === "colors") return { text: t("색을 바꿔요"), detail: t("고른 테마의 색만 입혀요. 코드는 실행하지 않아요.") };
    if (g.k === "icons") return { text: t("파일 아이콘을 바꿔요"), detail: t("그림만 써요. 코드는 실행하지 않아요.") };
    if (g.k === "syntax") return { text: t("코드에 색을 입혀요"), detail: list };
    if (g.k === "editor") return { text: g.write ? t("이 파일들을 열어 보이고 고쳐요") : t("이 파일들을 열어 보여요"), detail: list + " · " + t("격리된 화면에서 플러그인 코드가 돌아요. 여는 파일의 내용을 보지만 다른 파일과 인터넷에는 닿지 못해요."), warn: true };
    if (g.k === "panel") return { text: t("화면을 하나 보여요"), detail: list + " · " + t("격리된 화면에서 플러그인 코드가 돌아요. 파일과 인터넷에는 닿지 못해요."), warn: true };
    if (g.k === "storage") return { text: t("자기 값을 이 PC 에 저장해요"), detail: t("최대 1MB. 지우면 함께 지워져요.") };
    if (g.k === "denied") return { text: t("요청했지만 허락하지 않는 것"), detail: list };
    return { text: g.k, detail: list };
  });
}
export const KIND_TEXT = { themes: "앱 테마", terminalThemes: "터미널 테마", iconThemes: "파일 아이콘", syntaxes: "문법 강조", customEditors: "편집기", panels: "패널", newFiles: "새 파일", vmRecipes: "가상 머신" };
export const FILTERS = [["all", "전체"], ["themes", "테마"], ["syntaxes", "문법"], ["iconThemes", "아이콘"], ["customEditors", "편집기"], ["panels", "패널"]];
/** 목록 거르기·차례 — 설치된 것, 지원되는 것, 이름순. */
export function listRows(plugins, filter, query) {
  const q = String(query || "").trim().toLowerCase();
  return (plugins || []).filter((p) => (filter === "all" || (p.contributes || []).some((c) => c.kind === filter || (filter === "themes" && c.kind === "terminalThemes"))) && (!q || [p.name, p.description, p.id, ...(p.contributes || []).map((c) => c.name + " " + c.detail)].join(" ").toLowerCase().includes(q)))
    .sort((a, b) => (b.installed ? 1 : 0) - (a.installed ? 1 : 0) || (b.support.ok ? 1 : 0) - (a.support.ok ? 1 : 0) || a.name.localeCompare(b.name));
}
export const hasUpdate = (p) => !!(p.installed && p.installed.hash !== p.hash && p.support.ok);
/** 이 이름을 맡는 편집기 — 긴 확장자가 먼저, 같으면 id 앞선 것. */
export function pickEditor(list, name) {
  const n = String(name || "").toLowerCase(); let best = null, len = 0;
  for (const e of list || []) for (const x of e.extensions || []) { const s = x.toLowerCase(); if (n.endsWith(s) && (s.length > len || (s.length === len && best && e.key < best.key))) { best = e; len = s.length; } }
  return best;
}
