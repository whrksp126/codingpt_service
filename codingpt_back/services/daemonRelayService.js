/**
 * BYO-PC 데몬 릴레이 — "교환원"
 *
 * 사용자 PC의 codingpt_daemon 은 인바운드 포트를 열지 않는다. 대신 데몬이 back 으로
 * 아웃바운드 WS 를 먼저 걸어 상시 대기하고, 앱이 터미널을 열면 back 이 그 연결로
 * 지시(stream_open)를 보내 데몬이 스트림 전용 WS 를 추가로 다이얼(dial-back)한다.
 *
 *  · 제어 채널: GET /api/daemon/connect  (Bearer deviceToken, JSON 메시지)
 *  · 스트림   : GET /api/daemon/stream/:streamToken  (데몬→back, 스트림당 1개)
 *  · 앱 터미널: GET /api/daemon/terminal/:token  (앱→back, 불투명 토큰 — terminalProxyController 패턴)
 *
 * 와이어 계약(앱↔데몬 PTY)은 기존 termproxy 와 동일: 바이너리=stdin, 텍스트 JSON
 * {type:'resize',cols,rows}=리사이즈, PTY 출력은 raw 그대로 → 앱 TerminalWebView 무수정.
 *
 * ToS 경계: 이 릴레이를 지나는 것은 터미널 표시 바이트뿐이다. 사용자 claude 의
 * API 요청/자격증명은 PC→Anthropic 직결이며 우리 인프라를 거치지 않는다.
 *
 * 단일 back 인스턴스 전제(인메모리 Map — pendingPermissions 와 동일).
 */
const crypto = require('crypto');
const http = require('http');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { DaemonDevice } = require('../models');
const { SERVER_CAPS } = require('../config/caps');
const lanDirect = require('./lanDirectService');
const lanCfg = require('../config/lanDirect');
// (구) pushService 직접 발송(maybePush)은 제거 — FCM 은 notificationService.createNotification 내부에서 한 번만.

const wss = new WebSocket.Server({ noServer: true });

const STREAM_OPEN_TIMEOUT_MS = 10 * 1000; // stream_open 지시 후 데몬 dial-back 대기
const RPC_TIMEOUT_MS = 15 * 1000; // fs RPC 응답 대기
const TERM_TOKEN_TTL_MS = 60 * 60 * 1000; // 앱 터미널 토큰 1시간(접근 시 갱신)
const PING_INTERVAL_MS = 30 * 1000; // Cloudflare 유휴 WS ~100s 컷 대비
const LAST_SEEN_FLUSH_MS = 60 * 1000; // last_seen_at DB 반영 주기
const AGENT_BUF_MAX = 1000;             // 채널별 롤링 버퍼 상한(계약 §2.3)
const AGENT_BUF_TTL_MS = 5 * 60 * 1000; // 또는 최근 5분(둘 중 큰 쪽 유지)
// e2ee.begin 선협상 RPC(기능2 D단계) — 토큰 발급 경로에 얹히므로 기본 15s 보다 짧게 잡는다.
//  실패해도 토큰은 정상 발급되고 평문으로 내려가므로, 여기서 오래 기다릴 이득이 없다.
const E2EE_BEGIN_TIMEOUT_MS = 8 * 1000;

// userId(str) → { runners: Map(deviceId → conn), activeRunnerId }  (M5: 로컬+클라우드 러너 다중화)
//   conn = { deviceId, kind:'local'|'cloud', deviceName, platform, daemonVersion, ws, connectedAt, lastSeenFlushedAt, rpcSeq, pendingRpc }
//   MVP 원칙 "한 번에 하나의 활성 타겟" → 러너별로 연결은 유지하되 RPC/스트림은 activeRunnerId 로만 라우팅.
//   핸드오프(Slice4)가 setActiveRunner 로 활성 러너를 전환한다.
const connections = new Map();

// 사용자 엔트리 확보(없으면 생성).
function userEntry(userId, create) {
  const key = String(userId);
  let e = connections.get(key);
  if (!e && create) { e = { runners: new Map(), activeRunnerId: null }; connections.set(key, e); }
  return e || null;
}
// RPC/스트림 대상 러너 선택 — 기본은 활성 러너. opts.runnerId/opts.kind 로 특정 러너 지정 가능.
function pickConn(userId, opts) {
  const e = userEntry(userId, false);
  if (!e || e.runners.size === 0) return null;
  if (opts && opts.runnerId != null) return e.runners.get(Number(opts.runnerId)) || null;
  if (opts && opts.kind) { for (const c of e.runners.values()) if (c.kind === opts.kind) return c; return null; }
  return e.runners.get(e.activeRunnerId) || null;
}
/**
 * 대상 호스트가 hello 로 광고한 E2EE 열쇠 세대. 0 = 열쇠 없음/광고 안 함(구 데몬), null = 미연결.
 *  ★ 이 값은 **광고값**일 뿐이다 — 서버는 열쇠를 모르므로 "열 수 있는가"의 판정 근거가 될 수 없다.
 *    봉투 프록시가 **명백히 낡은 세대**(env.epoch < 이 값)만 미리 자르는 데 쓴다(정본 판정은 데몬).
 */
function hostE2eeEpoch(userId, opts) {
  const conn = pickConn(userId, opts);
  if (!conn) return null;
  return conn.e2eeEpoch || 0;
}
// 활성 러너 전환(핸드오프). 대상 러너가 연결돼 있어야 성공.
function setActiveRunner(userId, runnerId) {
  const e = userEntry(userId, false);
  if (!e || !e.runners.has(Number(runnerId))) return false;
  e.activeRunnerId = Number(runnerId);
  return true;
}
// 연결된 러너 목록(상태/핸드오프 UI 용).
function listRunners(userId) {
  const e = userEntry(userId, false);
  if (!e) return [];
  return [...e.runners.values()].map((c) => ({
    deviceId: c.deviceId, kind: c.kind, deviceName: c.deviceName,
    platform: c.platform, active: c.deviceId === e.activeRunnerId, connectedAt: c.connectedAt,
    caps: c.caps || [], // 진단용(hello.caps). 구 데몬은 [] — 구 클라이언트는 이 필드를 무시한다.
    e2eeEpoch: c.e2eeEpoch || 0, // 호스트의 열쇠 세대(0=없음). 클라 잠금 배지/게이팅 판정용.
    // LAN 직결 가능성(주소 신고 + caps + 서버 스위치 전부 참). 클라가 grant 왕복 없이 "시도할 가치"를
    //  판단하는 힌트다(값은 절대 주소를 노출하지 않는다 — 주소는 grant 응답에서만).
    lanCapable: !!(c.lan && (c.caps || []).includes('lan.v1') && lanCfg.lanEnabled()),
    lanEpoch: c.lanEpoch || 0,
    // 자동화 번들 F4(power.v1) — 데몬 runner_busy/hello 신고. 서버가 아는 건 이 불리언 2개뿐(§12-1).
    busy: !!c.busy, awake: !!c.awake,
  }));
}
// 연결된 클라우드 러너 목록(동면 스위퍼용) — 활동시각/바쁨 상태 포함.
function listCloudRunners() {
  const out = [];
  for (const [userId, entry] of connections) {
    for (const conn of entry.runners.values()) {
      if (conn.kind !== 'cloud') continue;
      out.push({
        userId: Number(userId),
        deviceId: conn.deviceId,
        lastActivityAt: conn.lastActivityAt || conn.connectedAt,
        hasLiveTerminal: (conn.liveTerminals || 0) > 0,
        hasInflight: conn.pendingRpc.size > 0,
      });
    }
  }
  return out;
}

// streamToken → { userId, kind, resolve, reject, timer }
const pendingStreams = new Map();
// 앱 터미널 토큰 → { userId, expiresAt }
const termTokens = new Map();
// userId(str) → Set<res>  파일 변경 이벤트 SSE 구독자(앱). 데몬 fs_event 를 여기로 broadcast.
const eventClients = new Map();
// ── 에이전트 이벤트 채널(M3-1) — WSS 다중화 + 롤링 버퍼(리플레이) ──
// userId(str) → { seq, items:[{rseq, at, payload}] }  릴레이 롤링 버퍼(agent 채널). SSE 와 병행.
const agentBuf = new Map();
// userId(str) → Set<ws>  에이전트 이벤트 WSS 구독자(앱).
const agentWsClients = new Map();

const SECRET = process.env.PREVIEW_TOKEN_SECRET || process.env.JWT_SECRET || 'cpt-preview-secret';

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

// 상대가 보낸 caps 배열 정규화(hello / ui_hello 공용) — 배관이므로 절대 throw 하지 않는다.
//  신뢰 경계: caps 는 인증된 상대가 보내지만 "자기 신고" 값이므로 그대로 저장/에코하지 않는다.
//  문자열만·길이 상한·중복 제거·개수 상한(로그/응답이 비대해지는 것과 메모리 증식을 동시에 막음).
//  배열이 아니거나(구버전=필드 부재) 전부 버려지면 [] → 게이팅은 자동으로 "기존 동작" 폴백.
const CAPS_MAX = 32;
function normCaps(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const c of v) {
    if (typeof c !== 'string') continue;
    const s = c.trim().slice(0, 64);
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= CAPS_MAX) break;
  }
  return out;
}

// ui_hello.uiCmds 정규화 — "이 화면이 실행할 수 있는 ui_command 이름들".
//  ★ 미신고(구 클라)와 빈 배열은 다르다: 미신고 = null = "모름"(기존 동작 폴백),
//   빈 배열 = "아무것도 못 함"(그 화면은 명령 대상에서 제외). 이 구분이 없으면 구 클라가
//   전부 후보에서 빠지거나 반대로 무능한 화면이 계속 선택된다.
const UI_CMDS_MAX = 64;
function normCmdNames(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const c of v) {
    if (typeof c !== 'string') continue;
    const s = c.trim().slice(0, 64);
    if (!s || out.includes(s)) continue;
    out.push(s);
    if (out.length >= UI_CMDS_MAX) break;
  }
  return out;
}

// 그 화면이 이 명령을 실행할 수 있는가. 'browser.*' 처럼 접두사 계열 신고를 지원한다.
//  미신고(null)는 **모름 → 가능으로 간주**한다(구 클라 배제 금지 — 무마찰 불변식).
function clientCanRun(meta, cmd) {
  const list = meta && meta.uiCmds;
  if (!Array.isArray(list)) return true;
  if (list.includes(cmd)) return true;
  const dot = String(cmd || '').indexOf('.');
  if (dot > 0 && list.includes(cmd.slice(0, dot) + '.*')) return true;
  return false;
}

// ── 제어 채널 ─────────────────────────────────────────────────────────

// 인증 실패 negative cache — 폐기 토큰의 구버전 데몬(401 을 무시하고 백오프 없이 재시도하는
//  옛 바이너리)이 초 단위로 두드려도 DB 조회·로그 없이 즉시 401 로 쳐낸다. 해시키라 원문 무보관.
const authFailCache = new Map(); // tokenHash → expiresAt
const AUTH_FAIL_TTL_MS = 60 * 1000;

// GET /api/daemon/connect 업그레이드. Bearer deviceToken 을 DB 해시 대조로 인증.
async function handleControlUpgrade(req, socket, head) {
  socket.on('error', () => { /* 인증 중 끊김 무시 */ });
  let device = null;
  let tokenHash = null;
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (token) {
      tokenHash = sha256(token);
      const failUntil = authFailCache.get(tokenHash);
      if (failUntil && failUntil > Date.now()) {
        try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch (_) { /* noop */ }
        try { socket.destroy(); } catch (_) { /* noop */ }
        return;
      }
      device = await DaemonDevice.findOne({ where: { token_hash: tokenHash, revoked_at: null } });
    }
  } catch (e) {
    console.error('[daemonRelay] 제어 채널 인증 오류:', e.message);
    tokenHash = null; // DB 일시 오류 — "토큰 무효" 로 오인해 캐시(60s 차단)하지 않는다
  }
  if (!device) {
    // 401 을 명시 응답 — 삭제/해제된 deviceToken 의 데몬이 이를 보고 재연결 폭주를 멈춘다
    //  (그냥 destroy 하면 데몬이 일시 네트워크 오류로 오인해 영원히 재시도).
    if (tokenHash) {
      if (authFailCache.size > 1000) authFailCache.clear(); // 무한 성장 방지(악의적 난수 토큰)
      authFailCache.set(tokenHash, Date.now() + AUTH_FAIL_TTL_MS);
    }
    try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch (_) { /* noop */ }
    try { socket.destroy(); } catch (_) { /* noop */ }
    return;
  }
  if (tokenHash) authFailCache.delete(tokenHash); // 재페어링 등으로 유효해진 토큰 즉시 회복

  wss.handleUpgrade(req, socket, head, (ws) => registerControl(ws, device));
}

