// sidebar-view.mjs — 워크스페이스 목록 정렬·필터가 PC 와 앱에서 같은가.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
const items = [
  { id: 'a', name: 'beta', at: 5, live: true, online: true }, { id: 'b', name: 'Alpha', at: 9, online: true },
  { id: 'c', name: 'gamma', at: 1, attention: true, live: true, online: true }, { id: 'd', name: 'delta', online: false, unread: true },
  { id: 'e', name: 'eps', pinned: true, online: false }, { id: 'f', name: 'act', active: true, online: false },
];
const base = { sort: 'manual', hideOffline: false, hideIdle: false, unreadOnly: false, compact: false };
const views = [base, { ...base, sort: 'name' }, { ...base, sort: 'recent' }, { ...base, sort: 'activity' }, { ...base, hideOffline: true }, { ...base, hideIdle: true }, { ...base, unreadOnly: true }];
const run = (p) => {
  const f = path.join(os.tmpdir(), `sbv-${process.pid}-${path.basename(p)}.mjs`);
  fs.writeFileSync(f, `const m=await import(${JSON.stringify('file://' + path.resolve(p))});console.log(JSON.stringify({l:${JSON.stringify(views)}.map((v)=>m.viewList(${JSON.stringify(items)},v).map((x)=>x.id).join('')),n:[null,{sort:'x',compact:1},{sort:'name'}].map(m.normView),c:${JSON.stringify(views)}.map(m.activeFilters)}));`);
  try { return JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', f], { encoding: 'utf8' })); } finally { fs.unlinkSync(f); }
};
const pc = run('src/js/sidebar-view.js'), app = run('../../codingpt_app/src/workspace/home/wsView.ts');
let bad = 0;
const ok = (c, n, e) => { if (!c) bad++; console.log((c ? 'PASS ' : 'FAIL ') + n + (c ? '' : '  ' + e)); };
ok(JSON.stringify(pc) === JSON.stringify(app), 'PC = 앱', JSON.stringify([pc, app]));
ok(pc.l[0] === 'eabcdf', '직접 정렬 + 고정 위', pc.l[0]);
ok(pc.l[1] === 'efbadc', '이름', pc.l[1]);
ok(pc.l[2] === 'ebacdf', '최근', pc.l[2]);
ok(pc.l[3] === 'ecdabf', '활동: 기다림 → 미읽음 → 켜짐 → 나머지', pc.l[3]);
ok(pc.l[4] === 'abcf' && pc.l[5] === 'acf' && pc.l[6] === 'cdf', '필터(보고 있는 것은 남는다)', pc.l.slice(4).join());
process.exit(bad ? 1 : 0);
