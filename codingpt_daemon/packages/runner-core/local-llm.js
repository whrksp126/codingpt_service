'use strict';
/**
 * local-llm.js — 이 PC 에서 도는 로컬 AI 모델(Ollama)로 Claude Code 를 그대로 쓰게 한다(2026-12-10, 작업 #36).
 *
 * 왜 "새 에이전트" 가 아니라 "claude 의 모델 하나" 인가:
 *  Claude Code 는 ANTHROPIC_BASE_URL 로 다른 서버에 붙을 수 있고, Ollama(0.14+)·llama.cpp 는 Anthropic Messages API
 *  (/v1/messages)를 그대로 받는다(2026-12-10 실측: claude 2.1.339 → ollama 0.40.21, qwen3:0.6b 로 응답 정상).
 *  그러면 claude 에 이미 붙어 있는 것 — 훅 7종·원격 승인·채팅 모드·statusLine·서브에이전트·오케스트레이션 — 이
 *  **전부 무수정으로** 로컬 모델에서 돈다. 새 CLI 를 붙이면 그 배선을 처음부터 다시 만들어야 한다('launch' 등급).
 *
 * 모델 ID 규칙: claude 의 모델 목록에 `local:<ollama 태그>` 로 얹는다(agent-models.js). 이 값이 어느 경로로 오든
 *  (터미널 런치 · 채팅 · 작업 · 오케스트레이션 · 헤드리스) 실행 직전에 이 모듈이 `--model <태그>` + 환경변수로 바꾼다.
 *
 * 환경변수(claude 2.1.339 바이너리에서 이름 확인):
 *  · ANTHROPIC_BASE_URL/AUTH_TOKEN/API_KEY=''  → 우리가 띄운 Ollama. 토큰은 자리 채우기(Ollama 는 무시).
 *    사용자의 claude.ai 로그인(키체인)은 **읽지도 건드리지도 않는다** — 이 세션만 다른 서버를 본다.
 *  · ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL=메인, HAIKU·CLAUDE_CODE_SUBAGENT_MODEL=서브 + _FORCE=1
 *    → 서브에이전트(Task)·제목 생성 같은 작은 호출이 claude-haiku 로 나가 404 나는 것을 막는다.
 *  · CLAUDE_CODE_MAX_CONTEXT_TOKENS=실제 창 — 모르는 모델이면 claude 가 1M 으로 가정해 자동 압축을 안 한다(실측
 *    modelUsage.contextWindow=1000000). 서버 num_ctx 와 같게 맞춘다.
 *
 * 엔진 = CodingPT 전용 Ollama 서버(127.0.0.1:11435). 사용자가 따로 쓰는 Ollama(11434)와 모델 폴더(~/.ollama/models)는
 *  공유하되(다운로드 중복 없음) 서버 설정은 우리가 정한다 — 컨텍스트 길이·flash attention·KV q8 은 Claude Code 의
 *  큰 시스템 프롬프트(~14k 토큰, 실측)를 48GB 기기에 넣는 데 필요하고, 사용자 Ollama 앱 설정에 기대면 기본 창이
 *  작아 첫 요청부터 잘린다.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const runtime = require('./runtime');
const jsonStore = require('./json-store');

const PORT = Number(process.env.CPT_LLM_PORT) || 11435;
const HOST = '127.0.0.1';
const PREFIX = 'local:';
const TAG_RE = /^[a-z0-9][a-z0-9._\-/]{0,79}(:[A-Za-z0-9._\-]{1,60})?$/;

const coded = (code, message) => Object.assign(new Error(message), { code });

/**
 * 추천 모델 — 2026-12-10 ollama.com/library 태그 페이지에서 크기를 확인한 것만 싣는다(사용자 PC 가 받을 이름이다).
 *  minRam 은 "편하게 도는" 기준이다. sizeGB 는 다운로드 크기 ≈ 적재 메모리.
 */
const CATALOG = [
  // memGB = 실제 적재 메모리(2026-12-11 M4 Max 실측: ollama 0.40.21 mlx 러너, 컨텍스트 64K → 24.5GB·100% GPU, 생성 68 tok/s).
  //  n-gram 임베딩(20.5B)이 다운로드에는 들지만 GPU 에는 안 올라가 다운로드 크기보다 훨씬 작다 → 48GB 맥에 들어간다.
  { tag: 'qwen4:latest', name: 'Qwen4 35B-A3B', sizeGB: 36, memGB: 25, family: 'Qwen4', desc: '2026-12 공개. 코딩·도구 사용·추론(MoE, 토큰당 약 3B 활성). 48GB 이상 권장', ctxMax: 1048576 },
  { tag: 'qwen3.6:35b-a3b-coding', name: 'Qwen3.6 35B-A3B Coding', sizeGB: 24, family: 'Qwen3.6', desc: '코딩 특화. 32GB 기기에 알맞음', ctxMax: 262144 },
  { tag: 'gpt-oss:20b', name: 'gpt-oss 20B', sizeGB: 14, family: 'gpt-oss', desc: '24GB 기기용. 빠름', ctxMax: 131072 },
  { tag: 'qwen3.5:9b', name: 'Qwen3.5 9B', sizeGB: 7, family: 'Qwen3.5', desc: '16GB 기기용. 가벼운 작업', ctxMax: 262144 },
];

// ── 모델 브랜드(2026-12-11) — 표면의 로고는 "엔진(Ollama)"이 아니라 **모델의 브랜드** ─────────────
//  사용자 결정: "엔진은 올라마, 모델은 회사마다 로고가 있다" 가 더 친절한 표현. 로고 에셋은
//  simple-icons(qwen·openai·deepseek) 를 클라 두 벌(PC icons.js · 앱 AgentLogo.tsx)에 같은 path 로 싣는다.
//  llama·mistral 은 simple-icons 에 에셋이 없다 → brand 키는 보내되 로고는 일반 마크('local')로 폴백(클라 담당).
//  규칙 정본 = 이 파일(데몬이 와이어에 brand 키를 실어 보낸다). 클라 미러: local-llm-model.js / localLlmModel.ts.
const BRAND_PREFIXES = [
  ['qwen', 'qwen'],
  ['gpt-oss', 'openai'],
  ['llama', 'llama'],
  ['mistral', 'mistral'],
  ['deepseek', 'deepseek'],
];
/** family/태그 → 브랜드 키. ':' 앞 부분이 family 이름이다 — 접두사 매치(모르면 null = 호출측이 일반 마크 폴백). */
function brandKeyOf(name) {
  const fam = String(name || '').split(':')[0].trim().toLowerCase();
  if (!fam) return null;
  for (const [prefix, brand] of BRAND_PREFIXES) if (fam.startsWith(prefix)) return brand;
  return null;
}
/** 태그 → 브랜드 키(카탈로그 family 가 정본, 미카탈로그는 태그 접두사 추측 — 과도 추측 금지: 접두사 일치만). */
function brandOfTag(tag) {
  const cat = CATALOG.find((c) => c.tag === tag);
  return brandKeyOf((cat && cat.family) || tag);
}
/** 실행 기록의 모델('local:<태그>') → 브랜드 키. 알 수 없는 family 는 'local'(일반 마크). 로컬 모델이 아니면 null.
 *  양끝 따옴표는 관대하게 벗긴다(splitArgs 와 같은 규칙) — 스레드 model 은 클라이언트가 보낸 값이 그대로 들어올 수 있다. */
