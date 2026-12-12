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
  assert.strictEqual(q.brand, 'qwen');   // 표시 브랜드(2026-12-11) — 클라 로고/라벨 교정 근거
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

test('브랜드 표 — 카탈로그 family 정본 + 미카탈로그 태그 접두사(2026-12-11)', () => {
  // 카탈로그 family 가 정본: 대소문자 무관 접두사 매치.
  assert.strictEqual(llm.brandOfTag('qwen4:latest'), 'qwen');
  assert.strictEqual(llm.brandOfTag('gpt-oss:20b'), 'openai');   // gpt-oss = OpenAI mark
  assert.strictEqual(llm.brandOfTag('qwen3.5:9b'), 'qwen');
  // 미카탈로그 — 태그 접두사만 인정(과도 추측 금지).
  assert.strictEqual(llm.brandOfTag('deepseek-r1:32b'), 'deepseek');
  assert.strictEqual(llm.brandOfTag('llama3.1:70b'), 'llama');
  assert.strictEqual(llm.brandOfTag('mistral-large'), 'mistral');
  assert.strictEqual(llm.brandOfTag('phi4:latest'), null);        // 모르는 family
  assert.strictEqual(llm.brandKeyOf('  Qwen4 '), 'qwen');         // 공백·대소문자
  assert.strictEqual(llm.brandKeyOf(''), null);
  // 실행 기록 모델('local:<태그>') → 로컬인데 모르면 'local'(엔진 마크).
  assert.strictEqual(llm.brandOfModel('local:qwen4:latest'), 'qwen');
  assert.strictEqual(llm.brandOfModel("'local:gpt-oss:20b'"), 'openai');
  assert.strictEqual(llm.brandOfModel('local:phi4:latest'), 'local');
  assert.strictEqual(llm.brandOfModel('sonnet'), null);           // 로컬 모델이 아니면 null
  // 읽기 좋은 이름(알림 타이틀 등) — 카탈로그 name, 없으면 태그에서 :latest 만 뗀다(버전 태그는 유지).
  assert.strictEqual(llm.nameOfTag('qwen4:latest'), 'Qwen4 35B-A3B');
  assert.strictEqual(llm.nameOfTag('deepseek-r1:32b'), 'deepseek-r1:32b');
  assert.strictEqual(llm.nameOfTag('gpt-oss:20b'), 'gpt-oss 20B');
});

test('brandOfRawModel — transcript/행의 모델 문자열(형식 관대) → 브랜드 키(2026-12-12)', () => {
  // 'local:<태그>'(실행 기록) 와 태그 원문(transcript 가 남긴 것) 둘 다 받는다.
  assert.strictEqual(llm.brandOfRawModel('local:qwen4:latest'), 'qwen');
  assert.strictEqual(llm.brandOfRawModel('qwen4:latest'), 'qwen');
  assert.strictEqual(llm.brandOfRawModel("'gpt-oss:20b'"), 'openai');
  assert.strictEqual(llm.brandOfRawModel('local:phi4:latest'), 'local');   // 로컬인데 모르면 엔진 마크
  // 로컬 계열 아님 = null(claude·codex 모델 등 = 에이전트 마크가 그린다).
  assert.strictEqual(llm.brandOfRawModel('claude-sonnet-5-5'), null);
  assert.strictEqual(llm.brandOfRawModel('sonnet'), null);
  assert.strictEqual(llm.brandOfRawModel(''), null);
  assert.strictEqual(llm.brandOfRawModel(null), null);
  assert.strictEqual(llm.brandOfRawModel(undefined), null);
});

test('envFor — CPT_LOCAL_MODEL 마커(훅 자기 보고)가 싣진다', () => {
  const e = llm.envFor('gpt-oss:20b', {});
  assert.strictEqual(e.CPT_LOCAL_MODEL, 'gpt-oss:20b');
});

test('config 검증 · remove 는 확인 필수', async () => {
  await assert.rejects(llm.handle('task.llm.config', { contextLength: 1234 }), { code: 'BAD_PARAMS' });
  await assert.rejects(llm.handle('task.llm.remove', { tag: 'qwen4:latest' }), { code: 'CONFIRM_REQUIRED' });
  await assert.rejects(llm.handle('task.llm.nope', {}), { code: 'BAD_PARAMS' });
});

// ── opencode 엔진 배선(2026-12-12) — OPENCODE_CONFIG_DIR + config 파일 + --model(헤드리스만) + --standalone ──
test('launchLine — opencode: OPENCODE_CONFIG_DIR 로 띄우고 --model 은 걷어낸다(TUI 에 플래그 없음)', async () => {
  const line = await llm.launchLine('opencode', 'opencode', ['--model', "'local:qwen4:latest'"]);
  // --standalone: 배경 서비스 재사용 금지(P0 근본원인 — config 가 서버에 안 닿던 문제).
  assert.match(line, /^env OPENCODE_CONFIG_DIR='.+' CPT_LOCAL_MODEL='qwen4:latest' '.*opencode.*' --standalone$/);
  // config 파일이 모델 + baseURL(/v1) 로 써진다 — 전용 디렉토리(stateDir 아래), repo 아님.
  const cfg = JSON.parse(fs.readFileSync(path.join(llm.opencodeDir(), 'opencode.jsonc'), 'utf8'));
  assert.strictEqual(cfg.model, 'ollama/qwen4:latest');
  assert.strictEqual(cfg.providers.ollama.settings.baseURL, 'http://127.0.0.1:11435/v1');
  // 로컬이 아니면 null(줄 그대로).
  assert.strictEqual(await llm.launchLine('opencode', 'opencode', ['--model', "'sonnet'"]), null);
});

