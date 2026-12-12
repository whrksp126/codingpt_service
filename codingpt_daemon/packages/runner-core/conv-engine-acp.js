/**
 * conv-engine-acp.js — Agent Client Protocol(stdio JSON-RPC 2.0) 을 말하는 CLI 들의 채팅 v2 어댑터.
 *
 * 한 파일이 여러 에이전트를 만든다(create(spec)). 실행 인자는 각 CLI 의 공개 문서 기준이다.
 *  ⚠ 이 PC 에 설치된 ACP CLI 가 없어 실제 프로세스와는 맞춰 보지 못했다(2026-12-01). 어긋나면 START_FAILED 로 끝나고
 *   다른 에이전트에는 영향이 없다.
 *
 * ACP 는 턴 하나가 session/prompt 요청 하나다(응답 = 턴의 끝). 끼워넣기가 없으므로 진행 중에 온 글은 다음 턴으로 잇는다.
 *  파일·터미널 대행(fs/terminal 능력)은 광고하지 않는다 — CLI 가 자기 것을 쓴다.
 */
'use strict';
const path = require('path');
const { createPeer, createDeltas, clipText, resultOf, patchOfTexts, attachedImages, relHome, oneLine, base, TEXT_CAP } = require('./conv-rpc-peer');

const agents = () => require('./agents');
const claude = () => require('./conv-engine-claude');
const HANDSHAKE_MS = 60000;

const NAME_OF = { read: 'Read', edit: 'Edit', delete: 'Edit', move: 'Edit', search: 'Search', execute: 'shell', fetch: 'WebFetch' };

function textOfContent(list) {
  return (Array.isArray(list) ? list : []).map((c) => {
    if (!c) return '';
    if (c.type === 'content' && c.content && c.content.type === 'text') return c.content.text || '';
    return '';
  }).filter(Boolean).join('\n');
}
function diffsOf(list) { return (Array.isArray(list) ? list : []).filter((c) => c && c.type === 'diff' && c.path); }