function brandOfModel(model) {
  const raw = typeof model === 'string' ? model.replace(/^['"]+|['"]+$/g, '') : model;
  const tag = tagOf(raw);
  if (!tag) return null;
  return brandOfTag(tag) || 'local';
}
/** 태그의 읽기 좋은 이름(카탈로그 name, 없으면 :latest 친 태그) — 알림 타이틀 등. */
function nameOfTag(tag) {
  const cat = CATALOG.find((c) => c.tag === tag);
  return cat ? cat.name : String(tag || '').replace(/:latest$/, '');
}
/** transcript/행의 모델 문자열(형식 관대) → 브랜드 키. 'local:<태그>' 와 태그 원문 둘 다 받는다.
 *  로컬 계열이 아니면 null — claude·codex 모델 등 = 에이전트 마크가 그린다(과도 추측 금지: 접두사·카탈로그만).
 *  보관함 행(외부 세션은 'local:' 접두사 없는 원본 태그가 기록돼 있어) 판정용(2026-12-12). */
function brandOfRawModel(model) {
  const raw = typeof model === 'string' ? model.replace(/^['"]+|['"]+$/g, '') : '';
  if (!raw) return null;
  if (isLocalModel(raw)) return brandOfTag(tagOf(raw)) || 'local';
  return brandOfTag(raw);
}

// ── 저장소: <stateDir>/local-llm.json ──────────────────────────────────────────
const storeFile = () => path.join(runtime.stateDir(), 'local-llm.json');
const dataDir = () => path.join(runtime.stateDir(), 'local-llm');

function ramGB() { return Math.round(os.totalmem() / (1 << 30)); }
/** 기기 RAM 에 맞춘 기본 컨텍스트 — Claude Code 시스템 프롬프트만 ~14k 라 32k 미만은 쓸 수 없다. */
function defaultCtx(ram = ramGB()) { return ram >= 96 ? 131072 : ram >= 40 ? 65536 : 32768; }
const CTX_CHOICES = [32768, 65536, 131072, 262144];

// ── 자동 모드(2026-12-12, P3/1d) — 로컬 모델(opencode 엔진)의 위험 작업 분류 ─────────────────────────
//  기본 완전 자동: 웬만한 건.allow, 아래 기준에 걸리는 것만 사용자 승인 요청(플러그인 ↔ 데몬 승인 인박스 ↔ 폰).
//  각각 쉘 명령(shell)이나 파일 경로(edit/write)에 대조하는 정규식 원문. 사용자로 조정 가능(task.llm.config).
const DEFAULT_DANGER = [
  'rm\\s+-[a-z]*[rf]',                                  // rm -rf/-fr 계열
  '\\bsudo\\b',
  'git\\s+push\\b',
  'git\\s+reset\\s+--hard',
  'git\\s+clean\\s+-[a-z]*f',
  '(curl|wget)\\b[^|]*\\|\\s*(ba|z|da)?sh\\b',          // 파이프 쉘 실행
  '\\bdeploy\\b',
  '\\b(mkfs|dd)\\b\\s',
  '(^|/)\\.env\\b',                                     // 시크릿 파일
  'credentials?(\\.json|\\.yaml|\\.yml)?\\b',
  '(^|/)\\.(ssh|aws|kube)/',
  'id_[re]d[rs]a\\b',
  '\\.(pem|key|p12|pfx)\\b',
  'auth\\.json\\b',
];
const DANGER_MAX = 40;
const DANGER_LEN_MAX = 200;

const CONN_MAX = 12;
const CONN_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
function validConn(c) {
  return c && typeof c === 'object' && CONN_ID_RE.test(c.id || '') && typeof c.baseURL === 'string' && /^https?:\/\//.test(c.baseURL)
    && Array.isArray(c.models) && c.models.every((m) => typeof m === 'string' && EXT_MODEL_RE.test(m));
}
// 외부 모델 ID — 내부 태그(local:x-<연결>/<모델>)가 TAG_RE 를 지나야 하므로 소문자·숫자·._- 와 / 만(콜론 접미 1개 허용).
const EXT_MODEL_RE = /^[a-z0-9][a-z0-9._\-/]{0,79}(:[A-Za-z0-9._\-]{1,40})?$/;
const EXT_PREFIX = 'x-';
/** 내부 태그 → { conn, model } (외부 API 연결의 모델이면), 아니면 null. */
function extOf(tag, s = load()) {
  const m = /^x-([a-z0-9][a-z0-9-]{0,23})\/(.+)$/.exec(String(tag || ''));
  if (!m) return null;
  const conn = s.connections.find((c) => c.id === m[1]);
  return conn && conn.models.includes(m[2]) ? { conn, model: m[2] } : null;
}
function connView(c) { return { id: c.id, name: c.name, baseURL: c.baseURL, models: c.models.slice(), hasKey: !!c.apiKey }; }

function load() {
  const v = jsonStore.readJson(storeFile(), { fallback: () => ({}) }) || {};
  const oc = v.opencode && typeof v.opencode === 'object' ? v.opencode : {};
  return {
    contextLength: CTX_CHOICES.includes(v.contextLength) ? v.contextLength : null,
    // 로컬 엔진(2026-12-12): 'claude'=안정(claude CLI host) · 'opencode'=포크 host. 기본 claude — opencode 배선(승인 브릿지·
    //  채팅 어댑터)이 완성될 때까지 기본값을 바꾸지 않는다(resolveAgent 만 타고 돈다).
    engine: v.engine === 'opencode' ? 'opencode' : 'claude',
    // 자동 모드 — 기본 켜짐(완전 자동 + 위험만 승인). danger null = 내장 기본 기준.
    // 외부 API 연결(2026-12-13) — OpenAI 호환 서버(OpenRouter·OpenAI·LM Studio·사내 게이트웨이 등). Cpt(opencode) 엔진 전용.
    connections: Array.isArray(v.connections) ? v.connections.filter(validConn).slice(0, CONN_MAX) : [],
    opencode: {
      auto: typeof oc.auto === 'boolean' ? oc.auto : true,
      danger: Array.isArray(oc.danger) ? oc.danger.filter((x) => typeof x === 'string' && x && x.length <= DANGER_LEN_MAX).slice(0, DANGER_MAX) : null,
    },
  };
}
function save(s) {
  fs.mkdirSync(runtime.stateDir(), { recursive: true });
  jsonStore.writeJsonAtomic(storeFile(), s);
}
function ctxOf(s = load()) { return s.contextLength || defaultCtx(); }

// ── 엔진 찾기 ───────────────────────────────────────────────────────────────
//  Homebrew(/opt/homebrew/bin) · 공식 앱(Ollama.app 안의 CLI) · 리눅스 설치 스크립트(/usr/local/bin). 데몬 PATH 는 앱이
//  띄운 /usr/bin:/bin 뿐이라 agents.js 의 탐색 규칙(로그인 셸 PATH ∪ 표준 위치)을 그대로 쓴다.
let inj = { openTerminal: null, request: null, findBin: null, findOpencodeBin: null };
function configure(o = {}) { inj = { ...inj, ...o }; return module.exports; }

function findOllama() {
  if (inj.findBin) return inj.findBin('ollama');
  const agents = require('./agents');
  const extra = ['/Applications/Ollama.app/Contents/Resources', path.join(os.homedir(), 'Applications', 'Ollama.app', 'Contents', 'Resources')];
  return agents.findBin('ollama', [...agents.searchDirs([]), ...extra]);
}
function findBrew() {
  if (process.platform !== 'darwin') return null;
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) { try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (_) { /* 다음 */ } }
  return null;
}
const versionCache = new Map();
function binVersion(bin) {
  if (!bin) return null;
  if (versionCache.has(bin)) return versionCache.get(bin);
  let v = null;
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
    const m = String(out).match(/\d+\.\d+\.\d+/);
    v = m ? m[0] : null;
  } catch (e) {
    // 서버가 안 떠 있으면 "Warning: could not connect" 와 함께 client version 을 stderr 로 낸다.
    const m = String((e && (e.stderr || e.stdout)) || '').match(/client version is (\d+\.\d+\.\d+)/);
    v = m ? m[1] : null;
  }
  versionCache.set(bin, v);
  return v;
}

// ── HTTP ───────────────────────────────────────────────────────────────────
function baseUrl() { return `http://${HOST}:${PORT}`; }
function request(method, p, body, { timeout = 4000, onLine, signal } = {}) {
  if (inj.request) return inj.request(method, p, body, { timeout, onLine });
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: HOST, port: PORT, path: p, method, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      let buf = '';
      let all = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (!onLine) { all += c; return; }
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) { try { onLine(JSON.parse(line)); } catch (_) { /* 깨진 줄은 건너뛴다 */ } }
        }
      });
      res.on('end', () => {
        if (onLine && buf.trim()) { try { onLine(JSON.parse(buf.trim())); } catch (_) { /* noop */ } }
        let j = null;
        try { j = all ? JSON.parse(all) : null; } catch (_) { j = null; }
        if (res.statusCode >= 400) return reject(coded('LLM_HTTP', (j && j.error) || `엔진이 ${res.statusCode} 로 답했습니다`));
        resolve(j);
      });
    });
    req.on('error', (e) => reject(coded('LLM_OFFLINE', e.message)));
    if (timeout) req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    if (signal) signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    if (data) req.write(data);
    req.end();
  });
}
async function ping() {
  try { const j = await request('GET', '/api/version', null, { timeout: 1500 }); return (j && j.version) || '?'; } catch (_) { return null; }
}

