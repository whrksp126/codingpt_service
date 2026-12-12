/**
 * agents.js — 이 PC에 설치된 AI 코딩 에이전트 **카탈로그 · 감지 · 배선 상태**의 단일 출처.
 *
 * 왜 생겼나(2026-07-27): `shim.js` 가 설치 여부와 무관하게 `claude`/`codex` 래퍼를 만들고 있었다.
 *  그래서 codex 를 깔지도 않은 사용자가 `codex` 를 치면 OS 의 표준 `command not found` 대신
 *  `cpt-shim: codex 실행 파일을 찾을 수 없습니다` 가 떴다 — 사용자 눈에는 "CodingPT 가 codex 를
 *  망가뜨렸다"로 읽힌다(실제 제보). 없는 걸 감싸지 않는 것이 이 파일의 첫 존재 이유다.
 *
 * 배선 등급(tier) — **UI 에 이 값을 정직하게 표시한다.** 뭉개면 "폰에서 승인 카드를 기다렸는데
 *  아무것도 안 오는" 경험이 된다.
 *   · 'full'    claude — 실행 인자 `--settings` 로 훅 7종 주입 → 상태·**원격 승인**·알림·트랜스크립트
 *   · 'partial' codex  — `-c notify=[...]`(알림/턴 종료) + **원격 승인**(~/.codex/hooks.json 병합,
 *                        shim.js §4.7 — 사용자가 codex TUI 에서 훅을 1회 신뢰해야 활성). 훅 7종
 *                        전체·트랜스크립트 훅 배선은 아님. "다음부터 묻지 않기"는 codex 훅 계약에
 *                        없어(updatedPermissions 예약 필드, 2026-07-29 실측) 카드가 2버튼이다.
 *   · 'launch'  그 외  — 실행·탭 로고까지만. 배선 0
 *
 * ⚠ 'launch' 를 'partial' 로 올리려면 그 에이전트의 **개인 설정 파일**(예: `~/.gemini/settings.json`)
 *  에 우리 훅을 써넣어야 한다(cmux 가 그렇게 한다). 원칙적으로 **하지 않는다**(사용자 확정 2026-07-27):
 *  ① 남의 개인 파일을 우리가 수정 ② CodingPT 밖에서 켜도 우리 훅이 발화 ③ 앱을 지우면 그 줄이 남아
 *  "cpt 를 못 찾겠다" 에러 — 위의 codex shim 사고와 똑같은 종류.
 *  단 codex 원격 승인(2026-07-29 사용자 요청)은 실행 인자 경로가 존재하지 않아 **유일한 예외**로
 *  hooks.json 병합을 쓴다 — 세 근거를 각각 마커 식별 병합·자기-스코핑(CPT_SOCK)·가드형 명령으로
 *  해소한 구현이 shim.js §4.7 에 있다. 다른 에이전트로 이 예외를 넓히지 말 것.
 *
 * 설치 명령은 **이 파일(로컬 카탈로그)에만** 둔다. 서버가 내려준 문자열을 터미널에서 실행하면
 *  그건 원격 코드 실행 통로다. 그리고 명령은 낡을 수 있으므로 `docs` 를 항상 함께 싣고 UI 는
 *  "권장 설치 명령"으로 부른다. 설치 성공 판정은 **명령의 종료 코드가 아니라 재감지 결과**다
 *  (npm 전역 bin 이 PATH 에 없어 "성공했는데 안 잡히는" 경우가 흔하다).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const runtime = require('./runtime');
const config = require('./config');
const { execFileCliSync } = require('./spawn-util');

// 우리 래퍼 디렉토리 — 감지에서 **반드시 제외**한다(제외 안 하면 우리 래퍼를 발견하고
//  "설치됨"이라 답한다 = 자기 자신을 근거로 하는 순환 판정).
function binDir() { return path.join(runtime.stateDir(), 'bin'); }

/**
 * 검증된 카탈로그(2026-07-27 실측). install[].cmd 는 그날 공식 문서·npm 레지스트리·HTTP 200 으로
 *  각각 확인한 것만 싣는다. 확인 못 한 방법은 **넣지 않는다**(사용자 셸에 들어갈 문자열이다).
 */
