'use strict';
// 묶음 I(2026-12-02): 아티팩트 공유 링크 + 봇을 바깥(Slack·GitHub·Linear)에서 부르기.
module.exports = {
  async up(q, S) {
    await q.createTable('shared_artifact', {
      id: { type: S.BIGINT, primaryKey: true, autoIncrement: true },
      user_id: { type: S.INTEGER, allowNull: false },
      token: { type: S.STRING(64), allowNull: false, unique: true },
      title: { type: S.STRING(200), allowNull: false },
      file_name: { type: S.STRING(200), allowNull: false },
      kind: { type: S.STRING(12), allowNull: false },
      bytes: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      source_key: { type: S.STRING(64), allowNull: false },
      source_label: { type: S.STRING(300), allowNull: true },
      object_key: { type: S.STRING(200), allowNull: true },
      view_count: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      last_viewed_at: { type: S.DATE, allowNull: true },
      expires_at: { type: S.DATE, allowNull: false },
      created_at: { type: S.DATE, allowNull: false, defaultValue: S.literal('CURRENT_TIMESTAMP') },
      updated_at: { type: S.DATE, allowNull: false, defaultValue: S.literal('CURRENT_TIMESTAMP') },
    });
    await q.addIndex('shared_artifact', ['user_id', 'source_key']);
    await q.addIndex('shared_artifact', ['expires_at']);
    await q.addColumn('alert_channel', 'outside', { type: S.JSONB, allowNull: true });
    await q.createTable('bot_outside_call', {
      id: { type: S.BIGINT, primaryKey: true, autoIncrement: true },
      channel_id: { type: S.INTEGER, allowNull: false },
      user_id: { type: S.INTEGER, allowNull: false },
      provider: { type: S.STRING(12), allowNull: false },
      delivery_key: { type: S.STRING(160), allowNull: false },
      place_key: { type: S.STRING(200), allowNull: false },
      ref: { type: S.JSONB, allowNull: false, defaultValue: {} },
      who: { type: S.STRING(120), allowNull: false },
      text: { type: S.TEXT, allowNull: false },
      status: { type: S.STRING(12), allowNull: false, defaultValue: 'queued' },
      thread_id: { type: S.STRING(120), allowNull: true },
      cursor: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      answer: { type: S.TEXT, allowNull: true },
      error: { type: S.STRING(60), allowNull: true },
      created_at: { type: S.DATE, allowNull: false, defaultValue: S.literal('CURRENT_TIMESTAMP') },
      updated_at: { type: S.DATE, allowNull: false, defaultValue: S.literal('CURRENT_TIMESTAMP') },
    });
    await q.addIndex('bot_outside_call', ['channel_id', 'delivery_key'], { unique: true });
    await q.addIndex('bot_outside_call', ['channel_id', 'place_key']);
    await q.addIndex('bot_outside_call', ['status']);
  },
  async down(q) {
    await q.dropTable('bot_outside_call');
    await q.removeColumn('alert_channel', 'outside');
    await q.dropTable('shared_artifact');
  },
};
