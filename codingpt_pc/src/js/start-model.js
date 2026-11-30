// start-model.js — 일 시작(묶음 D) 화면 판정 한 벌. 앱 workspace/start/startModel.ts 는 자동 복사본(scripts/sync-git-model.mjs).
// ── 공용 ──────────────────────────────────────────────────────────────────────
/** 데몬 에러 code → 원문(ko 키). */
export const START_ERR = {
  SETUP_FAILED: "셋업 스크립트가 실패했어요",
  SETUP_BLOCKED: "셋업 스크립트를 확인해 주세요",
  SETUP_CHANGED: "스크립트가 그 사이 바뀌었어요. 다시 확인해 주세요",
  BRANCH_EXISTS: "이미 있는 브랜치 이름이에요",
  START_UNSUPPORTED: "이 PC 앱을 업데이트해야 쓸 수 있어요",
  QUICK_GONE: "지워진 빠른 명령이에요",
  ISSUES_DISABLED: "이 저장소는 이슈를 쓰지 않아요",
  GH_AUTH: "GitHub 로그인이 필요해요(gh auth login)",
  LINEAR_OFF: "Linear 가 연결되어 있지 않아요",
  LINEAR_AUTH: "Linear API 키가 맞지 않아요",
  LINEAR_NETWORK: "Linear 에 연결하지 못했어요",
  LINEAR_RATE: "Linear 요청이 너무 많아요. 잠시 뒤에 다시 해 주세요",
  LINEAR_ERROR: "Linear 요청이 실패했어요",
  LINEAR_NO_STATE: "이 팀에 맞는 상태가 없어요",
  LINEAR_STORE_FAILED: "키체인에 저장하지 못했어요",
  LINEAR_LOCAL_ONLY: "Linear 연결은 그 PC 에서만 바꿀 수 있어요",
};
/** 시작점 종류. */
export const SOURCE_KINDS = [["none", "직접 입력"], ["issue", "이슈"], ["pr", "PR"], ["branch", "브랜치"]];
export const PROVIDER_NAME = { codingpt: "CodingPT", github: "GitHub", linear: "Linear" };
const STEP_LABEL = { fetch: "최신 커밋 가져오기", create: "작업 폴더 만들기", setup: "셋업 스크립트", agent: "에이전트 시작" };
/** 보여 줄 단계 — 실제로 지난 단계 + 아직인 단계. 가져오기·셋업은 돌았을 때만(안 하는 일을 "대기" 로 보이지 않는다). */
export function stepRows(run, now) {
  const got = new Map(((run && run.steps) || []).map((s) => [s.id, s]));
  if (!got.size) return [];
  const rows = [];
  for (const id of ["fetch", "create", "setup", "agent"]) {
    const s = got.get(id);
    if (!s) { if (id === "create" || id === "agent") rows.push({ id, label: STEP_LABEL[id], state: "pending", ms: null }); continue; }
    rows.push({ id, label: STEP_LABEL[id], state: s.state, ms: s.startedAt ? Math.max(0, (s.endedAt || now) - s.startedAt) : null });
  }
  return rows;
}
/** 단계 목록을 펼쳐 둘 때인가 — 시작하는 중이거나 시작하다 실패했을 때. 끝났으면 접는다. */
export function showSteps(run) {
  if (!run || !(run.steps || []).length) return false;
  if (run.state === "creating" || run.state === "launching") return true;
  return run.state === "failed" && (run.steps || []).some((s) => s.state === "failed");
}
export function fmtMs(ms) {
  if (ms == null) return "";
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
/** 셋업 때문에 멈춘 실행인가 → 'blocked' | 'failed' | null */
export function setupStuck(run) {
  const c = run && run.state === "failed" && run.error && run.error.code;
  return c === "SETUP_BLOCKED" ? "blocked" : c === "SETUP_FAILED" ? "failed" : null;
}
/** 보드 칸 — Orca 의 네 칸(나를 기다림·작업 중·끝남·쉬는 중). 우리 그룹 다섯을 접는다. */
export const BOARD_COLS = [["attention", "나를 기다림", ["needs_input"]], ["working", "작업 중", ["working"]], ["done", "리뷰 준비", ["review_ready"]], ["idle", "쉬는 중", ["idle", "done"]]];
/** 빠른 명령의 한 줄 설명. */
export function quickBody(c) { return String((c && (c.action === "agent-prompt" ? c.prompt : c.command)) || "").split("\n")[0]; }
/** 편집 중인 빠른 명령을 저장할 수 있는가. */
export function quickReady(c) { return !!(c && c.label && c.label.trim() && String(c.action === "agent-prompt" ? c.prompt : c.command || "").trim()); }
export const QUICK_TEXT_MAX = 4000;
/** 코디네이터에게 워커를 가리켜 말할 때 입력칸에 넣을 글. */
export function mentionText(w) { return `@${w.dispatchId}${w.title ? ` (${w.title})` : ""} `; }
