// Monaco 묶음 입구 — PC 편집기가 파일을 처음 열 때만 동적으로 불러온다(외부 CDN 없음, 워커도 앱 안).
import * as monaco from "monaco-editor/esm/vs/editor/editor.main.js";
import { typescriptDefaults, javascriptDefaults, JsxEmit } from "monaco-editor/esm/vs/language/typescript/monaco.contribution.js";
export { monaco, typescriptDefaults, javascriptDefaults, JsxEmit };
