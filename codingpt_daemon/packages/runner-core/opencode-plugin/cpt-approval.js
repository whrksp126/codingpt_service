// cpt-approval.js — CodingPT 승인 브릿지(2026-12-12, P3/1d). opencode 플러그인.
//
// 역할: 로컬 모델(opencode 엔진)의 **자동 모드** — 웬만한 작업은 자동으로 허용하고,
//  위험·중요 작업만 사용자 승인 요청(데몬 승인 인박스 ↔ 폰/PC 카드)으로 보낸다.
//
//  배선(정본 = codingpt_back/docs/opencode-engine-design.md):
//   · 정책 = <OPENCODE_CONFIG_DIR>/cpt-policy.json — 데몬(local-llm.js writeOpencodeConfig)이 매 런치마다 쓴다.
//     { auto: bool, danger: [정규식 원문…], sock: cpt.sock 경로 }
//   · 자동 모드 on + 위험 아님 → effect='allow'(묻지 않고 진행).
//   · 자동 모드 on + 위험 + **TUI** → cpt.sock `approval.request`(블로킹) — 데몬 승인 인박스 → 폰/PC 카드.
//     allow → effect='allow' · deny → effect='deny'+message · defer/오류/데몬 오프라인 → **변화 없음**
//     (= ask → TUI 다이얼로그 = 기능1 도입 전과 동일한 폴백. 어떤 실패 경로에서도 allow 를 만들지 않는다).
//   · 자동 모드 on + 위험 + **채팅(ACP)** → 변화 없음(ask) — 채팅 승인은 ACP request 경로가 받는다(정본 문서 §1f).
//   · 자동 모드 off → 플러그인 무작용 — opencode 자체 규칙대로 전부 물어본다(평소 흐름).
//   · 스레드 오버라이드: env CPT_OPENCODE_AUTO='1'/'0' 이 정책 파일보다 우선(채팅 모드 알약 — conv.js 가 설정).
//
//  위험 기준(default,task.llm.config 로 조정): rm -rf 계열·sudo·git push·reset --hard·clean -f·
//  파이프 쉘 실행(curl|sh)·deploy·mkfs/dd·시크릿 파일(.env·credentials·.ssh·.aws·id_rsa·*.pem·auth.json).
//  쉘 명령(shell)과 파일 경로(edit/write) 양쪽에 같은 정규식 목록을 대조한다.
//
//  이 파일은 데몬이 config 디렉토리의 plugin/ 서브디렉토리로 복사한다(원본 = 이 리포).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// opencode action → claude형 도구 이름(approvals.js summaryOf/diffOf 가 카드로 그릴 재료).
const TOOL_OF = { shell: 'Bash', edit: 'Edit', write: 'Write', read: 'Read', webfetch: 'WebFetch', websearch: 'WebSearch' };
// 명령/경로 양쪽에 대조하는 action(쉘=명령 원문, 파일=경로).
const TARGETED = new Set(['shell', 'edit', 'write']);

function readPolicy() {
  try {
    const dir = process.env.OPENCODE_CONFIG_DIR;
    if (!dir) return null;
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'cpt-policy.json'), 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch (_) { return null; }
}

function autoOn(pol) {
  const env = process.env.CPT_OPENCODE_AUTO;
  if (env === '1') return true;
  if (env === '0') return false;
  return !!(pol && pol.auto);
}

// ★ resources **전체**를 대조한다 — [0]만 보면 구멍이 있다(2026-12-12 실측): 쉘 호출 하나가
//  명령 여러 개를 배열로 묶어 온다("ls -la x" · "rm -rf y" · "echo z" …) — [0] 만 보면 앞의 무해한
//  명령이 위험한 형제를 통과시킨다. 어떤 resource 에 걸리든 위험(조각 조립 회피는 정규식이 담당).
function dangerousOf(pol, event) {
  if (!pol || !Array.isArray(pol.danger) || !pol.danger.length) return false;
  const action = String(event && event.action || '');
  if (!TARGETED.has(action)) return false;
  const targets = (Array.isArray(event.resources) ? event.resources : []).map((x) => String(x || '')).filter(Boolean);
  if (!targets.length) return false;
  for (const pat of pol.danger) {
    let re;
    try { re = new RegExp(pat, 'i'); } catch (_) { continue; /* 잘못된 기준은 무시 */ }
    for (const target of targets) { if (re.test(target)) return true; }
  }
  return false;
}