// ── 서버 수명 ───────────────────────────────────────────────────────────────
//  분리(detached) 실행 — 데몬이 업데이트로 재시작돼도 모델이 메모리에서 내려가지 않는다. 메모리는 KEEP_ALIVE 로 돌려준다.
const pidFile = () => path.join(dataDir(), 'ollama.pid');
const logFile = () => path.join(dataDir(), 'ollama.log');
function serverEnv(s = load()) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CPT_|TMUX)/.test(k)) delete env[k];
  return Object.assign(env, {
    OLLAMA_HOST: `${HOST}:${PORT}`,
    OLLAMA_CONTEXT_LENGTH: String(ctxOf(s)),
    OLLAMA_FLASH_ATTENTION: '1',
    OLLAMA_KV_CACHE_TYPE: 'q8_0',
    OLLAMA_KEEP_ALIVE: '30m',
    // 터미널·채팅마다 다른 로컬 모델을 고를 수 있다 — 2개까지 함께 올려 두고 넘치면 Ollama 가 오래된 것부터 내린다.
    OLLAMA_MAX_LOADED_MODELS: '2',
    // 메인 + 서브에이전트가 동시에 묻는다. 슬롯마다 KV 가 따로 잡히므로 2 로 묶는다(메모리 상한).
    OLLAMA_NUM_PARALLEL: '2',
  });
}
let starting = null;
async function start() {
  if (await ping()) return { running: true, already: true };
  if (starting) return starting;
  starting = (async () => {
    const bin = findOllama();
    if (!bin) throw coded('LLM_NOT_INSTALLED', 'Ollama 가 설치돼 있지 않습니다');
    fs.mkdirSync(dataDir(), { recursive: true });
    const fd = fs.openSync(logFile(), 'a');
    const child = spawn(bin, ['serve'], { env: serverEnv(), detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
    child.unref();
    try { fs.closeSync(fd); } catch (_) { /* noop */ }
    try { fs.writeFileSync(pidFile(), String(child.pid)); } catch (_) { /* noop */ }
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await ping()) return { running: true, pid: child.pid };
    }
    let tail = '';
    try { tail = fs.readFileSync(logFile(), 'utf8').slice(-400); } catch (_) { /* noop */ }
    throw coded('LLM_START_FAILED', '로컬 AI 엔진을 시작하지 못했습니다' + (tail ? `: ${tail.trim().split('\n').pop()}` : ''));
  })();
  try { return await starting; } finally { starting = null; }
}
function ownPid() {
  try { const pid = Number(fs.readFileSync(pidFile(), 'utf8')); if (pid > 0) { process.kill(pid, 0); return pid; } } catch (_) { /* 없음 */ }
  return null;
}
async function stop() {
  const pid = ownPid();
  if (pid) { try { process.kill(pid, 'SIGTERM'); } catch (_) { /* noop */ } }
  try { fs.rmSync(pidFile(), { force: true }); } catch (_) { /* noop */ }
  for (let i = 0; i < 20 && (await ping()); i++) await new Promise((r) => setTimeout(r, 200));
  return { running: !!(await ping()) };
}
async function restartIfOwn() {
  if (!ownPid()) return false;
  await stop();
  await start();
  return true;
}

// ── 모델 ───────────────────────────────────────────────────────────────────
async function installedModels() {
  const j = await request('GET', '/api/tags', null, { timeout: 4000 });
  return (j && Array.isArray(j.models) ? j.models : [])
    .filter((m) => m && typeof m.name === 'string' && TAG_RE.test(m.name))
    .map((m) => ({
      tag: m.name,
      sizeGB: Math.round(((m.size || 0) / 1e9) * 10) / 10,
      params: (m.details && m.details.parameter_size) || null,
      quant: (m.details && m.details.quantization_level) || null,
      family: (m.details && m.details.family) || null,
      modifiedAt: m.modified_at || null,
    }));
}
async function loadedModels() {
  try {
    const j = await request('GET', '/api/ps', null, { timeout: 3000 });
    return (j && Array.isArray(j.models) ? j.models : []).map((m) => ({
      tag: m.name, sizeGB: Math.round(((m.size || 0) / 1e9) * 10) / 10,
      gpuPct: m.size ? Math.round(((m.size_vram || 0) / m.size) * 100) : null, ctx: m.context_length || null, until: m.expires_at || null,
    }));
  } catch (_) { return []; }
}

