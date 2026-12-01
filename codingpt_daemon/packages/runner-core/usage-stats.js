/**
 * usage-stats — 사용 통계(묶음 F-13). claude · codex 의 로컬 대화 기록에서 토큰 수만 센다(대화 내용은 다루지 않는다).
 *  훑기는 별도 스레드(usage-worker.js), 결과는 `<stateDir>/usage/cache.json` 에 파일별로 남겨 바뀐 파일만 다시 읽는다.
 *  task.usage.stats {days:7|30|90|0, refresh} → {state:'scanning'|'ready', at, …}. 처음에는 scanning 을 돌려주고 화면이 다시 묻는다.
 */
const path = require('path');
const runtime = require('./runtime');

let worker = null; let running = null; let last = null; let lastAt = 0; let error = null;
const FRESH_MS = 60 * 1000;
function scan() {
  if (running) return running;
  error = null;
  running = new Promise((resolve) => {
    const { Worker } = require('worker_threads');
    worker = new Worker(path.join(__dirname, 'usage-worker.js'), {
      workerData: { dir: path.join(runtime.stateDir(), 'usage'), claudeRoot: require('./transcript').projectsRoot(), codexRoot: path.join(runtime.codexHome(), 'sessions') },
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    });
    worker.unref();
    let done = false;
    const end = (e, rows) => { if (done) return; done = true; running = null; worker = null; if (e) error = String(e.message || e); else { last = rows; lastAt = Date.now(); } resolve(); };
    worker.on('message', (m) => { end(m.error ? new Error(m.error) : null, m.rows); });
    worker.on('error', (e) => end(e));
    worker.on('exit', () => end(new Error('통계 작업이 중단됐습니다')));
  });
  return running;
}
const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** 요약(순수) — rows: {a 에이전트, d 날짜, m 모델, p 폴더, s 세션, i,o,r,w 토큰, n 응답 수, t 마지막 시각, c 비용|null}[] */
function summarize(rows, { days = 30, now = Date.now() } = {}) {
  const from = days > 0 ? dayOf(now - (days - 1) * 86400000) : '';
  const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0, cost: 0, unpriced: 0 });
  const add = (t, r) => {
    t.input += r.i; t.output += r.o; t.cacheRead += r.r; t.cacheWrite += r.w; t.turns += r.n;
    const sum = r.i + r.o + r.r + r.w; t.total += sum;
    if (r.c == null) t.unpriced += sum; else t.cost += r.c;
  };
  const totals = zero(); const agents = new Map(); const daily = new Map(); const models = new Map(); const projects = new Map(); const sessions = new Map();
  for (const r of rows || []) {
    if (from && r.d < from) continue;
    add(totals, r);
    const g = (m, k, o) => { if (!m.has(k)) m.set(k, { ...o, ...zero() }); return m.get(k); };
    add(g(agents, r.a, { agent: r.a }), r);
    const dd = g(daily, r.d, { day: r.d, by: {} }); add(dd, r); dd.by = dd.by || {}; dd.by[r.a] = (dd.by[r.a] || 0) + r.i + r.o + r.r + r.w;
    add(g(models, `${r.a}|${r.m}`, { agent: r.a, model: r.m }), r);
    add(g(projects, r.p || '', { path: r.p || '' }), r);
    const ss = g(sessions, `${r.a}|${r.s}`, { agent: r.a, id: r.s, path: r.p || '', model: r.m, at: 0 }); add(ss, r); if (r.t > ss.at) { ss.at = r.t; ss.model = r.m; }
  }
  for (const d of daily.values()) if (!d.by) d.by = {};
  const top = (m, n) => [...m.values()].sort((a, b) => b.total - a.total).slice(0, n);
  const dayList = [...daily.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  const active = dayList.filter((d) => d.total > 0);
  // 연속 사용일(오늘 또는 어제까지 이어진 것)
  let streak = 0;
  const has = new Set(active.map((d) => d.day));
  let cur = has.has(dayOf(now)) ? now : now - 86400000;
  while (has.has(dayOf(cur))) { streak += 1; cur -= 86400000; }
  const best = active.reduce((b, d) => (!b || d.total > b.total ? d : b), null);
  return {
    totals, agents: top(agents, 10), daily: dayList.slice(-400).map((d) => ({ day: d.day, total: d.total, by: d.by, cost: d.cost, output: d.output })),
    models: top(models, 15), projects: top(projects, 15), sessions: [...sessions.values()].sort((a, b) => b.at - a.at).slice(0, 20),
    activeDays: active.length, streak, bestDay: best ? { day: best.day, total: best.total } : null, sessionCount: sessions.size,
    cacheRate: totals.cacheRead + totals.input > 0 ? totals.cacheRead / (totals.cacheRead + totals.input) : null,
  };
}
async function rpcStats(p) {
  const days = [7, 30, 90, 0].includes(Number(p.days)) ? Number(p.days) : 30;
  const stale = !last || Date.now() - lastAt > FRESH_MS;
  if (p.refresh === true || stale) { const w = scan(); await Promise.race([w, new Promise((r) => setTimeout(r, 4000))]); }
  if (!last) {
    if (error && !running) throw Object.assign(new Error(error), { code: 'USAGE_SCAN_FAILED' });
    return { state: 'scanning' };
  }
  return { state: running ? 'scanning' : 'ready', at: lastAt, days, home: require('os').homedir(), ...summarize(last, { days }) };
}
module.exports = { HANDLERS: { 'task.usage.stats': rpcStats }, summarize, dayOf };