/** 데몬 승인 인박스 — cpt.sock one-shot(요청 1줄 → 결정 1줄, 블로킹). 실패/defer 는 null(=ask 폴백). */
function approvalRequest(pol, event) {
  return new Promise((resolve) => {
    const sock = (pol && pol.sock) || process.env.CPT_SOCK || path.join(os.homedir(), '.codingpt', 'cpt.sock');
    let conn;
    try { conn = net.createConnection(sock); } catch (_) { return resolve(null); }
    let buf = '';
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); try { conn.destroy(); } catch (_) { /* noop */ } resolve(v); };
    // 데몬 하드 타임아웃(기본 24h)과 같은 상한 — 데몬이 먼저 답하거나 소켓이 끊긴다(settle ①).
    const timer = setTimeout(() => done(null), 24 * 3600 * 1000);
    const action = String(event.action || '');
    const resources = (Array.isArray(event.resources) ? event.resources : []).map((x) => String(x || ''));
    // 쉘은 조각 여러 개일 수 있다 — 카드에는 전부 보여줘야 한다(조립 회피: 하나만 보고 승인하면 나머지가 새는 구멍).
    const all = resources.filter(Boolean).join('\n');
    const toolInput = action === 'shell' ? { command: all }
      : TARGETED.has(action) ? { file_path: resources[0] || '' }
      : { ...((event.metadata && event.metadata.input && typeof event.metadata.input === 'object') ? event.metadata.input : {}), ...(all ? { resources } : {}) };
    const ctx = {
      cwd: process.cwd(),
      ws: typeof process.env.CPT_WS === 'string' ? process.env.CPT_WS : '',
      tmux: process.env.CPT_TSESSION ? { session: process.env.CPT_TSESSION } : undefined,
    };
    conn.on('connect', () => {
      try {
        conn.write(JSON.stringify({
          id: 'ocp' + Date.now(), cmd: 'approval.request',
          args: {
            agent: 'opencode', hookEventName: 'PermissionRequest',
            sessionId: event.sessionID || null, toolUseId: null,
            toolName: TOOL_OF[action] || action, toolInput,
            permissionMode: autoOn(pol) ? 'auto' : null,
            // 데몬 waitMs 기본(하드 타임아웃)을 그대로 쓴다 — 마감 없는 원격 응답(2026-07-28 결정).
          },
          ctx,
        }) + '\n');
      } catch (_) { done(null); }
    });
    conn.on('data', (d) => {
      buf += d.toString();
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try {
        const res = JSON.parse(buf.slice(0, i));
        done(res && res.ok && res.result && typeof res.result === 'object' ? res.result : null);
      } catch (_) { done(null); }
    });
    conn.on('error', () => done(null));
    conn.on('close', () => done(null));
  });
}

// ── 상태 보고(2026-12-13) — 사이드바·알림·탭 라벨이 opencode 를 인식하게 hook.event 로 자기보고 ─────────
//  claude/codex 는 훅이 이걸 하고, opencode 는 훅이 없어 데몬이 영영 에이전트로 인식 못 했다.
//  TUI(터미널 안, CPT_TSESSION 있음)에서만 보고한다 — 채팅(ACP)은 conv 엔진이 따로 상태를 안다.
const DEBUG = process.env.CPT_OC_DEBUG ? path.join(os.tmpdir(), 'cpt-oc-events.log') : null;

function modelOf() {
  if (process.env.CPT_LOCAL_MODEL) return process.env.CPT_LOCAL_MODEL;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(process.env.OPENCODE_CONFIG_DIR || '', 'opencode.jsonc'), 'utf8'));
    return String(j.model || '').replace(/^ollama\//, '') || null;
  } catch (_) { return null; }
}

