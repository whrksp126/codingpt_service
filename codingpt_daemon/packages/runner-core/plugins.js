/**
 * plugins — Orca 공개 카탈로그의 플러그인(묶음 G-10). 설계·보안 = docs/plugin-design.md.
 *  데몬은 플러그인 파일을 **실행하지 않는다**(require/eval 없음) — 내려받아 검사하고, 허락받은 것의 데이터를 화면에 내줄 뿐이다.
 *  설치는 카탈로그에 있고 해시가 맞는 것만. 쓸 때마다 무결성을 다시 본다.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { execFile } = require('child_process');
const runtime = require('./runtime');

const coded = (code, message) => Object.assign(new Error(message), { code });
const ENGINE = '1.4.248';            // 맞춘 Orca 기준 버전
const CATALOG_URL = 'https://raw.githubusercontent.com/stablyai/orca-plugins/main/orca-catalog.json';
const REPO = 'https://github.com/stablyai/orca-plugins.git';
const MAX_FILES = 2000, MAX_BYTES = 50 * 1024 * 1024, MAX_DEPTH = 12, CHUNK = 512 * 1024, STORE_MAX = 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9-]{0,63}\.[a-z0-9][a-z0-9-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const DATA_KINDS = ['themes', 'terminalThemes', 'iconThemes', 'syntaxes'];
const UI_KINDS = ['customEditors', 'panels', 'newFiles'];
const BLOCKED = new Set();           // 문제가 알려진 플러그인 id — 새로 켜지지 않는다
const root = () => path.join(runtime.stateDir ? runtime.stateDir() : path.join(os.homedir(), '.codingpt'), 'plugins');
let deps = {
  fetchCatalog: () => httpGet(CATALOG_URL, 8 * 1024 * 1024),
  fetchTree: gitFetchTree,
};
const configure = (d) => { deps = { ...deps, ...d }; };

// ── 저장 ──
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return d; } }
function writeJson(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); fs.renameSync(t, f); }
const stateFile = () => path.join(root(), 'state.json');
const state = () => { const s = readJson(stateFile(), null); return s && typeof s === 'object' && s.plugins ? s : { v: 1, plugins: {} }; };
const save = (s) => writeJson(stateFile(), s);
function audit(op, id, more) {
  try {
    const f = path.join(root(), 'audit.log'); fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
    try { if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.1'); } catch (_) { /* 처음 */ }
    fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), op, id, ...more }) + '\n', { mode: 0o600 });
  } catch (_) { /* 기록 실패가 동작을 막지 않는다 */ }
}
const dirOf = (id, hash) => path.join(root(), 'installed', id, hash);
let queue = Promise.resolve();
/** 설치·켜기·지우기는 한 번에 하나. */
function serial(fn) { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; }

