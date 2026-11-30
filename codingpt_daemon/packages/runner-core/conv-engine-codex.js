/**
 * conv-engine-codex.js — 채팅 v2 의 codex 어댑터(인터페이스 정의 = conv-engine-claude.js 머리말).
 *
 * 사용자 PC 의 수정되지 않은 codex CLI 를 `codex app-server`(stdio JSON-RPC)로 띄운다. 스키마 = codex-cli 0.147.0 의
 *  `codex app-server generate-ts` 실출력. 자격증명은 읽지도 옮기지도 않는다(로그인은 CLI 가 자기 것을 쓴다).
 *
 * claude 와 다른 점
 *  · 세션 id 를 CLI 가 정한다 → 'session' 이벤트로 알리고 conv.js 가 thread.x.sid 에 둔다.
 *  · 모드·모델·강도는 턴마다 실어 보낸다(제어 요청이 따로 없다) → 바꾸면 다음 턴부터.
 *  · 모드 'default' 는 사용자의 codex 설정을 그대로 쓴다(정책을 넘기지 않는다).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createPeer, createDeltas, clipText, resultOf, patchOf, statOf, attachedImages, relHome, oneLine, base, TEXT_CAP } = require('./conv-rpc-peer');

const transcript = () => require('./transcript');
const agents = () => require('./agents');
const claude = () => require('./conv-engine-claude');

const MODES = ['default', 'plan', 'acceptEdits', 'bypassPermissions'];
const HANDSHAKE_MS = 30000;

/** 모드 → 정책. default = null(사용자 설정). */
function policyOf(mode) {
  if (mode === 'plan') return { approval: 'on-request', sandbox: 'read-only', policy: { type: 'readOnly', networkAccess: false } };
  if (mode === 'acceptEdits') return { approval: 'on-request', sandbox: 'workspace-write', policy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
  if (mode === 'bypassPermissions') return { approval: 'never', sandbox: 'danger-full-access', policy: { type: 'dangerFullAccess' } };
  return null;
}

const STEP = { pending: 'pending', inProgress: 'in_progress', completed: 'completed' };

/** 도구 항목 → { name, title, path?, agent? } */
function toolOf(it, cwd) {
  switch (it.type) {
    case 'commandExecution': return { id: it.id, name: 'shell', title: '$ ' + oneLine(String(it.command || '').split('\n')[0], 80) };
    case 'fileChange': {
      const ch = Array.isArray(it.changes) ? it.changes : [];
      const p = ch[0] && ch[0].path;
      return { id: it.id, name: 'apply_patch', title: ch.length > 1 ? `수정 ${base(p)} 외 ${ch.length - 1}개` : '수정 ' + base(p), ...(p ? { path: relHome(p, cwd) } : {}) };
    }
    case 'mcpToolCall': return { id: it.id, name: `mcp__${it.server}__${it.tool}`, title: `${it.server}/${it.tool}` };
    case 'dynamicToolCall': return { id: it.id, name: String(it.tool || 'tool'), title: String(it.tool || 'tool') };
    case 'webSearch': return { id: it.id, name: 'WebSearch', title: '검색 ' + oneLine(it.query, 60) };
    case 'collabAgentToolCall': return { id: it.id, name: 'Agent', title: oneLine(it.prompt, 80) || '에이전트', ...(it.prompt ? { argsPreview: oneLine(it.prompt, 200) } : {}) };
    case 'imageView': return { id: it.id, name: 'Read', title: '읽기 ' + base(it.path), path: relHome(it.path, cwd) };
    default: return null;
  }
}

/** 끝난 도구 항목 → 결과 */
function toolResult(it, cwd) {
  const failed = it.status === 'failed' || it.status === 'declined';
  switch (it.type) {
    case 'commandExecution': return resultOf(it.id, !failed && (it.exitCode == null || it.exitCode === 0), it.aggregatedOutput || (it.status === 'declined' ? '거부됨' : ''));
    case 'fileChange': {
      const ch = Array.isArray(it.changes) ? it.changes : [];
      const one = ch.length === 1 ? ch[0] : null;
      const kind = (c) => (c.kind && c.kind.type) || 'update';
      const r = resultOf(it.id, !failed, ch.map((c) => c.path).join('\n'), one ? patchOf(one.diff, kind(one)) : null);
      r.files = ch.slice(0, 40).map((c) => ({ path: relHome(c.path, cwd), ...statOf(c.diff, kind(c)) }));
      return r;
    }
    case 'mcpToolCall': {
      const c = it.result && Array.isArray(it.result.content) ? it.result.content.map((x) => (x && x.text) || '').filter(Boolean).join('\n') : '';
      return resultOf(it.id, !failed && !it.error, c || (it.error && it.error.message) || '');
    }
    case 'dynamicToolCall': return resultOf(it.id, it.success !== false && !failed, (it.contentItems || []).map((x) => (x && x.text) || '').filter(Boolean).join('\n'));
    default: return resultOf(it.id, !failed, '');
  }
}

function start(opts, onEvent) {
  const emit = (ev) => { try { onEvent(ev); } catch (e) { console.error('[conv] 이벤트 처리 실패:', e && e.message); } };
  const deltas = createDeltas(emit);
  const st = {
    threadId: null, turnId: null, interrupting: false, lastError: null, authFailed: false,
    mode: opts.mode || 'default', model: opts.model || null, effort: opts.effort || null,
    modeDirty: false, initial: null,                 // initial = 시작 응답의 정책(default 로 되돌릴 때 쓴다)
    tools: new Set(), reqs: new Map(), changes: new Map(), unsent: 0, started: false,
  };
  const ts = () => new Date().toISOString();
  const msgs = (list) => emit({ type: 'msgs', uuid: null, msgs: list });

  const peer = createPeer({ bin: opts.bin, args: ['app-server'], cwd: opts.cwd, env: opts.env }, {
    onNotify, onRequest,
    onClose(ev) { deltas.clear(); emit({ type: 'exit', ...ev }); },
  });

  function openTool(it) {
    if (st.tools.has(it.id)) return;
    const tool = toolOf(it, opts.cwd);
    if (!tool) return;
    st.tools.add(it.id);
    if (it.type === 'fileChange') st.changes.set(it.id, it.changes || []);
    msgs([{ key: it.id, ts: ts(), role: 'assistant', kind: 'tool_use', text: tool.title, truncated: false, hidden: false, tool }]);
  }
  function onItem(it, done) {
    if (!it || !it.id) return;
    switch (it.type) {
      case 'userMessage': case 'hookPrompt': return;
      case 'agentMessage': {
        if (!done) return;
        deltas.end(it.id);
        const c = clipText(it.text);
        msgs([{ key: it.id, ts: ts(), role: 'assistant', kind: 'text', ...c, hidden: !c.text.trim() }]);
        return;
      }
      case 'plan': {
        if (!done) return;
        deltas.end(it.id);
        msgs([{ key: it.id, ts: ts(), role: 'assistant', kind: 'text', ...clipText(it.text), hidden: false }]);
        return;
      }
      case 'reasoning': {
        if (!done) return;
        deltas.end(it.id);
        const c = clipText((Array.isArray(it.summary) && it.summary.length ? it.summary : it.content || []).join('\n\n'));
        msgs([{ key: it.id, ts: ts(), role: 'assistant', kind: 'thinking', ...c, hidden: false }]);
        return;
      }
      case 'contextCompaction':
        if (done) msgs([{ key: 's:' + it.id, ts: ts(), role: 'system', kind: 'compact', text: '이전 대화가 압축됐습니다', truncated: false, hidden: false }]);
        return;
      default:
        openTool(it);
        if (!done || !st.tools.has(it.id)) return;
        msgs([{ key: 'r:' + it.id, ts: ts(), role: 'user', kind: 'tool_result', text: '', truncated: false, hidden: false, result: toolResult(it, opts.cwd) }]);
    }
  }

  function onNotify(method, p) {
    if (p.threadId && st.threadId && p.threadId !== st.threadId) return; // 곁가지(서브에이전트) thread 는 그리지 않는다
    switch (method) {
      case 'turn/started':
        st.turnId = p.turn && p.turn.id;
        st.started = true;
        emit({ type: 'init', mode: null, model: st.model, commands: [], terminalCommands: [], version: null, turnRef: st.turnId });
        return;
      case 'item/started': return onItem(p.item, false);
      case 'item/completed': return onItem(p.item, true);
      case 'item/agentMessage/delta': case 'item/plan/delta': deltas.push(p.itemId, 'text', p.delta); return;
      case 'item/reasoning/summaryTextDelta': deltas.push(p.itemId, 'thinking', p.delta); return;
      case 'item/reasoning/summaryPartAdded': if (p.summaryIndex) deltas.push(p.itemId, 'thinking', '\n\n'); return;
      case 'turn/plan/updated': {
        const todos = (Array.isArray(p.plan) ? p.plan : []).slice(0, 60).map((s) => ({ content: oneLine(s.step, 300), status: STEP[s.status] || 'pending' }));
        const id = 'plan:' + p.turnId;
        msgs([
          { key: id, ts: ts(), role: 'assistant', kind: 'tool_use', text: '할 일 갱신', truncated: false, hidden: false, tool: { id, name: 'update_plan', title: `할 일 ${todos.filter((t) => t.status === 'completed').length}/${todos.length}`, todos } },
          { key: 'r:' + id, ts: ts(), role: 'user', kind: 'tool_result', text: '', truncated: false, hidden: false, result: resultOf(id, true, '') },
        ]);
        return;
      }
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage || {};
        const last = u.last || {};
        if (last.totalTokens) emit({ type: 'usage', contextTokens: last.totalTokens, contextMax: u.modelContextWindow || null, model: st.model });
        return;
      }
      case 'account/rateLimits/updated': return onRate(p.rateLimits);
      case 'thread/name/updated': if (p.threadName) emit({ type: 'title', title: String(p.threadName) }); return;
      case 'thread/settings/updated': return;
      case 'error': if (!p.willRetry && p.error) noteError(p.error); return;
      case 'turn/completed': return onTurnEnd(p.turn || {});
      case 'serverRequest/resolved': {
        const rid = String(p.requestId);
        if (st.reqs.delete(rid)) emit({ type: 'request_gone', rid });
        return;
      }
      default:
    }
  }
  function noteError(e) {
    st.lastError = String(e.message || '');
    if (e.codexErrorInfo === 'unauthorized' || /401|unauthorized|not logged in|login/i.test(st.lastError)) st.authFailed = true;
  }
  function onRate(r) {
    if (!r) return;
    const windows = {};
    for (const w of [r.primary, r.secondary]) {
      if (!w) continue;
      const k = w.windowDurationMins === 300 ? 'five_hour' : w.windowDurationMins === 10080 ? 'seven_day' : null;
      if (k) windows[k] = { utilization: Number.isFinite(w.usedPercent) ? w.usedPercent / 100 : null, resetsAt: w.resetsAt || null };
    }
    const blocked = !!r.rateLimitReachedType;
    const full = Object.entries(windows).sort((a, b) => (b[1].utilization || 0) - (a[1].utilization || 0))[0];
    if (!full) return;
    emit({ type: 'rate', status: blocked ? 'rejected' : 'allowed', kind: full[0], resetsAt: full[1].resetsAt, utilization: full[1].utilization, blocked, windows });
  }
  function onTurnEnd(turn) {
    deltas.clear();
    if (turn.error) noteError(turn.error);
    const interrupted = turn.status === 'interrupted' || st.interrupting;
    const ok = turn.status === 'completed';
    emit({
      type: 'result', ok, subtype: turn.status || null, interrupted,
      durationMs: Number.isFinite(turn.durationMs) ? turn.durationMs : null, model: st.model,
      text: ok ? '' : (st.lastError || ''), authFailed: !ok && st.authFailed, turnRef: turn.id || st.turnId,
    });
    st.turnId = null; st.interrupting = false; st.lastError = null; st.authFailed = false;
    st.reqs.clear(); st.tools.clear(); st.changes.clear();
  }

  // ── 승인·질문 ──
  function ask(id, kind, p, req) {
    const rid = String(id);
    st.reqs.set(rid, { id, kind, p });
    deltas.flush();
    emit({ type: 'request', rid, toolUseId: p.itemId || null, description: p.reason || '', suggestions: [], interactive: false, ...req });
    return true;
  }
  function onRequest(id, method, p) {
    const session = [{ type: 'session', label: '이 대화에서 다시 묻지 않기' }];
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return ask(id, 'command', p, { tool: 'Bash', input: { command: String(p.command || p.reason || ''), ...(p.reason ? { description: p.reason } : {}) }, suggestions: session });
      case 'item/fileChange/requestApproval': {
        const ch = st.changes.get(p.itemId) || [];
        const input = { ...(ch[0] ? { file_path: path.resolve(opts.cwd, String(ch[0].path || '')) } : {}), ...(p.grantRoot ? { grantRoot: p.grantRoot } : {}) };
        const pt = ch.length === 1 ? patchOf(ch[0].diff, ch[0].kind && ch[0].kind.type) : null;
        if (pt) {
          const pick = (sign) => pt.hunks.map((h) => h.lines.filter((l) => l[0] === sign || l[0] === ' ').map((l) => l.slice(1)).join('\n')).join('\n');
          input.old_string = pick('-'); input.new_string = pick('+');
        } else if (ch.length > 1) input.files = ch.map((c) => c.path);
        return ask(id, 'file', p, { tool: 'Edit', input, suggestions: session });
      }
      case 'item/permissions/requestApproval':
        return ask(id, 'perm', p, { tool: 'Permissions', input: { permissions: p.permissions }, suggestions: session });
      case 'item/tool/requestUserInput': {
        const qs = Array.isArray(p.questions) ? p.questions : [];
        return ask(id, 'question', p, { tool: 'AskUserQuestion', interactive: true, input: { questions: qs.map((q) => ({ question: q.question, header: q.header, multiSelect: false, options: (q.options || []).map((x) => ({ label: x.label, description: x.description })) })) } });
      }
      case 'mcpServer/elicitation/request': {
        // MCP 도구 승인(입력 칸 없음)만 카드로. 그 밖의 양식은 채울 화면이 없어 거절로 답한다.
        const props = p.requestedSchema && p.requestedSchema.properties;
        if ((p._meta && p._meta.codex_approval_kind === 'mcp_tool_call') && (!props || !Object.keys(props).length)) {
          return ask(id, 'mcp', p, { tool: String(p.serverName || 'MCP'), input: { message: p.message || '' }, description: p.message || '' });
        }
        peer.reply(id, { action: 'decline', content: null, _meta: null });
        return true;
      }
      case 'execCommandApproval': return ask(id, 'legacy', p, { tool: 'Bash', input: { command: [].concat(p.command || []).join(' ') } });
      case 'applyPatchApproval': return ask(id, 'legacy', p, { tool: 'Edit', input: { files: Object.keys(p.fileChanges || {}) } });
      default: return false;
    }
  }
  function respond(rid, d) {
    const r = st.reqs.get(String(rid));
    if (!r) return false;
    st.reqs.delete(String(rid));
    const allow = d.behavior === 'allow';
    const always = allow && Array.isArray(d.updatedPermissions) && d.updatedPermissions.length > 0;
    switch (r.kind) {
      case 'perm': return peer.reply(r.id, { permissions: allow ? (r.p.permissions || {}) : {}, scope: always ? 'session' : 'turn' });
      case 'mcp': return peer.reply(r.id, { action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null });
      case 'legacy': return peer.reply(r.id, { decision: allow ? 'approved' : 'denied' });
      case 'question': {
        const got = (d.updatedInput && d.updatedInput.answers) || {};
        const answers = {};
        for (const q of r.p.questions || []) { const v = got[q.question]; answers[q.id] = { answers: v ? [String(v)] : [] }; }
        return peer.reply(r.id, { answers: allow ? answers : {} });
      }
      default: {
        const ok = peer.reply(r.id, { decision: allow ? (always ? 'acceptForSession' : 'accept') : 'decline' });
        // 거부 사유를 싣는 자리가 없다 — 사람이 적은 말이 있으면 이어서 전한다.
        if (ok && !allow && d.message && d.message !== '사용자가 거부했습니다') deliver({ text: d.message, uuid: null }, true);
        return ok;
      }
    }
  }

  // ── 시작 ──
  const common = () => {
    const pol = policyOf(st.mode);
    return { cwd: opts.cwd, ...(st.model ? { model: st.model } : {}), ...(pol ? { approvalPolicy: pol.approval, sandbox: pol.sandbox } : {}) };
  };
  const ready = (async () => {
    await peer.spawned;
    await peer.request('initialize', { clientInfo: { name: 'codingpt', title: 'CodingPT', version: '1.0.0' }, capabilities: { experimentalApi: true } }, HANDSHAKE_MS);
    peer.notify('initialized');
    let r = null;
    if (opts.fork) r = await peer.request('thread/fork', { threadId: opts.fork.sid, ...(opts.fork.ref ? { lastTurnId: opts.fork.ref } : {}), ...common() }, HANDSHAKE_MS);
    else if (opts.resume && opts.sessionId) r = await peer.request('thread/resume', { threadId: opts.sessionId, ...common() }, HANDSHAKE_MS);
    else r = await peer.request('thread/start', common(), HANDSHAKE_MS);
    st.threadId = r && r.thread && r.thread.id;
    if (!st.threadId) throw new Error('대화를 열지 못했습니다');
    if (!st.model && r.model) st.model = r.model;
    if (st.mode === 'default') st.initial = { approvalPolicy: r.approvalPolicy, sandboxPolicy: r.sandbox };
    emit({ type: 'session', id: st.threadId, fork: !!opts.fork });
  })();
  ready.catch(() => { peer.stop({ graceMs: 500 }).catch(() => {}); });

  /** steer=진행 중인 턴에 끼워넣기. 턴이 막 끝났으면 새 턴으로 보낸다. */
  async function deliver({ text, uuid }, quiet) {
    const input = [{ type: 'text', text: String(text), text_elements: [] }, ...attachedImages(text).map((p) => ({ type: 'localImage', path: p }))];
    const id = uuid ? { clientUserMessageId: uuid } : {};
    try {
      let sent = false;
      if (st.turnId) {
        try { await peer.request('turn/steer', { threadId: st.threadId, expectedTurnId: st.turnId, input, ...id }); sent = true; } catch (e) { if (e.code === 'PROCESS_EXIT') throw e; }
      }
      if (!sent) {
        const pol = policyOf(st.mode);
        const perm = !st.modeDirty ? {} : pol ? { approvalPolicy: pol.approval, sandboxPolicy: pol.policy }
          : (st.initial && st.initial.approvalPolicy ? st.initial : { approvalPolicy: 'on-request', sandboxPolicy: policyOf('acceptEdits').policy });
        const r = await peer.request('turn/start', { threadId: st.threadId, input, ...id, ...perm, ...(st.model ? { model: st.model } : {}), ...(st.effort ? { effort: st.effort } : {}) });
        if (r && r.turn && r.turn.id && !st.turnId && r.turn.status === 'inProgress') st.turnId = r.turn.id;
      }
      if (!quiet) emit({ type: 'ack', uuid, text, ts: ts(), msgs: [] });
    } catch (e) {
      if (e.code === 'PROCESS_EXIT') return;
      noteError({ message: e.message });
      onTurnEnd({ status: 'failed', error: { message: e.message } });
    }
  }

  return {
    get pid() { return peer.pid; },
    ready, alive: peer.alive,
    send(m) { if (!peer.alive()) return false; void deliver(m); return true; },
    respond,
    async interrupt() {
      if (!st.turnId) return {};
      st.interrupting = true;
      return peer.request('turn/interrupt', { threadId: st.threadId, turnId: st.turnId }, 10000);
    },
    async setMode(mode) { st.mode = mode; st.modeDirty = true; },
    async setModel(model) { st.model = model; },
    async setEffort(effort) { st.effort = effort; },
    stop: (o) => peer.stop(o),
    killNow: () => peer.killNow(),
  };
}

