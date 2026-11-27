'use strict';
// 봇 프로필(2026-11-27) — avatar = 마스코트 id('A1' 등, 앱 번들 그림) 또는 https 이미지 주소.
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('alert_channel', 'avatar', { type: Sequelize.STRING(300), allowNull: true });
  },
  async down(queryInterface) { await queryInterface.removeColumn('alert_channel', 'avatar'); },
};
