// auto-model.js — 자동화·Computer Use 화면의 순수 판정(PC·앱 한 벌). 앱 사본은 scripts/sync-git-model.mjs 가 만든다.
//  모양은 참고 앱 automations(일정 프리셋 · 실행 상태 · 템플릿)를 따른다.

// ── 공용 ─────────────────────────────────────────────────────────────────────
export const PRESETS = [["hourly", "매시간"], ["daily", "매일"], ["weekdays", "평일"], ["weekly", "매주"], ["custom", "직접 쓰기"]];
export const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const pad = (n) => String(n).padStart(2, "0");

/** 일정 칸 → cron. */
export function cronOf(s) {
  if (s.preset === "custom") return String(s.custom || "").trim().replace(/\s+/g, " ");
  const [h, m] = String(s.time || "09:00").split(":").map((x) => Number(x) || 0);
  if (s.preset === "hourly") return `${m} * * * *`;
  if (s.preset === "daily") return `${m} ${h} * * *`;
  if (s.preset === "weekdays") return `${m} ${h} * * 1-5`;
  return `${m} ${h} * * ${Number(s.day) || 0}`;
}
/** cron → 일정 칸(모르는 모양은 직접 쓰기). */
export function scheduleOf(cron) {
  const c = String(cron || "").trim();
  const base = { preset: "custom", time: "09:00", day: 1, custom: c };
  let m = /^(\d{1,2}) \* \* \* \*$/.exec(c);
  if (m) return { ...base, preset: "hourly", time: `00:${pad(m[1])}` };
  m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(c);
  if (!m) return base;
  const time = `${pad(m[2])}:${pad(m[1])}`;
  if (m[3] === "*") return { ...base, preset: "daily", time };
  if (m[3] === "1-5") return { ...base, preset: "weekdays", time };
  return { ...base, preset: "weekly", time, day: Number(m[3]) % 7 };
}
export function cronHint(c) {
  return String(c || "").trim().split(/\s+/).filter(Boolean).length === 5;
}
/** 일정 한 줄. t(원문, 변수). */
export function scheduleText(cron, t) {
  const s = scheduleOf(cron);
  if (s.preset === "hourly") return t("매시간 {m}분", { m: s.time.slice(3) });
  if (s.preset === "daily") return t("매일 {time}", { time: s.time });
  if (s.preset === "weekdays") return t("평일 {time}", { time: s.time });
  if (s.preset === "weekly") return t("매주 {day} {time}", { day: t(DAYS[s.day] + "요일"), time: s.time });
  return s.custom;
}
export function whenText(ms, now, lang) {
  if (!ms) return "";
  const d = new Date(ms); const n = new Date(now);
  const time = d.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === n.toDateString()) return time;
  return d.toLocaleDateString(lang, { month: "short", day: "numeric" }) + " " + time;
}

