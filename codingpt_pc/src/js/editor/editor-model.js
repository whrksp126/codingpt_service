// 편집기 순수 판정 — DOM·Monaco 를 모른다(test/editor-model.mjs).
/** 두 글의 다른 가운데만 — 되돌리기 기록을 지우지 않고 바깥 변경을 넣기 위한 최소 편집. 같으면 null. */
export function minimalEdit(a, b) {
  if (a === b) return null;
  const max = Math.min(a.length, b.length);
  let s = 0;
  while (s < max && a.charCodeAt(s) === b.charCodeAt(s)) s++;
  let e = 0;
  while (e < max - s && a.charCodeAt(a.length - 1 - e) === b.charCodeAt(b.length - 1 - e)) e++;
  // \r\n 과 서로게이트 짝의 가운데는 자르지 않는다(Monaco 좌표로 옮길 수 없는 자리).
  const cut = (t, i) => i > 0 && i < t.length && ((t[i - 1] === "\r" && t[i] === "\n") || (t.charCodeAt(i) >= 0xdc00 && t.charCodeAt(i) <= 0xdfff));
  while (s > 0 && (cut(a, s) || cut(b, s))) s--;
  while (e > 0 && (cut(a, a.length - e) || cut(b, b.length - e))) e--;
  return { start: s, end: a.length - e, text: b.slice(s, b.length - e) };
}
const norm = (t) => String(t).replace(/^﻿/, "").replace(/\r\n?/g, "\n");
/** 줄바꿈 종류·BOM 만 다른 것은 같은 글로 본다(편집기는 한 종류로 맞춘다 — 매번 "바깥에서 바뀜" 으로 보면 끝없이 다시 넣는다). */
export function sameText(a, b) { return a === b || norm(a) === norm(b); }
/** macOS 방향키·기능키가 글자로 새는 사설 영역(유령 문자)만으로 된 입력인가. */
export function isGhostInput(s) { return !!s && /^[-]+$/.test(s); }
/** Monaco 기본 표에 없는 이름 → 언어. */
export function extraLang(name) {
  const n = String(name || "").toLowerCase(); const ext = n.includes(".") ? n.split(".").pop() : "";
  if (/^\.env(\..+)?$/.test(n)) return "ini";
  if (/^(dockerfile|containerfile)/.test(n)) return "dockerfile";
  if (/^(makefile|gnumakefile)$/.test(n)) return "shell";
  return { vue: "html", svelte: "html", astro: "html", jsonl: "json", jsonc: "json", zsh: "shell", fish: "shell", ksh: "shell", toml: "ini", mts: "typescript", cts: "typescript", svg: "xml", plist: "xml", ipynb: "json", diff: "diff", patch: "diff" }[ext] || "";
}
/**
 * 파일 하나에 맞는 문법 플러그인. list = [{ id, extensions, filenames }].
 *  정확한 이름 > 긴 확장자 > 짧은 확장자, 같으면 id 가 앞선 것(Orca 규칙).
 */
export function pickSyntax(list, name) {
  const n = String(name || "").toLowerCase();
  let best = null, score = -1;
  for (const s of list || []) {
    let v = -1;
    if ((s.filenames || []).some((f) => f.toLowerCase() === n)) v = 1e6;
    else for (const e of s.extensions || []) { const x = e.toLowerCase(); if (n.endsWith(x) && n.length > x.length && x.length > v) v = x.length; }
    if (v > score || (v === score && v >= 0 && s.id < best.id)) { best = s; score = v; }
  }
  return score >= 0 ? best : null;
}
/** 이 언어들은 플러그인이 가로채지 않는다(자동완성·진단이 꺼진다 — Orca 예외와 같다). */
export const KEEP_LANGS = new Set(["typescript", "javascript", "json", "css", "scss", "less", "html", "markdown"]);

/** 편집기 색 종류 ← TextMate 범위(테마 플러그인의 tokenColors). 가장 긴 일치가 이기고, 같으면 뒤의 규칙. */
export const TOKEN_SCOPES = {
  comment: ["comment"], string: ["string"], number: ["constant.numeric"], keyword: ["keyword.control", "keyword", "storage"], operator: ["keyword.operator"],
  type: ["entity.name.type", "support.type", "entity.name.class"], function: ["entity.name.function", "support.function"], variable: ["variable"],
  property: ["variable.other.property", "support.type.property-name", "variable"], tag: ["entity.name.tag"], attribute: ["entity.other.attribute-name"],
  regexp: ["string.regexp"], constant: ["constant.language", "constant"], invalid: ["invalid"], parameter: ["variable.parameter", "variable"], namespace: ["entity.name.namespace", "entity.name"],
};
export function tokenColorMap(tokenColors) {
  const rules = [];
  for (const r of Array.isArray(tokenColors) ? tokenColors.slice(0, 500) : []) {
    const fg = r && r.settings && r.settings.foreground; const st = r && r.settings && typeof r.settings.fontStyle === "string" ? r.settings.fontStyle : undefined;
    const ok = typeof fg === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(fg);
    if (!ok && st === undefined) continue;
    const sc = Array.isArray(r.scope) ? r.scope : String(r.scope || "").split(",");
    for (const s of sc) { const t = String(s).trim(); if (t && !/\s/.test(t)) rules.push({ scope: t, color: ok ? fg.slice(1, 7) : "", style: st }); }
  }
  const find = (scope) => {
    let best = null;
    for (const r of rules) if ((scope === r.scope || scope.startsWith(r.scope + ".")) && (!best || r.scope.length >= best.scope.length)) best = r;
    return best;
  };
  const out = {};
  for (const [k, scopes] of Object.entries(TOKEN_SCOPES)) {
    const hit = scopes.map(find).find(Boolean);
    if (hit) out[k] = { color: hit.color, style: hit.style };
  }
  return out;
}