const CATALOG = [
  {
    id: 'claude',
    name: 'Claude',
    bin: 'claude',
    tier: 'full',
    docs: 'https://code.claude.com/docs/en/setup',
    // Agent Tasks(설계 §2.5 10·§2.6) — 작업 run 에 한해 프롬프트 파일을 런치 인자로 넘긴다(부록 Z B-2).
    promptArg: { positional: true },
    resumeArgs: ['--continue'],
    // 헤드리스 플래너(automation-design §3.3·부록 Z-1) — 2026-09-29 claude 2.1.284 실측: 빈 폴더에서
    //  `-p --output-format json --max-turns 1 --tools "" --no-session-persistence --append-system-prompt <SYS>`
    //  + stdin 프롬프트 → exit 0, stdout 한 줄 JSON {type:'result', subtype:'success', is_error:false,
    //  result:'<모델 출력 문자열>', num_turns:1, …}. 신뢰 다이얼로그 없음(-p). 도구 0 개·세션 파일 0 개.
    headless: {
      args: ['-p', '--output-format', 'json', '--max-turns', '1', '--tools', '', '--no-session-persistence'],
      sysFlag: '--append-system-prompt', prompt: 'stdin', parse: 'claude-json',
    },
    install: [
      { label: '공식 설치 스크립트 (권장)', cmd: 'curl -fsSL https://claude.ai/install.sh | bash' },
      { label: 'Homebrew', cmd: 'brew install --cask claude-code' },
      { label: 'npm', cmd: 'npm install -g @anthropic-ai/claude-code' },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    bin: 'codex',
    tier: 'partial',
    docs: 'https://developers.openai.com/codex/cli',
    promptArg: { positional: true },
    resumeArgs: ['resume', '--last'],
    // 헤드리스 플래너 — codex-cli 0.147.0 `exec --help` 실측: PROMPT 인자가 없으면 stdin 을 읽는다,
    //  `-o/--output-last-message <FILE>`·`-s/--sandbox`·`--skip-git-repo-check` 존재. (실행 실측은 구독
    //  비활성 계정이라 못 함 — 실패는 PLANNER_FAILED → 폴백으로 접힌다.) SYS 는 프롬프트 앞에 붙인다.
    headless: {
      args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only'],
      outFileFlag: '--output-last-message', prompt: 'stdin', parse: 'last-message',
    },
    install: [
      { label: '공식 설치 스크립트 (권장)', cmd: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh' },
      { label: 'npm', cmd: 'npm install -g @openai/codex' },
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    bin: 'gemini',
    tier: 'launch',
    docs: 'https://github.com/google-gemini/gemini-cli',
    promptArg: { flag: '-i' },
    resumeArgs: null,
    // 헤드리스 플래너 — 이 PC 에 gemini 가 없어 **미실측**(부록 Z-1). 문서 기준 `-p <prompt> --output-format json`
    //  → stdout JSON `.response`. 형식이 다르면 PLANNER_FAILED → 폴백.
    headless: {
      args: ['--output-format', 'json'],
      promptFlag: '-p', prompt: 'arg', parse: 'gemini-json',
    },
    install: [
      { label: 'npm', cmd: 'npm install -g @google/gemini-cli' },
      { label: 'Homebrew', cmd: 'brew install gemini-cli' },
    ],
  },
  {
    id: 'cursor-agent',
    name: 'Cursor',
    bin: 'cursor-agent',
    tier: 'launch',
    docs: 'https://cursor.com/docs/cli',
    promptArg: { positional: true },
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl https://cursor.com/install -fsS | bash' },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    bin: 'opencode',
    tier: 'launch',
    docs: 'https://opencode.ai',
    promptArg: { flag: '--prompt' },
    resumeArgs: ['--continue'],
    install: [
      { label: 'npm', cmd: 'npm install -g opencode-ai' },
    ],
  },
  // ── 아래는 2026-12-01 에 npm 레지스트리·Homebrew·HTTP 200 으로 설치 명령을 확인한 것(bin·프롬프트 방식은 참고 앱 tui-agent-config.ts).
  //  promptArg 가 null 이면 화면이 준비된 뒤 붙여 넣는다.
  {
    id: 'copilot', name: 'GitHub Copilot', bin: 'copilot', tier: 'launch',
    docs: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli',
    promptArg: { flag: '-i' },
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @github/copilot' },
      { label: 'Homebrew', cmd: 'brew install --cask copilot-cli' },
    ],
  },
  {
    id: 'amp', name: 'Amp', bin: 'amp', tier: 'launch',
    docs: 'https://ampcode.com/manual#install',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @sourcegraph/amp' },
    ],
  },
  {
    id: 'droid', name: 'Droid', bin: 'droid', tier: 'launch',
    docs: 'https://docs.factory.ai/cli',
    promptArg: { positional: true },
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -fsSL https://app.factory.ai/cli | sh' },
      { label: 'npm', cmd: 'npm install -g @factory/cli' },
      { label: 'Homebrew', cmd: 'brew install --cask droid' },
    ],
  },
  {
    id: 'grok', name: 'Grok', bin: 'grok', tier: 'launch',
    docs: 'https://x.ai/cli',
    promptArg: { positional: true },
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -fsSL https://x.ai/cli/install.sh | bash' },
    ],
  },
  {
    id: 'antigravity', name: 'Antigravity', bin: 'agy', tier: 'launch',
    docs: 'https://antigravity.google/cli',
    promptArg: { flag: '-i' },
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
    ],
  },
  {
    id: 'kimi', name: 'Kimi', bin: 'kimi', tier: 'launch',
    docs: 'https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @moonshot-ai/kimi-code' },
    ],
  },
  {
    id: 'qwen-code', name: 'Qwen Code', bin: 'qwen', tier: 'launch',
    docs: 'https://github.com/QwenLM/qwen-code',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @qwen-code/qwen-code' },
    ],
  },
  {
    id: 'kiro', name: 'Kiro', bin: 'kiro-cli', tier: 'launch', cmd: 'kiro-cli chat --tui',
    docs: 'https://kiro.dev/docs/cli/',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -fsSL https://cli.kiro.dev/install | bash' },
      { label: 'Homebrew', cmd: 'brew install --cask kiro-cli' },
    ],
  },
  {
    id: 'pi', name: 'Pi', bin: 'pi', tier: 'launch',
    docs: 'https://github.com/earendil-works/pi',
    promptArg: { positional: true },
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @earendil-works/pi-coding-agent' },
    ],
  },
  {
    id: 'goose', name: 'Goose', bin: 'goose', tier: 'launch',
    docs: 'https://block.github.io/goose/docs/quickstart/',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'Homebrew', cmd: 'brew install block-goose-cli' },
    ],
  },
  {
    id: 'aider', name: 'Aider', bin: 'aider', tier: 'launch',
    docs: 'https://aider.chat/docs/install.html',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -LsSf https://aider.chat/install.sh | sh' },
      { label: 'Homebrew', cmd: 'brew install aider' },
    ],
  },
  {
    id: 'crush', name: 'Crush', bin: 'crush', tier: 'launch',
    docs: 'https://github.com/charmbracelet/crush',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @charmland/crush' },
    ],
  },
  {
    id: 'cline', name: 'Cline', bin: 'cline', tier: 'launch',
    docs: 'https://docs.cline.bot',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g cline' },
    ],
  },
  {
    id: 'kilo', name: 'Kilo Code', bin: 'kilo', tier: 'launch',
    docs: 'https://kilo.ai/docs/cli',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @kilocode/cli' },
    ],
  },
  {
    id: 'auggie', name: 'Auggie', bin: 'auggie', tier: 'launch',
    docs: 'https://docs.augmentcode.com/cli/overview',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @augmentcode/auggie' },
    ],
  },
  {
    id: 'continue', name: 'Continue', bin: 'cn', tier: 'launch',
    docs: 'https://docs.continue.dev/guides/cli',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g @continuedev/cli' },
    ],
  },
  {
    id: 'codebuff', name: 'Codebuff', bin: 'codebuff', tier: 'launch',
    docs: 'https://www.codebuff.com',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: 'npm', cmd: 'npm install -g codebuff' },
    ],
  },
  {
    id: 'mistral-vibe', name: 'Mistral Vibe', bin: 'vibe', tier: 'launch',
    docs: 'https://github.com/mistralai/mistral-vibe',
    promptArg: null,
    resumeArgs: null,
    install: [
      { label: '공식 설치 스크립트', cmd: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash' },
    ],
  },
];

