// palette-jump.mjs — 어디든 이동의 판정(순위·섹션·최근·필터)이 PC 와 앱에서 같은가 + 규칙 자체가 맞는가.
//  앱 TS 원본을 --experimental-strip-types 로 그대로 실행해 비교한다.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
const PC = path.resolve('src/js/palette-jump.js');
const APP = path.resolve('../../codingpt_app/src/palette/jump.ts');
let pass = 0, fail = 0;
const ok = (c, n, e) => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (e ? '  ' + e : '')); } };

const NOW = 1_900_000_000_000;
const H = 3600000;
const items = [
  { key: 't1', kind: 'tab', label: '로그인 버그 수정', keywords: 'codingpt terminal Claude', host: 1, wsId: 'a', at: NOW - H },
  { key: 't2', kind: 'tab', label: '터미널', keywords: 'codingpt terminal', host: 1, wsId: 'a', at: NOW - 2 * H, current: true },
  { key: 't3', kind: 'tab', label: 'Codex', keywords: 'heyvoca', host: 2, wsId: 'b', at: NOW - 3 * H, attention: true },
  ...Array.from({ length: 9 }, (_, i) => ({ key: 'x' + i, kind: 'tab', label: 'zsh ' + i, host: 1, wsId: 'a', at: NOW - (10 + i) * H })),
  { key: 'w1', kind: 'ws', label: 'codingpt', keywords: 'other/project/codingpt main', host: 1, wsId: 'a', at: NOW - H, current: true },
  { key: 'w2', kind: 'ws', label: 'heyvoca', keywords: 'other/heyvoca dev', host: 2, wsId: 'b', at: NOW - 5 * H },
  { key: 'w3', kind: 'ws', label: 'settings-demo', keywords: 'x', host: 1, wsId: 'c' },
  { key: 'c1', kind: 'conv', label: 'WorkspaceView 정리', keywords: 'codingpt', host: 1, wsId: 'a', at: NOW - 48 * H },
  { key: 'f1', kind: 'file', label: 'workspace-view.js', keywords: 'src/js', host: 1, wsId: 'a' },
  { key: 'h1', kind: 'host', label: 'MacBook Pro', host: 1 },
  { key: 'b1', kind: 'bot', label: '리뷰 봇', host: 1 },
  { key: 'k1', kind: 'cmd', label: '설정 열기', keywords: 'settings app.settings' },
  { key: 'k2', kind: 'cmd', label: '오른쪽으로 나누기', keywords: 'pane pane.splitRight' },
  { key: 'i1', kind: 'issue', label: '로그인 화면 개선', keywords: 'CPT-12 codingpt', host: 1, wsId: 'a' },
];
const TERMS = ['', 'codingpt', '로그인', 'zsh', 'heyvoca codex', '설정', '설정 열기', 'mac', 'wsv', 'workspaceview', 'cpt-12', '봇', 'zzzz', 'z', '  로그인   수정 ', 'CODEX'];
const FILTERS = [null, { hosts: ['1'], wsIds: [] }, { hosts: [], wsIds: ['b'] }, { hosts: ['1'], wsIds: ['b'] }];
const body = `
 const items=${JSON.stringify(items)}, NOW=${NOW};
 const ids=(ss)=>ss.map((s)=>[s.id,s.hidden,s.items.map((x)=>x.key)]);
 const out={
  q:${JSON.stringify(TERMS)}.map((t)=>ids(m.querySections(items,t,NOW,{}))),
  more:ids(m.querySections(items,'zsh',NOW,{tab:20})),
  recent:ids(m.recentSections(items,{})), recentMore:ids(m.recentSections(items,{tabs:20})),
  recentNoTabs:ids(m.recentSections(items.filter((x)=>x.kind!=='tab'),{})),
  f:${JSON.stringify(FILTERS)}.map((f)=>items.filter((x)=>m.passFilter(x,f)).map((x)=>x.key)),
  tog:[m.toggleFilter(null,'hosts',2),m.toggleFilter({hosts:['2'],wsIds:['a']},'hosts',2),m.filterCount({hosts:['2'],wsIds:['a']})],
  age:[0,NOW,NOW-59000,NOW-3*60000,NOW-5*H,NOW-47*H,NOW-49*H].map((a)=>m.ageToken(a,NOW)),
  marks:[m.marks('로그인 버그','그 로그'),m.marks('AbcAbc','abc'),m.marks('x','')],
  cls:[['codingpt','codingpt'],['codingpt-app','codingpt'],['my codingpt','codingpt'],['codingpt','cod'],['my-codingpt','cod'],['xcodingpt','cod'],['WorkspaceView','wsv'],['abc','zz'],['aXXXXbXXXXc','abc']].map(([a,b])=>m.tokenClass(a,b)),
  url:['https://github.com/a/b/issues/3','https://github.com/a/b/pull/3','https://linear.app/x/issue/ABC-1/t','https://x.atlassian.net/browse/A-1','https://github.com/a/b','hello'].map(m.isTaskUrl),
  visit:m.noteVisit({a:1,b:2,c:3},'d',4,3),
 };
 console.log(JSON.stringify(out));`;
