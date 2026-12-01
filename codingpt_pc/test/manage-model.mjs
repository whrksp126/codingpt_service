// 설정 검색 · 정리 선택 · 앱 복사본 대조(순수).
import assert from "node:assert";
import fs from "node:fs";
import * as M from "../src/js/manage-model.js";
const rows = [
  { key: "a", tier: "ready", needsForce: false, kb: 10, kind: "task", branch: "x", fp: "1", warns: [] },
  { key: "b", tier: "review", needsForce: true, kb: 20, kind: "task", branch: "y", fp: "2", warns: ["dirty"], dirty: 2 },
  { key: "c", tier: "blocked", needsForce: false, kb: 5, fp: "3", warns: [] },
];
assert.deepEqual(M.defaultPick(rows), ["a"]);
assert.deepEqual(M.defaultPick([{ ...rows[1], tier: "ready" }]), []);
const p = M.removePlan(rows, ["a", "b", "c"]);
assert.equal(p.picked.length, 2); assert.equal(p.risky.length, 1);
assert.deepEqual(p.items, [{ key: "a", fp: "1", force: false }, { key: "b", fp: "2", force: true }]);
const r = M.searchSettings([{ key: "n", label: "알림", entries: [{ title: "알림음" }] }, { key: "m", label: "모양", keywords: ["알림"] }], "알림");
assert.deepEqual(r.map((x) => x.key), ["n", "m"]); assert.deepEqual(r[0].hits, ["알림음"]);
assert.equal(M.searchSettings([], " "), null);
assert.equal(M.heatCells([], 4, Date.now()).length > 21, true);
assert.deepEqual(M.taskAgentsOf([{ id: "claude" }, { id: "opencode" }, { id: "copilot", promptArg: true }]).map((a) => a.id), ["claude", "copilot"]);
assert.equal(M.notifKind({ kind: "approval_request" }), "needs"); assert.equal(M.notifKind({ kind: "task_ready" }), "done"); assert.equal(M.notifKind({ source: "osc" }), "bell");
const body = (s) => s.slice(s.indexOf("// ── 공용"));
const app = new URL("../../../codingpt_app/src/workspace/manage/manageModel.ts", import.meta.url);
if (fs.existsSync(app)) assert.equal(body(fs.readFileSync(app, "utf8")), body(fs.readFileSync(new URL("../src/js/manage-model.js", import.meta.url), "utf8")));
console.log("manage-model OK");
