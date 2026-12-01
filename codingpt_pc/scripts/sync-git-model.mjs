// git-model.js → 앱 gitModel.ts (첫 구분선 아래를 글자 그대로). 앱 쪽은 타입 검사를 끄고 쓴다(gitTypes.ts 가 타입을 준다).
import fs from "node:fs";
const src = new URL("../src/js/git-model.js", import.meta.url);
const dst = new URL("../../../codingpt_app/src/workspace/git/gitModel.ts", import.meta.url);
const s = fs.readFileSync(src, "utf8");
const body = s.slice(s.indexOf("// ── 공용"));
fs.writeFileSync(dst, `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/git-model.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${body}`);

{
  const src2 = new URL("../src/js/conv-extra.js", import.meta.url);
  const dst2 = new URL("../../../codingpt_app/src/workspace/conv/convExtra.ts", import.meta.url);
  const t = fs.readFileSync(src2, "utf8");
  fs.writeFileSync(dst2, `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/conv-extra.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
{
  const t = fs.readFileSync(new URL("../src/js/start-model.js", import.meta.url), "utf8");
  fs.writeFileSync(new URL("../../../codingpt_app/src/workspace/start/startModel.ts", import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/start-model.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
{
  const t = fs.readFileSync(new URL("../src/js/auto-model.js", import.meta.url), "utf8");
  fs.mkdirSync(new URL("../../../codingpt_app/src/workspace/auto/", import.meta.url), { recursive: true });
  fs.writeFileSync(new URL("../../../codingpt_app/src/workspace/auto/autoModel.ts", import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/auto-model.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
{
  const t = fs.readFileSync(new URL("../src/js/manage-model.js", import.meta.url), "utf8");
  fs.mkdirSync(new URL("../../../codingpt_app/src/workspace/manage/", import.meta.url), { recursive: true });
  fs.writeFileSync(new URL("../../../codingpt_app/src/workspace/manage/manageModel.ts", import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/manage-model.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
{
  const t = fs.readFileSync(new URL("../src/js/preview-docs.js", import.meta.url), "utf8");
  fs.writeFileSync(new URL("../../../codingpt_app/src/workspace/ide/previewDocs.ts", import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/preview-docs.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
{
  const t = fs.readFileSync(new URL("../src/js/plugins/plugin-model.js", import.meta.url), "utf8");
  fs.mkdirSync(new URL("../../../codingpt_app/src/workspace/plugins/", import.meta.url), { recursive: true });
  fs.writeFileSync(new URL("../../../codingpt_app/src/workspace/plugins/pluginModel.ts", import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/plugins/plugin-model.js. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
for (const [from, dir, to] of [["browser-model.js", "browser", "browserModel.ts"], ["share-model.js", "share", "shareModel.ts"], ["ssh-model.js", "ssh", "sshModel.ts"]]) {
  const t = fs.readFileSync(new URL("../src/js/" + from, import.meta.url), "utf8");
  fs.mkdirSync(new URL(`../../../codingpt_app/src/workspace/${dir}/`, import.meta.url), { recursive: true });
  fs.writeFileSync(new URL(`../../../codingpt_app/src/workspace/${dir}/${to}`, import.meta.url), `// @ts-nocheck\n// ⚠ 자동 복사본 — 정본은 codingpt_pc/src/js/${from}. 여기서 고치지 말고 그쪽에서 scripts/sync-git-model.mjs 를 돌린다.\n/* eslint-disable */\n${t.slice(t.indexOf("// ── 공용"))}`);
}
