/**
 * 아티팩트 공유(묶음 I #22) — 파일 하나의 사본을 링크로 보여 준다.
 *  · 올리는 것은 사용자가 화면에서 누른 것뿐(CLI·에이전트 경로 없음). 끝나는 때가 꼭 있고(최대 90일) 언제든 거둔다.
 *  · 보여 주는 곳은 SHARE_HOST 하나. 로그인 쿠키·API 와 다른 주소 + CSP sandbox(불투명 출처)라 우리 로그인에 닿지 못한다.
 */
'use strict';
const crypto = require('crypto');
const { Op } = require('sequelize');
const { PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { SharedArtifact } = require('../models');
const { renderMarkdown } = require('../utils/miniMarkdown');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PER_USER = 200;
const DAYS = [1, 7, 30, 90];
const host = () => process.env.SHARE_HOST || 'codingpt-share.ghmate.com';
const s3 = () => require('./s3Service');

function coded(code, message, status) { return Object.assign(new Error(message), { code, statusCode: status }); }
const line = (v, n) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);
function days(v) { const n = Number(v); if (!DAYS.includes(n)) throw coded('BAD_REQUEST', '끝나는 때는 1·7·30·90일 가운데 하나입니다', 400); return n; }
const until = (d) => new Date(Date.now() + d * 864e5);

function view(r) {
  return { id: Number(r.id), title: r.title, fileName: r.file_name, kind: r.kind, bytes: r.bytes, sourceKey: r.source_key, sourceLabel: r.source_label || null,
    url: `https://${host()}/a/${r.token}`, views: r.view_count, lastViewedAt: r.last_viewed_at, expiresAt: r.expires_at,
    expired: !r.object_key || new Date(r.expires_at) <= new Date(), createdAt: r.created_at, updatedAt: r.updated_at };
}
async function mine(userId, id) {
  const r = /^\d{1,18}$/.test(String(id)) ? await SharedArtifact.findOne({ where: { id, user_id: userId } }) : null;
  if (!r) throw coded('NOT_FOUND', '공유한 것을 찾을 수 없습니다', 404);
  return r;
}
async function dropObject(key) {
  if (!key) return;
  await s3().s3Client.send(new DeleteObjectCommand({ Bucket: s3().bucketName, Key: key }));
}

async function list(userId) {
  const rows = await SharedArtifact.findAll({ where: { user_id: userId }, order: [['updated_at', 'DESC']], limit: MAX_PER_USER });
  return rows.map(view);
}
async function bySource(userId, key) {
  const r = await SharedArtifact.findOne({ where: { user_id: userId, source_key: String(key || '').slice(0, 64) }, order: [['id', 'DESC']] });
  const v = r && view(r);
  return v && !v.expired ? v : null;
}

