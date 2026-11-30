/**
 * conv-rpc-peer.js — 줄 단위 JSON-RPC 를 stdio 로 말하는 에이전트 CLI 하나(codex app-server · ACP)를 다루는 공용 배관.
 *
 * 어댑터(conv-engine-codex / conv-engine-acp)가 맡는 것은 "무슨 말을 주고받는가"뿐이다. 여기는 프로세스·줄 나누기·
 *  요청 짝짓기·종료만 한다. 요청을 무응답으로 두면 상대가 매달리므로, 모르는 요청에는 항상 오류로 답한다.
 */
'use strict';
const { spawnCli, killTree } = require('./spawn-util');

const STDERR_TAIL = 2000;
const KILL_AFTER_TERM_MS = 2000;

/**
 * @param o { bin, args, cwd, env, jsonrpc }  jsonrpc=true 면 "jsonrpc":"2.0" 을 붙인다(codex 는 붙이지 않는다)
 * @param h { onNotify(method, params), onRequest(id, method, params), onClose({code,signal,stderr,expected,spawnError}) }
 */
function createPeer(o, h) {
  const pending = new Map();
  let seq = 0; let stderr = ''; let exited = false; let stopping = null; let buf = '';
  const proc = spawnCli(o.bin, o.args, { cwd: o.cwd, env: o.env || process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const spawned = new Promise((resolve, reject) => { proc.once('spawn', resolve); proc.once('error', reject); });
  spawned.catch(() => {});

  function write(obj) {
    if (exited || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    try { proc.stdin.write(JSON.stringify(o.jsonrpc ? { jsonrpc: '2.0', ...obj } : obj) + '\n'); return true; } catch (_) { return false; }
  }
  function finish(code, signal, extra) {
    if (exited) return;
    exited = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Object.assign(new Error('프로세스가 종료됐습니다'), { code: 'PROCESS_EXIT' })); }
    pending.clear();
    h.onClose({ code: code == null ? null : code, signal: signal || null, stderr: stderr.trim(), expected: !!stopping, ...(extra || {}) });
  }
  function onLine(line) {
    if (!line.trim()) return;
    let m = null;
    try { m = JSON.parse(line); } catch (_) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.method && m.id !== undefined && m.id !== null) {
      let done = false;
      try { done = h.onRequest(m.id, String(m.method), m.params || {}) !== false; } catch (e) { console.error('[conv] 요청 처리 실패:', e && e.message); }
      if (!done) write({ id: m.id, error: { code: -32601, message: `지원하지 않는 요청입니다: ${m.method}` } });
      return;
    }
    if (m.method) { h.onNotify(String(m.method), m.params || {}); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(Object.assign(new Error(String(m.error.message || '요청이 거부됐습니다')), { code: 'CONTROL_FAILED', rpc: m.error }));
    else p.resolve(m.result == null ? {} : m.result);
  }
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { onLine(line); } catch (e) { console.error('[conv] stdout 줄 처리 실패:', e && e.message); }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-STDERR_TAIL); });
  proc.stdin.on('error', () => { /* EPIPE — 종료는 close 가 알린다 */ });
  proc.on('error', (e) => finish(null, null, { spawnError: e && e.code === 'ENOENT' ? 'ENOENT' : String((e && (e.code || e.message)) || 'error') }));
  proc.on('close', (code, signal) => finish(code, signal));

  function kill(sig) {
    if (exited || !proc.pid) return;
    if (process.platform === 'win32') killTree(proc.pid, sig);
    else { try { proc.kill(sig); } catch (_) { /* 이미 죽음 */ } }
  }
  return {
    get pid() { return proc.pid || null; },
    spawned,
    alive: () => !exited,
    /** timeoutMs 0 = 기다린다(턴 하나가 통째로 응답인 ACP prompt). */
    request(method, params, timeoutMs = 30000) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = timeoutMs > 0 ? setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error('에이전트가 응답하지 않습니다'), { code: 'CONTROL_TIMEOUT' }));
        }, timeoutMs) : null;
        if (timer && timer.unref) timer.unref();
        pending.set(id, { resolve, reject, timer });
        if (!write({ id, method, params: params || {} })) {
          pending.delete(id); clearTimeout(timer);
          reject(Object.assign(new Error('프로세스가 종료됐습니다'), { code: 'PROCESS_EXIT' }));
        }
      });
    },
    notify(method, params) { return write(params === undefined ? { method } : { method, params }); },
    reply(id, result) { return write({ id, result }); },
    replyError(id, message) { return write({ id, error: { code: -32000, message: String(message) } }); },
    stop({ graceMs = 3000 } = {}) {
      if (exited) return Promise.resolve();
      if (stopping) return stopping;
      stopping = new Promise((resolve) => {
        let t1 = null; let t2 = null;
        const done = () => { clearTimeout(t1); clearTimeout(t2); resolve(); };
        proc.once('close', done); proc.once('error', done);
        try { proc.stdin.end(); } catch (_) { /* noop */ }
        t1 = setTimeout(() => kill('SIGTERM'), graceMs);
        t2 = setTimeout(() => kill('SIGKILL'), graceMs + KILL_AFTER_TERM_MS);
      });
      return stopping;
    },
    killNow() { stopping = stopping || Promise.resolve(); kill('SIGTERM'); },
  };
}

