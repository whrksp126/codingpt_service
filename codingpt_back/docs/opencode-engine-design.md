# opencode 엔진 통합 설계 (로컬 LLM의 CodingPT 네이티브화)

> 2026-12-12 작성. 상태: **구현 진행 중(1a·1b·1c·1f 완료)**. 결정 정본 = 사용자 승인(2026-12-12):
> opencode 포크+디자인 패치(업스트림 감시·재적용) · 올라마 온디맨드(번들 아님) · claude/codex 무변경 ·
> 스토어 제출은 사용자 요청 시만. 함께: `byo-pc-design.md`(릴레이 정본) · 메모리 `local_engine_direction`.

## 1. 왜 opencode인가 (검증된 사실)

로컬 LLM 경로의 현재 host는 **claude CLI**다(`local-llm.js`: `ANTHROPIC_BASE_URL` → 올라마 11435,
`--model <tag>`). 이는 올라마 0.14+가 Anthropic Messages API를 네이티브로 받아(2026-12-10 실측)
claude의 훅 7종·원격 승인·채팅·오케스트레이션이 무수정 탔기 때문. 대가:

- **claude CLI 설치가 로컬 경로의 게이트**(`agentEntry.installed = engine && claudeInstalled && models`) —
  "codingpt 하나 설치" 비전에 반함.
- **TUI 화면의 claude 브랜딩**(배너·마스코트·버전)은 config로 못 바꾸고(우리 계층 밖), 실행 바이너리를
  대체하기 전엔 영원.

opencode(sst/anomalyco, **MIT**, TS/Bun)가 후보: 올라마 프로바이더 내장(11434 자동 발견, baseURL로
11435 지정 가능) · 계정 불요 · HTTP API(세션·프롬프트·이벤트 스트림·권한 1급) · 플러그인
(`permission.hook("evaluate")`+`reply` — 원격 승인 브릿지 가능) · MIT라 **번들·패치·재배포 가능**.

### 2026-12-12 실측 (이 PC, v2.5.1)

- `npm i -g @opencode/cli` → v2.5.1. 헤드리스: `opencode run --model ollama/qwen4:latest --format json`
  → 올라마 11435 경유 qwen4 응답(`LOCAL_OK`) — **JSON 이벤트 스트림**(step_start/text/step_finish +
  tokens)이 우리 conv 어댑터가 필요한 형태. 시스템 프롬프트 ~8.4k input 토큰.
- **함정: 프로젝트 설정 파일명은 `opencode.jsonc`** — `opencode.json`은 무시됨(`Model unavailable`으로
  드러남). ours: `<dir>/opencode.jsonc`에 `{"model":"ollama/qwen4:latest","providers":{"ollama":{"settings":{"baseURL":"http://127.0.0.1:11435/v1"}}}}`.
- TUI: cpt 탭에서 `opencode` → 정상 기동·렌더(체인지로그 다이얼로그 "What's new in 2.5.1" — 브랜딩
  대상 그 자체).
- **포크 범위**( shallow clone 실측):
  - 로고 아트 = `packages/tui/src/logo.ts`의 **데이터 배열**(`logo`/`go` 블록문자 wordmark) — 컴포넌트
    (`component/logo.tsx`)는 그냥 렌더. **단일 파일·데이터만** 교체하면 우리 wordmark.
  - 이름 문자열 "opencode/OpenCode" = TUI 44 파일 — 기계적 치환.
  - 스플래시 배너(`mini/splash.ts`)도 동일 아트 사용(패치 상속).
  - **플러그인 슬롯 트리에는 로고 자리 없음**(`home.footer`·`prompt.footer`·`sidebar.*`·`session.panel`만 —
    `packages/plugin/src/tui/context.ts` SlotMap 주석 정본) → 로고 교체는 포크뿐.
- **빌드 툴체인: bun 필요**(모노레포 bun.lock). 이 PC에 미설치 — 포크 빌드 리스크의 최상위.

### 2026-12-12 배선 실측 정본 (1c에서 확정)