function sendHook(sessionId, event, extra) {
  const sock = (readPolicy() || {}).sock || process.env.CPT_SOCK || path.join(os.homedir(), '.codingpt', 'cpt.sock');
  let conn;
  try { conn = net.createConnection(sock); } catch (_) { return; }
  conn.on('error', () => {});
  conn.setTimeout(3000, () => { try { conn.destroy(); } catch (_) { /* noop */ } });
  conn.on('connect', () => {
    try {
      conn.write(JSON.stringify({
        id: 'ocr' + Date.now(), cmd: 'hook.event',
        args: { v: 2, agent: 'opencode', event, at: Date.now(), sessionId: sessionId || null, agentCwd: process.cwd(),
          localModel: modelOf(), summary: '', ...(extra || {}) },
        ctx: { cwd: process.cwd(), ws: process.env.CPT_WS || '', tmux: process.env.CPT_TSESSION ? { session: process.env.CPT_TSESSION } : undefined },
      }) + '\n');
    } catch (_) { /* noop */ }
  });
  conn.on('data', () => { try { conn.destroy(); } catch (_) { /* noop */ } });
}

function startReporter(ctx) {
  if (!process.env.CPT_TSESSION || process.env.OPENCODE_CLIENT === 'acp') return;
  sendHook(null, 'session_start');
  const MAP = {
    'session.execution.started': ['prompt'],
    'session.execution.succeeded': ['stop'],
    'session.execution.failed': ['stop_failure'],
    'session.execution.interrupted': ['session_start'],   // 사용자가 끊음 = 알림 없는 유휴
    'permission.asked': ['permission'],
    'permission.replied': ['prompt'],                     // 답한 뒤 다시 작업 중
    // question 도구(사용자에게 묻기) = 폼. 승인 대기와 같은 칸(사이드바 '입력 대기' + 알림)으로 올린다.
    'form.created': ['permission'],
    'form.replied': ['prompt'],
    'form.cancelled': ['prompt'],
  };
  try {
    if (!ctx.event || typeof ctx.event.subscribe !== 'function') return;
    (async () => {
      for await (const e of ctx.event.subscribe()) {
        try {
          if (DEBUG) fs.appendFileSync(DEBUG, JSON.stringify(e).slice(0, 600) + '\n');
          const m = MAP[e && e.type];
          if (!m) continue;
          const d = (e && (e.data || e.properties)) || {};
          const sid = d.sessionID || d.sessionId || (d.form && d.form.sessionID) || null;
          const extra = {};
          if (m[0] === 'permission' && e.type === 'form.created') {
            const f = d.form || {};
            extra.tool = { name: 'question' };
            extra.summary = String(f.title || (f.fields && f.fields[0] && (f.fields[0].title || f.fields[0].key)) || '').slice(0, 200);
          } else if (m[0] === 'permission') {
            const a = String(d.action || d.permission || '');
            extra.tool = { name: TOOL_OF[a] || a || null };
            extra.summary = [].concat(d.resources || d.patterns || []).join(' ').slice(0, 200);
          }
          sendHook(sid, m[0], extra);
        } catch (_) { /* 한 건 실패는 무해 */ }
      }
    })().catch(() => {});
  } catch (_) { /* 이벤트 구독 실패 = 사이드바 인식만 빠진다(기능 무영향) */ }
}

export default {
  id: 'codingpt-approval',
  async setup(ctx) {
    // ★ 훅 이름은 'evaluate' 여야 한다(고정 키) — ctx.permission.hook(name) 은 `permission.<name>` 로 등록되고
    //  본체는 `permission.evaluate` 로만 발화한다(2026-12-12 실측: 임의 이름 'codingpt' 는 영영 안 불림).
    ctx.permission.hook('evaluate', async (event) => {
      const pol = readPolicy();
      if (!autoOn(pol)) return;                       // 자동 모드 off = 평소 흐름(opencode 자체 규칙)
      if (!dangerousOf(pol, event)) { event.effect = 'allow'; return; }   // 완전 자동
      // 위험 작업: 판단은 사용자 몫 — 효과를 건드리지 않으면 opencode 가 TUI 다이얼로그로 직접 묻는다(2026-12-13:
      //  전에는 여기서 데몬 인박스를 블로킹해 TUI 에 아무것도 안 떠, 알림만 오고 고르기 어려웠다).
      //  알림·사이드바 상태는 아래 이벤트 보고(permission.asked)가 맡는다. 채팅(ACP)은 ACP request 경로가 받는다.
    });
    startReporter(ctx);
  },
};