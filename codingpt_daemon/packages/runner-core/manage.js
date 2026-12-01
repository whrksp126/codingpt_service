/** manage — 계정(accounts.js)·사용 통계(usage-stats.js)·정리(cleanup.js) 의 창구. 능력 manage.v1(구 데몬에는 없다 → 화면이 입구를 감춘다). */
const TABLE = { ...require('./accounts').HANDLERS, ...require('./usage-stats').HANDLERS, ...require('./cleanup').HANDLERS };
const owns = (m) => /^task\.(acct|usage|clean|res)\./.test(m);
async function handle(method, params) {
  const h = TABLE[method];
  if (!h) throw Object.assign(new Error('알 수 없는 명령입니다: ' + method), { code: 'BAD_PARAMS' });
  return h(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
}
module.exports = { owns, handle, METHODS: Object.keys(TABLE) };
