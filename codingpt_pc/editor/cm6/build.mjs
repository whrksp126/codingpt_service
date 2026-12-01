// 폰 편집기(CodeMirror 6) 번들 → 앱 소스(생성 파일). `npm run build:cm6`
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
const here = path.dirname(new URL(import.meta.url).pathname);
const r = await build({ entryPoints: [path.join(here, "index.js")], bundle: true, minify: true, format: "iife", write: false, target: ["safari15", "chrome87"], legalComments: "none" });
const js = r.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
fs.writeFileSync(path.resolve(here, "../../../../codingpt_app/src/components/module/ide/cm6Bundle.generated.ts"), "// 생성 파일 — 손대지 말 것. 정본: codingpt_service/codingpt_pc/editor/cm6 (npm run build:cm6). CodeMirror 6 (MIT)\n/* eslint-disable */\nexport const CM6_JS = " + JSON.stringify(js) + ";\n");
console.log("cm6", (js.length / 1024).toFixed(0) + "KB");
