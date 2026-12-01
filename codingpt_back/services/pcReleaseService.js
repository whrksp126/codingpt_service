/**
 * PC 앱 릴리스 — 자동 업데이트 매니페스트 + 배포물 다운로드 스트림.
 *
 *  저장 위치(objectstore): codingpt/pc-releases/
 *    latest.json                          { version, pub_date, notes, platforms: { "darwin-aarch64": { url, signature } } }
 *    darwin-aarch64/CodingPT_<ver>.app.tar.gz   (Tauri updater 아티팩트)
 *    CodingPT_<ver>_aarch64.dmg / CodingPT.dmg  (수동 설치·다운로드 페이지용 별칭)
 *
 *  objectstore 는 공개 prefix 가 아니므로 다운로드는 back 이 스트리밍 프록시한다(/api/pc/dl/*).
 *  업로드는 codingpt_pc/scripts/release-pc.sh 가 수행.
 */
const { GetObjectCommand } = require('@aws-sdk/client-s3');
const s3Service = require('./s3Service');

const PREFIX = 'codingpt/pc-releases/';
const BUCKET = process.env.OBJECTSTORE_BUCKET || 'codingpt';

// ⚠️ s3Service.getFileContent/saveFile 은 경로를 codingpt/execute/ 밑으로 강제 정규화한다
//  (레슨 실행 전용 규칙) — pc-releases 처럼 밖에 있는 키는 반드시 raw client 로 접근할 것.
async function readLatest() {
  try {
    const data = await s3Service.s3InternalClient.send(new GetObjectCommand({ Bucket: BUCKET, Key: `${PREFIX}latest.json` }));
    const chunks = [];
    for await (const c of data.Body) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch (_) {
    return null;
  }
}

// 단순 semver 비교: a > b 이면 1, 같으면 0, 작으면 -1 (프리릴리스 미사용 전제).
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Tauri updater 응답 — 최신이면 null(=204), 아니면 { version, pub_date, url, signature, notes } */
async function updateManifest(target, arch, currentVersion) {
  const latest = await readLatest();
  if (!latest || !latest.version) return null;
  const key = `${target}-${arch}`; // 예: darwin-aarch64
  const plat = latest.platforms && latest.platforms[key];
  if (!plat || !plat.url || !plat.signature) return null;
  if (cmpVersion(latest.version, currentVersion) <= 0) return null;
  return {
    version: latest.version,
    pub_date: latest.pub_date || new Date().toISOString(),
    url: plat.url,
    signature: plat.signature,
    notes: latest.notes || '',
  };
}

async function readHistory() {
  try {
    const data = await s3Service.s3InternalClient.send(new GetObjectCommand({ Bucket: BUCKET, Key: `${PREFIX}history.json` }));
    const j = JSON.parse(await data.Body.transformToString());
    return Array.isArray(j.builds) ? j.builds : [];
  } catch (_) { return []; }
}
const platOf = (b, target, arch) => { const p = b && b.platforms && b.platforms[`${target}-${arch}`]; return p && p.url && p.signature ? p : null; };
/** 바꿀 수 있는 버전(최근 것부터 10개) — 서명은 싣지 않는다. */
async function builds(target, arch) {
  return (await readHistory()).filter((b) => platOf(b, target, arch)).sort((a, b) => cmpVersion(b.version, a.version)).slice(0, 10)
    .map((b) => ({ version: b.version, date: b.pub_date || null, notes: b.notes || '' }));
}
async function buildManifest(target, arch, version) {
  const b = (await readHistory()).find((x) => x.version === version);
  const p = platOf(b, target, arch);
  return p ? { version: b.version, pub_date: b.pub_date, url: p.url, signature: p.signature, notes: b.notes || '' } : null;
}

/** 배포물 스트림 — rel 은 pc-releases/ 이하 경로(화이트리스트 검증은 컨트롤러). */
async function streamFile(rel) {
  const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: PREFIX + rel });
  const data = await s3Service.s3InternalClient.send(cmd);
  return {
    body: data.Body, // Readable
    contentLength: data.ContentLength,
    contentType: data.ContentType || 'application/octet-stream',
  };
}

module.exports = { builds, buildManifest, updateManifest, streamFile, readLatest, cmpVersion };
