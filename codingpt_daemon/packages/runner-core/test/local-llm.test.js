'use strict';
// local-llm.js — 로컬 모델(`local:<태그>`)을 claude 실행으로 바꾸는 규칙. 엔진 HTTP 는 주입으로 대신한다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-llm-'));
require('../runtime').init({ root: tmp, stateDir: path.join(tmp, '.codingpt') });
const llm = require('../local-llm');

// 가짜 엔진: 버전·모델 목록·pull 스트림.
const calls = [];
llm.configure({
  findBin: () => '/fake/ollama',
  request: async (method, p, body, { onLine } = {}) => {
    calls.push([method, p, body]);
    if (p === '/api/version') return { version: '0.40.21' };
    if (p === '/api/tags') return { models: [{ name: 'qwen4:latest', size: 35.9e9, details: { parameter_size: '35B' } }] };
    if (p === '/api/ps') return { models: [] };
    if (p === '/api/pull') {
      onLine({ status: 'pulling manifest' });
      onLine({ status: 'pulling abc', digest: 'sha256:a', total: 100, completed: 40 });
      onLine({ status: 'pulling abc', digest: 'sha256:a', total: 100, completed: 100 });
      onLine({ status: 'success' });
      return null;
    }
    return {};
  },
});

test('local: 모델만 바꾸고 나머지 인자는 그대로', () => {
  const s = llm._internals.splitArgs(['--model', "'local:qwen4:latest'", '--effort', "'high'"]);
  assert.deepStrictEqual(s, { tag: 'qwen4:latest', args: ['--model', "'qwen4:latest'", '--effort', "'high'"] });
  assert.strictEqual(llm._internals.splitArgs(['--model', "'opus'"]), null);
  assert.strictEqual(llm._internals.splitArgs(['--model', "'local:bad tag'"]), null);
  assert.strictEqual(llm._internals.splitArgs(null), null);
});