function registerControl(ws, device) {
  const userId = String(device.user_id);
  // 같은 PC 가 90초 유예 안에 돌아왔다 = 끊김 푸시 취소(automation-design.md §6.5/§7.2).
  clearBusyDisconnect(userId, device.id);
  const entry = userEntry(userId, true);
  // 같은 기기(deviceId) 재접속만 교체 — 다른 종류 러너(로컬↔클라우드)는 공존시킨다.
  const prevSame = entry.runners.get(device.id);
  if (prevSame) { try { prevSame.ws.close(4000, 'replaced'); } catch (_) { /* noop */ } entry.runners.delete(device.id); }

  const conn = {
    deviceId: device.id,
    kind: device.runner_kind || 'local',
    deviceName: device.device_alias || device.device_name,
    systemDeviceName: device.device_name,
    platform: device.platform,
    daemonVersion: device.daemon_version,
    caps: [],                   // 데몬이 hello.caps 로 신고한 능력(구버전 데몬 = 영구 []). 게이팅/진단용.
    // 이 호스트가 들고 있는 E2EE 열쇠 세대(hello.e2eeEpoch). 0/null = 열쇠 없음(구 데몬 포함).
    //  클라이언트가 "내 grant epoch == 호스트 epoch" 인지 보고 봉인 여부를 정하는 근거(§2.8).
    e2eeEpoch: 0,
    // LAN 직결(기능4) — 데몬이 hello.lan / lan_update 로 신고한 사설 IP 후보 + 리스너 포트.
    //  **DB 에 넣지 않는다**(LAN IP 는 휘발성이고 마이그레이션 가치가 없다 — 설계 §2.5).
    //  null = 구 데몬 또는 CPT_LAN=0 → grant 라우트가 404 LAN_UNSUPPORTED 로 릴레이 유지.
    lan: null,
    lanEpoch: 0,                // 주소가 바뀔 때마다 +1 — 클라이언트의 재승격(revival) 트리거
    machineId: '',              // 데몬 머신 영속 id(옵셔널) — 클라가 네트워크 지문을 기기별로 묶는 데 씀
    ws,
    connectedAt: Date.now(),
    lastSeenFlushedAt: 0,
    lastActivityAt: Date.now(), // M5 Slice3: 동면 스위퍼가 쓰는 활동시각(RPC/스트림/인바운드 메시지 시 갱신). keepalive 는 활동 아님.
    liveTerminals: 0,           // 이 러너로 열린 앱 PTY 터미널 수(>0 이면 동면 금지).
    rpcSeq: 0,
    pendingRpc: new Map(), // id → { resolve, reject, timer }
    // 자동화 번들 F4 — 데몬 runner_busy {busy, awake} / hello 동봉값. busy = 에이전트 작업 활성,
    //  awake = 잠자기 방지 층이 켜져 있음. 끊김 푸시(pc_disconnected)의 유일한 근거(§6.5).
    busy: false,
    awake: false,
    busyAt: 0,
    busyFanAt: null,   // 마지막 runner_status(busy) 팬아웃 시각(null=아직 없음) — 10s 스로틀
    busyFanTimer: null, // 스로틀 창 안에 들어온 값의 후행 팬아웃(마지막 값만)
  };
  entry.runners.set(device.id, conn);
  // 활성 러너가 없거나 죽었으면 이 러너를 활성으로(로컬-우선 기본 동작 보존). 핸드오프는 명시적으로만.
  if (entry.activeRunnerId == null || !entry.runners.has(entry.activeRunnerId)) entry.activeRunnerId = device.id;
  console.log(`[daemonRelay] 러너 연결 userId=${userId} kind=${conn.kind} device=${device.device_name}(#${device.id}) active=${entry.activeRunnerId}`);
  touchLastSeen(conn, true);
  clearHostUpdating(device.id); // 돌아왔으면 표식 소멸(다음 끊김을 업데이트로 오인하지 않게)
  // 새 버전으로 돌아왔으니 "적용 대기" 도 소멸한다. 남겨 두면 폰에 이미 적용한 업데이트 버튼이
  //  계속 떠 있고, 눌러도 아무 일이 없다(PC 는 최신이라 준비된 바이트가 없다).
  updateReadyHosts.delete(device.id);
  fanoutRunnerStatus(userId, { deviceId: conn.deviceId, online: true, kind: conn.kind, deviceName: conn.deviceName, e2eeEpoch: conn.e2eeEpoch || 0 });

  let alive = true;
  ws.on('pong', () => { alive = true; touchLastSeen(conn, false); });
  const ka = setInterval(() => {
    if (!alive) { try { ws.terminate(); } catch (_) { /* noop */ } return; }
    alive = false;
    try { ws.ping(); } catch (_) { /* noop */ }
  }, PING_INTERVAL_MS);

  ws.on('message', (data, isBinary) => {
    if (isBinary) return; // 제어 채널은 JSON 텍스트만
    let msg = null;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    conn.lastActivityAt = Date.now(); // 인바운드 메시지(rpc_result/agent_event/fs_event/sync_event 등)=러너 활동 → 동면 방지.
    if (msg.type === 'hello') {
      // 데몬 메타 갱신(버전업 반영). 이름/플랫폼/버전은 hello 가 정본.
      if (msg.deviceName) {
        conn.systemDeviceName = String(msg.deviceName).slice(0, 128);
        if (!device.device_alias) conn.deviceName = conn.systemDeviceName;
      }
      if (msg.platform) conn.platform = String(msg.platform).slice(0, 32);
      if (msg.daemonVersion) conn.daemonVersion = String(msg.daemonVersion).slice(0, 32);
      // capability 협상(설계 §2-(d)) — 옵셔널 필드. 구버전 데몬은 안 보내므로 caps 가 [] 로 남고,
      //  교집합 게이팅이 자동으로 "기존 동작" 폴백이 된다(여기서 아무 기능도 켜지 않는다 = 배관만).
      //  hello 는 재연결·버전업마다 다시 오므로 그때마다 최신 신고로 덮는다(부재 시엔 유지하지 않고 비움 —
      //  다운그레이드 설치 후에도 상태가 남지 않게).
      if ('caps' in msg) conn.caps = normCaps(msg.caps);
      // E2EE 열쇠 세대 신고(옵셔널) — 구 데몬은 안 보내므로 0 유지 = "열쇠 없음" 판정 → 평문 폴백.
      //  hello 는 연결 팬아웃 "뒤"에 오므로, 값이 바뀌면 runner_status 를 한 번 더 쏴 잠금 배지를 갱신한다
      //  (안 하면 클라 배지가 재접속까지 0 으로 고착 — GET /status 재조회만으로 회복되던 stale).
      if ('e2eeEpoch' in msg) {
        const nextEpoch = Number.isInteger(msg.e2eeEpoch) && msg.e2eeEpoch > 0 ? msg.e2eeEpoch : 0;
        if (nextEpoch !== conn.e2eeEpoch) {
          conn.e2eeEpoch = nextEpoch;
          fanoutRunnerStatus(userId, { deviceId: conn.deviceId, online: true, kind: conn.kind, deviceName: conn.deviceName, e2eeEpoch: nextEpoch });
        }
      }
      // LAN 직결 주소 신고(옵셔널·additive) — 구 데몬은 필드가 없어 lan 이 null 로 남는다(= 릴레이만).
      //  hello 는 재연결/버전업마다 오므로 그때마다 최신 신고로 덮는다(다운그레이드 후 유령 주소 방지).
      if ('lan' in msg) applyLanInfo(userId, conn, msg.lan);
      if (typeof msg.machineId === 'string') conn.machineId = msg.machineId.slice(0, 64);
      // F4 — hello 동봉 busy/awake(옵셔널, 구 데몬은 없음 = false 유지). 값이 바뀌면 runner_status 로 알린다.
      if ('busy' in msg || 'awake' in msg) applyRunnerBusy(userId, conn, msg);
      DaemonDevice.update(
        { device_name: conn.systemDeviceName || conn.deviceName, platform: conn.platform, daemon_version: conn.daemonVersion, updated_at: new Date() },
        { where: { id: conn.deviceId } }
      ).catch(() => { /* noop */ });
      if (conn.caps.length) console.log(`[daemonRelay] 데몬 caps device=#${conn.deviceId} v=${conn.daemonVersion} caps=${conn.caps.join(',')}`);
      // serverCaps 는 additive — 구 데몬의 hello_ack 핸들러는 serverTime 만 읽고 나머지를 무시한다.
      try { ws.send(JSON.stringify({ type: 'hello_ack', serverTime: new Date().toISOString(), serverCaps: SERVER_CAPS })); } catch (_) { /* noop */ }
      // 이 호스트의 유령 승인 카드 청소 예약 — 데몬은 hello 직후 살아 있는 슬롯을 재광고(resync)
      //  하므로, 유예 뒤에도 재광고 안 된 이 호스트의 레코드는 죽은 요청이다(approvalService 주석).
      try { require('./approvalService').onHostConnected(userId, conn.deviceId); } catch (_) { /* 배관 실패 무해 */ }
      return;
    }
    if (msg.type === 'lan_update') {
      // 인터페이스 변경/리스너 재바인딩 — 데몬이 주소가 바뀔 때만 보낸다(30s 폴링 diff).
      applyLanInfo(userId, conn, msg.lan);
      return;
    }
    if (msg.type === 'runner_busy') {
      // F4(power.v1) — {type:'runner_busy', busy, awake, at}. 불리언 강제, 내용 0(§12-1).
      applyRunnerBusy(userId, conn, msg, true);
      return;
    }
    if (msg.type === 'stream_fail' && msg.streamToken) {
      const pending = pendingStreams.get(msg.streamToken);
      if (pending) {
        pendingStreams.delete(msg.streamToken);
        clearTimeout(pending.timer);
        pending.reject(new Error(msg.message || '데몬이 스트림을 열지 못했습니다.'));
      }
      return;
    }
    if (msg.type === 'rpc_result' && msg.id != null) {
      const pending = conn.pendingRpc.get(msg.id);
      if (pending) {
        conn.pendingRpc.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.result);
        // 데몬이 보낸 code 를 보존한다 — 호출측(예: 승인 중복 응답 → 409)이 메시지 문구를 정규식으로
        //  추측하지 않고 코드로 분기할 수 있게. 구버전 데몬은 code 를 안 보내므로 undefined 로 남는다.
        else pending.reject(Object.assign(new Error(msg.error || 'RPC 실패'), msg.code ? { code: String(msg.code) } : {}));
      }
      return;
    }
    if (msg.type === 'fs_event') {
      broadcastEvent(userId, { type: 'fs_event', event: msg.event, path: msg.path });
      return;
    }
    if (msg.type === 'agent_event') {
      // BYO 에이전트 이벤트(agent_init/text/tool_use/permission_request/done/…) — 앱에 팬아웃.
      // 순서는 데몬 seq(세션별)로 보장. M3-1: SSE(기존)와 WSS(버퍼+리플레이) 양쪽으로 내보낸다.
      // E2EE(기능2) 봉투화 대비 — 데몬이 `env`(봉인된 원래 event) + `hint`(평문 최소 요약)를 보낼 수 있다.
      //  · env/hint 는 additive: 구 데몬은 event 만 보내고, 구 클라이언트는 모르는 필드를 무시한다.
      //  · 서버는 env 를 **해석하지 않는다**(그대로 중계). 라우팅/알림은 평문 hint 로만 한다.
      const hint = msg.hint && typeof msg.hint === 'object' ? msg.hint : null;
      const payload = {
        type: 'agent_event', sessionId: msg.sessionId, seq: msg.seq, event: msg.event,
        ...(typeof msg.env === 'string' ? { env: msg.env } : {}),
        ...(hint ? { hint } : {}),
      };
      broadcastEvent(userId, payload);   // SSE(기존, 폴백)
      pushAgentEvent(userId, payload);   // WSS 버퍼 + 라이브(리플레이용 rseq 부여)
      // 알림 영속화 + 팬아웃 + (미접속 시) FCM. 봉인 모드에선 event 가 없으므로 hint 가 정본이고,
      //  hint 가 없으면 기존 경로(event)로 폴백한다 = 구 데몬 회귀 0.
      if (!hint && typeof msg.env === 'string') warnMissingHint(userId, msg.sessionId);
      maybeNotify(userId, msg.sessionId, hint || msg.event);
      return;
    }
    if (msg.type === 'chat_event') {
      // 트랜스크립트(채팅) 델타 — 데몬 tail 이 밀어주는 라이브 힌트. **버퍼링·알림 금지**:
      //  agentBuf 에 넣으면 초당 수십 건의 델타가 알림 리플레이 항목을 즉시 축출하고(§5-4),
      //  maybeNotify 를 타면 훅 알림과 이중 발사된다(§5-3). 캐치업은 데몬 chat.since pull 이 정본.
      fanoutChatEvent(userId, msg);
      return;
    }
    if (msg.type === 'conv_event') {
      // 채팅 v2(구조화 대화) 라이브 프레임 — 토큰 델타가 50ms 간격으로 온다. chat_event 와 같은 규율:
      //  **버퍼링·알림 금지**(agentBuf 축출 방지 / 알림은 데몬이 POST /api/notifications 로 따로 만든다 —
      //  한 사실에 통로 하나, chat-v2-design.md §3·§7). push 는 힌트, 정본은 conv.since pull.
      //  게이트는 서버 킬스위치뿐이다(CONV_ENABLED=0 이면 중계하지 않는다). 데몬 hello.caps 에 conv.v1 이
      //  없어도 막지 않는다 — caps 는 연결 시 1회 신고라 커넥션별 하드 게이트는 조용한 영구 유실을 만든다
      //  (config/caps.js ★②). 다른 프레임(chat_event/agent_state/runner_busy)도 conn.caps 로 막지 않는다.
      if (SERVER_CAPS.includes('conv.v1')) fanoutConvEvent(userId, conn, msg);
      return;
    }
    if (msg.type === 'agent_state') {
      // 에이전트 상태(기능3 2단계) — 훅/워치가 만든 (cwd,win) 단위 순수 메타데이터.
      //  **버퍼링·알림 금지**: chat_event 와 같은 이유로 agentBuf 에 넣지 않는다(초당 수 건의 상태
      //  프레임이 알림 리플레이 항목을 축출한다). 요약/본문은 알림 경로가 이미 담당하고 여기엔 없다.
      //  검증 실패는 조용히 버리지 않고 한 번 경고한다 — 이 프레임이 죽으면 증상이 "5~9초 폴백이
      //  그대로인데 구현은 완료된 것처럼 보임" 이라 로그가 유일한 단서다.
      const ev = normAgentState(msg.event || msg);
      if (!ev) { warnBadAgentState(userId, msg); return; }
      fanoutAgentState(userId, conn, ev);
      return;
    }
    if (msg.type === 'sync_event') {
      // 동기화 이벤트(sync_status/sync_progress/sync_conflict) — 앱에 팬아웃.
      //  버퍼링하지 않는다(오래된 sync_conflict 리플레이로 해결된 충돌 시트가 되살아나는 것 방지).
      fanoutSyncEvent(userId, msg.event);
      return;
    }
    if (msg.type === 'ui_command') {
      // 데몬(cpt CLI)→UI 클라이언트 커맨드 중계 — 결과(ui_result)는 요청이 온 이 conn 으로 회신.
      handleUiCommand(userId, conn, msg);
      return;
    }
  });

  const cleanup = () => {
    clearInterval(ka);
    if (conn.busyFanTimer) { clearTimeout(conn.busyFanTimer); conn.busyFanTimer = null; }
    // 미해결 RPC 는 실패로 정리(무한 대기 방지).
    for (const [, p] of conn.pendingRpc) { clearTimeout(p.timer); try { p.reject(new Error('DAEMON_OFFLINE')); } catch (_) { /* noop */ } }
    conn.pendingRpc.clear();
    // 이 데몬 conn 이 기다리던 ui_command 응답은 회신처가 사라짐 → 타이머만 정리하고 폐기.
    for (const [uiId, p] of uiPending) {
      if (p.conn === conn) { clearTimeout(p.timer); uiPending.delete(uiId); }
    }
    const entry = connections.get(userId);
    if (entry && entry.runners.get(conn.deviceId) === conn) {
      entry.runners.delete(conn.deviceId);
      // 활성 러너가 끊겼으면 남은 러너로 이전(있으면), 없으면 null.
      if (entry.activeRunnerId === conn.deviceId) {
        entry.activeRunnerId = entry.runners.size ? entry.runners.keys().next().value : null;
      }
      if (entry.runners.size === 0) connections.delete(userId);
      console.log(`[daemonRelay] 러너 연결 종료 userId=${userId} kind=${conn.kind} device=#${conn.deviceId} aliveMs=${Date.now() - conn.connectedAt} 남은러너=${entry.runners.size}`);
      // 직전에 "업데이트로 내려간다" 고 알려 왔으면 사유를 실어 보낸다 — 클라가 일반 연결 끊김이
      //  아니라 "업데이트 중, 곧 다시 연결" 로 보여 준다. 구 클라는 모르는 필드를 무시한다.
      const upd = takeHostUpdating(conn.deviceId);
      fanoutRunnerStatus(userId, {
        deviceId: conn.deviceId, online: false, kind: conn.kind, deviceName: conn.deviceName,
        ...(upd ? { reason: 'updating', toVersion: upd.version } : {}),
      });
      // 작업 중이던 PC 가 끊겼다 → 90초 유예 뒤 pc_disconnected 푸시(재접속하면 registerControl 이 취소).
      //  업데이트 재시작(upd)은 예고된 끊김이라 제외. 교체(replaced)된 옛 conn 은 이 블록에 오지 않는다.
      if (conn.busy && !upd) armBusyDisconnect(userId, conn.deviceId, conn.deviceName);
    }
    // 이 호스트의 에이전트 상태 라스트-스테이트는 폐기한다 — 오프라인 호스트의 'working' 을
    //  다음 ui_hello 에 리플레이하면 폰이 "아직 돌고 있음"으로 오판하고 폴백이 영구 비활성된다.
    forgetAgentStatesOf(userId, conn.deviceId);
    DaemonDevice.update({ last_seen_at: new Date() }, { where: { id: conn.deviceId } }).catch(() => { /* noop */ });
  };
  ws.on('close', cleanup);
  ws.on('error', (e) => { console.log(`[daemonRelay] 제어 WS 오류 userId=${userId}: ${e && e.message}`); cleanup(); });
}

// ── F4 PC 깨어 있기: runner_busy 수신 + 끊김 푸시(automation-design.md §6.5·§7.2) ─────────────
const BUSY_FANOUT_THROTTLE_MS = 10 * 1000;   // 10s 안 중복 팬아웃은 마지막 값만
const BUSY_DISCONNECT_GRACE_MS = 90 * 1000;  // 작업 중 끊김 → 이만큼 기다렸다가 푸시(재접속 시 취소)
const busyTimers = new Map();                // `${userId}|${deviceId}` → Timeout (approvalService hostSweepTimers 패턴)