/** 실행 상태 → { text, tone }. tone = run|ok|err|skip|need */
export function runState(r) {
  if (!r) return { text: "", tone: "skip" };
  if (r.needsInput) return { text: "입력 대기", tone: "need" };
  const m = {
    starting: ["준비 중", "run"], running: ["실행 중", "run"], completed: ["완료", "ok"], failed: ["실패", "err"], stopped: ["멈춤", "skip"],
    skipped_precheck: ["검사에서 건너뜀", "skip"], skipped_missed: ["놓쳐서 건너뜀", "skip"], skipped_busy: ["실행 중이라 건너뜀", "skip"],
  }[r.status];
  return m ? { text: m[0], tone: m[1] } : { text: String(r.status || ""), tone: "skip" };
}
export const isLive = (r) => !!r && (r.status === "starting" || r.status === "running");
/** 실행이 왜 그렇게 됐는지 한 줄. */
export function runReason(r) {
  if (!r) return "";
  if (r.error && r.error.message) return r.error.message;
  if (r.status === "skipped_precheck") return "검사 명령이 실패해서 시작하지 않았어요";
  if (r.status === "skipped_missed") return "PC 가 꺼져 있거나 잠든 사이 유예 시간이 지났어요";
  if (r.status === "skipped_busy") return "앞 실행이 아직 끝나지 않았어요";
  if (r.needsInput) return "에이전트가 답을 기다리고 있어요";
  return "";
}
export function autoState(a, pausedAll) {
  if (a.lastRun && a.lastRun.needsInput) return { text: "입력 대기", tone: "need" };
  if (a.live) return { text: "실행 중", tone: "run" };
  if (a.offReason === "failures") return { text: "실패로 꺼짐", tone: "err" };
  if (!a.enabled) return { text: "꺼짐", tone: "skip" };
  if (pausedAll) return { text: "모두 멈춤", tone: "skip" };
  if (a.lastRun && a.lastRun.status === "failed") return { text: "지난 실행 실패", tone: "err" };
  return { text: "켜짐", tone: "ok" };
}
const cp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export function sortAutos(items, { field = "next", q = "" } = {}) {
  const s = String(q || "").trim().toLowerCase();
  const list = (items || []).filter((a) => !s || `${a.name} ${a.workspaceName} ${a.prompt}`.toLowerCase().includes(s));
  const on = (a) => (a.enabled ? 0 : 1);
  if (field === "name") return list.sort((a, b) => cp(a.name, b.name));
  if (field === "last") return list.sort((a, b) => (b.lastRunAt || 0) - (a.lastRunAt || 0) || cp(a.name, b.name));
  return list.sort((a, b) => on(a) - on(b) || (a.nextRunAt || Infinity) - (b.nextRunAt || Infinity) || cp(a.name, b.name));
}

/** 목록 거르기(참고 앱 AutomationListFilterMenu: 상태 · 마지막 실행 · 에이전트). f = { status, last, agent } — 빈 값은 거르지 않음. */
export const AUTO_FILTERS = { status: [["enabled", "켜짐"], ["paused", "꺼짐"]], last: [["failed", "실패"], ["succeeded", "성공"], ["never", "실행한 적 없음"]] };
export function filterAutos(items, f) {
  const o = f || {};
  return (items || []).filter((a) => {
    if (o.status === "enabled" && !a.enabled) return false;
    if (o.status === "paused" && a.enabled) return false;
    const st = a.lastRun && a.lastRun.status;
    if (o.last === "never" && a.lastRun) return false;
    if (o.last === "failed" && st !== "failed") return false;
    if (o.last === "succeeded" && st !== "completed") return false;
    if (o.agent && (/^local:/.test(a.model || "") ? "local" : a.agent) !== o.agent) return false;
    return true;
  });
}
export const filterCount = (f) => ["status", "last", "agent"].filter((k) => f && f[k]).length;

/** 실행 기록 거르기·요약(참고 앱 AutomationRunsDashboard: 24시간·7일 성공/실패 카드 + 상태 필터 + 검색). */
export const RUN_FILTERS = [["all", "모든 상태"], ["ok", "성공"], ["failed", "실패"], ["active", "진행 중"], ["skipped", "건너뜀"]];
export function runKind(r) {
  if (!r) return "skipped";
  if (r.needsInput || isLive(r)) return "active";
  if (r.status === "completed") return "ok";
  if (r.status === "failed") return "failed";
  return "skipped";
}
export function filterRuns(runs, { status = "all", q = "" } = {}) {
  const s = String(q || "").trim().toLowerCase();
  return (runs || []).filter((r) => (status === "all" || runKind(r) === status) && (!s || `${r.name || ""} ${r.error && r.error.message || ""}`.toLowerCase().includes(s)));
}
export function runCounts(runs, now) {
  const c = { ok24: 0, fail24: 0, ok7: 0, fail7: 0 };
  for (const r of runs || []) {
    const age = now - (r.startedAt || 0); const k = runKind(r);
    if (age > 7 * 864e5 || (k !== "ok" && k !== "failed")) continue;
    if (k === "ok") { c.ok7++; if (age <= 864e5) c.ok24++; } else { c.fail7++; if (age <= 864e5) c.fail24++; }
  }
  return c;
}

