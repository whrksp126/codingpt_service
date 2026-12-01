# 플러그인 설계 (동등화 묶음 G-10, 2026-12-01)

Orca 공개 카탈로그(`stablyai/orca-plugins`, `orca-catalog.json` v2)의 플러그인을 원본 그대로 설치한다. 우리 서버에 복제하지 않는다.

## 1. 카탈로그 실측 (2026-12-01, 43개)
| 실행 등급 | 개수 | 내용 | 지금 |
|---|---|---|---|
| `data` | 35 | 앱 테마 16 · 터미널 테마 13 · 문법 17 · 아이콘 2 (겹침 있음) | **지원** |
| `sandboxed-ui`, 한 파일 | 4 | Word 미리보기 · 스프레드시트 · 이미지 표시 · 달리기 게임(패널) | **지원(PC)** |
| `sandboxed-ui`, 격리 여러 파일(`frame: isolated`) | 2 | Excalidraw · SQLite | 지원 안 됨(사유 표시) |
| `vmRecipes` | 1 | Multipass VM | 지원 안 됨(VM 은 되살리지 않는다) |
| `trusted-worker` | 0 | Node 코드 | 지원 안 됨 |
- `engines.orca` 는 1.4.245~1.4.248. 우리가 맞춘 기준 = **1.4.248**(`ENGINE`). 더 높은 것을 요구하면 "더 새로운 버전이 필요" 로 설치를 막는다.
- 라이선스는 매니페스트의 `license` 를 설치 전에 보여 준다. LICENSE 파일은 함께 내려받아 남긴다.

## 2. 위협과 막는 법
| 위협 | 막는 법 |
|---|---|
| 카탈로그·저장소가 바뀌어 다른 코드가 온다 | 카탈로그의 커밋과 `contentHash`(트리 sha256)를 내려받은 뒤 다시 계산해 같아야만 다음으로. 동의는 그 해시에 묶인다(바뀌면 다시 동의) |
| 설치 뒤 파일이 바뀐다 | 쓸 때마다(켤 때·데몬 시작 뒤 처음·10분마다) 트리 해시를 다시 잰다. 다르면 끄고 `integrity` 로 표시. 파일 하나를 내줄 때도 그 파일의 sha256 을 대조 |
| 경로 탈출·심볼릭 링크·실행 파일 | git 트리에서 일반 파일(100644/100755)만. 링크·하위 모듈·`..`·절대 경로·예약 이름 거절. 2,000개·50MB·깊이 12 상한. 실행 권한은 떼고 저장 |
| git 자체의 공격면 | https 만, 훅·자격증명·설정 파일·프롬프트 없음(`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`, `core.hooksPath=/dev/null`, `credential.helper=`, `protocol.allow=never`). 저장소는 카탈로그의 것 하나만 |
| 설치가 곧 실행 | 설치 중 아무 스크립트도 돌리지 않는다(npm·postinstall 없음). 데몬은 플러그인 파일을 `require`/`eval` 하지 않는다 |
| 데이터 플러그인이 화면을 공격 | 테마 = 정해진 토큰 이름 + `#hex` 만. 문법 = JSON 만, 워커에서 색칠하고 2초 침묵이면 끝낸다. 아이콘 SVG = `<img data:>` 로만(스크립트가 돌지 않음). 글꼴·배경 영상은 받지 않는다 |
| 화면 플러그인이 앱을 공격 | `sandbox="allow-scripts"` iframe(불투명 출처) + CSP `default-src 'none'`(네트워크·하위 프레임·폼 없음). 부모 DOM·Tauri 명령·쿠키·저장소에 닿지 못한다. 통신은 postMessage 봉투만, 보낸 창을 확인하고 크기(64KB, 글 64MB)·빈도(10초 120회)를 제한 |
| 화면 플러그인이 파일을 읽는다 | 경로를 모른다. 열린 그 파일의 내용만 받고 편집도 그 파일에만. 저장·경로는 앱이 쥔다. 첫 편집 전 원본 사본을 남긴다 |
| 서버(우리 back)가 내려준 것을 실행 | 카탈로그·플러그인은 GitHub 원본에서 그 PC 가 직접 받는다. 서버는 RPC 를 중계할 뿐이고, 설치는 `confirm:true`+해시가 있어야 한다. 원격 기기(폰)에서도 설치할 수 있지만 **카탈로그에 있고 해시가 맞는 것만** |
| 켜 둔 채 문제가 생긴다 | 끄기·지우기는 곧바로: 화면 iframe 을 없애고(코드 정지), 문법 워커를 끝내고, 테마·아이콘을 기본으로 되돌린다. 파일은 남고 지우기는 지울 것(폴더·저장한 값)을 보여 준 뒤 |

### 남는 위험(알고 두는 것)
- WebKit 의 srcdoc iframe 은 앱과 같은 프로세스일 수 있다 → 무한 루프가 앱을 멈출 수 있다. 그래서 화면 플러그인은 **카탈로그에 있는 것만** 허용하고, 켜진 채 앱이 죽으면 다음 실행에서 화면 플러그인을 쉬게 한다(`safe` 표시, 설정에서 다시 켠다).
- CSP 로 막지 못하는 DNS 미리 조회·WebRTC 가 이론상 남는다(`RTCPeerConnection` 은 지운다). 파일 내용이 이름 조회로 샐 가능성을 완전히 없애지는 못한다 → 동의 화면에 "이 편집기는 여는 파일의 내용을 봅니다" 를 적는다.

## 3. 저장
`~/.codingpt/plugins/` — `state.json`(설치·켜짐·동의한 해시) · `installed/<id>/<hash>/` · `catalog.json`(1시간 캐시) · `storage/<id>.json`(플러그인이 저장한 값, 1MB) · `audit.log`(설치·켜기·끄기·지우기·무결성 실패).

## 4. RPC (`task.plugin.*`, 능력 `plugin.v1` — 네 곳 규칙)
`catalog {refresh}` · `inspect {id}`(내려받아 검사하고 무엇을 하는지) · `install {id, hash, confirm}` · `set {id, enabled}` · `remove {id, confirm}` · `list` · `data {id}`(테마·문법·아이콘) · `file {id, path, offset}`(화면 플러그인의 선언된 입구만) · `storage {id, op, key, value}`.
구 데몬: 능력이 없으면 화면이 "그 PC 의 CodingPT 앱을 업데이트" 를 보인다. 구 앱: 메뉴가 없다.

## 5. Orca 와 다른 것
- 아무 git 주소나 로컬 폴더는 설치하지 않는다(카탈로그만). 개발용 폴더·npm 원천 없음.
- `keybindings`·`languagePacks`·`commands`·`events`·`hooks`·`settings`·`statusBarItems`·`fonts`·배경 이미지는 받지 않는다(매니페스트에 있으면 그 항목만 "지원 안 됨").
- 고를 테마는 이 PC 의 설정이다. 모르는 토큰은 건너뛴다.