/** 기기 메모리 대비 판정 — Apple 실리콘은 GPU 가 통합 메모리의 약 75% 까지 쓴다(그 이상이면 CPU 로 일부 넘어가 느려진다). */
function fitOf(sizeGB, ram = ramGB()) {
  const need = sizeGB + 3; // KV(q8)·런타임 여유
  if (need <= ram * 0.75) return 'good';
  if (need <= ram - 6) return 'tight';
  return 'no';
}
function catalogFor(ram = ramGB(), installed = []) {
  const have = new Set(installed.map((m) => m.tag));
  const rows = CATALOG.map((c) => ({ ...c, fit: fitOf(c.memGB || c.sizeGB, ram), installed: have.has(c.tag) }));
  // 추천 = 편하게 도는 것 중 가장 큰 것(카탈로그 순서 = 품질 순). 없으면 빠듯한 것 중 첫째.
  const pick = rows.find((r) => r.fit === 'good') || rows.find((r) => r.fit === 'tight');
  if (pick) pick.recommended = true;
  return rows;
}

// ── 다운로드(pull) 작업 ─────────────────────────────────────────────────────
const pulls = new Map(); // tag → { tag, status, total, completed, error, done, startedAt, ctl }
function pullView(p) { return { tag: p.tag, status: p.status, total: p.total, completed: p.completed, error: p.error, done: p.done, startedAt: p.startedAt }; }
async function pull(tag) {
  if (!TAG_RE.test(String(tag || ''))) throw coded('BAD_PARAMS', '모델 이름이 올바르지 않습니다');
  const cur = pulls.get(tag);
  if (cur && !cur.done) return pullView(cur);
  await start();
  const layers = new Map();
  const ctl = new AbortController();
  const job = { tag, status: '받는 중', total: 0, completed: 0, error: null, done: false, startedAt: Date.now(), ctl };
  pulls.set(tag, job);
  request('POST', '/api/pull', { model: tag, stream: true }, {
    timeout: 0, signal: ctl.signal,
    onLine: (l) => {
      if (l.error) { job.error = String(l.error).slice(0, 300); return; }
      if (l.digest && l.total) {
        layers.set(l.digest, { total: l.total, completed: l.completed || 0 });
        let t = 0; let c = 0;
        for (const v of layers.values()) { t += v.total; c += v.completed; }
        job.total = t; job.completed = c;
      }
      if (l.status) job.status = l.status === 'success' ? '완료' : /^pulling/.test(l.status) ? '받는 중' : /verifying/.test(l.status) ? '확인 중' : /writing/.test(l.status) ? '저장 중' : job.status;
    },
  }).then(() => {
    job.done = true;
    if (!job.error && job.status !== '완료') job.status = '완료';
    if (job.error) job.status = '실패';
  }).catch((e) => {
    job.done = true;
    job.status = ctl.signal.aborted ? '취소됨' : '실패';
    if (!ctl.signal.aborted) job.error = (e && e.message) || '다운로드 실패';
  });
  return pullView(job);
}
function cancelPull(tag) {
  const job = pulls.get(tag);
  if (job && !job.done) job.ctl.abort();
  return { ok: true };
}
async function remove(tag) {
  if (!TAG_RE.test(String(tag || ''))) throw coded('BAD_PARAMS', '모델 이름이 올바르지 않습니다');
  await start();
  await request('DELETE', '/api/delete', { model: tag }, { timeout: 30000 });
  pulls.delete(tag);
  return { ok: true };
}

/** 짧게 한 번 생성해 본다 — 모델을 메모리에 올리고(첫 실행 대기 제거) 속도를 잰다. */
async function test(tag) {
  if (!TAG_RE.test(String(tag || ''))) throw coded('BAD_PARAMS', '모델 이름이 올바르지 않습니다');
  await start();
  const t0 = Date.now();
  // 속도는 출력이 어느 정도 길어야 잴 수 있다(한 단어 응답은 첫 토큰 지연이 섞여 1~2 tok/s 로 나온다 — 실측).
  const j = await request('POST', '/api/generate', { model: tag, prompt: 'Count from 1 to 60, numbers separated by spaces. Output only the numbers.', stream: false, think: false, options: { num_predict: 160 } }, { timeout: 230000 });
  const evalTps = j && j.eval_count >= 16 && j.eval_duration ? Math.round(j.eval_count / (j.eval_duration / 1e9)) : null;
  const loadSec = j && j.load_duration ? Math.round(j.load_duration / 1e8) / 10 : null;
  const loaded = (await loadedModels()).find((m) => m.tag === tag) || null;
  return { ok: true, text: String((j && j.response) || '').trim().slice(0, 120), tokensPerSec: evalTps, loadSec, totalSec: Math.round((Date.now() - t0) / 100) / 10, loaded };
}

// ── claude 연결 ─────────────────────────────────────────────────────────────
function isLocalModel(m) { return typeof m === 'string' && m.startsWith(PREFIX) && TAG_RE.test(m.slice(PREFIX.length)); }
function tagOf(m) { return isLocalModel(m) ? m.slice(PREFIX.length) : null; }

/**
 * 그 모델로 claude 를 띄울 때 얹을 환경변수. 서브에이전트·작은 호출도 **사용자가 그 자리에서 고른 모델 하나**로 돈다
 *  (2026-12-11 사용자 정정: 설정에 메인/서브 모델을 고정해 두는 것이 아니라, 터미널·채팅·작업·봇·자동화마다 고른다).
 */
function envFor(tag, s = load()) {
  const sub = tag;
  return {
    ANTHROPIC_BASE_URL: baseUrl(),
    ANTHROPIC_AUTH_TOKEN: 'codingpt-local',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: tag,
    // 표식: 이 프로세스(와 훅 자식)가 로컬 모델로 돌고 있다는 사실 — 훅(cpt claude-hook)이 자기보고에
    //  싣어 데몬(agent-state)이 터미널/채팅 표면의 **브랜드 로고** 판정 근거로 쓴다(2026-12-11).
    CPT_LOCAL_MODEL: tag,
    ANTHROPIC_DEFAULT_OPUS_MODEL: tag,
    ANTHROPIC_DEFAULT_SONNET_MODEL: tag,
    ANTHROPIC_DEFAULT_FABLE_MODEL: tag,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: sub,
    CLAUDE_CODE_SUBAGENT_MODEL: sub,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(ctxOf(s)),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // 로컬 첫 요청은 모델 적재 + 시스템 프롬프트 처리로 수십 초가 걸린다(기본 타임아웃이면 재시도 폭주).
    API_TIMEOUT_MS: '1800000',
  };
}

/** args 안의 `--model local:x`(따옴표 유무 무관)를 찾아 태그로 바꾼다. 없으면 null. */
function splitArgs(args) {
  if (!Array.isArray(args)) return null;
  const i = args.findIndex((a) => a === '--model');
  if (i < 0 || i + 1 >= args.length) return null;
  const raw = String(args[i + 1]).replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
  const tag = tagOf(raw);
  if (!tag) return null;
  const out = args.slice();
  out[i + 1] = /^'/.test(String(args[i + 1])) ? `'${tag}'` : tag;
  return { tag, args: out };
}

