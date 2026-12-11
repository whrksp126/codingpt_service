# opencode 엔진 통합 설계 (로컬 LLM의 CodingPT 네이티브화)

> 2026-12-12 작성. 상태: **조사+설계 완료, 구현 착수 전**. 결정 정본 = 사용자 승인(2026-12-12):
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

opencode(sst/anomalyco, **MIT**, TS/Bun)가 후보: 올라마 프로바이더 내장(11434 자동発見, baseURL로
11435 지정 가능) · 계정 불요 · HTTP API(세션·프롬프트·이벤트 스트림·권한 1급) · 플러그인
(`permission.hook("evaluate")`+`reply` — 원격 승인 브릿지 가능) · MIT라 **번들·패치·재배포 가능**.

### 2026-12-12 실측 (이 PC, v2.5.1)

- `npm i -g @opencode/cli` → v2.5.1. 헤드리스: `opencode run --model ollama/qwen4:latest --format json`
  → 올라마 11435 경유 qwen4 응답(`LOCAL_OK`) — **JSON 이벤트 스트림**(step_start/text/step_finish +
  tokens)이 우리 conv 어댑터가需要的 형태. 시스템 프롬프트 ~8.4k input 토큰.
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

## 2. 통합 아키텍처 (승인된 방향)

```
[에이전트 선택]  claude / codex / gemini  →  현행 유지(사용자 PC의 본인 CLI·본인 계정)
                local(로컬 모델)          →  opencode host(신규)
[로컬 실행]      올라마(설치분, 없으면 온디맨드 다운로드) + opencode(패치 번들)
[표면]           탭·라벨·카드·보관함 = 우리 에셋(brand 사다리, 엔진 무관 — 0단계 완료)
                 터미널 안 = opencode TUI(패치 후우리 브랜딩)
                 채팅 pane  = 우리 픽셀(opencode HTTP API 어댑터)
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
| 1b | **bun 빌드 리스크 제거**: 소스에서 패치 안 한 opencode 빌드 → 실행 확인 | 다음 |
| 1c | 데몬 라우팅: `resolveAgent` → opencode,launch 배선(provider config 생성·구동) | 1b 후 |
| 1d | 승인 브릿지: opencode 플러그인(`permission.hook`) ↔ 데몬 승인 인박스 ↔ 폰 | 1c 후 |
| 1e | 터미널: 로컬 = opencode TUI in tmux(패치 aplicado 후우리 브랜딩) | 1d 후 |
| 1f | 채팅 어댑터: conv 엔진 ← opencode HTTP API(세션·프롬프트·이벤트·권한) | 1d 후(1e와 병행 가능) |
| 1g | 포크+패치+번들: logo.ts wordmark 교체·이름 치환·PC앱 사이드카 번들·업스트림 감시 스크립트 | 1b~1e 검증 후 |
| 2 | 제미나이 채팅 어댑터(CLI 최근 갱신 확인부터) | 1 후 |

> 순서 근거: 1b(빌드)가 최상위 리스크라 가장 먼저 제거. 1c~1e가 "터미널=우리 것"을 열고, 1f가 채팅을
> 연다. 1g(포크 번들)는 브랜딩의 마지막 조각 — 엔진 통합이 돈 뒤에도 나중에 붙일 수 있고,反过来 1g가
> 늦어도 엔진 통합은 유효하다.

## 4. 리스크

- **bun 빌드**(1b): 모노레포 빌드 실패/장시간 → 대안: (i) 공식 릴리스 바이너리 + 런타임 오버라이드
  (슬롯 부재로 로고는 불가 — 실패 확정), (ii) 포크 동결(업스트림 픽스 못 받음 — 사용자 감수 범위 밖).
  → 1b에서 빌드가 되면 리스크 해소, 안 되면 그 시점에 재의결.
- **API experimental 표기**: 버전 pin + 어댑터를 opencode 의존 경계后面에 격리(Upstream 변해도 우리
  conv 엔진은 불변).
- **올라마 온디맨드 다운로드**(1g 후순위): 첫 사용 시 모델 pull(수 GB~수十 GB) — 진행 상태 표면 필요.