/** 글자 조각 묶음(50ms) — 어댑터가 key 별로 흘리면 off 를 붙여 delta 이벤트로 낸다. */
function createDeltas(emit, ms = 50) {
  const open = new Map(); // key → { kind, sent, buf }
  let timer = null;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    for (const [key, b] of open) {
      if (!b.buf) continue;
      const text = b.buf; b.buf = '';
      emit({ type: 'delta', key, kind: b.kind, off: b.sent, text });
      b.sent += text.length;
    }
  };
  return {
    push(key, kind, text) {
      if (!text) return;
      let b = open.get(key);
      if (!b) { b = { kind, sent: 0, buf: '' }; open.set(key, b); }
      b.buf += String(text);
      if (!timer) { timer = setTimeout(flush, ms); if (timer.unref) timer.unref(); }
    },
    text(key) { return open.has(key); },
    end(key) { flush(); open.delete(key); },
    flush,
    clear() { flush(); open.clear(); },
  };
}

// ── 공용 변환 ──
const TEXT_CAP = 64 * 1024;
const PREVIEW_CAP = 2000;
const IMG_RE = /\.(png|jpe?g|gif|webp)$/i;
const oneLine = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
/** 화면에 내는 경로 = 홈 기준 상대(claude 어댑터와 같은 말). cwd 기준 상대 경로도 받는다. */
function relHome(p, cwd) {
  const s = String(p || '');
  if (!s) return s;
  try { return require('./fs').relOf(require('path').resolve(cwd || '/', s)); } catch (_) { return s; }
}
const base = (p) => String(p || '').split(/[\\/]/).pop();

function clipText(text) {
  const s = String(text == null ? '' : text);
  return s.length > TEXT_CAP ? { text: s.slice(0, TEXT_CAP), truncated: true } : { text: s, truncated: false };
}
function resultOf(id, ok, body, patch) {
  const s = String(body == null ? '' : body);
  const cut = s.length > PREVIEW_CAP * 2;
  const preview = cut ? s.slice(0, PREVIEW_CAP) + `\n…(중략 ${s.length - PREVIEW_CAP * 2}자)…\n` + s.slice(-PREVIEW_CAP) : s;
  return { toolUseId: id, ok: !!ok, preview: patch ? '' : preview, bytes: Buffer.byteLength(s, 'utf8'), lines: s ? s.split('\n').length : 0, truncated: cut, images: 0, ...(patch ? { patch } : {}) };
}
/** 통합 diff 글 → { hunks, truncated } (화면의 patchLines 가 먹는 모양). 헤더가 없는 새 파일 본문은 전부 추가로 본다. */
function patchOf(diff, kind, cap = 60) {
  const lines = String(diff || '').replace(/\n$/, '').split('\n');
  const hunks = []; let cur = null; let n = 0; let truncated = false;
  if (!lines.some((l) => /^@@ /.test(l))) {
    const sign = kind === 'delete' ? '-' : '+';
    const body = lines.slice(0, cap).map((l) => sign + l);
    return body.length ? { hunks: [{ oldStart: 1, newStart: 1, lines: body }], truncated: lines.length > cap } : null;
  }
  for (const l of lines) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (m) { cur = { oldStart: Number(m[1]), newStart: Number(m[2]), lines: [] }; hunks.push(cur); continue; }
    if (!cur || /^\\ No newline/.test(l)) continue;
    if (n++ >= cap) { truncated = true; break; }
    cur.lines.push(/^[+\- ]/.test(l) ? l : ' ' + l);
  }
  return hunks.length ? { hunks, truncated } : null;
}
/** 옛 글·새 글 → patch(ACP diff). 앞뒤 공통 줄만 걷어 낸다. */
function patchOfTexts(oldText, newText, cap = 60) {
  const a = oldText == null ? [] : String(oldText).split('\n');
  const b = String(newText == null ? '' : newText).split('\n');
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const rows = [...a.slice(s, a.length - e).map((l) => '-' + l), ...b.slice(s, b.length - e).map((l) => '+' + l)];
  if (!rows.length) return null;
  return { hunks: [{ oldStart: s + 1, newStart: s + 1, lines: rows.slice(0, cap) }], truncated: rows.length > cap };
}
/** 변경 줄 수(접힌 patch 는 60줄에서 잘리므로 원문에서 센다). */
function statOf(diff, kind) {
  const lines = String(diff || '').replace(/\n$/, '').split('\n');
  if (!lines.some((l) => /^@@ /.test(l))) return kind === 'delete' ? { add: 0, del: lines.length } : { add: lines.length, del: 0 };
  let add = 0; let del = 0;
  for (const l of lines) { if (/^\+(?!\+\+ )/.test(l)) add++; else if (/^-(?!-- )/.test(l)) del++; }
  return { add, del };
}
/** `[첨부] 경로` 줄에서 그림 파일만 — 그림을 직접 받는 에이전트에 함께 넘긴다. */
function attachedImages(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/^\[첨부\] (.+)$/gm)) if (IMG_RE.test(m[1].trim())) out.push(m[1].trim());
  return out.slice(0, 12);
}

module.exports = { createPeer, createDeltas, clipText, resultOf, patchOf, patchOfTexts, statOf, attachedImages, relHome, oneLine, base, TEXT_CAP };