const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// ── opencode 엔진(2026-12-12) — 로컬 모델의 포크 host. 배선 형식은 2026-12-12 실측 정본 ──────────────
//  `OPENCODE_CONFIG_DIR` + 전용 디렉토리의 opencode.jsonc(provider baseURL) + 모델:
//   · TUI(Root)  — --model 플래그 없음 → 모델은 config 의 "model" 키(2026-12-12 실측: commands.ts Root).
//   · 헤드리스(run) — `--model ollama/<태그>`(실측 SHIP_OK). config 는 baseURL 만.
//  baseURL 에 /v1 — opencode 의 ollama 프로바이더는 OpenAI 호환 패키지로 붙는다(발견 시 /v1·/api 접미사를 벗긴다).
//  ⚠ 클라우드 폴백 함정(실측): 설정한 모델을 못 찾고 auth.json 에 클라우드 키가 있으면 **조용히 클라우드 모델로**
//   폴백한다. 우리 배선은 모델 목록을 올라마에서 읽으므로 정상 경로에선 발화하지 않는다(모델 삭제 + 클라우드 키 공존 시만).
//
//  ★--standalone 필수(2026-12-12 P0 근본원인): TUI·헤드리스는 기본적으로 **오래 떠 있는 배경 서비스**
//   (`opencode serve --service`, 고정 포트 49374, 등록파일이 상태 디렉토리에영구살아)를 **재사용**한다.
//   그 서비스는 우리 OPENCODE_CONFIG_DIR 없이 먼저 뜰 수 있어 config 의 모델·프로바이더를 못 본다
//   (소스 정본: cli/src/services/server-connection.ts — 서비스 발견 시 재사용, models/config 는 서버 쪽
//   `data.location.config` 로 읽음 → TUI 의 모델 선택이 우리 config 를 영영 못 봄). ACP 는 항상 private
//   서버(Standalone.start)라 멀쩡했던 이유. `--standalone`(글로벌 플래그 — "private server instead of the
//   background service")를 붙이면 TUI 프로세스 트리에 private 서버가 뜨고 env 를 그대로 상속한다
//   (포트 0 = 임의 포트 → 사용자 배경 서비스와 충돌 0). 실측: TUI `Build · qwen4:latest Ollama` +
//   opencode.db providerID:ollama(cost 0) · 헤드리스 HEADLESS_OK.
function findOpencode() {
  if (inj.findOpencodeBin) return inj.findOpencodeBin();
  try { return require('./agents').resolveBinSync('opencode') || null; } catch (_) { return null; }
}
function opencodeDir() { return path.join(dataDir(), 'opencode'); }
/** 승인 브릿지 플러그인 원본(이 리포) — config 디렉토리에 매번 복사한다(업데이트면 따라온다). */
const PLUGIN_SRC = path.join(__dirname, 'opencode-plugin', 'cpt-approval.js');
/** 이번 실행의 config 를 쓴다(모델은 실행마다 바뀔 수 있어 항상 다시 쓴다 — 전용 디렉토리라 repo·사용자 설정 무접촉).
 *  함께 쓰는 것: ① plugin/cpt-approval.js(승인 브릿지 — 자동 모드·위험 작업 분류) ② cpt-policy.json(정책 — 자동 모드
 *  on/off·위험 기준·소켓 경로). 플러그인은 config 디렉토리의 plugin/ 서브디렉토리에서 자동 발견된다. */
