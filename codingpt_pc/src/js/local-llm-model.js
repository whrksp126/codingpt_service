// local-llm-model.js — 로컬 AI 화면의 판정 한 벌(그리기 없음). 앱 미러: codingpt_app/src/workspace/manage/localLlmModel.ts
//  두 파일의 규칙은 test/local-llm-crossimpl.mjs 가 같은 입력으로 맞춰 본다.

/** 데몬 fit('good'|'tight'|'no') → 사람 말. */
export const FIT_TEXT = { good: "이 PC 에 알맞음", tight: "빠듯함 — 느릴 수 있어요", no: "메모리 부족" };

export function fmtGB(n) {
  if (n == null || !Number.isFinite(Number(n))) return "";
  const v = Number(n);
  return v >= 10 ? `${Math.round(v)}GB` : `${Math.round(v * 10) / 10}GB`;
}

/** 받는 중 진행률(0~100) — 전체 크기를 아직 모르면 null. */
export function pullPct(job) {
  if (!job || !job.total) return null;
  return Math.max(0, Math.min(100, Math.floor((job.completed / job.total) * 100)));
}

export function ctxLabel(n) {
  const v = Number(n) || 0;
  return v >= 1024 ? `${Math.round(v / 1024)}K` : String(v);
}

/** 엔진 한 줄 — 설치/실행/전용 여부. t 는 번역 함수. */
export function engineLine(r, t) {
  const e = r && r.engine;
  if (!e) return "";
  if (!e.installed) return t("Ollama 가 설치돼 있지 않아요");
  const v = e.version ? `Ollama ${e.version}` : "Ollama";
  if (!e.running) return `${v} · ${t("꺼짐")}`;
  return `${v} · ${e.managed ? t("CodingPT 전용으로 실행 중") : t("실행 중")}`;
}

export function activePulls(r) { return ((r && r.pulls) || []).filter((p) => !p.done); }

/** 태그 → 보기 좋은 이름(추천 목록에 있으면 그 이름). */
export function modelLabel(tag, catalog) {
  const c = (catalog || []).find((x) => x.tag === tag);
  return c ? c.name : String(tag || "").replace(/:latest$/, "");
}

/** claude 모델 목록 중 로컬 모델(`local:` 접두) — 터미널 추가 메뉴용. 첫 항목이 기본 모델이다(데몬이 정렬). */
export function localModelsOf(agent) {
  return ((agent && agent.models) || []).filter((m) => typeof m.id === "string" && m.id.startsWith("local:"));
}
