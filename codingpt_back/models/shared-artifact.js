module.exports = (sequelize, DataTypes) => {
  // 공유한 결과물(묶음 I #22) — 사용자가 누른 파일 하나의 사본. token 을 아는 사람만 본다. 끝나면(expires_at) 본문을 지운다.
  const SharedArtifact = sequelize.define('SharedArtifact', {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    user_id: { type: DataTypes.INTEGER, allowNull: false },
    token: { type: DataTypes.STRING(64), allowNull: false, unique: true },
    title: { type: DataTypes.STRING(200), allowNull: false },
    file_name: { type: DataTypes.STRING(200), allowNull: false },
    kind: { type: DataTypes.STRING(12), allowNull: false },            // html | markdown
    bytes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    source_key: { type: DataTypes.STRING(64), allowNull: false },      // sha256(PC·경로) — 같은 파일을 다시 공유하면 같은 링크
    source_label: { type: DataTypes.STRING(300), allowNull: true },    // 화면 표시용(작업공간 · 상대경로)
    object_key: { type: DataTypes.STRING(200), allowNull: true },
    view_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    last_viewed_at: { type: DataTypes.DATE, allowNull: true },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  }, { tableName: 'shared_artifact', timestamps: false, underscored: true });
  return SharedArtifact;
};
