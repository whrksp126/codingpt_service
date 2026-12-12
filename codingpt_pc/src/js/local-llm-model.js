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

/**
 * "로컬 모델" 에이전트(데몬 agents.list / conv.caps 의 id 'local', 실체는 claude) — 2026-12-11.
 *  고르는 자리(터미널·채팅·작업·봇·자동화)에서 claude·codex 와 나란히 보이고, 모델 = 이 PC 에 받아 둔 Ollama 모델.
 */
export const LOCAL_AGENT = "local";
/** CodingPT 자체 TUI(로컬 AI·외부 API 연결용)의 사용자 표시 이름 — 엔진(opencode)·모델명을 노출하지 않는다(2026-12-13). */
export const LOCAL_TUI_NAME = "Cpt";
/** Cpt 의 마크 키(icons.agentMarkHtml) — 메뉴·목록용. 연결된 모델이 알려지면 그 모델 회사 마크가 대신한다. */
export const LOCAL_TUI_MARK = "cpt";
export function localAgentOf(agents) {
  return (agents || []).find((a) => a && a.id === LOCAL_AGENT) || null;
}
/** 로컬 모델 목록(`local:` 접두 id) — 로컬 에이전트 항목이든, 옛 데몬의 claude 모델 목록이든. */
export function localModelsOf(agent) {
  return ((agent && agent.models) || []).filter((m) => typeof m.id === "string" && m.id.startsWith("local:"));
}
export function isLocalModelId(m) { return typeof m === "string" && /^'?local:/.test(m); }
/**
 * 모델 패밀리에 대한 로고 표 — 데몬 runner-core/local-llm.js BRAND_PREFIXES 1:1 미러(크로스임플 테스트가 강제).
 *  ⚠ 'openai' = gpt-oss 의 마크(OpenAI 로고 = 위 icons.js codexMark path 와 동일 자산).
 *  ⚠ llama·mistral 은 simple-icons 에 자산이 없어 **로고 그릴 때만** local(엔진) 마크로 폴백한다 —
 *    키 자체는 여기 남는다(와이어 규약: 브랜드 키는 모델 회사다).
 */
const MODEL_BRANDS = [
  ["qwen", "qwen"],
  ["gpt-oss", "openai"],
  ["llama", "llama"],
  ["mistral", "mistral"],
  ["deepseek", "deepseek"],
];
/** 태그(또는 family) → 브랜드 키. 모르면 "" (호출측이 'local' 로 폴백). */
export function brandKeyOfTag(tag) {
  const fam = String(tag || "").split(":")[0].trim().toLowerCase();
  if (!fam) return "";
  for (const [prefix, brand] of MODEL_BRANDS) if (fam.startsWith(prefix)) return brand;
  return "";
}
/**
 * 실행 기록(agent=claude, model=local:…)을 화면에 그릴 브랜드 키(로고 해석 전용 — 실행 신정은 아님).
 *  와이어가 brand 를 주면(데몬 계산값) 그걸 쓰고, 없으면 모델 태그에서 역산한다. 로컬인데 모르는 모델이면 'local'.
 */
export function brandOf(agent, model, brand) {
  if (brand) return brand;
  return isLocalModelId(model) ? (brandKeyOfTag(localModelShort(model)) || LOCAL_AGENT) : agent;
}
/** 'local:qwen4:latest' → 'qwen4' (목록 이름을 모를 때). */
export function localModelShort(m) { return String(m || "").replace(/^'?local:/, "").replace(/'$/, "").replace(/^x-[a-z0-9-]+\//, "").replace(/:latest$/, ""); }
/** 터미널 실행 인자 — 데몬이 'local' 을 claude + 접속 env 로 바꾼다. */
export function localLaunch(modelId) { return { launchAgent: LOCAL_AGENT, launchArgs: ["--model", `'${modelId}'`] }; }
