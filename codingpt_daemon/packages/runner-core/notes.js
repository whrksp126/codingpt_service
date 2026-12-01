'use strict';
/**
 * notes — 작업공간 메모(묶음 H #18)와 스킬 목록(#36). 능력 notes.v1 — 구 데몬에는 없다(화면이 입구를 감춘다).
 *
 *  메모: 정본은 이 PC 의 ~/.codingpt/ws-notes.json(0600). 작업공간 = 홈 기준 폴더. 폰과 PC 가 같은 것을 본다.
 *   에이전트는 `cpt note` 로 읽고 더할 수 있다(자기 작업공간만). 지운 것은 응답으로 돌려준다(되돌리기).
 *  스킬: 설치된 SKILL.md 를 찾아 보여 준다. 실행하지 않는다. 지우기 = ~/.codingpt/skill-trash 로 옮기기(30일).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const runtime = require('./runtime');
const coded = (code, message) => Object.assign(new Error(message), { code });
const TEXT_MAX = 4000; const NOTES_MAX = 200; const WS_MAX = 500;
const file = () => path.join(runtime.stateDir(), 'ws-notes.json');
function readJson(f, d) { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && typeof j === 'object' ? j : d; } catch (_) { return d; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); }
const home = () => os.homedir();
/** 작업공간 열쇠 = 홈 기준 상대 폴더(홈 밖이면 절대경로). 파일은 열지 않는다. */
function keyOf(cwd) {
  if (typeof cwd !== 'string' || cwd.includes('\0') || cwd.length > 1024) throw coded('BAD_PARAMS', 'cwd 가 올바르지 않습니다');
  const abs = path.resolve(home(), cwd.replace(/^~\/?/, ''));
  const rel = path.relative(home(), abs);
  return rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel;
}
function load() { const j = readJson(file(), {}); return { v: 1, ws: j.ws && typeof j.ws === 'object' ? j.ws : {} }; }
const cleanText = (s) => String(s == null ? '' : s).replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, TEXT_MAX);
const listOf = (db, k) => (Array.isArray(db.ws[k]) ? db.ws[k] : []);
function list(p) { const db = load(); return { items: listOf(db, keyOf(p.cwd)) }; }
function save(p) {
  const k = keyOf(p.cwd); const db = load(); const items = listOf(db, k).slice();
  const n = p.note && typeof p.note === 'object' ? p.note : {};
  const now = Date.now();
  const i = n.id ? items.findIndex((x) => x.id === n.id) : -1;
  if (n.id && i < 0 && n.restore !== true) throw coded('NOTE_GONE', '지워진 메모입니다');
  const text = n.text === undefined && i >= 0 ? items[i].text : cleanText(n.text);
  if (!text) throw coded('BAD_PARAMS', '메모를 적어 주세요');
  if (i >= 0) items[i] = { ...items[i], text, done: n.done === undefined ? items[i].done : n.done === true, updatedAt: now };
  else {
    if (items.length >= NOTES_MAX) throw coded('NOTE_LIMIT', `메모는 ${NOTES_MAX}개까지입니다`);
    if (!db.ws[k] && Object.keys(db.ws).length >= WS_MAX) throw coded('NOTE_LIMIT', '메모가 있는 작업공간이 너무 많습니다');
    const id = n.restore === true && /^[a-f0-9]{12}$/.test(String(n.id || '')) ? n.id : crypto.randomBytes(6).toString('hex');
    items.push({ id, text, done: n.done === true, by: n.by === 'agent' ? 'agent' : 'user', createdAt: Number(n.createdAt) > 0 && n.restore ? Number(n.createdAt) : now, updatedAt: now });
  }
  db.ws[k] = items; writeJson(file(), db);
  return { items, note: i >= 0 ? items[i] : items[items.length - 1] };
}
function remove(p) {
  const ids = new Set((Array.isArray(p.ids) ? p.ids : []).map(String));
  if (!ids.size) throw coded('BAD_PARAMS', '지울 메모가 없습니다');
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const k = keyOf(p.cwd); const db = load(); const cur = listOf(db, k);
  const left = cur.filter((x) => !ids.has(x.id));
  if (left.length) db.ws[k] = left; else delete db.ws[k];
  writeJson(file(), db);
  return { items: left, removed: cur.filter((x) => ids.has(x.id)) };
}