export const GRACE = [[0, "바로 건너뜀"], [30, "30분"], [180, "3시간"], [720, "12시간"], [1440, "하루"]];
export const TEMPLATES = [
  { id: "audit", category: "저장소 점검", label: "평일 저장소 점검", desc: "의존성·실패하는 테스트·위험한 변경을 평일마다 살펴요.", preset: "weekdays", time: "09:00", graceMin: 720,
    prompt: "저장소의 상태를 점검해 주세요. 의존성 업데이트, 실패하는 테스트, 린트·타입 검사, 아직 머지되지 않은 위험한 변경을 확인하고, 발견한 것과 다음에 할 일을 짧게 정리해 주세요." },
  { id: "release", category: "출시 준비", label: "출시 준비 확인", desc: "지금 상태로 출시해도 되는지 매주 정리해요.", preset: "weekly", time: "14:00", day: 4, graceMin: 1440,
    prompt: "출시 준비 상태를 정리해 주세요. 막는 문제, 머지되지 않은 위험한 변경, 빠진 검증, 문서의 빈 곳을 찾고, 출시해도 되는지 한 줄로 결론을 내 주세요." },
  { id: "review", category: "정기 리뷰", label: "하루 변경 리뷰", desc: "오늘 바뀐 것에서 정확성·사용성·테스트 위험을 찾아요.", preset: "daily", time: "16:30", graceMin: 180,
    prompt: "최근 변경을 리뷰해 주세요. 정확성 위험, 사용성 후퇴, 빠진 테스트, 이어서 할 일에 집중하고, 짧고 바로 행동할 수 있게 적어 주세요." },
  { id: "maint", category: "유지 보수", label: "매시간 점검", desc: "멈춘 일, 오래된 생성 파일, 실패한 검증을 찾아요.", preset: "hourly", time: "00:15", graceMin: 30,
    prompt: "멈춰 있는 일, 오래된 생성 파일, 실패하는 검증, 사람이 봐야 할 것을 확인해 주세요. 바로 행동할 수 있는 문제만 보고하고, 없으면 없다고만 해 주세요." },
];
/** 편집 칸의 시작값. a = 고칠 자동화 / tpl = 템플릿 / ws = 고른 워크스페이스 */
export function draftOf(a, tpl, ws, tz) {
  if (a) return { name: a.name, prompt: a.prompt, agent: a.agent, model: a.model || "", repo: a.repo, workspaceId: a.workspaceId, workspaceName: a.workspaceName, mode: a.mode, base: a.base || "", setup: a.setup, reuse: !!a.reuse,
    precheck: a.precheck ? a.precheck.command : "", precheckSec: a.precheck ? a.precheck.timeoutSec : 60, graceMin: a.graceMin, computer: !!a.computer, tz: a.schedule.tz, ...scheduleOf(a.schedule.cron) };
  const x = tpl || {};
  return { name: x.label || "", prompt: x.prompt || "", agent: "claude", model: "", repo: ws ? ws.localPath : "", workspaceId: ws ? ws.id : null, workspaceName: ws ? ws.name : "", mode: "new", base: "", setup: "auto", reuse: false,
    precheck: "", precheckSec: 60, graceMin: x.graceMin != null ? x.graceMin : 720, computer: false, tz: tz || "", preset: x.preset || "weekdays", time: x.time || "09:00", day: x.day != null ? x.day : 1, custom: "0 9 * * 1-5" };
}
/** 편집 칸 → 데몬 draft. */
export function toDraft(d) {
  return { name: d.name.trim(), prompt: d.prompt, agent: d.agent, model: d.model || null, repo: d.repo, workspaceId: d.workspaceId, workspaceName: d.workspaceName, mode: d.mode, base: d.mode === "new" ? d.base.trim() || null : null, setup: d.setup,
    reuse: d.mode === "existing" && d.reuse, precheck: d.precheck.trim() ? { command: d.precheck, timeoutSec: Number(d.precheckSec) || 60 } : null, graceMin: Number(d.graceMin), computer: d.computer, schedule: { cron: cronOf(d), tz: d.tz } };
}
export const draftReady = (d) => !!(d.name.trim() && d.prompt.trim() && d.repo && cronHint(cronOf(d)));

