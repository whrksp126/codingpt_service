// manage-model.js — 설정·계정·사용 통계·정리의 화면 판정 한 벌(순수). 앱 manageModel.ts 는 자동 복사본이다.
// ── 공용
/** 에이전트 이름(데몬 카탈로그와 같은 id). */
export const AGENT_NAMES = {
  claude: "Claude", codex: "Codex", local: "로컬 모델", gemini: "Gemini", "cursor-agent": "Cursor", opencode: "OpenCode", copilot: "GitHub Copilot", amp: "Amp", droid: "Droid",
  grok: "Grok", antigravity: "Antigravity", kimi: "Kimi", "qwen-code": "Qwen Code", kiro: "Kiro", pi: "Pi", goose: "Goose", aider: "Aider", crush: "Crush",
  cline: "Cline", kilo: "Kilo Code", auggie: "Auggie", continue: "Continue", codebuff: "Codebuff", "mistral-vibe": "Mistral Vibe",
  // 로컬 모델의 **브랜드 키**(로컬-llm-model.js MODEL_BRANDS 값) — brandOf() 결과가 여기 들어오므로
  //  이름 사전에도 있어야 한다(에이전트 행 라벨이 "qwen" 같은 원문 id로 새지 않는다 — 2026-12-11).
  qwen: "Qwen", openai: "OpenAI", llama: "Llama", mistral: "Mistral", deepseek: "DeepSeek",
};
/** 작업을 맡길 수 있는 에이전트(프롬프트를 실행 인자로 받는 것). 데몬 TASK_AGENTS 와 같다. */
export const TASK_AGENT_IDS = ["claude", "codex", "local", "gemini", "cursor-agent", "opencode", "copilot", "droid", "grok", "antigravity", "pi"];
const OLD_TASK_AGENTS = ["claude", "codex", "local", "gemini"];
/** 그 PC 의 에이전트 목록에서 작업에 쓸 수 있는 것. 구 데몬은 promptArg 를 싣지 않는다 → 예전 셋만. */
export function taskAgentsOf(list) {
  return (list || []).filter((a) => a && TASK_AGENT_IDS.includes(a.id) && (OLD_TASK_AGENTS.includes(a.id) || a.promptArg === true) && (a.id !== "local" || a.installed));
}
/** 설치 목록 나누기 — 앞(설치됨 + 늘 보이는 것) / 더 보기. */
export function splitAgents(list, q) {
  const s = String(q || "").trim().toLowerCase();
  const hit = (a) => !s || `${a.name} ${a.id} ${a.bin || ""}`.toLowerCase().includes(s);
  const all = (list || []).filter(hit);
  if (s) return { main: all, more: [] };
  return { main: all.filter((a) => a.installed || !a.more), more: all.filter((a) => !a.installed && a.more) };
}

// 설정 검색(참고 앱 settings-search.ts 의 점수) — 화면 제목 > 항목 제목 > 설명 > 낱말.
const TIER = { pane: [900, 850, 800], title: [700, 650, 600], desc: [500, 450, 400], key: [300, 250, 200] };
function tier(q, v, t) {
  if (!v) return 0;
  const s = String(v).toLowerCase();
  return s === q ? t[0] : s.startsWith(q) ? t[1] : s.includes(q) ? t[2] : 0;
}
/** panes: [{key,label,keywords:[],entries:[{title,desc,keywords}]}] → 점수 순 [{key, hits:[제목]}] */
export function searchSettings(panes, query) {
  const q = String(query || "").trim().toLowerCase().slice(0, 200);
  if (!q) return null;
  const out = [];
  (panes || []).forEach((p, i) => {
    let best = tier(q, p.label, TIER.pane);
    for (const k of p.keywords || []) best = Math.max(best, tier(q, k, TIER.key));
    const hits = [];
    for (const e of p.entries || []) {
      let s = tier(q, e.title, TIER.title);
      s = Math.max(s, tier(q, e.desc, TIER.desc));
      for (const k of e.keywords || []) s = Math.max(s, tier(q, k, TIER.key));
      if (s) { hits.push({ title: e.title, s }); best = Math.max(best, s); }
    }
    if (best) out.push({ key: p.key, score: best, i, hits: hits.sort((a, b) => b.s - a.s).slice(0, 4).map((h) => h.title) });
  });
  return out.sort((a, b) => b.score - a.score || a.i - b.i).map(({ key, hits }) => ({ key, hits }));
}

// 숫자
export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(v >= 1e10 ? 0 : 1) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + "K";
  return String(Math.round(v));
}
export function fmtCost(n) { const v = Number(n) || 0; return v >= 100 ? "$" + Math.round(v).toLocaleString("en-US") : "$" + v.toFixed(2); }
export function fmtKb(kb) {
  if (kb == null) return "—";
  const v = Number(kb);
  if (v >= 1048576) return (v / 1048576).toFixed(v >= 10485760 ? 0 : 1) + " GB";
  if (v >= 1024) return Math.round(v / 1024) + " MB";
  return v + " KB";
}
export function fmtPct(x) { return x == null ? "—" : Math.round(x * 100) + "%"; }
/** 폴더 이름(뒤 한 조각). */
export function baseOf(p) { const s = String(p || "").replace(/[\\/]+$/, ""); return s.split(/[\\/]/).pop() || s; }
export function relPath(p, home) { const s = String(p || ""); return home && (s === home || s.startsWith(home + "/")) ? "~" + s.slice(home.length) : s; }