/** 화면 앞쪽에 늘 보이는 것(나머지는 설치돼 있을 때만 앞에, 아니면 '더 보기'). */
const FIRST = new Set(['claude', 'codex', 'gemini', 'cursor-agent', 'opencode', 'copilot']);
const byId = new Map(CATALOG.map((a) => [a.id, a]));

/** 배선(훅 주입)이 **구조적으로** 가능한 등급인가. 'launch' 는 아무리 켜도 되는 게 없다. */
function wirable(tier) { return tier === 'full' || tier === 'partial'; }

// ── PATH 후보 ────────────────────────────────────────────────────────────────
// 함정: 데몬은 PC 앱(Finder/launchd)이 띄우는 사이드카라 **로그인 셸의 PATH 를 물려받지 않는다.**
//  `process.env.PATH` 만 보면 `~/.local/bin`·`/opt/homebrew/bin` 이 없어서 "설치 안 됨"이라
//  오답한다(같은 뿌리의 사고 전례: Finder 실행 앱의 LANG 부재 → tmux 목록 파싱 전멸).
//  그래서 ① process PATH ② 표준 설치 위치 고정 목록 ③ 로그인 셸 PATH(비동기·타임아웃) 의 합집합을 쓴다.
const FALLBACK_DIRS = [
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.bun', 'bin'),
  path.join(os.homedir(), '.cargo', 'bin'),
  path.join(os.homedir(), '.npm-global', 'bin'),
  '/usr/bin',
  '/bin',
];

