// share-ui.js — 공유(묶음 I #22): 파일에서 링크 만들기 + 설정 > 공유한 파일. 구조는 참고 앱 ArtifactPublishButton·ArtifactsPage 를 따랐다.
import { api } from "./api.js";
import { el, esc, btn, toast, ask, openDialog } from "./git-dialogs.js";
import { icons } from "./icons.js";
import { SHARE_DAYS, SHARE_MAX, SECRET_LABEL, scanSecrets, shareKind, localRefs, shareTitle, shareSource, leftText, sizeText } from "./share-model.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const call = (m, p, b) => api.backApiAsync(m, "/api/daemon/shares" + p, b, 60);
const why = (e) => { const s = String((e && e.message) || e || ""); return /TOO_LARGE|413/.test(s) ? t("2MB 까지 공유할 수 있어요") : /TOO_MANY/.test(s) ? t("공유 중인 것이 너무 많아요. 먼저 거두세요") : /HTTP 404/.test(s) ? t("서버가 아직 공유를 지원하지 않아요") : t("하지 못했어요"); };
export const shareable = (path) => !!shareKind(path || "");
async function sha256(s) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
const dayOpts = (cur) => SHARE_DAYS.map((d) => `<option value="${d}"${d === cur ? " selected" : ""}>${esc(t("{n}일 뒤", { n: d }))}</option>`).join("");
async function copy(url) { try { await navigator.clipboard.writeText(url); toast(t("링크를 복사했어요")); } catch (_) { toast(t("복사하지 못했어요")); } }
export async function revoke(item) {
  if (!(await ask({ title: t("공유를 거둘까요?"), text: t("「{n}」 링크를 바로 볼 수 없게 되고, 서버에 올라간 사본을 지웁니다. 내 파일은 그대로예요.", { n: item.title }), ok: t("거두기") }))) return false;
  try { await call("DELETE", `/${item.id}`); toast(t("거뒀어요")); return true; } catch (e) { toast(why(e)); return false; }
}

/** o = { path, host, label, read():Promise<string> } */
export async function openShare(o) {
  const name = o.path.split("/").pop(); const kind = shareKind(o.path);
  const d = openDialog({ title: t("링크로 공유") });
  d.body.append(el("div", "gd-sub", esc(t("확인하는 중…"))));
  let text, key, item = null;
  try {
    [text, key] = await Promise.all([o.read(), sha256(shareSource(o.host, o.path))]);
    item = (await call("GET", `/source/${key}`)).item;
  } catch (e) { d.body.innerHTML = ""; d.body.append(el("div", "gd-err", esc(why(e)))); d.foot.append(btn(t("닫기"), "", d.close)); return; }
  const bytes = new TextEncoder().encode(text).length;
  const draw = () => {
    d.body.innerHTML = ""; d.foot.innerHTML = "";
    if (!text || bytes > SHARE_MAX) { d.body.append(el("div", "gd-text", esc(text ? t("2MB 까지 공유할 수 있어요") : t("빈 파일이에요")))); d.foot.append(btn(t("닫기"), "", d.close)); return; }
    d.body.append(el("p", "gd-text", esc(item ? t("이 링크를 아는 사람은 누구나 공유한 사본을 볼 수 있어요. 파일을 고쳐도 [새 내용으로 바꾸기] 를 누를 때까지 사본은 그대로예요.") : t("지금 이 파일의 사본을 링크로 올려요. 링크를 아는 사람은 로그인 없이 누구나 볼 수 있어요."))));
    const refs = localRefs(text, kind);
    const rows = el("div", "sh-facts", [[t("공개되는 것"), `${esc(name)} · ${kind === "html" ? "HTML" : "Markdown"} · ${sizeText(bytes)}`], [t("볼 수 있는 사람"), esc(t("링크를 아는 누구나"))], ...(item ? [[t("끝나는 때"), `${esc(new Date(item.expiresAt).toLocaleString())} · ${esc(t(leftText(item.expiresAt, Date.now()).key, leftText(item.expiresAt, Date.now()).vars))}`], [t("본 횟수"), String(item.views)]] : [])].map(([a, b]) => `<div><span>${esc(a)}</span><b>${b}</b></div>`).join(""));
    d.body.append(rows);
    if (refs) d.body.append(el("div", "gd-note", esc(t("옆에 있는 파일 {n}개(그림·스타일 등)는 함께 올라가지 않아요.", { n: refs }))));
    const found = scanSecrets(text);
    let ack = null;
    if (found.length) {
      const w = el("label", "sh-warn", `<input type="checkbox"><span>${esc(t("비밀값처럼 보이는 것이 있어요"))}: ${found.map((f) => esc(t(SECRET_LABEL[f.kind]) + " " + t("({n}번째 줄)", { n: f.line }))).join(", ")}. ${esc(t("그래도 공개합니다"))}</span>`);
      ack = w.querySelector("input"); d.body.append(w);
    }
    const days = el("label", "tk-field", `<span class="tk-label">${esc(item ? t("바꾸면 끝나는 때") : t("끝나는 때"))}</span><select class="tk-input">${dayOpts(7)}</select>`);
    d.body.append(days);
    const err = el("div", "gd-err");
    if (item) {
      const r = el("div", "sh-link", `<code>${esc(item.url)}</code>`);
      const c = el("button", "ic-btn", icons.copy({ size: 14 })); c.title = t("링크 복사"); c.onclick = () => void copy(item.url);
      const x = el("button", "ic-btn", icons.external({ size: 14 })); x.title = t("링크 열기"); x.onclick = () => api.openExternal(item.url).catch(() => {});
      r.append(c, x); d.body.append(r);
    }
    d.body.append(err);
    const go = btn(item ? t("새 내용으로 바꾸기") : t("링크 만들기"), "primary", async () => {
      go.disabled = true; err.textContent = "";
      try {
        const r = await call("POST", "", { sourceKey: key, title: shareTitle(text, kind, name), fileName: name, sourceLabel: o.label || o.path, kind, content: text, days: Number(days.querySelector("select").value), confirm: true });
        item = r.item; toast(r.change === "created" ? t("공유했어요") : t("바꿨어요")); if (r.change === "created") void copy(item.url); draw();
      } catch (e) { err.textContent = why(e); go.disabled = false; }
    });
    const sync = () => { go.disabled = !!ack && !ack.checked; };
    if (ack) ack.onchange = sync; sync();
    if (item) d.foot.append(btn(t("거두기"), "danger", async () => { if (await revoke(item)) { item = null; draw(); } }));
    d.foot.append(btn(t("닫기"), "", d.close), go);
  };
  draw();
}

