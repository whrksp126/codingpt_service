const test = require('node:test');
const assert = require('node:assert');
const O = require('../outside'); const S = require('../ssh-hosts');

test('Slack: 설정 토큰은 바뀐 것을 저장하고, 설치는 state 가 맞을 때만, 토큰은 돌려주지 않는다', async () => {
  const mem = new Map(); const calls = [];
  O._internals.setStore({ get: async (k) => mem.get(k) || null, set: async (k, v) => { mem.set(k, v); }, del: async (k) => { mem.delete(k); } });
  O._internals.setFetch(async (url, o) => { calls.push([url, o]); const m = url.split('/api/')[1];
    const r = { 'tooling.tokens.rotate': { ok: true, token: 'xoxe.xoxp-1', refresh_token: 'xoxe-new1234567890' }, 'apps.manifest.create': { ok: true, app_id: 'A1234567', credentials: { client_id: 'c', client_secret: 's', signing_secret: 'a'.repeat(32) } }, 'oauth.v2.access': { ok: true, app_id: 'A1234567', access_token: 'xoxb-zzz', bot_user_id: 'UBOT1', team: { id: 'T1', name: '팀' }, authed_user: { id: 'U12345' } }, 'users.info': { ok: true, user: { name: 'kim' } }, 'chat.postMessage': { ok: true } }[m];
    return { status: 200, ok: true, json: async () => r || { ok: false, error: 'x' } }; });
  const p = { botId: 3, name: '봇', hookUrl: 'https://a.b/api/v1/hooks/x', redirectUrl: 'https://a.b/api/v1/slack/callback', configToken: 'xoxe-old1234567890', confirm: true };
  await assert.rejects(O.handle('task.outside.slack.begin', p, {}), { code: 'LOCAL_ONLY' });
  await assert.rejects(O.handle('task.outside.slack.begin', { ...p, configToken: 'xoxe.xoxp-1-aaaa' }, { local: true }), { code: 'SLACK_TOKEN' });
  const b = await O.handle('task.outside.slack.begin', p, { local: true });
  assert.equal(mem.get('slack-config').refresh, 'xoxe-new1234567890');
  assert.ok(!JSON.stringify(b).includes('client_secret'));
  await assert.rejects(O.handle('task.outside.slack.finish', { botId: 3, code: 'x', state: 'f'.repeat(48) }), { code: 'SLACK_STATE' });
  const f = await O.handle('task.outside.slack.finish', { botId: 3, code: 'x', state: b.state });
  assert.equal(f.userName, 'kim'); assert.ok(!JSON.stringify(f).includes('xoxb'));
  await O.handle('task.outside.reply', { botId: 3, provider: 'slack', ref: { channel: 'C12345', threadTs: '1700000000.000100' }, text: '**굵게** <!channel>' });
  const body = new URLSearchParams(calls.at(-1)[1].body); assert.equal(body.get('text'), '*굵게* &lt;!channel&gt;');
  await assert.rejects(O.handle('task.outside.reply', { botId: 3, provider: 'slack', ref: { channel: 'x;y' }, text: 'a' }), { code: 'BAD_PARAMS' });
});
test('ssh: 옵션 끼워 넣기를 막고, 막는 이유와 계획 지문을 만든다', async () => {
  for (const h of ['-oProxyCommand=x', 'a b', 'a;b', '$(x)', '']) await assert.rejects(S.handle('task.ssh.check', { host: h }), { code: 'BAD_PARAMS' });
  const { planOf, parseFacts, whyOf } = S._internals;
  const f = parseFacts('os=Linux\narch=x86_64\nhome=/home/u\nuser=u\nname=s\nbin_npm=/n\nbin_tmux=/t\nbin_git=/g\nbin_make=/m\nbin_g++=/c\nbin_python3=/p\nbin_tar=/r\nnode=v20.1.0\nfree=9999999\nsystemd=1');
  const a = planOf(f, '1.0'); assert.deepEqual(a.blockers, []); assert.equal(a.update, false);
  assert.notEqual(a.planId, planOf({ ...f, installed: '1' }, '1.0').planId);
  assert.match(planOf({ ...f, os: 'Darwin' }, '1').blockers[0], /PC 앱/);
  assert.match(planOf({ ...f, bin_tmux: '' }, '1').blockers[0], /tmux/);
  assert.ok(planOf({ ...f, paired: '1' }, '1').blockers.length);
  assert.equal(whyOf({ err: '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.' }), 'changed');
  assert.equal(whyOf({ err: 'Host key verification failed.' }), 'unknown');
  await assert.rejects(S.handle('task.ssh.trust', { host: 'a', fp: 'SHA256:x' }), { code: 'CONFIRM_REQUIRED' });
});