// win32 표준 설치 위치(Windows 포팅 §D-3) — darwin 목록은 위 그대로 무수정.
//  · ~/.local/bin        claude 공식 인스톨러(install.ps1) 기본 위치
//  · %APPDATA%\npm       npm 전역 prefix 의 bin(.cmd shim 이 여기 생긴다)
//  · WinGet\Links        winget 이 심링크를 모아 두는 곳
//  · %LOCALAPPDATA%\Programs  사용자 단위 앱 설치 루트
function winFallbackDirs() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(home, '.local', 'bin'),
    path.join(roaming, 'npm'),
    path.join(local, 'Microsoft', 'WinGet', 'Links'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(local, 'Programs'),
  ];
}

// 노드 버전 매니저의 bin — npm 전역 설치분(opencode 등)이 여기 생긴다.
//  ★ 로그인 셸 probe 로는 못 잡는다(2026-12-12 실측): 데몬 최소 env 에서 `zsh -lc` 의 PATH 에
//   nvm 이 안 온다(nvm 은 대화형 rc/상속 PATH 에만 로드) — probe 가 성공해도 영구 공백.
//   그래서 고정 목록에 합친다(~/.nvm/versions/node/*/bin 은 버전 디렉토리를 glob, 최신순 앞).
function nodeManagerDirs() {
  const out = [];
  const home = os.homedir();
  const push = (d) => { try { if (fs.statSync(d).isDirectory()) out.push(d); } catch (_) { /* 없음 */ } };
  try {
    const root = path.join(home, '.nvm', 'versions', 'node');
    for (const v of fs.readdirSync(root).sort().reverse()) push(path.join(root, v, 'bin'));
  } catch (_) { /* nvm 아님 */ }
  push(path.join(home, '.volta', 'bin'));
  push(path.join(home, 'Library', 'pnpm'));          // macOS pnpm 전역
  push(path.join(home, '.local', 'share', 'pnpm'));  // 리눅스 pnpm 전역
  return out;
}

function fallbackDirs() {
  if (process.platform === 'win32') return winFallbackDirs();
  return [...FALLBACK_DIRS, ...nodeManagerDirs()];
}

let loginPathCache = null; // string[] | null — 프로세스 수명 동안 1회만 조사

/**
 * 로그인 셸의 PATH — 사용자의 실제 터미널이 보는 것과 같은 목록. 실패하면 조용히 포기한다
 *  (없어도 ①②로 대부분 잡힌다 — 이건 정확도를 올리는 보강일 뿐 필수 경로가 아니다).
 *  `-l` 만 쓴다(`-i` 는 사용자 rc 전체를 돌려 느리고 프롬프트 이스케이프가 섞인다).
 */
function probeLoginPath() {
  if (loginPathCache) return Promise.resolve(loginPathCache);
  if (process.platform === 'win32') return probeLoginPathWin();
  return new Promise((resolve) => {
    const shell = process.env.SHELL || '/bin/zsh';
    execFile(shell, ['-lc', 'printf %s "$PATH"'], { timeout: 2500, encoding: 'utf8' }, (err, stdout) => {
      const dirs = String(stdout || '').trim().split(path.delimiter).filter(Boolean);
      loginPathCache = err ? [] : dirs;
      resolve(loginPathCache);
    });
  });
}

// win32 등가물 — "로그인 셸" 개념이 없으니 레지스트리 기반 Machine+User PATH 를 PowerShell 로
//  1회 조회한다(GUI 로 뜬 프로세스의 stale PATH 를 보강). pwsh → powershell 순, 실패 시 조용히 포기.
function probeLoginPathWin() {
  return new Promise((resolve) => {
    const script = "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')";
    const tryOne = (bins) => {
      if (!bins.length) { loginPathCache = []; return resolve(loginPathCache); }
      execFile(bins[0], ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 4000, encoding: 'utf8', windowsHide: true }, (err, stdout) => {
          if (err) return tryOne(bins.slice(1));
          loginPathCache = String(stdout || '').trim().split(';').filter(Boolean);
          resolve(loginPathCache);
        });
    };
    tryOne(['pwsh.exe', 'powershell.exe']);
  });
}

