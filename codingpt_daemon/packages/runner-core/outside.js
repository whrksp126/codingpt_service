/**
 * outside — 봇이 바깥(Slack·GitHub·Linear)으로 답장하는 손(묶음 I #21). 토큰은 이 PC 에만 있다.
 *  · Slack: 앱 만들기(설정 토큰 → apps.manifest.create)·설치(OAuth 코드 교환)·글쓰기를 여기서 한다. 서버에는 서명 확인값만 준다.
 *    토큰은 macOS 키체인(`security -i` stdin, 명령줄 인자에 싣지 않는다), 그 밖은 0600 파일.
 *  · GitHub: 이 PC 의 gh 로그인을 gh 가 직접 쓴다(우리는 읽지 않는다). Linear: 설정에 연결한 그 키(linear.js).
 *  · 답장을 켰는지·누가 불렀는지는 서버(outsideService)가 본다. 여기는 보내기만 한다.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const runtime = require('./runtime');

const SERVICE = 'codingpt-outside';
const FOOTER = ' · CodingPT';
const SCOPES = ['app_mentions:read', 'chat:write', 'im:history', 'im:read', 'users:read', 'channels:read', 'groups:read'];
function coded(code, message) { return Object.assign(new Error(message), { code }); }
let fetchFn = (...a) => fetch(...a);
let store = null;   // 테스트 교체용 { get, set, del }
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

// ── 보관 ─────────────────────────────────────────────────────────────────────
function security(args, input) {
  return new Promise((resolve) => {
    const c = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; const tm = setTimeout(() => c.kill('SIGKILL'), 8000);
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', () => { clearTimeout(tm); resolve({ ok: false, out: '' }); });
    c.on('close', (code) => { clearTimeout(tm); resolve({ ok: code === 0, out }); });
    c.stdin.on('error', () => {}); c.stdin.end(input || '');
  });
}
const ACC = /^[a-z0-9-]{1,60}$/;
const keychain = {
  async get(a) { const r = await security(['find-generic-password', '-s', SERVICE, '-a', a, '-w']); if (!r.ok) return null; try { return JSON.parse(Buffer.from(r.out.trim(), 'base64').toString('utf8')); } catch (_) { return null; } },
  async set(a, v) {
    const enc = Buffer.from(JSON.stringify(v)).toString('base64');
    await security(['-i'], `add-generic-password -U -s ${SERVICE} -a ${a} -w ${enc}\n`);
    if (JSON.stringify(await this.get(a)) !== JSON.stringify(v)) throw coded('STORE_FAILED', '키체인에 저장하지 못했습니다');
  },
  async del(a) { await security(['delete-generic-password', '-s', SERVICE, '-a', a]); },
};
const file = (a) => path.join(runtime.stateDir(), 'outside', `${a}.json`);
const fileStore = {
  async get(a) { try { return JSON.parse(fs.readFileSync(file(a), 'utf8')); } catch (_) { return null; } },
  async set(a, v) { fs.mkdirSync(path.dirname(file(a)), { recursive: true, mode: 0o700 }); fs.writeFileSync(file(a), JSON.stringify(v), { mode: 0o600 }); fs.chmodSync(file(a), 0o600); },
  async del(a) { try { fs.unlinkSync(file(a)); } catch (_) { /* 없음 */ } },
};
const keys = () => store || (process.platform === 'darwin' ? keychain : fileStore);
function acc(p) { const a = `slack-bot-${Number(p.botId)}`; if (!Number.isInteger(Number(p.botId)) || Number(p.botId) <= 0 || !ACC.test(a)) throw coded('BAD_PARAMS', 'botId 가 올바르지 않습니다'); return a; }