function busyStatusEvent(conn) {
  return {
    deviceId: conn.deviceId, online: true, kind: conn.kind, deviceName: conn.deviceName,
    e2eeEpoch: conn.e2eeEpoch || 0, busy: !!conn.busy, awake: !!conn.awake,
  };
}
// fromFrame=true(runner_busy) 는 항상 팬아웃 후보, hello 는 값이 바뀐 경우만.
function applyRunnerBusy(userId, conn, msg, fromFrame) {
  const busy = 'busy' in msg ? msg.busy === true : conn.busy;
  const awake = 'awake' in msg ? msg.awake === true : conn.awake;
  const changed = busy !== conn.busy || awake !== conn.awake;
  conn.busy = busy;
  conn.awake = awake;
  conn.busyAt = Date.now();
  if (!fromFrame && !changed) return;
  const now = Date.now();
  const wait = conn.busyFanAt == null ? 0 : conn.busyFanAt + BUSY_FANOUT_THROTTLE_MS - now;
  if (wait <= 0) {
    conn.busyFanAt = now;
    fanoutRunnerStatus(userId, busyStatusEvent(conn));
    return;
  }
  if (conn.busyFanTimer) return; // 후행 타이머가 발화 시점의 최신 값을 보낸다
  conn.busyFanTimer = setTimeout(() => {
    conn.busyFanTimer = null;
    const e = connections.get(String(userId));
    if (!e || e.runners.get(conn.deviceId) !== conn) return; // 이미 끊김/교체
    conn.busyFanAt = Date.now();
    fanoutRunnerStatus(userId, busyStatusEvent(conn));
  }, wait);
  if (conn.busyFanTimer.unref) conn.busyFanTimer.unref();
}
function clearBusyDisconnect(userId, deviceId) {
  const key = `${userId}|${deviceId}`;
  const t = busyTimers.get(key);
  if (t) { clearTimeout(t); busyTimers.delete(key); }
}
function armBusyDisconnect(userId, deviceId, deviceName) {
  const key = `${userId}|${deviceId}`;
  const prev = busyTimers.get(key);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    busyTimers.delete(key);
    const name = String(deviceName || 'PC').slice(0, 64);
    console.log(`[daemonRelay] 작업 중 끊김 푸시 userId=${userId} device=#${deviceId}`);
    let svc = null;
    try { svc = require('./notificationService'); } catch (_) { return; } // lazy — 순환 require
    Promise.resolve()
      .then(() => svc.createNotification(Number(userId), {
        source: 'system',
        kind: 'pc_disconnected',
        title: 'PC 연결이 끊겼어요',
        subtitle: `${name} · 작업이 진행 중이었어요`,
        deeplink: `codingpt://tasks?host=${deviceId}`,
        pushGate: 'ignore-pc-active',
        push: { data: { hostDeviceId: String(deviceId) } },
      }))
      .catch((e) => console.warn('[daemonRelay] pc_disconnected 알림 실패:', e && e.message));
  }, BUSY_DISCONNECT_GRACE_MS);
  if (t.unref) t.unref();
  busyTimers.set(key, t);
}

function touchLastSeen(conn, force) {
  const now = Date.now();
  if (!force && now - conn.lastSeenFlushedAt < LAST_SEEN_FLUSH_MS) return;
  conn.lastSeenFlushedAt = now;
  DaemonDevice.update({ last_seen_at: new Date() }, { where: { id: conn.deviceId } }).catch(() => { /* noop */ });
}

// ── 스트림(dial-back) ─────────────────────────────────────────────────

// 제어 채널로 stream_open 지시 → 데몬이 /api/daemon/stream/:token 으로 다이얼 → 그 WS resolve.
function openStream(userId, kind, params, opts) {
  const conn = pickConn(userId, opts); // 기본=활성 러너
  if (!conn) return Promise.reject(new Error('DAEMON_OFFLINE'));
  conn.lastActivityAt = Date.now(); // 스트림 오픈=활동
  const streamToken = 'ds-' + crypto.randomBytes(18).toString('hex');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingStreams.delete(streamToken);
      reject(new Error('데몬이 응답하지 않습니다(스트림 타임아웃).'));
    }, STREAM_OPEN_TIMEOUT_MS);
    pendingStreams.set(streamToken, { userId: String(userId), kind, resolve, reject, timer });
    try {
      conn.ws.send(JSON.stringify({ type: 'stream_open', streamToken, kind, params: params || {} }));
    } catch (e) {
      clearTimeout(timer);
      pendingStreams.delete(streamToken);
      reject(new Error('데몬 제어 채널 전송 실패: ' + e.message));
    }
  });
}

// ── fs RPC ────────────────────────────────────────────────────────────
// 제어 채널로 {type:'rpc'} 를 보내고 {type:'rpc_result'} 를 id 로 매칭해 Promise resolve.
function callRpc(userId, method, params, timeoutMs, opts) {
  const conn = pickConn(userId, opts); // 기본=활성 러너(로컬/클라우드). opts.runnerId/kind 로 특정 러너 지정.
  if (!conn) return Promise.reject(new Error('DAEMON_OFFLINE'));
  conn.lastActivityAt = Date.now(); // RPC=활동
  const id = ++conn.rpcSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.pendingRpc.delete(id);
      reject(new Error('데몬이 응답하지 않습니다(RPC 타임아웃).'));
    }, timeoutMs || RPC_TIMEOUT_MS);
    conn.pendingRpc.set(id, { resolve, reject, timer });
    try {
      conn.ws.send(JSON.stringify({ type: 'rpc', id, method, params: params || {} }));
    } catch (e) {
      clearTimeout(timer);
      conn.pendingRpc.delete(id);
      reject(new Error('데몬 제어 채널 전송 실패: ' + e.message));
    }
  });
}

// ── E2EE 스트림 선협상(기능2 D단계) ───────────────────────────────────
// 왜 "토큰 발급 시점"에 하는가: 스트림 WS 안에서 핸드셰이크를 하면 구 데몬이 그 JSON 을 셸에 그대로
//  타이핑한다(pty 텍스트 프레임 폴스루) — 인스트림 협상 영구 금지. 제어채널 RPC 로 미리 확정하므로
//  스트림이 열릴 때는 이미 세션키가 있고 첫 프레임부터 봉인된다 = **early 버퍼/bridge 로직 무수정**
//  (첫 resize 유실 = 80x24 고착 근원이라 한 줄도 건드리지 않는다).
//
// 폴백 원칙: 협상 실패는 **전부** `{e2ee:false, e2eeReason}` 이고 토큰은 정상 발급된다.
//  스트림을 죽이거나 4xx 를 던지면 "터미널이 안 열리는" 회귀가 된다(정책은 preferred 고정).
function e2eeStreamEnabled() { return SERVER_CAPS.includes('e2ee.stream.v1'); }

// 뷰어 오퍼(body.e2ee) 정규화 — 형식이 어긋나면 begin 을 시도하지 않는다.
//  ★ pub/nonce 는 **정확히 32바이트**다(X25519 공개키 · 뷰어 nonce). 데몬 beginHost 는
//    bytes(p.pub,32)/bytes(p.nonce,32) 로 잘라 길이가 다르면 E2EE_ENCODING 을 던진다
//    (runner-core/e2ee.js:112, :719-723). 문자 수만 보면 16B nonce 가 통과해 begin 왕복을 한 번
//    낭비하고, 돌아오는 건 아무 신호 없는 `e2ee:false`(= 평문 스트림)다 — "암호화를 켰는데 평문"
//    이라는, 이 라운드가 닫은 결함과 같은 형태. 여기서 접으면 왕복이 0회고 사유도
//    E2EE_BAD_OFFER 로 정확해진다.
const B64U_RE = /^[A-Za-z0-9_-]{16,512}$/;
const E2EE_OFFER_BYTES = 32;
// b64u 문자열이 정확히 len 바이트로 디코드되는지. Buffer.from(_, 'base64url') 은 관용적이라
//  (잘못된 문자를 조용히 버린다) 문자셋 검사를 **먼저** 통과시킨 뒤에만 길이를 본다.
function b64uBytesEq(s, len) {
  if (typeof s !== 'string' || !B64U_RE.test(s)) return false;
  let b = null;
  try { b = Buffer.from(s, 'base64url'); } catch (_) { return false; }
  return b.length === len;
}
function normE2eeOffer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const suite = typeof raw.suite === 'string' && raw.suite && raw.suite.length <= 32 ? raw.suite : null;
  const epoch = intOrNull(raw.epoch);
  const pub = b64uBytesEq(raw.pub, E2EE_OFFER_BYTES) ? raw.pub : null;
  const nonce = b64uBytesEq(raw.nonce, E2EE_OFFER_BYTES) ? raw.nonce : null;
  if (!suite || epoch == null || epoch <= 0 || !pub || !nonce) return null;
  return { suite, epoch, pub, nonce };
}

/**
 * 스트림 토큰 1개에 봉인 세션을 붙인다(터미널 purpose='pty' / 포워딩 purpose='tcp').
 *
 *  ★ routing·client·hostDeviceId 는 세션 트랜스크립트에 묶여 있다 — 여기서 보내는 값과 토큰에
 *    저장된 값(=스트림 오픈 때 데몬에 가는 값)이 다르면 뷰어의 confirm 검증이 실패한다.
 *    그게 다운그레이드 방어의 전부이므로, 호출부는 **토큰에 저장한 그 값**을 그대로 넘겨야 한다.
 *  ★ hostDeviceId: 클라가 명시했으면 그 값을 그대로(데몬이 자기 id 와 다르면 E2EE_HOST_MISMATCH 로
 *    거절 = 진짜 라우팅 바인딩). 미지정이면 서버가 고른 러너의 deviceId 를 쓰고 응답에 **에코**한다 —
 *    뷰어는 에코된 값으로 트랜스크립트를 만들어야 한다(미지정 = 라우팅 바인딩 포기, 봉투 RPC 의
 *    AAD 0 규칙과 같은 성질). 에코 없이 미지정을 협상하면 양쪽 트랜스크립트가 갈라져 confirm 이
 *    100% 불일치한다(= 잠금 배지는 켜지고 터미널은 안 열리는 최악의 조용한 죽음).
 * @returns {{e2ee:object}|{e2ee:false,e2eeReason:string}}
 */
async function negotiateStreamE2ee(userId, { token, purpose, offer, routing, client, hostDeviceId, opts } = {}) {
  const off = normE2eeOffer(offer);
  if (!off) return { e2ee: false, e2eeReason: 'E2EE_BAD_OFFER' };
  // 서버 caps 에 e2ee.stream.v1 이 없으면 begin 자체를 시도하지 않는다(킬스위치 즉시 반영).
  if (!e2eeStreamEnabled()) return { e2ee: false, e2eeReason: 'E2EE_UNSUPPORTED' };
  const conn = pickConn(userId, opts);
  if (!conn) return { e2ee: false, e2eeReason: 'E2EE_HOST_OFFLINE' };
  const reqHost = intOrNull(hostDeviceId);
  const effHost = reqHost != null ? reqHost : conn.deviceId;
  let answer = null;
  try {
    // begin 은 **스트림을 열 그 conn** 으로 보내야 한다(opts=토큰이 검증한 runnerId). 다른 러너로 가면
    //  sid 는 그 러너에만 등록되고 스트림은 4090 E2EE_SESSION_UNKNOWN 으로 죽는다.
    answer = await callRpc(userId, 'e2ee.begin', {
      purpose,
      transport: 'relay',
      suite: off.suite,
      epoch: off.epoch,
      pub: off.pub,
      nonce: off.nonce,
      client: client || '',
      hostDeviceId: effHost,
      routing: routing || {},
    }, E2EE_BEGIN_TIMEOUT_MS, opts);
  } catch (e) {
    // 데몬 코드(E2EE_UNSUPPORTED/E2EE_DISABLED/E2EE_SCOPE/E2EE_EPOCH_MISMATCH/E2EE_HOST_MISMATCH)가
    //  정본. 구 데몬은 code 가 없으므로 진단용 자체 코드로 대체한다.
    return { e2ee: false, e2eeReason: (e && e.code) || 'E2EE_BEGIN_FAILED' };
  }
  const sid = answer && typeof answer.sid === 'string' && answer.sid ? answer.sid : null;
  if (!sid) return { e2ee: false, e2eeReason: 'E2EE_BEGIN_FAILED' };
  const sess = (purpose === 'tcp' ? fwdTokens : termTokens).get(token);
  if (!sess) return { e2ee: false, e2eeReason: 'E2EE_TOKEN_GONE' }; // 발급 직후 만료 청소에 걸린 극단 케이스
  sess.e2ee = { sid };
  return {
    e2ee: {
      sid,
      pub: answer.pub,
      nonce: answer.nonce,
      confirm: answer.confirm,
      epoch: answer.epoch != null ? answer.epoch : off.epoch,
      suite: answer.suite || off.suite,
      hostDeviceId: effHost, // ★ 에코 — 뷰어 트랜스크립트의 hostDeviceId 는 이 값이 정본
    },
  };
}

// ── 파일 이벤트 SSE(앱 구독) ──
// client — 구독 기기 종류('pc'|'mobile', 기본 mobile). FCM 억제 판정(hasActiveMobileClient)에 사용.
function addEventClient(userId, res, client) {
  const key = String(userId);
  let set = eventClients.get(key);
  if (!set) { set = new Set(); eventClients.set(key, set); }
  res._cptClient = client === 'pc' ? 'pc' : 'mobile';
  set.add(res);
}

function removeEventClient(userId, res) {
  const key = String(userId);
  const set = eventClients.get(key);
  if (set) { set.delete(res); if (set.size === 0) eventClients.delete(key); }
}

function broadcastEvent(userId, payload) {
  const set = eventClients.get(String(userId));
  if (!set || set.size === 0) return;
  const line = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const res of set) { try { res.write(line); } catch (_) { /* noop */ } }
}