/**
 * 부팅/세션마다 사라지는 임시 디렉토리인가. 우리가 만드는 심은 **영구 파일**이라 여기 있는 경로를
 *  박아 두면 다음 부팅에 깨진다(그리고 그런 자리에 있는 건 대개 남의 툴이 만든 임시 래퍼다).
 */
function isTransientDir(d) {
  const abs = path.resolve(d);
  const tmps = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
  return tmps.some((t) => { const r = path.resolve(t); return abs === r || abs.startsWith(r + path.sep); });
}

// 테스트 전용 탐색 경로 고정 — 감지 결과가 **이 머신에 무엇이 깔려 있는지**에 좌우되면 테스트가
//  기계마다 다른 답을 낸다("codex 없으면 래퍼 없음"을 codex 가 깔린 PC 에서 검증할 수 없다).
let searchOverride = null;

function searchDirs(extra) {
  const out = [];
  const seen = new Set();
  const bin = binDir();
  if (searchOverride) return searchOverride.filter((d) => d && d !== bin);
  const push = (d) => {
    if (!d || d === bin || seen.has(d)) return; // 우리 래퍼 디렉토리 제외(순환 판정 방지)
    if (isTransientDir(d)) return;              // 부팅마다 사라지는 경로를 영구 심에 박지 않는다
    seen.add(d);
    out.push(d);
  };
  for (const d of String(process.env.PATH || '').split(path.delimiter)) push(d);
  for (const d of extra || []) push(d);
  for (const d of fallbackDirs()) push(d);
  return out;
}

// win32 실행 파일 판정용 확장자 — PATHEXT env 우선(관례), 없으면 표준 기본값.
const DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];
function winPathext() {
  const list = String(process.env.PATHEXT || '').split(';').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_PATHEXT;
}

/**
 * 실행 가능한 파일을 후보 디렉토리에서 찾는다(첫 히트).
 *  win32 는 X_OK 가 무의미하다(실행 비트 없음) → PATHEXT 확장자 매칭(.exe/.cmd/.bat …)으로 판정.
 * @param {{win?:boolean, pathext?:string[]}} [opts] 테스트 주입용(기본 = process.platform)
 */
/**
 * 이 후보가 "같은 이름을 다시 실행하는 남의 래퍼"인가.
 *
 * ★ 이걸 안 걸러서 2026-09-06 에 워크스페이스 claude 가 통째로 먹통이 됐다. cmux 는 PATH 맨 앞에
 *  `<TMPDIR>/cmux-cli-shims/<UUID>/claude` 를 깔고, 그 래퍼는 "진짜 claude" 를 **PATH 로 다시**
 *  찾는다. 우리가 그 래퍼를 REAL 로 박아 두면 우리 심 → cmux 래퍼 → (PATH 선두인) 우리 심 →
 *  … 서로 무한 재실행이 되고, 화면엔 아무것도 안 나온 채 멈춘다.
 *  그래서 판정은 이름·경로가 아니라 **내용**으로 한다 — 남의 툴이 또 생겨도 같은 규칙에 걸린다.
 *  (진짜 CLI 는 node 스크립트라 `#!` 뒤가 node 이고 패키지 경로가 박혀 있어 여기서 걸러진다.)
 */
function looksLikeReexecWrapper(file, name) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, n).toString('utf8');
    if (!head.startsWith('#!')) return false;                 // 바이너리·비스크립트는 대상 아님
    if (/@anthropic-ai\/claude-code|claude-code\/cli\.js|codex-cli\/|\bnode\b.*cli\.js/.test(head)) return false;
    const n1 = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // exec/command/spawn 로 **같은 이름**을 다시 부르면 래퍼다.
    return new RegExp(
      `(?:exec|command)\\s+(?:-v\\s+)?(?:env\\s+)?["']?${n1}["']?(?:\\s|$)` +
      `|command\\s+-v\\s+["']?${n1}["']?` +
      `|(?:spawn|spawnSync|execFile|execFileSync)\\(\\s*["']${n1}["']`,
      'm',
    ).test(head);
  } catch (_) { return false; }
}

