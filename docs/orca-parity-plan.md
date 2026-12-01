# CodingPT × Orca 동등화 작업 계획

목표: Orca 의 기능·구조·사용 흐름·배치·상호작용을 소스 기준으로 CodingPT(PC·폰)에 갖추고, 그 위에 우리 차별점을 얹는다.
**색·글꼴만 우리 것**(현재 테마 토큰), 나머지 디자인은 Orca 를 따른다. 우리에게 이미 있는 기능도 Orca 와 대조해 더 나은 쪽으로 고친다.

## 1. 자료
- Orca 소스: `~/other/project/_ref/orca` (MIT, 8ea596dc). `O:`=`src/renderer/src/components/` · `M:`=`src/main/` · `Mo:`=`mobile/src/`
- 디자인 규칙: Orca `docs/STYLEGUIDE.md` · `docs/styleguide/` 를 먼저 읽는다.
- 우리: `P:`=`codingpt_pc/src/js/` · `D:`=`codingpt_daemon/packages/runner-core/` · `B:`=`codingpt_back/` · `A:`=`codingpt_app/src/`
- 아래 격차는 기능 목록·폴더 구조·코드 검색으로 잡았다. 파일 정독은 각 항목 첫 단계에서 한다. **표와 실제가 다르면 실제를 믿고 표를 고친다.**
- Orca 코드·에셋을 가져오면 MIT 고지를 남긴다. Orca 이름·로고는 쓰지 않는다.

## 2. 진행 방식
1. **묶음 하나 = 새 채팅 하나.** 긴 대화는 매 호출이 비싸다. 묶음이 끝나면 이 문서의 체크와 다음 묶음에 필요한 사실만 적고 닫는다.
2. 항목 순서: Orca 정독(화면 구조·상태·키보드·빈/오류 상태·수치) → 우리 코드 대조 → 지시서 → 구현 → diff 검토 → 사용자용 테스트 순서.
3. 모델
   - **메인(Opus)**: 설계, 데몬 프로토콜·상태 동기화·동시성·보안·마이그레이션, 원인 불명 버그, 최종 diff 검토.
   - **Sonnet 서브에이전트**: Orca 폴더 정독 요약(Explore), 지시서가 완성된 화면 구현, PC→폰 이식, 설정 폼, i18n, 테스트 작성.
   - 서브에이전트는 시작 비용이 있다. **대략 150줄 이하 수정이나 이미 메인이 읽은 파일은 메인이 직접** 한다. 병렬은 서로 다른 파일을 만질 때만 최대 2개. 보고는 200단어 이내.
   - Sonnet 결과가 한 번 틀리면 다시 시키지 말고 메인이 고친다(왕복이 더 비싸다).
4. 검증: 묶음 끝에 한 번 — PC `test/parse-esm.mjs`·`contract.mjs`, 앱 `tsc`·`jest`, 바뀐 데몬/백 테스트. 화면·실기 테스트는 **모든 묶음이 끝난 뒤 사용자가 한꺼번에** 한다(2026-11-30 결정). 묶음마다 `docs/orca-parity-tests.md` 에 "무엇을 누르면 무엇이 보여야 하는지" 를 순서대로 더한다.
5. 안정성 규칙: 상태 정본은 데몬. 새 RPC 는 구 데몬·구 앱이 모를 때의 동작을 정한다. 사용자 파일·git 을 지우는 동작은 확인을 거친다. PC·폰을 같은 묶음에서 끝낸다.
6. 데몬을 따로 하나 더 띄우지 않는다: 같은 자리(소켓·기기 등록)를 두고 PC 앱의 데몬과 서로 종료시켜, 돌고 있는 모든 터미널·에이전트 연결이 끊긴다. 데몬 검증은 `node --test` 로 한다.
7. **묶음이 끝나면 바로 배포한다**(2026-11-30 사용자 결정 — 이 작업에 한해 매번 다시 묻지 않는다): 커밋·푸시 → `./deploy.sh prod` + `verify-deploy.sh` → PC 릴리스 발행(설치는 사용자가 업데이트 버튼) → 앱 버전을 올린 릴리스 APK 를 유선 연결된 폰에 설치. 사용자에게 `npm run dev` 같은 실행을 시키지 않는다. **스토어 제출은 요청할 때만.**

## 3. 없는 것 · 크게 부족한 것
크기: S 반나절 · M 하루 · L 여러 날

| # | 기능 | 지금 → 목표 | Orca | 우리 | 크기 |
|---|---|---|---|---|---|
| 12 | 이슈 연동 | (로컬+GitHub+Linear 는 D 에서 끝) GitLab·Jira, Linear 새 이슈 만들기·프로젝트·커스텀 뷰 | O:task-page, M:linear, M:gitlab, M:jira | D:issues.js | M×3 |

## 4. 이미 있지만 Orca 기준으로 다듬을 것

| # | 영역 | 볼 것 | Orca | 우리 |
|---|---|---|---|---|
| 37 | **폰 나머지** | (홈·호스트 화면·검색 이동은 A, 세션 머리·탭 메뉴는 C, 새 작업은 D 에서 끝) 설정(F)을 Orca 폰 구조로. 폰 사이드바(드로어)는 아직 "PC 를 먼저 고르는" 옛 구조. 폰에서 전체 워크스페이스를 여는 우리 강점은 유지 | Mo:home, host-screen, session, new-workspace, settings, mobile/app | A: 전체 |

## 5. 플러그인 설계 방향
Orca 공개 카탈로그(github `stablyai/orca-plugins`, `orca-plugin.json` 44개)를 그대로 설치하는 것이 목표.
- 매니페스트 v2 는 실행 권한이 4단계다. **안전한 것부터 연다**:
  1. `data`·`declarative` — 앱/터미널/아이콘 테마, 글꼴, 문법 강조, 언어 팩, 단축키, 새 파일
  2. `sandboxed-ui` — 격리된 iframe 패널·커스텀 에디터(우리 쪽 host API 어댑터)
  3. `trusted-worker` — Node worker(명령·이벤트·훅·상태바). 별도 프로세스 + 권한 동의
