// ssh-model.js — SSH 호스트 화면 글(묶음 I #20). 순수. 앱은 자동 복사본(sshModel.ts).
// ── 공용
export function sshStateText(s) {
  return { ok: "연결돼요", unknown: "처음 보는 호스트 키예요", changed: "호스트 키가 바뀌었어요", revoked: "폐기된 호스트 키예요. 연결하지 마세요", auth: "로그인하지 못했어요. 비밀번호나 키 암호가 필요하면 [터미널] 로 연결하거나 ssh-agent 에 키를 넣어 주세요", unreachable: "닿지 않아요. 주소와 네트워크를 확인하세요" }[s] || "연결하지 못했어요";
}
/** 데몬 코드 → 글. 모르는 코드는 빈 글(화면이 공용 표를 쓴다). */
export function sshErrText(code, message) {
  const c = String(code || "");
  const m = { HOST_KEY_MISMATCH: "확인한 지문과 지금 지문이 달라요. 다시 확인해 주세요", HOST_KEY_CHANGED: "호스트 키가 바뀌었어요", PLAN_CHANGED: "확인한 뒤 그 서버의 상태가 바뀌었어요. 다시 확인해 주세요", BUSY: "이 호스트에서 이미 하는 일이 있어요", NOT_INSTALLED: "그 서버에 설치되어 있지 않아요", SSH_MISSING: "이 PC 에 ssh 가 없어요", NO_SERVER: "이 PC 가 서버에 연결되어 있지 않아요", TOO_MANY: "호스트가 너무 많아요" }[c];
  if (m) return m;
  if (c === "BLOCKED" || c === "REMOTE_FAILED" || c === "NO_PACKAGE") return String(message || "").slice(0, 300) || "그 서버에서 실패했어요";
  if (/^SSH_/.test(c)) return sshStateText(c.slice(4).toLowerCase());
  return "";
}