function findBin(name, dirs, opts) {
  const win = opts && opts.win !== undefined ? !!opts.win : process.platform === 'win32';
  if (!win) {
    let wrapper = null;   // 남의 래퍼밖에 없으면 "미설치"로 떨어뜨리지 않고 그거라도 쓴다
    for (const d of dirs) {
      const p = path.join(d, name);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        const st = fs.statSync(p);            // 디렉토리가 X_OK 를 통과하므로 파일 확인 필수
        if (st.isDirectory()) continue;
        if (looksLikeReexecWrapper(p, name)) { if (!wrapper) wrapper = p; continue; }
        return p;
      } catch (_) { /* 다음 후보 */ }
    }
    return wrapper;
  }
  const exts = (opts && opts.pathext) || winPathext();
  for (const d of dirs) {
    // 이미 확장자가 있으면 그대로, 아니면 PATHEXT 순서대로 시도(cmd.exe 의 탐색 순서와 동일 의미론).
    //  NTFS 는 대소문자 무시지만 테스트(대소문자 구분 FS)를 위해 원형·소문자 둘 다 본다.
    const cands = path.extname(name)
      ? [path.join(d, name)]
      : exts.flatMap((e) => {
        // 소문자 후보를 먼저 — 실제 파일(npm shim 등)은 소문자가 관례고, 대소문자 무시 FS(NTFS·APFS)
        //  에서는 어느 쪽이든 열리므로 정본 표기를 소문자로 통일한다.
        const a = path.join(d, name + e.toLowerCase());
        const b = path.join(d, name + e);
        return a === b ? [a] : [a, b];
      });
    for (const p of cands) {
      try {
        const st = fs.statSync(p);
        if (st.isFile()) return p;
      } catch (_) { /* 다음 후보 */ }
    }
  }
  return null;
}

// ── 감지 ─────────────────────────────────────────────────────────────────────
// 감지 결과 캐시: 설정 화면이 열릴 때마다 · 폴링마다 5개 바이너리를 stat 하면 낭비다.
//  TTL 은 짧게(설치 직후 재감지가 목적) 두고, 설치 시트는 refresh:true 로 강제 재조사한다.
let cache = { at: 0, items: null };
const CACHE_MS = 4000;

/** 버전 문자열 캐시 — `--version` 은 프로세스 스폰이라 비싸다(에이전트당 100~400ms). */
const versionCache = new Map(); // binPath → { at, version }
const VERSION_MS = 60000;

function probeVersion(binPath) {
  const hit = versionCache.get(binPath);
  if (hit && Date.now() - hit.at < VERSION_MS) return hit.version;
  let version = null;
  try {
    // win32 의 .cmd shim 은 shell 없이 spawn 불가(EINVAL) — execFileCliSync 가 cmd.exe 경유를 처리.
    const out = execFileCliSync(binPath, ['--version'], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
      // 우리 래퍼를 타지 않게 PATH 에서 binDir 제외(래퍼 → REAL 재귀 방지의 안전벨트).
      env: { ...process.env, PATH: searchDirs([]).join(path.delimiter) },
    });
    // 에이전트마다 형식이 다르다: "2.1.220 (Claude Code)" · "codex-cli 0.145.0" 등.
    //  버전처럼 보이는 첫 토큰만 뽑고, 없으면 첫 줄을 그대로 쓴다(추측해서 꾸미지 않는다).
    const line = String(out || '').split('\n').find((l) => l.trim()) || '';
    const m = line.match(/\d+\.\d+\.\d+[\w.-]*/);
    version = m ? m[0] : line.trim().slice(0, 40) || null;
  } catch (_) { version = null; } // 설치는 됐는데 --version 이 없거나 실패 — 그대로 null(거짓 표기 금지)
  versionCache.set(binPath, { at: Date.now(), version });
  return version;
}