function probe(p) {
  const f = path.join(os.tmpdir(), `jump-${process.pid}-${path.basename(p)}.mjs`);
  fs.writeFileSync(f, `const m = await import(${JSON.stringify('file://' + p)});${body.replace(/\bH\b/g, '3600000')}`);
  try { return JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', f], { encoding: 'utf8' })); } finally { fs.unlinkSync(f); }
}
const pc = probe(PC); const app = probe(APP);
for (const k of Object.keys(pc)) ok(JSON.stringify(pc[k]) === JSON.stringify(app[k]), `PC = 앱: ${k}`, JSON.stringify(pc[k]) + ' vs ' + JSON.stringify(app[k]));
const at = (t) => Object.fromEntries(pc.q[TERMS.indexOf(t)].map((s) => [s[0], s[2]]));
const order = (t) => pc.q[TERMS.indexOf(t)].map((s) => s[0]);
ok(JSON.stringify(pc.cls) === JSON.stringify([6, 5, 5, 4, 3, 2, 1, 0, 0]), '낱말 정도 6~0', JSON.stringify(pc.cls));
ok(pc.recent[0][2][0] === 't3' && !pc.recent[0][2].includes('t2'), '최근: 사람을 기다리는 탭이 맨 위, 지금 탭은 뺀다', JSON.stringify(pc.recent));
ok(pc.recent[0][2].length === 6 && pc.recent[1][2].length === 2 && !pc.recent[1][2].includes('w1'), '최근: 탭 6 · 지금 워크스페이스 제외');
ok(pc.recentMore[0][1] === 0, '최근 더 보기');
ok(order('codingpt')[0] === 'ws' && at('codingpt').ws[0] === 'w1', '이름이 정확히 맞은 워크스페이스가 앞');
ok(at('zsh').tab.length === 8 && pc.q[TERMS.indexOf('zsh')][0][1] === 1, '한 종류만 맞으면 8줄 + 더 보기');
ok(at('heyvoca codex').tab[0] === 't3', '낱말이 이름·보조어에 나뉘어 맞아도 찾는다');
ok(order('설정 열기')[0] === 'cmd', '명령이 더 잘 맞으면 명령이 앞');
ok(at('로그인').tab[0] === 't1' && at('로그인').issue[0] === 'i1', '탭과 이슈를 함께 찾는다');
ok(at('cpt-12').issue[0] === 'i1', '이슈 번호로 찾는다');
ok(pc.q[TERMS.indexOf('zzzz')].length === 0, '안 맞으면 빈 목록');
ok(pc.f[1].includes('k1') && !pc.f[1].includes('t3') && pc.f[2].join() === 't3,w2,k1,k2', '필터: 명령은 남고 다른 PC·워크스페이스는 빠진다', pc.f[2].join());
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