// ⚠ variant id 에 'none' 을 쓰지 않는다 — opencode 가 'none' 변형을 기본으로 골라 모델 기본 강도를 덮는다(2026-12-13 실측). 끔 = 'off'.
const EFFORTS = ['off', 'low', 'medium', 'high'];
const effortWire = (id) => (id === 'off' ? 'none' : id);
/** opencode 모델 참조 — Ollama 는 ollama/<태그>, 외부 API 연결은 <연결id>/<모델>. */
function opencodeRef(tag) {
  const x = extOf(tag);
  return x ? `${x.conn.id}/${x.model}` : `ollama/${tag}`;
}
// 추론 강도 — variants(TUI 에서 ctrl+t 로 순환)와 모델 기본 body(채팅이 고른 강도)로 준다. 값은 OpenAI 호환 reasoning_effort.
//  2026-12-13 실측: 모델 body {reasoning_effort} 가 요청에 그대로 실리고, `#<variant>` 는 그 variant 의 body 를 싣는다.
// 한자·중문 섞임 완화(2026-12-13 실측, Qwen4 한국어 질문 10개): 기본 17자 → temperature 0.3 + 짧은 지시 10~13자. **없애지는 못한다**
//  (온도 0.1/0.3/0.5/0.7 모두 0 이 아님 · presence_penalty 는 효과 없음 · '한자 쓰지 마' 예시를 든 지시는 오히려 35자로 악화 —
//  금지어를 적으면 그 글자를 점화한다). 그래서 지시는 금지 대상을 적지 않고 "한글과 영어만 쓰라"로만 쓴다. 로컬(Ollama) 모델에만 적용.
const LOCAL_TEMPERATURE = 0.3;
const LANG_NOTE = '한국어로 답할 때는 한글과 영어 알파벳만 쓰세요. 문장 안에 다른 나라 글자를 섞지 마세요.\n';
function modelCfg(effort, local) {
  const variants = EFFORTS.map((id) => ({ id, body: { reasoning_effort: effortWire(id) } }));
  const body = { ...(local ? { temperature: LOCAL_TEMPERATURE } : {}), ...(EFFORTS.includes(effort) ? { reasoning_effort: effortWire(effort) } : {}) };
  return { variants, ...(Object.keys(body).length ? { body } : {}) };
}
function writeOpencodeConfig(tag, effort) {
  const eff = EFFORTS.includes(effort) ? effort : '';
  const dir = opencodeDir() + (eff ? '-' + eff : '');
  fs.mkdirSync(dir, { recursive: true });
  const x = extOf(tag);
  const cfg = x
    ? { model: opencodeRef(tag), providers: { [x.conn.id]: {
        name: x.conn.name, package: '@ai-sdk/openai-compatible',
        settings: { baseURL: x.conn.baseURL, ...(x.conn.apiKey ? { apiKey: x.conn.apiKey } : {}) },
        models: Object.fromEntries(x.conn.models.map((m) => [m, m === x.model ? modelCfg(eff, false) : {}])),
      } } }
    : { model: `ollama/${tag}`, providers: { ollama: { settings: { baseURL: `${baseUrl()}/v1` }, models: { [tag]: modelCfg(eff, true) } } } };
  if (!x) {
    try {
      const note = path.join(dir, 'cpt-lang.md');
      fs.writeFileSync(note, LANG_NOTE);
      cfg.instructions = [note];
    } catch (_) { /* 지시 파일 실패 = 평소대로 */ }
  }
  fs.writeFileSync(path.join(dir, 'opencode.jsonc'), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  // highlights: false — 버전 업데이트 후 TUI 의 "What's new in <ver>" 릴리스 하이라이트 다이얼로그 끄기(2026-12-12).
  //  ★ 파일은 cli.json 이다 opencode.jsonc 가 아니다 — 2026-12-12 격리 tmux 실측+소스: opencode.jsonc 는 코어 config
  //   (서버 쪽 모델·프로바이더)이고 normalize 가 알 수 없는 키를 조용히 버린다. TUI config 는 <configDir>/cli.json
  //   을 따로 읽는다(cli/src/config — Info = TUI 스키마) → 다이얼로그 게이트(app.tsx `config.data.highlights === false`)가
  //   보는 값은 cli.json 의 것. 실패하면 다이얼로그가 평소대로(장식뿐 — 기능과 무접촉).
  try {
    fs.writeFileSync(path.join(dir, 'cli.json'), JSON.stringify({ highlights: false, tabs: { mode: 'off' } }, null, 2) + '\n');
  } catch (_) { /* cli.json 실패 = 하이라이트 다이얼로그 평소대로 */ }
  try {
    const pluginDir = path.join(dir, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.copyFileSync(PLUGIN_SRC, path.join(pluginDir, 'cpt-approval.js'));
  } catch (_) { /* 플러그인 복사 실패 = 자동 모드 없이 평소 흐름(승인 브릿지는 보강) */ }
  try {
    const s = load();
    const policy = {
      auto: s.opencode.auto,
      danger: s.opencode.danger || DEFAULT_DANGER,
      sock: require('./sock-path').serverSockPath(),
    };
    fs.writeFileSync(path.join(dir, 'cpt-policy.json'), JSON.stringify(policy, null, 2) + '\n');
  } catch (_) { /* 정책 실패 = 플러그인은 안전하게 ask 로 폴백 */ }
  return dir;
}

// ── TUI 브랜딩(2026-12-13) — 시작 화면 "opencode" 워드마크를 CodingPT 글자로 바꾼 사본을 쓴다 ──────────────
//  포크 빌드 없이 한다: opencode 바이너리(bun 컴파일)에는 워드마크 문자열이 UTF-16LE 리터럴로 들어 있어, **같은 길이로**
//  바꿔 치면 오프셋이 그대로라 실행에 영향이 없다(실측: 7행 각 1건). macOS 는 서명이 깨지므로 ad-hoc 재서명.
//  사본은 원본 크기·mtime 로 이름 붙여 캐시 — opencode 가 업데이트되면 자동으로 새 사본(업스트림 재적용 워크플로).
//  어떤 단계든 실패하면 원본을 그대로 쓴다(장식일 뿐 — 기능과 무접촉). 리터럴을 못 찾으면(업스트림 변경) 사본을 만들지 않는다.
const B = ' '.repeat(19);
const LOGO_PATCH = [
  // 로고 없음(2026-12-13 사용자 결정): 워드마크 7행을 전부 공백으로 — 홈 화면 중앙이 비고 입력창만 남는다.
  //  (글자로 대체한 시안은 모양이 어색해 폐기.) 값은 원본과 같은 길이(19)여야 한다.
  ['█▀▀█ █▀▀█ █▀▀█ █▀▀▄', B],
  ['█__█ █__█ █^^^ █__█', B],
  ['▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀~~▀', B],
  ['             ▄     ', B],
  ['█▀▀▀ █▀▀█ █▀▀█ █▀▀█', B],
  ['█___ █__█ █__█ █^^^', B],
  ['▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀', B],
];
async function brandedOpencode(src) {
  try {
    const real = fs.realpathSync(src);
    const st = fs.statSync(real);
    const dir = path.join(dataDir(), 'bin');
    const dst = path.join(dir, `opencode-cpt-v2-${st.size}-${Math.floor(st.mtimeMs)}${process.platform === 'win32' ? '.exe' : ''}`);
    if (fs.existsSync(dst)) return dst;
    const buf = await fs.promises.readFile(real);
    for (const [a, b] of LOGO_PATCH) {
      if (a.length !== b.length) return src;
      const pa = Buffer.from(a, 'utf16le');
      const pb = Buffer.from(b, 'utf16le');
      const i = buf.indexOf(pa);
      if (i < 0 || buf.indexOf(pa, i + 1) >= 0) return src;   // 없거나 모호 = 업스트림이 바뀜 → 원본
      pb.copy(buf, i);
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = dst + '.tmp' + process.pid;
    await fs.promises.writeFile(tmp, buf, { mode: 0o755 });
    if (process.platform === 'darwin') {
      const r = require('child_process').spawnSync('codesign', ['--force', '-s', '-', tmp], { timeout: 60000 });
      if (r.status !== 0) { fs.rmSync(tmp, { force: true }); return src; }
    }
    fs.renameSync(tmp, dst);
    for (const f of fs.readdirSync(dir)) { if (f.startsWith('opencode-cpt-') && path.join(dir, f) !== dst) fs.rmSync(path.join(dir, f), { force: true }); }
    return dst;
  } catch (_) { return src; }
}

/**
 * 터미널 한 줄 — `claude --model 'local:qwen4:latest' …` → `env ANTHROPIC_BASE_URL='…' … claude --model 'qwen4:latest' …`.
 *  `env` 가 PATH 로 claude 를 찾으므로 우리 래퍼(훅 주입)는 그대로 탄다. 로컬 모델이 아니면 null(줄을 그대로 쓴다).
 */
async function launchLine(agentId, command, args) {
  if (agentId === 'opencode') {
    const hit = splitArgs(args);
    if (!hit) return null;
    if (process.platform === 'win32') throw coded('LLM_UNSUPPORTED', '이 기능은 아직 macOS·리눅스에서만 됩니다');
    if (!extOf(hit.tag)) await start();
    // TUI(Root) 에는 --model 플래그가 없다(2026-12-12 실측: commands.ts Root = directory/continue/session/prompt)
    //  → 모델은 config 파일(opencode.jsonc) 로 주고, 줄에서는 --model 을 걷어낸다.
    //  --standalone: 배경 서비스 재사용을 막는다(위 P0 주석 — config 가 서버에 안 닿던 근본원인).
    const dir = writeOpencodeConfig(hit.tag);
    const out = [];
    for (let i = 0; i < hit.args.length; i++) { if (hit.args[i] === '--model') { i++; continue; } out.push(hit.args[i]); }
    out.push('--standalone');
    const cmd = /(^|\/)opencode$/.test(command) ? await brandedOpencode(findOpencode() || command) : command;
    return `env OPENCODE_CONFIG_DIR=${shq(dir)} CPT_LOCAL_MODEL=${shq(hit.tag)} ${shq(cmd)}${out.length ? ' ' + out.join(' ') : ''}`;
  }
  if (agentId !== 'claude') return null;
  const hit = splitArgs(args);
  if (!hit) return null;
  if (process.platform === 'win32') throw coded('LLM_UNSUPPORTED', '이 기능은 아직 macOS·리눅스에서만 됩니다');
  await start();
  const env = envFor(hit.tag);
  const pre = Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  return `env ${pre} ${command} ${hit.args.join(' ')}`;
}

/** 셸을 거치지 않는 실행(채팅·헤드리스) — args 를 고치고 env 에 얹는다. 로컬이 아니면 그대로. */
async function applySpawn(agentId, args, env) {
  if (agentId === 'opencode') {
    const hit = splitArgs(args);
    if (!hit) return { args, env, local: false };
    if (!extOf(hit.tag)) await start();
    const dir = writeOpencodeConfig(hit.tag);
    // 헤드리스(run) 는 --model 을 받는다(실측) — 'local:<태그>' 를 'ollama/<태그>' 로 바꾼다.
    //  --standalone: run 도 배경 서비스가 뜨면 재사용한다(같은 P0 근본원인) — private 서버로 강제한다.
    const out = hit.args.slice();
    const i = out.findIndex((a) => a === '--model');
    if (i >= 0) out[i + 1] = opencodeRef(hit.tag);
    if (out[0] === 'run' && !out.includes('--standalone')) out.push('--standalone');
    return { args: out, env: { ...(env || process.env), OPENCODE_CONFIG_DIR: dir }, local: true, tag: hit.tag };
  }
  if (agentId !== 'claude') return { args, env, local: false };
  const hit = splitArgs(args);
  if (!hit) return { args, env, local: false };
  await start();
  return { args: hit.args, env: { ...(env || process.env), ...envFor(hit.tag) }, local: true, tag: hit.tag };
}

/** agent-models.js 가 claude 모델 목록 끝에 붙일 항목 — 엔진이 꺼져 있으면 시도만 하고 조용히 빈 목록. */
async function modelEntries() {
  const ext = extEntries();
  // 엔진이 꺼져 있어도 받아 둔 모델은 보인다(디스크 목록 — 고르면 실행 직전에 켠다).
  if (!(await ping())) return diskTags().map((t) => entry(t)).concat(ext);
  let list = [];
  try { list = await installedModels(); } catch (_) { list = []; }
  return list.map((m) => entry(m.tag, m)).concat(ext);
}
/** 외부 API 연결의 모델 항목 — Cpt(opencode) 엔진일 때만 고를 수 있다. */
function extEntries(s = load()) {
  if (s.engine !== 'opencode') return [];
  const out = [];
  for (const c of s.connections) for (const m of c.models) {
    out.push({ id: PREFIX + EXT_PREFIX + c.id + '/' + m, label: `${m} (${c.name})`, hint: `외부 API · ${c.name}`, local: true, ext: true, brand: brandOfTag(m) || 'local' });
  }
  return out;
}

/**
 * 받아 둔 모델 — 서버 없이 Ollama 모델 폴더의 매니페스트를 읽는다(manifests/<registry>/<ns>/<name>/<tag>).
 *  library 네임스페이스는 `<name>:<tag>`, 그 밖은 `<ns>/<name>:<tag>`(ollama list 와 같은 이름).
 */
function diskTags() {
  const root = path.join(process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama', 'models'), 'manifests', 'registry.ollama.ai');
  const out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return []; } };
  for (const ns of ls(root)) {
    if (!ns.isDirectory()) continue;
    for (const nm of ls(path.join(root, ns.name))) {
      if (!nm.isDirectory()) continue;
      for (const tg of ls(path.join(root, ns.name, nm.name))) {
        if (!tg.isFile()) continue;
        const tag = (ns.name === 'library' ? '' : ns.name + '/') + nm.name + ':' + tg.name;
        if (TAG_RE.test(tag)) out.push(tag);
      }
    }
  }
  return out.sort();
}

/**
 * 에이전트 목록에 얹는 "로컬 모델" 항목(2026-12-11) — claude·codex 와 나란히 고르는 자리. 실체는 고른 엔진
 *  (runAs: claude|opencode) — 고른 뒤에는 resolveAgent 가 `<엔진> + local:<태그>` 로 바꿔 기존 배선을 탄다.
 *  엔진(Ollama)이 없으면 installed=false(설정 › 로컬 AI 로 안내). runAs 에 맞는 호스트 CLI(claude 또는 opencode)가
 *  없으면 역시 쓸 수 없다 — config `engine` 이 어느 쪽을 가리키는지로 판정한다(2026-12-12).
 */
async function agentEntry(claudeInstalled) {
  if (process.platform === 'win32') return null;
  const engine = !!findOllama();
  const oc = !!findOpencode();
  let models = [];
  if (engine || load().engine === 'opencode') { try { models = await modelEntries(); } catch (_) { models = []; } }
  const s = load();
  const useOC = s.engine === 'opencode' && oc;   // opencode 엔진을 쓰려면 바이너리가 있어야 한다(없으면 claude 로 폴백)
  return {
    id: 'local', name: '로컬 모델', label: '로컬 모델', runAs: useOC ? 'opencode' : 'claude', local: true,
    installed: !!((engine || (useOC && models.some((m) => m.ext))) && (useOC ? oc : claudeInstalled) && models.length),
    engine, claude: !!claudeInstalled, opencode: oc, engineKind: s.engine,
    models: models.map((m) => ({ id: m.id, label: m.label.replace(/ \(로컬\)$/, ''), hint: m.hint, brand: m.brand || null, ...(m.ext ? { ext: true } : {}) })),
    defaultModel: models[0] ? models[0].id : null,
    ...(useOC ? { efforts: EFFORTS.slice(), defaultEffort: null } : {}),
  };
}

/**
 * 진입점 정규화 — agent 'local' 을 실제 실행 형태(`<엔진> + local:<태그>`) 로 바꾼다. 모델을 안 줬으면 받아 둔 첫 모델.
 *  'local' 이 아니면 그대로. 터미널·채팅·작업·오케스트레이션·자동화·봇이 전부 이 한 함수를 지난다.
 *  엔진(2026-12-12): config `engine`='opencode' 이고 opencode 바이너리 있으면 opencode, 아니면 claude(기본·안정).
 *  모델은 어느 엔진이든 내부 형식 `local:<태그>` 그대로 — 'ollama/<태그>' 변환은 런치 경계(launchLine/applySpawn)에서만.
 */
function resolveAgent(agent, model) {
  if (agent !== 'local') return { agent, model: model == null || model === '' ? null : model };
  let m = model ? String(model).replace(/^'(.*)'$/, '$1') : '';
  if (m && !isLocalModel(m)) m = TAG_RE.test(m) ? PREFIX + m : '';
  if (!m) { const t = diskTags()[0]; m = t ? PREFIX + t : ''; }
  if (!m) throw coded('BAD_PARAMS', '이 PC 에 받아 둔 로컬 모델이 없습니다(설정 › 로컬 AI 에서 받으세요)');
  const s = load();
  if (s.engine === 'opencode' && findOpencode()) return { agent: 'opencode', model: m };
  return { agent: 'claude', model: m };
}
function entry(tag, m) {
  const cat = CATALOG.find((c) => c.tag === tag);
  const label = cat ? cat.name : tag.replace(/:latest$/, '');
  // brand = 로고 해석 키(클라가 그림을 고른다) — 알 수 없는 family 는 'local'(일반 마크).
  return { id: PREFIX + tag, label: `${label} (로컬)`, hint: `이 PC 에서 실행 · Ollama${m && m.params ? ` · ${m.params}` : ''}`, local: true, brand: brandOfTag(tag) || 'local' };
}

// ── 상태 ───────────────────────────────────────────────────────────────────
function chipName() {
  try { return execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string'], { encoding: 'utf8', timeout: 2000 }).trim(); } catch (_) { return os.cpus()[0] ? os.cpus()[0].model : null; }
}
async function status() {
  const bin = findOllama();
  const version = await ping();
  const s = load();
  let installed = [];
  if (version) { try { installed = await installedModels(); } catch (_) { installed = []; } }
  let claudeOk = false;
  try { claudeOk = !!require('./agents').resolveBinSync('claude'); } catch (_) { claudeOk = false; }
  const ram = ramGB();
  return {
    platform: process.platform,
    supported: process.platform !== 'win32',
    ram, chip: chipName(),
    engine: {
      kind: 'ollama', installed: !!bin, path: bin, version: version || binVersion(bin),
      running: !!version, managed: !!ownPid(), baseUrl: baseUrl(), port: PORT,
      canBrew: !!findBrew(), download: 'https://ollama.com/download',
    },
    claude: { installed: claudeOk },
    opencode: { installed: !!findOpencode() },
    config: {
      contextLength: ctxOf(s), contextDefault: defaultCtx(ram), contextChoices: CTX_CHOICES, engine: s.engine,
      connections: s.connections.map(connView),
      // 자동 모드(P3) — 위험 작업 기준은 내장 기본값을 덮어쓴 것만(danger null = 기본).
      opencode: { auto: s.opencode.auto, danger: s.opencode.danger, dangerDefault: DEFAULT_DANGER },
    },
    models: installed.map((m) => { const c = CATALOG.find((x) => x.tag === m.tag); return { ...m, id: PREFIX + m.tag, fit: fitOf((c && c.memGB) || m.sizeGB, ram) }; }),
    loaded: version ? await loadedModels() : [],
    catalog: catalogFor(ram, installed),
    pulls: [...pulls.values()].map(pullView),
  };
}

// ── RPC(task.llm.*) ────────────────────────────────────────────────────────
async function rpcInstall(p) {
  if (findOllama()) return { already: true };
  const brew = findBrew();
  if (!brew) return { url: 'https://ollama.com/download' };
  if (!inj.openTerminal) throw coded('START_UNSUPPORTED', '터미널을 열 수 없습니다');
  const r = await inj.openTerminal({ command: { action: 'terminal-command', label: 'Ollama 설치', command: `${brew} install ollama`, appendEnter: true }, cwd: typeof p.cwd === 'string' ? p.cwd : '', tid: null });
  versionCache.clear();
  return { tid: r && r.tid != null ? r.tid : null };
}
async function rpcConfig(p) {
  const s = load();
  const next = { ...s };
  if ('contextLength' in p) {
    if (p.contextLength !== null && !CTX_CHOICES.includes(p.contextLength)) throw coded('BAD_PARAMS', '컨텍스트 길이가 올바르지 않습니다');
    next.contextLength = p.contextLength;
  }
  if ('engine' in p) {
    if (p.engine !== 'claude' && p.engine !== 'opencode') throw coded('BAD_PARAMS', '엔진이 올바르지 않습니다');
    next.engine = p.engine;
  }
  if (p.opencode && typeof p.opencode === 'object' && !Array.isArray(p.opencode)) {
    const oc = { ...next.opencode };
    if ('auto' in p.opencode) oc.auto = !!p.opencode.auto;
    if ('danger' in p.opencode) {
      const d = p.opencode.danger;
      if (d === null) oc.danger = null;
      else if (Array.isArray(d) && d.length <= DANGER_MAX && d.every((x) => typeof x === 'string' && x && x.length <= DANGER_LEN_MAX)) {
        for (const x of d) { try { new RegExp(x); } catch (_) { throw coded('BAD_PARAMS', '위험 기준 정규식이 올바르지 않습니다'); } }
        oc.danger = d;
      } else throw coded('BAD_PARAMS', '위험 기준이 올바르지 않습니다');
    }
    next.opencode = oc;
  }
  save(next);
  // 서버 설정(컨텍스트·동시 적재)이 바뀌었으면 우리 서버만 다시 띄운다(사용자 Ollama 는 건드리지 않는다).
  const restarted = (s.contextLength !== next.contextLength) ? await restartIfOwn() : false;
  return { config: { contextLength: ctxOf(next), engine: next.engine, opencode: next.opencode }, restarted };
}

// ── 외부 API 연결(2026-12-13) ──────────────────────────────────────────────
function rpcConnSet(p) {
  const name = String(p.name || '').trim().slice(0, 40);
  const baseURL = String(p.baseURL || '').trim().replace(/\/+$/, '');
  const models = [...new Set((Array.isArray(p.models) ? p.models : String(p.models || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean))].slice(0, 30);
  if (!name) throw coded('BAD_PARAMS', '이름을 입력하세요');
  if (!/^https?:\/\/[^\s]+$/.test(baseURL)) throw coded('BAD_PARAMS', '주소는 http:// 또는 https:// 로 시작해야 합니다');
  if (!models.length) throw coded('BAD_PARAMS', '모델 ID 를 하나 이상 입력하세요');
  const bad = models.find((m) => !EXT_MODEL_RE.test(m));
  if (bad) throw coded('BAD_PARAMS', `모델 ID 는 소문자·숫자·. _ - / 만 쓸 수 있어요: ${bad}`);
  const s = load();
  let id = typeof p.id === 'string' && CONN_ID_RE.test(p.id) ? p.id : '';
  const prev = id ? s.connections.find((c) => c.id === id) : null;
  if (!prev) {
    if (s.connections.length >= CONN_MAX) throw coded('BAD_PARAMS', '연결은 최대 ' + CONN_MAX + '개입니다');
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'api';
    id = base; let n = 2;
    while (s.connections.some((c) => c.id === id)) id = `${base}-${n++}`;
  }
  const apiKey = typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : (prev ? prev.apiKey : '');
  const conn = { id, name, baseURL, apiKey: apiKey || '', models };
  const connections = prev ? s.connections.map((c) => (c.id === id ? conn : c)) : s.connections.concat(conn);
  save({ ...s, connections });
  try { fs.chmodSync(storeFile(), 0o600); } catch (_) { /* 보조 */ }
  return { connection: connView(conn) };
}
function rpcConnRemove(p) {
  const s = load();
  save({ ...s, connections: s.connections.filter((c) => c.id !== String(p.id || '')) });
  return { ok: true };
}

const HANDLERS = {
  'task.llm.conn.set': rpcConnSet,
  'task.llm.conn.remove': rpcConnRemove,
  'task.llm.status': () => status(),
  'task.llm.install': rpcInstall,
  'task.llm.start': () => start(),
  'task.llm.stop': () => stop(),
  'task.llm.pull': (p) => pull(String(p.tag || '')),
  'task.llm.cancel': (p) => cancelPull(String(p.tag || '')),
  'task.llm.remove': (p) => { if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다'); return remove(String(p.tag || '')); },
  'task.llm.test': (p) => test(String(p.tag || '')),
  'task.llm.config': rpcConfig,
};
async function handle(method, params) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}

module.exports = {
  configure, handle, HANDLERS, METHODS: Object.keys(HANDLERS),
  isLocalModel, tagOf, envFor, diskTags, agentEntry, resolveAgent, launchLine, applySpawn, modelEntries, start, stop, ping, status,
  brandKeyOf, brandOfTag, brandOfModel, brandOfRawModel, nameOfTag,
  findOpencode, opencodeDir, writeOpencodeConfig, opencodeRef,
  PREFIX, CATALOG, DEFAULT_DANGER,
  _internals: { splitArgs, fitOf, catalogFor, defaultCtx, baseUrl, serverEnv, pulls },
};
