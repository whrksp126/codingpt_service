/**
 * linear — Linear 이슈(묶음 D #12). 개인 API 키 방식(사용자 결정 2026-12-01).
 *
 *  · 키는 이 PC 에만 있다: macOS 는 키체인(`security -i` 의 stdin 으로 넣는다 — 명령줄 인자에는 절대 싣지 않는다),
 *    그 밖은 <stateDir>/linear.key(0600). 우리 서버에는 저장하지 않고, 연결·해제는 이 PC 화면(로컬 소켓)에서만 받는다.
 *  · 폰·다른 PC 는 이 데몬을 통해 이슈를 볼 뿐 키를 받지 못한다.
 *  · 구조·쿼리 필드는 Orca(MIT) src/main/linear 를 참고했다.
 *  · Linear 에 쓰는 것은 사용자가 고른 것뿐이다: 상세의 상태·담당자·댓글, 목록에서 닫기/다시 열기, 시작할 때 켠 "진행 중으로".
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const runtime = require('./runtime');

const API = 'https://api.linear.app/graphql';
const SERVICE = 'codingpt-linear';
const ACCOUNT = 'api-key';
const KEY_RE = /^[A-Za-z0-9_-]{20,200}$/;

function coded(code, message) { return Object.assign(new Error(message), { code }); }
const prefFile = () => path.join(runtime.stateDir(), 'linear.json');   // 이름·범위만(비밀 없음)
const keyFile = () => path.join(runtime.stateDir(), 'linear.key');

let fetchFn = (...a) => fetch(...a);
let store = null;        // 테스트 교체용 { get, set, del }
let prefMem = null;
let keyMem;              // undefined = 아직 안 읽음

function security(args, input) {
  return new Promise((resolve) => {
    const c = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const tm = setTimeout(() => c.kill('SIGKILL'), 8000);
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', () => { clearTimeout(tm); resolve({ ok: false, out: '' }); });
    c.on('close', (code) => { clearTimeout(tm); resolve({ ok: code === 0, out }); });
    c.stdin.on('error', () => {});
    c.stdin.end(input || '');
  });
}
const keychain = {
  async get() { const r = await security(['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w']); return r.ok ? r.out.trim() : null; },
  //  `security -i` 는 명령을 stdin 으로 읽는다 → 키가 프로세스 목록에 남지 않는다(KEY_RE 로 따옴표·개행을 막았다).
  async set(k) {
    await security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${ACCOUNT} -w ${k}\n`);
    if ((await this.get()) !== k) throw coded('LINEAR_STORE_FAILED', '키체인에 저장하지 못했습니다');
  },
  async del() { await security(['delete-generic-password', '-s', SERVICE, '-a', ACCOUNT]); },
};
const fileStore = {
  async get() { try { return fs.readFileSync(keyFile(), 'utf8').trim() || null; } catch (_) { return null; } },
  async set(k) { fs.mkdirSync(path.dirname(keyFile()), { recursive: true }); fs.writeFileSync(keyFile(), k, { mode: 0o600 }); fs.chmodSync(keyFile(), 0o600); },
  async del() { try { fs.unlinkSync(keyFile()); } catch (_) { /* 이미 없음 */ } },
};
const keys = () => store || (process.platform === 'darwin' ? keychain : fileStore);

function pref() {
  if (prefMem) return prefMem;
  try { prefMem = JSON.parse(fs.readFileSync(prefFile(), 'utf8')); } catch (_) { prefMem = {}; }
  if (!prefMem || typeof prefMem !== 'object') prefMem = {};
  return prefMem;
}
function savePref(next) {
  prefMem = next;
  fs.mkdirSync(path.dirname(prefFile()), { recursive: true });
  fs.writeFileSync(prefFile(), JSON.stringify(next), { mode: 0o600 });
}
const connected = () => pref().connected === true;
async function key() {
  if (!connected()) return null;
  if (keyMem === undefined) keyMem = await keys().get();
  return keyMem;
}

