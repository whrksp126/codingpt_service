// local-llm-view.js — 설정 › 로컬 AI. 이 PC 의 로컬 모델(Ollama)로 Claude Code 를 돌린다(작업 #36, 2026-12-10).
//  정본은 그 PC 의 데몬(local-llm.js). 판정(메모리 적합·추천·진행률)은 local-llm-model.js 한 벌(앱과 같은 규칙).
import { state } from "./state.js";
import * as S from "./state.js";
import { el, esc, btn, ask, toast } from "./git-dialogs.js";
import { taskRpc, hostHasCap, isLocalHostId } from "./tasks-api.js";
import { errText } from "./text/tasks.js";
import { openRunTerminal } from "./tasks-view.js";
import { mount, scopeHost } from "./manage-view.js";
import { loadAgents } from "./agents-view.js";
import { FIT_TEXT, fmtGB, pullPct, ctxLabel, engineLine, activePulls, modelLabel, localLaunch } from "./local-llm-model.js";
import { agentMarkHtml } from "./icons.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);

const FAIL = {
  LLM_NOT_INSTALLED: "Ollama 가 설치돼 있지 않아요",
  LLM_START_FAILED: "로컬 AI 엔진을 시작하지 못했어요",
  LLM_OFFLINE: "로컬 AI 엔진이 꺼져 있어요",
  LLM_UNSUPPORTED: "이 기능은 아직 macOS·리눅스에서만 돼요",
  CONFIRM_REQUIRED: "확인이 필요해요",
};
const fail = (e) => toast(FAIL[e && e.code] ? t(FAIL[e.code]) : (e && e.code === "LLM_HTTP" && e.message) || errText(e && e.code));

