'use strict';
// 봇이 쓸 모델(2026-12-11) — Claude·Codex 의 모델 별칭/ID 또는 로컬 모델(`local:<ollama 태그>`). null = 그 에이전트 기본값.
module.exports = {
  async up(q, S) {
    await q.addColumn('alert_channel', 'agent_model', { type: S.STRING(120), allowNull: true });
  },
  async down(q) {
    await q.removeColumn('alert_channel', 'agent_model');
  },
};