async function gql(query, variables, withKey) {
  const k = withKey || await key();
  if (!k) throw coded('LINEAR_OFF', 'Linear 가 연결되어 있지 않습니다');
  let res;
  try {
    res = await fetchFn(API, { method: 'POST', headers: { 'content-type': 'application/json', authorization: k }, body: JSON.stringify({ query, variables: variables || {} }), signal: AbortSignal.timeout(15000) });
  } catch (_) { throw coded('LINEAR_NETWORK', 'Linear 에 연결하지 못했습니다'); }
  let j = null;
  try { j = await res.json(); } catch (_) { /* 아래에서 */ }
  const err = j && Array.isArray(j.errors) && j.errors[0];
  const type = String((err && err.extensions && (err.extensions.code || err.extensions.type)) || '');
  if (res.status === 401 || /AUTHENTICATION/i.test(type)) throw coded('LINEAR_AUTH', 'Linear API 키가 맞지 않습니다');
  if (res.status === 429 || /RATELIMIT/i.test(type)) throw coded('LINEAR_RATE', 'Linear 요청이 너무 많습니다');
  if (!res.ok || err || !j || !j.data) throw coded('LINEAR_ERROR', String((err && err.message) || 'Linear 요청이 실패했습니다').slice(0, 200));
  return j.data;
}

const FIELDS = 'id identifier number title description url priority createdAt updatedAt branchName state { id name type color } team { id key name } assignee { id displayName } labels(first: 12) { nodes { name } }';
const PRI = ['none', 'urgent', 'high', 'medium', 'low'];
function statusOf(state) {
  const type = state && state.type;
  if (type === 'completed' || type === 'canceled' || type === 'duplicate') return 'done';
  if (type === 'started') return /review|리뷰|검토/i.test(String(state.name || '')) ? 'in_review' : 'in_progress';
  return 'todo';
}
/** issues.js 의 raw 모양으로. repo 자리에는 팀 키(ENG)를 쓴다 → 우리 id 는 `lin:ENG#12`. */
function raw(x) {
  const status = statusOf(x.state);
  return { linId: x.id, number: x.number, title: x.title || '', body: x.description || '', open: status !== 'done', status,
    stateName: (x.state && x.state.name) || '', priority: PRI[x.priority] || 'none', assignee: (x.assignee && x.assignee.displayName) || null,
    labels: ((x.labels && x.labels.nodes) || []).map((l) => l.name).filter(Boolean), url: x.url || '', repo: (x.team && x.team.key) || '',
    createdAt: Date.parse(x.createdAt) || null, updatedAt: Date.parse(x.updatedAt) || null };
}
async function list() {
  const mine = pref().scope === 'mine';
  const open = '{ state: { type: { nin: ["completed", "canceled", "duplicate"] } } }';
  const d = mine
    ? await gql(`query { viewer { assignedIssues(first: 80, orderBy: updatedAt, filter: ${open}) { nodes { ${FIELDS} } } } }`)
    : await gql(`query { issues(first: 80, orderBy: updatedAt, filter: ${open}) { nodes { ${FIELDS} } } }`);
  const nodes = mine ? d.viewer.assignedIssues.nodes : d.issues.nodes;
  return nodes.map(raw);
}
async function search(q) {
  const term = String(q || '').slice(0, 200);
  const d = await gql(`query($t: String!) { searchIssues(term: $t, first: 20) { nodes { ${FIELDS} } } }`, { t: term });
  return d.searchIssues.nodes.map(raw);
}
async function one(linId) {
  const d = await gql(`query($id: String!) { issue(id: $id) { ${FIELDS} } }`, { id: linId });
  if (!d.issue) throw coded('ISSUE_NOT_FOUND', 'Linear 이슈를 찾을 수 없습니다');
  return d.issue;
}
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
function idOf(v, name) { if (typeof v !== 'string' || !ID_RE.test(v)) throw coded('BAD_PARAMS', `${name} 이(가) 올바르지 않습니다`); return v; }
async function mutate(linId, input) {
  const d = await gql('mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }', { id: linId, input });
  if (!d.issueUpdate || !d.issueUpdate.success) throw coded('LINEAR_ERROR', 'Linear 가 바꾸지 못했습니다');
}
async function statesOf(linId) {
  const d = await gql('query($id: String!) { issue(id: $id) { state { id type name } team { states(first: 50) { nodes { id name type color position } } } } }', { id: linId });
  if (!d.issue) throw coded('ISSUE_NOT_FOUND', 'Linear 이슈를 찾을 수 없습니다');
  return { cur: d.issue.state, states: d.issue.team.states.nodes.slice().sort((a, b) => a.position - b.position) };
}
/** 그 종류의 첫 상태로(이미 그 종류면 그대로). 팀에 그 종류가 없으면 실패를 말한다. */
async function moveToType(linId, type) {
  const { cur, states } = await statesOf(linId);
  if (cur && cur.type === type) return;
  const s = states.find((x) => x.type === type);
  if (!s) throw coded('LINEAR_NO_STATE', '이 팀에 맞는 상태가 없습니다');
  await mutate(linId, { stateId: s.id });
}
async function update(linId, patch) {
  const input = {};
  if (patch.title != null) input.title = patch.title;
  if (patch.body != null) input.description = patch.body;
  if (Object.keys(input).length) await mutate(linId, input);
  if (patch.open === false) await moveToType(linId, 'completed');
  if (patch.open === true) await moveToType(linId, 'unstarted');
}
const start = (linId) => moveToType(linId, 'started');