// 동기화 이벤트 팬아웃 — SSE(폴백) + WSS(현재 구독) 양쪽에 즉시 전달(버퍼/리플레이 없음).
//  프레임 형태 {type:'sync_event', event} — 앱은 이 type 을 보고 sync UI(진행/충돌 시트)를 갱신.
function fanoutSyncEvent(userId, event) {
  const payload = { type: 'sync_event', event };
  broadcastEvent(userId, payload); // SSE
  const key = String(userId);
  const set = agentWsClients.get(key);
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 앱이 지금 이벤트를 받고 있는가(WSS 또는 SSE 연결됨) — foreground 판정 근사치.
function hasActiveClient(userId) {
  const key = String(userId);
  const ws = agentWsClients.get(key);
  const sse = eventClients.get(key);
  return !!((ws && ws.size) || (sse && sse.size));
}

// 모바일 클라이언트만 접속 판정 — FCM 억제 기준(PC 만 붙어 있으면 폰엔 푸시가 가야 함).
//  WSS 는 스트림 접속 쿼리 &client= 태그, SSE 는 addEventClient 의 client 태그로 구분(기본 mobile).
function hasActiveMobileClient(userId) {
  const key = String(userId);
  const ws = agentWsClients.get(key);
  if (ws) for (const c of ws) { if (c._cptClient === 'mobile') return true; }
  const sse = eventClients.get(key);
  if (sse) for (const r of sse) { if ((r._cptClient || 'mobile') === 'mobile') return true; }
  return false;
}

// present 기기가 "최근에도 실제로 쓰이는지" 판정 창(5분). foregroundAt(포커스/포그라운드 전환 +
//  입력 활동 ui_activity 로 갱신)이 이 안이면 fresh=true. 소리(alertClientKey)는 focus 만 보지만,
//  폰 FCM 억제는 fresh 까지 본다 — 창은 포커스돼 있으나 자리를 비운 지 오래면 폰으로 넘기기 위함.
const PRESENCE_FRESH_MS = 5 * 60 * 1000;

// 알림을 보낼 "지금 사용자가 보고 있는(present) 기기" 를 고른다 — 알림 present-device 라우팅.
//  · present = ui_hello 한 접속 클라이언트 중 foreground=true 인 것(가장 최근 포그라운드된 하나).
//    (PC 는 창 포커스, 모바일은 AppState=active 를 presence 로 보고 → foreground 갱신)
//  · fresh = 그 기기가 최근(PRESENCE_FRESH_MS) 활성 — 폰 FCM 억제 판정용.
//  · 없으면 null → 호출부가 폰 FCM 푸시로 대체.
//  반환: { clientKey, kind, foregroundAt, fresh } 또는 null.
function presentClient(userId) {
  const set = agentWsClients.get(String(userId));
  if (!set) return null;
  let best = null;
  for (const ws of set) {
    const m = ws._cptMeta;
    if (!m || !m.clientKey || !m.foreground) continue;
    if (!best || (m.foregroundAt || 0) > (best.foregroundAt || 0)) best = m;
  }
  if (!best) return null;
  const fresh = (Date.now() - (best.foregroundAt || 0)) < PRESENCE_FRESH_MS;
  return { clientKey: best.clientKey, kind: best.kind, foregroundAt: best.foregroundAt || 0, fresh };
}

// 접속 중인 UI 클라이언트(화면) 목록 — 기기 타겟팅용(cpt devices / --on). executor(활성 기기) 표기.
//  handleUiCommand 의 executor 선정과 동일 정렬(foreground → lastActivityAt → pc)로 1위를 executor 로 마킹.
function listUiClients(userId) {
  const set = agentWsClients.get(String(userId));
  const out = [];
  if (set) for (const ws of set) {
    const m = ws._cptMeta;
    if (!m || ws.readyState !== WebSocket.OPEN) continue;
    out.push({
      clientKey: m.clientKey || '', deviceId: m.deviceId ?? null, deviceName: m.deviceName || '',
      kind: m.kind, foreground: !!m.foreground, lastActivityAt: m.lastActivityAt || 0, executor: false,
      // ui_hello.caps — "이 화면이 응답할 수 있는 기능"(예: 승인 카드). 데몬이 "요청을 만들어도 되는가"를
      //  판단하는 근거(§2-(d) 게이팅). 구 클라이언트는 안 보내므로 [].
      caps: m.caps || [],
      appVersion: m.appVersion || '', // 진단 전용(분기 금지) — 버전 스큐 문의 때 조합을 확인할 단서.
      e2eeEpoch: m.e2eeEpoch || 0, // 이 화면의 열쇠 세대(0=열쇠 없음) — 잠금 배지/게이팅 진단용.
    });
  }
  out.sort((a, b) =>
    ((b.foreground ? 1 : 0) - (a.foreground ? 1 : 0)) ||
    (b.lastActivityAt - a.lastActivityAt) ||
    ((b.kind === 'pc' ? 1 : 0) - (a.kind === 'pc' ? 1 : 0)));
  if (out.length) out[0].executor = true;
  return out;
}

// 알림 팬아웃 — notif_event(new/read) 를 SSE(폴백) + WSS 양쪽에 즉시 전달(버퍼/리플레이 없음).
//  프레임 형태 {type:'notif_event', event} — fanoutSyncEvent 미러. notificationService 가 호출.
function fanoutNotifEvent(userId, event) {
  const payload = { type: 'notif_event', event };
  broadcastEvent(userId, payload); // SSE
  const key = String(userId);
  const set = agentWsClients.get(key);
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 승인 인박스 팬아웃(기능1) — {type:'approval_event', event:{kind:'pending'|'resolved', …}}.
//  fanoutNotifEvent 미러(라이브 전용·버퍼 없음). 승인은 리플레이 버퍼에 의존하지 않는다 —
//  재접속 캐치업은 GET /api/daemon/approvals 재조회가 정본이다(push 는 힌트, pull 이 정본).
//  ui_command 를 재사용하지 않는 이유: 초당 10건 rate limit + executor 1곳 라우팅이라 "전 기기 카드"와 상충.
function fanoutApprovalEvent(userId, event) {
  const payload = { type: 'approval_event', event };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 기기 승인(E2EE 열쇠 배포) 팬아웃(기능2) — {type:'device_approval_event', event:{kind, …}}.
//  fanoutApprovalEvent 미러(라이브 전용·버퍼 없음). kind:
//   · request      — 새 기기가 승인 대기(확인번호 4자리 포함) → 신뢰 기기들이 승인 시트 표시
//   · resolved     — 승인/거절/만료 → 다른 기기의 시트 철수(알림 배너는 markRead 가 회수)
//   · bootstrapped/rotated/policy/recovery/rotate_needed — 키링 상태 변화(전 기기 동기화)
//  구 클라이언트는 unknown type 을 무시하므로 안전(하위호환 규율).
//  ★ 새 WS 경로/새 푸시 경로를 만들지 않는다 — 기존 agentWsClients 채널 + notificationService 재사용.
function fanoutDeviceApproval(userId, event) {
  const payload = { type: 'device_approval_event', event };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
  // 같은 사실을 **데몬(러너)에게도** 알린다 — 데몬은 UI 클라이언트가 아니라 이 채널을 못 듣는다.
  //  없으면 회전 후 최대 15분(e2ee-account TRUSTED_MS)간 그 PC 는 옛 세대로 남고 그 사이 봉투는
  //  E2EE_EPOCH_MISMATCH 로 거절돼 화면이 '확인 중' 에 머문다. 실패는 무해(폴링이 여전히 정본).
  notifyRunnersE2ee(userId, event);
}

// 열쇠 변화 힌트를 내려보내는 kind — deviceTrustService.fanout 이 실제로 쓰는 문자열만 넣는다.
//  · rotated / rotate_needed — 세대 회전(이 라운드가 닫는 15분 지연의 본체)
//  · resolved               — 승인/거절/만료(그 대기 기기가 이 데몬이면 즉시 봉인문을 받는다)
//  · bootstrapped           — 계정 최초 열쇠 생성(데몬은 이때 bootstrap 백오프 상한 1시간에 있다)
//  · policy / recovery      — 계정 전역 정책·복구 코드 변화(전 기기 동기화 대상)
//  ★ 'request'(새 기기가 승인 대기)는 **일부러 뺀다**: 데몬의 열쇠 사실은 하나도 바뀌지 않으므로
//   왕복해도 같은 키링을 다시 읽을 뿐이고, PC 승인 시트는 데몬 keyring 이 아니라 PC 가 자체 60초
//   주기로 cpt.sock `e2ee.pending` 을 당겨 그린다(데몬이 밀어주는 경로가 없다).
//  · nudge                  — 사용자가 기기 목록에서 [연동] 을 눌렀다(2026-07-28): 열쇠 없는 그 PC 가
//    **지금 바로** 등록을 재신청해야 승인 카드가 뜬다. 데몬 백오프는 최대 6시간까지 자란다 —
//    사용자가 버튼을 눌렀는데 몇 시간 뒤에 반응하면 그 버튼은 무동작으로 읽힌다.
const E2EE_HINT_KINDS = new Set(['rotated', 'rotate_needed', 'resolved', 'bootstrapped', 'policy', 'recovery', 'nudge']);

/**
 * 데몬에게 "지금 keyring 을 다시 확인해 보라" 는 **힌트**를 내려보낸다(caps `e2ee.hint.v1` 게이팅).
 *
 * 규율(어기면 서버가 신뢰 경계 안으로 들어온다)
 *  · 프레임에 epoch/policy/keyId/봉인문을 **싣지 않는다.** 스키마에 그런 필드가 없어야 데몬이 실수로
 *    채택할 수도 없다 — 정본은 데몬의 keyring 왕복 + 승인자 Ed25519 서명 검증이다.
 *  · 새 채널을 만들지 않는다: `lan_grant` 와 같은 제어 WS(conn.ws) 선례를 그대로 쓴다.
 *  · 실패는 조용히 무해 — 데몬은 15분 폴링 폴백을 그대로 갖고 있다(이 프레임은 가속기일 뿐).
 * @returns {number} 실제로 보낸 데몬 수(테스트/진단용)
 */
function notifyRunnersE2ee(userId, event) {
  const kind = event && typeof event.kind === 'string' ? event.kind : '';
  if (!E2EE_HINT_KINDS.has(kind)) return 0;
  const entry = connections.get(String(userId));
  if (!entry || entry.runners.size === 0) return 0;
  const frame = JSON.stringify({ type: 'e2ee_hint', kind, at: new Date().toISOString() });
  let sent = 0;
  for (const conn of entry.runners.values()) {
    // caps 교집합의 데몬 항 — 선언하지 않은 데몬(구 번들·CPT_E2EE=0)에게 보내면 프레임만 버려진다.
    if (!(conn.caps || []).includes('e2ee.hint.v1')) continue;
    try {
      if (conn.ws && conn.ws.readyState === WebSocket.OPEN) { conn.ws.send(frame); sent += 1; }
    } catch (_) { /* 통지 실패 = 폴링 폴백(무해) */ }
  }
  if (sent) console.log(`[daemonRelay] e2ee 힌트 kind=${kind} user=${userId} → 데몬 ${sent}대`);
  return sent;
}

// 트랜스크립트(채팅) 팬아웃(기능5) — 데몬 chat_event 를 그대로 라이브 중계만 한다.
//  프레임은 데몬 것을 보존(chatId/sessionId/epoch/headSeq/messages 또는 control) — back 은 해석하지 않는다.
function fanoutChatEvent(userId, msg) {
  const payload = {
    type: 'chat_event', chatId: msg.chatId, sessionId: msg.sessionId,
    epoch: msg.epoch, headSeq: msg.headSeq, messages: msg.messages, control: msg.control,
    // epochChanged 를 빼먹으면 /clear·compact·resume 직후 클라이언트가 로컬 버퍼를 비우지 못해
    //  구 메시지와 새 스냅샷이 섞인 화면이 다음 폴링까지 남는다(데몬은 control 과 함께 이 필드도 보낸다).
    epochChanged: msg.epochChanged === true ? true : undefined,
  };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 채팅 v2 팬아웃(chat-v2-design.md §3·§8) — 데몬 conv_event 를 라이브 중계만 한다(버퍼·알림 없음).
//  필드 화이트리스트: threadId, headSeq, events, delta, thread, control — 그 밖의 필드는 버린다
//  (데몬 내부 필드가 새어 나가지 않게 + 구 클라가 모르는 필드로 흔들리지 않게). 내용은 해석하지 않는다.
//  hostDeviceId 는 서버가 붙인다(데몬이 주장한 값이 아니라 이 프레임이 실제로 온 커넥션) — 멀티 PC 에서
//  클라가 "어느 PC 의 대화인가"를 가르는 유일한 근거(agent_state 와 같은 규약).
const CONV_EVENT_FIELDS = ['threadId', 'headSeq', 'events', 'delta', 'thread', 'control'];
function convEventPayload(conn, msg) {
  const payload = { type: 'conv_event' };
  for (const k of CONV_EVENT_FIELDS) if (msg[k] !== undefined && msg[k] !== null) payload[k] = msg[k];
  if (conn && conn.deviceId != null) payload.hostDeviceId = conn.deviceId;
  return payload;
}
function fanoutConvEvent(userId, conn, msg) {
  const payload = convEventPayload(conn, msg || {});
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
  return payload;
}

// 회원 탈퇴 통지 — 접속 중인 모든 UI 클라이언트(폰/태블릿/PC)에 {type:'account_deleted'} 를 보내고
//  소켓을 닫는다. 클라이언트는 이를 받으면 즉시 로컬 로그아웃/페어링 해제 → 로그인 화면.
//  탈퇴 처리(DB 삭제) "전"에 호출해야 소켓이 아직 살아 있다.
function fanoutAccountDeleted(userId) {
  const payload = { type: 'account_deleted' };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) {
    const frame = JSON.stringify(payload);
    for (const ws of set) {
      try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ }
      // 전송 플러시 여유 후 종료 — 즉시 close 하면 프레임이 유실될 수 있다.
      setTimeout(() => { try { ws.close(4001, 'account-deleted'); } catch (_) { /* noop */ } }, 300);
    }
  }
}

// 모양 설정(계정 전체 동기화) 팬아웃 — {type:'appearance_event', event:{appearance}}.
//  어느 기기서 바꾸든 같은 계정의 모든 접속 클라이언트(PC/모바일)에 즉시 반영(구 클라이언트는 무시해도 안전).
function fanoutAppearance(userId, appearance) {
  const payload = { type: 'appearance_event', event: { appearance } };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 알림 채널 팬아웃 — {type:'channel_event', event:{kind:'message'|'channel'|'channel_removed'|'agent', …}}.
//  라이브 전용(버퍼 없음) — 정본은 GET /api/channels/:id/messages. 모르는 type 은 구 클라가 무시한다.
function fanoutChannelEvent(userId, event) {
  const payload = { type: 'channel_event', event };
  broadcastEvent(userId, payload);
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// 기기 별칭 변경 — 각 클라이언트는 이 힌트를 받으면 GET /devices 정본을 다시 읽는다.
function fanoutDeviceUpdated(userId, event) {
  const entry = userEntry(userId, false);
  const conn = entry && entry.runners.get(Number(event && event.deviceId));
  if (conn && event && event.name) conn.deviceName = String(event.name).slice(0, 40);
  const payload = { type: 'device_updated', event };
  broadcastEvent(userId, payload);
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// ── "업데이트로 잠시 내려감" 표식 ────────────────────────────────────
//  PC 앱은 자동 업데이트를 적용할 때 스스로 재시작한다(20~30초). 그 사이 원격에서 보고 있던 사용자는
//  일반 "연결 끊김" 화면을 보게 되는데, PC 가 죽은 건지 인터넷이 끊긴 건지 알 수 없어 불안하다.
//  같은 끊김이라도 **이유를 알면 사람은 기다린다** — 그래서 PC 가 내려가기 직전에 사유를 알리고,
//  이어지는 오프라인 팬아웃에 그 사유를 실어 보낸다.
//  값은 인메모리 + 짧은 TTL 이다(정본 아님, 놓쳐도 일반 오프라인으로 안전 폴백).
const UPDATING_TTL_MS = 5 * 60 * 1000; // 이보다 오래 안 돌아오면 업데이트 실패로 보고 일반 오프라인 취급
const updatingHosts = new Map(); // deviceId -> { at, version }

// 그 PC 가 "받아 두었고 적용만 남은" 업데이트. 폰에서 원격으로 적용시키기 위한 재료다.
//  왜 필요한가: 사용자는 PC 앞에 없는 채로 폰에서 작업한다. 그 상태에서 "PC 를 업데이트하세요" 라고만
//  하면 PC 앞에 갈 때까지 아무것도 못 한다 — 안내가 무의미해진다. 폰에서 바로 적용할 수 있어야 한다.
const updateReadyHosts = new Map(); // deviceId -> version

function markHostUpdating(deviceId, version) {
  if (!Number.isInteger(deviceId)) return false;
  updatingHosts.set(deviceId, { at: Date.now(), version: String(version || '').slice(0, 32) });
  return true;
}
function takeHostUpdating(deviceId) {
  const m = updatingHosts.get(deviceId);
  if (!m) return null;
  if (Date.now() - m.at > UPDATING_TTL_MS) { updatingHosts.delete(deviceId); return null; }
  return m;
}
function clearHostUpdating(deviceId) { updatingHosts.delete(deviceId); }

/**
 * 폰(또는 다른 화면)에서 그 PC 에 "지금 업데이트 적용" 을 요청한다.
 *  ui_command 왕복(rate limit·executor 선정·pending)을 재사용하지 않는 이유: 이건 executor 라우팅
 *  대상이 아니라 **특정 PC 한 대**에 대한 지시이고, 응답은 곧이어 오는 runner_status(updating→오프라인
 *  →온라인)가 대신한다. 구 PC 는 모르는 type 을 무시하므로 아무 일도 일어나지 않는다(안전 실패).
 *  @returns {'sent'|'no_client'|'not_ready'}
 */
function requestPcUpdate(userId, deviceId) {
  if (!Number.isInteger(deviceId)) return 'no_client';
  if (!updateReadyHosts.has(deviceId)) return 'not_ready';
  const set = agentWsClients.get(String(userId));
  let sent = false;
  if (set) for (const ws of set) {
    const m = ws._cptMeta;
    if (!m || m.kind !== 'pc' || m.deviceId !== deviceId) continue;
    if (ws.readyState !== WebSocket.OPEN) continue;
    try { ws.send(JSON.stringify({ type: 'pc_update_request', version: updateReadyHosts.get(deviceId) })); sent = true; } catch (_) { /* noop */ }
  }
  return sent ? 'sent' : 'no_client';
}

// 러너(데몬) 연결 상태 팬아웃 — 접속/종료 즉시 {type:'runner_status', event:{deviceId, online, kind, deviceName}}.
//  클라이언트 사이드바의 호스트 온라인 점/오프라인 UX 를 라이브로 갱신하는 용도(구 클라이언트는 무시해도 안전).
function fanoutRunnerStatus(userId, event) {
  const payload = { type: 'runner_status', event };
  broadcastEvent(userId, payload); // SSE
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
}

// ui_hello 직후 이 화면에만 재전송(팬아웃 아님) — 붙어 있는 러너의 현재 상태 캐치업.
//  왜 필요한가: e2eeEpoch 를 실어 나르는 프레임은 러너 **연결 시**(:229)와 hello 의 **값 변화 시**(:262)
//  두 곳뿐이다. 데몬이 이미 붙어 있는 정상 상태에서 앱을 다시 열거나 PC 를 재시작하면 프레임이
//  0건이므로 클라의 호스트별 자물쇠 배지(hostLock)가 빈 채로 남아 '확인 중' 에 영구 고착한다
//  (다음 데몬 재접속까지 수 시간~수 일). 거짓 자물쇠를 드러내려고 만든 배지가 정작 진실을 한 번도
//  못 보여주는 = 에러 0건의 조용한 죽음. 값 자체는 이미 GET /status 의 runners[].e2eeEpoch 로도
//  내려가지만(listRunners), 클라이언트의 급여 경로는 이 WS 프레임뿐이라 여기서 채워 준다.
//  · online:true 로만 보낸다 → 오프라인 오탐이 원리적으로 불가능(applyLanInfo 선례).
//  · replay:true 스탬프 — 클라가 라이브 전이와 구분할 수 있게(구 클라는 모르는 필드를 무시한다).
//  · 열쇠가 없는 호스트도 e2eeEpoch:0 으로 **반드시** 보낸다. 안 보내면 그 호스트만 '확인 중' 이 남는다.
function replayRunnerStatus(userId, ws) {
  const e = userEntry(userId, false);
  if (!e || e.runners.size === 0) return;
  for (const conn of e.runners.values()) {
    const payload = {
      type: 'runner_status',
      event: {
        deviceId: conn.deviceId, online: true, kind: conn.kind, deviceName: conn.deviceName,
        e2eeEpoch: conn.e2eeEpoch || 0,
        lanCapable: !!(conn.lan && (conn.caps || []).includes('lan.v1') && lanCfg.lanEnabled()),
        lanEpoch: conn.lanEpoch || 0,
        busy: !!conn.busy, awake: !!conn.awake, // F4 — 앱을 나중에 연 폰도 sun 글리프를 그릴 수 있게
        // 그 PC 가 적용만 남겨 둔 업데이트 — **리플레이에 반드시 실어야 한다.** 폰이 나중에 접속하면
        //  라이브 팬아웃은 이미 지나갔으므로, 여기서 안 주면 "원격 업데이트" 버튼이 영영 안 뜬다
        //  (e2eeEpoch 자물쇠가 '확인 중' 에 고착하던 것과 똑같은 함정).
        ...(updateReadyHosts.has(conn.deviceId)
          ? { updateReady: true, toVersion: updateReadyHosts.get(conn.deviceId) } : {}),
        replay: true,
      },
    };
    try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload)); } catch (_) { /* noop */ }
  }
}

// ── 에이전트 상태 팬아웃(기능3 2단계) ─────────────────────────────────
// 데몬 agent-state(훅 7종 + tmux 워치)가 만든 (cwd,win) 단위 상태를 전 기기에 밀어 준다.
//  · 와이어 키 = (cwd=cwdRel, win=tid) — PC 의 기존 저장 키와 바이트 단위로 같다(PC 수신기 무수정).
//    back 은 여기에 hostDeviceId/kind 를 **추가로** 스탬프한다(멀티 PC 에서 같은 cwdRel 충돌 방지).
//  · 프레임은 순수 메타데이터다. summary/body/promptId/pending 같은 **내용성 필드는 화이트리스트로
//    잘라 버린다** — 상태 프레임에 내용이 실리면 E2EE 봉투 밖으로 내용이 새는 통로가 된다.
//  · 버퍼(rseq) 없음 — 캐치업은 아래 라스트-스테이트 리플레이가 담당한다.
const AGENT_WIRE_STATES = new Set(['idle', 'working', 'permission', 'needsInput', 'gone']);
// 데몬 내부 상태 → 와이어 state. 데몬이 이미 접어서 보내는 것이 정본이지만(계약 §1.3), 구현이
//  갈라졌을 때의 증상이 "claude 를 끝냈는데 Chat 토글이 영구히 켜진 채로 남음(에러 0건)" 이라
//  서버에서도 같은 접기를 한 번 더 한다. 접었으면 한 번 경고해 데몬 쪽 결함을 드러낸다.
const AGENT_STATE_FOLD = { ended: 'gone', launching: 'idle' };
const AGENT_STATE_MAX_PER_USER = 200; // 유저당 라스트-스테이트 상한(터미널 수 상한 근사)
// userId(str) → Map('<hostDeviceId>|<cwd>|<win>' → event)  재접속 캐치업용 마지막 상태.
const agentStateLast = new Map();
const agentStateWarned = new Set(); // 유저별 1회 경고(초당 프레임에 로그가 폭주하지 않게)
const agentFoldWarned = new Set();

function warnBadAgentState(userId, msg) {
  const key = `bad:${userId}`;
  if (agentStateWarned.has(key)) return;
  if (agentStateWarned.size > 500) agentStateWarned.clear();
  agentStateWarned.add(key);
  const ev = (msg && msg.event) || msg || {};
  console.warn(`[daemonRelay] agent_state 프레임을 검증하지 못해 버렸습니다 user=${userId} cwd=${JSON.stringify(ev.cwd)} win=${JSON.stringify(ev.win)} state=${JSON.stringify(ev.state)} version=${JSON.stringify(ev.version)}`);
}

// 정수 관용 파싱 — 데몬은 정수로 보내지만 구/신 구현이 문자열을 보내도 배관이 죽지 않게.
function intOrNull(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}

/**
 * agent_state.event 검증·정규화. 실패하면 null(호출부가 경고 후 폐기 — 절대 throw 하지 않는다).
 * 반환 객체는 **화이트리스트 필드만** 담는다(금지 필드 유입 차단이 이 함수의 핵심 역할).
 */
function normAgentState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.cwd !== 'string') return null;            // 필수. 빈 문자열 허용(홈)
  const cwd = raw.cwd.slice(0, 512);
  const win = intOrNull(raw.win);
  if (win == null || win < 0 || win > 0x7fffffff) return null; // 필수(tid = 31-bit 안정 ID)
  const version = intOrNull(raw.version);
  if (version == null || version < 0) return null;         // 필수 — 클라 순서 역전 방어의 유일한 근거
  let state = typeof raw.state === 'string' ? raw.state : '';
  if (AGENT_STATE_FOLD[state]) {
    const folded = AGENT_STATE_FOLD[state];
    if (!agentFoldWarned.has(state)) {
      if (agentFoldWarned.size > 16) agentFoldWarned.clear();
      agentFoldWarned.add(state);
      console.warn(`[daemonRelay] agent_state 가 내부 상태 '${state}' 를 그대로 보냈습니다 — 와이어 규칙대로 '${folded}' 로 접어 보냅니다(데몬 wireStateOf 확인 필요)`);
    }
    state = folded;
  }
  if (!AGENT_WIRE_STATES.has(state)) return null;
  const at = intOrNull(raw.at);
  const since = intOrNull(raw.since);
  const agent = typeof raw.agent === 'string' && raw.agent ? raw.agent.slice(0, 32) : null;
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId.slice(0, 128) : null;
  const source = raw.source === 'hook' || raw.source === 'watch' ? raw.source : undefined;
  // 로컬 모델 정체성(표시 전용, 추가 전용) — 브랜드 키/모델 태그/사람이 읽는 이름이 있을 때만 통과시킨다.
  const brand = typeof raw.brand === 'string' && raw.brand ? raw.brand.slice(0, 32) : null;
  const model = typeof raw.model === 'string' && raw.model ? raw.model.slice(0, 120) : null;
  const modelName = typeof raw.modelName === 'string' && raw.modelName ? raw.modelName.slice(0, 120) : null;
  return {
    cwd, win, state, agent, version,
    at: at != null && at > 0 ? at : Date.now(),
    sessionId,
    ...(source ? { source } : {}),
    ...(since != null && since > 0 ? { since } : {}),
    ...(brand ? { brand } : {}),
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
  };
}

