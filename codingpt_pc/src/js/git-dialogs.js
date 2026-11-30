// git-dialogs.js — Git 패널의 확인·입력 대화상자 · 에이전트에게 보내기. 모양은 작업 시트(.wv-sheet)와 같다.
import { state } from "./state.js";
import * as S from "./state.js";
import { api } from "./api.js";
import { icons, agentMarkHtml } from "./icons.js";
import { newOpId } from "./tasks-api.js";
import * as i18n from "./i18n/index.js";
import { errorText } from "./git-model.js";

const t = (s, v) => i18n.t(s, v || undefined);
export const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export function el(tag, cls, html) { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; }

/** 대화상자 틀. onClose 는 어떤 길로 닫혀도 한 번 불린다. */
export function openDialog({ title, wide, onClose }) {
  const overlay = el("div", "wv-sheet-overlay gd-overlay");
  const box = el("div", "wv-sheet gd" + (wide ? " wide" : ""));
  box.setAttribute("role", "dialog");
  const head = el("div", "wv-sheet-title");
  head.textContent = title;
  const body = el("div", "gd-body");
  const foot = el("div", "gd-foot");
  box.append(head, body, foot);
  overlay.append(box);
  const prevFocus = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
    try { prevFocus?.focus?.(); } catch (_) { /* noop */ }
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === "Tab") {
      const f = [...box.querySelectorAll("button:not([disabled]),input,textarea,select")];
      if (!f.length) return;
      const i = f.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
    }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  document.body.append(overlay);
  return { body, foot, close, head };
}
export function btn(label, cls, onClick) {
  const b = el("button", "btn " + (cls || ""));
  b.type = "button";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}
/** 예/아니오 → Promise<boolean>. spec = {title,text,ok,vars} (원문), danger 기본 true. */
export function ask(spec, { vars, danger = true } = {}) {
  const v = { ...(spec.vars || {}), ...(vars || {}) };
  return new Promise((resolve) => {
    let out = false;
    const d = openDialog({ title: t(spec.title, v), onClose: () => resolve(out) });
    const p = el("div", "gd-text"); p.textContent = t(spec.text, v); d.body.append(p);
    const ok = btn(t(spec.ok, v), danger ? "danger solid" : "primary", () => { out = true; d.close(); });
    d.foot.append(btn(t("취소"), "", d.close), ok);
    ok.focus();
  });
}
/** 한 줄 입력 → Promise<string|null>. */
export function askText({ title, label, value = "", placeholder = "", ok, check }) {
  return new Promise((resolve) => {
    let out = null;
    const d = openDialog({ title, onClose: () => resolve(out) });
    const l = el("label", "gd-label"); l.textContent = label || "";
    const i = el("input", "tk-input"); i.value = value; i.placeholder = placeholder; i.spellcheck = false;
    const err = el("div", "gd-err");
    const go = () => { const s = i.value.trim(); const why = s ? check?.(s) : " "; if (why) { err.textContent = why.trim(); return; } out = s; d.close(); };
    i.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); go(); } });
    d.body.append(l, i, err);
    d.foot.append(btn(t("취소"), "", d.close), btn(ok || t("확인"), "primary", go));
    i.focus(); i.select();
  });
}
export function toast(msg, action) {
  document.querySelectorAll(".wv-toast.git").forEach((n) => n.remove());
  const d = el("div", "wv-toast git");
  const s = el("span"); s.textContent = msg; d.append(s);
  if (action) { const b = el("button", "wv-toast-act"); b.textContent = action.label; b.addEventListener("click", () => { d.remove(); action.run(); }); d.append(b); }
  document.body.append(d);
  requestAnimationFrame(() => d.classList.add("show"));
  setTimeout(() => { d.classList.remove("show"); setTimeout(() => d.remove(), 220); }, action ? 10000 : 3000);
}

// ── 에이전트에게 보내기 ───────────────────────────────────────────────────────
const under = (cwd, root) => cwd === root || String(cwd || "").startsWith(root + "/");
/** 이 워크스페이스에서 지금 돌고 있는 에이전트 터미널. */
export function agentTargets(ws) {
  const root = ws.localPath || "";
  const titleOf = (win) => {
    const rt = S.wsRuntime(ws.id);
    let name = "";
    const walk = (n) => { if (!n) return; if (n.first) { walk(n.first); walk(n.second); return; } for (const x of n.tabs || []) if (x.win === win && x.title) name = x.title; };
    walk(rt && rt.layout);
    return name;
  };
  return S.listAgentSnaps().filter((s) => s.agent && s.state !== "gone" && (s.host === 0 || Number(s.host) === Number(ws.hostDeviceId)) && under(s.cwd, root))
    .map((s) => ({ kind: "term", id: `t:${s.cwd}|${s.win}`, cwd: s.cwd, win: s.win, agent: s.agent, label: titleOf(s.win) || t("터미널 {n}", { n: s.win }), state: s.state }));
}
async function chatTargets(ws, gate) {
  if (gate !== true) return [];
  try {
    const r = await api.convList({ cwd: ws.localPath || "", limit: 8 }, ws.hostDeviceId);
    const d = (r && (r.data || r)) || {};
    return (d.threads || []).map((x) => ({ kind: "chat", id: "c:" + x.id, threadId: x.id, agent: x.agent, label: x.title || t("채팅"), state: x.state }));
  } catch (_) { return []; }
}
/**
 * 보낼 글을 보여 주고(고칠 수 있다) 고른 에이전트에게 보낸다. → Promise<boolean>(보냈는가)
 *  자동으로 보내지 않는다 — 사용자가 글과 받을 쪽을 보고 누른다.
 */
