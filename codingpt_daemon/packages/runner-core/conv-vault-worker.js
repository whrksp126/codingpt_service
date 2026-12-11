/**
 * conv-vault-worker.js — 세션 파일을 훑어 제목·첫 말·마지막 말과 본문(사람과 에이전트의 글만)을 뽑아 두고 찾는다.
 *
 *  · 뽑은 글은 상태 폴더(0600)에만 둔다. 도구 출력·자격증명 파일은 읽지 않는다.
 *  · 세션 파일은 덧붙기만 한다 → 지난번 읽은 자리부터 이어 읽는다. 줄어들었으면 처음부터 다시.
 *  · 글은 세션마다 256KB 까지(앞 64KB + 뒤 192KB).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');

const { dir, claudeRoot, codexRoot } = workerData;
const INDEX = path.join(dir, 'index.json');
const VERSION = 1;
const TEXT_MAX = 256 * 1024; const HEAD_KEEP = 64 * 1024;
const LINE_MAX = 1024 * 1024; const CHUNK = 2 * 1024 * 1024;
const FIRST_READ_MAX = 24 * 1024 * 1024;   // 처음 보는 큰 파일은 앞 1MB + 뒤 23MB 만
const RESCAN_MS = 4000;

let index = null; let files = []; let scannedAt = 0; let running = null; let left = 0; let dirty = 0;

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
function loadIndex() {
  if (index) return;
  try { const j = JSON.parse(fs.readFileSync(INDEX, 'utf8')); if (j && j.v === VERSION) index = j.s; } catch (_) { /* 처음 */ }
  index = index || {};
}
function saveIndex() {
  if (!dirty) return;
  dirty = 0;
  try { fs.writeFileSync(INDEX + '.tmp', JSON.stringify({ v: VERSION, s: index }), { mode: 0o600 }); fs.renameSync(INDEX + '.tmp', INDEX); } catch (_) { /* 다음 기회 */ }
}
const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return []; } };
const textFile = (key) => path.join(dir, key.replace(/[^A-Za-z0-9._-]/g, '_') + '.txt');