// ── 스킬 ─────────────────────────────────────────────────────────────────────
const OURS = new Set(['cpt-cli', 'orch']);
function roots(cwd) {
  const h = home(); const out = [];
  for (const [agent, d] of [['claude', '.claude/skills'], ['codex', '.codex/skills'], ['gemini', '.gemini/skills'], ['shared', '.agents/skills']]) out.push({ scope: 'user', agent, dir: path.join(h, d) });
  if (cwd) {
    const abs = path.resolve(h, String(cwd).replace(/^~\/?/, ''));
    if (abs !== h) for (const [agent, d] of [['claude', '.claude/skills'], ['shared', '.agents/skills']]) out.push({ scope: 'project', agent, dir: path.join(abs, d) });
  }
  return out;
}
/** SKILL.md 머리말(--- name/description ---). 값은 글로만 쓴다. */
function frontmatter(s) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(s); const o = {};
  if (!m) return o;
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) { key = kv[1]; o[key] = /^[>|][+-]?$/.test(kv[2].trim()) ? '' : kv[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2'); } else if (key && /^\s+\S/.test(line)) o[key] = (o[key] ? o[key] + ' ' : '') + line.trim();
  }
  return o;
}
function readHead(f, max) { const fd = fs.openSync(f, 'r'); try { const b = Buffer.alloc(max); return b.toString('utf8', 0, fs.readSync(fd, b, 0, max, 0)); } finally { fs.closeSync(fd); } }
function scan(cwd) {
  const out = [];
  for (const r of roots(cwd)) {
    let names = [];
    try { names = fs.readdirSync(r.dir).slice(0, 300); } catch (_) { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const dir = path.join(r.dir, name); const f = path.join(dir, 'SKILL.md');
      try {
        const lst = fs.lstatSync(dir); const st = fs.statSync(f);
        if (!st.isFile()) continue;
        const fm = frontmatter(readHead(f, 16384));
        const link = lst.isSymbolicLink();
        let files = 0;
        try { files = fs.readdirSync(dir).length; } catch (_) { /* noop */ }
        out.push({ id: Buffer.from(`${r.scope}|${r.agent}|${name}`).toString('base64url'), name: String(fm.name || name).slice(0, 100), folder: name, description: String(fm.description || '').slice(0, 1200), scope: r.scope, agent: r.agent,
          path: dir.startsWith(home() + path.sep) ? '~/' + path.relative(home(), dir) : dir, link, ours: OURS.has(name) && r.scope === 'user', files, updatedAt: Math.round(st.mtimeMs), bytes: st.size });
      } catch (_) { /* SKILL.md 가 없거나 못 읽는 폴더 */ }
    }
  }
  return out;
}
function skillOf(p) { const x = scan(p.cwd).find((s) => s.id === p.id); if (!x) throw coded('SKILL_GONE', '스킬을 찾을 수 없습니다'); return x; }
const absSkill = (p, x) => path.join(roots(p.cwd).find((r) => r.scope === x.scope && r.agent === x.agent).dir, x.folder);
function skillList(p) { return { items: scan(p.cwd) }; }
function skillGet(p) { const x = skillOf(p); return { skill: x, text: readHead(path.join(absSkill(p, x), 'SKILL.md'), 256 * 1024) }; }
function skillRemove(p) {
  const x = skillOf(p);
  if (x.ours) throw coded('SKILL_OURS', 'CodingPT 가 쓰는 스킬입니다 — 설정 > 에이전트의 연결을 끄면 없어집니다');
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const src = absSkill(p, x);
  // 심볼릭 링크는 링크만 없앤다(가리키는 폴더는 남의 것).
  if (x.link) { fs.unlinkSync(src); return { ok: true, linkOnly: true, trash: null }; }
  const trashRoot = path.join(runtime.stateDir(), 'skill-trash');
  fs.mkdirSync(trashRoot, { recursive: true, mode: 0o700 });
  try { for (const n of fs.readdirSync(trashRoot)) { const d = path.join(trashRoot, n); if (Date.now() - fs.statSync(d).mtimeMs > 30 * 864e5) fs.rmSync(d, { recursive: true, force: true }); } } catch (_) { /* 청소는 부가 */ }
  const dst = path.join(trashRoot, `${Date.now()}-${x.scope}-${x.agent}-${x.folder}`);
  try { fs.renameSync(src, dst); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(src, dst, { recursive: true }); fs.rmSync(src, { recursive: true, force: true });   // 사본이 다 된 뒤에만 지운다
  }
  try { fs.utimesSync(dst, new Date(), new Date()); } catch (_) { /* noop */ }
  return { ok: true, linkOnly: false, trash: '~/' + path.relative(home(), dst) };
}

const HANDLERS = { 'task.notes.list': list, 'task.notes.save': save, 'task.notes.remove': remove, 'task.skill.list': skillList, 'task.skill.get': skillGet, 'task.skill.remove': skillRemove };
const owns = (m) => /^task\.(notes|skill)\./.test(m);
async function handle(method, params) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { owns, handle, HANDLERS, frontmatter, keyOf };