async function publish(userId, b) {
  const kind = b.kind === 'html' || b.kind === 'markdown' ? b.kind : null;
  if (!kind) throw coded('BAD_REQUEST', 'HTML 과 Markdown 만 공유할 수 있습니다', 400);
  if (typeof b.content !== 'string' || !b.content) throw coded('EMPTY', '빈 파일입니다', 400);
  const body = Buffer.from(b.content, 'utf8');
  if (body.length > MAX_BYTES) throw coded('TOO_LARGE', '2MB 까지 공유할 수 있습니다', 413);
  if (!/^[0-9a-f]{64}$/.test(String(b.sourceKey || ''))) throw coded('BAD_REQUEST', 'sourceKey 가 올바르지 않습니다', 400);
  if (b.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다', 400);
  const d = days(b.days);
  const fileName = line(b.fileName, 200) || 'untitled';
  const prev = await SharedArtifact.findOne({ where: { user_id: userId, source_key: b.sourceKey }, order: [['id', 'DESC']] });
  const reuse = prev && !view(prev).expired ? prev : null;
  if (!reuse && await SharedArtifact.count({ where: { user_id: userId, object_key: { [Op.ne]: null } } }) >= MAX_PER_USER) throw coded('TOO_MANY', '공유 중인 것이 너무 많습니다. 먼저 거두세요', 409);
  const key = `codingpt/artifacts/${userId}/${crypto.randomBytes(24).toString('hex')}`;
  await s3().s3Client.send(new PutObjectCommand({ Bucket: s3().bucketName, Key: key, Body: body, ContentType: 'application/octet-stream' }));
  const patch = { title: line(b.title, 200) || fileName, file_name: fileName, kind, bytes: body.length, source_label: line(b.sourceLabel, 300) || null, object_key: key, expires_at: until(d), updated_at: new Date() };
  let row; const old = reuse && reuse.object_key;
  try {
    row = reuse ? await reuse.update(patch) : await SharedArtifact.create({ ...patch, user_id: userId, source_key: b.sourceKey, token: crypto.randomBytes(24).toString('base64url') });
  } catch (e) { await dropObject(key).catch(() => {}); throw e; }
  if (old) await dropObject(old).catch(() => {});
  return { item: view(row), change: reuse ? 'updated' : 'created' };
}
async function update(userId, id, b) {
  const r = await mine(userId, id);
  if (view(r).expired) throw coded('EXPIRED', '이미 끝난 링크입니다. 파일에서 다시 공유하세요', 409);
  const patch = { updated_at: new Date() };
  if (b.days !== undefined) patch.expires_at = until(days(b.days));
  if (b.title !== undefined) patch.title = line(b.title, 200) || r.file_name;
  return view(await r.update(patch));
}
/** 거두기 — 링크부터 끊고(행 삭제) 본문을 지운다. 본문 삭제가 실패해도 링크로는 볼 수 없다. */
async function remove(userId, id) {
  const r = await mine(userId, id);
  const key = r.object_key;
  await r.destroy();
  await dropObject(key).catch((e) => console.warn('[share] 본문 삭제 실패:', e && e.message));
  return { ok: true };
}

// ── 보여 주기 ────────────────────────────────────────────────────────────────
//  sandbox 에 allow-same-origin 이 없다 → 출처가 불투명해 쿠키·저장소·우리 API 응답을 읽지 못한다.
//  connect-src/form-action none → 보는 사람의 입력을 바깥으로 보내는 흔한 길을 막는다.
const CSP = {
  html: "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: blob:; style-src 'unsafe-inline' https:; img-src https: data: blob:; font-src https: data:; media-src https: data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  markdown: "sandbox allow-popups; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
};
const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const PAGE_CSS = ':root{color-scheme:light dark}body{max-width:760px;margin:0 auto;padding:32px 20px 64px;font:16px/1.7 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;color:#1c1c1e;background:#fff;word-break:break-word}pre{overflow:auto;padding:12px;border-radius:8px;background:#f2f2f4;font-size:13px}code{font-family:ui-monospace,Menlo,monospace;font-size:.9em}table{border-collapse:collapse;display:block;overflow:auto}td,th{border:1px solid #d0d0d5;padding:6px 10px}blockquote{margin:0;padding-left:14px;border-left:3px solid #d0d0d5;color:#666}img{max-width:100%}a{color:inherit}hr{border:0;border-top:1px solid #d0d0d5}@media(prefers-color-scheme:dark){body{color:#ececee;background:#161618}pre{background:#232326}td,th,hr,blockquote{border-color:#3a3a3e}blockquote{color:#a0a0a6}}';
const page = (title, inner) => `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}</style><body>${inner}</body></html>`;

async function serve(req, res) {
  //  공유 주소로 온 것만(다른 주소로는 없는 페이지). Host 는 nginx 가 넘긴 그대로.
  const h = String(req.headers.host || '').split(':')[0].toLowerCase();
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP.markdown, 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), clipboard-read=()' });
  const gone = () => res.status(404).type('html').send(page('없는 링크', '<h2>볼 수 없는 링크예요</h2><p>주소가 틀렸거나, 공유가 끝났거나, 거둔 링크입니다.</p>'));
  if (h !== host()) return gone();
  try {
    const tok = String(req.params.token || '');
    const r = /^[A-Za-z0-9_-]{32}$/.test(tok) ? await SharedArtifact.findOne({ where: { token: tok } }) : null;
    if (!r || view(r).expired) return gone();
    const got = await s3().s3Client.send(new GetObjectCommand({ Bucket: s3().bucketName, Key: r.object_key }));
    const text = await got.Body.transformToString('utf8');
    if (req.method === 'GET') SharedArtifact.update({ view_count: r.view_count + 1, last_viewed_at: new Date() }, { where: { id: r.id }, silent: true }).catch(() => {});
    res.set('Content-Security-Policy', CSP[r.kind] || CSP.markdown).type('html');
    return res.send(r.kind === 'html' ? text : page(r.title, renderMarkdown(text)));
  } catch (e) { console.warn('[share] 보여 주기 실패:', e && e.message); return gone(); }
}

/** 끝난 것의 본문을 지우고, 끝난 지 30일 지난 기록을 없앤다. */
async function sweep() {
  const rows = await SharedArtifact.findAll({ where: { expires_at: { [Op.lte]: new Date() }, object_key: { [Op.ne]: null } }, limit: 200 });
  for (const r of rows) { try { await dropObject(r.object_key); await r.update({ object_key: null }); } catch (_) { /* 다음 번에 */ } }
  await SharedArtifact.destroy({ where: { expires_at: { [Op.lte]: new Date(Date.now() - 30 * 864e5) }, object_key: null } });
}
let timer = null;
function start() { if (!timer) { timer = setInterval(() => { sweep().catch(() => {}); }, 3600 * 1000); timer.unref(); sweep().catch(() => {}); } }

module.exports = { list, bySource, publish, update, remove, serve, start, sweep, _internals: { CSP, view, MAX_BYTES, DAYS } };