- 먼저 할 일: 44개를 종류별로 세어 1단계만으로 몇 개가 되는지, `engines.orca` 를 어느 버전으로 맞출지 확인.
- 카탈로그 저장소에 라이선스 표기가 없다(GitHub 조회 기준). 플러그인마다 `license` 를 확인하고, 우리 서버에 복제하지 않고 사용자가 원본에서 내려받게 한다.
- 무결성 해시·설치 동의·권한 철회·차단 목록을 2단계 전에 갖춘다(M:plugins 의 audit/approval/integrity 참고).
- Orca 전용 기능을 부르는 플러그인은 "지원 안 됨"으로 명확히 표시한다.

## 6. 에디터 (결정: PC=Monaco, 폰=CodeMirror)
Orca 는 Monaco(0.55). 우리는 PC·폰 모두 CodeMirror 5(구세대). Monaco 는 모바일 웹을 공식 지원하지 않아 폰은 CodeMirror 로 간다.
1. **시험본 먼저(통과해야 교체 착수)** — Tauri WebKit 에서 한글 조합(자모 유실·중복·방향키 유령 문자), ⌘Z·⌘X/C/V, 큰 파일(5MB·5만 줄), 테마 전환, 앱 시작 시간·메모리 증가. 에이전트가 시험 화면과 점검 순서를 만들고 사용자가 확인한다. 실패 시 **PC 도 CodeMirror 6**.
2. Monaco 는 파일을 처음 열 때만 불러온다(첫 화면에 싣지 않는다). 필요한 언어만 묶고 워커는 앱 안에 포함한다(외부 CDN 금지).
3. 교체 단위: 편집기 어댑터 하나(`열기·저장·커서·선택·찾기·읽기 전용·diff`)를 두고 P:ide.js 가 그 뒤만 본다 → 편집 → diff/리뷰(P:review-view.js) → blame·git 그래프 → 문법·테마 플러그인.
4. 지켜야 할 기존 동작: 탭·미저장 표시·자동 저장, 다른 기기 동시 편집 반영, `cpt ide` 명령, 파일 드롭, 줄 댓글, 종료 시 미저장 확인.
5. 어댑터 뒤에 옛 편집기를 한 릴리스 동안 남겨 되돌릴 수 있게 하고, 이상 없으면 다음 릴리스에서 지운다.
6. 폰은 CodeMirror 5 → 6 으로 올린다(번들은 앱에 포함). PC 와 테마 토큰·단축 동작을 맞춘다.

## 7. 묶음과 순서
- [x] **A 탐색·껍데기** 1, 23, 24, 34, 37(폰 홈·호스트 화면) — 2026-11-30 코드·자동 테스트·배포까지(화면 확인은 끝에 한꺼번에, §8)
- [x] **B Git·리뷰** 2, 3, 4, 27 — 2026-11-30 코드·자동 테스트·배포까지(§8)
- [x] **C 채팅** 25, 5, 6, 37(폰 세션) — 2026-12-01 코드·자동 테스트·배포까지(§8)
- [x] **D 일 시작** 7, 15, 30, 12(Linear), 37(폰 새 작업) — 2026-12-01 코드·자동 테스트·배포까지(§8). GitLab·Jira 는 표 12 에 남음
- [x] **E 자동화·Computer Use** 8, 9 — 2026-12-01 코드·자동 테스트·배포까지(§8). 보안 설계 = `codingpt_daemon/docs/automation-computer-design.md`
- [x] **F 설정·계정·정리** 32, 33, 13, 17, 14 — 2026-12-01 코드·자동 테스트·배포까지(§8)
- [x] **G 에디터·플러그인** 11, 35, 10 — 2026-12-01 코드·자동 테스트·배포까지(§8). 보안 설계 = `codingpt_daemon/docs/plugin-design.md`
- [x] **H 표면 다듬기** 26, 28, 29, 31, 36, 16, 18, 19 — 2026-12-01 코드·자동 테스트·배포까지(§8)
- [x] **I 확장** 22, 21, 20 — 2026-12-02 코드·자동 테스트·배포까지(§8). 마지막 묶음 — 이제 실기 테스트

묶음이 크면 앞 항목부터 끝내고 나눠 닫는다. 끝낸 항목은 표에서 지우고 묶음에 체크한다.