// ── 내려받기 ──
function httpGet(url, max) {
  return new Promise((res, rej) => {
    const r = https.get(url, { headers: { 'User-Agent': 'plugin-catalog-client' }, timeout: 20000 }, (m) => {
      if (m.statusCode !== 200) { m.resume(); rej(coded('PLUGIN_NETWORK', 'HTTP ' + m.statusCode)); return; }
      const b = []; let n = 0;
      m.on('data', (c) => { n += c.length; if (n > max) { r.destroy(coded('PLUGIN_TOO_LARGE', '너무 큽니다')); return; } b.push(c); });
      m.on('end', () => res(Buffer.concat(b).toString('utf8')));
      m.on('error', rej);
    });
    r.on('timeout', () => r.destroy(coded('PLUGIN_NETWORK', '시간 초과')));
    r.on('error', (e) => rej(e.code && /^PLUGIN_/.test(e.code) ? e : coded('PLUGIN_NETWORK', e.message)));
  });
}
function git(cwd, args, timeout = 120000) {
  const NULL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const hard = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', `core.hooksPath=${NULL}`, '-c', 'credential.helper=', '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.required=false'];
  const env = { PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL, GIT_ASKPASS: '', ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}), ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } : {}) };
  return new Promise((res, rej) => execFile('git', [...hard, ...args], { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (e, out) => (e ? rej(coded('PLUGIN_NETWORK', String(e.message).split('\n')[0].slice(0, 200))) : res(out))));
}
/** 정해진 커밋의 폴더 하나를 stage 로. 일반 파일만. */
async function gitFetchTree({ commit, sub, stage }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cpt-plugin-'));
  try {
    await git(work, ['init', '-q', '.']);
    await git(work, ['remote', 'add', 'origin', REPO]);
    fs.mkdirSync(path.join(work, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(work, '.git', 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
    await git(work, ['fetch', '-q', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', commit]);
    const ls = await git(work, ['ls-tree', '-r', '-z', commit, '--', sub]);
    const files = ls.split('\0').filter(Boolean).map((l) => { const m = l.match(/^(\d{6}) (\w+) [0-9a-f]+\t([\s\S]+)$/); return m ? { mode: m[1], type: m[2], path: m[3] } : null; });
    if (!files.length || files.length > MAX_FILES) throw coded('PLUGIN_INVALID', '파일 수가 맞지 않습니다');
    for (const f of files) { if (!f || f.type !== 'blob' || !/^100(644|755)$/.test(f.mode)) throw coded('PLUGIN_INVALID', '링크·하위 모듈이 들어 있습니다'); checkRel(f.path.slice(sub.length + 1)); }
    await git(work, ['checkout', '-q', commit, '--', sub]);
    let total = 0;
    for (const f of files) {
      const src = path.join(work, f.path); const st = fs.lstatSync(src);
      if (!st.isFile()) throw coded('PLUGIN_INVALID', '일반 파일이 아닙니다');
      total += st.size; if (total > MAX_BYTES) throw coded('PLUGIN_TOO_LARGE', '너무 큽니다');
      const dst = path.join(stage, f.path.slice(sub.length + 1));
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 }); fs.writeFileSync(dst, fs.readFileSync(src), { mode: 0o600 });
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}
/** 플러그인 안 상대 경로 — 벗어나거나 이상한 이름이면 거절. */
function checkRel(rel) {
  const s = String(rel || ''); const seg = s.split('/');
  if (!s || s.length > 512 || s.includes('\\') || s.includes('\0') || seg.length > MAX_DEPTH) throw coded('PLUGIN_INVALID', '경로가 이상합니다');
  for (const x of seg) if (!x || x === '.' || x === '..' || /[<>:"|?*\u0000-\u001f]/.test(x) || /[. ]$/.test(x) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x)) throw coded('PLUGIN_INVALID', '경로가 이상합니다: ' + x);
  return s;
}
/** Orca 와 같은 트리 해시(orca-plugin-tree-v1) — 카탈로그의 contentHash 와 견준다. 파일마다의 sha256 도 같이. */
function hashTree(dir) {
  const files = []; let total = 0, entries = 0;
  const walk = (d) => {
    const list = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of list) {
      if (d === dir && e.name === '.git') continue;
      const full = path.join(d, e.name); const st = fs.lstatSync(full);
      if (++entries > MAX_FILES) throw coded('PLUGIN_INVALID', '파일이 너무 많습니다');
      if (st.isSymbolicLink()) throw coded('PLUGIN_INVALID', '링크가 들어 있습니다');
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) { total += st.size; if (total > MAX_BYTES) throw coded('PLUGIN_TOO_LARGE', '너무 큽니다'); files.push(full); } else throw coded('PLUGIN_INVALID', '일반 파일이 아닙니다');
    }
  };
  walk(dir);
  const h = crypto.createHash('sha256'); h.update('orca-plugin-tree-v1\0');
  const len = (n) => { const b = Buffer.allocUnsafe(8); b.writeBigUInt64BE(BigInt(n)); h.update(b); };
  const digests = {};
  for (const f of files) {
    const rel = path.relative(dir, f).replaceAll('\\', '/'); const buf = fs.readFileSync(f);
    len(Buffer.byteLength(rel, 'utf8')); h.update(rel, 'utf8'); len(buf.length); h.update(buf);
    digests[rel] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  return { hash: h.digest('hex'), files: files.length, bytes: total, digests };
}

// ── 카탈로그 ──
const cmpVer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
async function catalog(refresh) {
  const f = path.join(root(), 'catalog.json'); const c = readJson(f, null);
  if (c && !refresh && Date.now() - c.at < 3600000) return c;
  let raw;
  try { raw = JSON.parse(await deps.fetchCatalog()); } catch (e) { if (c) return { ...c, stale: true }; throw coded(e.code || 'PLUGIN_NETWORK', '목록을 받지 못했습니다'); }
  const plugins = [];
  for (const p of Array.isArray(raw && raw.plugins) ? raw.plugins.slice(0, 500) : []) {
    const src = p && p.source;
    if (!p || !ID.test(p.id || '') || !src || src.kind !== 'git' || src.url !== REPO) continue;
    let sub; try { sub = checkRel(src.path); } catch (_) { continue; }
    const rel = (Array.isArray(p.releases) ? p.releases : []).filter((r) => r && HASH.test(r.contentHash || '') && /^[0-9a-f]{40}$/.test(r.commit || '') && /^\d+\.\d+\.\d+/.test(r.version || '')).sort((a, b) => cmpVer(b.version, a.version));
    const r = rel.find((x) => cmpVer(x.minimumOrca || '0.0.0', ENGINE) <= 0) || rel[0];
    if (!r) continue;
    plugins.push({ id: p.id, sub, description: String(p.description || '').slice(0, 400), categories: (p.categories || []).filter((x) => typeof x === 'string').slice(0, 8), version: r.version, commit: r.commit, hash: r.contentHash, execution: String(r.execution || ''), min: String(r.minimumOrca || ''),
      name: String(r.name || p.id).slice(0, 80), license: String(r.license || '').slice(0, 60), contributes: (r.contributes || []).slice(0, 40).map((x) => ({ kind: String(x.kind || ''), name: String(x.name || '').slice(0, 80), detail: String(x.detail || '').slice(0, 200) })),
      preview: (r.themePreview || []).slice(0, 4).map((t) => ({ label: String(t.label || '').slice(0, 60), base: t.base === 'light' ? 'light' : 'dark', background: hex(t.background), foreground: hex(t.foreground), accent: hex(t.accent), surface: hex(t.surface) })) });
  }
  const out = { at: Date.now(), plugins };
  writeJson(f, out);
  return out;
}
const hex = (v) => (typeof v === 'string' && /^#[0-9a-f]{3}([0-9a-f]{3}([0-9a-f]{2})?)?$/i.test(v) ? v.toLowerCase() : null);
/** 지원 판정 — { ok, reason }. isolated·worker·VM 은 안 된다(설계 §1). */
function supportOf(p) {
  if (BLOCKED.has(p.id)) return { ok: false, reason: 'blocked' };
  if (cmpVer(p.min || '0.0.0', ENGINE) > 0) return { ok: false, reason: 'engine' };
  if (p.execution === 'trusted-worker') return { ok: false, reason: 'worker' };
  const kinds = [...new Set(p.contributes.map((c) => c.kind))];
  if (kinds.includes('vmRecipes')) return { ok: false, reason: 'vm' };
  if (p.execution === 'sandboxed-ui' && ['stablyai.orca-excalidraw', 'stablyai.orca-sqlite-browser'].includes(p.id)) return { ok: false, reason: 'isolated' };
  if (!kinds.some((k) => DATA_KINDS.includes(k) || UI_KINDS.includes(k))) return { ok: false, reason: 'kinds' };
  return { ok: true, skipped: kinds.filter((k) => !DATA_KINDS.includes(k) && !UI_KINDS.includes(k)) };
}

// ── 매니페스트 ──
function readManifest(dir, id) {
  const f = path.join(dir, 'orca-plugin.json'); const st = fs.lstatSync(f);
  if (!st.isFile() || st.size > 256 * 1024) throw coded('PLUGIN_INVALID', '매니페스트가 이상합니다');
  let m; try { m = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { throw coded('PLUGIN_INVALID', '매니페스트를 읽을 수 없습니다'); }
  if (!m || m.manifestVersion !== 2 || `${m.publisher}.${m.id}` !== id) throw coded('PLUGIN_INVALID', '매니페스트가 목록과 다릅니다');
  if (m.execution === 'trusted-worker' || m.main || m.worker) throw coded('PLUGIN_UNSUPPORTED', '코드를 실행하는 플러그인은 지원하지 않습니다');
  const min = String((m.engines && m.engines.orca) || '').match(/>=\s*(\d+\.\d+\.\d+)/);
  if (min && cmpVer(min[1], ENGINE) > 0) throw coded('PLUGIN_UNSUPPORTED', '더 새로운 버전이 필요합니다');
  const c = m.contributes && typeof m.contributes === 'object' ? m.contributes : {};
  const list = (k, max) => (Array.isArray(c[k]) ? c[k].slice(0, max) : []).filter((x) => x && typeof x === 'object');
  const str = (v, n = 80) => String(v == null ? '' : v).slice(0, n);
  const rel = (v) => { const s = checkRel(v); if (!fs.existsSync(path.join(dir, s))) throw coded('PLUGIN_INVALID', '파일이 없습니다: ' + s); return s; };
  const ext = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x.length < 40 && /^\.[\w.+-]+$/.test(x)).slice(0, 60);
  const out = {
    id, name: str(m.name), version: str(m.version, 20), execution: m.execution === 'sandboxed-ui' ? 'sandboxed-ui' : 'data', license: str(m.license, 60), repository: /^https:\/\//.test(m.repository || '') ? str(m.repository, 300) : '', description: str(m.description, 400),
    capabilities: (Array.isArray(m.capabilities) ? m.capabilities : []).map((x) => str(x && x.kind, 60)).filter(Boolean).slice(0, 20),
    themes: list('themes', 16).map((x) => ({ id: str(x.id), title: str(x.title), path: rel(x.path) })),
    terminalThemes: list('terminalThemes', 16).map((x) => ({ id: str(x.id), title: str(x.title), path: rel(x.path) })),
    iconThemes: list('iconThemes', 8).map((x) => ({ id: str(x.id), title: str(x.title), path: rel(x.path) })),
    syntaxes: list('syntaxes', 16).map((x) => ({ id: str(x.id), title: str(x.title), scope: str(x.scopeName), path: rel(x.path), configuration: x.configuration ? rel(x.configuration) : null, extensions: ext(x.extensions), filenames: (Array.isArray(x.filenames) ? x.filenames : []).filter((v) => typeof v === 'string' && v.length < 80 && !/[\\/]/.test(v)).slice(0, 40) })),
    editors: [], panels: [], newFiles: [], skipped: [],
  };
  if (out.execution === 'sandboxed-ui') {
    for (const x of list('customEditors', 8)) {
      if (x.frame === 'isolated') { out.skipped.push('customEditors:isolated'); continue; }
      if (!/\.html?$/i.test(x.entry || '')) { out.skipped.push('customEditors'); continue; }
      out.editors.push({ id: str(x.id), title: str(x.title), entry: rel(x.entry), extensions: ext(x.extensions), bytes: x.contentKind === 'bytes', readOnly: x.readOnly === true || /docx/.test(id), priority: x.priority === 'option' ? 'option' : 'default' });
    }
    for (const x of list('panels', 8)) { if (x.frame === 'isolated' || x.ui === 'components' || !/\.html?$/i.test(x.entry || '')) { out.skipped.push('panels'); continue; } out.panels.push({ id: str(x.id), title: str(x.title), entry: rel(x.entry) }); }
    if (out.editors.length) for (const x of list('newFiles', 8)) out.newFiles.push({ id: str(x.id), title: str(x.title), extension: ext([x.extension])[0] || '', template: rel(x.template) });
  }
  for (const k of Object.keys(c)) if (!DATA_KINDS.includes(k) && !UI_KINDS.includes(k) && c[k]) out.skipped.push(k);
  if (![out.themes, out.terminalThemes, out.iconThemes, out.syntaxes, out.editors, out.panels].some((a) => a.length)) throw coded('PLUGIN_UNSUPPORTED', '쓸 수 있는 것이 없습니다');
  return out;
}
/** 사람에게 보여 줄 "할 수 있는 일" — 화면이 문구로 바꾼다. */
function grantsOf(m) {
  const g = [];
  if (m.themes.length || m.terminalThemes.length) g.push({ k: 'colors', n: m.themes.length + m.terminalThemes.length });
  if (m.iconThemes.length) g.push({ k: 'icons', n: m.iconThemes.length });
  if (m.syntaxes.length) g.push({ k: 'syntax', list: m.syntaxes.flatMap((s) => [...s.extensions, ...s.filenames]).slice(0, 40) });
  if (m.editors.length) g.push({ k: 'editor', list: m.editors.flatMap((e) => e.extensions), write: m.editors.some((e) => !e.readOnly) });
  if (m.panels.length) g.push({ k: 'panel', list: m.panels.map((p) => p.title) });
  if (m.capabilities.includes('storage:own')) g.push({ k: 'storage' });
  const other = m.capabilities.filter((c) => c !== 'storage:own');
  if (other.length) g.push({ k: 'denied', list: other });
  return g;
}

// ── 무결성 ──
const checked = new Map();   // dir → { at, ok, digests, manifest }
function verify(id, hash, fresh) {
  const dir = dirOf(id, hash); const c = checked.get(dir);
  if (c && !fresh && Date.now() - c.at < 600000) return c;
  let r;
  try { const h = hashTree(dir); r = { at: Date.now(), ok: h.hash === hash, digests: h.digests, manifest: h.hash === hash ? readManifest(dir, id) : null }; } catch (e) { r = { at: Date.now(), ok: false, error: e.code || String(e.message), digests: {}, manifest: null }; }
  checked.set(dir, r);
  if (!r.ok) {
    const s = state(); const p = s.plugins[id];
    if (p && p.hash === hash && (p.enabled || !p.integrity)) { p.enabled = false; p.integrity = r.error || 'changed'; save(s); audit('integrity-fail', id, { hash }); }
  }
  return r;
}
function need(id) {
  if (!ID.test(id || '')) throw coded('BAD_PARAMS', '플러그인 이름이 이상합니다');
  const p = state().plugins[id];
  if (!p) throw coded('PLUGIN_NOT_FOUND', '설치되지 않았습니다');
  return p;
}
function live(id) {
  const p = need(id);
  if (!p.enabled || BLOCKED.has(id)) throw coded('PLUGIN_DISABLED', '꺼져 있습니다');
  const v = verify(id, p.hash);
  if (!v.ok) throw coded('PLUGIN_INTEGRITY', '파일이 바뀌어 껐습니다');
  return { p, v, dir: dirOf(id, p.hash) };
}
function readIn(x, rel, max) {
  const s = checkRel(rel); const want = x.v.digests[s];
  if (!want) throw coded('PLUGIN_INVALID', '파일이 없습니다');
  const buf = fs.readFileSync(path.join(x.dir, s));
  if (buf.length > max) throw coded('PLUGIN_TOO_LARGE', '너무 큽니다');
  if (crypto.createHash('sha256').update(buf).digest('hex') !== want) { verify(x.id || '', x.p.hash, true); throw coded('PLUGIN_INTEGRITY', '파일이 바뀌었습니다'); }
  return buf;
}
const TOKEN = /^--[a-z0-9-]{1,48}$/;
function themeData(j) {
  const tokens = {};
  for (const [k, v] of Object.entries(j && j.tokens && typeof j.tokens === 'object' ? j.tokens : {}).slice(0, 120)) if (TOKEN.test(k) && typeof v === 'string' && v.length < 80 && /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\([0-9a-z%.,/ +-]+\)|[a-z]{3,24})$/i.test(v.trim())) tokens[k] = v.trim();
  return { base: j && j.base === 'light' ? 'light' : 'dark', tokens, tokenColors: Array.isArray(j && j.tokenColors) ? j.tokenColors.slice(0, 500) : [] };
}
function terminalData(j) {
  const out = {};
  for (const [k, v] of Object.entries(j && j.terminal && typeof j.terminal === 'object' ? j.terminal : {})) if (/^[a-zA-Z]{3,24}$/.test(k) && hex(v)) out[k] = hex(v);
  return out.background && out.foreground ? { mode: j.mode === 'light' ? 'light' : 'dark', colors: out } : null;
}
/** 확장이 가리키는 아이콘을 SVG 글로 — 화면은 <img data:> 로만 쓴다. */
function iconData(x, j) {
  const used = new Map(); let bytes = 0, maps = 0;
  const take = (p) => {
    if (typeof p !== 'string' || !/\.svg$/i.test(p)) return null;
    if (used.has(p)) return used.get(p);
    if (used.size >= 512) return null;
    let s; try { s = readIn(x, p, 64 * 1024).toString('utf8'); } catch (_) { return null; }
    bytes += s.length; if (bytes > 4 * 1024 * 1024) return null;
    const i = used.size; used.set(p, i); svgs.push(s); return i;
  };
  const svgs = []; const out = { svgs };
  for (const k of ['icons', 'fileNames', 'fileExtensions', 'folderNames', 'folderNamesExpanded']) {
    const m = {};
    for (const [n, p] of Object.entries(j && j[k] && typeof j[k] === 'object' ? j[k] : {})) { if (n.length > 120 || ++maps > 512) continue; const i = take(p); if (i != null) m[n.toLowerCase()] = i; }
    out[k] = m;
  }
  return out;
}

const inspecting = new Map();
const inspect = (id) => serial(async () => {
  const c = await catalog(false); const p = c.plugins.find((x) => x.id === id);
  if (!p) throw coded('PLUGIN_NOT_FOUND', '목록에 없습니다');
  const sup = supportOf(p); if (!sup.ok) throw coded('PLUGIN_UNSUPPORTED', sup.reason);
  const staged = path.join(root(), 'staged', p.id, p.hash);
  if (!fs.existsSync(path.join(staged, 'orca-plugin.json'))) {
    const tmp = staged + '.' + crypto.randomBytes(4).toString('hex'); fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    try { await deps.fetchTree({ commit: p.commit, sub: p.sub, stage: tmp }); fs.rmSync(staged, { recursive: true, force: true }); fs.renameSync(tmp, staged); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  const h = hashTree(staged);
  if (h.hash !== p.hash) { fs.rmSync(staged, { recursive: true, force: true }); audit('hash-mismatch', id, { want: p.hash, got: h.hash }); throw coded('PLUGIN_INTEGRITY', '내려받은 파일이 목록과 다릅니다'); }
  const m = readManifest(staged, id);
  return { id, hash: p.hash, name: m.name, version: m.version, license: m.license, repository: m.repository, execution: m.execution, files: h.files, bytes: h.bytes, grants: grantsOf(m), skipped: m.skipped };
});

const H = {
  'task.plugin.catalog': async ({ refresh }) => {
    const c = await catalog(!!refresh); const st = state().plugins;
    return { at: c.at, stale: !!c.stale, engine: ENGINE, plugins: c.plugins.map((p) => ({ id: p.id, name: p.name, description: p.description, version: p.version, hash: p.hash, execution: p.execution, license: p.license, categories: p.categories, contributes: p.contributes, preview: p.preview, support: supportOf(p), installed: st[p.id] ? { version: st[p.id].version, hash: st[p.id].hash, enabled: !!st[p.id].enabled, integrity: st[p.id].integrity || null } : null })) };
  },
  // 내려받는 데 오래 걸리면(릴레이 한도 전에) pending 을 돌려주고 일은 계속한다 — 화면이 다시 묻는다(같은 일을 두 번 하지 않는다).
  'task.plugin.inspect': async ({ id }) => {
    if (!ID.test(id || '')) throw coded('BAD_PARAMS', '플러그인 이름이 이상합니다');
    if (!inspecting.has(id)) { const p = inspect(id); inspecting.set(id, p); const done = () => setTimeout(() => inspecting.delete(id), 30000).unref?.(); p.then(done, () => setTimeout(() => inspecting.delete(id), 2000).unref?.()); }
    let t; const late = new Promise((r) => { t = setTimeout(() => r({ pending: true }), 10000); });
    try { return await Promise.race([inspecting.get(id), late]); } finally { clearTimeout(t); }
  },
  'task.plugin.install': ({ id, hash, confirm }) => serial(async () => {
    inspecting.delete(id);
    if (confirm !== true) throw coded('CONFIRM_REQUIRED', '허락이 필요합니다');
    if (!ID.test(id || '') || !HASH.test(hash || '')) throw coded('BAD_PARAMS', '값이 이상합니다');
    const c = await catalog(false); const p = c.plugins.find((x) => x.id === id);
    if (!p || p.hash !== hash || !supportOf(p).ok) throw coded('PLUGIN_CHANGED', '그 사이 목록이 바뀌었습니다');
    const staged = path.join(root(), 'staged', id, hash);
    if (!fs.existsSync(staged)) throw coded('PLUGIN_NOT_FOUND', '먼저 내용을 확인해 주세요');
    if (hashTree(staged).hash !== hash) { fs.rmSync(staged, { recursive: true, force: true }); throw coded('PLUGIN_INTEGRITY', '내려받은 파일이 바뀌었습니다'); }
    const m = readManifest(staged, id); const dst = dirOf(id, hash);
    fs.rmSync(dst, { recursive: true, force: true }); fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 }); fs.renameSync(staged, dst);
    const s = state(); const old = s.plugins[id];
    s.plugins[id] = { version: m.version, hash, enabled: true, at: Date.now(), execution: m.execution };
    save(s); checked.delete(dst);
    if (old && old.hash !== hash) { fs.rmSync(dirOf(id, old.hash), { recursive: true, force: true }); checked.delete(dirOf(id, old.hash)); }
    audit(old ? 'update' : 'install', id, { version: m.version, hash });
    return { id, enabled: true };
  }),
  'task.plugin.set': ({ id, enabled }) => serial(async () => {
    const p = need(id); const s = state();
    if (enabled) { if (BLOCKED.has(id)) throw coded('PLUGIN_UNSUPPORTED', 'blocked'); if (!verify(id, p.hash, true).ok) throw coded('PLUGIN_INTEGRITY', '파일이 바뀌어 켤 수 없습니다. 지우고 다시 설치하세요.'); }
    s.plugins[id] = { ...p, enabled: !!enabled }; if (enabled) delete s.plugins[id].integrity;
    save(s); audit(enabled ? 'enable' : 'disable', id, {});
    return { id, enabled: !!enabled };
  }),
  'task.plugin.remove': ({ id, confirm }) => serial(async () => {
    need(id); if (confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
    const s = state(); delete s.plugins[id]; save(s);
    fs.rmSync(path.join(root(), 'installed', id), { recursive: true, force: true });
    fs.rmSync(path.join(root(), 'staged', id), { recursive: true, force: true });
    fs.rmSync(path.join(root(), 'storage', id + '.json'), { force: true });
    for (const k of [...checked.keys()]) if (k.includes(path.join('installed', id) + path.sep)) checked.delete(k);
    audit('remove', id, {});
    return { id };
  }),
  'task.plugin.list': async () => {
    const st = state().plugins; const out = [];
    for (const [id, p] of Object.entries(st)) {
      const v = verify(id, p.hash); const m = v.manifest; const now = state().plugins[id] || p;
      out.push({ id, version: p.version, hash: p.hash, enabled: !!now.enabled, integrity: now.integrity || null, execution: p.execution, at: p.at, name: m ? m.name : id, license: m ? m.license : '', description: m ? m.description : '', grants: m ? grantsOf(m) : [], skipped: m ? m.skipped : [],
        bytes: 0, hasStorage: fs.existsSync(path.join(root(), 'storage', id + '.json')) });
    }
    return { plugins: out };
  },
  /** 켜진 것의 선언만(가벼움). 내용은 contribution 하나씩 `task.plugin.data {id, kind, key}`. */
  'task.plugin.data': async ({ id, kind, key }) => {
    if (!id) {
      const out = [];
      for (const [pid, p] of Object.entries(state().plugins)) {
        if (!p.enabled || BLOCKED.has(pid)) continue;
        const v = verify(pid, p.hash); if (!v.ok) continue; const m = v.manifest;
        out.push({ id: pid, hash: p.hash, name: m.name, themes: m.themes.map(({ id: i, title }) => ({ id: i, title })), terminalThemes: m.terminalThemes.map(({ id: i, title }) => ({ id: i, title })), iconThemes: m.iconThemes.map(({ id: i, title }) => ({ id: i, title })),
          syntaxes: m.syntaxes.map(({ id: i, title, scope, extensions, filenames }) => ({ id: i, title, scope, extensions, filenames })), editors: m.editors, panels: m.panels, newFiles: m.newFiles.map(({ id: i, title, extension }) => ({ id: i, title, extension })), storage: m.capabilities.includes('storage:own') });
      }
      return { plugins: out };
    }
    const x = { ...live(id), id }; const m = x.v.manifest;
    const one = (list) => { const c = list.find((y) => y.id === key); if (!c) throw coded('PLUGIN_NOT_FOUND', '없습니다'); return c; };
    const json = (p, max) => { try { return JSON.parse(readIn(x, p, max).toString('utf8')); } catch (e) { throw e.code ? e : coded('PLUGIN_INVALID', 'JSON 을 읽을 수 없습니다'); } };
    if (kind === 'theme') return themeData(json(one(m.themes).path, 256 * 1024));
    if (kind === 'terminal') { const t = terminalData(json(one(m.terminalThemes).path, 64 * 1024)); if (!t) throw coded('PLUGIN_INVALID', '색이 부족합니다'); return t; }
    if (kind === 'icons') return iconData(x, json(one(m.iconThemes).path, 64 * 1024));
    if (kind === 'syntax') { one(m.syntaxes); const grammars = {}; for (const s of m.syntaxes) { const g = json(s.path, 1024 * 1024); if (g && g.scopeName === s.scope) grammars[s.scope] = readIn(x, s.path, 1024 * 1024).toString('utf8'); } const s = one(m.syntaxes); return { grammars, configuration: s.configuration ? json(s.configuration, 64 * 1024) : null }; }
    if (kind === 'newFile') { const n = one(m.newFiles); return { base64: readIn(x, n.template, 1024 * 1024).toString('base64') }; }
    throw coded('BAD_PARAMS', '종류를 모릅니다');
  },
  /** 화면 플러그인의 선언된 입구 HTML 만. */
  'task.plugin.file': async ({ id, path: rel, offset }) => {
    const x = { ...live(id), id }; const m = x.v.manifest;
    if (![...m.editors, ...m.panels].some((e) => e.entry === rel)) throw coded('PLUGIN_NOT_FOUND', '선언된 입구가 아닙니다');
    const buf = readIn(x, rel, 16 * 1024 * 1024); const at = Math.max(0, Number(offset) || 0);
    return { size: buf.length, offset: at, base64: buf.subarray(at, at + CHUNK).toString('base64'), done: at + CHUNK >= buf.length };
  },
  'task.plugin.storage': ({ id, op, key, value }) => serial(async () => {
    const x = live(id);
    if (!x.v.manifest.capabilities.includes('storage:own')) throw coded('PLUGIN_DENIED', '저장 권한이 없습니다');
    const f = path.join(root(), 'storage', id + '.json'); const all = readJson(f, {}); const k = String(key || '');
    if (op !== 'keys' && (!k || k.length > 256 || ['__proto__', 'constructor', 'prototype'].includes(k))) throw coded('BAD_PARAMS', '이름이 이상합니다');
    if (op === 'get') return { value: Object.prototype.hasOwnProperty.call(all, k) ? all[k] : null };
    if (op === 'keys') return { keys: Object.keys(all) };
    if (op === 'set') { all[k] = value === undefined ? null : value; if (JSON.stringify(all).length > STORE_MAX) throw coded('PLUGIN_TOO_LARGE', '저장 공간이 찼습니다'); } else if (op === 'delete') delete all[k]; else throw coded('BAD_PARAMS', '명령을 모릅니다');
    writeJson(f, all); return { ok: true };
  }),
};
async function handle(method, params) {
  const h = H[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { owns: (m) => /^task\.plugin\./.test(m), handle, configure, METHODS: Object.keys(H), HANDLERS: H, _internals: { hashTree, checkRel, readManifest, supportOf, themeData, terminalData, root, cmpVer } };
