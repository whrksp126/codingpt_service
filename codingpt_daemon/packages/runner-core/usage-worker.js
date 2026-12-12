/**
 * usage-worker — 사용 통계 훑기(별도 스레드). 세션 파일에서 usage 숫자·모델·시각·폴더만 뽑는다.
 *  단가표는 참고 앱(MIT, Copyright (c) 참고 앱 contributors) claude-model-pricing.ts · codex-model-pricing.ts 에서 옮겼다.
 *  단가를 모르는 모델은 비용을 추정하지 않는다(c=null).
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CL = {
  'claude-fable-5-2': [8, 40, 0.2, 10], 'claude-mythos-5-2': [8, 40, 0.2, 10], 'claude-fable-5-1': [10, 50, 0.25, 12.5], 'claude-mythos-5-1': [10, 50, 0.25, 12.5],
  'claude-fable-5': [10, 50, 1, 12.5], 'claude-mythos-5': [10, 50, 1, 12.5],
  'claude-opus-5-5': [4, 20, 0.2, 5], 'claude-opus-5': [5, 25, 0.5, 6.25], 'claude-sonnet-5-5': [2, 10, 0.1, 2.5], 'claude-sonnet-5': [2, 10, 0.2, 2.5],
  'claude-opus-4-8': [5, 25, 0.5, 6.25], 'claude-opus-4-7': [5, 25, 0.5, 6.25], 'claude-opus-4-6': [5, 25, 0.5, 6.25],
};
const CX = {
  'gpt-5': [1.25, 0.125, 10], 'gpt-5.1': [1.25, 0.125, 10], 'gpt-5.1-codex': [1.25, 0.125, 10], 'gpt-5.1-codex-max': [1.25, 0.125, 10],
  'gpt-5.2': [1.75, 0.175, 14], 'gpt-5.2-codex': [1.75, 0.175, 14], 'gpt-5.3': [1.75, 0.175, 14], 'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.4-mini': [0.75, 0.075, 4.5], 'gpt-5.4': [2.5, 0.25, 15], 'gpt-5.5': [5, 0.5, 30],
  'gpt-5.6-sol': [4, 0.4, 20], 'gpt-5.6-terra': [2, 0.2, 12], 'gpt-5.6-luna': [0.2, 0.02, 1.2], 'gpt-6-astra': [10, 1, 50],
};
const modelKey = (m) => String(m || '').replace(/\[1m\]$/i, '').replace(/-\d{8}$/, '').toLowerCase();
function costOf(a, m, i, o, r, w) {
  if (a === 'local') return 0;   // 내 PC 에서 돌린 모델 = 비용 0(단가 미상 아님)
  if (a === 'claude') { const p = CL[modelKey(m)]; return p ? (i * p[0] + o * p[1] + r * p[2] + w * p[3]) / 1e6 : null; }
  const p = CX[modelKey(m)]; return p ? (i * p[0] + r * p[1] + o * p[2]) / 1e6 : null;
}
// 로컬 모델 판별(2026-12-13) — claude 하네스에 로컬 모델을 얹으면 기록의 model 이 `qwen4:latest` 같은 태그로 남는다.
//  그걸 claude 로 세면 설정 사용량에 클로드 로고로 뜬다 → 'local' 로 따로 센다(모델 이름은 그대로 — 화면이 브랜드를 고른다).
const ANTH = /^(claude|opus|sonnet|haiku|fable|mythos|default|best|opusplan)|^<synthetic>$/i;
const isLocalTag = (m) => !!m && !ANTH.test(String(m));
// opencode(로컬 엔진) 사용 기록 — 자체 sqlite(opencode.db). 시스템 sqlite3 CLI 로 읽기 전용 조회, 없으면 조용히 건너뜀.
function readOpencode() {
  const out = [];
  try {
    const base = process.env.XDG_DATA_HOME || path.join(require('os').homedir(), '.local', 'share');
    const db = path.join(base, 'opencode', 'opencode.db');
    if (!fs.existsSync(db)) return out;
    const sql = "select m.id id, m.time_created t, coalesce(s.directory,'') cwd, json_extract(m.data,'$.model.id') model, json_extract(m.data,'$.model.providerID') prov, " +
      "coalesce(json_extract(m.data,'$.tokens.input'),0) i, coalesce(json_extract(m.data,'$.tokens.output'),0)+coalesce(json_extract(m.data,'$.tokens.reasoning'),0) o, " +
      "coalesce(json_extract(m.data,'$.tokens.cache.read'),0) r, coalesce(json_extract(m.data,'$.tokens.cache.write'),0) w, m.session_id sid " +
      "from session_message m left join session_v2 s on s.id=m.session_id where json_extract(m.data,'$.tokens') is not null";
    // 우리가 아는 프로바이더 = ollama + 설정의 외부 API 연결 id(그 밖의 opencode 사용분은 이 앱 것이 아니다).
    const provs = new Set(['ollama']);
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.codingpt', 'local-llm.json'), 'utf8'));
      for (const c of (Array.isArray(cfg.connections) ? cfg.connections : [])) if (c && typeof c.id === 'string') provs.add(c.id);
    } catch (_) { /* 설정 없음 = ollama 만 */ }
    const bins = ['/usr/bin/sqlite3', 'sqlite3'];
    for (const bin of bins) {
      const r = require('child_process').spawnSync(bin, ['-readonly', '-json', db, sql], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 30000 });
      if (r.status !== 0 || !r.stdout) continue;
      for (const x of JSON.parse(r.stdout)) {
        if (!provs.has(x.prov) || !x.model) continue;
        const t = Number(x.t); if (!Number.isFinite(t)) continue;
        out.push({ sid: String(x.sid || ''), row: [String(x.id).slice(-40), dayOf(t), String(x.model), x.cwd || '', num(x.i), num(x.o), num(x.r), num(x.w), t] });
      }
      break;
    }
  } catch (_) { /* 로컬 엔진 통계는 보조 — 실패해도 나머지는 센다 */ }
  return out;
}
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