test('applySpawn — opencode 헤드리스: --model 을 ollama/<태그> 로 + OPENCODE_CONFIG_DIR', async () => {
  const r = await llm.applySpawn('opencode', ['-p', '--model', 'local:qwen4:latest'], { PATH: '/bin' });
  assert.strictEqual(r.local, true);
  assert.deepStrictEqual(r.args, ['-p', '--model', 'ollama/qwen4:latest']);
  assert.ok(r.env.OPENCODE_CONFIG_DIR);
  assert.strictEqual(r.env.PATH, '/bin');
  // run 은 private 서버 강제(--standalone) — 배경 서비스 재사용 시 config 가 안 닿는다(P0).
  const run = await llm.applySpawn('opencode', ['run', '--model', 'local:qwen4:latest'], { PATH: '/bin' });
  assert.deepStrictEqual(run.args, ['run', '--model', 'ollama/qwen4:latest', '--standalone']);
  const n = await llm.applySpawn('opencode', ['-p', '--model', 'sonnet'], { PATH: '/bin' });
  assert.strictEqual(n.local, false);   // 로컬 모델이 아니면 그대로
});

test('resolveAgent — engine 전환: 기본 claude · opencode 선택+바이너리 있으면 opencode(2026-12-12)', async () => {
  llm.configure({ findOpencodeBin: () => '/fake/opencode' });
  await llm.handle('task.llm.config', { engine: 'claude' });
  assert.deepStrictEqual(llm.resolveAgent('local', 'local:qwen4:latest'), { agent: 'claude', model: 'local:qwen4:latest' });
  await llm.handle('task.llm.config', { engine: 'opencode' });
  assert.deepStrictEqual(llm.resolveAgent('local', 'local:qwen4:latest'), { agent: 'opencode', model: 'local:qwen4:latest' });
  // 바이너리 없으면 claude 로 폴백(graceful).
  llm.configure({ findOpencodeBin: () => null });
  assert.deepStrictEqual(llm.resolveAgent('local', 'local:qwen4:latest'), { agent: 'claude', model: 'local:qwen4:latest' });
  // 상태 위생 — 기본(claude)으로 되돌리고 주입 해제.
  await llm.handle('task.llm.config', { engine: 'claude' });
  llm.configure({ findOpencodeBin: null });
});

test('task.llm.config — engine 검증(2026-12-12)', async () => {
  await assert.rejects(llm.handle('task.llm.config', { engine: 'bogus' }), { code: 'BAD_PARAMS' });
  const r = await llm.handle('task.llm.config', { engine: 'opencode' });
  assert.strictEqual(r.config.engine, 'opencode');
  await llm.handle('task.llm.config', { engine: 'claude' });   // 되돌림
});

// ── 자동 모드(P3/1d) — opencode 설정(auto·danger) + 정책 파일 + 플러그인 복사 ──
test('task.llm.config — opencode auto/danger 저장·검증(2026-12-12)', async () => {
  let r = await llm.handle('task.llm.config', { opencode: { auto: false } });
  assert.strictEqual(r.config.opencode.auto, false);
  r = await llm.handle('task.llm.config', { opencode: { danger: ['^rm\\s+-rf', 'git\\s+push'] } });
  assert.deepStrictEqual(r.config.opencode.danger, ['^rm\\s+-rf', 'git\\s+push']);
  r = await llm.handle('task.llm.config', { opencode: { danger: null } });   // null = 내장 기본값으로
  assert.strictEqual(r.config.opencode.danger, null);
  await assert.rejects(llm.handle('task.llm.config', { opencode: { danger: ['(미닫힘'] } }), { code: 'BAD_PARAMS' });   // 깨진 정규식
  await assert.rejects(llm.handle('task.llm.config', { opencode: { danger: 'rm -rf' } }), { code: 'BAD_PARAMS' });      // 배열 아님
});

