#!/usr/bin/env node
/**
 * CodingPT PC 에이전트(데몬) CLI
 *
 *   node index.js pair [--server <URL>]   앱에서 발급한 페어링 코드로 이 PC 를 계정에 연결
 *   node index.js run                     데몬 실행(서버와 상시 연결, 터미널 릴레이)
 *   node index.js setup                   초기 세팅 도우미(권장 폴더 생성 + macOS 권한 안내)
 *   node index.js status                  페어링/설정 상태 출력
 *   node index.js unpair                  로컬 설정 삭제(서버 revoke 는 앱에서)
 *
 * 이 프로그램은 어떤 AI 자격증명도 다루지 않는다 — 터미널/파일 릴레이 전용.
 */
const os = require('os');
const readline = require('readline');
const runnerCore = require('@codingpt/runner-core');
const configLib = runnerCore.config;
const pkg = require('./package.json');

// 서버·사용자에게 보고할 데몬 버전.
//  데몬은 **PC 앱 사이드카로만** 배포되므로 실질 버전 = PC 앱 버전이다. 그런데 자기
//  package.json 은 최초 커밋 이후 한 번도 안 올라 영구 '0.1.0' 이었고, 그 결과 모든 사용자가
//  같은 값으로 보고돼 "누가 어떤 조합을 쓰는지"를 서버가 알 수 없었다(스큐 진단 불가).
//  PC 앱이 CPT_APP_VERSION 을 주입하므로 그것을 우선한다. 단독 실행(개발·클라우드 러너)에서는
//  주입이 없으니 package.json 으로 폴백한다.
const VERSION = (() => {
  const v = String(process.env.CPT_APP_VERSION || '').trim();
  return /^\d+(\.\d+)*/.test(v) ? v : pkg.version;
})();

const DEFAULT_SERVER = 'https://codingpt-back.ghmate.com';

// PTY 스트림 WS(leg B)를 CF 우회 직결 도메인으로 보낼지 결정. prod back 이면 자동으로 직결(저지연),
//  env RELAY_WS_URL 로 명시 override 가능. 그 외(dev/local)는 undefined → serverUrl 파생(기존 동작 유지).
function relayWsFor(serverUrl) {
  if (process.env.RELAY_WS_URL) return process.env.RELAY_WS_URL.replace(/\/+$/, '');
  if (/(^|\/\/)codingpt-back\.ghmate\.com\b/.test(String(serverUrl || ''))) return 'wss://codingpt-direct.ghmate.com';
  return undefined;
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a); }));
}