// 라스트-스테이트 보관/폐기 — 재접속(ui_hello) 캐치업 전용. gone 은 보관하지 않고 지운다.
function rememberAgentState(userId, event) {
  const key = String(userId);
  let m = agentStateLast.get(key);
  const idx = `${event.hostDeviceId}|${event.cwd}|${event.win}`;
  if (event.state === 'gone') { if (m) { m.delete(idx); if (m.size === 0) agentStateLast.delete(key); } return; }
  if (!m) { m = new Map(); agentStateLast.set(key, m); }
  m.delete(idx); // 삽입 순서 갱신(상한 초과 시 가장 오래 갱신 안 된 것부터 버린다)
  m.set(idx, event);
  while (m.size > AGENT_STATE_MAX_PER_USER) { const k = m.keys().next().value; m.delete(k); }
}
function forgetAgentStatesOf(userId, hostDeviceId) {
  const m = agentStateLast.get(String(userId));
  if (!m) return;
  const prefix = `${hostDeviceId}|`;
  for (const k of m.keys()) if (k.startsWith(prefix)) m.delete(k);
  if (m.size === 0) agentStateLast.delete(String(userId));
}
// ui_hello 직후 이 화면에만 재전송 — 폰을 켠 직후 토글 판정이 다음 전이까지 폴백으로 남는 지연 제거.
//  구 클라이언트는 unknown type 을 무시하므로 caps 로 게이팅하지 않는다(fanoutRunnerStatus 선례).
function replayAgentStates(userId, ws) {
  const m = agentStateLast.get(String(userId));
  if (!m || m.size === 0) return;
  for (const event of m.values()) {
    try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'agent_state', event, replay: true })); } catch (_) { /* noop */ }
  }
}

// 상태 팬아웃 — fanoutRunnerStatus 미러(SSE 폴백 + WSS 라이브, 버퍼 없음).
function fanoutAgentState(userId, conn, event) {
  const full = { ...event, hostDeviceId: conn.deviceId, kind: conn.kind };
  const payload = { type: 'agent_state', event: full };
  broadcastEvent(userId, payload); // SSE 폴백
  const set = agentWsClients.get(String(userId));
  if (set) { const frame = JSON.stringify(payload); for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } } }
  rememberAgentState(userId, full);
  return full;
}

// 핵심 3종(done/permission_request/error) 발생 시 알림 영속화(notification 행) + 팬아웃 + (모바일 미접속 시) FCM.
//  (구) maybePush 의 직접 FCM 발송을 대체 — 푸시는 createNotification 내부에서 한 번만(이중 푸시 방지).
//  RUNNER_OFFLINE 은 알림 아님(연결 인디케이터).
const NOTIF_KINDS = new Set(['done', 'permission_request', 'error']);
// 봉인 이벤트인데 hint 가 없는 데몬 버그를 조용히 넘기지 않는다(알림이 통째로 사라지는 증상).
//  세션당 1회만 경고 — 초당 수십 이벤트에 로그가 폭주하면 진짜 신호가 묻힌다.
const hintWarned = new Set();
function warnMissingHint(userId, sessionId) {
  const key = `${userId}:${sessionId || '-'}`;
  if (hintWarned.has(key)) return;
  if (hintWarned.size > 500) hintWarned.clear();
  hintWarned.add(key);
  console.warn(`[daemonRelay] 봉인 agent_event 에 hint 가 없어 알림을 만들 수 없습니다 user=${userId} session=${sessionId}`);
}
// event 자리에는 (구) 평문 event 또는 (신) 평문 hint 가 온다. 둘 다 `type` + 짧은 요약 필드를 갖는
//  같은 모양이라 판정 로직은 하나로 유지된다(§4.1 "사실상 무수정").
function maybeNotify(userId, sessionId, event) {
  if (!event || !event.type || !NOTIF_KINDS.has(event.type)) return;
  // 순환 require 회피(notificationService → daemonRelayService) — 호출 시점 lazy require.
  const notificationService = require('./notificationService');
  // 이벤트에서 추출 가능한 본문 텍스트(형태가 다양하므로 best-effort). hint 는 `summary` 를 채운다.
  const body = String(event.text || event.message || event.summary || event.error || event.tool || '').slice(0, 2000) || null;
  notificationService.createNotification(Number(userId), {
    source: 'agent',
    kind: event.type,
    title: 'Claude',
    sessionId: sessionId || null,
    body,
    // ★ hint 가 실어 오는 평문 라우팅 메타(봉투 밖 필드) — 읽음 scope(cwd,win)·딥링크가 살아난다.
    //   wsName 은 **일부러 넘기지 않는다**: notificationService 가 kind+wsName 으로 subtitle 을 조합하면
    //   FCM 본문(subtitle 우선)이 요약문 대신 "「ws」에서 완료"로 바뀌어 잠금화면 정보량이 줄어든다
    //   (불변식 5 — 알림 품질은 우리 최대 우위). 워크스페이스 표기는 딥링크/인박스 메타로 충분하다.
    workspaceId: event.workspaceId || null,
    cwd: event.cwd != null ? event.cwd : null,
    win: event.win,
  }).catch((e) => { console.warn('[daemonRelay] 알림 생성 실패:', e && e.message); });
}

// ── 에이전트 이벤트 채널(M3-1): 롤링 버퍼 + WSS 라이브 ──
// 데몬 agent_event 를 릴레이 순번(rseq)과 함께 버퍼에 넣고, 접속 중인 WSS 구독자에게 즉시 보낸다.
// 버퍼는 앱이 백그라운드/재접속 사이 놓친 이벤트를 attach(lastRseq) 로 리플레이하는 데 쓴다.
function pushAgentEvent(userId, payload) {
  const key = String(userId);
  let buf = agentBuf.get(key);
  if (!buf) { buf = { seq: 0, items: [] }; agentBuf.set(key, buf); }
  const rseq = ++buf.seq;
  const at = Date.now();
  buf.items.push({ rseq, at, payload });
  // 트리밍: 최근 1,000건 또는 5분(둘 중 큰 쪽) — 오래되고 상한 초과분만 버린다.
  const cutoff = at - AGENT_BUF_TTL_MS;
  while (buf.items.length > AGENT_BUF_MAX && buf.items[0].at < cutoff) buf.items.shift();
  const frame = JSON.stringify({ ...payload, rseq });
  const set = agentWsClients.get(key);
  if (set) for (const ws of set) { try { if (ws.readyState === WebSocket.OPEN) ws.send(frame); } catch (_) { /* noop */ } }
  return rseq;
}

// ── ui_command 중계(데몬↔UI 클라이언트 왕복) ──────────────────────────
// 데몬(cpt CLI)이 control WS 로 보낸 {type:'ui_command'} 를 접속 중인 UI 클라이언트(agent stream WSS 중
// ui_hello 를 보낸 곳)로 중계하고, executor 의 {type:'ui_result'} 를 요청이 온 데몬 conn 으로 회신한다.
//  · executor 선정 = lastActivityAt 최대(동률이면 kind==='pc' 우선) — "사용자가 지금 보고 있는 화면".
//  · broadcast 모드 = 전 클라이언트에 전송하되 executor 1곳만 executor:true(회신도 executor 만).
const UI_CMD_TIMEOUT_DEFAULT_MS = 10 * 1000; // 데몬이 timeoutMs 를 안 주면 10s
const UI_CMD_TIMEOUT_MAX_MS = 60 * 1000;     // 데몬이 줘도 상한 60s
const UI_CMD_RATE_LIMIT = 10;                // 유저당 초당 ui_command 상한
// uiId → { conn(요청 데몬), daemonMsgId, timer, executorWs }  왕복 대기 중인 커맨드.
const uiPending = new Map();
// userId(str) → { windowStart, count }  유저당 1초 창 카운터(간단 rate limit).
const uiCmdRate = new Map();
// 클라이언트 발신 표면 전파(surface_broadcast) 의 uiId 시퀀스.
let surfaceBcastSeq = 0;

// 유저당 초당 UI_CMD_RATE_LIMIT 건 초과 여부(1초 창 카운터).
function allowUiCommand(userId) {
  const now = Date.now();
  let r = uiCmdRate.get(userId);
  if (!r || now - r.windowStart >= 1000) { r = { windowStart: now, count: 0 }; uiCmdRate.set(userId, r); }
  r.count += 1;
  return r.count <= UI_CMD_RATE_LIMIT;
}