- **런치 형식 = `OPENCODE_CONFIG_DIR` + 전용 디렉토리의 `opencode.jsonc`**
  (`<stateDir>/local-llm/opencode/opencode.jsonc`):
  `{"model":"ollama/<태그>","providers":{"ollama":{"settings":{"baseURL":"http://127.0.0.1:11435/v1"}}}}`.
  baseURL 에 `/v1` 필수 — opencode ollama 프로바이더는 OpenAI 호환 패키지로 붙고발견 시 `/v1`·`/api` 접미사를
  벗긴다(`plugin/provider/ollama.ts`).
- **TUI(Root)에는 `--model` 플래그가 없다**(commands.ts Root = directory/continue/session/prompt +
  ServerParams + PermissionParams) → 모델은 config 의 `"model"` 키로. **헤드리스(run/mini)만 `--model`/`-m`**
  (실측 SHIP_OK: input 8450, fresh cache).
- **함정 1 — `OPENCODE_CONFIG_CONTENT`(env)는 신뢰 불가**: 죽은 baseURL(11999)로도 모델이 응답하고 프로브
  서버(11998)는 아무것도 못 받음 — env config의 baseURL이 확실히 반영되지 않음(opencode.db 캐시 의심).
  **파일 config(`OPENCODE_CONFIG_DIR`)는 확실히 반영**됨(프로브가 `HIT GET /api/tags host=…:11998` 기록).
- **함정 2 — 클라우드 폴백**: 설정한 모델을 못 찾고 `~/.local/share/opencode/auth.json`에 클라우드 키가
  있으면 **조용히 클라우드 모델로 폴백**(input 184/cache 9076 = qwen4의 ~3895/5364와 프로파일 다름).
  파일 config + 발견 실패 → 깨끗한 "Model unavailable" 에러(폴백 없음). 우리 배선은 모델 목록을 올라마에서
  읽으므로 정상 경로에선 발화하지 않는다 — **모델 삭제 + 클라우드 키 공존 시의 엣지 케이스**로만 기록.
- bun 1.4.5 설치 완료. `OPENCODE_TARGET=darwin-arm64 bun run build --skip-web-ui` →
  `packages/cli/dist/cli-darwin-arm64/bin/opencode`(224MB Mach-O arm64). npm 릴리스 = v2.5.1(@opencode/cli).

### 2026-12-12 ACP 채팅 어댑터 실측 정본 (1f에서 확정)

- **채팅은 HTTP API가 아니라 ACP(Agent Client Protocol, stdio newline-delimited JSON-RPC 2.0)** 로 붙는다.
  `conv-engine-acp.js`가 이미 opencode 어댑터(`opencode acp`)를 등록하고 있었으나 **미검증 + 로컬 config 미배선**
  상태였다. `conv.js` `ensureProc`의 로컬 모델 블록이 `OPENCODE_CONFIG_DIR`(전용 config 디렉토리) +
  `model=ollama/<태그>` 를 얹는 배선으로 메웠다(`adapter.id==='opencode'` 분기).
- **실기 검증(이 PC, qwen4:latest)**: `opencode acp` 기동 → `initialize` → `session/new` → `session/prompt`
  → thinking/text 델타 스트림 → `result ok:true`(end_turn). **로컬 ollama confirmed** — `opencode.db`의
  `session_message.data` 에 `"model":{"id":"qwen4:latest","providerID":"ollama"}`(input 8469).
- **클라우드 폴백 없음 확인**: 이 PC의 `~/.local/share/opencode/auth.json` 에 google 키가 있어도(함정 2 가능
  조건), 위 session_message 가 ollama 프로바이더를 못박는다. config 가 ollama 프로바이더+baseURL 을 명시하므로
  정상 경로에선 폴백 미발화.
- conv 회귀 64/64(기존 host 경로 무접촉). ACP 어댑터는 권한 요청(`session/request_permission`)을 `request`
  이벤트로 정규화하는 경로가 이미 있다 — 다만 실제 권한 프롬프트를 터는 플로우는 아직 실기 검증 전.
  (1d 플러그인 브릿지는 TUI 측 보강이며, 채팅 승인은 이 ACP 경로가 받는다.)

### 2026-12-12 TUI 결함 근본원인 규명 + 해결 (P0, 실측 확정)

