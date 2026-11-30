// conv-extra.js — 채팅 화면의 덧붙임 판정(할 일 도크 · 턴 변경 파일 · 인용 · @ 언급 · 보낸 말 되부르기 · 긴 말 접기).
//  규칙은 Orca native-chat 을 따른다(MIT, stablyai/orca). 앱의 workspace/conv/convExtra.ts 는 자동 복사본이다 —
//  고친 뒤 `node codingpt_pc/scripts/sync-git-model.mjs`.

// ── 공용 ──
export const USER_FOLD_LINES = 8;
export const USER_FOLD_CHARS = 600;
/** 긴 내 말은 접는다(Orca: 8줄 또는 600자 초과). */
export function userFolds(text) {
  const s = String(text || "");
  return s.length > USER_FOLD_CHARS || s.split("\n").length > USER_FOLD_LINES;
}

/** 고른 글 → 인용. 컴포저에 이어 붙일 글이다. */
export function quoteText(text) {
  const s = String(text || "").replace(/\r/g, "").trim();
  return s ? s.split("\n").map((l) => (l.trim() ? "> " + l : ">")).join("\n") + "\n\n" : "";
}
export function appendQuote(draft, text) {
  const q = quoteText(text);
  const d = String(draft || "").replace(/\s+$/, "");
  return d ? d + "\n\n" + q : q;
}

/** 커서 앞 글 → 열려 있는 @ 언급({ q, len }) | null. 이메일처럼 글자에 붙은 @ 는 아니다. */
export function atQuery(before) {
  const m = /(?:^|[\s(])@([^\s@]{0,120})$/.exec(String(before || ""));
  return m ? { q: m[1], len: m[1].length + 1 } : null;
}

/** 메시지들(앞→뒤) → 지금의 할 일 { tasks:[{content,status}], done } | null. 다 끝났고 그 뒤 내가 새 말을 했으면 접는다. */
export function taskList(msgs, resultOf) {
  let tasks = null;       // 스냅숏(TodoWrite·update_plan)
  let made = new Map();   // 낱개(TaskCreate/TaskUpdate)
  let spoke = false;
  for (const m of msgs || []) {
    if (!m) continue;
    if (m.role === "user" && (m.kind === "text" || m.kind === "slash") && !m.hidden) { spoke = true; continue; }
    const t = m.tool;
    if (!t || m.parent) continue;
    if (Array.isArray(t.todos)) { tasks = t.todos; made = new Map(); spoke = false; continue; }
    if (!t.task) continue;
    if (t.task.op === "create") {
      const r = resultOf && t.id ? resultOf(t.id) : null;
      const n = r && /#(\w+)/.exec(String(r.preview || ""));
      const id = n ? n[1] : String(made.size + 1);
      made.set(id, { content: t.task.subject || "", status: "pending" });
    } else {
      const cur = made.get(String(t.task.id));
      if (!cur) continue;
      if (t.task.status === "deleted") made.delete(String(t.task.id));
      else made.set(String(t.task.id), { content: t.task.subject || cur.content, status: /^(in_progress|completed)$/.test(t.task.status || "") ? t.task.status : t.task.status === "pending" ? "pending" : cur.status });
    }
    tasks = null; spoke = false;
  }
  const list = (tasks || [...made.values()]).filter((x) => x && x.content);
  if (!list.length) return null;
  const done = list.filter((x) => x.status === "completed").length;
  if (done === list.length && spoke) return null;
  return { tasks: list, done };
}

export const TURN_DIFF_LIMIT = 6;
/** 한 턴의 도구들 [{ msg, res }] → 바뀐 파일 묶음 { files:[{path,add,del}], add, del } | null. */
export function turnDiff(edits) {
  const by = new Map();
  const put = (path, add, del) => {
    if (!path) return;
    const c = by.get(path) || { path, add: 0, del: 0 };
    c.add += add | 0; c.del += del | 0;
    by.set(path, c);
  };
  for (const e of edits || []) {
    const r = e && e.res;
    if (!r || r.ok === false) continue;
    if (Array.isArray(r.files)) { for (const f of r.files) put(String(f.path || ""), f.add, f.del); continue; }
    if (!r.patch) continue;
    let add = r.patch.add; let del = r.patch.del;
    if (add == null) {
      add = 0; del = 0;
      for (const h of r.patch.hunks || []) for (const l of h.lines || []) { if (l[0] === "+") add++; else if (l[0] === "-") del++; }
    }
    put(String((e.msg && e.msg.tool && e.msg.tool.path) || r.patch.file || ""), add, del);
  }
  const files = [...by.values()];
  if (!files.length) return null;
  return { files, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) };
}

/** ↑ 로 되부를 내 말(최근 것부터, 이어진 중복은 하나). */
export function sentPrompts(texts) {
  const out = [];
  for (let i = (texts || []).length - 1; i >= 0 && out.length < 50; i--) {
    const s = String(texts[i] || "").trim();
    if (s && out[out.length - 1] !== s) out.push(s);
  }
  return out;
}

/** 찾은 글자 강조용 조각 [{ text, hit }] — 보관함 검색 결과. */
export function hitParts(text, q) {
  const s = String(text || "");
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [{ text: s, hit: false }];
  const low = s.toLowerCase();
  const out = [];
  let i = 0;
  while (i < s.length) {
    let at = -1; let len = 0;
    for (const w of words) { const k = low.indexOf(w, i); if (k >= 0 && (at < 0 || k < at || (k === at && w.length > len))) { at = k; len = w.length; } }
    if (at < 0) { out.push({ text: s.slice(i), hit: false }); break; }
    if (at > i) out.push({ text: s.slice(i, at), hit: false });
    out.push({ text: s.slice(at, at + len), hit: true });
    i = at + len;
  }
  return out;
}

/** 보관함 묶음 머리(오늘·어제·이번 주·…) — 시각 → 키. */
export function dayBucket(at, now) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  const t0 = d.getTime();
  if (at >= t0) return "today";
  if (at >= t0 - 86400000) return "yesterday";
  if (at >= t0 - 6 * 86400000) return "week";
  if (at >= t0 - 29 * 86400000) return "month";
  return "older";
}