## 8. 끝난 묶음 기록 (다음 묶음에 필요한 사실만)
### A (2026-11-30)
- 어디든 이동: 판정 `P:palette-jump.js` = `A:palette/jump.ts`(대조 `test/palette-jump.mjs`), 화면 `P:palette.js` · `A:workspace/{PaletteSheet,jump/JumpHost}.tsx`. 항목 종류를 더할 때는 `querySections` 의 kind 목록과 양쪽 화면의 섹션 이름(text/palette)을 같이 고친다. 최근 기록 = `P:visits.js` · `A:workspace/jump/visits.ts`(기기별, 열쇠 `wsId|t:번호 / c:대화 / p:탭`).
- 목록 보기(정렬·필터·카드): `P:sidebar-view.js` = `A:workspace/home/wsView.ts`(대조 `test/sidebar-view.mjs`). 사이드바는 **행마다 그 워크스페이스의 PC(hostOf)** 로 조회한다 — 고른 PC 로 조회하면 다른 PC 의 같은 경로에 엉뚱한 에이전트가 붙었다.
- 탭: `P:tab-extra.js`(이름·색·고정은 이 PC 설정, 닫은 탭은 메모리). 터미널 탭은 닫으면 끝나므로 다시 열기 대상이 아니다.
- 상태바: 접힘은 `status-bar.js fit()` 이 재서 정한다(판정 `status-density.js`). 색 기준 60/80%.
- 다른 묶음으로 넘긴 것: 메모리·세션 자원(17) · SSH 칸(20) · 계정 전환(13) · 상태별 묶기/보드(30) · 작업공간 재우기·여러 개 선택·부모자식(7·17) · 폰 탭 메뉴/빈 칸(37 세션, C) · Finder 열기(open_path 가 파일만 허용).
- 새 문구는 한국어만 있다(다른 6개 언어는 한국어로 보인다) — 번역은 릴리스 전에 한 번에.
- 이 묶음과 무관하게 예전부터 실패하는 PC 테스트: `emulator-crossimpl`(23)·`surface-sync`(1) — 에이전트 PC(VM) 제거 뒤 남은 검사. `npm test` 가 여기서 멈추므로 파일별로 돌려야 나머지가 보인다.
### B (2026-11-30)
- 데몬: `D:git-repo.js`(git.repo.* 저장소 동작) · `D:git-review.js`(git.note.* 메모, 초안, PR·체크·댓글, 에이전트에게 줄 글). 능력 `git.v1`. 디스패치는 `cpt-server.handleTaskRpc` 가 `git.repo.`/`git.note.` 을 git-repo 로 보낸다(git.commit 등 옛 `git.*` 는 작업용 그대로).
- 새 메서드는 **네 곳**: 데몬 HANDLERS · back `TASK_RPC_OK`(+ test 표) · `P:tasks-api.js` · `A:services/taskService.ts`. `test/git-model.mjs` 가 앞의 셋을 대조한다. 구 데몬은 git.repo.state 를 BAD_PARAMS 로 거절 → 화면이 "PC 앱 업데이트" 로 바꿔 보인다.
- 변이는 op: 8초 안에 끝나면 결과, 아니면 running → `git.repo.op {opId, waitMs}`. 같은 opId 는 다시 실행하지 않는다. 되돌리기 어려운 것은 `confirm:true` 없으면 데몬이 CONFIRM_REQUIRED.
- 폐기·내 것/상대 것·하드 리셋은 사본을 `~/.codingpt/git-discarded/<id>` 에 7일 두고 `git.repo.discard.undo`(그 사이 바뀐 파일은 덮지 않는다).
- 판정은 `P:git-model.js` 한 벌. 앱 `A:workspace/git/gitModel.ts` 는 **자동 복사본** — 고친 뒤 `node codingpt_pc/scripts/sync-git-model.mjs`.
- 화면: PC `P:git-panel.js`(오른쪽 패널)·`git-diff-view.js`(가운데 합쳐 보기)·`git-checks.js`·`git-dialogs.js`(확인·에이전트에게 보내기 — 다른 묶음도 `sendToAgent` 를 쓸 수 있다). 앱 `A:workspace/git/*`(여는 곳 `gitUi.openGit`).
- Orca 와 다르게 한 것: 폐기를 되돌릴 수 있음 · 브랜치 전환 때 변경이 겹치면 막는 대신 임시 보관을 묻는다 · stash 목록 · "봤음" 은 직접 켠다 · 초안은 도구 없이 빈 폴더에서(Orca 는 읽기 도구 허용).
- 안 한 것: 덩어리(hunk) 단위 스테이지(Orca 에도 없음) · GitLab 등 다른 호스트(12) · PR 스택·반응(reaction)·댓글 편집/삭제 · 큰 커밋 그래프 화면의 열 조절 · 구문 강조(11 에디터 뒤) · 포크 PR 푸시 안내.
- 리뷰 화면(`cpt review`)은 바뀐 글자 강조만 더했다. 승인/거절 구조는 그대로.
### C (2026-12-01)
- 데몬 엔진: 어댑터 표는 `conv.js allAdapters()` — claude · codex(`conv-engine-codex.js`, `codex app-server`) · ACP(`conv-engine-acp.js`: gemini·opencode·cursor-agent). 공용 배관 `conv-rpc-peer.js`. 스스로 세션 id 를 정하는 에이전트(`ownId`)는 `thread.x.sid` 에 두고 **항상 `sidOf(thread)` 로 읽는다**(thread.id 를 세션 id 로 쓰면 틀린다). 터미널 넘기기 응답에 `sid` 가 온다.
- 새 RPC: `conv.fork {threadId,key,at:after|before}` · `conv.vault {q,cwd,agent,sort,limit,offset}` · `conv.handoff`. 허용 표 = back `CONV_RPC_OK`(+conv-route.test). `conv.caps.features` 로 광고 — 구 데몬이면 화면이 입구를 감춘다. `caps.agents[].modes/canFork` 도 에이전트별.
- 갈래: claude 는 `--resume <원본> --fork-session --session-id <새 id> --resume-session-at <uuid>`, codex 는 `thread/fork {lastTurnId}`(턴 끝 이벤트의 `ref`). 원본 이벤트를 새 대화 로그에 베끼고 그 앞(`x.forkAt`)의 세션 파일 줄은 가져오지 않는다. ACP 는 갈래 없음.
- 보관함: `conv-vault.js`(창구) → `conv-vault-worker.js`(별도 스레드). 뽑은 글은 `~/.codingpt/conv/vault/`(0600, 세션당 256KB). claude·codex 파일 + 우리 기록을 합친다. 도구 출력은 색인하지 않는다.
- 화면 판정 한 벌 = `P:conv-extra.js`, 앱 `A:workspace/conv/convExtra.ts` 는 자동 복사본(`scripts/sync-git-model.mjs`). PC 보관함 = 오른쪽 패널 세 번째 탭(`conv-vault-view.js`, 이어가기 대화상자 포함) · 앱 = `VaultHost`(여는 곳 `convUi.openVault`)·`HandoffSheet`. 데몬이 싣는 새 필드: `tool.todos/task`, `result.files`, `result.patch.add/del`.
- 폰 머리: 제목+요약 줄, ⋯ 메뉴(파일·변경·체크·보관함·포트·지금 탭). 탭 이름은 `TerminalTab.label`(이 기기만). 탭 길게 누르기는 끌기라 메뉴는 ⋯ 에 있다.
- Orca 와 다르게 한 것: 되감기(rewind) 대신 "고쳐서 다시 보내기"(그 말 앞까지의 갈래 — 아무것도 지우지 않는다) · codex '매번 물어보기' 는 사용자의 codex 설정 그대로, '계획만' 은 읽기 전용 샌드박스 · codex 거부 사유는 이어지는 말로 전한다.
- **확인하지 못한 것**: codex·ACP 실제 대화, 갈래의 실제 이어짐(CLI 실행 없이 스키마·도움말로만 맞춤). `--resume-session-at` 은 `claude --help` 에 안 보이는 옵션이다(Orca 는 이 이름을 쓴다). ACP CLI 는 이 PC 에 하나도 없다.
- 안 한 것: 보관함에서 세션 파일 지우기 · 여러 PC 를 한꺼번에 찾기(고른 워크스페이스의 PC 만) · 답변 속 링크/PR 미리보기 카드 · 폰에서 글 일부만 골라 인용(말 하나 통째) · ACP 모드·추론 강도 · codex 목표(goal)·리뷰 모드 · 폰 새 메시지 선과 눈금.
- 새 문구는 한국어만 있다.
### D (2026-12-01)
- 데몬: `D:start-work.js`(시작점·셋업·빠른 명령) · `D:linear.js` · `tasks.js` 의 `prepareSetup/step/rpcRunSetup/rpcRunLog`. 능력 `start.v1` — 없으면 화면이 입구를 감춘다(구 데몬은 BAD_PARAMS → "PC 앱 업데이트"). 새 RPC 14개는 네 곳(데몬·back `TASK_RPC_OK`+test·`P:tasks-api.js`+test·`A:taskService.ts`).
- Linear(사용자 결정): 개인 API 키를 그 PC 에만(macOS 키체인 — `security -i` stdin, 그 밖은 0600 파일). `task.linear.connect/disconnect` 는 **로컬 소켓 전용**(`handleTaskRpc` 의 meta.local, back 표에도 없다). 시작할 때 상태 반영은 체크(기본 꺼짐). id 는 `lin:ENG#12`, `linId` 는 Linear UUID. 전역 제공자 표 = `issues.js GLOBAL_PROVIDERS`(GitLab·Jira 를 전역으로 붙일 때 여기).
  목록의 진행 중/리뷰 중은 우리 겉상태(overlays)이고 Linear 에 쓰지 않는다 — 닫기·다시 열기와 상세의 상태·담당자·댓글만 쓴다.