// 데몬 ui_command 1건 처리 — 검증→rate limit→executor 선정→전송→pending 등록(타임아웃 포함).
function handleUiCommand(userId, conn, msg) {
  // 회신은 항상 요청이 온 데몬 conn 으로(로컬+클라우드 다중 연결 대비).
  const reply = (ok, extra) => {
    try { conn.ws.send(JSON.stringify({ type: 'ui_result', id: msg.id, ok, ...extra })); } catch (_) { /* noop */ }
  };
  if (msg.id == null || typeof msg.cmd !== 'string' || !msg.cmd) {
    reply(false, { error: '잘못된 ui_command 형식입니다(id/cmd 필요)', code: 'BAD_REQUEST' });
    return;
  }
  if (!allowUiCommand(userId)) {
    reply(false, { error: 'ui_command 가 너무 잦습니다(초당 ' + UI_CMD_RATE_LIMIT + '건 제한)', code: 'RATE_LIMITED' });
    return;
  }
  // 대상 = ui_hello 를 보낸(=_cptMeta 있는) 열린 WSS 클라이언트만.
  const set = agentWsClients.get(String(userId));
  const clients = [];
  if (set) for (const ws of set) { if (ws._cptMeta && ws.readyState === WebSocket.OPEN) clients.push(ws); }
  if (clients.length === 0) {
    reply(false, { error: '연결된 화면(UI 클라이언트)이 없습니다', code: 'NO_UI_CLIENT' });
    return;
  }
  // executor(활성 기기) 선정: foreground(지금 최전면) 우선 → lastActivityAt 최대 → 동률이면 kind==='pc'.
  //  foreground 를 1순위로 두어야 백그라운드 기기가 최근활동만으로 "활성 기기"를 뺏지 않는다.
  clients.sort((a, b) =>
    ((b._cptMeta.foreground ? 1 : 0) - (a._cptMeta.foreground ? 1 : 0)) ||
    (b._cptMeta.lastActivityAt - a._cptMeta.lastActivityAt) ||
    ((b._cptMeta.kind === 'pc' ? 1 : 0) - (a._cptMeta.kind === 'pc' ? 1 : 0)));
  // ★ 능력 우선 — "방금 만진 기기" 이기만 하면 **그 명령을 모르는 화면**에도 보내던 버그의 수정.
  //  실패 시나리오: 폰(구버전)을 잠깐 봤고 PC 는 백그라운드 → 폰이 executor → 새 명령이 폰으로 가서
  //  "지원하지 않는 명령" 으로 조용히 실패. 사용자에겐 "폰을 켜두면 PC 기능이 안 되는" 비결정적
  //  버그로 보인다. 할 줄 아는 화면이 하나라도 있으면 그 안에서만 고른다(정렬 순서는 그대로 존중).
  const capable = clients.filter((ws) => clientCanRun(ws._cptMeta, msg.cmd));
  if (capable.length === 0) {
    // 아무도 못 하는 명령을 아무에게나 보내 실패시키지 않는다 — 명확한 실패로 되돌린다.
    reply(false, { error: '이 명령을 실행할 수 있는 화면이 없습니다(앱/PC 업데이트 필요)', code: 'NO_CAPABLE_CLIENT' });
    return;
  }
  let executor = capable[0];
  // 명시 타겟(mode:'target' + target:{deviceId|clientKey}) — 지정한 기기 1곳으로만 라우팅.
  //  매칭 기기가 접속 중이 아니면 즉시 실패(마법 폴백 금지 — 에이전트가 cpt devices 로 재시도).
  if (msg.target && typeof msg.target === 'object') {
    const t = msg.target;
    const match = clients.find((ws) =>
      (t.deviceId != null && ws._cptMeta.deviceId === t.deviceId) ||
      (t.clientKey && ws._cptMeta.clientKey === t.clientKey));
    if (!match) {
      reply(false, { error: '대상 기기가 접속돼 있지 않습니다', code: 'TARGET_OFFLINE' });
      return;
    }
    // 명시 타겟이 그 명령을 못 하면 **다른 기기로 몰래 넘기지 않는다**(--on 의 의미가 사라진다).
    //  대신 이유를 분명히 말해 준다 — 조용한 실패보다 낫다.
    if (!clientCanRun(match._cptMeta, msg.cmd)) {
      reply(false, { error: '대상 기기가 이 명령을 지원하지 않습니다(그 기기 업데이트 필요)', code: 'TARGET_UNSUPPORTED' });
      return;
    }
    executor = match;
  }

  // uiId 는 데몬이 보낸 id(전역 유일 uuid) 재사용 — 회신 매칭 키.
  const uiId = String(msg.id);
  const rawTimeout = Number(msg.timeoutMs);
  const timeoutMs = Math.min(
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : UI_CMD_TIMEOUT_DEFAULT_MS,
    UI_CMD_TIMEOUT_MAX_MS
  );
  const timer = setTimeout(() => {
    uiPending.delete(uiId);
    reply(false, { error: 'UI 클라이언트가 응답하지 않습니다(타임아웃)', code: 'UI_TIMEOUT' });
  }, timeoutMs);
  uiPending.set(uiId, { conn, daemonMsgId: msg.id, timer, executorWs: executor });

  // 브로드캐스트도 할 줄 아는 화면에만 — 못 하는 화면에 던지면 그쪽 로그만 에러로 더럽힌다.
  const targets = msg.mode === 'broadcast' ? capable : [executor];
  for (const ws of targets) {
    try {
      ws.send(JSON.stringify({ type: 'ui_command', uiId, cmd: msg.cmd, params: msg.params || {}, executor: ws === executor }));
    } catch (_) { /* noop — 전송 실패는 타임아웃/EXECUTOR_GONE 이 수습 */ }
  }
}

// UI 클라이언트(WSS)가 끊길 때 — 이 ws 가 executor 였던 pending 은 응답이 영영 안 오므로 즉시 실패 회신.
function failPendingForExecutor(ws) {
  for (const [uiId, p] of uiPending) {
    if (p.executorWs !== ws) continue;
    uiPending.delete(uiId);
    clearTimeout(p.timer);
    try {
      p.conn.ws.send(JSON.stringify({ type: 'ui_result', id: p.daemonMsgId, ok: false, error: '실행 화면(UI 클라이언트) 연결이 끊어졌습니다', code: 'UI_EXECUTOR_GONE' }));
    } catch (_) { /* noop */ }
  }
}

// GET /api/daemon/agent/stream?token=<JWT>|?ticket=<t> 업그레이드(앱/PC→back). 에이전트 이벤트 WSS 구독.
//  WebSocket 은 Authorization 헤더를 못 실으므로 access token 을 쿼리로 받아 검증한다.
//  ticket — deviceToken 기기(PC)용 60초 1회용 불투명 티켓(issueUiTicket). JWT 없이 스트림 구독.
//  &client=pc|mobile(기본 mobile) — 구독 기기 종류 태그(FCM 억제 판정용).
function handleAgentStreamUpgrade(token, req, socket, head) {
  const q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
  let userId = null;
  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.ACCESS_SECRET);
      userId = decoded && (decoded.id || decoded.userId);
    } catch (_) { userId = null; }
  }
  if (!userId) userId = redeemUiTicket(q.get('ticket') || ''); // JWT 실패/부재 → 티켓 분기
  if (!userId) { try { socket.destroy(); } catch (_) { /* noop */ } return; }
  const client = q.get('client') === 'pc' ? 'pc' : 'mobile';
  wss.handleUpgrade(req, socket, head, (ws) => registerAgentWs(ws, String(userId), client));
}

function registerAgentWs(ws, userId, client) {
  let set = agentWsClients.get(userId);
  if (!set) { set = new Set(); agentWsClients.set(userId, set); }
  ws._cptClient = client === 'pc' ? 'pc' : 'mobile'; // 기기 종류 태그(hasActiveMobileClient 판정용)
  set.add(ws);
  // pong 기반 생존 확인 — 앱을 강제 종료/네트워크 단절 시 좀비 WSS 가 남아 hasActiveMobileClient 가
  //  계속 true 로 판정돼 FCM 이 영구 억제되던 버그 수정. 무응답이면 terminate → 'close' → cleanup.
  ws._alive = true;
  ws.on('pong', () => { ws._alive = true; });
  const ka = setInterval(() => {
    if (ws._alive === false) { try { ws.terminate(); } catch (_) { /* noop */ } return; }
    ws._alive = false;
    try { if (ws.readyState === WebSocket.OPEN) ws.ping(); } catch (_) { /* noop */ }
  }, PING_INTERVAL_MS);
  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'attach') {
      // lastRseq 이후 버퍼 이벤트를 순서대로 리플레이한 뒤 attach_ack(headRseq).
      //  lastRseq < 0 = "지금부터"(첫 구독) → 리플레이 안 함(과거 세션/이미 본 이벤트 재적용 방지).
      //  재접속 시엔 앱이 마지막으로 받은 rseq 를 보내 놓친 구간만 채운다.
      const buf = agentBuf.get(userId);
      const raw = Number(msg.lastRseq);
      const since = Number.isFinite(raw) ? raw : 0;
      if (buf && since >= 0) for (const it of buf.items) {
        if (it.rseq > since) { try { ws.send(JSON.stringify({ ...it.payload, rseq: it.rseq })); } catch (_) { /* noop */ } }
      }
      try { ws.send(JSON.stringify({ type: 'attach_ack', headRseq: buf ? buf.seq : 0 })); } catch (_) { /* noop */ }
      return;
    }
    if (msg.type === 'ui_hello') {
      // ui_command 수신 의사 표명(접속 직후 1회) — 메타가 있어야 중계 대상이 된다.
      //  foreground = 이 기기가 지금 사용자가 보고 있는 화면인지(알림 라우팅용 present 판정).
      //   접속 직후엔 foreground 로 간주(막 열었으니). 이후 presence 프레임으로 갱신.
      ws._cptMeta = {
        clientKey: typeof msg.clientKey === 'string' ? msg.clientKey.slice(0, 128) : '',
        kind: msg.kind === 'pc' ? 'pc' : 'mobile',
        // 이름 있는 기기 타겟팅용 — 계정 기기 레지스트리(DaemonDevice) id/이름. 구 클라는 안 보내므로 null.
        deviceId: Number.isInteger(msg.deviceId) ? msg.deviceId : null,
        deviceName: typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 128) : '',
        // 이 화면이 처리할 수 있는 신규 기능(§2-(d)). 구 클라는 안 보냄 → [] → 게이팅이 기존 동작으로 폴백.
        caps: normCaps(msg.caps),
        // 이 화면의 앱 버전(표시·진단 전용, 분기 금지 — 분기는 항상 caps 로 한다).
        //  구 클라는 안 보냄 → '' → "알 수 없음". 버전 스큐 문의가 왔을 때 조합을 확인하는 유일한 단서다.
        appVersion: typeof msg.appVersion === 'string' ? msg.appVersion.slice(0, 32) : '',
        // 이 화면이 **실행할 수 있는** ui_command 이름들. executor 선정의 필수 근거다(아래 pickExecutor).
        //  구 클라는 안 보냄 → null = "모름" → 기존 동작(능력 무시 선정)으로 폴백한다.
        uiCmds: normCmdNames(msg.uiCmds),
        // 이 화면이 들고 있는 E2EE 열쇠 세대(0=없음). 호스트 epoch 과 같아야 봉인 모드를 켠다(§2.8).
        e2eeEpoch: Number.isInteger(msg.e2eeEpoch) && msg.e2eeEpoch > 0 ? msg.e2eeEpoch : 0,
        lastActivityAt: Date.now(),
        foreground: true,
        foregroundAt: Date.now(),
      };
      // 에이전트 상태 캐치업(기능3 2단계) — 이 화면에만 마지막 상태를 재전송한다.
      //  push 가 0건이면 클라이언트는 tab.cmd 폴백(5~9초)으로 판정하므로, 재접속 직후의 공백을 메운다.
      replayAgentStates(userId, ws);
      // 러너 상태 캐치업 — 붙어 있는 호스트의 열쇠 세대(e2eeEpoch)를 이 화면에만 재전송한다.
      //  없으면 이미 붙어 있는 데몬에 대해 클라의 자물쇠 배지가 '확인 중' 에 영구 고착한다(위 함수 주석).
      replayRunnerStatus(userId, ws);
      return;
    }
    if (msg.type === 'host_update_ready') {
      // PC 가 업데이트를 받아 두었다(적용만 남음). 폰에서 원격으로 적용할 수 있게 전 화면에 알린다.
      //  version 이 빈 값이면 "이제 없음"(적용 완료/취소) 으로 해석해 표식을 지운다.
      const id = ws._cptMeta?.deviceId;
      if (ws._cptMeta?.kind === 'pc' && Number.isInteger(id)) {
        const v = String(msg.version || '').slice(0, 32);
        if (v) updateReadyHosts.set(id, v); else updateReadyHosts.delete(id);
        fanoutRunnerStatus(userId, { deviceId: id, online: true, updateReady: !!v, toVersion: v || undefined });
      }
      return;
    }
    if (msg.type === 'host_updating') {
      // PC 앱이 업데이트를 적용하기 **직전**에 보낸다(재시작 20~30초 예고).
      //  이걸 받아 두면 이어지는 데몬 끊김을 "업데이트 중" 으로 설명할 수 있다 — 이유를 알면
      //  사용자는 기다리지만, 모르면 고장으로 읽는다. 놓쳐도 일반 오프라인으로 안전 폴백.
      //  주체는 자기 자신뿐이다: ui_hello 로 신고한 자기 deviceId 만 표시할 수 있다(타 기기 사칭 금지).
      const id = ws._cptMeta?.deviceId;
      if (ws._cptMeta?.kind === 'pc' && Number.isInteger(id)) {
        markHostUpdating(id, msg.version);
        // 아직 온라인이지만 곧 내려간다 — 원격 화면이 미리 문구를 바꿀 수 있게 알린다.
        fanoutRunnerStatus(userId, { deviceId: id, online: true, updating: true, toVersion: String(msg.version || '').slice(0, 32) });
      }
      return;
    }
    if (msg.type === 'ui_activity') {
      // 사용자 입력 활동(클라이언트가 30s 스로틀로 전송) — executor 선정 기준 갱신. 입력=포그라운드.
      if (ws._cptMeta) { ws._cptMeta.lastActivityAt = Date.now(); ws._cptMeta.foreground = true; ws._cptMeta.foregroundAt = Date.now(); }
      return;
    }
    if (msg.type === 'presence') {
      // 포그라운드/백그라운드 전환 — 알림을 '지금 보고 있는 기기'로만 보내기 위한 present 신호.
      if (ws._cptMeta) {
        const active = !!msg.active;
        ws._cptMeta.foreground = active;
        if (active) ws._cptMeta.foregroundAt = Date.now();
      }
      return;
    }
    if (msg.type === 'surface_broadcast' && typeof msg.cmd === 'string') {
      // 클라이언트 발신 생명주기 전파 — 한 기기에서 표면(프리뷰/IDE)을 UI 로 닫으면 다른 기기도 같이 닫는다.
      //  (open 은 데몬 ui_command 브로드캐스트로 이미 양쪽에 열리지만, UI × 닫기는 로컬이라 전파 필요.)
      //  보낸 기기는 이미 로컬 처리했으므로 제외하고 나머지 UI 클라이언트에 apply-only(executor=false)로 팬아웃.
      //  루프 방지는 클라이언트가 담당(원격 적용 중엔 재-broadcast 안 함).
      if (!allowUiCommand(userId)) return;
      const others = agentWsClients.get(String(userId));
      if (others) {
        surfaceBcastSeq += 1;
        const uiId = 'sb-' + surfaceBcastSeq;
        for (const other of others) {
          if (other === ws || !other._cptMeta || other.readyState !== WebSocket.OPEN) continue;
          try { other.send(JSON.stringify({ type: 'ui_command', uiId, cmd: msg.cmd, params: msg.params || {}, executor: false })); } catch (_) { /* noop */ }
        }
      }
      return;
    }
    if (msg.type === 'ui_result' && msg.uiId != null) {
      // executor 의 커맨드 실행 결과 — pending 매칭 후 요청 데몬 conn 으로 회신.
      const uiId = String(msg.uiId);
      const pending = uiPending.get(uiId);
      if (!pending || pending.executorWs !== ws) return; // executor 회신만 인정(중복/비 executor 무시)
      uiPending.delete(uiId);
      clearTimeout(pending.timer);
      try {
        pending.conn.ws.send(JSON.stringify({ type: 'ui_result', id: pending.daemonMsgId, ok: !!msg.ok, result: msg.result, error: msg.error }));
      } catch (_) { /* noop */ }
      return;
    }
    // ack 는 MVP 에선 keepalive 로만 취급(버퍼 트리밍은 상한/TTL 로 처리).
  });
  const cleanup = () => {
    clearInterval(ka);
    failPendingForExecutor(ws); // 이 ws 가 executor 인 pending ui_command 즉시 실패 회신
    const s = agentWsClients.get(userId);
    if (s) { s.delete(ws); if (s.size === 0) agentWsClients.delete(userId); }
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
}

// GET /api/daemon/stream/:streamToken 업그레이드(데몬→back).
function handleStreamUpgrade(streamToken, req, socket, head) {
  const pending = pendingStreams.get(streamToken);
  if (!pending) { try { socket.destroy(); } catch (_) { /* noop */ } return; }
  pendingStreams.delete(streamToken);
  clearTimeout(pending.timer);
  wss.handleUpgrade(req, socket, head, (ws) => pending.resolve(ws));
}

// ── UI 스트림 티켓(PC 데스크톱) ───────────────────────────────────────
// deviceToken 기기는 user JWT 가 없어 /agent/stream?token= 을 못 쓴다 → POST /api/daemon/ui/ticket 으로
// 60초 1회용 불투명 티켓을 발급받아 ?ticket= 으로 업그레이드(issueTerminalToken 패턴 미러).
const UI_TICKET_TTL_MS = 60 * 1000;
const uiTickets = new Map(); // ticket → { userId, expiresAt }

function issueUiTicket(userId) {
  const ticket = 'uit-' + crypto.randomBytes(18).toString('hex');
  // 만료 티켓 청소 — 발급마다 훑어 누적 방지(스윕 주기 사이 보강).
  const now = Date.now();
  for (const [t, s] of uiTickets) { if (s.expiresAt < now) uiTickets.delete(t); }
  uiTickets.set(ticket, { userId: String(userId), expiresAt: now + UI_TICKET_TTL_MS });
  return ticket;
}