// ── RPC ──────────────────────────────────────────────────────────────────────
function status() {
  const p = pref();
  return { connected: connected(), workspace: p.workspace || null, user: p.user || null, scope: p.scope === 'mine' ? 'mine' : 'all' };
}
async function connect(p) {
  const k = typeof p.key === 'string' ? p.key.trim() : '';
  if (!KEY_RE.test(k)) throw coded('LINEAR_AUTH', 'API 키 모양이 아닙니다');
  const d = await gql('query { viewer { displayName } organization { name } }', {}, k);   // 저장하기 전에 확인한다
  await keys().set(k);
  keyMem = k;
  savePref({ ...pref(), connected: true, workspace: d.organization.name, user: d.viewer.displayName });
  changed();
  return status();
}
async function disconnect() {
  await keys().del();
  keyMem = null;
  savePref({ scope: pref().scope });
  changed();
  return status();
}
function changed() { try { require('./issues').forgetExternal('linear'); } catch (_) { /* 구 번들 */ } }
async function detail(p) {
  const linId = idOf(p.linId, 'linId');
  const d = await gql(`query($id: String!) { issue(id: $id) { ${FIELDS} comments(first: 50) { nodes { id body createdAt user { displayName } } } team { states(first: 50) { nodes { id name type color position } } members(first: 100) { nodes { id displayName active } } } } }`, { id: linId });
  const x = d.issue;
  if (!x) throw coded('ISSUE_NOT_FOUND', 'Linear 이슈를 찾을 수 없습니다');
  return { id: x.id, state: x.state, assigneeId: x.assignee ? x.assignee.id : null, branchName: x.branchName || null,
    states: x.team.states.nodes.slice().sort((a, b) => a.position - b.position).map(({ id, name, type, color }) => ({ id, name, type, color })),
    members: x.team.members.nodes.filter((m) => m.active !== false).map(({ id, displayName }) => ({ id, name: displayName })),
    comments: x.comments.nodes.slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((c) => ({ id: c.id, body: String(c.body || '').slice(0, 8000), at: Date.parse(c.createdAt) || null, by: (c.user && c.user.displayName) || '' })) };
}
async function setFields(p) {
  const linId = idOf(p.linId, 'linId');
  const input = {};
  if (p.stateId != null) input.stateId = idOf(p.stateId, 'stateId');
  if (p.assigneeId !== undefined) input.assigneeId = p.assigneeId === null ? null : idOf(p.assigneeId, 'assigneeId');
  if (!Object.keys(input).length) throw coded('BAD_PARAMS', '바꿀 것이 없습니다');
  await mutate(linId, input);
  changed();
  return { ok: true };
}
async function comment(p) {
  const body = typeof p.body === 'string' ? p.body.trim() : '';
  if (!body || body.length > 8000) throw coded('BAD_PARAMS', '댓글이 비어 있거나 너무 깁니다');
  const d = await gql('mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: idOf(p.linId, 'linId'), body } });
  if (!d.commentCreate || !d.commentCreate.success) throw coded('LINEAR_ERROR', '댓글을 남기지 못했습니다');
  return { ok: true };
}
function setScope(p) {
  savePref({ ...pref(), scope: p.scope === 'mine' ? 'mine' : 'all' });
  changed();
  return status();
}
const HANDLERS = { 'task.linear.status': status, 'task.linear.connect': connect, 'task.linear.disconnect': disconnect,
  'task.linear.detail': detail, 'task.linear.update': setFields, 'task.linear.comment': comment, 'task.linear.scope': setScope };
const LOCAL_ONLY = new Set(['task.linear.connect', 'task.linear.disconnect']);
async function handle(method, params, meta) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  if (LOCAL_ONLY.has(method) && !(meta && meta.local)) throw coded('LINEAR_LOCAL_ONLY', 'Linear 연결은 그 PC 에서만 바꿀 수 있습니다');
  return h(params && typeof params === 'object' ? params : {});
}

module.exports = { handle, connected, list, search, one, raw, update, start, statusOf,
  _test: { setFetch: (f) => { fetchFn = f; }, setStore: (s) => { store = s; keyMem = undefined; prefMem = null; } } };