// ── 배선 설정 저장소: <stateDir>/agents.json — **머신 영속** ─────────────────────
// 왜 daemon.json 이 아닌가(2026-07-27 실사고): 로그아웃/계정 전환은 daemon.json 을 지운다
//  (클린 슬레이트 — 토큰·E2EE 열쇠 때문에 맞는 규칙). 그런데 에이전트 배선은 자격증명이 아니라
//  "이 PC에 설치된 CLI를 잇는" 머신 로컬 설정이라, 같이 지워지면 **계정을 바꿀 때마다 선택이
//  날아가고 온보딩이 다시 뜬다**(사용자 제보). machine.json(unpair 에도 유지)과 같은 원칙으로
//  분리하고, 구 저장소(daemon.json 의 agents/agentsOnboardedAt)는 최초 1회 이관한다.
function prefsFile() { return path.join(runtime.stateDir(), 'agents.json'); }
function loadPrefsFile() {
  try {
    const v = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    if (v && typeof v === 'object') {
      return { agents: v.agents && typeof v.agents === 'object' ? v.agents : {}, onboardedAt: v.onboardedAt || null };
    }
  } catch (_) { /* 없음/손상 → 아래 이관 경로 */ }
  const c = config.load() || {};
  const migrated = {
    agents: c.agents && typeof c.agents === 'object' ? c.agents : {},
    onboardedAt: c.agentsOnboardedAt || null,
  };
  // 이관할 내용이 있을 때만 파일을 만든다(빈 파일을 미리 만들면 "이관됨"으로 오인).
  if (Object.keys(migrated.agents).length || migrated.onboardedAt) savePrefsFile(migrated);
  return migrated;
}
function savePrefsFile(p) {
  try {
    fs.mkdirSync(runtime.stateDir(), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(p, null, 2) + '\n', { mode: 0o600 });
  } catch (_) { /* 저장 실패는 동작을 막지 않는다(다음 저장에서 재시도) */ }
}

/**
 * 사용자가 결정한 배선 on/off. **'아직 안 물어봄' 과 '끔' 을 구분한다** — 뭉개면 온보딩을 아직
 *  안 본 사용자를 "사용자가 끄기로 했다"로 취급해 기능이 조용히 사라진다(같은 실수의 전례가 있다).
 *   · 키 없음 = 아직 안 물어봄 → 동작은 **켜짐**(권장 기본값), 온보딩이 물어볼 대상
 *   · true/false = 사용자가 명시적으로 결정
 */
function wiredPrefs() {
  return loadPrefsFile().agents;
}

function isWired(id) {
  const a = byId.get(id);
  if (!a || !wirable(a.tier)) return false;   // 등급이 안 되면 무조건 false(켠 척 금지)
  const prefs = wiredPrefs();
  return prefs[id] === undefined ? true : !!prefs[id];
}

/** 사용자가 명시적으로 결정한 적이 있나(온보딩 표시 여부 판단용). */
function wireDecided(id) { return wiredPrefs()[id] !== undefined; }

function setWired(id, on) {
  const a = byId.get(id);
  if (!a) throw new Error('unknown agent: ' + id);
  if (!wirable(a.tier)) throw new Error('배선을 지원하지 않는 에이전트입니다: ' + id);
  const p = loadPrefsFile();
  p.agents = { ...p.agents, [id]: !!on };
  savePrefsFile(p);
  cache = { at: 0, items: null };
  return isWired(id);
}

/** 온보딩을 본 시점 — 있으면 PC 앱이 첫 실행 스텝을 다시 띄우지 않는다(계정 전환에도 유지). */
function onboardedAt() { return loadPrefsFile().onboardedAt; }
function markOnboarded() {
  const p = loadPrefsFile();
  p.onboardedAt = new Date().toISOString();
  savePrefsFile(p);
  return p.onboardedAt;
}

/**
 * 감지 + 상태. 동기 경로만으로도 정답을 내지만(대부분), 로그인 셸 PATH 를 아직 못 조사했으면
 *  한 번 조사해 캐시한다(다음 호출부터 정확도 ↑).
 * @param {{refresh?:boolean, version?:boolean}} opt
 * @returns {Promise<Array>} [{id,name,bin,tier,docs,install,installed,path,version,wired,wirable,decided}]
 */
async function list(opt) {
  const refresh = !!(opt && opt.refresh);
  if (!refresh && cache.items && Date.now() - cache.at < CACHE_MS) return cache.items;
  const extra = await probeLoginPath();
  const dirs = searchDirs(extra);
  const wantVersion = !opt || opt.version !== false;
  const items = CATALOG.map((a) => {
    const found = findBin(a.bin, dirs);
    return {
      id: a.id,
      name: a.name,
      bin: a.bin,
      tier: a.tier,
      more: !FIRST.has(a.id),
      promptArg: !!a.promptArg,
      docs: a.docs,
      install: a.install,
      installed: !!found,
      path: found,
      version: found && wantVersion ? probeVersion(found) : null,
      wirable: wirable(a.tier),
      wired: !!found && isWired(a.id),
      decided: wireDecided(a.id),
    };
  });
  cache = { at: Date.now(), items };
  return items;
}

