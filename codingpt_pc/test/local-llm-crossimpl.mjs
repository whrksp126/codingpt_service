// local-llm-crossimpl — 로컬 AI 화면 판정(PC local-llm-model.js ↔ 앱 localLlmModel.ts)이 같은 답을 내는지.
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const pc = await import(path.resolve('src/js/local-llm-model.js'));
const APP = path.resolve('../../codingpt_app/src/workspace/manage/localLlmModel.ts');
const cases = {
  fmtGB: [[36], [7.2], [0.52], [null], ['x']],
  pullPct: [[null], [{ total: 0, completed: 0 }], [{ total: 200, completed: 50 }], [{ total: 10, completed: 12 }]],
  ctxLabel: [[65536], [32768], [512], [0]],
  activePulls: [[{ pulls: [{ done: true }, { done: false, tag: 'a' }] }], [null]],
  modelLabel: [['qwen4:latest', [{ tag: 'qwen4:latest', name: 'Qwen4 35B-A3B' }]], ['gpt-oss:20b', []], ['x:latest', null]],
  localModelsOf: [[{ models: [{ id: 'opus' }, { id: 'local:qwen4:latest' }] }], [null]],
  // 표시 브랜드(2026-12-11) — 모델 회사 로고 표 + brandOf 사다리(와이어 brand 우선 → 태그 역산 → local).
  brandKeyOfTag: [['qwen4:latest'], ['gpt-oss:20b'], ['Llama3.1:70b'], ['Mistral-Large'], ['deepseek-r1:32b'], [''], ['x:latest'], [null]],
  brandOf: [['claude', 'local:qwen4:latest', undefined], ['claude', null, 'qwen'], ['codex', null, null],
    ['claude', "local:foo:latest", null], ['claude', 'opus', undefined], [null, 'local:gpt-oss:20b', '']],
  localModelShort: [['local:qwen4:latest'], ["'local:gpt-oss:20b'"], ['x:latest'], [null]],
};
const eng = [{ engine: { installed: false } }, { engine: { installed: true, version: '0.40.21', running: false } }, { engine: { installed: true, version: '0.40.21', running: true, managed: true } }, { engine: { installed: true, running: true, managed: false } }];
const tmp = path.join(process.env.TMPDIR || '/tmp', `llmprobe-${process.pid}.mjs`);
fs.writeFileSync(tmp, `const m = await import(${JSON.stringify('file://' + APP)}); const c = ${JSON.stringify(cases)}; const out = {};
for (const [f, list] of Object.entries(c)) out[f] = list.map((a) => m[f](...a));
out.engineLine = ${JSON.stringify(eng)}.map((r) => m.engineLine(r, (s) => '[' + s + ']')); out.FIT = m.FIT_TEXT; console.log(JSON.stringify(out));`);
let app;
try { app = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', tmp], { encoding: 'utf8' })); } finally { fs.unlinkSync(tmp); }
let fail = 0;
for (const [f, list] of Object.entries(cases)) {
  const mine = JSON.stringify(list.map((a) => pc[f](...a)));
  if (mine !== JSON.stringify(app[f])) { fail++; console.log('FAIL', f, mine, JSON.stringify(app[f])); } else console.log('PASS', f);
}
const el = JSON.stringify(eng.map((r) => pc.engineLine(r, (s) => '[' + s + ']')));
if (el !== JSON.stringify(app.engineLine)) { fail++; console.log('FAIL engineLine', el, JSON.stringify(app.engineLine)); } else console.log('PASS engineLine');
if (JSON.stringify(pc.FIT_TEXT) !== JSON.stringify(app.FIT)) { fail++; console.log('FAIL FIT_TEXT'); } else console.log('PASS FIT_TEXT');
if (fail) { console.log(`NOT CONFORMANT — fail ${fail}`); process.exit(1); }
console.log('CONFORMANT');
