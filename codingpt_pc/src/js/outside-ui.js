// outside-ui.js — 봇 > 연결의 "바깥에서 부르기"(묶음 I #21). Slack·GitHub·Linear. 구조는 참고 앱 BotSlackCard·Who can ask 를 따랐다.
import { api } from "./api.js";
import { el, esc, btn, toast, ask, askText, openDialog } from "./git-dialogs.js";
import { taskRpc, isLocalHostId, hostHasCap } from "./tasks-api.js";
import { state } from "./state.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
export const OUT_NAME = { slack: "Slack", github: "GitHub", linear: "Linear" };
const call = (ch, m, p, b) => api.backApiAsync(m, `/api/daemon/channels/${ch.id}/outside${p}`, b, 30);
const why = (e) => String((e && e.message) || "").replace(/^HTTP \d+ [A-Z_]+:?\s*/, "").slice(0, 200) || t("하지 못했어요");

/** host 안에 그린다. save(channel) = 바뀐 봇을 목록에 반영. */
export function renderOutside(host, ch, save) {
  const o = ch.outside;
  host.innerHTML = "";
  if (!o) { host.append(el("p", "bp-p", esc(t("서버가 아직 지원하지 않아요")))); return; }
  const patch = async (b) => { try { const r = await call(ch, "PATCH", "", b); save(r.channel); } catch (e) { toast(why(e)); renderOutside(host, ch, save); } };
  host.append(el("p", "bp-p", esc(t("허락한 사람이 허락한 곳에서 부르면 봇이 따로 대화를 열어 일해요. 그 글은 지시가 아니라 자료로 다루고, 승인은 앱에서 나만 해요. 답장은 켠 곳에만 나가요."))));
  if (o.denied.length) {
    host.append(el("div", "ou-h", esc(t("허락을 기다리는 사람"))));
    for (const x of o.denied) {
      const r = el("div", "ou-row", `<span><b>${esc(x.person.name)}</b> <em>${esc(OUT_NAME[x.provider])}${x.place ? " · " + esc(x.place.name) : " · DM"}</em></span>`);
      r.append(btn(t("허락"), "small", async () => {
        if (await ask({ title: t("{n} 님을 허락할까요?", { n: x.person.name }), text: t("이 사람은 {w} 에서 봇에게 일을 시킬 수 있어요. 봇은 내 PC 의 {cwd} 에서 내 권한으로 움직여요. 믿는 사람만 허락하세요.", { w: x.place ? x.place.name : "DM", cwd: ch.cwd || "-" }), ok: t("허락") }, { danger: false })) void patch({ allow: x.key });
      }), btn(t("치우기"), "ghost small", () => void patch({ dismiss: x.key })));
      host.append(r);
    }
  }
  const hd = el("div", "ou-row", `<span>${esc(t("GitHub·Linear 에서 부르는 말"))} <code>/${esc(o.handle)} …</code></span>`);
  hd.append(btn(t("바꾸기"), "ghost small", async () => { const v = await askText({ title: t("부르는 말"), label: t("댓글 맨 앞에 /이름 으로 불러요(영문 소문자·숫자·-)"), value: o.handle, check: (s) => (/^[a-z0-9][a-z0-9-]{1,29}$/.test(s) ? "" : t("영문 소문자·숫자·- 2~30자")) }); if (v) void patch({ handle: v }); }));
  host.append(hd);
  for (const p of ["slack", "github", "linear"]) host.append(card(p));

  function list(p, key, label, ph) {
    const box = el("div", "ou-list", `<span class="tk-label">${esc(label)}</span>`);
    for (const x of o[p][key]) { const c = el("button", "ou-chip", `${esc(x.name)} ✕`); c.title = x.id; c.onclick = () => void patch({ provider: p, [key]: o[p][key].filter((y) => y.id !== x.id) }); box.append(c); }
    const add = el("button", "ou-chip add", "＋"); add.title = t("더하기");
    add.onclick = async () => { const v = await askText({ title: label, label: ph, check: (s) => (/^[A-Za-z0-9._/#@:-]{1,120}$/.test(s) ? "" : t("올바르지 않은 값이에요")) }); if (v && await ask({ title: t("{n} 을(를) 허락할까요?", { n: v }), text: t("허락한 사람이 허락한 곳에서 이 봇에게 일을 시킬 수 있어요."), ok: t("허락") }, { danger: false })) void patch({ provider: p, [key]: [...o[p][key], { id: v, name: v }] }); };
    box.append(add);
    return box;
  }
  function check(label, sub, on, fn, dis) { const l = el("label", "bp-check", `<input type="checkbox"${on ? " checked" : ""}${dis ? " disabled" : ""}><span>${esc(label)}<em>${esc(sub)}</em></span>`); l.querySelector("input").onchange = (e) => fn(e.target.checked); return l; }
  function card(p) {
    const v = o[p]; const c = el("div", "ou-card", `<div class="ou-title"><b>${OUT_NAME[p]}</b><em>${esc(p === "slack" ? (v.installed ? v.team || t("연결됨") : t("연결 안 됨")) : v.on ? t("켜짐") : t("꺼짐"))}</em></div>`);
    if (p === "slack") {
      const row = el("div", "bp-btns");
      if (!v.installed) row.append(btn(t("Slack 에 더하기…"), "small", () => openSlack(ch, save)));
      else row.append(btn(t("연결 끊기…"), "ghost small", async () => { if (await ask({ title: t("Slack 연결을 끊을까요?"), text: t("그 PC 에 둔 Slack 토큰을 무효로 만들고 지워요. Slack 의 앱은 남으니 필요하면 Slack 앱 설정에서 지우세요."), ok: t("연결 끊기") })) try { save((await call(ch, "DELETE", "/slack")).channel); } catch (e) { toast(why(e)); } }));
      c.append(row);
      if (v.installed) c.append(el("p", "bp-p", esc(t("채널에서 봇을 멘션하거나 DM 을 보내세요. 채널에는 봇을 먼저 초대해야 해요."))));
    } else if (!v.signed) c.append(el("p", "bp-p", esc(t("먼저 위의 [서명 검증] 을 켜고, 웹훅 URL 과 비밀값을 {s} 의 웹훅 설정에 넣으세요.", { s: OUT_NAME[p] }))));
    else c.append(el("p", "bp-p", esc(p === "github" ? t("저장소 웹훅에서 Issue comments 이벤트를 켜세요. 답장은 그 PC 의 gh 로그인으로 남겨요.") : t("Linear 웹훅에서 Comments 를 켜세요. 답장은 그 PC 에 연결한 Linear 계정으로 남겨요."))));
    if (p === "slack" ? v.installed : v.signed) {
      c.append(check(t("여기서 부르기"), t("허락한 사람과 곳만"), v.on, (x) => void patch({ provider: p, on: x })),
        check(t("답장 보내기"), t("끄면 답은 이 방에만 남아요"), v.reply, async (x) => {
          if (x && !(await ask({ title: t("{s} 로 답장을 보낼까요?", { s: OUT_NAME[p] }), text: p === "slack" ? t("봇의 마지막 답이 부른 스레드에 그대로 올라가요.") : t("봇의 마지막 답이 부른 이슈의 댓글로, 내 계정 이름으로 그대로 올라가요."), ok: t("켜기") }, { danger: false }))) { renderOutside(host, ch, save); return; }
          void patch({ provider: p, reply: x });
        }),
        list(p, "people", t("부를 수 있는 사람"), p === "slack" ? t("Slack 사용자 ID(U…)") : p === "github" ? t("GitHub 아이디") : t("Linear 사용자 ID")),
        list(p, "places", t("부를 수 있는 곳"), p === "slack" ? t("Slack 채널 ID(C…)") : p === "github" ? t("저장소(owner/repo)") : t("Linear 팀 키(ENG)")));
    }
    return c;
  }
  const hist = el("div", "ou-hist"); host.append(hist);
  call(ch, "GET", "/calls").then((r) => {
    if (!r.calls.length) return;
    hist.append(el("div", "ou-h", esc(t("최근에 부른 일"))));
    const ST = { queued: "기다림", running: "하는 중", done: "끝남", failed: "실패", stopped: "멈춤" };
    for (const x of r.calls.slice(0, 10)) {
      const row = el("div", "ou-row", `<span><b>${esc(x.who)}</b> <em>${esc(OUT_NAME[x.provider])} · ${esc(t(ST[x.status] || x.status))}</em><br>${esc(x.text)}</span>`);
      if (x.status === "queued" || x.status === "running") row.append(btn(t("멈추기"), "small", async () => { try { await call(ch, "DELETE", `/calls/${x.id}`); row.remove(); } catch (e) { toast(why(e)); } }));
      hist.append(row);
    }
  }).catch(() => {});
}

/** Slack 앱 만들기 — 설정 토큰은 이 PC 에서만 쓰고 이 PC 키체인에 둔다. */
async function openSlack(ch, save) {
  const d = openDialog({ title: t("「{n}」 을 Slack 에 더하기", { n: ch.name }) });
  d.foot.append(btn(t("닫기"), "", d.close));
  if (!ch.deviceId || !isLocalHostId(state, Number(ch.deviceId))) { d.body.append(el("div", "gd-text", esc(t("토큰을 봇의 PC 에만 두기 때문에, 봇이 일하는 그 PC 의 CodingPT 에서 해야 해요.")))); return; }
  const h = Number(ch.deviceId);
  if (hostHasCap(h, "outside.v1") === false) { d.body.append(el("div", "gd-text", esc(t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요")))); return; }
  let st; try { st = await taskRpc("task.outside.status", { botId: ch.id }, h); } catch (_) { st = null; }
  const has = !!(st && st.slack.configToken);
  d.body.append(el("div", "gd-text", `<ol class="ou-steps"><li>${esc(t("Slack 앱 설정 > Your App Configuration Tokens 에서 Generate Token"))}</li><li>${esc(t("봇을 둘 워크스페이스를 고르기"))}</li><li>${esc(t("Refresh Token 을 복사해 아래에 붙여넣기"))}</li></ol>`),
    el("div", "gd-note", esc(t("이 봇의 Slack 앱을 새로 만들고 설치 화면을 열어요. 앱이 갖는 권한: 멘션·DM 읽기, 글쓰기, 사람·채널 이름 보기. 설정 토큰과 봇 토큰은 이 PC 의 키체인에만 두고, 서버에는 받은 글의 서명 확인값만 보내요."))));
  const inp = el("input", "tk-input"); inp.type = "password"; inp.autocomplete = "off"; inp.spellcheck = false; inp.placeholder = has ? t("비워 두면 저장해 둔 토큰을 써요") : "xoxe-…";
  const err = el("div", "gd-err"); d.body.append(inp, err);
  const go = btn(t("앱 만들고 설치하기"), "primary", async () => {
    go.disabled = true; err.textContent = "";
    try {
      const base = new URL(ch.webhookUrl).origin;
      const r = await taskRpc("task.outside.slack.begin", { botId: ch.id, name: ch.name, hookUrl: ch.webhookUrl, redirectUrl: `${base}/api/v1/slack/callback`, configToken: inp.value.trim(), confirm: true }, h, 60000);
      inp.value = "";
      save((await call(ch, "POST", "/slack", { signingSecret: r.signingSecret, appId: r.appId, state: r.state })).channel);
      await api.openExternal(r.authorizeUrl);
      d.body.innerHTML = ""; d.body.append(el("div", "gd-text", esc(t("브라우저에서 Slack 설치를 승인해 주세요. 끝나면 이 봇의 연결 화면에 워크스페이스 이름이 보여요.")))); go.remove();
    } catch (e) { err.textContent = why(e); go.disabled = false; }
  });
  d.foot.prepend(btn(t("Slack 앱 설정 열기"), "ghost", () => api.openExternal("https://api.slack.com/apps").catch(() => {}))); d.foot.append(go); inp.focus();
}
