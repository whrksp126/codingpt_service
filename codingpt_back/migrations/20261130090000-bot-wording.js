'use strict';
// 알림 채널 → 봇: 예전 방에 남은 시스템 문구를 봇 말로 바꾼다(2026-11-30). 봇·웹훅 URL·대화는 그대로 이어 쓴다(지우지 않는다).
module.exports = {
  async up(q) {
    await q.sequelize.query("UPDATE alert_channel_message SET body = '외부 서비스가 이 봇을 만들었어요' WHERE role = 'system' AND body = '외부 서비스가 이 채널을 만들었어요'");
    await q.sequelize.query("UPDATE alert_channel_message SET body = '봇을 만들었어요' WHERE role = 'system' AND body = '채널을 만들었어요'");
    await q.sequelize.query("UPDATE alert_channel_message SET body = '봇이 일할 PC·폴더를 먼저 정하세요' WHERE role = 'system' AND body = '이 채널에 AI 가 일할 PC·폴더를 먼저 정하세요'");
  },
  async down() { /* 문구만 바꾼다 — 되돌릴 것 없음 */ },
};