- 시작점: PR 은 `refs/codingpt/pr/N` 으로 가져온 머리에서 시작, base = 그 PR 브랜치(포크면 대상 브랜치). 이슈는 만든 작업에 이어진다(`issues.linkTask`). 지시 없이 시작 = `blank`.
- 셋업: 내 스크립트(`~/.codingpt/repo-setup.json`) > 저장소의 `.codingpt/setup.sh`. 저장소 것은 내용 sha256 을 허락해야 돈다. 허락 전이면 사용자가 켠 작업은 멈추고 묻고(SETUP_BLOCKED), 오케스트레이션·이슈 시작처럼 묻지 못하는 것은 건너뛴다. 실패하면 실행이 failed(SETUP_FAILED) → 다시/건너뛰기(`task.run.setup`). 도중에 데몬이 죽으면 자동으로 다시 돌리지 않는다.
- 빠른 명령: `~/.codingpt/quick-commands.json`(그 PC 의 것, 폰과 공유). 명령은 터미널이 셸일 때만 거기에, 아니면 새 터미널. 프롬프트는 `orch.launchPrompted`.
- 화면 판정 한 벌 = `P:start-model.js`, 앱 `A:workspace/start/startModel.ts` 는 자동 복사본(`scripts/sync-git-model.mjs`).
- 현황: PC 보드(네 칸, `tasks-view.js` board) · 코디네이터 터미널 위 워커 띠(`crew-strip.js`, 누르면 입력칸에 `@dispatchId (제목)`) · 폰은 한 줄 띠(`CrewStrip`) → 묶음 시트.
- Orca 와 다르게 한 것: 셋업은 터미널이 아니라 데몬이 돌리고 로그를 작업 상세에 보인다(폰에서도 보이게) · `orca.yaml`/`conductor.json` 은 읽지 않는다 · 보드는 서랍이 아니라 진행 현황 안의 보기.
- **확인하지 못한 것**: 화면·실기 전부, Linear 실제 연결(키가 없어 모의 응답으로만), PR 에서 시작의 실제 fetch, 빠른 명령의 실제 입력.
- 안 한 것: 있는 브랜치를 그대로 체크아웃해 시작(정리할 때 사용자 브랜치를 지울 위험 — 설계 필요) · 에이전트 없는 빈 작업 폴더 · 부모 작업공간 · sparse checkout · 체크아웃 퍼센트 · 끝날 때 도는 archive 스크립트 · 새 작업에 파일 첨부 · 활동(activity) 화면 · 보드 카드에서 바로 답하기 · 채팅 코디네이터의 워커 띠 · 폰에서 워커를 가리켜 말하기 · 빠른 명령 단축키·검색 · Linear 여러 워크스페이스·새 이슈·프로젝트·커스텀 뷰 · GitHub 이슈 댓글.
- 새 문구는 한국어만 있다.
### E (2026-12-01)
- 정본 설계(보안 포함) = `codingpt_daemon/docs/automation-computer-design.md`. 옛 `automation-design.md` 의 auto.* 절(트리거 6종·템플릿 문법)은 쓰지 않는다 — 새로 썼다. 사용자 결정 4가지는 그 문서 머리.
- 데몬: `D:automations.js`(+되살린 `cron.js`) · `D:computer.js`·`computer-tree.js`. 능력 `auto.v1`·`computer.v1`. **네 곳 규칙(task.*)이 아니라 자동화 번들 배선**: back `AUTO_RPC_OK`(+`test/auto-route.test.js` 표) · `P:automations-api.js` 타임아웃 · 앱 `automationService.ts`(+`__tests__/automationService.test.ts`) · Rust `cptsock.rs auto_family`. 킬스위치 서버 `AUTOMATIONS_ENABLED=0`/`COMPUTER_ENABLED=0`, 데몬 `CPT_AUTOMATIONS=0`/`CPT_COMPUTER=0`.
- 자동화: `automations.json`(v2)·`automation-runs.json`(자동화당 50). 새 작업 폴더는 `tasks.internalCreate(origin automation)`, 이 폴더는 `orch.launchPrompted`. 끝남 판정은 15초 폴링(작업 상태 / 터미널 probe). 끝날 때 터미널 화면 8KB 를 출력으로 남긴다.
- 루프·예약 실행 판정 = `cpt-server automationRunOf(tsession)`: 실행 터미널 → 작업 origin → 에이전트가 연 터미널(inherit) → 오케스트레이션 코디네이터를 거슬러 본다. 좌표 없는 호출(채팅)은 도는 실행 중 가장 조인 것.
- Computer Use: 헬퍼 = `codingpt_pc/src-tauri/native/computer-use`(Orca Swift 코드, MIT `LICENSE.orca`). `bundle-sidecar.sh` 4f 가 `swift build` 로 만들고 서명해 `resources/daemon/CodingPT Computer Use.app` 에 넣는다(번들 id `com.ghmate.codingpt.computer-use` — **바꾸면 사용자가 준 권한이 사라진다**). `open -n -g` 로 띄워 권한 주체가 헬퍼 자신이 되게 했다(Orca 는 직접 spawn). 상대 확인은 감사 토큰 + 팀 서명.
- 차단 앱 목록은 두 곳(`computer.js BLOCKED`, `BlockedApps.swift`)을 같이 고친다.
- 화면 판정 한 벌 = `P:auto-model.js`, 앱 `A:workspace/auto/autoModel.ts` 는 자동 복사본(`scripts/sync-git-model.mjs`). PC `automations-view.js`(사이드바 행·장소)·`computer-settings.js`(설정 > Computer Use, 상태바 조각). 앱 `auto/{AutoHost,ComputerCard,autoApi}`.
- Orca 와 다르게 한 것: 일정은 rrule 대신 cron(프리셋은 같다) · Computer Use 에 켜기/멈춤/⌃⌥⌘Esc/기록/예약 실행 앱 목록을 더함 · 차단 목록을 넓힘(Orca 는 암호 앱만) · 자동화 실행을 화면에서 멈출 수 있음.
- **확인하지 못한 것**: 화면·실기 전부. 헬퍼의 실제 권한 허용·앱 조작·⌃⌥⌘Esc·서명된 빌드에서의 상대 확인(Swift 빌드와 순수 판정 테스트만 했다). 자동화의 실제 예약 실행(모의 시계로만).
- 안 한 것: 자동화의 채팅(surface=chat) 실행 · 토큰/비용 집계(13) · 추가 에이전트 인자 · 외부 예약 관리자(cron/launchd) 목록 · 여러 PC 를 한 표에(고른 PC 만) · 실행 기록 필터·페이지 · 이벤트 트리거(커밋·이슈·PR — 옛 자동화에 있었음) · Computer Use 의 Windows/Linux · 폰 사이드바·태블릿의 자동화 행(태블릿은 팔레트로 연다) · 남은 화면 띠를 워크스페이스 안에도(폰은 홈 피드와 PC 설정).
- 새 문구는 한국어만 있다. 작업 화면의 새 문구가 다른 언어 카탈로그에 없어 PC `i18n-crossimpl` 1건이 실패한다(D 때부터).
### F (2026-12-01)
- 데몬: `D:manage.js`(창구) → `accounts.js` · `usage-stats.js`+`usage-worker.js`(별도 스레드) · `cleanup.js`. 능력 `manage.v1` — 없으면 화면이 "그 PC 의 CodingPT 앱을 업데이트" 를 보인다. 새 RPC 12개(`task.acct.*`·`task.usage.stats`·`task.clean.*`·`task.res.list`)는 네 곳 규칙(데몬·back `TASK_RPC_OK`+test·`P:tasks-api.js`+test·`A:taskService.ts`). 테스트 `runner-core/test/manage.test.js`·`codingpt_pc/test/manage-model.mjs`.
- 화면 판정 한 벌 = `P:manage-model.js`, 앱 `A:workspace/manage/manageModel.ts` 는 자동 복사본(`scripts/sync-git-model.mjs`). PC `manage-view.js`(계정·통계·정리·자원·시작 안내·저장소), 앱 `A:workspace/manage/ManageScreens.tsx`(앱 설정의 네 화면).
- 32 설정: PC 는 전체 화면(280px 사이드바 · 앱으로 돌아가기 · ⌘F 검색 · 점수순 결과와 항목으로 바로 가기 · 저장소 묶음 · 시작 안내 줄). 검색 항목은 `settings.js ENTRIES` — **제목이 화면에 보이는 글과 같아야** 그 줄로 간다. 호스트 범위는 `manage-view.js scopeHost/hostBar`(PC 가 둘 이상일 때만), 에이전트·AI 계정·통계·정리·자원에 적용.
- 33: 데스크톱 알림 종류별 켜기/끄기(`notification-prefs.js NOTIF_PREFS`, 판정 `notifKind` — 이 PC 배너만, 목록에는 남는다) · 시작 안내 8단계(사실로만 판정, 다 끝나면 줄이 사라진다) · 업데이트: 자동/물어보기 · 새 버전 기다리기 · 다른 버전으로 바꾸기(되돌리기). 되돌리면 그때의 최신을 보류(`cpt.updatePolicy.v1.hold`)해 자동으로 다시 오르지 않는다. 서버 `GET /api/pc/builds|build/...` ← objectstore `pc-releases/history.json`(릴리스 때 `_release-upload.cjs` 가 씀, 최근 20개). **그 이전 릴리스는 서명이 남아 있지 않아 목록에 없다**(직전 버전 하나만 씨앗으로 들어간다).
- 13 계정: 자격증명은 읽지도 옮기지도 않는다. 계정 하나 = 설정 폴더 하나(`~/.codingpt/accounts/<agent>/<id>` → `CLAUDE_CONFIG_DIR`/`CODEX_HOME`), 로그인은 그 PC 터미널에서 CLI 가 직접. 대화 기록·설정·스킬은 원본으로 링크(`accounts.js SPEC.shared`), 토큰이 드는 파일은 목록에 없다. 전환은 새로 시작하는 에이전트부터(셸 래퍼가 `accounts/<agent>.dir` 을 읽고, 채팅·헤드리스는 `envAll`). 훅이 주는 계정 폴더 경로는 `accounts.canonical` 로 원본 경로로 바꿔 쓴다. 한도 막대는 고른 계정이 낸 값만(`usageBelongs`).
  - **안 되는 것**: 사용자 범위 MCP 서버(`.claude.json`)는 토큰과 같은 파일이라 더한 계정에 따라오지 않는다(저장소의 `.mcp.json` 은 된다). 폴더 신뢰도 계정마다 다시 묻는다. 에이전트 '연결' 을 끄면 래퍼가 없어 터미널에는 적용되지 않는다(채팅은 된다). Codex 는 누구로 로그인했는지(이메일)를 CLI 가 알려 주지 않아 이름만 보인다. 이미 도는 에이전트의 계정 바꾸기, Gemini 등 다른 에이전트, Windows 는 지원하지 않는다. 고르지 않은 계정의 한도 조회는 토큰이 필요해 하지 않는다.
