const express = require('express');
const rateLimit = require('express-rate-limit');
const accountAuth = require('../middlewares/accountAuth');
const { successResponse, errorResponse } = require('../utils/response');
const svc = require('../services/shareService');

// 보여 주기(로그인 없음) — nginx 가 공유 주소의 /a/<token> 만 여기로 넘긴다.
const viewer = express.Router();
viewer.get('/:token', rateLimit({ windowMs: 60000, max: 120, standardHeaders: true, legacyHeaders: false }), svc.serve);

// 관리 — 앱(JWT) /api/shares · PC(deviceToken) /api/daemon/shares
const manage = express.Router();
manage.use(accountAuth);
const wrap = (fn) => async (req, res) => {
  try { return successResponse(res, await fn(req)); } catch (e) {
    if (!e.statusCode) console.warn('[share]', e && e.message);
    return errorResponse(res, Object.assign(new Error(e.statusCode ? e.message : '요청이 실패했습니다'), { publicDetail: { code: e.statusCode ? e.code : 'ERROR' } }), e.statusCode || 500);
  }
};
const uid = (req) => req.account.userId;
const writes = rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => 'sh' + req.account.userId, message: { success: false, message: '잠시 뒤 다시 시도해 주세요', detail: { code: 'RATE_LIMITED' } } });
manage.get('/', wrap(async (req) => ({ items: await svc.list(uid(req)) })));
manage.get('/source/:key', wrap(async (req) => ({ item: await svc.bySource(uid(req), req.params.key) })));
manage.post('/', writes, wrap((req) => svc.publish(uid(req), req.body || {})));
manage.patch('/:id', writes, wrap(async (req) => ({ item: await svc.update(uid(req), req.params.id, req.body || {}) })));
manage.delete('/:id', wrap((req) => svc.remove(uid(req), req.params.id)));
module.exports = { viewer, manage };
