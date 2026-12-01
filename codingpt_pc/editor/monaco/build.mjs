// PC Monaco 번들 — src/vendor/monaco/ 에 조각(ESM)·워커(IIFE)·글꼴·한국어 문구를 만든다. `npm run build:monaco`
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, "../../src/vendor/monaco");
const nm = path.join(here, "../node_modules");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const common = { bundle: true, minify: true, target: ["safari15"], legalComments: "none", logLevel: "error" };
await build({ ...common, entryPoints: { monaco: path.join(here, "entry.js") }, format: "esm", splitting: true, outdir: out, chunkNames: "c/[name]-[hash]", assetNames: "[name]-[hash]", loader: { ".ttf": "file" } });
const esm = path.join(nm, "monaco-editor/esm/vs");
await build({ ...common, format: "iife", outdir: path.join(out, "w"), entryPoints: {
  editor: path.join(esm, "editor/editor.worker.js"),
  json: path.join(esm, "language/json/json.worker.js"),
  css: path.join(esm, "language/css/css.worker.js"),
  html: path.join(esm, "language/html/html.worker.js"),
  ts: path.join(esm, "language/typescript/ts.worker.js"),
  textmate: path.join(here, "textmate.worker.js"),
} });
fs.copyFileSync(path.join(nm, "vscode-oniguruma/release/onig.wasm"), path.join(out, "w/onig.wasm"));
fs.copyFileSync(path.join(nm, "monaco-editor/esm/nls.messages.ko.js"), path.join(out, "nls.ko.js"));
fs.copyFileSync(path.join(nm, "monaco-editor/LICENSE"), path.join(out, "LICENSE.monaco.txt"));
const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
console.log("monaco", (size(out) / 1e6).toFixed(1) + "MB");