// 1회용 — 성공/실패 무관 조회 즉시 폐기. 유효하면 userId, 아니면 null.
function redeemUiTicket(ticket) {
  if (!ticket) return null;
  const s = uiTickets.get(ticket);
  if (s) uiTickets.delete(ticket);
  if (!s || s.expiresAt < Date.now()) return null;
  return s.userId;
}

// ── 앱 터미널 ─────────────────────────────────────────────────────────

// POST /api/daemon/terminal/start 에서 호출(인증 후). 데몬 오프라인이면 throw.
function issueTerminalToken(userId, cwd, paneId, win, client, runnerId, terminalProtocol, deviceName) {
  // runnerId — 대상 호스트(DaemonDevice.id) 지정. 다른 PC 의 워크스페이스를 열 때 활성 러너를
  //  건드리지 않고 그 호스트로 직결한다(멀티 PC). 같은 userId 의 러너만 조회되므로 월경 불가.
  const rid = Number.isInteger(runnerId) ? runnerId
    : (typeof runnerId === 'string' && /^\d+$/.test(runnerId) ? parseInt(runnerId, 10) : null);
  if (!pickConn(userId, rid != null ? { runnerId: rid } : undefined)) {
    const err = new Error(rid != null ? '대상 PC 데몬이 연결되어 있지 않습니다.' : 'PC 데몬이 연결되어 있지 않습니다.');
    err.statusCode = 409;
    throw err;
  }
  // 토큰 = 스트림별 고유 난수. (구) 사용자당 고정 HMAC 토큰은 여러 pane/기기의 start 가 같은
  //  토큰의 {paneId, client, win} 을 서로 덮어써, 한 기기의 스트림이 다른 기기의 pane 세션에
  //  attach(-d 상호 킥 = "detached" 무한 반복)되는 혼선을 만들었다. 재접속은 각자의 토큰 URL 로
  //  그대로 가능(TTL 은 resolve 시 연장).
  const token = 'dterm-' + crypto.randomBytes(18).toString('hex');
  // 만료 토큰 청소 — 스트림별 토큰이라 방치하면 누적된다.
  const nowTs = Date.now();
  for (const [t, s] of termTokens) { if (s.expiresAt < nowTs) termTokens.delete(t); }
  // cwd(데몬 홈-기준 상대경로) — 진입한 워크스페이스 폴더에서 터미널을 시작. 빈 문자열=홈.
  // paneId — pane 별 독립 tmux 세션 식별(여러 터미널 pane 이 각자 다른 window 를 동시에 보게).
  // win — 이 pane 이 표시할 tmux window(정수). 앱이 미리 확보해 넘기면 데몬이 attach 와 동시에 select.
  // client — 요청 기기의 안정 키. pane 세션을 기기별로 분리(같은 세션 다중 attach 시 tmux 크기 공유 방지).
  const winNum = Number.isInteger(win) ? win : null;
  // terminalProtocol — 3(CPT3: 데몬 정본 VT + 소유자 1명, codingpt_daemon/docs/terminal-v3-design.md).
  //  릴레이는 값을 **그대로 전달만** 하고 판정은 데몬이 한다. 1·2 는 2026-09-06 데몬에서 삭제됐고
  //  ("앱/PC 버전이 오래됐습니다" 안내 후 종료), 여기서 강등하지 않는 것 자체가 계약이다 —
  //  예전에 이 함수가 3 을 2 로 깎아 v3 가 조용히 안 켜진 사고가 있었다(crossimpl 테스트로 고정).
  const pn = Number(terminalProtocol);
  const protocol = pn === 3 ? 3 : pn === 2 ? 2 : 1;
  // deviceName — v3 소유권 표시용 사람 이름("폰이 크기를 잡고 있음"). 없으면 데몬이 client 키로 대체.
  const dname = typeof deviceName === 'string' ? deviceName.slice(0, 64) : '';
  termTokens.set(token, { userId, cwd: typeof cwd === 'string' ? cwd : '', paneId: typeof paneId === 'string' ? paneId : '', win: winNum, client: typeof client === 'string' ? client : '', runnerId: rid, terminalProtocol: protocol, deviceName: dname, expiresAt: Date.now() + TERM_TOKEN_TTL_MS });
  return token;
}

// stream_open params 조립(터미널) — cols/rows 는 앱이 접속 직후 resize 로 보정하므로 기본값으로 시작.
//  sid 는 **선협상됐을 때만** 실린다(데몬 pty.js:357 이 params.sid 로만 봉인 모드를 켠다).
//  협상이 없었으면 필드 자체가 없어 오늘과 100% 동일한 평문 경로다 → 테스트로 고정한다(sid 유실 =
//  뷰어는 봉인해 보내고 호스트는 세션을 못 찾아 4090, 화면만 안 열리는 조용한 죽음).
//  ★ 킬스위치는 **주입 지점에서도** 확인한다(협상 지점만 막으면 스위치가 절반만 회수된다):
//    협상은 토큰 발급 1회지만 그 토큰의 **모든 재연결**이 같은 sid 를 재사용한다(TTL 1h, 접근 시 연장).
//    스위치를 내린 이유가 "sid 주입이 잘못돼 터미널이 4090 무한 재연결" 인데, 이미 발급된 토큰이
//    계속 sid 를 싣는다면 그 회귀를 회수하지 못한다. 아래 게이트가 그 잔여 경로를 닫는다.
function sidOf(sess) {
  if (!e2eeStreamEnabled()) return {};
  return sess && sess.e2ee && sess.e2ee.sid ? { sid: sess.e2ee.sid } : {};
}
function ptyStreamParams(sess) {
  return {
    cols: 80, rows: 24,
    cwd: sess.cwd || '', paneId: sess.paneId || '',
    win: Number.isInteger(sess.win) ? sess.win : undefined,
    client: sess.client || '',
    ...(sess.terminalProtocol === 2 || sess.terminalProtocol === 3 ? { terminalProtocol: sess.terminalProtocol } : {}),
    ...(sess.deviceName ? { deviceName: sess.deviceName } : {}),
    ...sidOf(sess),
  };
}
// stream_open params 조립(포워딩) — 터미널과 같은 규칙.
function tcpStreamParams(sess) {
  return { port: sess.port, ...sidOf(sess) };
}

function resolveTermToken(token) {
  const sess = termTokens.get(token);
  if (!sess || sess.expiresAt < Date.now()) { if (sess) termTokens.delete(token); return null; }
  sess.expiresAt = Date.now() + TERM_TOKEN_TTL_MS;
  return sess;
}

// GET /api/daemon/terminal/:token 업그레이드(앱→back).
// 앱 핸드셰이크를 먼저 완료(빠른 open) 후 데몬에 PTY 스트림을 열어 브리지.
function handleAppTerminalUpgrade(token, req, socket, head) {
  const sess = resolveTermToken(token);
  if (!sess) { try { socket.destroy(); } catch (_) { /* noop */ } return; }
  wss.handleUpgrade(req, socket, head, async (appWs) => {
    let daemonWs = null;
    // 브리지 성립 전(데몬 다이얼백 대기 중) 도착한 앱 메시지 버퍼 — 앱은 open 직후 곧바로 첫
    //  resize 를 보내는데, 리스너가 없으면 통째로 유실된다. 첫 resize 유실 = 창/클라이언트가
    //  80x24 로 남고, 이후 select 리사이즈가 스테일 크기와 핑퐁하며 셸 프롬프트가 누적된다(실측 근원).
    const early = [];
    const earlyFn = (data, isBinary) => { early.push([data, isBinary]); };
    appWs.on('message', earlyFn);
    // 이 터미널을 실제로 여는 대상 러너 conn — 라이브 터미널 카운트로 동면을 막는다.
    //  runnerId 지정(다른 PC 워크스페이스)이면 그 호스트로 직결, 아니면 활성 러너.
    const connOpts = Number.isInteger(sess.runnerId) ? { runnerId: sess.runnerId } : undefined;
    const ptyConn = pickConn(sess.userId, connOpts);
    try {
      // cols/rows 는 앱이 접속 직후 resize 프레임으로 보정하므로 기본값으로 시작. cwd=진입 워크스페이스 폴더.
      daemonWs = await openStream(sess.userId, 'pty', ptyStreamParams(sess), connOpts);
    } catch (e) {
      const msg = e.message === 'DAEMON_OFFLINE' ? 'PC 데몬이 오프라인입니다.' : ('터미널을 열 수 없습니다: ' + e.message);
      try { appWs.send('\r\n\x1b[31m' + msg + '\x1b[0m\r\n'); appWs.close(); } catch (_) { /* noop */ }
      return;
    }
    if (ptyConn) {
      ptyConn.liveTerminals = (ptyConn.liveTerminals || 0) + 1;
      const dec = () => { ptyConn.liveTerminals = Math.max(0, (ptyConn.liveTerminals || 1) - 1); };
      appWs.once('close', dec);
      appWs.once('error', dec);
    }
    appWs.off('message', earlyFn);
    bridge(appWs, daemonWs, `pty userId=${sess.userId}`);
    // 버퍼된 메시지(첫 resize 등)를 데몬으로 순서대로 재생.
    for (const [d, b] of early) {
      try { if (daemonWs.readyState === WebSocket.OPEN) daemonWs.send(d, { binary: b }); } catch (_) { /* noop */ }
    }
  });
}

// ── 앱 포트 포워딩 ────────────────────────────────────────────────────
// 원격 기기(폰/타 PC)가 자기 127.0.0.1:<port> 리스너로 받은 TCP 연결 1개당 WS 1개를 열어
// raw 바이트를 파이프(ssh -L 모델). back 은 데몬 dial-back TCP 스트림과 브리지만 한다.
// 터미널 릴레이와 동일 패턴, kind 만 'pty'→'tcp'.
const FWD_TOKEN_TTL_MS = 60 * 60 * 1000; // 포워딩 토큰 1시간(접근 시 갱신)
const fwdTokens = new Map(); // token → { userId, port, runnerId, expiresAt }

// POST /api/daemon/forward/start 에서 호출(인증 후). 대상 러너 오프라인이면 throw.
function issueForwardToken(userId, port, runnerId) {
  const rid = Number.isInteger(runnerId) ? runnerId
    : (typeof runnerId === 'string' && /^\d+$/.test(runnerId) ? parseInt(runnerId, 10) : null);
  if (!pickConn(userId, rid != null ? { runnerId: rid } : undefined)) {
    const err = new Error(rid != null ? '대상 PC 데몬이 연결되어 있지 않습니다.' : 'PC 데몬이 연결되어 있지 않습니다.');
    err.statusCode = 409;
    throw err;
  }
  const token = 'dfwd-' + crypto.randomBytes(18).toString('hex');
  // 만료 토큰 청소 — 발급마다 훑어 누적 방지(터미널과 동일).
  const nowTs = Date.now();
  for (const [t, s] of fwdTokens) { if (s.expiresAt < nowTs) fwdTokens.delete(t); }
  fwdTokens.set(token, { userId, port, runnerId: rid, expiresAt: Date.now() + FWD_TOKEN_TTL_MS });
  return token;
}

// 토큰은 (port,runner)당 재사용 — 동시 TCP 연결 여러 개가 같은 토큰으로 각자 WS 를 연다(삭제 금지).
function resolveForwardToken(token) {
  const sess = fwdTokens.get(token);
  if (!sess || sess.expiresAt < Date.now()) { if (sess) fwdTokens.delete(token); return null; }
  sess.expiresAt = Date.now() + FWD_TOKEN_TTL_MS;
  return sess;
}

// GET /api/daemon/forward/:token 업그레이드(앱→back). TCP 연결 1개 = WS 1개.
function handleForwardUpgrade(token, req, socket, head) {
  const sess = resolveForwardToken(token);
  if (!sess) { try { socket.destroy(); } catch (_) { /* noop */ } return; }
  wss.handleUpgrade(req, socket, head, async (appWs) => {
    let daemonWs = null;
    // 브리지 성립 전 도착한 앱 메시지 버퍼 — 클라이언트는 open 직후 첫 HTTP 요청 바이트를 보낸다.
    const early = [];
    const earlyFn = (data, isBinary) => { early.push([data, isBinary]); };
    appWs.on('message', earlyFn);
    try {
      daemonWs = await openStream(sess.userId, 'tcp', tcpStreamParams(sess), sess.runnerId != null ? { runnerId: sess.runnerId } : undefined);
    } catch (_) {
      // raw TCP 바이트 스트림 — 에러 텍스트를 보내면 스트림이 오염되므로 그냥 닫는다.
      try { appWs.close(1011); } catch (_) { /* noop */ }
      return;
    }
    appWs.off('message', earlyFn);
    bridge(appWs, daemonWs, `fwd userId=${sess.userId} port=${sess.port}`);
    // 버퍼된 메시지(첫 요청 바이트)를 데몬으로 순서대로 재생.
    for (const [d, b] of early) {
      try { if (daemonWs.readyState === WebSocket.OPEN) daemonWs.send(d, { binary: b }); } catch (_) { /* noop */ }
    }
  });
}

// ── 모바일 화면 라이브 영상 릴레이 ────────────────────────────────────
// 폰·다른 PC 가 그 PC 에 붙은 기기 화면(H.264)을 보는 길. 터미널(pty)·포워딩(tcp)과 **같은 배관**이고
// kind 만 'emu' 다. 서버는 프레임을 해석하지 않는다 — 바이트를 그대로 잇기만 한다.
//
// ⚠ 왜 폴링(emulator.frame)을 안 쓰나: 그건 매 장 전체 화면을 떠서 JPEG 로 만들어 base64 로
//  실어 나른다. 폰에서 1~2 fps 였고, 화면이 안 바뀌어도 계속 그 값을 태웠다. H.264 는 변한 것만
//  보내서 정지 화면이 사실상 0 이다(실측: 6 KB/s vs 55 KB/s).
const EMU_TOKEN_TTL_MS = 60 * 60 * 1000;
const emuTokens = new Map(); // token → { userId, deviceId, runnerId, expiresAt }

/** POST /api/daemon/emulator/stream 에서 호출(인증 후). 대상 러너 오프라인이면 throw. */
function issueEmulatorStreamToken(userId, deviceId, runnerId) {
  const rid = Number.isInteger(runnerId) ? runnerId
    : (typeof runnerId === 'string' && /^\d+$/.test(runnerId) ? parseInt(runnerId, 10) : null);
  if (!pickConn(userId, rid != null ? { runnerId: rid } : undefined)) {
    const err = new Error(rid != null ? '대상 PC 데몬이 연결되어 있지 않습니다.' : 'PC 데몬이 연결되어 있지 않습니다.');
    err.statusCode = 409;
    throw err;
  }
  const token = 'demu-' + crypto.randomBytes(18).toString('hex');
  const nowTs = Date.now();
  for (const [t, sess] of emuTokens) { if (sess.expiresAt < nowTs) emuTokens.delete(t); }
  emuTokens.set(token, { userId, deviceId: String(deviceId || ''), runnerId: rid, expiresAt: nowTs + EMU_TOKEN_TTL_MS });
  return token;
}

function resolveEmulatorStreamToken(token) {
  const sess = emuTokens.get(token);
  if (!sess || sess.expiresAt < Date.now()) { if (sess) emuTokens.delete(token); return null; }
  sess.expiresAt = Date.now() + EMU_TOKEN_TTL_MS;
  return sess;
}

/** GET /api/daemon/emustream/:token 업그레이드(앱→back). 한 시청자 = WS 1개. */
function handleEmulatorStreamUpgrade(token, req, socket, head) {
  const sess = resolveEmulatorStreamToken(token);
  if (!sess) { try { socket.destroy(); } catch (_) { /* noop */ } return; }
  wss.handleUpgrade(req, socket, head, async (appWs) => {
    let daemonWs = null;
    try {
      daemonWs = await openStream(sess.userId, 'emu', { id: sess.deviceId },
        sess.runnerId != null ? { runnerId: sess.runnerId } : undefined);
    } catch (e) {
      //  화면이 "왜 안 되는지" 를 알아야 폴링으로 돌아갈지 판단한다 — 조용히 닫지 않는다.
      const message = e.message === 'DAEMON_OFFLINE' ? 'PC 데몬이 오프라인입니다.' : e.message;
      try { appWs.send(JSON.stringify({ type: 'error', message })); appWs.close(); } catch (_) { /* noop */ }
      return;
    }
    bridge(appWs, daemonWs, `emu userId=${sess.userId} dev=${sess.deviceId}`);
  });
}