let poll = null;
export function renderLocalLlm(root) {
  if (poll) { clearTimeout(poll); poll = null; }
  mount(root, async (body, alive, redraw) => {
    const h = scopeHost();
    if (hostHasCap(h, "llm.v1") === false) { body.append(el("div", "mg-empty", esc(t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요")))); return; }
    body.innerHTML = `<div class="mg-empty">${esc(t("불러오는 중…"))}</div>`;
    let r;
    try { r = await taskRpc("task.llm.status", {}, h); } catch (e) { if (!alive()) return; body.innerHTML = ""; const d = el("div", "mg-empty", esc(t("로컬 AI 상태를 읽지 못했어요"))); d.append(btn(t("다시 시도"), "small", redraw)); body.append(d); return; }
    if (!alive()) return;
    body.innerHTML = "";
    const act = async (m, p, okMsg) => { try { const x = await taskRpc(m, p, h); if (okMsg) toast(okMsg); redraw(); return x; } catch (e) { fail(e); redraw(); return null; } };

    // ── 이 PC ──────────────────────────────────────────────────────────────
    body.append(el("div", "sm-section-title", esc(t("이 PC"))));
    const pc = el("div", "sm-card2");
    pc.append(row(t("기기"), [r.chip, `${t("메모리")} ${r.ram}GB`].filter(Boolean).join(" · ")));
    const eng = row(t("엔진"), engineLine(r, t));
    const ea = el("span", "mg-acts");
    if (!r.supported) {
      ea.append(el("span", "mg-dim", esc(t("이 기능은 아직 macOS·리눅스에서만 돼요"))));
    } else if (!r.engine.installed) {
      ea.append(btn(r.engine.canBrew ? t("Ollama 설치") : t("내려받기 페이지"), "small primary", async () => {
        if (!r.engine.canBrew) { openUrl(r.engine.download); return; }
        const ws = wsOf(h);
        if (!ws) { toast(t("먼저 그 PC 에 워크스페이스를 하나 여세요")); return; }
        try {
          const x = await taskRpc("task.llm.install", { cwd: ws.localPath || "" }, h);
          if (x && x.url) { openUrl(x.url); return; }
          if (x && x.tid != null) { S.setView("workspace"); await openRunTerminal(ws.id, x.tid, {}); toast(t("설치가 끝나면 이 화면으로 돌아와 새로고침하세요")); }
        } catch (e) { fail(e); }
      }));
    } else if (r.engine.running) {
      if (r.engine.managed) ea.append(btn(t("멈추기"), "small ghost", () => void act("task.llm.stop", {})));
    } else {
      ea.append(btn(t("시작"), "small", () => void act("task.llm.start", {}, t("로컬 AI 엔진을 켰어요"))));
    }
    eng.append(ea);
    pc.append(eng);
    if (r.config && r.config.engine === "opencode" && !(r.opencode && r.opencode.installed)) {
      pc.append(el("div", "sett-hint", esc(t("OpenCode 실행 파일을 찾지 못했어요 — 로컬 모델은 Claude Code 로 폴백해요."))));
    } else if (r.config && r.config.engine !== "opencode" && !r.claude.installed) {
      pc.append(el("div", "sett-hint", esc(t("로컬 모델은 Claude Code 로 실행해요. 설정 › 에이전트에서 Claude 를 먼저 설치하세요(로그인·구독은 필요 없어요)."))));
    }
    body.append(pc);

    // ── 받은 모델 ──────────────────────────────────────────────────────────
    if (r.engine.running) {
      body.append(el("div", "sm-section-title", esc(t("받은 모델"))));
      const box = el("div", "sm-card2");
      if (!r.models.length) box.append(el("div", "sett-hint", esc(t("아직 받은 모델이 없어요. 아래 추천 모델에서 받으세요."))));
      for (const m of r.models) {
        const ld = r.loaded.find((x) => x.tag === m.tag);
        const it = el("div", "sett-row mg-acct");
        const desc = [fmtGB(m.sizeGB), m.params, m.quant, t(FIT_TEXT[m.fit]), ld ? t("메모리에 올라감 · GPU {n}%", { n: ld.gpuPct ?? "?" }) : null].filter(Boolean).join(" · ");
        it.innerHTML = `<span class="mg-logo">${agentMarkHtml("local", { size: 18 })}</span><span class="sett-copy"><span class="sett-label">${esc(modelLabel(m.tag, r.catalog))}</span><span class="sett-desc">${esc(desc)}</span></span>`;
        const right = el("span", "mg-acts");
        right.append(btn(t("터미널에서 열기"), "small", () => openLocalTerminal(h, m.tag)));
        right.append(btn(t("시험"), "small ghost", async (ev) => {
          const b = ev.currentTarget; b.disabled = true; b.textContent = t("올리는 중…");
          try {
            const x = await taskRpc("task.llm.test", { tag: m.tag }, h);
            toast(t("응답 확인 · 초당 {n}토큰 · 적재 {s}초", { n: x.tokensPerSec ?? "?", s: x.loadSec ?? "?" }));
          } catch (e) { fail(e); }
          if (alive()) redraw();
        }));
        right.append(btn(t("지우기"), "small ghost", async () => {
          if (!(await ask({ title: "이 모델을 지울까요?", text: "{model} 파일을 이 PC 에서 지워요. 다시 쓰려면 다시 받아야 해요.", ok: "지우기" }, { vars: { model: m.tag } }))) return;
          void act("task.llm.remove", { tag: m.tag, confirm: true });
        }));
        it.append(right);
        box.append(it);
      }
      body.append(box);
    }

    // ── 추천 모델 ──────────────────────────────────────────────────────────
    if (r.engine.installed && r.supported) {
      body.append(el("div", "sm-section-title", esc(t("추천 모델"))));
      const cat = el("div", "sm-card2");
      for (const c of r.catalog) {
        const job = r.pulls.find((p) => p.tag === c.tag && !p.done);
        const lastFail = r.pulls.find((p) => p.tag === c.tag && p.done && p.error);
        const it = el("div", "sett-row");
        const tags = [fmtGB(c.sizeGB), t(FIT_TEXT[c.fit]), c.recommended ? t("이 PC 추천") : null].filter(Boolean).join(" · ");
        it.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(c.name)}</span><span class="sett-desc">${esc(t(c.desc))}</span><span class="sett-desc">${esc(tags)}</span></span>`;
        const right = el("span", "mg-acts");
        if (job) {
          const pct = pullPct(job);
          right.append(el("span", "mg-dim", esc(`${t(job.status)} ${pct == null ? "" : pct + "%"}`)));
          right.append(btn(t("취소"), "small ghost", () => void act("task.llm.cancel", { tag: c.tag })));
        } else if (c.installed) {
          right.append(el("span", "mg-dim", esc(t("받음"))));
        } else {
          const go = btn(t("받기"), c.recommended ? "small primary" : "small", async () => {
            if (c.fit === "no" && !(await ask({ title: "이 PC 메모리로는 부족해요", text: "{model} 은 약 {gb}GB 라 이 PC({ram}GB)에서는 매우 느리거나 실행되지 않을 수 있어요. 그래도 받을까요?", ok: "받기" }, { vars: { model: c.name, gb: c.sizeGB, ram: r.ram }, danger: false }))) return;
            void act("task.llm.pull", { tag: c.tag });
          });
          right.append(go);
        }
        it.append(right);
        cat.append(it);
        if (lastFail && !job) cat.append(el("div", "sett-hint", esc(t("받기 실패: {e}", { e: lastFail.error || "" }))));
      }
      body.append(cat);
    }

    // ── 설정 ───────────────────────────────────────────────────────────────
    if (r.models.length) {
      body.append(el("div", "sm-section-title", esc(t("실행 설정"))));
      const st = el("div", "sm-card2");
      // 에이전트 엔진(2026-12-12) — claude(안정) · opencode(독자 환경, TUI+채팅). 기본 claude.
      const eg = el("div", "sett-row");
      eg.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(t("에이전트 엔진"))}</span><span class="sett-desc">${esc(t("로컬 모델을 돌릴 실행 환경이에요. opencode 는 CodingPT 독자 환경(TUI·채팅)이고, claude 는 Claude Code 에 붙어요."))}</span></span>`;
      const es = el("select", "sett-select");
      es.append(new Option(t("Claude Code"), "claude"));
      if (r.opencode && r.opencode.installed) es.append(new Option("Cpt", "opencode"));
      es.value = (r.config.engine === "opencode" && r.opencode && r.opencode.installed) ? "opencode" : "claude";
      es.addEventListener("change", () => void act("task.llm.config", { engine: es.value }, t("엔진을 바꿨어요")));
      eg.append(es);
      st.append(eg);
      if (es.value === "opencode") {
        // 자동 모드(2026-12-12 P3) — 웬만한 건 알아서, 위험·중요 작업만 승인 요청.
        const oc = r.config.opencode || { auto: true, danger: null, dangerDefault: [] };
        const av = el("div", "sett-row");
        av.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(t("자동 모드"))}</span><span class="sett-desc">${esc(t("켜면 웬만한 작업은 자동으로 진행해요. 위험한 작업(아래 기준)만 승인 카드를 보내요."))}</span></span>`;
        const as = el("select", "sett-select");
        as.append(new Option(t("켜짐"), "1"), new Option(t("꺼짐"), "0"));
        as.value = oc.auto ? "1" : "0";
        as.addEventListener("change", () => void act("task.llm.config", { opencode: { auto: as.value === "1" } }, t("자동 모드를 바꿨어요")));
        av.append(as);
        st.append(av);
        if (oc.auto) {
          // 위험 기준 — 한 줄에 하나(정규식). 쉘 명령과 파일 경로 양쪽에 대조해요.
          const dv = el("div", "sett-row");
          dv.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(t("위험 작업 기준"))}</span><span class="sett-desc">${esc(t("한 줄에 하나씩 정규식이에요. 이 기준에 걸리는 작업만 승인 요청을 받아요."))}</span></span>`;
          const wrap = el("span", "mg-acts");
          const ta = el("textarea", "tk-input");
          ta.rows = 6;
          ta.value = (oc.danger && oc.danger.length ? oc.danger : (oc.dangerDefault || [])).join("\n");
          ta.style.width = "260px";
          wrap.append(ta);
          wrap.append(btn(t("저장"), "small", async () => {
            const lines = ta.value.split("\n").map((x) => x.trim()).filter(Boolean);
            const x = await act("task.llm.config", { opencode: { danger: lines.length ? lines : null } }, t("위험 기준을 저장했어요"));
            if (x) redraw();
          }));
          dv.append(wrap);
          st.append(dv);
        }
      }
      const cx = el("div", "sett-row");
      cx.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(t("컨텍스트 길이"))}</span><span class="sett-desc">${esc(t("한 번에 기억하는 대화 길이예요. 길수록 메모리를 더 써요. 이 PC 기본값: {n}", { n: ctxLabel(r.config.contextDefault) }))}</span></span>`;
      const cs = el("select", "sett-select");
      for (const n of r.config.contextChoices) cs.append(new Option(ctxLabel(n) + (n === r.config.contextDefault ? ` (${t("기본")})` : ""), String(n)));
      cs.value = String(r.config.contextLength);
      cs.addEventListener("change", () => void act("task.llm.config", { contextLength: Number(cs.value) }, t("엔진을 새 설정으로 다시 켰어요")));
      cx.append(cs);
      st.append(cx);
      body.append(st);
    }

    // ── 외부 API 연결(2026-12-13) — Cpt 엔진에서 OpenAI 호환 서버의 모델을 고른다 ───────────────────────
    if (r.config.engine === "opencode" && r.opencode && r.opencode.installed) {
      body.append(el("div", "sm-section-title", esc(t("외부 API 연결"))));
      body.append(el("div", "sm-section-note", esc(t("OpenAI 호환 주소(OpenRouter·OpenAI·LM Studio·사내 게이트웨이 등)를 연결하면 그 모델을 Cpt 터미널·채팅에서 고를 수 있어요. API 키는 이 PC 에만 저장되고 화면에는 다시 보이지 않아요."))));
      const cc = el("div", "sm-card2");
      for (const c of (r.config.connections || [])) {
        const it = el("div", "sett-row");
        it.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(c.name)}</span><span class="sett-desc">${esc(c.baseURL)} · ${esc(c.models.join(", "))}${c.hasKey ? "" : " · " + esc(t("키 없음"))}</span></span>`;
        const acts = el("span", "mg-acts");
        acts.append(btn(t("삭제"), "small ghost", async () => {
          if (!(await ask({ title: "연결을 삭제할까요?", text: "{name} 연결과 저장된 키를 지워요.", ok: "삭제" }, { vars: { name: c.name }, danger: true }))) return;
          void act("task.llm.conn.remove", { id: c.id }, t("연결을 지웠어요"));
        }));
        it.append(acts);
        cc.append(it);
      }
      const form = el("div", "sett-row");
      const mk = (ph, type) => { const i = el("input", "tk-input"); i.placeholder = ph; if (type) i.type = type; i.style.width = "220px"; i.autocomplete = "off"; i.spellcheck = false; return i; };
      const fName = mk(t("이름 (예: OpenRouter)"));
      const fUrl = mk(t("주소 (예: https://openrouter.ai/api/v1)"));
      const fKey = mk(t("API 키"), "password");
      const fModels = mk(t("모델 ID (쉼표로 구분, 소문자)"));
      const col = el("span", "mg-acts");
      col.style.flexDirection = "column"; col.style.alignItems = "flex-end"; col.style.gap = "6px";
      col.append(fName, fUrl, fKey, fModels, btn(t("연결 추가"), "small", async () => {
        const x = await act("task.llm.conn.set", { name: fName.value, baseURL: fUrl.value, apiKey: fKey.value, models: fModels.value }, t("연결을 추가했어요"));
        if (x) { fKey.value = ""; }
      }));
      form.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(t("연결 추가"))}</span><span class="sett-desc">${esc(t("모델 ID 는 서비스가 쓰는 이름 그대로 소문자로 적어요."))}</span></span>`;
      form.append(col);
      cc.append(form);
      body.append(cc);
    }
    body.append(el("div", "sm-section-note", esc(t("터미널·채팅·작업·봇·자동화에서 에이전트를 '로컬 모델' 로 고르고 받아 둔 모델 중 하나를 고르면, 그 자리만 이 PC 의 모델로 돌아요(서브에이전트도 같은 모델). 원격 승인·알림이 그대로 되고, 로그인·구독 없이 대화가 이 PC 밖으로 나가지 않아요."))));
    body.append(btn(t("상태 새로고침"), "small ghost", redraw));

    // 받는 중이면 진행률을 다시 읽는다(화면이 닫히면 멈춘다).
    if (activePulls(r).length) poll = setTimeout(() => { poll = null; if (alive()) redraw(); }, 1500);
  });
}

function row(label, value) {
  const d = el("div", "sett-row");
  d.innerHTML = `<span class="sett-copy"><span class="sett-label">${esc(label)}</span><span class="sett-desc">${esc(value || "")}</span></span>`;
  return d;
}
function wsOf(h) { return S.workspacesForDevice(h).find((w) => w.id === state.activeWsId) || S.workspacesForDevice(h)[0] || null; }
function openUrl(u) { import("./api.js").then((m) => m.api.openExternal(u)).catch(() => window.open(u, "_blank")); }

/** 활성 워크스페이스에 새 터미널을 열고 그 모델로 claude 를 띄운다(데몬이 접속 env 를 얹는다). */
async function openLocalTerminal(h, tag) {
  const ws = wsOf(h);
  if (!ws) { toast(t("먼저 그 PC 에 워크스페이스를 하나 여세요")); return; }
  if (!isLocalHostId(state, h)) { toast(t("다른 PC 의 터미널은 그 워크스페이스에서 '터미널 추가' 로 여세요")); return; }
  try { await loadAgents(false); } catch (_) { /* 메뉴 캐시만 */ }
  if (state.activeWsId !== ws.id) S.setActive(ws.id);
  S.setView("workspace");
  const wv = await import("./workspace-view.js");
  wv.smartAdd("terminal", localLaunch(`local:${tag}`));
}