- 13 통계: claude·codex 의 로컬 기록에서 숫자만. 하루·달력·구성·모델·폴더·최근 대화. 비용은 Orca 단가표(MIT)로 추정, 모르는 모델은 제외. 다른 에이전트·공유 카드는 없다.
- 17 정리: 판정 `cleanup.js judge` — ready(깨끗·푸시됨·14일 안 씀·터미널 없음)만 미리 고른다. dirty/unpushed 는 force 가 있어야 하고 지우기 직전에 다시 본다(fp 다르면 CHANGED). 일하는 에이전트·git 을 못 읽는 폴더는 막는다. 사용자가 만든 worktree 는 브랜치를 남기고, 저장 안 한 변경은 `refs/codingpt/cleaned/*` 에 남긴다(git 이 무시하는 파일은 남지 않는다 — 확인 창에 적음). 우리 폴더는 `STORES` 표의 clear 항목만(옛 VM 파일 포함).
- 14 에이전트: 카탈로그 23개(설치 명령은 npm 레지스트리·Homebrew·HTTP 200 으로 확인), 작업에 쓸 수 있는 것 10개(`TASK_AGENTS` — 데몬 `tasks.js` 와 `manage-model.js` 두 곳). 새 것은 전부 '실행 전용'(상태 훅·원격 승인 없음). 구 데몬은 `promptArg` 를 싣지 않으므로 예전 셋만 보인다. 로고가 없으면 머리글자.
- **확인하지 못한 것**: 화면·실기 전부. 실제 계정 추가·로그인·전환(모의 CLI 로만), 새 에이전트 18개의 실제 실행과 프롬프트 전달(이 PC 에 없다), 버전 바꾸기의 실제 설치, 큰 기록에서 통계가 걸리는 시간, 여러 저장소에서의 정리 속도.
- 안 한 것: 새 에이전트의 상태 훅·채팅·모델 고르기 · 자동화/한 줄 지시/이슈에서 새 에이전트 · 사이드바 탭 로고의 새 에이전트 감지(`AGENT_BRANDS`) · 저장소 설정의 기본 브랜치·신뢰 · 폰의 시작 안내와 종류별 알림(푸시는 서버 판정) · 폰 정리의 검색 칸 · 온보딩 첫 실행 화면(로그인·권한)의 재구성 · 다른 PC 의 에이전트 설치(그 PC 에서) · 작업공간 재우기·부모자식.
- 새 문구는 한국어만 있다.
### G (2026-12-01)
- 사용자 결정: 새 편집기를 **기본으로 켠다**(§6-1 시험본 통과 전). 옛 편집기(CodeMirror 5)는 설정에서 되돌릴 수 있게 남겼다 — **사용자 확인 뒤 다음 릴리스에서 지운다**: PC `vendor/codemirror`·`ClassicEditor`·`index.html` 의 script 줄·`ide.js` 의 `_runFind` 무리, 앱 `codemirrorAssets.ts`·`CodeEditorWebView buildHtml`.
- 11 PC: `P:editor/` — `editor.js`(어댑터: `Doc`·`Editor`, 엔진 둘) · `monaco-load.js`(파일을 처음 열 때 동적 import) · `editor-theme.js` · `editor-model.js`(순수, `test/editor-model.mjs`) · `textmate.js`. **ide.js 는 `g.ed`·`f.doc` 만 본다.** `Doc` 은 엔진을 모르고 처음 붙을 때 모델이 생긴다. 바깥 변경은 최소 편집으로 넣어 커서·되돌리기가 남고, 줄바꿈 종류만 다른 것은 바뀐 것으로 보지 않는다. Monaco 는 실패하면 그 자리에서 옛 편집기로 바뀐다.
- 번들은 커밋한다: `codingpt_pc/editor` 에서 `npm run build:monaco`(→ `src/vendor/monaco` 17MB, ts 워커 6.7MB) · `build:cm6`(→ 앱 `cm6Bundle.generated.ts`) · `build:preview`(→ `src/vendor/mermaid`, 앱 `mermaidBundle`·`pdfBundle`). 앱의 mermaid·pdf 는 쓸 때만 `require`.
- 11 폰: `editor/cm6/index.js` 가 `window.__ide_*` 계약을 그대로 구현(contenteditable + OS 손잡이). 엔진 고르기 `A:utils/editorEngine.ts`.
- 35: 순수 판정 `P:preview-docs.js` = 앱 `previewDocs.ts`(자동 복사본). 화면 PC `preview-views.js`, 앱 `ide/DocViews.tsx`(**`PreviewDocs.tsx` 로 이름 짓지 말 것 — 대소문자만 다른 previewDocs.ts 와 겹친다**). 다이어그램은 엄격 모드 SVG 를 `<img>` 로 넣는다. 노트북 HTML 출력은 스크립트 없는 격리 틀.
- 10: 데몬 `D:plugins.js`(능력 `plugin.v1`, `task.plugin.*` 9개 — 네 곳 규칙). 카탈로그 43개의 트리 해시가 우리 계산과 모두 일치, 40개 지원. PC `P:plugins/` — `plugin-model.js`(순수, 앱 `pluginModel.ts` 자동 복사본) · `plugin-runtime.js`(입히기) · `plugin-frame.js`(격리 iframe) · `frame-shell.generated.js`(Orca MIT 생성물) · `plugins-view.js`(설정). 겉모습은 `theme.js setLook`(첫 페인트용 `cpt.look.v1`), 앱은 `A:theme/pluginLook.ts`. `index.html` 의 CSP `frame-src` 는 틀 안 코드가 바깥 주소로 옮겨 가는 것을 막는다 — **http iframe 을 새로 쓰려면 여기서 걸린다**.
- 바이트 플러그인 문서(xlsx·png)는 ⌘S 로만 저장, 첫 저장 전에 원본을 `~/.codingpt/plugin-backups` 에 남긴다.
- Orca 와 다르게 한 것: 화면 플러그인은 별도 프로세스가 아니라 격리 iframe(그래서 카탈로그 것만, 연 지 15초 안에 앱이 죽으면 다음에 쉰다) · git 주소·폴더 설치 없음 · Monaco 안에 git 줄 표시 없음 · 줄 단위가 아닌 Monaco 기본 되돌리기 묶음.
- **확인하지 못한 것**: 화면·실기 전부 — 특히 Tauri WebKit 에서 Monaco 의 한글 조합·붙여넣기·워커 로딩, 큰 파일, 시작 시간·메모리, 폰 CM6 의 삼성 키보드 조합과 특수키, pdf.js·mermaid 의 실제 그림, 화면 플러그인의 실제 동작과 격리(CSP·이동 차단은 코드로만), 문법 워커. 확인한 것: 자동 테스트, 카탈로그 실제 내려받기·해시·검사, 모듈 로딩 순서(happy-dom).
- 안 한 것: 5MB 파일(읽기 상한 2MB 그대로) · 노트북 실행·셀 편집 · CSV 칸 편집·열 폭 · PC PDF 의 찾기·쪽 이동(WebKit 기본 보기) · 검색 패널의 정규식·바꾸기 · 격리 여러 파일 편집기(Excalidraw·SQLite)·새 파일·worker·글꼴·배경 · 폰의 문법·아이콘·화면 플러그인 · 리뷰(`cpt review`) 화면의 구문 색 · Windows 확인.
- 새 문구는 한국어만 있다.
### H (2026-12-01)
- Orca 자료: `_ref/orca` 는 4cd30883(11-09)이라 **봇 소스가 없다**. 봇은 `/tmp/orca-src/repo`(8ea596dc, 재부팅하면 사라질 수 있다 — 다시 얕은 클론).
- 26 터미널: PC `P:term-extra.js`(붙여넣기 안전·검색 막대·오른쪽 클릭 메뉴), `term-links.js` 는 줄바꿈으로 이어진 줄까지 본다. 붙여넣기는 `pane._pasteText` 한 곳(묶음 표식 제거·16KB 조각·16MB 상한). '화면 지우기' 는 셸에 ⌃L(이 xterm 만 지우면 데몬 VT 와 어긋난다), '화면 다시 그리기' 는 채널 재연결. 폰 `TermSearchBar`·`__term_find`(버퍼를 직접 훑는다, 애드온 없음)·경로 탭 → 파일. 줄 번호로 열기는 PC 만.
- 28 브라우저: 순수 판정 `P:browser-model.js` = 앱 `browser/browserModel.ts`(자동 복사본 — `sync-git-model.mjs` 끝의 목록에 더한다). PC `browser-extra.js`(찾기·확대·화면 크기·방문 기록·주석 모음·그리기)·`markup.js`, 앱 `browser/BrowserExtras.tsx`. 막대는 주소창 아래 흐름 안의 줄(웹뷰 위에 겹치지 않는다). 주석은 메모리에만. 확대는 개발자 도구의 기기 화면이 켜져 있으면 그쪽이 우선.
- 29 에뮬레이터: 실물 키보드·휠(PC `emulator-view.bindKeyboard`), 폰 글 넣기 줄. 데몬 `ios-keys.js`(HID, Orca MIT)·`scrcpy encodePaste`(한글은 기기 클립보드 + 붙여넣기 — **그 기기 클립보드를 덮는다**), iOS 한글은 `simctl pbcopy` + ⌘V. 구 데몬은 한글·iOS 글이 예전처럼 안 될 수 있다(휠은 된다). 설치 안내는 링크만.
- 31 봇: 할 일 직접 추가(back `POST /channels/:id/items`, start=true 면 바로 맡김)·다음 예정·파일 탭(읽기만, 기존 fs.* 사용).
- 36 CLI: `--json` 실패도 `{ok:false,error}`·종료 코드 2/3·`help <명령>`·별칭·오타 제안·`--version`·`skills installed`. `--json` 이 뒤의 명령을 값으로 먹던 버그를 고쳤다. 설정 > 스킬(PC·폰): 보기·치우기(`~/.codingpt/skill-trash` 30일, 링크는 링크만).
- 18 메모: 데몬 `notes.js`(능력 **notes.v1**, `task.notes.*`·`task.skill.*` 6개 — 네 곳 규칙) → `~/.codingpt/ws-notes.json`. PC 오른쪽 패널 네 번째 탭 `notes-view.js`, 앱 `notes/NotesSheet.tsx`, `cpt note list|add|done`(지우기는 사용자만).
- 16 플로팅 터미널: PC `float-term.js`(⌥⌘A·상태바 단추) — 홈 풀("")만 쓴다. 폰 `FloatTerminal.tsx`(⋯ 메뉴, 같은 홈 풀). 홈 폴더를 작업공간으로 쓰면 그쪽에도 같은 터미널이 보인다. 떠 있는 동안 브라우저 pane 은 클릭을 받지 않는다(기존 실드 — 창 전체 단위).
- 19 받아쓰기: PC `dictation.js`(⌥⌘V, 허락 `cpt.dictation.v1`, 알약, Esc 취소, 60초 침묵·5분·창 가림이면 끔) — 채팅이면 입력칸의 마이크로 넘긴다. 앱 `utils/dictationConsent.ts`(`NativeSttProvider.requestPermission` 에서 먼저 묻는다 — 채팅·보조키 패널 공통)·`DictateSheet`. 예전부터 마이크를 쓰던 사용자도 한 번 다시 묻는다.
- Orca 와 다르게 한 것: 브라우저 프로필·쿠키 가져오기·암호 저장·확장은 만들지 않았다(자격증명을 옮기지 않는다) · 메모는 diff 메모(B)와 따로인 작업공간 메모 · 스킬 설치·공유는 없음(보기·정리만) · 받아쓰기 엔진은 내려받는 모델이 아니라 OS 음성 인식.
- **확인하지 못한 것**: 화면·실기 전부. 특히 WebKit 의 CSS Highlight 찾기, pageZoom 과 화면 크기의 실제 배율, 에뮬레이터 글 입력(serve-sim HID·scrcpy 클립보드), 플로팅 터미널의 크기 주장·한글·복원, 받아쓰기 권한과 실제 인식, 오른쪽 클릭 붙여넣기(Rust `clipboard_text` 는 컴파일만).
- 안 한 것: 터미널 검색의 전체 탭 찾기 · 재우기(sleeping) 덮개(자동 재우기가 없다) · 터미널 안 이미지/핸들 링크 · 브라우저 다운로드 목록·자동 재시도·새 탭 화면·화면 오른쪽 클릭 메뉴 · 폰 브라우저 화면 크기 · 봇 묶음 대화·아바타 생성·공유 · 에뮬레이터 핀치·기기 틀 그림 · 받아쓰기 대기열 전송·누르고 말하기·마이크 고르기 · Windows 받아쓰기 · 플로팅 작업공간의 메모/브라우저 탭.
- 새 문구는 한국어만 있다.
### I (2026-12-02)
- 사용자 결정: 공유 주소는 새 서브도메인 `codingpt-share.ghmate.com`(nginx vhost = `deploy/nginx/codingpt.conf` 끝, DNS 는 서버 `cf-dns.sh`). Slack 은 Orca 방식(봇마다 Slack 앱을 설정 토큰으로 만들고 서버가 이벤트를 받음) — 서명값만 서버, 토큰은 그 PC.
- 22 공유: back `services/shareService.js`·`utils/miniMarkdown.js`·`routes/shareRoutes.js`(관리 `/api/shares`·`/api/daemon/shares`, 보기 `/api/share/:token` 은 Host 가 SHARE_HOST 일 때만). 표 `shared_artifact`, 본문은 objectstore `codingpt/artifacts/`. HTML·Markdown 2MB, 1·7·30·90일(기본 7), CSP sandbox(allow-same-origin 없음)·connect-src none. 같은 파일 = 같은 링크(열쇠 = sha256(PC id|경로)). PC `P:share-ui.js`(편집기 오른쪽 위 링크 단추·파일 오른쪽 클릭·설정 > 공유한 파일), 앱 `A:workspace/share/ShareSheet.tsx`(파일 ⋯ 메뉴·설정). 판정 `P:share-model.js` = `A:share/shareModel.ts`(자동 복사본), 비밀값 규칙은 back `utils/secretScan.js` 와 같아야 한다(test/outside-share).
- 21 봇 바깥: back `services/outsideService.js`(설정 = `alert_channel.outside`, 부른 일 = 표 `bot_outside_call`). 입구는 기존 봇 웹훅 주소 하나. 서명 → 켠 서비스 → 허락한 사람 **그리고** 허락한 곳 → 스레드·이슈마다 **별도 AI 대화**(기억·주인 대화를 싣지 않음, 모두 허용 봇도 묻는 모드) → 답장은 서비스마다 켰을 때만, 비밀값 같으면 보내지 않음. GitHub·Linear 는 댓글 줄 맨 앞 `/이름`, Slack 은 멘션·DM. 허락 안 한 사람은 "허락을 기다리는 사람" 에 뜨고 글은 AI 에 가지 않는다. 데몬 `D:outside.js`(능력 `outside.v1`; `task.outside.slack.begin` 은 로컬 소켓 전용, finish·names·reply 는 서버만 부르고 라우트 표에 없다). 화면 PC `P:outside-ui.js`, 앱 `A:channels/OutsideBlock.tsx`(Slack 더하기는 PC 에서만).
- 20 원격: 데몬 `D:ssh-hosts.js`(능력 `ssh.v1`, `task.ssh.*` 12개 — 네 곳 규칙). 전부 시스템 `ssh` 로(BatchMode, 모르는 키 거절). 헤드리스 서버 = 그 PC 데몬의 패키지를 리눅스 `~/.codingpt-server` 에 올리고 npm install → `daemon pair-wait`(새 명령)로 새 기기 연결 → systemd 사용자 서비스(없으면 nohup). planId 가 같을 때만 설치, macOS 원격·이미 `~/.codingpt/daemon.json` 이 있는 곳은 막는다. 화면 PC `P:ssh-view.js`(설정 > SSH 호스트), 앱 `A:ssh/SshScreen.tsx`. 글 `P:ssh-model.js` = `A:ssh/sshModel.ts`.
- 구 버전: 구 데몬 → 능력이 없어 "PC 앱 업데이트" · 구 서버 → 공유는 안내, 봇은 `outside` 가 없어 감춘다 · 구 앱 → 새 입구가 없을 뿐.
- Orca 와 다르게 한 것: 공유는 사용자만(에이전트·CLI 로는 못 함), 끝나는 때를 고른다, 전체 켜기 스위치 대신 매번 확인 · 봇 승인은 주인만(Orca 는 부른 사람도 승인) · 허락하지 않은 사람에게 안내 글을 보내지 않는다(바깥으로 나가는 글 최소화) · SSH 워크스페이스(원격 파일을 ssh 로 직접 여는 것)는 만들지 않고 ssh 터미널 + 헤드리스 서버로.
- **확인하지 못한 것**: 화면·실기 전부. 특히 Slack 앱 만들기·설치·받기·답장의 실제 왕복(가짜 응답으로만), GitHub·Linear 의 실제 부르기와 답장, 서버 ext.* 로 별도 대화를 열고 끝을 읽는 흐름, ssh 호스트 키 받기(특히 ProxyJump), 리눅스 설치 전체(npm 컴파일·연결·서비스), 헤드리스 서버가 기기로 보이는 모양, 공유 HTML 이 실제 브라우저에서 격리되는 것(헤더만 확인).
- 안 한 것: 공유 여러 개 골라 거두기·팀 공유·비밀번호 · 이미지·PDF 공유 · Slack 사람 찾기 목록(ID 입력 또는 부른 뒤 허락) · 스레드에서 멘션 없이 이어 말하기 · 부른 글의 첨부 · GitLab/Discord · SSH 포트 포워딩 화면·파일 전송·설정 편집 · 헤드리스 자동 업데이트(설정에서 직접) · Windows 의 known_hosts 확인.
- 새 문구는 한국어만 있다.
### 실기 수정 1 (2026-12-02, PC 0.1.441 · 앱 0.4.51)
- 파일 표면(surface kind=ide)의 `openPath` 는 **홈 기준이 정본**. 폰 레이아웃은 작업 폴더 기준이라 `ideRelIn`/`ideHomePath`(WorkspaceShellContext)로 오갈 때 바꾼다. PC 는 `idePathIn`(surface-sync)으로 구 앱의 작업 폴더 기준도 받는다.
- 데몬 `fs.watch` 는 루트마다 하나(최대 4, 3분 동안 다시 등록 없으면 닫음). 폰은 보는 파일을 4초마다 견준다(감시 실패 대비). 동시 편집 합치기는 없다(마지막 저장).
- 스크롤바는 `scrollbars.js` 가 겹쳐 그린다 — 네이티브 막대는 숨김(CodeMirror 5 제외). 새 화면에서 막대 자리를 따로 빼지 않는다.
- 실행 취소: 글상자는 `attachEditableUndo`, 보통 입력칸은 `main.js` 가 문서 전체에 건다. 제 기록을 쓰는 칸은 `data-own-undo`. 캐럿을 코드로 옮기면 `revealCaret`.