export function sendToAgent(ws, { title, text, load, note }) {
  return new Promise((resolve) => {
    let sent = false;
    const d = openDialog({ title, wide: true, onClose: () => resolve(sent) });
    const ta = el("textarea", "tk-input gd-prompt"); ta.rows = 12; ta.spellcheck = false;
    const listEl = el("div", "gd-targets");
    const status = el("div", "gd-err");
    const sub = el("div", "gd-sub"); sub.textContent = note || t("보낼 글을 확인하고 받을 에이전트를 고르세요");
    let targets = []; let pick = null; let gate = null;
    const send = btn(t("보내기"), "primary", () => void go());
    const copy = btn(t("글 복사"), "", async () => { try { await navigator.clipboard.writeText(ta.value); copy.textContent = t("복사함"); } catch (_) { status.textContent = t("복사하지 못했습니다"); } });
    const paint = () => {
      listEl.innerHTML = "";
      for (const x of targets) {
        const r = el("button", "gd-target" + (pick === x.id ? " on" : ""));
        r.type = "button"; r.setAttribute("role", "radio"); r.setAttribute("aria-checked", String(pick === x.id));
        r.innerHTML = `${x.agent ? agentMarkHtml(x.agent, { size: 15 }) || icons.terminal({ size: 15 }) : icons.plus({ size: 15 })}<span class="gd-target-nm">${esc(x.label)}</span><span class="gd-target-st">${esc(x.kind === "new" ? "" : x.kind === "chat" ? t("채팅") : x.state === "working" ? t("작업 중") : x.state === "permission" ? t("승인 대기") : t("입력 대기"))}</span>`;
        r.addEventListener("click", () => { pick = x.id; paint(); });
        listEl.append(r);
      }
      if (!targets.length) listEl.append(el("div", "gd-sub", esc(t("이 폴더에서 돌고 있는 에이전트가 없습니다. 터미널에서 에이전트를 켜거나 글을 복사하세요"))));
      send.disabled = !pick || !ta.value.trim();
    };
    ta.addEventListener("input", paint);
    const go = async () => {
      const x = targets.find((y) => y.id === pick);
      const body = ta.value.trim();
      if (!x || !body) return;
      send.disabled = true; status.textContent = t("보내는 중…");
      try {
        if (x.kind === "term") await api.chatInput({ cwd: x.cwd, tid: x.win, text: body, submit: true, ...(ws.hostDeviceId != null ? { hostDeviceId: ws.hostDeviceId } : {}) });
        else if (x.kind === "chat") await api.convSend({ threadId: x.threadId, clientId: newOpId(), text: body, hold: true }, ws.hostDeviceId);
        else {
          const r = await api.convCreate({ cwd: ws.localPath || "", clientId: newOpId(), text: body }, ws.hostDeviceId);
          const th = ((r && (r.data || r)) || {}).thread;
          if (th && state.activeWsId === ws.id) (await import("./workspace-view.js")).openConvTab(th.id, th.title || "");
        }
        sent = true;
        toast(t("에이전트에게 보냈습니다"));
        d.close();
      } catch (e) { status.textContent = t("보내지 못했습니다") + " — " + String((e && e.message) || e); send.disabled = false; }
    };
    d.body.append(sub, ta, listEl, status);
    d.foot.append(copy, el("span", "gd-grow"), btn(t("취소"), "", d.close), send);
    ta.value = text || "";
    void (async () => {
      const wv = await import("./workspace-view.js");
      gate = wv.convGate(ws);
      targets = agentTargets(ws);
      pick = (targets.find((x) => x.state !== "working") || targets[0] || {}).id || null;
      paint();
      const chats = await chatTargets(ws, gate);
      targets = [...targets, ...chats, ...(gate === true ? [{ kind: "new", id: "new", label: t("새 채팅에서 시작") }] : [])];
      if (!pick) pick = (targets[0] || {}).id || null;
      paint();
      if (load) {
        ta.placeholder = t("글을 준비하는 중…"); ta.disabled = true;
        try { ta.value = await load(); } catch (e) { status.textContent = t(errorText(e)); }
        ta.disabled = false; ta.placeholder = "";
        paint();
      }
      ta.focus();
    })();
  });
}