// ── Slack ────────────────────────────────────────────────────────────────────
async function slack(method, body, token) {
  let res;
  try {
    res = await fetchFn(`https://slack.com/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: new URLSearchParams(body || {}).toString(), signal: AbortSignal.timeout(20000) });
  } catch (_) { throw coded('SLACK_NETWORK', 'Slack 에 연결하지 못했습니다'); }
  if (res.status === 429) throw coded('SLACK_RATE', 'Slack 요청이 너무 많습니다. 잠시 뒤 다시 해 주세요');
  let j = null; try { j = await res.json(); } catch (_) { /* 아래 */ }
  if (!j || !j.ok) {
    const e = str(j && j.error, 80);
    if (/invalid_auth|token_expired|token_revoked|invalid_refresh_token|not_authed|account_inactive/.test(e)) throw coded('SLACK_AUTH', 'Slack 이 이 토큰을 받지 않습니다. 새로 만들어 주세요');
    const why = j && Array.isArray(j.errors) ? j.errors.map((x) => str(x && x.message, 120)).join(' · ') : '';
    throw coded('SLACK_ERROR', `Slack 이 거절했습니다: ${e || res.status}${why ? ` (${why})` : ''}`.slice(0, 300));
  }
  return j;
}
const HTTPS = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_\-/.]*$/;
function manifest(p) {
  const name = str(p.name, 35).replace(/[^\p{L}\p{N} _.-]/gu, '').trim() || 'CodingPT Bot';
  return {
    display_information: { name, description: 'CodingPT 봇' },
    features: { bot_user: { display_name: name, always_online: false }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false, home_tab_enabled: false } },
    oauth_config: { redirect_urls: [p.redirectUrl], scopes: { bot: SCOPES } },
    settings: { event_subscriptions: { request_url: p.hookUrl, bot_events: ['app_mention', 'message.im'] }, interactivity: { is_enabled: false }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
  };
}
/** 설정 토큰으로 이 봇의 Slack 앱을 만든다. 이 PC 화면에서만(로컬 소켓). 돌려주는 것: 서명 확인값 + 브라우저에서 열 설치 주소. */
async function slackBegin(p) {
  const a = acc(p);
  if (!HTTPS.test(str(p.hookUrl, 400)) || !HTTPS.test(str(p.redirectUrl, 400))) throw coded('BAD_PARAMS', '주소가 올바르지 않습니다');
  if (p.confirm !== true) throw coded('CONFIRM_REQUIRED', '확인이 필요합니다');
  const raw = str(p.configToken, 500).trim();
  let refresh = raw || null;
  const cfg = await keys().get('slack-config');
  if (!refresh && cfg) refresh = cfg.refresh;
  if (!refresh || !/^xoxe-[A-Za-z0-9-]{10,}$/.test(refresh)) throw coded('SLACK_TOKEN', /^xoxe\.xoxp-/.test(refresh || '') ? 'Access Token 입니다. 옆의 Refresh Token 을 복사해 주세요' : '설정 토큰(Refresh Token, xoxe- 로 시작)이 필요합니다');
  //  설정 토큰은 한 번 쓰면 새것으로 바뀐다 → 앱을 만들기 전에 새것부터 저장한다.
  const rot = await slack('tooling.tokens.rotate', { refresh_token: refresh });
  await keys().set('slack-config', { refresh: rot.refresh_token, team: rot.team_id || null });
  const prev = await keys().get(a);
  const made = await slack('apps.manifest.create', { manifest: JSON.stringify(manifest(p)) }, rot.token);
  const c = made.credentials || {};
  const state = crypto.randomBytes(24).toString('hex');
  await keys().set(a, { appId: made.app_id, clientId: c.client_id, clientSecret: c.client_secret, state, redirectUrl: p.redirectUrl, ...(prev && prev.botToken ? { prevAppId: prev.appId } : {}) });
  const url = `https://slack.com/oauth/v2/authorize?${new URLSearchParams({ client_id: c.client_id, scope: SCOPES.join(','), redirect_uri: p.redirectUrl, state: `${Number(p.botId)}.${state}` })}`;
  return { appId: made.app_id, signingSecret: c.signing_secret, state, authorizeUrl: url, settingsUrl: `https://api.slack.com/apps/${encodeURIComponent(made.app_id)}` };
}
/** 설치 마무리 — 서버가 넘긴 1회용 code 를 이 PC 의 client_secret 으로 바꾼다. 토큰은 돌려주지 않는다. */
async function slackFinish(p) {
  const a = acc(p); const s = await keys().get(a);
  const st = str(p.state, 100);
  if (!s || !s.state || st.length !== s.state.length || !crypto.timingSafeEqual(Buffer.from(st), Buffer.from(s.state))) throw coded('SLACK_STATE', '이 설치는 끝났습니다. 다시 시작해 주세요');
  const r = await slack('oauth.v2.access', { code: str(p.code, 300), client_id: s.clientId, client_secret: s.clientSecret, redirect_uri: s.redirectUrl });
  if (r.app_id && r.app_id !== s.appId) throw coded('SLACK_STATE', '다른 앱의 설치입니다');
  await keys().set(a, { appId: s.appId, clientId: s.clientId, clientSecret: s.clientSecret, redirectUrl: s.redirectUrl, botToken: r.access_token, teamId: r.team && r.team.id, team: r.team && r.team.name, botUserId: r.bot_user_id });
  const userId = r.authed_user && r.authed_user.id;
  const who = userId ? await slack('users.info', { user: userId }, r.access_token).catch(() => null) : null;
  return { teamId: r.team && r.team.id, team: r.team && r.team.name, botUserId: r.bot_user_id, userId, userName: nameOf(who) };
}
const nameOf = (r) => (r && r.user && ((r.user.profile && (r.user.profile.display_name || r.user.profile.real_name)) || r.user.real_name || r.user.name)) || null;
const SID = /^[A-Z][A-Z0-9]{4,20}$/;
async function slackToken(p) { const s = await keys().get(acc(p)); if (!s || !s.botToken) throw coded('SLACK_OFF', '이 PC 에 이 봇의 Slack 연결이 없습니다'); return s.botToken; }
async function slackNames(p) {
  const tk = await slackToken(p); const out = { user: null, channel: null };
  if (SID.test(str(p.user, 30))) out.user = nameOf(await slack('users.info', { user: p.user }, tk).catch(() => null));
  if (SID.test(str(p.channel, 30))) { const c = await slack('conversations.info', { channel: p.channel }, tk).catch(() => null); out.channel = c && c.channel && c.channel.name ? `#${c.channel.name}` : null; }
  return out;
}
/** 연결 끊기 — 토큰을 Slack 에서 무효로 만들고 이 PC 에서 지운다. Slack 앱 자체는 남는다. */
async function slackForget(p) {
  const a = acc(p); const s = await keys().get(a);
  if (s && s.botToken) await slack('auth.revoke', {}, s.botToken).catch(() => {});
  await keys().del(a);
  return { ok: true };
}
//  Markdown → Slack mrkdwn(필요한 만큼). `<!channel>` 같은 부르기는 글자로 만든다.
function toMrkdwn(t) {
  return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/^&gt;\s?/gm, '> ')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*').replace(/\*\*([^*\n]+)\*\*/g, '*$1*').replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s|]+)\)/g, '<$2|$1>');
}
async function status(p) {
  const lin = (() => { try { return require('./linear').connected(); } catch (_) { return false; } })();
  const g = await require('./task-git').gh(['api', 'user', '--jq', '.login'], { timeout: 12000 }).catch(() => ({ ok: false }));
  const s = p.botId ? await keys().get(acc(p)) : null;
  const cfg = await keys().get('slack-config');
  return { github: { login: g.ok ? str(g.out, 60).trim() : null }, linear: { connected: lin }, slack: { configToken: !!cfg, connected: !!(s && s.botToken), team: (s && s.team) || null, appId: (s && s.appId) || null } };
}

// ── 답장 ─────────────────────────────────────────────────────────────────────
async function reply(p) {
  const name = str(p.name, 60).replace(/[\r\n]/g, ' ').trim() || 'CodingPT';
  const text = str(p.text, 12000).trim();
  const ref = p.ref && typeof p.ref === 'object' ? p.ref : {};
  if (!text) throw coded('BAD_PARAMS', '보낼 글이 없습니다');
  if (p.provider === 'slack') {
    if (!SID.test(str(ref.channel, 30)) || (ref.threadTs != null && !/^\d{6,12}\.\d{4,8}$/.test(String(ref.threadTs)))) throw coded('BAD_PARAMS', '보낼 곳이 올바르지 않습니다');
    const tk = await slackToken(p);
    const body = toMrkdwn(text); const parts = [];
    for (let i = 0; i < body.length && parts.length < 4; i += 3500) parts.push(body.slice(i, i + 3500));
    for (const part of parts) await slack('chat.postMessage', { channel: ref.channel, ...(ref.threadTs ? { thread_ts: String(ref.threadTs) } : {}), text: part, unfurl_links: 'false', unfurl_media: 'false', link_names: 'false', parse: 'none' }, tk);
    return { ok: true };
  }
  //  @부르기가 남에게 알림을 보내지 않게 한다(우리가 덧붙인 꼬리말은 다시 부르기로 읽히지 않는다).
  const quiet = text.replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1@\u200b').replace(/^(\s{0,3})\/(?=[a-z0-9-])/gim, '$1\u200b/');
  const body = `${quiet}\n\n— ${name}${FOOTER}`;
  if (p.provider === 'github') {
    const n = Number(ref.number);
    if (!/^[\w.-]+\/[\w.-]+$/.test(str(ref.repo, 200)) || !Number.isInteger(n) || n <= 0) throw coded('BAD_PARAMS', '보낼 곳이 올바르지 않습니다');
    const r = await require('./task-git').gh(['api', '-X', 'POST', `repos/${ref.repo}/issues/${n}/comments`, '--input', '-'], { input: JSON.stringify({ body }), timeout: 25000 });
    if (!r.ok) throw r.err === 'GH_MISSING' ? coded('GH_MISSING', 'GitHub CLI(gh) 가 없습니다') : coded('GH_ERROR', `GitHub 에 쓰지 못했습니다: ${str(r.err || r.out, 200).trim()}`);
    return { ok: true };
  }
  if (p.provider === 'linear') return require('./linear').handle('task.linear.comment', { linId: ref.issueId, body }, {});
  throw coded('BAD_PARAMS', '모르는 서비스입니다');
}

const HANDLERS = { 'task.outside.status': status, 'task.outside.slack.begin': slackBegin, 'task.outside.slack.finish': slackFinish, 'task.outside.slack.names': slackNames, 'task.outside.slack.forget': slackForget, 'task.outside.reply': reply };
const LOCAL_ONLY = new Set(['task.outside.slack.begin']);
async function handle(method, params, meta) {
  const h = HANDLERS[method];
  if (!h) throw coded('BAD_PARAMS', '알 수 없는 명령입니다: ' + method);
  if (LOCAL_ONLY.has(method) && !(meta && meta.local)) throw coded('LOCAL_ONLY', '이 PC 의 화면에서만 할 수 있습니다');
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { handle, HANDLERS, LOCAL_ONLY, _internals: { toMrkdwn, manifest, setFetch: (f) => { fetchFn = f; }, setStore: (x) => { store = x; } } };