function create(spec) {
  function start(opts, onEvent) {
    const emit = (ev) => { try { onEvent(ev); } catch (e) { console.error('[conv] 이벤트 처리 실패:', e && e.message); } };
    const deltas = createDeltas(emit);
    const st = { sid: null, turn: 0, open: null, interrupting: false, tools: new Map(), reqs: new Map(), queue: [], busy: false, commands: [], loading: false, plan: 0, n: 0 };
    const ts = () => new Date().toISOString();
    const msgs = (list) => emit({ type: 'msgs', uuid: null, msgs: list });

    const peer = createPeer({ bin: opts.bin, args: spec.args, cwd: opts.cwd, env: { ...(opts.env || process.env), ...(spec.env || {}) }, jsonrpc: true }, {
      onNotify(method, p) { if (method === 'session/update' && p.update && (!st.sid || !p.sessionId || p.sessionId === st.sid)) onUpdate(p.update); },
      onRequest,
      onClose(ev) { deltas.clear(); emit({ type: 'exit', ...ev }); },
    });

    /** 자라던 글을 닫는다 — 다른 종류가 오거나 턴이 끝날 때. */
    function closeText() {
      const o = st.open;
      if (!o) return;
      st.open = null;
      deltas.end(o.key);
      msgs([{ key: o.key, ts: ts(), role: 'assistant', kind: o.kind, ...clipText(o.text), hidden: o.kind === 'text' && !o.text.trim() }]);
    }
    function grow(kind, text) {
      if (!text) return;
      if (st.open && st.open.kind !== kind) closeText();
      if (!st.open) st.open = { key: `${st.sid}:${Date.now().toString(36)}:${++st.n}`, kind, text: '' };
      st.open.text += text;
      deltas.push(st.open.key, kind, text);
    }
    function onTool(u) {
      const id = `${String(u.toolCallId)}`;
      const cur = st.tools.get(id) || { id, title: '', kind: 'other', content: [], locations: [], status: 'pending', opened: false, done: false };
      for (const k of ['title', 'kind', 'status', 'rawInput', 'rawOutput']) if (u[k] != null) cur[k] = u[k];
      if (Array.isArray(u.content)) cur.content = u.content;
      if (Array.isArray(u.locations)) cur.locations = u.locations;
      st.tools.set(id, cur);
      const key = `${st.sid}:t:${id}`;
      const p = (cur.locations[0] && cur.locations[0].path) || (diffsOf(cur.content)[0] || {}).path || '';
      const cmd = cur.rawInput && typeof cur.rawInput.command === 'string' ? cur.rawInput.command : '';
      if (!cur.opened) {
        closeText();
        cur.opened = true;
        const title = cur.kind === 'execute' ? '$ ' + oneLine(cmd || cur.title, 80) : oneLine(cur.title, 100) || String(cur.kind);
        msgs([{ key, ts: ts(), role: 'assistant', kind: 'tool_use', text: title, truncated: false, hidden: false, tool: { id: key, name: NAME_OF[cur.kind] || oneLine(cur.title, 40) || 'tool', title, ...(p ? { path: relHome(p, opts.cwd) } : {}) } }]);
      }
      if (!cur.done && (cur.status === 'completed' || cur.status === 'failed')) {
        cur.done = true;
        const ds = diffsOf(cur.content);
        const raw = cur.rawOutput && typeof cur.rawOutput === 'object' ? (cur.rawOutput.output || cur.rawOutput.stdout || '') : (cur.rawOutput || '');
        const r = resultOf(key, cur.status === 'completed', textOfContent(cur.content) || raw || ds.map((d) => d.path).join('\n'), ds.length === 1 ? patchOfTexts(ds[0].oldText, ds[0].newText) : null);
        if (ds.length) {
          r.files = ds.slice(0, 40).map((d) => {
            const full = patchOfTexts(d.oldText, d.newText, 100000);
            const ls = full ? full.hunks[0].lines : [];
            return { path: relHome(d.path, opts.cwd), add: ls.filter((l) => l[0] === '+').length, del: ls.filter((l) => l[0] === '-').length };
          });
        }
        msgs([{ key: 'r:' + key, ts: ts(), role: 'user', kind: 'tool_result', text: '', truncated: false, hidden: false, result: r }]);
      }
    }
    function onUpdate(u) {
      if (st.loading) { if (u.sessionUpdate === 'available_commands_update') noteCommands(u); return; } // 이어 열 때의 되감기는 우리 기록에 이미 있다
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': if (u.content && u.content.type === 'text') grow('text', u.content.text); return;
        case 'agent_thought_chunk': if (u.content && u.content.type === 'text') grow('thinking', u.content.text); return;
        case 'tool_call': case 'tool_call_update': return onTool(u);
        case 'plan': {
          const todos = (Array.isArray(u.entries) ? u.entries : []).slice(0, 60).map((e) => ({ content: oneLine(e.content, 300), status: /^(in_progress|completed)$/.test(e.status) ? e.status : 'pending' }));
          const id = `${st.sid}:plan:${st.turn}`;
          msgs([
            { key: id, ts: ts(), role: 'assistant', kind: 'tool_use', text: '할 일 갱신', truncated: false, hidden: false, tool: { id, name: 'update_plan', title: `할 일 ${todos.filter((t) => t.status === 'completed').length}/${todos.length}`, todos } },
            { key: 'r:' + id, ts: ts(), role: 'user', kind: 'tool_result', text: '', truncated: false, hidden: false, result: resultOf(id, true, '') },
          ]);
          return;
        }
        case 'available_commands_update': return noteCommands(u);
        case 'usage_update': if (u.used) emit({ type: 'usage', contextTokens: u.used, contextMax: u.size || null, model: null }); return;
        default:
      }
    }
    function noteCommands(u) { st.commands = (u.availableCommands || []).map((c) => String(c.name || '').replace(/^\//, '')).filter(Boolean); }

    // question 도구(사용자에게 묻기) — ACP elicitation(form). 질문 카드(AskUserQuestion)로 올리고 답을 폼 값으로 돌려준다.
    //  (2026-12-13) 선언하지 않으면 opencode 가 "이 클라이언트에서는 보여줄 수 없다"며 모델에게 되돌려 질문이 사라진다.
    function onElicitation(id, p) {
      const props = (p.requestedSchema && p.requestedSchema.properties) || {};
      const keys = Object.keys(props).filter((k) => !/_custom$/.test(k) || !props[k.replace(/_custom$/, '')]);
      const fields = keys.map((k) => {
        const pr = props[k] || {};
        const opts = (Array.isArray(pr.oneOf) ? pr.oneOf : (pr.items && Array.isArray(pr.items.anyOf) ? pr.items.anyOf : [])).map((o) => ({ value: String(o.const), label: String(o.title || o.const), description: o.description || '' }));
        return { key: k, multi: pr.type === 'array', opts, custom: !!props[k + '_custom'], title: String(pr.title || k), description: String(pr.description || '') };
      });
      if (!fields.length) { peer.reply(id, { action: 'cancel' }); return true; }
      const rid = String(id);
      st.reqs.set(rid, { id, elicit: fields });
      closeText();
      emit({
        type: 'request', rid, tool: 'AskUserQuestion', toolUseId: p.toolCallId ? `${st.sid}:t:${p.toolCallId}` : null, interactive: true,
        input: { questions: fields.map((f) => ({ question: f.description ? `${f.title} — ${f.description}` : f.title, header: f.title.slice(0, 30), multiSelect: f.multi, options: f.opts.map((o) => ({ label: o.label, description: o.description })) })) },
        description: String(p.message || ''), suggestions: [],
      });
      return true;
    }
    function onRequest(id, method, p) {
      if (method === 'elicitation/create' && p && p.mode === 'form') return onElicitation(id, p);
      if (method !== 'session/request_permission') return false;
      const rid = String(id);
      const tc = p.toolCall || {};
      const options = Array.isArray(p.options) ? p.options : [];
      const always = options.find((o) => o.kind === 'allow_always');
      const known = st.tools.get(String(tc.toolCallId)) || {};
      const kind = tc.kind || known.kind || 'other';
      const raw = tc.rawInput || known.rawInput || {};
      const ds = diffsOf(tc.content || known.content);
      const loc = ((tc.locations || known.locations || [])[0] || {}).path || (ds[0] || {}).path;
      st.reqs.set(rid, { id, options });
      closeText();
      const input = { ...(kind === 'execute' ? { command: String(raw.command || tc.title || known.title || '') } : raw && typeof raw === 'object' ? raw : {}), ...(loc ? { file_path: path.resolve(opts.cwd, String(loc)) } : {}), ...(ds.length === 1 ? { old_string: ds[0].oldText || '', new_string: ds[0].newText || '' } : {}) };
      emit({
        type: 'request', rid, tool: kind === 'execute' ? 'Bash' : (NAME_OF[kind] || oneLine(tc.title || known.title, 60) || 'tool'),
        toolUseId: tc.toolCallId ? `${st.sid}:t:${tc.toolCallId}` : null, input, description: tc.title || known.title || '',
        suggestions: always ? [{ type: 'session', label: oneLine(always.name, 80) }] : [], interactive: false,
      });
      return true;
    }
    function respond(rid, d) {
      const r = st.reqs.get(String(rid));
      if (!r) return false;
      st.reqs.delete(String(rid));
      const allow = d.behavior === 'allow';
      if (r.elicit) {
        if (!allow) return peer.reply(r.id, { action: 'cancel' });
        const got = (d.updatedInput && d.updatedInput.answers) || {};
        const content = {};
        for (const f of r.elicit) {
          const q = f.description ? `${f.title} — ${f.description}` : f.title;
          let v = got[q];
          if (v == null || v === '') continue;
          const one = (x) => { const o = f.opts.find((y) => y.label === String(x).trim() || y.value === String(x).trim()); return o ? { value: o.value } : { custom: String(x).trim() }; };
          const parts = f.multi ? String(v).split(/\s*,\s*/).filter(Boolean).map(one) : [one(v)];
          if (!f.opts.length) { content[f.key] = String(v); continue; }
          const vals = parts.filter((x) => x.value !== undefined).map((x) => x.value);
          const cust = parts.filter((x) => x.custom !== undefined).map((x) => x.custom).join(', ');
          if (f.multi) content[f.key] = vals; else if (vals[0] !== undefined) content[f.key] = vals[0];
          if (cust && f.custom) content[f.key + '_custom'] = cust;
          else if (cust && !f.multi && !vals.length) content[f.key] = cust;
        }
        return peer.reply(r.id, { action: 'accept', content });
      }
      const want = allow ? (d.updatedPermissions && d.updatedPermissions.length ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always']) : ['reject_once', 'reject_always'];
      let opt = null;
      for (const k of want) { opt = r.options.find((o) => o.kind === k); if (opt) break; }
      // 한 번만 허용을 눌렀는데 '항상' 뿐이면 넓히지 않는다 — 취소로 답한다.
      if (allow && opt && opt.kind === 'allow_always' && !(d.updatedPermissions && d.updatedPermissions.length)) opt = null;
      return peer.reply(r.id, { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } });
    }

    let caps = {};
    const ready = (async () => {
      await peer.spawned;
      const init = await peer.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } }, clientInfo: { name: 'codingpt', title: 'CodingPT', version: '1.0.0' } }, HANDSHAKE_MS);
      caps = (init && init.agentCapabilities) || {};
      const open = { cwd: opts.cwd, mcpServers: [] };
      if (opts.resume && opts.sessionId && caps.loadSession) {
        st.sid = opts.sessionId;
        st.loading = true;
        try { await peer.request('session/load', { sessionId: opts.sessionId, ...open }, HANDSHAKE_MS); } catch (e) { if (e.code === 'PROCESS_EXIT') throw e; st.sid = null; }
        st.loading = false;
      }
      if (!st.sid) {
        const r = await peer.request('session/new', open, HANDSHAKE_MS);
        st.sid = r && r.sessionId;
        if (opts.resume) emit({ type: 'note', code: 'CONTEXT_LOST', text: '이 에이전트는 지난 대화를 이어 열지 못해 새 세션으로 시작했습니다' });
      }
      if (!st.sid) throw new Error('대화를 열지 못했습니다');
      if (opts.model) peer.request('session/set_model', { sessionId: st.sid, modelId: opts.model }).catch(() => {});
      emit({ type: 'session', id: st.sid });
    })();
    ready.catch(() => { peer.stop({ graceMs: 500 }).catch(() => {}); });

    async function run() {
      if (st.busy) return;
      st.busy = true;
      while (st.queue.length && peer.alive()) {
        const m = st.queue.shift();
        const t0 = Date.now();
        st.turn += 1; st.tools.clear(); st.interrupting = false;
        emit({ type: 'ack', uuid: m.uuid, text: m.text, ts: ts(), msgs: [] });
        emit({ type: 'init', mode: null, model: null, commands: st.commands, terminalCommands: [], version: null });
        const prompt = [{ type: 'text', text: String(m.text) }, ...attachedImages(m.text).map((p) => ({ type: 'resource_link', uri: 'file://' + p, name: base(p) }))];
        let r = null; let err = null;
        try { r = await peer.request('session/prompt', { sessionId: st.sid, prompt }, 0); } catch (e) { err = e; }
        if (err && err.code === 'PROCESS_EXIT') break;
        closeText(); deltas.clear(); st.reqs.clear();
        const reason = (r && r.stopReason) || null;
        const text = err ? err.message : reason === 'refusal' ? '에이전트가 요청을 거절했습니다' : '';
        emit({ type: 'result', ok: !err && reason !== 'refusal', subtype: reason, interrupted: st.interrupting || reason === 'cancelled', durationMs: Date.now() - t0, text, authFailed: !!err && /auth|login|api key|401/i.test(text) });
      }
      st.busy = false;
    }
    return {
      get pid() { return peer.pid; },
      ready, alive: peer.alive,
      send(m) { if (!peer.alive()) return false; st.queue.push(m); void run(); return true; },
      respond,
      async interrupt() {
        st.interrupting = true;
        for (const r of st.reqs.values()) peer.reply(r.id, r.elicit ? { action: 'cancel' } : { outcome: { outcome: 'cancelled' } });
        st.reqs.clear();
        peer.notify('session/cancel', { sessionId: st.sid });
        return {};
      },
      async setMode() { /* 모드는 하나뿐이다 */ },
      async setModel(m) { await peer.request('session/set_model', { sessionId: st.sid, modelId: m }); },
      async setEffort() { throw new Error('지원하지 않습니다'); },
      stop: (o) => peer.stop(o),
      killNow: () => peer.killNow(),
    };
  }

  return {
    // opencode 모드는 자동 모드 2종(2026-12-12 P3) — 'auto'=완전 자동(위험만 승인) · 'default'=평소 흐름(전부 질문).
    //  나머지 ACP 어댑터는 모드가 하나뿐이다.
    id: spec.id, modes: (spec.modes || ['default']).slice(), models: [], ownId: true, canFork: false, acp: true,
    label() { const a = agents().CATALOG.find((x) => x.id === spec.id); return (a && a.name) || spec.id; },
    async locate() {
      let bin = null;
      try { bin = await agents().resolveBin(spec.id); } catch (_) { bin = null; }
      if (!bin) return null;
      let version = null;
      try { version = agents()._internals.probeVersion(bin) || null; } catch (_) { version = null; }
      return { bin, version };
    },
    async loginState() { return null; },           // 실행해 보고 안다(자격증명을 들여다보지 않는다)
    sessionFile() { return null; },                // 기록 파일 형식이 제각각이라 과거 가져오기는 하지 않는다
    async sessions() { return []; },
    importLine() { return []; },
    resumeArgs: null, resumeCommand() { return spec.id; },
    start, buildEnv: () => claude().buildEnv(), TEXT_CAP,
  };
}

const SPECS = [
  { id: 'gemini', args: ['--experimental-acp'] },
  { id: 'opencode', args: ['acp'], modes: ['auto', 'default'], env: { OPENCODE_CLIENT: 'acp' } },
  { id: 'cursor-agent', args: ['acp'] },
];

module.exports = { create, SPECS, adapters: () => Object.fromEntries(SPECS.map((s) => [s.id, create(s)])) };