// ── Computer Use ──
export const ACT_TEXT = { click: "누르기", performSecondaryAction: "동작", setValue: "값 넣기", typeText: "글자 입력", pressKey: "키", hotkey: "단축키", pasteText: "붙여넣기", scroll: "스크롤", drag: "끌기", getAppState: "화면 읽기", listWindows: "창 목록", listApps: "앱 목록" };
/** 상태 → 요약 { title, desc, tone } (참고 앱 ComputerUsePane 의 네 단계 + 꺼짐·멈춤). */
export function computerSummary(st) {
  if (!st) return { title: "확인하는 중", desc: "", tone: "skip" };
  if (!st.enabled) return { title: "꺼져 있어요", desc: "켜면 이 PC 터미널의 에이전트가 앱 창을 읽고 조작할 수 있어요.", tone: "skip" };
  if (st.stopped) return { title: "멈췄어요", desc: st.stoppedBy === "hotkey" ? "Mac 에서 ⌃⌥⌘Esc 를 눌러 멈췄어요. 다시 시작할 때까지 아무것도 조작하지 않아요." : "다시 시작할 때까지 아무것도 조작하지 않아요.", tone: "err" };
  const p = st.permissions;
  const n = p ? [p.accessibility, p.screenshots].filter((x) => x !== "granted").length : 0;
  if (p && n) return { title: "설정을 마쳐 주세요", desc: "macOS 권한 " + n + "개가 더 필요해요. 이 Mac 앞에서 허용해야 해요.", tone: "need" };
  return { title: "준비됐어요", desc: "부탁하면 에이전트가 이 Mac 의 앱을 써요.", tone: "ok" };
}
export const COMPUTER_CONFIRM = "켜면 이 PC 의 CodingPT 터미널에서 도는 에이전트가 메일·메신저·브라우저를 포함한 앱 창을 묻지 않고 읽고 누르고 입력할 수 있어요. 암호 앱·키체인·시스템 설정·터미널은 언제나 막혀요. 언제든 멈춤이나 ⌃⌥⌘Esc 로 멈출 수 있어요.";
export const AUTO_ERR = { PC_NEEDS_UPDATE: "PC 앱을 업데이트해야 해요", AUTO_DISABLED: "이 PC 에서는 자동화를 쓸 수 없어요(PC 앱 업데이트 필요)", COMPUTER_DISABLED: "이 PC 에서는 Computer Use 를 쓸 수 없어요(macOS 14 이상, 최신 PC 앱)",
  AUTO_BAD_TRIGGER: "일정이 올바르지 않아요(최소 간격 15분)", AUTO_PAUSED: "모든 자동화가 멈춰 있어요", BUSY: "이미 실행 중이에요", LIMIT: "자동화는 50개까지 만들 수 있어요", DAEMON_OFFLINE: "PC 가 연결되어 있지 않아요", NOT_FOUND: "이미 지워졌어요", COMPUTER_UNSUPPORTED: "이 PC 에는 Computer Use 헬퍼가 없어요", TIMEOUT: "PC 가 답하지 않아요" };
export const autoErr = (e) => AUTO_ERR[e && e.code] || (e && e.code === "BAD_PARAMS" && e.message) || "문제가 생겼어요. 다시 시도해 주세요";