// ── 어댑터 ──
function label() { const a = agents().CATALOG.find((x) => x.id === 'codex'); return (a && a.name) || 'Codex'; }
async function locate() {
  const forced = process.env.CODINGPT_CODEX_BIN;
  if (forced) return { bin: forced, version: null };
  let bin = null;
  try { bin = await agents().resolveBin('codex'); } catch (_) { bin = null; }
  if (!bin) return null;
  let version = null;
  try { version = agents()._internals.probeVersion(bin) || null; } catch (_) { version = null; }
  return { bin, version };
}
async function loginState() {
  if (process.env.CODINGPT_CODEX_BIN) return null;
  try { return await agents().loginStatus('codex'); } catch (_) { return null; }
}

// 롤아웃은 날짜 폴더에 흩어져 있다. 최근 것부터 훑고 찾은 자리는 기억한다(파일은 옮겨지지 않는다).
const fileOf = new Map();
function sessionFile(_absCwd, sid) {
  if (!sid) return null;
  const hit = fileOf.get(sid);
  if (hit && fs.existsSync(hit)) return hit;
  const root = path.join(require('./runtime').codexHome(), 'sessions');
  const ls = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch (_) { return []; } };
  for (const y of ls(root)) for (const m of ls(path.join(root, y))) for (const d of ls(path.join(root, y, m))) {
    const dir = path.join(root, y, m, d);
    for (const f of ls(dir)) if (f.endsWith(`-${sid}.jsonl`)) { const full = path.join(dir, f); fileOf.set(sid, full); return full; }
  }
  return null;
}
async function sessions(absCwd, limit) {
  const A = transcript().codexAdapter;
  const out = [];
  for (const c of await A.candidates(absCwd, { limit })) {
    let meta = null;
    try { meta = await A.meta(c.file); } catch (_) { meta = null; }
    fileOf.set(c.sessionId, c.file);
    out.push({ id: c.sessionId, title: (meta && meta.title) || '', lastAt: Math.floor(c.mtimeMs), mode: null });
  }
  return out;
}
/** 롤아웃 줄에는 고유 id 가 없다 — 파일 오프셋을 쓴다(파일은 덧붙기만 한다). */
function lineId(o, ln) { return o && o.type ? `cx-${ln.off}` : null; }
function importLine(_o, _ctx, ln) {
  const A = transcript().codexAdapter;
  const out = [];
  if (!ln) return out;
  for (const m of A.parseLine(ln)) {
    const { seq, ...rest } = m;
    const key = rest.kind === 'tool_result' && rest.result && rest.result.toolUseId ? 'r:' + rest.result.toolUseId
      : rest.tool && rest.tool.id ? String(rest.tool.id) : `cx:${ln.off}:${out.length}`;
    if (rest.hidden && rest.kind === 'thinking') continue;
    out.push({ key, ...rest });
  }
  return out;
}
function resumeArgs(sid) { return ['resume', String(sid)]; }
function resumeCommand(sid) { let bin = 'codex'; try { bin = agents().launchCommand('codex') || bin; } catch (_) { /* noop */ } return [bin, ...resumeArgs(sid)].join(' '); }

module.exports = {
  id: 'codex', modes: MODES.slice(), models: [], ownId: true, canFork: true,
  label, locate, loginState, sessionFile, sessions, lineId, importLine, resumeArgs, resumeCommand, start,
  buildEnv: () => claude().buildEnv(), policyOf, toolOf, toolResult, TEXT_CAP,
};
