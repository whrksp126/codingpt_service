// 어디든 이동(팔레트) — 판정만(순수). 참고 앱 worktree-jump/cmd-j 의 규칙을 우리 항목에 맞춘 것:
//  항목 종류 · 순위 · 빈 검색어의 최근 목록 · 섹션 순서 · 필터(PC·워크스페이스).
//
// ⚠ 앱(codingpt_app/src/palette/jump.ts)에 같은 구현이 있고 대조 테스트(test/palette-jump.mjs)가 둘을 실제로 돌려 비교한다.
// 항목 = { key, kind, label, keywords?, host?, wsId?, at?, current?, attention? }
//  kind: tab | ws | conv | file | host | bot | cmd | issue
import { fuzzyScore, isWordStart } from "./palette-match.js";

export const CAPS = { recentTabs: 6, recentWs: 5, budget: 10, lead: 6, trail: 3, section: 50, small: 8, step: 20, digits: 9 };

const norm = (s) => String(s == null ? "" : s).normalize("NFC").toLowerCase();
export function tokens(term) {
  return [...new Set(norm(term).split(/\s+/).filter(Boolean))].slice(0, 8);
}

/** 한 낱말이 글에 맞는 정도 — 6 전체 일치 · 5 낱말 일치 · 4 앞부분 · 3 낱말 앞부분 · 2 중간 · 1 흩어짐(세 글자부터) · 0 없음. */
export function tokenClass(text, tok) {
  const orig = String(text == null ? "" : text).normalize("NFC");
  const low = orig.toLowerCase();
  if (!tok || !low) return 0;
  if (low === tok) return 6;
  let best = 0;
  for (let i = low.indexOf(tok); i >= 0; i = low.indexOf(tok, i + 1)) {
    const start = isWordStart(orig, low, i);
    const endAt = i + tok.length;
    const end = endAt >= low.length || isWordStart(orig, low, endAt) || !/[\p{L}\p{N}]/u.test(low[endAt]);
    const c = start && end ? 5 : i === 0 ? 4 : start ? 3 : 2;
    if (c > best) best = c;
    if (best === 5) break;
  }
  if (best) return best;
  if (tok.length < 3) return 0;
  const f = fuzzyScore(orig, tok);
  return f != null && f >= tok.length * 4 ? 1 : 0;   // 우연히 흩어진 일치는 버린다(이웃·낱말 시작이 절반은 돼야 한다)
}

/** 항목 점수 — 낱말이 전부 맞아야 한다. cls = 가장 약한 낱말의 정도. 보조어로만 맞으면 최대 2. 안 맞으면 null. */
export function jumpScore(item, term) {
  const toks = tokens(term);
  if (!toks.length) return { cls: 0, score: 0 };
  let cls = 9; let score = 0;
  for (const tok of toks) {
    const l = tokenClass(item.label, tok);
    const k = Math.min(2, tokenClass(item.keywords, tok));
    const c = Math.max(l, k);
    if (!c) return null;
    if (c < cls) cls = c;
    score += l ? l * 2 : k;
  }
  if (cls >= 2 && norm(item.label) === toks.join(" ")) cls = 6;
  return { cls, score };
}

/** 나이 묶음 — 같은 정도로 맞았으면 최근 것이 위. 시각 하나하나로 줄 세우면 목록이 흔들린다. */
export function ageBucket(at, now) {
  if (!at) return 5;
  const m = (now - at) / 60000;
  return m < 60 ? 0 : m < 1440 ? 1 : m < 10080 ? 2 : m < 43200 ? 3 : 4;
}

/** 걸러서 정렬 — [{ item, cls, score }]. 동점은 나이 묶음 → 시각 → 원래 순서. */
export function rankJump(items, term, now) {
  const out = [];
  (items || []).forEach((item, i) => {
    const s = jumpScore(item, term);
    if (s) out.push({ item, cls: s.cls, score: s.score, i });
  });
  out.sort((a, b) => (b.cls - a.cls) || (b.score - a.score)
    || (ageBucket(a.item.at, now) - ageBucket(b.item.at, now))
    || ((b.item.at || 0) - (a.item.at || 0)) || (a.i - b.i));
  return out.map(({ item, cls, score }) => ({ item, cls, score }));
}

/** 필터 — hosts·wsIds 가 비면 전부. PC 에도 워크스페이스에도 속하지 않는 것(명령)은 늘 남는다. */
export function passFilter(item, filter) {
  const hs = (filter && filter.hosts) || [];
  const ws = (filter && filter.wsIds) || [];
  if (item.kind === "cmd") return true;
  if (hs.length && !hs.includes(String(item.host))) return false;
  if (ws.length && !(item.wsId != null && ws.includes(String(item.wsId)))) return false;
  return true;
}
export function filterCount(filter) {
  return ((filter && filter.hosts) || []).length + ((filter && filter.wsIds) || []).length;
}
export function toggleFilter(filter, axis, id) {
  const cur = (filter && filter[axis]) || [];
  const v = String(id);
  const next = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v].sort();
  return { hosts: (filter && filter.hosts) || [], wsIds: (filter && filter.wsIds) || [], [axis]: next };
}

/** 빈 검색어 — 최근 탭(지금 탭은 빼되 사람을 기다리면 남긴다) + 최근 워크스페이스(지금 것 제외).
 *  more = 펼친 만큼 더 보여 줄 줄 수 { tabs, ws }. */