// ── LAN 직결 시그널링(기능4) ───────────────────────────────────────────
// 서버는 "소개장"만 낸다: 데몬의 사설 IP 후보를 보관하고, 뷰어가 요청하면 단명 grant 를 만들어
//  ① 대상 데몬에 제어 WS 로 미리 통지 ② 뷰어에 (주소 후보 + grant) 회신.
//  실제 바이트는 서버를 거치지 않는다 → 릴레이(bridge/proxyHttp)는 **무수정**으로 영구 폴백에 남는다.

// hello.lan / lan_update 반영. 주소가 실제로 바뀐 경우만 lanEpoch 를 올리고 클라이언트에 통지한다
//  (통지 = 재승격 트리거. 무의미한 팬아웃은 사이드바 재랜더만 유발하므로 diff 로 억제).
function applyLanInfo(userId, conn, raw) {
  const next = lanDirect.normLanInfo(raw);
  const prev = conn.lan;
  if (lanDirect.sameLanInfo(prev, next)) return;
  conn.lan = next;
  conn.lanEpoch += 1;
  console.log(`[daemonRelay] LAN 주소 신고 device=#${conn.deviceId} ${next ? `${next.addrs.map((a) => a.host).join(',')}:${next.port}` : '(없음)'} epoch=${conn.lanEpoch}`);
  // 기존 runner_status 채널 재사용(새 WS 이벤트 타입 추가 금지 규율). online:true 로만 보내므로
  //  오프라인 오탐이 원리적으로 불가능하다 — 클라의 applyHostOnline 은 변화 없으면 즉시 return.
  fanoutRunnerStatus(userId, {
    deviceId: conn.deviceId, online: true, kind: conn.kind, deviceName: conn.deviceName,
    e2eeEpoch: conn.e2eeEpoch || 0, lanCapable: !!next, lanEpoch: conn.lanEpoch,
  });
}

function lanErr(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

/**
 * 단명 LAN grant 발급 + 대상 데몬 사전 통지.
 *  · (뷰어 clientKey, 대상 PC, purpose=scopes) 에 바인딩 · 단일 사용 · 짧은 TTL
 *  · 서버는 grant 를 검증하지 않는다(검증 주체 = 데몬 리스너). 그래서 서버가 secret 을 알아도
 *    사설망 인접성 + challenge-response 없이는 쓸 수 없다.
 *  · **에러 문구에 '데몬이 연결'/'DAEMON_OFFLINE' 을 절대 넣지 않는다** — 모바일이 그 문구 정규식으로
 *    "호스트 오프라인"을 판정하기 때문(설계 §5.3). LAN 실패가 오프라인 UX 를 켜면 그게 곧 오탐이다.
 */
function issueLanGrant(userId, hostDeviceId, opts) {
  if (!lanCfg.lanEnabled()) throw lanErr('LAN 직결이 비활성화되어 있습니다.', 404, 'LAN_UNSUPPORTED');
  const rid = Number.isInteger(hostDeviceId) ? hostDeviceId
    : (typeof hostDeviceId === 'string' && /^\d+$/.test(hostDeviceId) ? parseInt(hostDeviceId, 10) : null);
  const conn = pickConn(userId, rid != null ? { runnerId: rid } : undefined);
  // 대상 PC 가 릴레이에도 안 붙어 있음 = LAN 을 시도할 근거가 없다. 오프라인 UX 판정은
  //  기존 runner_status/리컨실러가 하고, 여기서는 코드만 준다(클라는 조용히 릴레이 유지).
  if (!conn) throw lanErr('대상 PC 에 직결할 수 없습니다.', 409, 'LAN_HOST_OFFLINE');
  // 클라우드 러너는 컨테이너 안이라 LAN 개념이 없다(같은 Wi-Fi 가 아님).
  if (conn.kind !== 'local') throw lanErr('이 호스트는 직결을 지원하지 않습니다.', 404, 'LAN_UNSUPPORTED');
  // caps 교집합 게이팅 — 데몬이 lan.v1 을 신고하지 않으면 리스너가 없다(구 데몬/CPT_LAN=0).
  if (!(conn.caps || []).includes('lan.v1') || !conn.lan) {
    throw lanErr('이 호스트는 직결을 지원하지 않습니다.', 404, 'LAN_UNSUPPORTED');
  }
  // scope = 서버 허용(LAN_SCOPES) ∩ 클라 요청 ∩ 데몬 신고. 데몬이 안 쓰는 scope 를 실어 주면
  //  뷰어가 그 채널을 열려다 거부당해 경로가 헛되게 강등된다 → 발급 단계에서 미리 깎는다.
  let allowed = lanCfg.allowedScopes();
  if (Array.isArray(conn.lan.daemonScopes)) allowed = allowed.filter((s) => conn.lan.daemonScopes.includes(s));
  const scopes = lanDirect.normScopes(opts && opts.scopes, allowed);
  if (!scopes.length) throw lanErr('허용된 직결 범위가 없습니다.', 403, 'LAN_SCOPE');
  if (!lanDirect.allowGrant(userId, conn.deviceId)) {
    throw lanErr('직결 요청이 너무 잦습니다.', 429, 'LAN_RATE_LIMITED');
  }

  const grant = lanDirect.newGrant({
    hostDeviceId: conn.deviceId,
    clientKey: (opts && opts.clientKey) || '',
    kind: (opts && opts.kind) || 'mobile',
    scopes,
    ttlMs: lanCfg.grantTtlMs(),
  });
  try {
    conn.ws.send(JSON.stringify({
      type: 'lan_grant', grantId: grant.grantId, secret: grant.secret,
      clientKey: grant.clientKey, kind: grant.kind, scopes: grant.scopes, expiresAt: grant.expiresAt,
    }));
  } catch (_) {
    // 통지 실패 = 데몬이 이 grant 를 모른다 → 뷰어에 주면 반드시 실패한다. 폐기하고 릴레이로.
    throw lanErr('직결 준비에 실패했습니다.', 502, 'LAN_NOTIFY_FAILED');
  }
  conn.lastActivityAt = Date.now();
  return {
    grantId: grant.grantId,
    secret: grant.secret,
    expiresAt: grant.expiresAt,
    ttlMs: grant.ttlMs,
    scopes: grant.scopes,
    hostDeviceId: conn.deviceId,
    machineId: conn.machineId || null,
    proto: conn.lan.proto,
    lanEpoch: conn.lanEpoch,
    endpoints: lanDirect.endpointsOf(conn.lan),
  };
}

// ── 양방향 브리지 ─────────────────────────────────────────────────────
// 메시지 단위 릴레이(텍스트/바이너리 구분 보존 — resize JSON 은 텍스트, stdin 은 바이너리).
// raw 소켓 pipe 는 WS 마스킹(클라→서버만 마스킹) 때문에 불가.
function bridge(aWs, bWs, label) {
  const openedAt = Date.now();
  const relay = (from, to) => {
    from.on('message', (data, isBinary) => {
      try { if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary }); } catch (_) { /* noop */ }
    });
  };
  relay(aWs, bWs);
  relay(bWs, aWs);
  const ka = setInterval(() => {
    try { if (aWs.readyState === WebSocket.OPEN) aWs.ping(); } catch (_) { /* noop */ }
    try { if (bWs.readyState === WebSocket.OPEN) bWs.ping(); } catch (_) { /* noop */ }
  }, PING_INTERVAL_MS);
  const cleanup = (why) => {
    clearInterval(ka);
    try { aWs.close(); } catch (_) { /* noop */ }
    try { bWs.close(); } catch (_) { /* noop */ }
    console.log(`[daemonRelay] 브리지 종료 (${label}) why=${why} aliveMs=${Date.now() - openedAt}`);
  };
  aWs.on('close', () => cleanup('app-close'));
  bWs.on('close', () => cleanup('daemon-close'));
  aWs.on('error', () => cleanup('app-error'));
  bWs.on('error', () => cleanup('daemon-error'));
}

// ── 상태 조회/강제 종료 ───────────────────────────────────────────────

// 활성 러너 conn 반환(상태 표시용 — deviceName/platform/connectedAt). 없으면 null.
function getConnection(userId) {
  return pickConn(userId) || null;
}

function disconnectDevice(deviceId) {
  for (const [, entry] of connections) {
    const conn = entry.runners.get(Number(deviceId));
    if (conn) {
      try { conn.ws.close(4001, 'revoked'); } catch (_) { /* noop */ }
      return true;
    }
  }
  return false;
}

// ── 프리뷰 프록시(데몬 dev 서버) ───────────────────────────────────────
// dial-back TCP 터널(kind:'tcp')로 사용자 PC 의 127.0.0.1:<port> 에 붙어 HTTP/HMR 을 프록시한다.
// 데몬은 HTTP 를 해석하지 않고 raw 바이트만 릴레이 → back 이 HTTP 를 종단(요청 재구성/응답 파이프).

// 스트림 WS 를 Node Duplex(바이트 스트림)로 감싸 http.request 의 소켓으로 쓴다.
// createWebSocketStream 은 바이너리 메시지를 이어붙인 바이트 스트림을 준다(TCP 등가).
// http 가 호출하는 소켓 메서드 몇 개를 no-op 으로 스텁(Duplex 엔 없음).
function wsToSocket(ws) {
  const duplex = WebSocket.createWebSocketStream(ws, { allowHalfOpen: false });
  const noop = () => duplex;
  duplex.setNoDelay = duplex.setKeepAlive = duplex.setTimeout = noop;
  duplex.ref = duplex.unref = noop;
  return duplex;
}

// HTTP 프록시 한 건 = dial-back 터널 한 개(요청마다 새 연결, Connection: close).
//  connOpts.runnerId 지정 시 그 호스트로 터널(원격 PC 프리뷰) — 미지정=활성 러너.
async function proxyHttp(userId, port, path, req, res, connOpts) {
  let ws;
  try {
    ws = await openStream(userId, 'tcp', { port }, connOpts);
  } catch (e) {
    if (!res.headersSent) res.status(502).end('preview: 데몬 연결 실패 — ' + e.message);
    return;
  }
  const socket = wsToSocket(ws);
  const headers = { ...req.headers };
  delete headers.host; // dev 서버가 보는 Host 는 localhost:port
  headers.host = `localhost:${port}`;
  headers.connection = 'close'; // 단발 터널 — 응답 후 종료
  delete headers['accept-encoding']; // 재작성/버퍼링 대비 압축 회피(dev 서버는 대개 비압축)

  const upstream = http.request(
    { createConnection: () => socket, method: req.method, path, headers, timeout: 30000 },
    (up) => {
      if (!res.headersSent) res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (e) => {
    if (!res.headersSent) res.status(502).end('preview proxy error: ' + e.message);
    else { try { res.end(); } catch (_) { /* noop */ } }
    try { ws.close(); } catch (_) { /* noop */ }
  });
  upstream.on('timeout', () => { try { upstream.destroy(); } catch (_) { /* noop */ } });
  res.on('close', () => { try { ws.close(); } catch (_) { /* noop */ } });
  req.pipe(upstream);
}

// HMR 등 WebSocket 업그레이드 프록시 — dial-back 터널에 원본 업그레이드 요청을 재구성해 쓰고 raw 브리지.
async function proxyWs(userId, port, path, req, socket, head, connOpts) {
  let ws;
  try { ws = await openStream(userId, 'tcp', { port }, connOpts); }
  catch (_) { try { socket.destroy(); } catch (_2) { /* noop */ } return; }
  const tunnel = wsToSocket(ws);

  const headers = { ...req.headers };
  delete headers.host;
  headers.host = `localhost:${port}`;
  const lines = [`${req.method} ${path} HTTP/1.1`];
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) v.forEach((vv) => lines.push(`${k}: ${vv}`));
    else lines.push(`${k}: ${v}`);
  }
  tunnel.write(lines.join('\r\n') + '\r\n\r\n');
  if (head && head.length) tunnel.write(head);

  tunnel.pipe(socket);
  socket.pipe(tunnel);
  const cleanup = () => {
    try { tunnel.destroy(); } catch (_) { /* noop */ }
    try { socket.destroy(); } catch (_) { /* noop */ }
    try { ws.close(); } catch (_) { /* noop */ }
  };
  tunnel.on('error', cleanup); socket.on('error', cleanup);
  tunnel.on('close', cleanup); socket.on('close', cleanup);
}

// 토큰/펜딩 스윕
const _sweeper = setInterval(() => {
  const now = Date.now();
  for (const [t, s] of termTokens) { if (s.expiresAt < now) termTokens.delete(t); }
  for (const [t, s] of fwdTokens) { if (s.expiresAt < now) fwdTokens.delete(t); }
  for (const [t, s] of uiTickets) { if (s.expiresAt < now) uiTickets.delete(t); }
  for (const [u, r] of uiCmdRate) { if (now - r.windowStart >= 1000) uiCmdRate.delete(u); } // 지난 창 카운터 정리
  lanDirect.sweepGrantRate(now); // LAN grant 발급 카운터(1분 창) 정리
}, 5 * 60 * 1000);
if (_sweeper.unref) _sweeper.unref();

module.exports = {
  handleControlUpgrade,
  handleStreamUpgrade,
  handleAppTerminalUpgrade,
  handleAgentStreamUpgrade,
  openStream,
  callRpc,
  issueTerminalToken,
  issueForwardToken,
  issueEmulatorStreamToken,
  handleEmulatorStreamUpgrade,
  issueLanGrant,
  handleForwardUpgrade,
  getConnection,
  disconnectDevice,
  setActiveRunner,
  listRunners,
  listCloudRunners,
  fanoutSyncEvent,
  fanoutNotifEvent,
  fanoutApprovalEvent,
  fanoutDeviceApproval,
  notifyRunnersE2ee,
  fanoutChatEvent,
  fanoutConvEvent,
  fanoutAgentState,
  negotiateStreamE2ee,
  hostE2eeEpoch,
  fanoutAccountDeleted,
  fanoutAppearance,
  fanoutDeviceUpdated,
  fanoutChannelEvent,
  hasActiveMobileClient,
  presentClient,
  listUiClients,
  requestPcUpdate,
  issueUiTicket,
  addEventClient,
  removeEventClient,
  proxyHttp,
  proxyWs,
  pickConn,
  _normCaps: normCaps, // 테스트 노출(순수 함수) — 데몬 리포의 `_states` 컨벤션 미러
  _normCmdNames: normCmdNames,
  _clientCanRun: clientCanRun,
  _maybeNotify: maybeNotify, // 테스트 노출 — hint/event 폴백 계약 고정(기능2)
  _e2eeHintKinds: E2EE_HINT_KINDS, // 테스트 노출 — 어떤 kind 가 데몬 힌트를 유발하는지 계약 고정
  _convEventPayload: convEventPayload, // 테스트 노출 — conv_event 화이트리스트 계약 고정(채팅 v2)
  _agentBuf: agentBuf, // 테스트 노출 — conv_event 가 리플레이 버퍼에 들어가지 않음을 고정
  _normAgentState: normAgentState, // 테스트 노출 — 데몬이 실제로 보내는 프레임으로 계약 고정(기능3)
  _normE2eeOffer: normE2eeOffer,   // 테스트 노출 — 오퍼 형식 게이트(기능2 D단계)
  _ptyStreamParams: ptyStreamParams, // 테스트 노출 — sid 주입이 실제로 params 에 실리는지 고정
  _tcpStreamParams: tcpStreamParams,
  _termTokens: termTokens,         // 테스트 노출 — 토큰에 sid 가 붙는지 확인(내부 상태 검사용)
  _fwdTokens: fwdTokens,
  _connections: connections,       // 테스트 노출 — 러너 conn 주입(멀티 PC 라우팅 계약 검증)
  _agentStateLast: agentStateLast, // 테스트 노출 — 라스트-스테이트 캐시(리플레이/폐기 규칙)
  _agentWsClients: agentWsClients,  // 테스트 노출 — WSS 구독자 집합(팬아웃 계약 검증)
  _replayAgentStates: replayAgentStates,
  _replayRunnerStatus: replayRunnerStatus, // 테스트 노출 — 자물쇠 배지 급여 경로(ui_hello 캐치업)
  _registerAgentWs: registerAgentWs,       // 테스트 노출 — ui_hello 분기를 실제로 태워 배선을 고정
  _forgetAgentStatesOf: forgetAgentStatesOf,
  _registerControl: registerControl,       // 테스트 노출 — runner_busy/끊김 푸시(F4) 배선을 실제 분기로 고정
  _busyTimers: busyTimers,
  BUSY_DISCONNECT_GRACE_MS,
};