/** 날짜 칸 — 최근 weeks 주(일요일부터). 칸마다 {day,total,lv 0~4}. */
export function heatCells(daily, weeks, now) {
  const by = new Map((daily || []).map((d) => [d.day, d.total]));
  const end = new Date(now); end.setHours(12, 0, 0, 0);
  const start = new Date(end); start.setDate(start.getDate() - start.getDay() - (weeks - 1) * 7);
  const vals = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    vals.push({ day, total: by.get(day) || 0 });
  }
  const max = vals.reduce((m, v) => Math.max(m, v.total), 0);
  return vals.map((v) => ({ ...v, lv: !v.total ? 0 : Math.max(1, Math.min(4, Math.ceil((v.total / max) * 4))) }));
}
/** 막대 — 기간의 모든 날을 채운다(빈 날은 0). */
export function dayBars(daily, days, now) {
  const by = new Map((daily || []).map((d) => [d.day, d]));
  if (!days) return (daily || []).slice(-120);
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(now); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - i);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    out.push(by.get(day) || { day, total: 0, by: {}, cost: 0 });
  }
  return out;
}

// 정리
export const WARN_TEXT = { dirty: "저장 안 한 변경 {n}개", unpushed: "푸시 안 한 커밋 {n}개", terminal: "열린 터미널 {n}개", active: "끝나지 않은 작업", recent: "최근에 씀" };
export const BLOCK_TEXT = { busy: "에이전트가 일하는 중", locked: "잠긴 작업 폴더", op: "다른 동작이 도는 중", unknown: "git 상태를 확인하지 못함", main: "저장소의 본 폴더" };
export const CLEAN_FAIL = { AGENT_BUSY: "에이전트가 일하고 있어 지우지 않았어요", BLOCKED: "지울 수 없는 상태예요", CHANGED: "그 사이 내용이 바뀌어 지우지 않았어요", NEEDS_FORCE: "저장 안 한 변경이나 푸시 안 한 커밋이 있어요", NOT_FOUND: "찾을 수 없어요", SNAPSHOT_FAILED: "변경을 보관하지 못해 지우지 않았어요", UNCOMMITTED_CHANGES: "저장 안 한 변경이 있어요", UNMERGED_COMMITS: "머지되지 않은 커밋이 있어요" };
export const STORE_TEXT = {
  vm: ["예전 에이전트 PC 파일", "없어진 기능이 남긴 파일이에요. 지워도 다른 기능에 영향이 없어요."],
  vault: ["대화 찾기 색인", "지우면 다음에 찾을 때 다시 만들어요. 대화는 남아요."],
  usage: ["사용 통계 캐시", "지우면 다음에 볼 때 다시 세요."],
  discarded: ["폐기한 변경의 사본", "지우면 폐기를 되돌릴 수 없어요."],
  frames: ["임시 화면 조각", "지워도 괜찮아요."],
  attachments: ["첨부한 파일", "대화와 이슈가 쓰고 있어 여기서 지우지 않아요."],
  conv: ["채팅 기록", "대화 내용이에요. 여기서 지우지 않아요."],
};
export const warnCount = (x, w) => (w === "dirty" ? x.dirty : w === "unpushed" ? x.unpushed : w === "terminal" ? x.terminals : null);
/** 목록 거르기·정렬. filter: all|ready|review|blocked */
export function cleanRows(rows, { q, filter, sort } = {}) {
  const s = String(q || "").trim().toLowerCase();
  const list = (rows || []).filter((x) => (!filter || filter === "all" || x.tier === filter) && (!s || `${x.title} ${x.repo} ${x.branch} ${x.path}`.toLowerCase().includes(s)));
  const by = { size: (a, b) => (b.kb || 0) - (a.kb || 0), old: (a, b) => (a.lastAt || 0) - (b.lastAt || 0), name: (a, b) => String(a.title).localeCompare(String(b.title)) };
  return list.sort(by[sort] || by.size);
}
/** 처음 선택 — 안전한 것만. 저장 안 한 변경·푸시 안 한 커밋이 있으면 절대 미리 고르지 않는다. */
export function defaultPick(rows) { return (rows || []).filter((x) => x.tier === "ready" && !x.needsForce).map((x) => x.key); }
/** 확인 창에 보일 것 — 무엇이 지워지고 무엇을 잃을 수 있는지. */
export function removePlan(rows, keys) {
  const picked = (rows || []).filter((x) => keys.includes(x.key) && x.tier !== "blocked");
  return {
    picked, kb: picked.reduce((a, b) => a + (b.kb || 0), 0), risky: picked.filter((x) => x.needsForce),
    branches: picked.filter((x) => x.kind === "task" && x.branch), terminals: picked.reduce((a, b) => a + (b.terminals || 0), 0),
    items: picked.map((x) => ({ key: x.key, fp: x.fp, force: !!x.needsForce })),
  };
}

// 시작 안내(참고 앱 setup-guide) — 끝냈는지는 사실로만 판정한다.
export const GUIDE_STEPS = ["agent", "notify", "workspace", "phone", "task", "setup", "git", "quick"];
export function guideDone(f) {
  return { agent: !!f.agent, notify: !!f.notify, workspace: !!f.workspace, phone: !!f.phone, task: !!f.task, setup: !!f.setup, git: !!f.git, quick: !!f.quick };
}

// 알림 종류
export function notifKind(n) {
  const k = String((n && n.kind) || "");
  if (k === "approval_request" || k === "device_approval" || /input|question|idle|waiting|attention/.test(k)) return "needs";
  const src = String((n && n.source) || "");
  if (k === "bell" || src === "osc" || src === "bell") return "bell";
  return "done";
}
