// ssh-view.js — 설정 > SSH 호스트(묶음 I #20). 그 PC 의 ssh 로 연결하고, 리눅스 서버에 CodingPT 서버(헤드리스)를 둔다. 구조는 Orca settings/ssh 를 따랐다.
import { api } from "./api.js";
import { el, esc, btn, toast, ask, askText, openDialog } from "./git-dialogs.js";
import { taskRpc, hostHasCap } from "./tasks-api.js";
import { errText } from "./text/tasks.js";
import { state } from "./state.js";
import { scopeHost, hostBar } from "./manage-view.js";
import { sshStateText, sshErrText } from "./ssh-model.js";
import * as i18n from "./i18n/index.js";
const t = (s, v) => i18n.t(s, v);
const fail = (e) => { const m = sshErrText(e && e.code, e && e.message); return m ? t(m) : errText(e && e.code); };

export function renderSsh(box) {
  box.innerHTML = "";
  const h = scopeHost();
  hostBar(box, () => renderSsh(box));
  const rpc = (m, p) => taskRpc("task.ssh." + m, p || {}, h);
  box.append(el("p", "gd-sub", esc(t("그 PC 의 ssh 설정과 키·에이전트로 연결해요. 키와 비밀번호는 읽거나 옮기지 않아요. 리눅스 서버에는 CodingPT 서버를 두어 PC·폰에서 바로 쓸 수 있어요."))));
  const bar = el("div", "ss-bar"); const q = el("input", "tk-input"); q.placeholder = t("호스트 찾기");
  const list = el("div", "sk-list");
  const more = btn(t("숨긴 호스트 되살리기"), "ghost small", async () => { try { set(await rpc("restore")); } catch (e) { toast(fail(e)); } });
  bar.append(q, btn(t("호스트 더하기"), "small", async () => {
    const v = await askText({ title: t("호스트 더하기"), label: t("사용자@주소 또는 ssh 설정의 이름"), placeholder: "me@example.com", check: (s) => (/^[\p{L}\p{N}_][\p{L}\p{N}._@:%+-]{0,199}$/u.test(s) ? "" : t("올바르지 않은 값이에요")) });
    if (v) try { set(await rpc("add", { host: v })); } catch (e) { toast(fail(e)); }
  }));
  box.append(bar, list);
  let data = null; const checked = new Map();
  const set = (r) => { data = r; draw(); };
  const draw = () => {
    list.innerHTML = "";
    if (!data) return;
    if (!data.hasSsh) { list.append(el("div", "gd-note", esc(t("이 PC 에 ssh 가 없어요")))); return; }
    const s = q.value.trim().toLowerCase();
    const rows = data.items.filter((x) => !x.hidden && (!s || (x.host + " " + x.label).toLowerCase().includes(s)));
    if (!rows.length) list.append(el("div", "gd-note", esc(t("호스트가 없어요. ~/.ssh/config 에 적힌 것이 자동으로 보이고, 직접 더할 수도 있어요."))));
    for (const x of rows) list.append(row(x));
    if (data.items.some((x) => x.hidden)) list.append(more);
  };
  const row = (x) => {
    const c = checked.get(x.host);
    const r = el("div", "ss-row", `<div class="ss-main"><b>${esc(x.label)}</b><em>${esc(x.source === "config" ? "~/.ssh/config" : t("직접 더함"))}${x.server ? " · " + esc(x.server.active ? t("CodingPT 서버 {v} 켜짐", { v: x.server.version || "" }) : t("CodingPT 서버 꺼짐")) : ""}</em>${c ? `<span class="ss-st ${c.state}">${esc(t(sshStateText(c.state)))}</span>` : ""}${c && c.detail ? `<pre class="ss-detail">${esc(c.detail)}</pre>` : ""}</div>`);
    const acts = el("div", "ss-acts");
    acts.append(btn(t("연결 확인"), "small", async (e) => { e.target.disabled = true; e.target.textContent = t("확인 중…"); await doCheck(x.host); }),
      btn(t("터미널"), "small", async () => {
        const ws = state.workspaces.find((w) => w.id === state.activeWsId && Number(w.hostDeviceId) === Number(h));
        try { await rpc("open", { host: x.host, cwd: ws ? ws.localPath || "" : "" }); toast(ws ? t("이 작업공간에 ssh 터미널을 열었어요") : t("홈 폴더에 ssh 터미널을 열었어요(플로팅 터미널에서 볼 수 있어요)")); } catch (e) { toast(fail(e)); }
      }),
      btn(x.server ? t("서버 관리") : t("CodingPT 서버 두기"), "small", () => void manage(x)),
      btn(t("빼기"), "ghost small", async () => { if (await ask({ title: t("목록에서 뺄까요?"), text: t("{h} 를 이 목록에서만 빼요. ssh 설정 파일과 그 서버에 설치한 것은 그대로예요.", { h: x.host }), ok: t("빼기") })) try { set(await rpc("remove", { host: x.host })); } catch (e) { toast(fail(e)); } }));
    r.append(acts);
    return r;
  };
  async function doCheck(host) {
    let c;
    try { c = await rpc("check", { host }); } catch (e) { toast(fail(e)); draw(); return null; }
    if ((c.state === "unknown" || c.state === "changed") && c.key) {
      const changed = c.state === "changed";
      const ok = await ask({ title: changed ? t("호스트 키가 바뀌었어요") : t("처음 보는 호스트예요"),
        text: (changed ? t("{h} 의 키가 전에 저장한 것과 달라요. 서버를 새로 만들었을 때도 그렇지만, 누군가 가로채는 것일 수도 있어요. 서버 관리자에게 지문을 확인하기 전에는 받아들이지 마세요. 받아들이면 known_hosts 의 옛 키를 새 키로 바꿉니다(옛 파일은 .old 로 남아요).", { h: host }) : t("{h} 에 처음 연결해요. 서버의 지문이 아래와 같은지 확인하세요. 맞으면 known_hosts 에 더합니다.", { h: host })) + `\n\n${c.key.type} ${c.key.fp}`, ok: changed ? t("새 키로 바꾸기") : t("이 지문이 맞아요") }, { danger: changed });
      if (ok) try { c = await rpc("trust", { host, fp: c.key.fp, confirm: true, replace: changed }); } catch (e) { toast(fail(e)); }
    }
    checked.set(host, c); draw();
    return c;
  }
  async function manage(x) {
    const d = openDialog({ title: t("CodingPT 서버 — {h}", { h: x.label }), wide: true });
    d.body.append(el("div", "gd-sub", esc(t("그 서버를 살펴보는 중…"))));
    const c = await doCheck(x.host);
    if (!c || c.state !== "ok") { d.body.innerHTML = ""; d.body.append(el("div", "gd-text", esc(c ? t(sshStateText(c.state)) : t("연결하지 못했어요")))); if (c && c.detail) d.body.append(el("pre", "ss-detail", esc(c.detail))); d.foot.append(btn(t("닫기"), "", d.close)); return; }
    const show = async () => {
      d.body.innerHTML = ""; d.foot.innerHTML = "";
      let p; try { p = await rpc("plan", { host: x.host }); } catch (e) { d.body.append(el("div", "gd-err", esc(fail(e)))); d.foot.append(btn(t("닫기"), "", d.close)); return; }
      const f = p.facts;
      d.body.append(el("div", "gd-sub", esc([`${f.user}@${f.name}`, `${f.os} ${f.arch}`, f.node ? "node " + f.node : "", f.installed ? t("설치됨 {v}", { v: f.version || "" }) : t("설치 안 됨"), f.installed ? (f.active ? t("켜짐") : t("꺼짐")) : ""].filter(Boolean).join(" · "))));
      if (p.blockers.length) { d.body.append(el("div", "ou-h", esc(t("먼저 할 일")))); for (const b of p.blockers) d.body.append(el("div", "gd-note", esc(t(b)))); }
      d.body.append(el("div", "ou-h", esc(p.update ? t("업데이트하면 그 서버에서 하는 일") : t("설치하면 그 서버에서 하는 일"))), el("ol", "ou-steps", p.steps.map((s) => `<li>${esc(t(s.text))}</li>`).join("")));
      if (f.installed) {
        d.foot.append(btn(t("지우기…"), "danger", async () => {
          if (!(await ask({ title: t("그 서버에서 CodingPT 서버를 지울까요?"), text: t("멈춘 뒤 ~/.codingpt-server 폴더와 사용자 서비스, 연결 정보(~/.codingpt/daemon.json)를 지워요. 작업 폴더·기록(~/.codingpt 의 나머지)과 돌고 있는 터미널은 남아요. 계정의 기기 목록에서는 따로 빼야 해요."), ok: t("지우기") }))) return;
          try { void follow(await rpc("uninstall", { host: x.host, confirm: true })); } catch (e) { toast(fail(e)); }
        }), btn(t("기록"), "ghost", async () => { try { const r = await rpc("service", { host: x.host, action: "log" }); const l = openDialog({ title: t("서버 기록"), wide: true }); l.body.append(el("pre", "ss-log", esc(r.log || t("비어 있음")))); l.foot.append(btn(t("닫기"), "", l.close)); } catch (e) { toast(fail(e)); } }),
        btn(f.active ? t("멈추기") : t("켜기"), "", async (e) => {
          if (f.active && !(await ask({ title: t("CodingPT 서버를 멈출까요?"), text: t("이 서버가 PC·폰에서 오프라인이 됩니다. 돌고 있는 터미널(tmux)은 그대로예요."), ok: t("멈추기") }))) return;
          e.target.disabled = true; try { await rpc("service", { host: x.host, action: f.active ? "stop" : "start", confirm: true }); void show(); void load(); } catch (er) { toast(fail(er)); e.target.disabled = false; }
        }));
      }
      const go = btn(p.update ? t("업데이트") : t("확인했어요, 설치"), "primary", async () => { go.disabled = true; try { void follow(await rpc("install", { host: x.host, planId: p.planId, confirm: true })); } catch (e) { toast(fail(e)); void show(); } });
      go.disabled = !!p.blockers.length;
      d.foot.append(btn(t("닫기"), "", d.close), go);
    };
    const follow = async (o) => {
      d.body.innerHTML = ""; d.foot.innerHTML = "";
      const st = el("div", "gd-sub"); const pair = el("div"); const log = el("pre", "ss-log"); d.body.append(st, pair, log);
      const stop = btn(t("멈추기"), "", () => void rpc("op", { opId: o.opId, cancel: true }).catch(() => {}));
      d.foot.append(stop, btn(t("닫기"), "", d.close));
      let shown = "";
      for (;;) {
        st.textContent = o.state === "running" ? t("하는 중: {s}", { s: t(o.step || "준비") }) : o.state === "done" ? t("끝났어요") : o.state === "stopped" ? t("멈췄어요") : t("실패했어요: {m}", { m: (o.error && o.error.message) || "" });
        log.textContent = o.log.join("\n"); log.scrollTop = log.scrollHeight;
        if (o.pair && o.pair.code !== shown) {
          shown = o.pair.code; pair.innerHTML = "";
          pair.append(el("div", "gd-text", esc(t("이 계정에 연결을 승인해 주세요. 코드 {c}", { c: o.pair.code }))), btn(t("브라우저에서 승인"), "primary", async () => { try { await api.openExternal(await api.desktopLoginUrl(o.pair ? o.pair.code : shown)); } catch (_) { toast(t("열지 못했어요")); } }));
        } else if (!o.pair) pair.innerHTML = "";
        if (o.state !== "running") break;
        await new Promise((ok) => setTimeout(ok, 1500));
        if (!document.body.contains(log)) return;
        try { o = await rpc("op", { opId: o.opId }); } catch (e) { if (e && e.code === "NOT_FOUND") return; }
      }
      stop.remove();
      d.foot.append(btn(t("돌아가기"), "", () => void show())); void load();
    };
    void show();
  }
  const load = async () => {
    if (hostHasCap(h, "ssh.v1") === false) { list.innerHTML = ""; list.append(el("div", "gd-note", esc(t("그 PC 의 CodingPT 앱을 업데이트하면 쓸 수 있어요")))); return; }
    try { set(await rpc("list")); } catch (e) { list.innerHTML = ""; list.append(el("div", "gd-note", esc(fail(e)))); }
  };
  q.oninput = draw; list.append(el("div", "gd-note", esc(t("불러오는 중…")))); void load();
}
