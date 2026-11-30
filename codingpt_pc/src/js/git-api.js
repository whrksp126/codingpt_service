// git-api.js — Git 패널의 전송(데몬 git.repo.* · git.note.*). 작업 RPC 와 같은 통로(tasks-api.taskRpc)를 탄다.
//  변이는 op 다: 데몬이 8초 안에 끝내면 결과를, 아니면 running 을 준다 → git.repo.op 로 끝까지 기다린다.
//  전송이 끊겨 결과를 모르면 같은 opId 로 물어본다(다시 실행하지 않는다 — 데몬이 opId 로 가린다).
import { taskRpc, newOpId, hostCaps } from "./tasks-api.js";

/** 그 PC 가 Git 패널을 아는가. null = 아직 모름. */
export function hostHasGit(host) { const c = hostCaps(host); return c == null ? null : c.includes("git.v1"); }

const mapErr = (method, e) => {
  // 구 데몬은 모르는 git.* 를 BAD_PARAMS 로 거절한다(tasks.js) · 구 서버는 400.
  if (method === "git.repo.state" && (e.code === "BAD_PARAMS" || e.status === 400)) e.code = e.status === 400 ? "SERVER_NEEDS_UPDATE" : "GIT_UNSUPPORTED";
  return e;
};

export function gitCall(ctx, method, params) {
  return taskRpc(method, { cwd: ctx.cwd, ...(params || {}) }, ctx.host).catch((e) => { throw mapErr(method, e); });
}

/** 변이 1건 → 결과. 실패는 {code, message, detail} 을 단 Error. onOp(op) 은 시작한 op 를 알려 준다(취소용). */
export async function gitOp(ctx, method, params, { onOp } = {}) {
  const opId = newOpId();
  onOp?.(opId);
  let op;
  try {
    op = await gitCall(ctx, method, { ...(params || {}), opId });
  } catch (e) {
    if (e.code !== "TIMEOUT" && e.code !== "" && e.code !== "E2EE_RELAY_FAILED") throw e;
    op = { opId, state: "running" };   // 결과 불명 — 아래에서 물어본다
  }
  let misses = 0;
  const until = Date.now() + 11 * 60 * 1000;
  while (op.state === "running" && Date.now() < until) {
    try { op = await gitCall(ctx, "git.repo.op", { opId, waitMs: 8000 }); misses = 0; } catch (e) {
      if (e.code === "OP_NOT_FOUND" || ++misses > 4) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (op.state === "done") return op.result || {};
  if (op.state === "running") throw Object.assign(new Error("아직 끝나지 않았습니다"), { code: "TIMEOUT" });
  throw Object.assign(new Error(op.message || ""), { code: op.code || "GIT_FAILED", detail: op.detail || {} });
}
export const gitCancel = (ctx, opId) => gitCall(ctx, "git.repo.op", { opId, cancel: true }).catch(() => {});