async function cmdPair() {
  const serverUrl = (argValue('--server') || DEFAULT_SERVER).replace(/\/+$/, '');
  console.log(`서버: ${serverUrl}`);
  // 데스크톱 앱(GUI)/스크립트용 비대화형 경로: --code 로 코드를 직접 넘기면 프롬프트 없이 진행.
  const codeArg = argValue('--code');
  let code;
  if (codeArg) {
    code = codeArg.trim().toUpperCase();
  } else {
    console.log('앱의 [마이페이지 → 내 PC 연결] 에서 페어링 코드를 발급하세요.');
    code = (await ask('페어링 코드 입력 (예: ABCD-2345): ')).trim().toUpperCase();
  }
  if (!code) { console.error('코드가 입력되지 않았습니다.'); process.exit(1); }

  const res = await fetch(`${serverUrl}/api/daemon/pair/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      deviceName: os.hostname().replace(/\.local$/, ''),
      platform: process.platform,
      daemonVersion: VERSION,
      machineId: configLib.machineId(), // 같은 머신 재페어링 시 서버가 기존 device 행 재사용(고아 방지)
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`페어링 실패: ${body.message || res.status}`);
    process.exit(1);
  }
  const { deviceId, deviceToken } = body;
  const file = configLib.save({
    serverUrl,
    deviceId,
    deviceToken,
    deviceName: os.hostname().replace(/\.local$/, ''),
  });
  console.log(`✅ 페어링 완료 (deviceId=${deviceId})`);
  console.log(`설정 저장: ${file}`);
  console.log('이제 `npm start` (또는 node index.js run) 으로 데몬을 실행하세요.');
}

// ── QR 페어링(넷플릭스 방식) — PC가 세션을 열고 QR 표시, 로그인된 앱이 스캔·승인 ──
// 1단계: 세션 생성 → QR 용 code/deepLink 를 stdout(JSON) 으로 반환. sessionSecret 은 이 PC 만 보관.
async function cmdPairSession() {
  const serverUrl = (argValue('--server') || DEFAULT_SERVER).replace(/\/+$/, '');
  const res = await fetch(`${serverUrl}/api/daemon/pair/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceName: os.hostname().replace(/\.local$/, ''),
      platform: process.platform,
      daemonVersion: VERSION,
      machineId: configLib.machineId(), // approve 시 서버가 기존 device 행 재사용(고아 방지)
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { process.stdout.write(JSON.stringify({ error: body.message || String(res.status) })); process.exit(1); }
  process.stdout.write(JSON.stringify(body)); // { code, sessionSecret, deepLink, expiresAt }
}

// 2단계(폴링 1회): code/secret 으로 claim. 아직이면 {pending:true}, 승인되면 config 저장 후 {paired,deviceId}.
//  폴링 루프는 프론트(GUI)가 담당 — 각 호출은 one-shot(기존 pair 아키텍처와 동일).
async function cmdPairClaim() {
  const serverUrl = (argValue('--server') || DEFAULT_SERVER).replace(/\/+$/, '');
  const code = (argValue('--code') || '').trim().toUpperCase();
  const secret = argValue('--secret') || '';
  if (!code || !secret) { process.stdout.write(JSON.stringify({ error: 'code/secret 누락' })); process.exit(1); }
  const res = await fetch(`${serverUrl}/api/daemon/pair/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, sessionSecret: secret }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { process.stdout.write(JSON.stringify({ error: body.message || String(res.status) })); process.exit(1); }
  if (body.pending) { process.stdout.write(JSON.stringify({ pending: true })); return; }
  const { deviceId, deviceToken } = body;
  configLib.save({
    serverUrl,
    deviceId,
    deviceToken,
    deviceName: os.hostname().replace(/\.local$/, ''),
  });
  process.stdout.write(JSON.stringify({ paired: true, deviceId }));
}

// 헤드리스 서버 설치(ssh-hosts.js) — 세션을 열어 code 만 알려 주고(비밀값은 이 프로세스 안에만) 승인될 때까지 기다린다.
async function cmdPairWait() {
  const serverUrl = (argValue('--server') || DEFAULT_SERVER).replace(/\/+$/, '');
  const post = async (p, body) => { const r = await fetch(`${serverUrl}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.message || String(r.status)); return j; };
  const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const s = await post('/api/daemon/pair/session', { deviceName: os.hostname().replace(/\.local$/, ''), platform: process.platform, daemonVersion: VERSION, machineId: configLib.machineId() });
  line({ code: s.code, deepLink: s.deepLink, expiresAt: s.expiresAt });
  const until = s.expiresAt ? Date.parse(s.expiresAt) : Date.now() + 600000;
  while (Date.now() < until) {
    await new Promise((ok) => setTimeout(ok, 2500));
    let b; try { b = await post('/api/daemon/pair/claim', { code: s.code, sessionSecret: s.sessionSecret }); } catch (e) { if (/fetch failed|ECONN|ETIMEDOUT/.test(String(e))) continue; throw e; }
    if (b.pending) continue;
    configLib.save({ serverUrl, deviceId: b.deviceId, deviceToken: b.deviceToken, deviceName: os.hostname().replace(/\.local$/, '') });
    line({ paired: true, deviceId: b.deviceId });
    return;
  }
  line({ error: '승인 시간이 지났습니다' }); process.exit(1);
}