test('envFor — 고른 모델 하나가 메인·서브에이전트 모두에 쓰인다 + 컨텍스트', () => {
  const e = llm.envFor('qwen4:latest', { contextLength: 65536 });
  assert.strictEqual(e.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11435');
  assert.strictEqual(e.ANTHROPIC_API_KEY, '');
  assert.strictEqual(e.ANTHROPIC_DEFAULT_SONNET_MODEL, 'qwen4:latest');
  assert.strictEqual(e.CLAUDE_CODE_SUBAGENT_MODEL, 'qwen4:latest');
  assert.strictEqual(e.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1');
  assert.strictEqual(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '65536');
  const e2 = llm.envFor('qwen3.5:9b', { subModel: 'qwen4:latest', contextLength: null });
  assert.strictEqual(e2.CLAUDE_CODE_SUBAGENT_MODEL, 'qwen3.5:9b');   // 옛 설정 파일의 subModel 은 무시한다
  assert.strictEqual(e2.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'qwen3.5:9b');
});

test('launchLine — claude 로컬 모델만 env 줄로 바꾼다(작은따옴표 이스케이프)', async () => {
  assert.strictEqual(await llm.launchLine('codex', 'codex', ['--model', "'local:x'"]), null);
  assert.strictEqual(await llm.launchLine('claude', 'claude', ['--model', "'sonnet'"]), null);
  const line = await llm.launchLine('claude', 'claude', ['--model', "'local:qwen4:latest'", 'hi']);
  assert.match(line, /^env ANTHROPIC_BASE_URL='http:\/\/127\.0\.0\.1:11435' .* claude --model 'qwen4:latest' hi$/);
  assert.match(line, /ANTHROPIC_API_KEY='' /);
});

test('applySpawn — 셸 없는 실행(채팅·헤드리스)', async () => {
  const r = await llm.applySpawn('claude', ['-p', '--model', 'local:qwen4:latest'], { PATH: '/bin' });
  assert.strictEqual(r.local, true);
  assert.deepStrictEqual(r.args, ['-p', '--model', 'qwen4:latest']);
  assert.strictEqual(r.env.PATH, '/bin');
  assert.strictEqual(r.env.ANTHROPIC_MODEL, 'qwen4:latest');
  const n = await llm.applySpawn('claude', ['-p', '--model', 'sonnet'], { PATH: '/bin' });
  assert.strictEqual(n.local, false);
});

test('메모리 판정 — 실측 적재량(memGB)으로 48GB 에서 Qwen4 추천', () => {
  const c48 = llm._internals.catalogFor(48);
  assert.strictEqual(c48[0].tag, 'qwen4:latest');
  assert.strictEqual(c48[0].fit, 'good');
  assert.strictEqual(c48[0].recommended, true);
  const c16 = llm._internals.catalogFor(16);
  assert.strictEqual(c16.find((c) => c.tag === 'qwen4:latest').fit, 'no');
  assert.strictEqual(c16.find((c) => c.recommended).tag, 'qwen3.5:9b');
  assert.strictEqual(llm._internals.defaultCtx(48), 65536);
  assert.strictEqual(llm._internals.defaultCtx(16), 32768);
});

test('pull — 진행률을 모은다(기본 모델을 따로 정하지 않는다)', async () => {
  const v = await llm.handle('task.llm.pull', { tag: 'qwen3.5:9b' });
  assert.strictEqual(v.tag, 'qwen3.5:9b');
  await new Promise((r) => setTimeout(r, 20));
  const st = await llm.handle('task.llm.status', {});
  const job = st.pulls.find((p) => p.tag === 'qwen3.5:9b');
  assert.strictEqual(job.done, true);
  assert.strictEqual(job.status, '완료');
  assert.strictEqual(job.completed, 100);
  assert.strictEqual(st.config.mainModel, undefined);
  await assert.rejects(llm.handle('task.llm.pull', { tag: 'bad tag' }), { code: 'BAD_PARAMS' });
});

test('modelEntries · agentEntry — 받아 둔 모델이 "로컬 모델" 에이전트의 모델 목록이 된다', async () => {
  const list = await llm.modelEntries();
  const q = list.find((m) => m.id === 'local:qwen4:latest');
  assert.ok(q);
  assert.match(q.label, /Qwen4 35B-A3B \(로컬\)/);
  assert.strictEqual(require('../agent-models').valid(q.id), true);
  const a = await llm.agentEntry(true);
  assert.strictEqual(a.id, 'local');
  assert.strictEqual(a.runAs, 'claude');
  assert.ok(a.models.some((m) => m.id === 'local:qwen4:latest' && m.label === 'Qwen4 35B-A3B'));
  assert.strictEqual((await llm.agentEntry(false)).installed, false);   // claude CLI 없으면 못 쓴다
});

test('resolveAgent — agent "local" 은 claude + local:<태그> 로 바뀐다', () => {
  assert.deepStrictEqual(llm.resolveAgent('local', 'local:qwen4:latest'), { agent: 'claude', model: 'local:qwen4:latest' });
  assert.deepStrictEqual(llm.resolveAgent('local', "'qwen4:latest'"), { agent: 'claude', model: 'local:qwen4:latest' });
  assert.deepStrictEqual(llm.resolveAgent('codex', 'gpt-5'), { agent: 'codex', model: 'gpt-5' });
  assert.deepStrictEqual(llm.resolveAgent('claude', ''), { agent: 'claude', model: null });
});

test('config 검증 · remove 는 확인 필수', async () => {
  await assert.rejects(llm.handle('task.llm.config', { contextLength: 1234 }), { code: 'BAD_PARAMS' });
  await assert.rejects(llm.handle('task.llm.remove', { tag: 'qwen4:latest' }), { code: 'CONFIRM_REQUIRED' });
  await assert.rejects(llm.handle('task.llm.nope', {}), { code: 'BAD_PARAMS' });
});