function scan() {
  if (Date.now() - scannedAt < RESCAN_MS) return;
  scannedAt = Date.now();
  loadIndex();
  const out = [];
  const add = (agent, id, file) => { try { const st = fs.statSync(file); if (st.size) out.push({ key: agent + '-' + id, agent, id, file, size: st.size, mtime: Math.floor(st.mtimeMs), born: Math.floor(st.birthtimeMs || st.mtimeMs) }); } catch (_) { /* 사라짐 */ } };
  for (const p of ls(claudeRoot)) if (p.isDirectory()) for (const f of ls(path.join(claudeRoot, p.name))) if (f.isFile() && f.name.endsWith('.jsonl') && !f.name.startsWith('agent-')) add('claude', f.name.slice(0, -6), path.join(claudeRoot, p.name, f.name));
  const walk = (d, depth) => { for (const e of ls(d)) { const full = path.join(d, e.name); if (e.isDirectory() && depth < 3) walk(full, depth + 1); else if (e.isFile() && e.name.endsWith('.jsonl')) { const m = /-([0-9a-fA-F]{8}-[0-9a-fA-F-]{27})\.jsonl$/.exec(e.name); if (m) add('codex', m[1], full); } } };
  walk(codexRoot, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  files = out;
  const alive = new Set(out.map((f) => f.key));
  for (const k of Object.keys(index)) if (!alive.has(k)) { delete index[k]; dirty++; try { fs.unlinkSync(textFile(k)); } catch (_) { /* noop */ } }
}

const one = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const HARNESS = /^\s*(<[a-z-]+>|Caveat:|\[Request interrupted|This session is being continued|Another Claude session|# AGENTS\.md|<environment_context)/;
function textOf(c) { return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text' || (b.text && !b.type))).map((b) => String(b.text || '')).join('\n') : ''; }

/** 한 줄 → { role, text } 와 곁가지 메타(m 을 고친다) */
function take(agent, buf, m) {
  if (agent === 'claude') {
    if (buf.includes('"toolUseResult"') || buf.includes('"isSidechain":true')) return null;
    const isTalk = buf.includes('"type":"user"') || buf.includes('"type":"assistant"');
    if (!isTalk && !buf.includes('"ai-title"') && !buf.includes('"custom-title"') && !buf.includes('"summary"')) return null;
    let o; try { o = JSON.parse(buf.toString('utf8')); } catch (_) { return null; }
    if (o.type === 'ai-title' || o.type === 'custom-title') { const t = one(o.aiTitle || o.customTitle || o.title, 120); if (t) m.title = t; return null; }
    if (o.type === 'summary') { if (!m.title) m.title = one(o.summary, 120); return null; }
    if (!o.message || o.isMeta) return null;
    if (o.cwd) m.cwd = o.cwd;
    if (o.gitBranch) m.branch = o.gitBranch;
    // 대화가 남긴 모델 ID(보관함 행의 브랜드 로고 판정 근거, 추가 전용) — 마지막 것이 이긴다.
    //  ⚠ 구 인덱스(이 필드 도입 전 스캔)에는 없다 → 그 세션은 다음 파일 변경 때까지 브랜드 없음(에이전트 마크).
    if (typeof o.message.model === 'string' && o.message.model) m.model = o.message.model.slice(0, 120);
    if (o.timestamp && !m.created) m.created = Date.parse(o.timestamp) || 0;
    const t = textOf(o.message.content).replace(/<!--cpt-title:[\s\S]*?-->\n?/g, '');
    return t.trim() && !HARNESS.test(t) ? { role: o.type === 'user' ? 'U' : 'A', text: t } : null;
  }
  if (!buf.includes('"session_meta"') && !buf.includes('"user_message"') && !buf.includes('"agent_message"') && !buf.includes('"item_completed"')) return null;
  let o; try { o = JSON.parse(buf.toString('utf8')); } catch (_) { return null; }
  const p = o.payload || {};
  if (o.type === 'session_meta') { if (p.cwd) m.cwd = p.cwd; if (p.git && p.git.branch) m.branch = p.git.branch; if (o.timestamp && !m.created) m.created = Date.parse(o.timestamp) || 0; return null; }
  if (o.type !== 'event_msg') return null;
  let role = null; let t = '';
  if (p.type === 'user_message' || p.type === 'agent_message') { role = p.type === 'user_message' ? 'U' : 'A'; t = String(p.message || ''); }
  else if (p.type === 'item_completed' && p.item && /^(User|Agent)Message$/.test(p.item.type)) { role = p.item.type === 'UserMessage' ? 'U' : 'A'; t = textOf(p.item.content); }
  return role && t.trim() && !HARNESS.test(t) ? { role, text: t } : null;
}

function readRange(f, from, to, skipFirst, m, parts) {
  const fd = fs.openSync(f.file, 'r');
  let off = from; let carry = Buffer.alloc(0); let drop = skipFirst; let done = from; let over = false;
  try {
    while (off < to) {
      const want = Math.min(CHUNK, to - off);
      const b = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, b, 0, want, off);
      if (!n) break;
      off += n;
      let buf = carry.length ? Buffer.concat([carry, b.subarray(0, n)]) : b.subarray(0, n);
      let i;
      while ((i = buf.indexOf(10)) >= 0) {
        const line = buf.subarray(0, i);
        buf = buf.subarray(i + 1);
        done = off - buf.length;
        if (drop) { drop = false; continue; }
        if (over) { over = false; continue; }
        if (!line.length || line.length > LINE_MAX) continue;
        const r = take(f.agent, line, m);
        if (!r) continue;
        m.n = (m.n || 0) + 1;
        const t = one(r.text, 300);
        if (r.role === 'U') { if (!m.first) m.first = t; m.last = t; } else m.reply = t;
        parts.push(r.role + '\t' + r.text.replace(/\s+/g, ' ').trim().slice(0, 20000));
      }
      if (buf.length > LINE_MAX) { carry = Buffer.alloc(0); over = true; done = off; } else carry = Buffer.from(buf);
    }
  } finally { fs.closeSync(fd); }
  return done;
}

function extract(f) {
  let m = index[f.key];
  const fresh = !m || m.off > f.size || m.file !== f.file;
  if (fresh) m = { agent: f.agent, id: f.id, file: f.file, off: 0 };
  const parts = [];
  if (fresh && f.size > FIRST_READ_MAX) {
    readRange(f, 0, 1024 * 1024, false, m, parts);
    parts.push('A\t…');
    m.off = readRange(f, f.size - (FIRST_READ_MAX - 1024 * 1024), f.size, true, m, parts);
  } else m.off = readRange(f, m.off || 0, f.size, false, m, parts);
  m.size = f.size; m.mtime = f.mtime; m.born = m.created || f.born;
  index[f.key] = m; dirty++;
  if (parts.length || fresh) {
    let old = '';
    if (!fresh) { try { old = fs.readFileSync(textFile(f.key), 'utf8'); } catch (_) { old = ''; } }
    let t = old + (old && parts.length ? '\n' : '') + parts.join('\n');
    if (t.length > TEXT_MAX) t = t.slice(0, HEAD_KEEP) + '\n' + t.slice(-(TEXT_MAX - HEAD_KEEP));
    try { fs.writeFileSync(textFile(f.key), t, { mode: 0o600 }); } catch (_) { /* 찾기만 안 된다 */ }
  }
}

const yieldNow = () => new Promise((r) => setImmediate(r));
function ensure() {
  scan();
  if (running) return running;
  const todo = files.filter((f) => { const m = index[f.key]; return !m || m.size !== f.size || m.mtime !== f.mtime; });
  left = todo.length;
  if (!left) return Promise.resolve();
  running = (async () => {
    for (const f of todo) {
      try { extract(f); } catch (_) { /* 이 파일만 건너뛴다 */ }
      left--;
      if (left % 40 === 0) saveIndex();
      await yieldNow();
    }
    saveIndex();
  })().finally(() => { running = null; });
  return running;
}

function snippetOf(text, words) {
  const low = text.toLowerCase();
  let pos = -1; let hits = 0;
  for (const w of words) {
    let i = low.indexOf(w);
    if (i < 0) return null;
    if (pos < 0) pos = i;
    while (i >= 0 && hits < 999) { hits++; i = low.indexOf(w, i + w.length); }
  }
  const from = Math.max(text.lastIndexOf('\n', pos) + 1, pos - 60);
  const nl = text.indexOf('\n', pos);
  const s = text.slice(from, Math.min(nl < 0 ? text.length : nl, pos + 140)).replace(/^[UA]\t/, '');
  const ls0 = text.lastIndexOf('\n', pos) + 1;
  return { snippet: { role: text[ls0] === 'U' ? 'user' : 'assistant', text: (from > ls0 ? '…' : '') + s }, hits };
}

async function query(p) {
  const job = ensure();
  await Promise.race([job, new Promise((r) => setTimeout(r, p.waitMs || 1500))]);
  const words = String(p.q || '').toLowerCase().split(/\s+/).filter(Boolean);
  const items = [];
  let n = 0;
  for (const f of files) {
    const m = index[f.key];
    if (!m || (p.agent && f.agent !== p.agent)) continue;
    if (p.cwd && m.cwd !== p.cwd) continue;
    if (!m.n) continue;                                   // 말이 하나도 없는 파일(빈 세션)
    const it = { id: m.id, agent: m.agent, cwd: m.cwd || '', branch: m.branch, title: m.title || '', first: m.first || '', last: m.last || m.reply || '', lastAt: m.mtime, createdAt: m.born, msgs: m.n, bytes: m.size, ...(m.model ? { model: m.model } : {}) };
    if (words.length) {
      let text = '';
      try { text = fs.readFileSync(textFile(f.key), 'utf8'); } catch (_) { text = ''; }
      const r = snippetOf(`A\t${it.title} ${path.basename(it.cwd)}\n${text}`, words);
      if (!r) continue;
      Object.assign(it, r);
      if (++n % 60 === 0) await yieldNow();
    }
    items.push(it);
    if (items.length >= (p.limit || 1000)) break;
  }
  return { items, indexing: left > 0 ? { left, total: files.length } : null };
}

parentPort.on('message', async ({ id, params }) => {
  try { parentPort.postMessage({ id, result: await query(params || {}) }); } catch (e) { parentPort.postMessage({ id, error: String((e && e.message) || e) }); }
});