/** 설정 > 공유한 파일 */
export function renderShares(host) {
  host.innerHTML = "";
  host.append(el("p", "gd-sub", esc(t("HTML·Markdown 파일에서 [링크로 공유] 를 누르면 여기 쌓여요. 링크를 아는 사람은 누구나 볼 수 있고, 언제든 거둘 수 있어요."))));
  const q = el("input", "tk-input"); q.placeholder = t("공유한 파일 찾기");
  const list = el("div", "sk-list"); host.append(q, list);
  let items = null;
  const draw = () => {
    list.innerHTML = "";
    if (!items) return;
    const s = q.value.trim().toLowerCase();
    const rows = items.filter((x) => !s || `${x.title} ${x.fileName} ${x.sourceLabel || ""}`.toLowerCase().includes(s));
    if (!rows.length) { list.append(el("div", "gd-note", esc(items.length ? t("맞는 것이 없어요") : t("공유한 파일이 없어요")))); return; }
    for (const x of rows) {
      const l = leftText(x.expiresAt, Date.now());
      const r = el("div", "sh-row" + (x.expired ? " off" : ""), `<div class="sh-main"><b>${esc(x.title)}</b><span>${esc([x.sourceLabel, sizeText(x.bytes), t("{n}번 봄", { n: x.views })].filter(Boolean).join(" · "))}</span></div><em>${esc(x.expired ? t("끝남") : t(l.key, l.vars))}</em>`);
      const acts = el("div", "sh-acts");
      const ib = (ic, title, fn) => { const b = el("button", "ic-btn", ic); b.title = title; b.onclick = fn; acts.append(b); };
      if (!x.expired) {
        ib(icons.copy({ size: 14 }), t("링크 복사"), () => void copy(x.url));
        ib(icons.external({ size: 14 }), t("링크 열기"), () => api.openExternal(x.url).catch(() => {}));
        ib(icons.refresh({ size: 14 }), t("7일 뒤로 늘리기"), async () => { try { await call("PATCH", `/${x.id}`, { days: 7 }); void load(); } catch (e) { toast(why(e)); } });
      }
      ib(icons.trash({ size: 14 }), x.expired ? t("기록 지우기") : t("거두기"), async () => { if (await revoke(x)) void load(); });
      r.append(acts); list.append(r);
    }
  };
  const load = async () => { try { items = (await call("GET", "")).items; draw(); } catch (e) { list.innerHTML = ""; list.append(el("div", "gd-note", esc(why(e)))); } };
  q.oninput = draw; list.append(el("div", "gd-note", esc(t("불러오는 중…")))); void load();
}