/** 감지 결과에서 한 에이전트의 실제 바이너리 경로(shim 생성용). 없으면 null. */
async function resolveBin(id) {
  const items = await list({ version: false });
  const hit = items.find((i) => i.id === id);
  return hit && hit.installed ? hit.path : null;
}

/** 동기 해석 — shim 생성 경로처럼 await 를 못 쓰는 자리에서 쓴다(로그인 셸 PATH 는 캐시된 것만). */
function resolveBinSync(id) {
  const a = byId.get(id);
  if (!a) return null;
  return findBin(a.bin, searchDirs(loginPathCache || []));
}

// ── 로그인 상태(automation-design §3.3 플래너 선택) ─────────────────────────────
//  CLI **자체의** 상태 명령만 부른다(자격증명 파일은 열지 않는다 — agent.js authStatus 와 같은 등급).
//   · claude → `auth status --json` : exit 0 ∧ loggedIn===true → 'in'. 비로그인은 non-zero + stdout JSON.
//   · codex  → `login status`       : exit 0 → 'in', 그 외 'out'.
//   · gemini → null(판정 불가 — 실행해 보고 판단).
//  결과 = 'in' | 'out' | null(판정 불가). 5분 캐시, 호출당 4s 상한. 원본 바이너리(resolveBin)만 — 우리 래퍼 제외.
const LOGIN_CACHE_MS = 5 * 60 * 1000;
const loginCache = new Map(); // id → { at, value }
let loginExec = null; // 테스트 주입: (bin, args, opts) → Promise<{code, stdout}>

function execQuiet(bin, args, { timeout = 4000 } = {}) {
  if (loginExec) return loginExec(bin, args, { timeout });
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: searchDirs(loginPathCache || []).join(path.delimiter) };
    Object.assign(env, require('./accounts').envAll(env)); // 고른 계정의 로그인 상태를 묻는다
    delete env.TMUX;
    execFile(bin, args, { timeout, encoding: 'utf8', env, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout: String(stdout || '') });
    });
  });
}

async function loginStatus(id, { refresh = false } = {}) {
  const hit = loginCache.get(id);
  if (!refresh && hit && Date.now() - hit.at < LOGIN_CACHE_MS) return hit.value;
  let value = null;
  const bin = await resolveBin(id);
  if (!bin) value = 'out';
  else if (id === 'claude') {
    const r = await execQuiet(bin, ['auth', 'status', '--json']);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch (_) { j = null; }
    if (r.code === 0 && j && j.loggedIn === true) value = 'in';
    else if (j && j.loggedIn === false) value = 'out';
    else value = r.code === 0 ? null : 'out';
  } else if (id === 'codex') {
    const r = await execQuiet(bin, ['login', 'status']);
    value = r.code === 0 ? 'in' : 'out';
  } else value = null;
  loginCache.set(id, { at: Date.now(), value });
  return value;
}

/** 터미널에서 실행할 명령 — 지금은 바이너리 이름 그대로다(런치 인자 미도입, 사용자 확정 2026-07-27). */
function launchCommand(id) {
  const a = byId.get(id);
  return a ? a.cmd || a.bin : null;
}

module.exports = {
  CATALOG,
  list,
  isWired,
  setWired,
  wireDecided,
  onboardedAt,
  markOnboarded,
  resolveBin,
  resolveBinSync,
  loginStatus,
  launchCommand,
  wirable,
  // Agent Tasks(task-git.js)가 git/gh 를 같은 PATH 규칙으로 찾는다 — 사본을 두면 한쪽만 고쳐진다.
  //  `_internals` 의 같은 함수는 그대로 둔다(기존 테스트·호출부 무변경).
  probeLoginPath,
  searchDirs,
  findBin,
  _internals: {
    findBin,
    searchDirs,
    looksLikeReexecWrapper,
    isTransientDir,
    fallbackDirs,
    winFallbackDirs,
    winPathext,
    probeVersion,
    resetCache: () => { cache = { at: 0, items: null }; versionCache.clear(); loginPathCache = null; loginCache.clear(); },
    resetLogin: () => loginCache.clear(),
    setLoginExec: (fn) => { loginExec = fn || null; loginCache.clear(); },
    setLoginPath: (dirs) => { loginPathCache = dirs; },
    // 테스트에서만 쓴다: null 로 되돌리면 실제 PATH 탐색으로 복귀.
    setSearchOverride: (dirs) => {
      searchOverride = dirs;
      cache = { at: 0, items: null };
      versionCache.clear();
      if (dirs) loginPathCache = [];   // 로그인 셸 조사(느림·비결정)를 건너뛴다
    },
  },
};