async function eachLine(file, hint, fn) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) { if (line.length < 4 * 1024 * 1024 && hint.test(line)) { let j; try { j = JSON.parse(line); } catch (_) { continue; } fn(j); } }
}
/** 한 파일 → 응답 목록 [key, day, model, cwd, i, o, r, w, t]. claude 는 같은 응답이 여러 줄에 나뉘므로 마지막 것만. */
async function readClaude(file) {
  const byId = new Map();
  await eachLine(file, /"usage"/, (j) => {
    const m = j && j.type === 'assistant' && j.message;
    const u = m && m.usage;
    const t = Date.parse(j && j.timestamp);
    if (!u || !Number.isFinite(t) || m.model === '<synthetic>') return;
    const key = `${m.id || ''}:${j.requestId || ''}`;
    if (key === ':') return;
    byId.set(key, [key.slice(-40), dayOf(t), m.model || '', j.cwd || '', num(u.input_tokens), num(u.output_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens), t]);
  });
  return [...byId.values()];
}
async function readCodex(file) {
  const out = []; let model = ''; let cwd = ''; let prev = null;
  await eachLine(file, /"token_count"|"turn_context"|"session_meta"/, (j) => {
    const p = (j && j.payload) || {};
    if (j.type === 'session_meta') { cwd = p.cwd || cwd; return; }
    if (j.type === 'turn_context') { model = p.model || model; cwd = p.cwd || cwd; return; }
    if (p.type !== 'token_count' || !p.info) return;
    const tot = p.info.total_token_usage; const t = Date.parse(j.timestamp);
    if (!tot || !Number.isFinite(t)) return;
    // 같은 누계가 되풀이해 찍힌다 — 앞 누계와의 차이만 센다(줄면 새 누계로 본다).
    const base = prev && num(tot.total_tokens) >= num(prev.total_tokens) ? prev : {};
    const d = (k) => Math.max(0, num(tot[k]) - num(base[k]));
    prev = tot;
    const cached = d('cached_input_tokens'); const input = Math.max(0, d('input_tokens') - cached); const output = d('output_tokens');
    if (input + output + cached > 0) out.push([`${t}:${num(tot.total_tokens)}`, dayOf(t), model, cwd, input, output, cached, 0, t]);
  });
  return out;
}
function listFiles(root, depth, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    const f = path.join(root, e.name);
    if (e.isDirectory()) { if (depth > 0) listFiles(f, depth - 1, out); } else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(f);
  }
  return out;
}
async function scan({ dir, claudeRoot, codexRoot }) {
  const cacheFile = path.join(dir, 'cache.json');
  let cache = {};
  try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c && c.v === 1) cache = c.files || {}; } catch (_) { cache = {}; }
  const next = {}; const rows = new Map(); const seen = new Set();
  for (const [agent, root, depth] of [['claude', claudeRoot, 4], ['codex', codexRoot, 4]]) {
    const files = [];
    for (const f of listFiles(root, depth)) { try { const st = fs.statSync(f); files.push({ f, size: st.size, mt: Math.floor(st.mtimeMs), b: st.birthtimeMs }); } catch (_) { /* 사라짐 */ } }
    files.sort((a, b) => a.b - b.b); // 갈래가 베낀 앞부분은 먼저 만들어진 파일의 것으로 센다
    for (const x of files) {
      const hit = cache[x.f];
      let list;
      if (hit && hit.s === x.size && hit.m === x.mt) list = hit.l;
      else { try { list = agent === 'claude' ? await readClaude(x.f) : await readCodex(x.f); } catch (_) { list = (hit && hit.l) || []; } }
      next[x.f] = { s: x.size, m: x.mt, l: list };
      const sid = path.basename(x.f, '.jsonl').replace(/^rollout-.*?-([0-9a-f]{8}-[0-9a-f-]+)$/, '$1');
      for (const [key, d, m, p, i, o, r, w, t] of list) {
        if (agent === 'claude') { if (seen.has(key)) continue; seen.add(key); }
        const ag = agent === 'claude' && isLocalTag(m) ? 'local' : agent;
        const k = `${ag}|${d}|${m}|${p}|${sid}`;
        const c = costOf(ag, m, i, o, r, w);
        const cur = rows.get(k);
        if (!cur) rows.set(k, { a: ag, d, m, p, s: sid, i, o, r, w, n: 1, t, c });
        else { cur.i += i; cur.o += o; cur.r += r; cur.w += w; cur.n += 1; if (t > cur.t) cur.t = t; if (c != null) cur.c = (cur.c || 0) + c; }
      }
    }
  }
  for (const { sid, row: [, d, m, p, i, o, r, w, t] } of readOpencode()) {
    const k = `local|${d}|${m}|${p}|oc-${sid}`;
    const cur = rows.get(k);
    if (!cur) rows.set(k, { a: 'local', d, m, p, s: 'oc-' + sid, i, o, r, w, n: 1, t, c: 0 });
    else { cur.i += i; cur.o += o; cur.r += r; cur.w += w; cur.n += 1; if (t > cur.t) cur.t = t; }
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cacheFile + '.tmp', JSON.stringify({ v: 1, files: next }), { mode: 0o600 });
    fs.renameSync(cacheFile + '.tmp', cacheFile);
  } catch (_) { /* 캐시는 없어도 된다 */ }
  return [...rows.values()];
}
module.exports = { readClaude, readCodex, costOf, scan };
const wt = require('worker_threads');
if (!wt.isMainThread && wt.workerData && wt.workerData.claudeRoot) {
  scan(wt.workerData).then((rows) => wt.parentPort.postMessage({ rows }), (e) => wt.parentPort.postMessage({ error: String((e && e.message) || e) }));
}