- **★근본원인**: opencode TUI/헤드리스는 오래 떠 있는 **배경 서비스**(`opencode serve --service`,
  고정 포트 49374=0xc0de, 등록파일 `~/.local/state/opencode/service.json`)를 **재사용**한다
  (`Service.ensure` → reuse). 그 서비스는 우리 `OPENCODE_CONFIG_DIR` 없이 먼저 떠서 config 의 모델·
  프로바이더를 못 보고, TUI 는 모델 선택을 **서버 쪽** `data.location.config.list` 로 읽으므로 우리
  config 의 `"model"` 키를 영영 못 본다. ACP 는 항상 private 서버(`Standalone.start()`)라 멀쩡 —
  "TUI 만 미적용"의 정체. (실측: `ps eww` 의 배경 서비스에 `OPENCODE_CONFIG_DIR` 없음.)
- **해결 = `--standalone` 글로벌 플래그**("Run with a private server instead of the background
  service") — 임의 포트 private 서버 + env 상속 + 사용자 배경 서비스와 충돌 0. `launchLine`/`applySpawn`
  의 opencode 경로에 강제 추가(`local-llm.js`).
- **실측 검증(격리 tmux `-L cpt-verify`)**: `env OPENCODE_CONFIG_DIR=<전용디렉토리> opencode --standalone`
  → TUI 상태줄 "Build · qwen4:latest Ollama" → 프롬프트 → LOCAL_OK 52.5 tok/s → `opencode.db`
  `session_message.data` 에 `"providerID":"ollama"`(cost 0). 헤드리스 `opencode run --standalone --model
  ollama/qwen4:latest` 도 동일 확인.
- 예전에 터졌던 클라우드 폴백(gemini-3-flash-preview, $0.01)은 `auth.json` 의 google 키 때문이었고
  **그 키는 제거함(2026-12-12, 백업 `auth.json.bak.1797075894`)**.
- **제품 결정(2026-12-12 사용자 확정)**:
  ① 로컬 모델 = **opencode 독자 환경**(TUI + 채팅 ACP) — claude/codex/gemini 환경에 기생하지 않는다.
  ② **채팅 전환 규율** — 세션 내 타 회사 전환 금지, 같은 회사 내부 모델만 전환(claude: opus/sonnet/haiku/fable 등).
     회사 교체는 새 대화.
  ③ **회사별 설정은 채팅에서** — 내부 모델 목록 · 추론 강도(effort) · 작업 권한/자동 모드.
  ④ **로컬 모델 자동 모드** — 기본 완전 자동, 위험·중요 작업만 사용자 승인 요청(= 1d 브릿지).

### 2026-12-12 구현 정본 (P1 엔진 게이트 · P2 전환 규율 · P3 자동 모드)

- **P1 엔진 게이트** — `~/.codingpt/local-llm.json` 의 `engine` 키(`'claude'` 기본 · `'opencode'`).
  `task.llm.config {engine}` 로 전환, 설정 › 로컬 AI 에 셀렉트. `resolveAgent` 는 `engine==='opencode'`
  + opencode 바이너리 발견 시에만 opencode(없으면 claude 폴백). **실행 중 데몬이 구버전이면 이 키를
  무시한다**(PC앱 업데이트 전엔 행동 변화 0 — 의도된 순서).
- **P2 전환 규율** — agent 는 대화 생성 시 고정(`conv.set` 에 agent 변경 경로 없음 — 반내장). 구멍은
  **로컬↔클라우드 모델 교차** → `conv.set` model 가드가 `BAD_REQUEST`("다른 회사(엔진)와의 전환…새 대화")
  로 차단. 로컬↔로컬(같은 엔진 내부 태그 전환)은 허용. caps: opencode 는 picker 미노출(엔진 호스트),
  `local` 엔트리가 `runAs`(claude|opencode) + 엔진별 `modes`(opencode=['auto','default'])·efforts
  (opencode 제외) 싣음. PC `conv-view.js` `_agentId` 와 모바일 `ConvBody.tsx` tAgent 는 `local.runAs`
  로 매핑 일반화(구 데몬=필드 없음='claude').
- **P3 자동 모드(1d)** — opencode 플러그인 `packages/runner-core/opencode-plugin/cpt-approval.js`:
  `permission.hook("evaluate")` 가 `event.effect` 를 변경. 정책 파일 `<configDir>/cpt-policy.json`
  (`{auto, danger:[정규식], sock}`) — `writeOpencodeConfig` 가 플러그인+정책을 config 디렉토리에 동봉.
  - **분류**: shell/resources[0](명령 원문)·edit/write/resources[0](경로) 만 대조(`TARGETED`), 내장
    기본 `DEFAULT_DANGER` 14종(rm -rf·sudo·git push·reset --hard·clean -f·파이프 쉘 실행·deploy·
    mkfs/dd·.env·credentials·.ssh/.aws/.kube·id_rsa·*.pem/.key/.p12/.pfx·auth.json). 사용자는
    `task.llm.config {opencode:{danger}}` 로 덮어쓰기(null=기본, ≤40개·각 ≤200자·정규식 검증).
  - **동작**: 자동 off → 플러그인 무개입(평소 흐름). 자동 on + 비위험 → `allow`. 위험 → TUI 는
    cpt.sock `approval.request` 로 데몬 승인 인박스(=폰/PC 카드)에 블로킹 요청, ACP(채팅)는 플러그인
    무작용 — ACP request 경로가 받음. 소켓 실패/미응답/오류 = 전부 defer(ask) — **절대 allow 을 만들지
    않는다**(fail-closed). 스레드 mode → env `CPT_OPENCODE_AUTO`(auto=1/default=0) 로 런타임 토글,
    env 가 정책 파일보다 우선.
  - `conv.create` agent 'local' + opencode 엔진 + mode 미지정 → `mode:'auto'` 기본(사용자 결정 ④).
- **★실동작 검증 중 잡힌 함정 2종(2026-12-12, 격리 tmux + 가짜 승인 데몬 실측)**:
  ① **훅 이름은 `'evaluate'` 고정 키** — `ctx.permission.hook(name)` 은 `permission.<name>` 로 등록되는데
     본체는 `permission.evaluate` 로만 발화한다. 임의 이름('codingpt')은 등록은 되고 **영영 안 불림**
     (무음 실패 — 트레이스 없인 안 보임).
  ② **shell 호출의 resources 는 명령 여러 개일 수 있다** — 모델이 `["ls -la x", "rm -rf y", "echo z"]`
     로 묶어 보낸다. `resources[0]` 만 대조하면 앞의 무해한 명령이 위험한 형제를 **통과시켜 실행**한다
     (실측: rm -rf가 승인 없이 돌 버그). **전체 resources 대조**로 수정 — 어떤 조각에 걸리든 위험.
     승인 카드의 toolInput.command 도 전체 조립본(조각만 보고 승인하면 나머지가 새는 구멍).
- **검증 결과(격리 환경, 가짜 승인 데몬)**: 비위험 shell 무질문 자동 허용 / 위험(rm -rf, 다중 조각) →
  sock 승인 요청 → deny 준수(파일 보존, 우회 안 함)·allow 실행 / `opencode.db` providerID ollama·cost 0 /
  ACP 채팅(turn 완료 8.1s, ollama). 단위: local-llm 19/19 · conv 67/67.
- **★엔진 스와치 직후 적출된 함정(2026-12-12, 사용자 실기에서 노출)**: 데몬 최소 env 에서
  **로그인 셸 probe 의 PATH 에 nvm 이 안 온다**(nvm 은 대화형 rc/상속 PATH 에만 로드 — `zsh -lc`
  성공해도 공백) → `resolveBinSync('opencode')` 영구 null → 엔진 게이트가 클라우드 호스트로 폴백
  (사용자 화면은 여전히 터미널 클라우드 TUI·채팅 클라우드 모드). 수습 2종:
  ① 제품: `agents.js` `nodeManagerDirs()` — `~/.nvm/versions/node/*/bin`(최신순)·volta·pnpm 전역을
     고정 목록에 합침(0.1.452). ② 이 PC 즉시: `~/.local/bin/opencode` 심링크(실행 중 데몬도 즉시 인식 —
     `~/.local/bin` 은 원래 고정 목록). 실기 검증: 실제 CodingPT 터미널에서 opencode TUI
     "Build · qwen4:latest Ollama" 기동 확인(플러그인+정책 동봉 config 디렉토리와 함께).

### 2026-12-12 후속 4건 (P0~P3 뒤, PC 0.1.453)

- **TUI changelog 다이얼로그 끄기** — `writeOpencodeConfig` 가 config 디렉토리에 `cli.json`
  (`{"highlights": false}`) 을 동봉한다.
  - **★함정: 파일은 `cli.json` 이다 `opencode.jsonc` 가 아니다**(격리 tmux 실측+소스, v2.5.1):
    `opencode.jsonc` 는 코어 config(서버 쪽 모델·프로바이더)이고 normalize 가 알 수 없는 키를
    조용히 버린다. TUI 의 자체 config 는 `<configDir>/cli.json` 을 따로 읽는다
    (`packages/cli/src/config` — Info = TUI 스키마: highlights·animations·mouse·cursor·tabs 등).
    다이얼로그 게이트(`config.data.highlights === false`, `packages/tui/src/app.tsx`)가 보는 값은
    cli.json 의 것 — opencode.jsonc 에 넣으면 영영 안 닿는다(실측: 다이얼로그 그대로).
  - 실측: 대조군(cli.json 없음, fresh HOME+히스토리) → "What's new in 2.5.1" 다이얼로그 재현 →
    수정본(제품 실제 출력) → 동일 조건 다이얼로그 없음. 게이트 소스: `decide/claim`
    (`packages/tui/src/util/highlights.ts`) — 버전 업데이트 후 1회, stable 버전만.
- **채팅 새 대화 잔존 모드 리셋(클라이언트)** — `MODE_KEY`(cpt.conv.mode.v1)에 claude 시대에 고른
  모드(acceptEdits 등)가 남고, `convModeChoices` 는 "현재 모드가 목록에 없어도 남긴다" 라서 로컬의
  [auto,default] 목록에서도 옛 모드가 알약에 찍힌다(증상: 새 채팅에 "파일 수정은 자동 허용").
  수습: `conv-view.js` `_reconcileNewChat()` — **새 대화(!threadId)에서만** 고른 에이전트의 caps
  modes 에 현재 `_newMode` 가 없으면 기본 모드로 리셋(local+runAs=opencode → 'auto', 그 외/클라우드
  → 'default'). 호출 지점: caps 도착(`_loadCaps`)·에이전트 픽 뒤. **localStorage 는 건드리지 않는다**
  (에이전트별 "마지막 선택" 보존 — 클라우드 대화로 가면 옛 모드가 되살아나는 것이 옳다). 기존
  대화(threadId)의 모드(데몬 세팅)는 무접촉. 검증: 실코드 import 하네스 15/15.
- **로컬 모델 사전 선택(클라이언트)** — 새 대화에서 모델 미선택 → 알약 "기본 모델" 폴백
  (`_syncHead`). 수습: 에이전트가 local 이고 `_newModel` 이 비어 있으면 caps `local.defaultModel`
  을 미리 채운다(픽 라벨 "Qwen4 35B-A3B" 로 뜨고 conv.create 에 실려감 — 데몬이 받아 둔 첫 모델과
  같은 값). local 이 아니면 현행 유지.
- **★TUI footer 상태 줄 — v2.5.1 에서는 플러그인으로 불가(실측+소스), TUI 는 평소대로 무noop**:
  - 슬롯 API 는 존재한다: `<configDir>/plugins/<name>/tui.js`(디렉토리만 발견 — `plugin`/`plugins`
    양쪽, TUI 쪽은 `plugins/` 만. TUI 전용 디렉토리는 서버가 조용히 스킵) → `ctx.ui.slot({append:
    'home.footer'|'prompt.footer', render})`. 실측: 플러그인 로드·setup 실행(ctx 에 `ui.slot`·
    `keymap` 확인).
  - **그러나 render 는 Solid JSX 여야 한다** — 평문 문자열은 `PluginOutput` 이 거부("rendered bare
    text; wrap it in <text>") → 크래시 토스트(실측: "cpt-status crashed in slot home.footer").
    호스트가 플러그인에게 주는 모듈은 `effect`·`@opencode/plugin` 뿐이라 `@opentui/solid`·`solid-js`·
    `@opentui/core` import 는 전부 실패(실측: "Cannot find package") → 평문 JS 플러그인은 슬롯에
    그릴 수 없다. 상태 줄은 포크(1g)나 업스트림 수정 전까지 불가.
  - **"플러그인 API 에 키바인딩 등록 없음" 은 전제가 틀렸다** — v2.5.1 TUI context 에 `ctx.keymap.layer()`
    가 있다(실측: ctx keys 에 `keymap`). 다만 키맵으로도 상태 가시화는 불가(같은 render 제약)라
    **조정은 채팅 pane·설정 › 로컬 AI 에 남긴다**(제품 결정 ③ 불변).
  - 추론 강도: opencode 의 variant(ctrl+t)는 ollama 모델에 목록이 없어 조정 불가 — effort 는
    채팅·설정에만 둔다(일관됨).
- **검증 규율 메모**: 작업 2·3 의 `npm run dev` 실동작 확인은 **prod 앱 실행 중에는 불가** — dev
  사이드카 데몬이 기동하며 `killStrayDaemons()` 가 기기의 모든 데몬(prod 번들 데몬 포함)을
  SIGTERM 한다(단일 인스턴스 함정 — 작업 세션도 함께 죽는다). 그래서 실코드 import 하네스(15/15)로
  대신 검증했고, 앱 업데이트 후 실물 확인이 남는다.

### 2026-12-13 표면 정리 라운드 (PC 0.1.454)

- **사이드바 인식** — opencode 는 훅이 없어 데몬이 에이전트로 못 잡았다. 플러그인(`cpt-approval.js`)이 `ctx.event.subscribe()`
  로 `session.execution.started/succeeded/failed/interrupted`·`permission.asked/replied` 를 받아 cpt.sock `hook.event`
  (agent:'opencode', localModel=태그)로 자기보고 → agent-state 가 working/idle/permission·알림·brand(qwen) 처리. TUI 한정
  (`CPT_TSESSION` 있을 때, ACP 채팅은 conv 엔진이 상태를 안다). 런치 줄에 `CPT_LOCAL_MODEL` 추가.
- **TUI 위험 작업 승인** — 전엔 플러그인이 인박스에서 블로킹해 TUI 에 아무것도 안 떴다. 이제 효과를 건드리지 않아
  opencode 가 TUI 다이얼로그로 직접 묻고, 알림은 `permission.asked` 보고가 맡는다. 채팅(ACP)은 기존 request 경로.
- **TUI 상단 세션 탭 끄기** — `cli.json` `{"tabs":{"mode":"off"}}`(실측: on 이면 상단에 제목+`+` 탭 바, off 면 없음). 탭은 CodingPT pane 탭이 맡는다.
- **TUI 로고** — 포크 없이 해결: 바이너리의 워드마크 문자열은 **UTF-16LE 리터럴**(7행 각 1건)이라 같은 길이로 바꿔치기하면
  오프셋이 유지된다. `local-llm.js brandedOpencode()` 가 `~/.codingpt/local-llm/bin/opencode-cpt-<size>-<mtime>` 사본을
  만들고(macOS ad-hoc 재서명) 런치에 쓴다. 리터럴이 없거나 모호하면(업스트림 변경) 원본 사용. 업그레이드 시 자동 재생성.
- **사용량(설정)** — `usage-worker.js`: claude 기록 중 비-Anthropic 모델은 agent `local` 로 분리, opencode.db(sqlite3 CLI,
  providerID ollama)도 합산, 비용 0. PC 화면은 모델 브랜드 로고(qwen 등)와 실제 모델명으로 표시.
- **회사 경계** — conv.set 가드: claude 대화는 Anthropic 모델만, codex 대화는 claude 계열 불가. PC `modelList` 는 에이전트가
  caps 에 있으면 그 목록만(공용 caps.models 폴백 제거).
- **미해결** — 모바일 앱(codingpt_app) 반영·TUI footer 상태 줄(플러그인 JSX 제약)·스토어 제출(사용자 요청 시).

## 2. 통합 아키텍처 (승인된 방향)

```
[에이전트 선택]  claude / codex / gemini  →  현행 유지(사용자 PC의 본인 CLI·본인 계정)
                local(로컬 모델)          →  opencode host(신규)
[로컬 실행]      올라마(설치분, 없으면 온디맨드 다운로드) + opencode(패치 번들)
[표면]           탭·라벨·카드·보관함 = 우리 에셋(brand 사다리, 엔진 무관 — 0단계 완료)
                 터미널 안 = opencode TUI(패치 후우리 브랜딩)
                 채팅 pane  = 우리 픽셀(opencode ACP 어댑터)
```

- `resolveAgent('local', model)` → 이제 `{agent:'opencode', model}`로 라우팅(현재 `claude + local:<tag>`).
  터미널·채팅·작업·오케스트레이션·자동화·봇 전부 이 한 함수를 지난다(local-llm.js 주석 정본) — 라우팅만
  바꾸면 모든 진입점이 따라온다.
- 실행 신정은 opencode. **brand/model/modelName 와이어는 그대로**(로컬 모델 정체성은 엔진과 무관 —
  올라마 태그가 정본). `brandOfRawModel` 등 브랜드 로직 재사용.
- claude 클라우드 경로는 **무접촉**.

## 3. 마일스톤

| # | 산출물 | 상태 |
|---|---|---|
| 0 | 표면 아이덴티티 마감(보관함 로고) — PC 0.1.450 | **완료+실기 검증** |
| 1a | 엔진 실측(헤드리스·TUI·포크 범위·툴체인) | **완료(위 §1)** |
| 1b | **bun 빌드 리스크 제거**: 소스에서 패치 안 한 opencode 빌드 → 실행 확인 | **완료(2026-12-12)** |
| 1c | 데몬 라우팅: `resolveAgent` → opencode,launch 배선(provider config 생성·구동) | **완료(2026-12-12)** |
| 1d | 승인 브릿지: opencode 플러그인(`permission.hook`) ↔ 데몬 승인 인박스 ↔ 폰 | **완료(2026-12-12)** — `opencode-plugin/cpt-approval.js` + `cpt-policy.json`(자동 모드·위험 기준) |
| 1e | 터미널: 로컬 = opencode TUI in tmux(`--standalone` — P0 근본원인 해결) | **완료(2026-12-12)** —cpt-verify 실측(providerID ollama) |
| 1f | 채팅 어댑터: conv 엔진 ← opencode **ACP**(stdio JSON-RPC — 세션·프롬프트·이벤트·권한) | **완료(2026-12-12)** — `conv-engine-acp` 에 이미 있던 opencode 어댑터 + `conv.js` 배선, 실기 검증 |
| 1g | 포크+패치+번들: logo.ts wordmark 교체·이름 치환·PC앱 사이드카 번들·업스트림 감시 스크립트 | 1b~1e 검증 후 |
| 2 | 제미나이 채팅 어댑터(CLI 최근 갱신 확인부터) | 1 후 |

> 순서 근거: 1b(빌드)가 최상위 리스크라 가장 먼저 제거. 1c~1e가 "터미널=우리 것"을 열고, 1f가 채팅을
> 연다. 1g(포크 번들)는 브랜딩의 마지막 조각 — 엔진 통합이 돈 뒤에도 나중에 붙일 수 있고, 반대로 1g가
> 늦어도 엔진 통합은 유효하다.
>
> **엔진 전환은 config 게이트**(`<stateDir>/local-llm.json`의 `engine` 키, 기본 `'claude'`). 1c의
> `resolveAgent`는 `engine==='opencode'` + opencode 바이너리 발견 시에만 `'opencode'`를 돌려준다.
> 게이트의 옛 이유 — "채팅은 `adapterOf('opencode')`가 없어 깨진다" — 는 **해소**됨: `conv-engine-acp`의
> opencode 어댑터가 이미 등록돼 있고(`allAdapters`에 병합), 1f에서 채팅 배선을 실기 검증했다.
> P0(TUI 모델 미적용)도 `--standalone`으로 해결·실측 완료 — 게이트 넘길 전제조건 충족.
> **단 `engine` 키는 터미널·채팅·작업·오케스트레이션 전부의 스위치**라 구 데몬(엔진 키 무시)과 공존
>해도 안전 — PC앱 업데이트 후 반영된다. 기본값 claude = 행동 변화 0.

## 4. 리스크

- **bun 빌드**(1b): 모노레포 빌드 실패/장시간 → 대안: (i) 공식 릴리스 바이너리 + 런타임 오버라이드
  (슬롯 부재로 로고는 불가 — 실패 확정), (ii) 포크 동결(업스트림 픽스 못 받음 — 사용자 감수 범위 밖).
  → 1b에서 빌드가 되면 리스크 해소, 안 되면 그 시점에 재의결.
- **API experimental 표기**: 버전 pin + 어댑터를 opencode 의존 경계 뒤에 격리(Upstream 변해도 우리
  conv 엔진은 불변).
- **올라마 온디맨드 다운로드**(1g 후순위): 첫 사용 시 모델 pull(수 GB~수십 GB) — 진행 상태 표면 필요.
## 2026-12-13 추론 강도·외부 API 연결·표면 정리 (PC 0.1.459)

- **추론 강도**: opencode 모델 설정의 `variants`(id: off/low/medium/high, body `reasoning_effort`)와 모델 기본 `body` 로 준다. 2026-12-13 가짜 서버 실측 — 모델 `body` 와 `#variant` 둘 다 요청 본문에 그대로 실린다. ⚠ variant id 를 `none` 으로 두면 opencode 가 그걸 기본으로 골라 모델 기본 강도를 덮는다 → 끔은 `off`(전송 값은 `none`). 채팅은 스레드 `effort` 별 config 디렉토리(`opencode-<effort>`)로 띄우고, 바꾸면 쉬는 프로세스를 내려 다음 글에서 이어서 다시 띄운다(턴 중이면 다음 시작부터). TUI 는 variants 를 ctrl+t 로 순환.
- **외부 API 연결**: `local-llm.json` 의 `connections[{id,name,baseURL,apiKey,models}]`(0600). 내부 모델 id = `local:x-<연결id>/<모델>`(TAG_RE 통과 위해 모델 id 는 소문자). opencode config 에 `providers.<id>`(`@ai-sdk/openai-compatible`, settings.baseURL/apiKey)로 쓴다. 키는 status·RPC 응답에 절대 싣지 않는다(`hasKey` 만). Cpt(opencode) 엔진일 때만 모델 목록에 나온다. 사용량은 연결 id 프로바이더 행도 센다.
- **새 pane 주황 링**: OSC 9;4(진행 표시)와 시작 6초 안의 벨을 알림으로 보지 않는다.
- **우측 상단 버튼**: 터미널의 채팅 전환 버튼·채팅의 ⋯ 제거 — 각각 영역 우클릭 메뉴로 일원화.

## 2026-12-13 채팅 질문(question 도구)·한자 완화 (PC 0.1.460)

- **question 도구**: ACP 클라이언트가 `clientCapabilities.elicitation.form` 을 선언해야 opencode 가 질문을 보낸다. 선언이 없으면 opencode 가 "이 클라이언트에서는 보여줄 수 없다"며 모델에게 되돌린다(채팅에서 질문이 사라진 원인). `elicitation/create`(mode form, requestedSchema.properties: oneOf/anyOf 선택지 + `<key>_custom`) → AskUserQuestion 질문 카드 → `{action:'accept', content}` 로 답. 실 opencode+Qwen4 로 요청 도착·답 반영 확인. TUI 는 플러그인이 `form.created/replied/cancelled` 를 훅(permission/prompt)으로 올려 사이드바·알림.
- **한자·중문 섞임(Qwen4)**: 완전한 해법은 못 찾음. 측정(한국어 질문 10개): 기본 17자, temperature 0.1/0.3/0.5 → 14/13/27, presence_penalty 무효, "한자 쓰지 마(예시 포함)" 지시는 35자로 악화(금지어가 그 글자를 점화), 금지 대상 없이 "한글과 영어만" 지시 + 0.3 → 10. 적용: Ollama 모델에 temperature 0.3 + 짧은 언어 지시(`cpt-lang.md`). 토큰 단위 금지(logit_bias)는 Ollama 에 없다.