test('writeOpencodeConfig — 정책 파일 + 승인 플러그인이 config 디렉토리에 쓴다(2026-12-12)', async () => {
  await llm.handle('task.llm.config', { opencode: { auto: true, danger: ['^cpt-test-danger$'] } });
  llm.writeOpencodeConfig('qwen4:latest');
  const dir = llm.opencodeDir();
  const pol = JSON.parse(fs.readFileSync(path.join(dir, 'cpt-policy.json'), 'utf8'));
  assert.strictEqual(pol.auto, true);
  assert.deepStrictEqual(pol.danger, ['^cpt-test-danger$']);
  assert.ok(pol.sock, '소켓 경로가 있어야 한다');
  assert.ok(fs.existsSync(path.join(dir, 'plugin', 'cpt-approval.js')), '플러그인이 복사돼 있어야 한다');
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8'));
  assert.strictEqual(cfg.model, 'ollama/qwen4:latest');
  // 하이라이트 다이얼로그 끄기 — ★ cli.json(TUI config)이다 opencode.jsonc 가 아니다(2026-12-12 실측:
  //  opencode.jsonc 의 알 수 없는 키는 normalize 가 버린다 — TUI 는 cli.json 의 highlights 를 게이트로 쓴다).
  const cli = JSON.parse(fs.readFileSync(path.join(dir, 'cli.json'), 'utf8'));
  assert.strictEqual(cli.highlights, false, 'TUI 릴리스 하이라이트 다이얼로그가 꺼져 있어야 한다');
  // 되돌림 — 내장 기본값(danger null)이면 정책에도 기본값이 들어간다.
  await llm.handle('task.llm.config', { opencode: { danger: null } });
  llm.writeOpencodeConfig('qwen4:latest');
  const pol2 = JSON.parse(fs.readFileSync(path.join(dir, 'cpt-policy.json'), 'utf8'));
  assert.deepStrictEqual(pol2.danger, llm.DEFAULT_DANGER);
});

test('status — config.opencode(auto·danger·dangerDefault) 노출(2026-12-12)', async () => {
  await llm.handle('task.llm.config', { opencode: { auto: true } });
  const st = await llm.handle('task.llm.status', {});
  assert.strictEqual(st.config.opencode.auto, true);
  assert.strictEqual(st.config.opencode.danger, null);
  assert.deepStrictEqual(st.config.opencode.dangerDefault, llm.DEFAULT_DANGER);
  await llm.handle('task.llm.config', { opencode: { auto: true } });   // 위 테스트가 남긴 danger 는 이미 null 로 되돌림
});

test('외부 API 연결 — 저장·모델 항목·opencode config·키 비노출', async () => {
  await llm.handle('task.llm.config', { engine: 'opencode' });
  const r = await llm.handle('task.llm.conn.set', { name: 'My Router', baseURL: 'https://api.example.com/v1/', apiKey: 'sk-secret', models: 'gpt-4o, qwen/qwen3-coder' });
  assert.strictEqual(r.connection.hasKey, true);
  assert.ok(!JSON.stringify(r).includes('sk-secret'));
  assert.strictEqual(r.connection.baseURL, 'https://api.example.com/v1');
  const st = await llm.status();
  assert.ok(!JSON.stringify(st).includes('sk-secret'));
  assert.strictEqual(st.config.connections.length, 1);
  const id = r.connection.id;
  const ents = await llm.modelEntries();
  const ext = ents.filter((e) => e.ext);
  assert.deepStrictEqual(ext.map((e) => e.id), [`local:x-${id}/gpt-4o`, `local:x-${id}/qwen/qwen3-coder`]);
  const tag = llm.tagOf(ext[0].id);
  assert.strictEqual(llm.opencodeRef(tag), `${id}/gpt-4o`);
  const dir = llm.writeOpencodeConfig(tag, 'low');
  assert.ok(dir.endsWith('opencode-low'));
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8'));
  assert.strictEqual(cfg.model, `${id}/gpt-4o`);
  assert.strictEqual(cfg.providers[id].settings.apiKey, 'sk-secret');
  assert.deepStrictEqual(cfg.providers[id].models['gpt-4o'].body, { reasoning_effort: 'low' });
  assert.ok(cfg.providers[id].models['gpt-4o'].variants.some((v) => v.id === 'off'));
  // Ollama 모델도 강도 변형을 받는다.
  const d2 = llm.writeOpencodeConfig('qwen4:latest');
  const c2 = JSON.parse(fs.readFileSync(path.join(d2, 'opencode.jsonc'), 'utf8'));
  assert.deepStrictEqual(c2.providers.ollama.models['qwen4:latest'].body, { temperature: 0.3 });
  assert.ok(c2.instructions && fs.existsSync(c2.instructions[0]));
  assert.ok(c2.providers.ollama.models['qwen4:latest'].variants.length === 4);
  // 입력 검증
  await assert.rejects(() => llm.handle('task.llm.conn.set', { name: 'x', baseURL: 'ftp://a', models: 'm' }));
  await assert.rejects(() => llm.handle('task.llm.conn.set', { name: 'x', baseURL: 'https://a.b', models: 'GPT-4O' }));
  const e = await llm.agentEntry(true);
  assert.deepStrictEqual(e.efforts, ['off', 'low', 'medium', 'high']);
  await llm.handle('task.llm.conn.remove', { id });
  assert.strictEqual((await llm.status()).config.connections.length, 0);
  await llm.handle('task.llm.config', { engine: 'claude' });
});