export function recentSections(items, more) {
  const m = more || {};
  const byAt = (a, b) => ((b.x.at || 0) - (a.x.at || 0)) || (a.i - b.i);
  const pick = (kind) => items.map((x, i) => ({ x, i })).filter((r) => r.x.kind === kind);
  const tabsAll = pick("tab").filter((r) => !r.x.current || r.x.attention)
    .sort((a, b) => (Number(!!b.x.attention) - Number(!!a.x.attention)) || byAt(a, b)).map((r) => r.x);
  const tabs = tabsAll.slice(0, Math.min(CAPS.section, CAPS.recentTabs + (m.tabs || 0)));
  const wsAll = pick("ws").filter((r) => !r.x.current).sort(byAt).map((r) => r.x);
  const wsCap = Math.min(tabs.length === 0 ? CAPS.budget : CAPS.recentWs, Math.max(1, CAPS.budget - Math.min(tabs.length, CAPS.recentTabs)));
  const ws = wsAll.slice(0, Math.min(CAPS.section, wsCap + (m.ws || 0)));
  return [
    { id: "tab", items: tabs, hidden: tabsAll.length - tabs.length },
    { id: "ws", items: ws, hidden: wsAll.length - ws.length },
  ].filter((s) => s.items.length);
}

const best = (list) => (list.length ? list[0].cls : -1);
/** 검색어가 있을 때의 섹션 — [{ id, items, hidden, cont }].
 *  탭·워크스페이스 중 더 잘 맞는 쪽이 앞(동점은 탭). 둘 다 있으면 앞쪽 6줄·뒤쪽 3줄을 먼저 보이고 나머지는 이어서 보인다.
 *  PC·봇·명령은 탭·워크스페이스가 정확히(5↑) 맞지 않았고 더 잘 맞을 때만 맨 앞으로 온다. */
export function querySections(items, term, now, more) {
  const m = more || {};
  const by = {};
  for (const k of ["tab", "ws", "conv", "file", "host", "bot", "cmd", "issue"]) by[k] = rankJump(items.filter((x) => x.kind === k), term, now);
  const place = [...by.host, ...by.bot].sort((a, b) => (b.cls - a.cls) || (b.score - a.score));
  const entity = Math.max(best(by.tab), best(by.ws));
  const intent = Math.max(best(place), best(by.cmd));
  const tabFirst = best(by.tab) >= best(by.ws);
  const out = [];
  const add = (id, rows, cap, cont) => { if (rows.length) out.push({ id, items: rows.slice(0, cap).map((r) => r.item), hidden: Math.max(0, rows.length - cap), cont: !!cont }); };
  const intents = () => {
    add("place", place, CAPS.small + (m.place || 0));
    add("cmd", by.cmd, CAPS.small + (m.cmd || 0));
  };
  const lead = tabFirst ? ["tab", by.tab] : ["ws", by.ws];
  const trail = tabFirst ? ["ws", by.ws] : ["tab", by.tab];
  const entities = () => {
    if (lead[1].length && trail[1].length) {
      add(lead[0], lead[1], CAPS.lead + (m[lead[0]] || 0));
      add(trail[0], trail[1], CAPS.trail + (m[trail[0]] || 0));
    } else {
      add(lead[0], lead[1], Math.min(CAPS.section, CAPS.small + (m[lead[0]] || 0)));
      add(trail[0], trail[1], Math.min(CAPS.section, CAPS.small + (m[trail[0]] || 0)));
    }
  };
  const intentLeads = intent > entity && entity < 5;
  if (intentLeads) intents();
  entities();
  add("conv", by.conv, CAPS.small + (m.conv || 0));
  add("file", by.file, CAPS.small + (m.file || 0));
  if (!intentLeads) intents();
  add("issue", by.issue, CAPS.small + (m.issue || 0));
  return out;
}

/** 나이 글자 — <1m · 12m · 5h(48시간까지) · 3d. 모르면 "". */
export function ageToken(at, now) {
  if (!at) return "";
  const m = Math.floor(Math.max(0, now - at) / 60000);
  return m < 1 ? "<1m" : m < 60 ? m + "m" : m < 2880 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
}

/** 글자 강조 구간 — [{ t, hit }] (낱말마다 이어진 일치만). */
export function marks(text, term) {
  const s = String(text == null ? "" : text).normalize("NFC");
  const low = s.toLowerCase();
  const hit = new Array(s.length).fill(false);
  for (const tok of tokens(term)) {
    for (let i = low.indexOf(tok); i >= 0; i = low.indexOf(tok, i + tok.length)) for (let k = 0; k < tok.length; k++) hit[i + k] = true;
  }
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const last = out[out.length - 1];
    if (last && last.hit === hit[i]) last.t += s[i]; else out.push({ t: s[i], hit: hit[i] });
  }
  return out;
}

/** 검색 대상이 될 만한 이슈·저장소 주소인가(붙여넣으면 "새 작업" 줄을 먼저 고른다). */
export function isTaskUrl(q) {
  return /^https?:\/\/(github\.com\/[^/\s]+\/[^/\s]+\/(issues|pull)\/\d+|[^/\s]*gitlab[^/\s]*\/\S+\/-\/(issues|merge_requests)\/\d+|linear\.app\/[^/\s]+\/issue\/\S+|[^/\s]+\.atlassian\.net\/browse\/\S+)/i.test(String(q || "").trim());
}

/** 나갔다 온 곳의 기록 — 순수 갱신(오래된 것부터 버린다). */
export function noteVisit(map, key, at, cap) {
  const next = { ...(map || {}), [key]: at };
  const keys = Object.keys(next);
  const max = cap || 200;
  if (keys.length > max) {
    keys.sort((a, b) => next[a] - next[b]);
    for (const k of keys.slice(0, keys.length - max)) delete next[k];
  }
  return next;
}
