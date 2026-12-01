module.exports = (sequelize, DataTypes) => {
  // 바깥(Slack·GitHub·Linear)에서 봇을 부른 일(묶음 I #21). status: queued | running | done | failed | stopped
  const BotOutsideCall = sequelize.define('BotOutsideCall', {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    channel_id: { type: DataTypes.INTEGER, allowNull: false },
    user_id: { type: DataTypes.INTEGER, allowNull: false },
    provider: { type: DataTypes.STRING(12), allowNull: false },
    delivery_key: { type: DataTypes.STRING(160), allowNull: false },   // 같은 배달을 두 번 하지 않는다(유일)
    place_key: { type: DataTypes.STRING(200), allowNull: false },      // 같은 스레드·이슈는 같은 AI 대화로 잇는다
    ref: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    who: { type: DataTypes.STRING(120), allowNull: false },
    text: { type: DataTypes.TEXT, allowNull: false },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'queued' },
    thread_id: { type: DataTypes.STRING(120), allowNull: true },
    cursor: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    answer: { type: DataTypes.TEXT, allowNull: true },
    error: { type: DataTypes.STRING(60), allowNull: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  }, { tableName: 'bot_outside_call', timestamps: false, underscored: true });
  return BotOutsideCall;
};
