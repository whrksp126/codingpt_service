// crew-strip.js — 코디네이터 터미널 위의 워커 띠(Orca orchestration crew). 누르면 그 워커를 가리키는 글이 입력칸에 들어가고,
//  오른쪽 화살표는 워커 터미널을 연다. 답을 기다리는 워커는 앞으로 온다.
import { state } from "./state.js";
import { icons, agentMarkHtml } from "./icons.js";
import { agentGlyphHtml } from "./agent-glyph.js";
import { workerGlyph, visibleWorkers, runTitle } from "./orch-model.js";
import { mentionText } from "./start-model.js";
import * as i18n from "./i18n/index.js";
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const folded = new Set();   // runId

function runOf(host, cwd, win) {
  const b = state.orch.byHost[String(Number(host))];
  return ((b && b.runs) || []).find((r) => r.state === "active" && r.coordinator && r.coordinator.tid === win && (r.coordinator.cwd || "") === (cwd || "")) || null;
}
/** → 띠 요소 | null(코디네이터가 아니거나 워커가 없다). insert(text) = 그 터미널 입력칸에 넣기. */
export function buildCrewStrip({ host, cwd, win, insert, redraw }) {
  const h = host != null ? host : (state.daemon ? state.daemon.deviceId : null);
  if (h == null || typeof win !== "number") return null;
  const run = runOf(h, cwd, win);
  const ws = run ? visibleWorkers(run) : [];
  if (!ws.length) return null;
  const wait = ws.filter((w) => w.question).length;
  const box = document.createElement("div");
  box.className = "crew" + (folded.has(run.id) ? " folded" : "");
  const head = document.createElement("button");
  head.className = "crew-h";
  head.innerHTML = `${folded.has(run.id) ? icons.chevronRight({ size: 12 }) : icons.chevronDown({ size: 12 })}<span>${esc(runTitle(run) || i18n.t("워커"))}</span><span class="crew-n">${ws.length}</span>${wait ? `<span class="crew-w">${esc(i18n.t("답 기다림 {n}", { n: wait }))}</span>` : ""}`;
  head.addEventListener("click", () => { if (folded.has(run.id)) folded.delete(run.id); else folded.add(run.id); redraw?.(); });
  box.append(head);
  if (folded.has(run.id)) return box;
  const list = document.createElement("div");
  list.className = "crew-l";
  for (const w of ws.slice().sort((a, b) => (b.question ? 1 : 0) - (a.question ? 1 : 0))) {
    const row = document.createElement("div");
    row.className = "crew-r";
    const m = document.createElement("button");
    m.className = "crew-m";
    m.title = i18n.t("이 워커를 가리켜 말하기");
    const line = w.question ? i18n.t("답 기다림") + " · " + w.question.text : (w.result && w.result.summary) || w.phase || "";
    m.innerHTML = `${agentGlyphHtml(workerGlyph(w.uiState))}<span class="crew-a">${agentMarkHtml(w.agent || "claude", { size: 13 }) || ""}</span><span class="crew-t">${esc(w.title || w.dispatchId)}</span><span class="crew-s${w.question ? " warn" : ""}">${esc(String(line).split("\n")[0])}</span>`;
    m.addEventListener("pointerdown", (e) => e.preventDefault());   // 포커스를 입력칸에 둔다
    m.addEventListener("click", () => insert?.(mentionText(w)));
    const op = document.createElement("button");
    op.className = "crew-o"; op.title = i18n.t("터미널 열기");
    op.innerHTML = icons.chevronRight({ size: 13 });
    op.addEventListener("click", () => {
      if (w.question) import("./orch-view.js").then((v) => v.openOrchSheet({ host: h, runId: run.id }));
      else import("./orch-view.js").then((v) => v.openWorkerTerminal(h, w));
    });
    row.append(m, op); list.append(row);
  }
  box.append(list);
  return box;
}