function cmdRun() {
  const config = configLib.load();
  if (!config || !config.deviceToken) {
    console.error('페어링이 필요합니다: node index.js pair --server <URL>');
    process.exit(1);
  }
  console.log(`CodingPT 데몬 v${VERSION} — ${config.deviceName} → ${config.serverUrl}`);
  console.log(`로컬에서 같은 터미널 보기: tmux -L codingpt attach -t codingpt`);
  // 터미널 PTY 스트림 WS(leg B)를 CF 우회 직결로 — prod 는 자동, env 로 명시 override 가능.
  //  dev/local 은 undefined 로 두어 serverUrl(CF/로컬) 파생 유지. 클라우드러너는 이 경로를 안 탐(내부 back).
  const relayWsUrl = relayWsFor(config.serverUrl);
  if (relayWsUrl) console.log(`릴레이 WS(직결): ${relayWsUrl}`);
  runnerCore.control.run({ ...config, daemonVersion: VERSION, relayWsUrl });
}

function cmdStatus() {
  const config = configLib.load();
  if (!config) { console.log(`페어링 안 됨 (설정 파일 없음: ${configLib.configFile()})`); return; }
  console.log(`서버:     ${config.serverUrl}`);
  console.log(`deviceId: ${config.deviceId}`);
  console.log(`기기명:   ${config.deviceName}`);
  const tmux = runnerCore.pty.findTmux();
  console.log(`tmux:     ${tmux || '❌ 미설치 (brew install tmux)'}`);
}

function cmdUnpair() {
  // 자격만 삭제, serverUrl 은 보존 — 재로그인이 같은 서버(prod 등)를 계속 향하게.
  //  (전부 지우면 dev 빌드가 localhost 기본값으로 떨어져 웹 로그인이 로컬 프론트를 연다 — 실측)
  if (configLib.clearCredentials()) console.log('로컬 자격을 삭제했습니다. (서버측 기기 해제는 앱에서)');
  else console.log('삭제할 설정이 없습니다.');
  // 우리가 설치한 cpt 스킬 스텁도 정리(순수 add 를 되돌린다).
  try { if (runnerCore.skills.removeSkillStub()) console.log('cpt 스킬 스텁을 제거했습니다.'); } catch (_) { /* noop */ }
}

// 초기 세팅 도우미 — macOS 권한(전체 디스크 접근) 안내/설정창 열기.
//  목적: 외부에서 모바일로 작업할 때 macOS 폴더 접근 프롬프트가 안 뜨도록 초기에 한 번 정리.
//  (워크스페이스 위치는 항상 사용자가 직접 선택 — 권장 폴더 자동 생성 없음)
function cmdSetup() {
  const { execFile } = require('child_process');
  console.log('📂 (선택) 어디서든 파일 접근 프롬프트를 아예 없애려면 — 지금 이 터미널 앱에 "전체 디스크 접근"을 켜세요:');
  console.log('   시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 → (터미널/iTerm 등) 켜기 → 터미널 재시작');
  console.log('   설정창을 엽니다…');
  if (process.platform === 'darwin') {
    execFile('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'], () => {});
  }
  console.log('');
  const tmux = runnerCore.pty.findTmux();
  console.log(`tmux: ${tmux || '❌ 미설치 → brew install tmux'}`);
  const cfg = configLib.load();
  console.log(`페어링: ${cfg && cfg.deviceToken ? '✅ 완료' : '❌ 아직 → node index.js pair --server <URL>'}`);
}

const cmd = process.argv[2];
(async () => {
  switch (cmd) {
    case 'pair': await cmdPair(); break;
    case 'pair-session': await cmdPairSession(); break;
    case 'pair-claim': await cmdPairClaim(); break;
    case 'pair-wait': await cmdPairWait(); break;
    case 'run': cmdRun(); break;
    case 'status': cmdStatus(); break;
    case 'setup': cmdSetup(); break;
    case 'unpair': cmdUnpair(); break;
    default:
      console.log(`CodingPT PC 에이전트 v${VERSION}`);
      console.log('사용법: node index.js <pair [--server URL] | run | status | setup | unpair>');
      process.exit(cmd ? 1 : 0);
  }
})().catch((e) => { console.error('오류:', e.message); process.exit(1); });
