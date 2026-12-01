// 미리보기 묶음 — 다이어그램(mermaid: PC 조각 + 폰 문자열)·PDF(pdf.js: 안드로이드 전용 문자열). `npm run build:preview`
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
const here = path.dirname(new URL(import.meta.url).pathname);
const app = path.resolve(here, "../../../../codingpt_app/src/workspace/ide");
const out = path.join(here, "../../src/vendor/mermaid");
fs.rmSync(out, { recursive: true, force: true });
const common = { bundle: true, minify: true, target: ["safari15", "chrome87"], legalComments: "none", logLevel: "error" };
await build({ ...common, entryPoints: { mermaid: path.join(here, "mermaid.js") }, format: "esm", splitting: true, outdir: out, chunkNames: "c/[name]-[hash]" });
fs.copyFileSync(path.join(here, "../node_modules/mermaid/LICENSE"), path.join(out, "LICENSE.mermaid.txt"));
const str = async (entry, name, note) => {
  const r = await build({ ...common, entryPoints: [path.join(here, entry)], format: "iife", write: false });
  const js = r.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  fs.writeFileSync(path.join(app, name), `// 생성 파일 — 손대지 말 것. 정본: codingpt_service/codingpt_pc/editor/preview (npm run build:preview). ${note}\n/* eslint-disable */\nexport const JS: string = ${JSON.stringify(js)};\n`);
  console.log(name, (js.length / 1e6).toFixed(1) + "MB");
};
await str("mermaid-iife.js", "mermaidBundle.generated.ts", "mermaid (MIT)");
await str("pdf.js", "pdfBundle.generated.ts", "pdf.js (Apache-2.0)");
