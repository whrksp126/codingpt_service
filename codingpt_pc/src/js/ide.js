// ide.js — pane 내장 IDE(VS Code 근사). 파일트리(아이콘·컨텍스트메뉴·DnD·검색) + 에디터 그룹 + 저장.
//  PC 앱이 같은 머신이라 Rust fs 커맨드로 로컬 파일을 직접 다룬다(홈 jail).
//  에디터는 "그룹"으로 분할된다(트리는 하나 공유, 오른쪽 편집 영역만 여러 그룹으로 나눔 — VS Code editor groups).
import { api } from "./api.js";
import { icons } from "./icons.js";
import { fileIcon, folderIcon } from "./fileicons.js";
import * as T from "./tiling.js";
import { Doc, Editor } from "./editor/editor.js";
import { termTargetAt, shq, insertIntoTerminal } from "./os-drop.js";
import { basename, dirname, joinPath, splitSegs } from "./path-utils.js";
import * as PV from "./preview-kind.js";
import * as PVV from "./preview-views.js";
import { openShare, shareable } from "./share-ui.js";
import { state as appState } from "./state.js";
import { editorFor } from "./plugins/plugin-runtime.js";
import { PluginFrame } from "./plugins/plugin-frame.js";
import * as RV from "./review-view.js";
import { buildTreeStatus, statusOf, statusSig, clickSelect, topLevel } from "./tree-status.js";
import { tx as pvTx } from "./text/index.js";
import { FILE_PREVIEW_TEXT } from "./text/file-preview.js";
import { REVIEW_TEXT } from "./text/review.js";
import * as i18n from './i18n/index.js';
import { jobMark, noteSlow } from "./stall-monitor.js";
const FPT = pvTx(FILE_PREVIEW_TEXT);
// 마크다운은 **채팅과 같은 렌더러**를 쓴다 — 같은 문서가 두 곳에서 다르게 보이면 안 되고,
//  이미 안전 이스케이프가 검증된 코드다(새 렌더러를 들이면 XSS 표면이 하나 더 생긴다).
import { escapeHtml as pvEsc } from "./chat-md.js";

const CM = window.CodeMirror;   // 옛 편집기의 찾기(아래 _runFind)만 쓴다 — 편집은 editor/editor.js 뒤에서

// `/`·`\` 양쪽 인식(path-utils) — `/` 경로에선 종전 split("/") 구현과 동일 결과(계약 5).
const baseName = (p) => basename(p) || p;
const parentOf = (p) => dirname(p);
const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ── 전역 미저장 상태 — 앱 종료 가드용. dirty 전이 때마다 Rust(set_ide_dirty)에 미러한다. ──
const _ideInstances = new Set();
let _lastDirtyFlag = null;
export function ideDirtyPaths() {
  const seen = new Set();
  for (const inst of _ideInstances) for (const g of inst.groups.values()) for (const f of g.open)
    if (f.dirty) seen.add(f.path);
  return [...seen];
}
function syncGlobalDirty() {
  const flag = ideDirtyPaths().length > 0;
  if (flag === _lastDirtyFlag) return;
  _lastDirtyFlag = flag;
  api.setIdeDirty(flag).catch(() => { /* 구 버전 브리지 등 — 가드 없이 기존 동작 */ });
}

const shareHost = () => (appState.daemon && appState.daemon.deviceId != null ? Number(appState.daemon.deviceId) : null);
export class IdeView {
  constructor(localPath, body, opts = {}) {
    this.root = (localPath || "").replace(/\/+$/, "");
    this.body = body;
    this.opts = opts; // { openPath, paneId, fs(원격 전송 어댑터), ... }
    // 파일 전송 계층 — 기본=로컬 fsapi, 원격 워크스페이스면 back 릴레이 어댑터(remote-fs.js) 주입.
    this.fs = opts.fs || api;
    this.groups = new Map(); // id → { id, open:[{path,doc,dirty}], active, cm, wrap, tabsBar, tablist, editorHost, empty }
    this.egRoot = null; // 에디터 그룹 타일링 트리(leaf=group, branch={dir,ratio,first,second})
    this.activeGroupId = null;
    this._gseq = 0;
    this.expanded = new Set([this.root]);
    this.selectedPath = null; // 트리에서 키보드로 선택된 행(Return=이름변경·화살표 이동 대상)
    //  여러 개 선택(⌘ 클릭 · ⇧ 클릭 · ⇧ 화살표) — selectedPath 는 그중 "마지막으로 누른 것"(키보드 포커스·기준점).
    this.selected = new Set();
    this.selAnchor = null;
    //  git 표시(변경 글자·무시 흐림) — opts.gitFiles() 가 주는 데몬 git.files 결과. 없거나 저장소가 아니면 표시 없음.
    this._git = buildTreeStatus(null);
    this._gitSig = "";
    this.searchScope = null; // "폴더에서 찾기" — 검색을 그 폴더 안으로 좁힌다
    this.treeVisible = true;
    this.tree = null;
    this.searchTree = null;
    this.query = "";
    this._searchToken = 0;
    this._searchTimer = null;
    this._build();
    api.debugLog(`[ide] mode=${opts.treeOnly ? "tree" : opts.single ? "file" : "legacy"} path=${opts.openPath || ""}`);
    // 외부 변경 리컨실러 — 다른 기기(모바일 IDE)/터미널/에이전트가 바꾼 파일을 열린 버퍼에 반영.
    //  로컬 디스크 직결이라 워처 없이 저비용 폴링: dirty 아닌 열린 파일만 다시 읽어 달라지면 교체.
    this._reloadingExternal = false;
    //  원격(릴레이)은 호출당 서버 왕복이라 주기를 완화(열린 버퍼 1.2s → 4s).
    this._syncTimer = setInterval(() => { this._reconcileDisk().catch(() => {}); }, this.fs.remote ? 4000 : 1200);
    // 자동 저장(VS Code afterDelay) — 타이핑이 멈추고 800ms 뒤 디스크 기록 → 다른 기기에 곧바로 반영.
    this._autoTimers = new Map(); // path → timeout
    _ideInstances.add(this); // 앱 종료 가드의 전역 dirty 집계 대상
  }

  get activeGroup() { return this.groups.get(this.activeGroupId) || this.groups.values().next().value; }
  _openFilesAll() { return [...this.groups.values()].flatMap((g) => g.open); }

  _build() {
    const wrap = document.createElement("div");
    wrap.className = "ide";
    this.treeEl = document.createElement("div");
    this.treeEl.className = "ide-tree";
    this.treeW = 230;
    this.treeEl.style.width = this.treeW + "px";
    this.resizer = document.createElement("div");
    this.resizer.className = "ide-resizer";
    this._wireResizer();
    this.mainEl = document.createElement("div");
    this.mainEl.className = "ide-main";
    this.editorAreaEl = document.createElement("div");
    this.editorAreaEl.className = "ide-editor-area";
    this.mainEl.append(this.editorAreaEl);
    wrap.append(this.treeEl, this.resizer, this.mainEl);
    this.body.appendChild(wrap);
    // 2026-10 IDE 해체: 파일 트리는 메인 영역 왼쪽 패널(treeOnly), 파일은 다른 pane 과 같은 등급의 파일 pane(single).
    if (this.opts.treeOnly) {
      wrap.classList.add("ide-tree-only");
      this.resizer.style.display = "none";
      this.mainEl.style.display = "none";
      this.treeEl.style.width = "";
    } else if (this.opts.single) {
      wrap.classList.add("ide-single");
      this.treeVisible = false;
      this.treeEl.style.display = "none";
      this.resizer.style.display = "none";
    }

    const g0 = this._makeGroup();
    this.egRoot = g0;
    this.activeGroupId = g0.id;
    this._renderEditorArea();

    // 트리 빈 공간 포함 전체 우클릭 → 루트 컨텍스트 메뉴.
    this.treeEl.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".ide-node") || e.target.closest(".ide-tree-hdr")) return;
      e.preventDefault();
      this._menu(e, { path: this.root, dir: true });
    });
  }

  // ── 에디터 그룹(타일링 트리) ──
  _makeGroup() {
    const g = { id: "g" + ++this._gseq, open: [], active: -1 };
    g.wrap = document.createElement("div");
    g.wrap.className = "eg";
    g.tabsBar = document.createElement("div");
    g.tabsBar.className = "ide-tabs";
    g.tablist = document.createElement("div");
    g.tablist.className = "ide-tablist";
    // 파일 탭 바 맨 우측 = 탐색기(파일 트리) 토글 — pane 헤더 대신 IDE 안에 둬서
    //  IDE 가 다른 pane 의 혼합 탭으로 들어가도 항상 보인다(독립 pane/혼합 탭 무관).
    g.treeToggle = document.createElement("button");
    g.treeToggle.className = "ide-tabtoggle"; // 액티브(색) 표시 제거 — 채운/빈 아이콘으로만 구분
    g.treeToggle.title = i18n.t('탐색기 토글');
    // 열림=채운 아이콘, 닫힘=빈 아이콘.
    g.treeToggle.innerHTML = icons[this.treeVisible ? "sidebarFilled" : "sidebar"]({ size: 15 });
    g.treeToggle.addEventListener("click", (e) => { e.stopPropagation(); this.toggleTree(); });
    // 파일 pane(single) = pane 헤더가 곧 파일 탭이다 — 안쪽 파일 탭 줄·탐색기 토글은 없다(pane 안 pane 금지).
    if (this.opts.single) { g.treeToggle.style.display = "none"; g.tabsBar.style.display = "none"; }
    g.tabsBar.append(g.tablist, g.treeToggle);
    g.editorHost = document.createElement("div");
    g.editorHost.className = "ide-editor";
    g.empty = document.createElement("div");
    g.empty.className = "ide-empty";
    g.empty.textContent = i18n.t('왼쪽에서 파일을 선택하세요');
    // 미리보기 자리 — 에디터와 **형제**로 두고 한 번에 하나만 보인다(CodeMirror 를 없애지 않는다:
    //  텍스트로 돌아올 때 다시 만들면 스크롤·커서·linkedDoc 공유가 전부 리셋된다).
    g.previewHost = document.createElement("div");
    g.previewHost.className = "ide-preview";
    g.previewHost.style.display = "none";
    // 미리보기 ⇄ 원문 토글 — 터미널의 TUI⇄채팅 토글과 **같은 모양·같은 자리**(본문 우측 상단),
    //  사용자 확정 2026-08-04. 종전엔 미리보기 위에 제목+[원문 보기] 바가 한 줄 있었는데,
    //  원문으로 가면 그 바가 통째로 사라져 **되돌아올 길이 없었다**(사용자 신고).
    //  ★ 이 노드는 한 번만 만들고 절대 remove 하지 않는다 — 매 렌더마다 다시 만들면 mousedown
    //   타깃이 mouseup 전에 소멸해 WebKit 이 click 을 아예 발화하지 않는다(pane.js 의 같은 함정을
    //   그대로 답습하지 않기 위한 것). 숨김은 `.hidden` 클래스로만.
    g.modeBtn = document.createElement("button");
    g.modeBtn.className = "ide-mode-toggle hidden";
    g.modeBtn.type = "button";
    g._modeGlyph = "";
    g.modeBtn.addEventListener("click", (e) => { e.stopPropagation(); this._togglePreviewMode(g); });
    g.shareBtn = document.createElement("button");
    g.shareBtn.className = "ide-mode-toggle ide-share hidden"; g.shareBtn.type = "button";
    g.shareBtn.title = i18n.t("링크로 공유"); g.shareBtn.innerHTML = icons.link({ size: 15 });
    g.shareBtn.addEventListener("click", (e) => { e.stopPropagation(); const f = g.open[g.active]; if (f) this._share(f.path, f.dirty); });
    // 플러그인 편집기 자리 — 틀(iframe)은 다시 붙이면 새로 읽히므로 미리보기처럼 지웠다 그리지 않는다.
    g.pluginHost = document.createElement("div");
    g.pluginHost.className = "ide-plugin";
    g.pluginHost.style.display = "none";
    g.wrap.append(g.tabsBar, g.editorHost, g.previewHost, g.pluginHost, g.empty, g.modeBtn, g.shareBtn);
    g.ed = new Editor(g.editorHost, {
      save: () => this.save(),
      focus: () => this._setActiveGroup(g.id),
      notice: (m) => this._toast(m),
      change: () => {
        this._markDirty(g);
        // 가상 문서(diff)는 자동 저장 경로에 절대 태우지 않는다(읽기 전용 — setValue 갱신만 발생).
        if (!this._reloadingExternal) { const f = g.open[g.active]; if (f && !f.virtual) this._scheduleAutosave(f.path); }
      },
    });
    g.wrap.addEventListener("mousedown", () => this._setActiveGroup(g.id), true);
    g.editorHost.style.display = "none";
    this.groups.set(g.id, g);
    return g;
  }

  _renderEditorArea() {
    this.editorAreaEl.innerHTML = "";
    if (this.egRoot) this.editorAreaEl.appendChild(this._buildEg(this.egRoot));
    // 트리 토글은 최상단-우측 그룹에만 하나 — 분할해도 그룹마다 중복 표시하지 않는다(위쪽 오른쪽).
    const toggleId = this.egRoot ? T.topRightLeafId(this.egRoot) : null;
    this.groups.forEach((g) => { if (g.treeToggle) g.treeToggle.style.display = g.id === toggleId ? "" : "none"; });
    setTimeout(() => this.groups.forEach((g) => g.ed.refresh()), 0);
  }

  _buildEg(node) {
    if (!node.dir) {
      // leaf = 그룹
      node.wrap.style.flex = "1 1 0";
      node.wrap.classList.toggle("focused", node.id === this.activeGroupId && this.groups.size > 1);
      return node.wrap;
    }
    const box = document.createElement("div");
    box.className = "eg-split eg-split-" + node.dir;
    const firstWrap = document.createElement("div");
    firstWrap.className = "eg-child";
    firstWrap.style.flexBasis = node.ratio * 100 + "%";
    firstWrap.appendChild(this._buildEg(node.first));
    const div = document.createElement("div");
    div.className = "eg-divider eg-divider-" + node.dir;
    const secondWrap = document.createElement("div");
    secondWrap.className = "eg-child";
    secondWrap.style.flexBasis = (1 - node.ratio) * 100 + "%";
    secondWrap.appendChild(this._buildEg(node.second));
    this._wireEgDivider(div, box, firstWrap, secondWrap, node);
    box.append(firstWrap, div, secondWrap);
    return box;
  }

  // 에디터 그룹 분할선 폭/높이 조절.
  _wireEgDivider(divEl, box, firstWrap, secondWrap, node) {
    divEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const rect = box.getBoundingClientRect();
      const horiz = node.dir === "h";
      divEl.setPointerCapture(e.pointerId);
      const move = (ev) => {
        let r = horiz ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
        r = Math.max(0.12, Math.min(0.88, r));
        node.ratio = r;
        firstWrap.style.flexBasis = r * 100 + "%";
        secondWrap.style.flexBasis = (1 - r) * 100 + "%";
      };
      const up = (ev) => {
        divEl.removeEventListener("pointermove", move);
        divEl.removeEventListener("pointerup", up);
        divEl.removeEventListener("lostpointercapture", up);
        try { divEl.releasePointerCapture(ev.pointerId); } catch (_) {}
        this.groups.forEach((g) => g.ed.refresh());
      };
      divEl.addEventListener("pointermove", move);
      divEl.addEventListener("pointerup", up);
      divEl.addEventListener("lostpointercapture", up);
    });
  }

  _setActiveGroup(id) {
    if (!this.groups.has(id)) return;
    this.activeGroupId = id;
    this.groups.forEach((g) => g.wrap.classList.toggle("focused", g.id === id && this.groups.size > 1));
  }

  toggleTree() {
    this.treeVisible = !this.treeVisible;
    this.treeEl.style.display = this.treeVisible ? "" : "none";
    this.resizer.style.display = this.treeVisible ? "" : "none";
    // 모든 그룹의 탭바 토글 아이콘 동기화(트리는 IDE 하나 공유) — 채운/빈 아이콘으로 표현.
    this.groups.forEach((g) => { if (g.treeToggle) g.treeToggle.innerHTML = icons[this.treeVisible ? "sidebarFilled" : "sidebar"]({ size: 15 }); });
    setTimeout(() => this.groups.forEach((g) => g.ed.refresh()), 0);
  }

  // ── 파일 내부 검색(⌘F/Ctrl+F) — 활성 에디터 그룹 위 플로팅 위젯 ──
  openSearch() {
    const g = this.activeGroup;
    if (!g) return;
    if (g.editorHost.style.display === "none") return;
    if (g.ed.find()) return;      // Monaco 는 자기 찾기(바꾸기·정규식 포함)를 쓴다
    if (this._find && this._find.group === g) { this._find.input.focus(); this._find.input.select(); return; }
    this.closeSearch();
    const bar = document.createElement("div");
    bar.className = "ide-find";
    bar.innerHTML = `
      <span class="ide-find-ic">${icons.search({ size: 13 })}</span>
      <input class="ide-find-input" type="text" placeholder="${i18n.t('파일 내 검색')}" />
      <span class="ide-find-count">0/0</span>
      <button class="ide-find-btn" data-a="prev" title="${i18n.t('이전 (⇧Enter)')}">${icons.chevronUp({ size: 14 })}</button>
      <button class="ide-find-btn" data-a="next" title="${i18n.t('다음 (Enter)')}">${icons.chevronDown({ size: 14 })}</button>
      <button class="ide-find-btn" data-a="close" title="${i18n.t('닫기 (Esc)')}">${icons.x({ size: 14 })}</button>`;
    g.wrap.appendChild(bar);
    const input = bar.querySelector(".ide-find-input");
    const countEl = bar.querySelector(".ide-find-count");
    this._find = { group: g, bar, input, countEl, marks: [], activeMark: null, matches: [], idx: -1 };
    input.addEventListener("input", () => this._runFind());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this._stepFind(e.shiftKey ? -1 : 1); }
      else if (e.key === "Escape") { e.preventDefault(); this.closeSearch(); }
    });
    bar.querySelector('[data-a="prev"]').addEventListener("click", () => { this._stepFind(-1); input.focus(); });
    bar.querySelector('[data-a="next"]').addEventListener("click", () => { this._stepFind(1); input.focus(); });
    bar.querySelector('[data-a="close"]').addEventListener("click", () => this.closeSearch());
    const sel = g.ed.selection();
    if (sel && sel.length < 100 && !/\n/.test(sel)) input.value = sel;
    setTimeout(() => { input.focus(); input.select(); if (input.value) this._runFind(); }, 0);
  }

  _clearFindMarks() {
    const f = this._find;
    if (!f) return;
    f.marks.forEach((m) => { try { m.clear(); } catch (_) {} });
    f.marks = [];
    if (f.activeMark) { try { f.activeMark.clear(); } catch (_) {} f.activeMark = null; }
  }

  _runFind() {
    const f = this._find;
    if (!f) return;
    const cm = f.group.ed.cm;
    if (!cm) { this.closeSearch(); return; }
    const q = f.input.value;
    this._clearFindMarks();
    f.matches = [];
    f.idx = -1;
    if (!q) { f.countEl.textContent = "0/0"; return; }
    let cur, guard = 0;
    try { cur = cm.getSearchCursor(q, { line: 0, ch: 0 }, { caseFold: true }); } catch (_) { return; }
    while (cur.findNext() && guard < 5000) {
      guard++;
      const from = cur.from(), to = cur.to();
      f.matches.push({ from, to });
      f.marks.push(cm.markText(from, to, { className: "cm-find-match" }));
    }
    if (!f.matches.length) { f.countEl.textContent = "0/0"; return; }
    const head = cm.getCursor("from");
    let start = f.matches.findIndex((m) => CM.cmpPos(m.from, head) >= 0);
    if (start < 0) start = 0;
    this._gotoFind(start);
  }

  _stepFind(dir) {
    const f = this._find;
    if (!f || !f.matches.length) return;
    let i = f.idx + dir;
    if (i < 0) i = f.matches.length - 1;
    if (i >= f.matches.length) i = 0;
    this._gotoFind(i);
  }

  _gotoFind(i) {
    const f = this._find;
    const cm = f.group.ed.cm;
    if (!cm) { this.closeSearch(); return; }
    if (f.activeMark) { try { f.activeMark.clear(); } catch (_) {} f.activeMark = null; }
    f.idx = i;
    const m = f.matches[i];
    try { f.activeMark = cm.markText(m.from, m.to, { className: "cm-find-active" }); } catch (_) {}
    cm.setSelection(m.from, m.to);
    cm.scrollIntoView({ from: m.from, to: m.to }, 80);
    f.countEl.textContent = `${i + 1}/${f.matches.length}`;
  }

  closeSearch() {
    if (!this._find) return;
    this._clearFindMarks();
    const g = this._find.group;
    this._find.bar.remove();
    this._find = null;
    try { g.ed.focus(); } catch (_) {}
  }

  _wireResizer() {
    this.resizer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = this.treeEl.getBoundingClientRect().width;
      this.resizer.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing-col");
      const move = (ev) => {
        const w = Math.max(150, Math.min(560, startW + (ev.clientX - startX)));
        this.treeW = w;
        this.treeEl.style.width = w + "px";
      };
      const up = (ev) => {
        this.resizer.removeEventListener("pointermove", move);
        this.resizer.removeEventListener("pointerup", up);
        this.resizer.removeEventListener("lostpointercapture", up);
        document.body.classList.remove("resizing-col");
        try { this.resizer.releasePointerCapture(ev.pointerId); } catch (_) {}
        this.groups.forEach((g) => g.ed.refresh());
      };
      this.resizer.addEventListener("pointermove", move);
      this.resizer.addEventListener("pointerup", up);
      this.resizer.addEventListener("lostpointercapture", up);
    });
  }

  async mount() {
    await this._reload();
    if (this.opts.openPath) {
      const p = this.opts.openPath;
      this.opts.openPath = null;
      this.openFile(p).catch?.(() => {});
    }
  }
  async _reload() {
    try {
      this.tree = await this.fs.fsTree(this.root, 4);
      this.searchTree = null;
      this._renderTree();
      void this._refreshGit();
    } catch (e) {
      this.treeEl.innerHTML = `<div class="ide-err">${esc(String(e))}</div>`;
    }
  }

  /** git 표시를 다시 받는다 — 바뀐 때만 트리 본문을 다시 그린다(이름 고치는 중이면 건드리지 않는다). */
  async _refreshGit() {
    if (!this.opts.gitFiles || this._gitBusy) return;
    this._gitBusy = true;
    jobMark("treeGit");
    try {
      const res = await this.opts.gitFiles(this.root);
      const sig = statusSig(res);
      if (sig === this._gitSig && !!(res && res.repo) === this._git.repo) return;
      this._gitSig = sig;
      const t0 = performance.now();
      this._git = buildTreeStatus(res);
      if (this.bodyEl && !this.bodyEl.querySelector(".ide-rename-input") && !(this.query || "").trim()) {
        const top = this.bodyEl.scrollTop;
        const hadFocus = this.bodyEl.contains(document.activeElement);
        this._renderBody();
        this.bodyEl.scrollTop = top;
        if (hadFocus) this._focusSelected();
      }
      noteSlow("treeGit", performance.now() - t0);
    } catch (_) { /* 구 데몬·오프라인 — 표시 없이 둔다 */ } finally { this._gitBusy = false; }
  }
  _rel(path) { return this.root ? (path.startsWith(this.root + "/") ? path.slice(this.root.length + 1) : "") : path; }
  /** 이 행에 한 동작이 닿는 대상 — 그 행이 여러 개 선택 안에 있으면 선택 전부(안쪽 것은 뺀다), 아니면 그 행 하나. */
  _targets(n) {
    if (!this.selected.has(n.path) || this.selected.size < 2) return [n];
    return topLevel(this.selected).filter((p) => p !== this.root).map((p) => this._findNode(p) || { path: p, name: baseName(p), dir: false });
  }
  _paintSelection() {
    if (!this.bodyEl) return;
    this.bodyEl.querySelectorAll(".ide-node.selected").forEach((r) => r.classList.remove("selected"));
    for (const p of this.selected) this.bodyEl.querySelector(`.ide-node[data-path="${cssEsc(p)}"]`)?.classList.add("selected");
  }

  // ── 트리 ──
  _renderTree() {
    this.treeEl.innerHTML = "";
    const hdr = document.createElement("div");
    hdr.className = "ide-tree-hdr";
    const title = document.createElement("span");
    title.className = "ide-tree-title";
    title.textContent = baseName(this.root) || "workspace";
    const acts = document.createElement("div");
    acts.className = "ide-tree-acts";
    const mini = (iconFn, label, fn) => {
      const b = document.createElement("button");
      b.className = "ide-mini"; b.title = label; b.innerHTML = iconFn({ size: 14 });
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    acts.append(
      mini(icons.plus, i18n.t('새 파일'), () => this._startCreate(this.root, false)),
      mini(icons.folder, i18n.t('새 폴더'), () => this._startCreate(this.root, true)),
      mini(icons.refresh, i18n.t('새로고침'), () => { this.tree = null; this.searchTree = null; this._reload(); }),
      mini(icons.collapseAll || icons.chevronUp, i18n.t('모두 접기'), () => this.collapseAll())
    );
    hdr.append(title, acts);
    const search = document.createElement("div");
    search.className = "ide-search";
    search.innerHTML = `<span class="ide-search-ic">${icons.search({ size: 13 })}</span>`;
    const input = document.createElement("input");
    input.className = "ide-search-input";
    input.placeholder = this.searchScope ? i18n.t('{name} 안에서 검색', { name: baseName(this.searchScope) }) : i18n.t('프로젝트 전체 검색 (파일 내용)');
    input.value = this.query || "";
    input.addEventListener("input", () => {
      this.query = input.value;
      clearTimeout(this._searchTimer);
      if (!this.query.trim()) { this._renderBody(); return; }
      this._searchTimer = setTimeout(() => this._renderBody(), 220);
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      const hadScope = !!this.searchScope;
      input.value = ""; this.query = ""; this.searchScope = null; clearTimeout(this._searchTimer);
      if (hadScope) this._renderTree(); else this._renderBody();
    });
    search.appendChild(input);
    this.treeEl.append(hdr, search);
    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "ide-tree-body";
    this.treeEl.appendChild(this.bodyEl);
    this._renderBody();
  }

  _renderBody() {
    if (!this.bodyEl) return;
    const q = (this.query || "").trim().toLowerCase();
    this.bodyEl.innerHTML = "";
    if (q) { this._renderSearch(q); return; }
    const list = document.createElement("div");
    list.className = "ide-tree-list";
    list.appendChild(this._renderNodes(this.tree || [], 0));
    this.bodyEl.appendChild(list);
  }

  // 프로젝트 전체 텍스트 검색(파일 내용 기반) — 파일별 그룹 + 매칭 줄, 클릭 시 해당 줄로 이동.
  async _renderSearch(q) {
    const token = ++this._searchToken;
    this.bodyEl.innerHTML = `<div class="ide-empty">${i18n.t('검색 중…')}</div>`;
    let hits = [];
    try { hits = await this.fs.fsSearch(this.searchScope || this.root, q, 500); } catch (_) { hits = []; }
    if (token !== this._searchToken) return; // 그 사이 쿼리 변경 → 취소
    this.bodyEl.innerHTML = "";
    if (!hits.length) { this.bodyEl.innerHTML = `<div class="ide-empty">${i18n.t('일치하는 결과가 없어요')}</div>`; return; }
    // 파일별 그룹.
    const byFile = new Map();
    for (const h of hits) {
      if (!byFile.has(h.path)) byFile.set(h.path, { name: h.name, list: [] });
      byFile.get(h.path).list.push(h);
    }
    const rootLen = this.root.length + 1;
    const wrap = document.createElement("div");
    wrap.className = "ide-search-results";
    for (const [path, { name, list }] of byFile) {
      const rel = path.slice(rootLen);
      const dir = dirname(rel);
      const lineHits = list.filter((h) => h.line > 0);
      const fh = document.createElement("div");
      fh.className = "ide-search-file";
      fh.innerHTML =
        `<span class="ide-icon">${fileIcon(name, 14)}</span>` +
        `<span class="ide-sf-name">${esc(name)}</span>` +
        (dir ? `<span class="ide-npath">${esc(dir)}</span>` : "") +
        (lineHits.length ? `<span class="ide-sf-count">${lineHits.length}</span>` : "");
      fh.addEventListener("click", () => this.openFile(path));
      wrap.appendChild(fh);
      for (const h of lineHits) {
        const row = document.createElement("div");
        row.className = "ide-search-line";
        row.innerHTML = `<span class="ide-sl-no">${h.line}</span><span class="ide-sl-text">${esc(h.text)}</span>`;
        row.addEventListener("click", () => this.openFile(path, h.line));
        wrap.appendChild(row);
      }
    }
    this.bodyEl.appendChild(wrap);
  }

  _renderNodes(nodes, depth) {
    const activePath = this.activeGroup?.open[this.activeGroup.active]?.path;
    const openPaths = new Set(this._openFilesAll().map((f) => f.path));
    const frag = document.createDocumentFragment();
    for (const n of nodes) {
      const row = document.createElement("div");
      row.className = "ide-node" + (n.dir ? " dir" : " file");
      row.style.paddingLeft = 6 + depth * 12 + "px";
      row.dataset.path = n.path;
      row.dataset.dir = n.dir ? "1" : "0";
      row.tabIndex = 0; // 포커스 가능 — 키보드 네비게이션 + Return=이름변경(Finder 시맨틱)
      if (n.path === this.selectedPath || this.selected.has(n.path)) row.classList.add("selected");
      const isOpen = this.expanded.has(n.path);
      //  git 표시 — 이름에 상태 색, 오른쪽 끝에 글자(M·A·D·R·U…). 무시된 것(.gitignore)은 흐리게 기울여 쓴다.
      const gs = statusOf(this._git, this._rel(n.path), !!n.dir);
      if (gs.letter) row.classList.add("git", "git-" + (gs.letter === "!" ? "X" : gs.letter));
      else if (gs.ignored) row.classList.add("git-ignored");
      const gitHtml = gs.letter ? `<span class="ide-git" title="${esc(GIT_TEXT[gs.letter] ? i18n.t(GIT_TEXT[gs.letter]) : "")}">${gs.letter}</span>` : "";
      if (n.dir) {
        row.innerHTML =
          `<span class="ide-caret${isOpen ? " open" : ""}">${icons.caretRight({ size: 11 })}</span>` +
          `<span class="ide-icon">${folderIcon(isOpen, 16, n.name)}</span>` +
          `<span class="ide-nname">${esc(n.name)}</span>` + gitHtml;
      } else {
        row.innerHTML =
          `<span class="ide-caret ghost"></span>` +
          `<span class="ide-icon">${fileIcon(n.name, 15)}</span>` +
          `<span class="ide-nname">${esc(n.name)}</span>` + gitHtml;
        if (n.path === activePath) row.classList.add("active");
        else if (openPaths.has(n.path)) row.classList.add("opened");
      }
      this._wireNode(row, n, depth);
      frag.appendChild(row);
      if (n.dir) {
        const box = document.createElement("div");
        box.className = "ide-children";
        box.dataset.parent = n.path;
        if (!isOpen) box.style.display = "none";
        else if (n.children) box.appendChild(this._renderNodes(n.children, depth + 1));
        frag.appendChild(box);
      }
    }
    return frag;
  }

  _wireNode(row, n, depth) {
    row.addEventListener("click", (e) => {
      if (e.target.closest(".ide-rename-input")) return;
      const p = n.path;
      //  ⌘ 클릭 = 선택에 넣다 뺐다, ⇧ 클릭 = 기준부터 여기까지(열지 않는다 — Finder·VS Code 와 같다).
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        const rows = [...this.bodyEl.querySelectorAll(".ide-node")].map((r) => r.dataset.path).filter(Boolean);
        const r = clickSelect(rows, { paths: this.selected, anchor: this.selAnchor }, p, { meta: e.metaKey || e.ctrlKey, shift: e.shiftKey });
        this.selected = r.paths; this.selAnchor = r.anchor; this.selectedPath = p;
        this._paintSelection();
        row.focus({ preventScroll: true });
        return;
      }
      this._select(p);
      // openFile/_toggleDir 는 트리를 재렌더(innerHTML 교체)하므로, 재렌더 완료 후 "선택된 새 행" 에
      //  포커스를 준다(클릭 시점 행은 파괴됨). 포커스가 트리에 있어야 Return=rename·화살표가 동작.
      const focusAfter = () => this._focusSelected();
      if (n.dir) Promise.resolve(this._toggleDir(n, row)).then(focusAfter);
      else if (this.opts.onOpenFile) { this.opts.onOpenFile(p, e); focusAfter(); } // 트리 패널 — 파일 pane 으로 연다
      else Promise.resolve(this.openFile(p, undefined, this.activeGroup, false)).then(focusAfter); // 열되 편집 포커스는 트리 유지
    });
    //  우클릭 — 선택 안의 행이면 선택을 그대로 두고(여러 개에 한 번에), 밖의 행이면 그 하나로 바꾼다.
    row.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); if (!this.selected.has(n.path)) this._select(n.path); this._menu(e, n); });
    row.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.pointerType !== "touch") this._beginNodeDrag(n, e); });
    row.addEventListener("keydown", (e) => this._treeKeydown(e, n, row));
  }

  // 현재 선택 행 표시(선택 모델). rerender 없이 클래스만 토글해 가볍게.
  _select(path) {
    if (this.selectedPath === path && this.selected.size === 1 && this.selected.has(path)) return;
    this.selectedPath = path;
    this.selected = new Set([path]);
    this.selAnchor = path;
    this._paintSelection();
  }
  // 선택된 행에 키보드 포커스 부여(트리 재렌더 후 호출 — Return/화살표가 트리로 오게).
  _focusSelected() {
    if (!this.selectedPath) return;
    const row = this.bodyEl?.querySelector(`.ide-node[data-path="${cssEsc(this.selectedPath)}"]`);
    row?.focus({ preventScroll: true });
  }

  // 트리 행 키보드 — Return=이름변경(Finder), ↑/↓=행 이동, →/←=폴더 펼침/접기.
  _treeKeydown(e, n, row) {
    if (e.target.closest(".ide-rename-input")) return; // 편집 인풋 내부 키는 그쪽이 처리
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {   // ⌘A = 보이는 것 전부
      e.preventDefault();
      this.selected = new Set([...this.bodyEl.querySelectorAll(".ide-node")].map((r) => r.dataset.path).filter(Boolean));
      this._paintSelection();
      return;
    }
    if (e.key === "Escape" && this.selected.size > 1) { e.preventDefault(); e.stopPropagation(); this._select(n.path); return; }
    if (n.path !== this.root) {
      if (mod && !e.altKey && e.key.toLowerCase() === "c") { e.preventDefault(); this._clip(n, "copy"); return; }
      if (mod && e.key.toLowerCase() === "x") { e.preventDefault(); this._clip(n, "cut"); return; }
      if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); this._duplicate(n); return; }
      if ((mod && e.key === "Backspace") || e.key === "Delete") { e.preventDefault(); this._delete(n); return; }
      if (e.key === "F2") { e.preventDefault(); this._startRename(n); return; }
    }
    if (mod && e.key.toLowerCase() === "v") { e.preventDefault(); this._paste(n.dir ? n.path : parentOf(n.path)); return; }
    if (mod && e.altKey && e.code === "KeyC") { e.preventDefault(); this._copyPath(n, e.shiftKey); return; }
    if (e.key === "Enter" && !n.dir && this.opts.onOpenFile && mod) { e.preventDefault(); this.opts.onOpenFile(n.path); return; }
    if (e.key === "Enter") {
      if (n.path === this.root) return;
      e.preventDefault();
      this._startRename(n);
      return;
    }
    if (e.key === "ArrowRight" && n.dir && !this.expanded.has(n.path)) { e.preventDefault(); this._toggleDir(n, row); return; }
    if (e.key === "ArrowLeft" && n.dir && this.expanded.has(n.path)) { e.preventDefault(); this._toggleDir(n, row); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = [...this.bodyEl.querySelectorAll(".ide-node")];
      const i = rows.indexOf(row);
      const next = rows[i + (e.key === "ArrowDown" ? 1 : -1)];
      if (next && e.shiftKey) {   // ⇧ 화살표 = 선택을 늘린다
        const r = clickSelect(rows.map((x) => x.dataset.path), { paths: this.selected, anchor: this.selAnchor || n.path }, next.dataset.path, { shift: true });
        this.selected = r.paths; this.selAnchor = r.anchor; this.selectedPath = next.dataset.path;
        this._paintSelection(); next.focus({ preventScroll: false });
      } else if (next) { this._select(next.dataset.path); next.focus({ preventScroll: false }); }
    }
  }

  async _toggleDir(n, row) {
    if (this.expanded.has(n.path)) {
      this.expanded.delete(n.path);
    } else {
      this.expanded.add(n.path);
      if (!n.children) {
        try { n.children = await this.fs.fsTree(n.path, 2); } catch (_) {}
      }
    }
    this._renderTree();
  }

  // ── 파일 열기/편집(그룹). line 주어지면 해당 줄로 이동. ──
  async openFile(path, line, group = this.activeGroup, focusEditor = true) {
    const idx = group.open.findIndex((o) => o.path === path);
    if (idx >= 0) { this._activate(group, idx, focusEditor); if (line) this._jumpTo(group, line); return; }
    try {
      // 같은 파일이 다른 그룹에 열려 있으면 linkedDoc 으로 버퍼 공유 — 그룹별로 편집이 따로 놀아
      //  마지막 저장이 덮어쓰는 문제를 원천 차단(VS Code 동작).
      let doc = null, sharedPreview = null, dirty = false;
      for (const g of this.groups.values()) {
        const e = g.open.find((o) => o.path === path);
        if (e) { doc = e.doc.share(); if (e.preview) sharedPreview = e.preview; dirty = !!e.dirty; break; }
      }
      // 확장자로 표시 방식을 정한다. 기본은 text(코드 파일이 압도적) — 확실한 것만 미리보기로.
      const kind = PV.previewKind(path);
      let preview = sharedPreview, plug = null, bytes = null;
      // 플러그인이 맡는 파일(이 PC 의 파일만) — 못 읽으면 아래 기본 방식으로 간다.
      const pe = !doc && !this.fs.remote ? editorFor(baseName(path)) : null;
      if (pe) {
        try {
          if (pe.bytes) { const r = await this.fs.fsReadBytes(path); bytes = r.base64; doc = new Doc("", path); preview = PV.needsBytes(kind0(path)) ? { kind: kind0(path), base64: r.base64, size: r.size } : null; }
          else { const c0 = await this.fs.fsRead(path); doc = new Doc(c0, path); preview = PV.opensAsPreview(kind0(path)) && !PV.needsBytes(kind0(path)) && kind0(path) !== "unsupported" ? { kind: kind0(path), text: c0 } : null; }
          plug = { editor: pe, version: 1, frame: null, saved: bytes };
        } catch (_) { doc = null; preview = null; plug = null; bytes = null; }
      }
      if (!doc && PV.opensAsPreview(kind)) {
        if (PV.needsBytes(kind)) {
          // 이미지·PDF·미디어는 원본 바이트가 필요하다. 데몬이 8MB 상한을 건다 — 넘으면 안내로 떨어진다.
          try {
            const r = await this.fs.fsReadBytes(path);
            preview = { kind, base64: r.base64, size: r.size };
          } catch (e) {
            // 홈-상대 읽기가 실패해도(절대경로로 넘어온 파일·홈 밖 경로) 이 PC 파일이면 절대경로로 한 번 더.
            //  png 같은 기본 형식이 "지원하지 않는 형식"으로 떨어지던 원인 — 형식이 아니라 읽기 실패였다.
            let r = null;
            if (!this.fs.remote) {
              try {
                const abs = path.startsWith("/") ? path : String(await api.fsAbs(path) || "");
                if (abs) r = { base64: await api.filePreviewB64(abs), size: 0 };
              } catch (_) { r = null; }
            }
            preview = r && r.base64 ? { kind, base64: r.base64, size: r.size }
              : { kind: "unsupported", size: 0, error: String(e && e.message || e) };
          }
          doc = new Doc("", path); // 자리만 — 미리보기 탭은 에디터를 안 쓴다
        } else {
          const content = await this.fs.fsRead(path);
          preview = { kind, text: content };
          doc = new Doc(content, path); // 원문 보기로 바로 전환되게 같이 들고 있는다
        }
      }
      if (!doc) {
        const content = await this.fs.fsRead(path);
        doc = new Doc(content, path);
      }
      group.open.push({ path, doc, dirty, ...(plug ? { plug, bytes } : {}), ...(preview ? { preview } : {}) });
      this._activate(group, group.open.length - 1, focusEditor);
      if (line) this._jumpTo(group, line);
    } catch (e) {
      //  열 파일이 하나뿐인 파일 pane 에서 못 열면 빈 화면에 "왼쪽에서 파일을 선택하세요" 만 남았다(트리가 닫혀 있어도) —
      //  무엇을 못 열었고 왜인지 말하고, 찾아 고를 수 있게 파일 트리를 연다(2026-10-23 사용자 요청).
      if (this.opts.single && !group.open.length) {
        const reason = String(e && e.message || e || "").replace(/^Error:\s*/, "");
        group.empty.innerHTML = `<div class="ide-fail"><div class="ide-fail-h">${esc(i18n.t('파일을 열 수 없어요'))}</div>` +
          `<div class="ide-fail-path">${esc(path)}</div>${reason ? `<div class="ide-fail-why">${esc(reason)}</div>` : ""}` +
          `<div class="ide-fail-hint">${esc(i18n.t('왼쪽 파일 트리에서 찾아 열어 보세요'))}</div></div>`;
        group.empty.style.display = "";
        try { this.opts.onOpenFailed?.(path, e); } catch (_) { /* noop */ }
      } else this._toast(String(e));
    }
  }
  /**
   * 미리보기 렌더 — 종류별로 previewHost 를 채운다.
   *  ⚠ 원문 보기 토글(canFallBackToText)은 **텍스트로 읽는 종류에만** 준다. 이미지·PDF 를 텍스트로
   *   열면 깨진 글자만 쏟아진다(사용자 확정: 그러지 말 것).
   */
  _renderPreview(group, f) {
    const host = group.previewHost;
    host.innerHTML = "";
    const K = f.preview;
    if (K.text != null && f.doc) K.text = f.doc.getValue();   // 원문에서 고친 것·바깥 변경을 그대로 보인다
    // 제목 줄은 없다(사용자 확정 2026-08-04) — 파일명은 탭이 이미 말하고 있고, 전환은 우측 상단
    //  토글(`ide-mode-toggle`)이 맡는다. 그 토글은 원문 모드에서도 그대로 떠 있어야 한다.
    const body = document.createElement("div");
    body.className = "ide-pv-body";
    host.append(body);

    if (K.kind === "markdown") {
      body.className += " ide-pv-md";
      body.append(PVV.markdown(K.text || ""));
    } else if (K.kind === "diagram") {
      body.className += " fill";
      body.append(PVV.diagram(K.text || ""));
    } else if (K.kind === "notebook") {
      body.append(PVV.notebook(K.text || ""));
    } else if (K.kind === "svg") {
      body.className += " fill";
      body.append(PVV.zoomImage(PVV.svgUri(K.text || "")));
    } else if (K.kind === "image") {
      body.className += " fill";
      body.append(PVV.zoomImage(PV.dataUri(f.path, K.base64 || "")));
    } else if (K.kind === "pdf") {
      const fr = document.createElement("iframe");
      fr.className = "ide-pv-frame";
      fr.src = PV.dataUri(f.path, K.base64 || "");
      body.append(fr);
    } else if (K.kind === "audio" || K.kind === "video") {
      const el = document.createElement(K.kind === "audio" ? "audio" : "video");
      el.className = K.kind === "audio" ? "ide-pv-audio" : "ide-pv-video";
      el.controls = true;
      el.src = PV.dataUri(f.path, K.base64 || "");
      body.append(el);
    } else if (K.kind === "table") {
      body.className += " fill";
      body.append(PVV.table(K.text || "", PV.extOf(f.path)));
    } else if (K.kind === "json") {
      let obj = null, bad = false;
      try { obj = JSON.parse(K.text || ""); } catch (_) { bad = true; }
      if (bad) {
        // 깨진 JSON 을 트리인 척 그리지 않는다 — 사실대로 말하고 원문을 보게 한다.
        const n = document.createElement("div");
        n.className = "ide-pv-note";
        n.textContent = FPT.badJson;
        body.append(n);
      } else {
        body.append(jsonTree(obj));
      }
    } else {
      // unsupported — 무엇인지·얼마나 큰지 말해 주고, 그래도 열고 싶으면 열 수 있게 둔다.
      const n = document.createElement("div");
      n.className = "ide-pv-note";
      // 형식은 미리보기 대상인데 읽기에 실패한 경우엔 "형식" 탓을 하지 않고 실제 이유를 말한다.
      n.textContent = K.error && PV.previewKind(f.path) !== "unsupported"
        ? `${i18n.t("파일을 읽을 수 없습니다.")} · ${K.error}`
        : FPT.unsupported + (K.size ? ` · ${fmtBytes(K.size)}` : "");
      const b = document.createElement("button");
      b.className = "ide-pv-btn";
      b.textContent = FPT.openAsText;
      b.addEventListener("click", () => { f.asText = true; this._activate(group, group.open.indexOf(f)); });
      body.append(n, b);
    }
  }

  // ── ui.ideDiff — 읽기 전용 가상 diff 문서(CodeMirror 'diff' 모드) ──
  //  실파일이 아니므로 저장(⌘S)/자동저장/디스크 리컨실러 어디에도 태우지 않는다(virtual 플래그로 격리).
  //  같은 path 의 diff 문서가 이미 열려 있으면 내용만 갱신 + 활성화(중복 탭 금지).
  openDiff(path, diffText, group = this.activeGroup) {
    const key = "diff:" + path; // 실파일 경로와 절대 충돌하지 않는 가상 키
    const text = String(diffText || "");
    for (const g of this.groups.values()) {
      const i = g.open.findIndex((o) => o.virtual && o.path === key);
      if (i >= 0) {
        const f = g.open[i];
        // setValue 가 dirty/자동저장을 타지 않게 외부 변경과 동일 가드로 감싼다.
        this._reloadingExternal = true;
        try { f.doc.setValue(text); } finally { this._reloadingExternal = false; }
        this._activate(g, i);
        return;
      }
    }
    const doc = new Doc(text, key, { diff: true });
    group.open.push({ path: key, label: "diff: " + baseName(path), doc, dirty: false, virtual: true });
    this._activate(group, group.open.length - 1);
  }

  /**
   * 코드 리뷰 열기(ui.review) — 파일마다 가상 탭 하나를 만들고, IDE 바닥에 조작 바를 붙인다.
   *  탭으로도 넘길 수 있고 바의 [◀][▶] 로도 넘어간다(사용자 확정 배치).
   *  같은 리뷰를 다시 받으면 **갱신**한다(에이전트가 재요청했거나 화면이 재접속한 경우).
   */
  openReview(payload, ws, group = this.activeGroup) {
    if (this.review && this.review.reviewId !== payload.reviewId) this.closeReview("replaced");
    this.review = RV.createReview(payload, ws);
    // 이전 리뷰 탭 정리 후 파일마다 하나씩.
    for (const g of this.groups.values()) {
      for (let i = g.open.length - 1; i >= 0; i--) if (g.open[i].review) g.open.splice(i, 1);
      if (g.active >= g.open.length) g.active = g.open.length - 1;
    }
    this.review.files.forEach((f, i) => {
      group.open.push({
        path: `review:${this.review.reviewId}:${f.path}`,
        label: baseName(f.path),
        doc: new Doc("", f.path),   // 에디터로 새지 않게 빈 문서를 물려 둔다
        dirty: false, virtual: true,
        review: { index: i },
      });
    });
    this._mountReviewBar();
    this._activate(group, group.open.length - this.review.files.length);
    this._renderTabs();
  }

  /** 리뷰 종료 — 탭·바를 걷어내고 상태를 버린다. 데몬 통지는 호출부가 한다(취소/제출 구분). */
  closeReview() {
    this.review = null;
    if (this.reviewBar) { this.reviewBar.remove(); this.reviewBar = null; }
    for (const g of this.groups.values()) {
      for (let i = g.open.length - 1; i >= 0; i--) if (g.open[i].review) g.open.splice(i, 1);
      if (g.active >= g.open.length) g.active = g.open.length - 1;
      if (g.active < 0) g.active = 0;
    }
    this._renderTabs();
    for (const g of this.groups.values()) this._activate(g, g.active, false);
  }

  _mountReviewBar() {
    if (!this.reviewBar) {
      this.reviewBar = document.createElement("div");
      this.el.appendChild(this.reviewBar);
    }
    this._paintReviewBar();
  }

  _paintReviewBar() {
    const st = this.review;
    if (!st || !this.reviewBar) return;
    RV.renderReviewBar(this.reviewBar, st, {
      onNav: (d) => {
        const next = Math.max(0, Math.min(st.files.length - 1, st.index + d));
        if (next === st.index) return;
        st.index = next;
        // 탭 선택도 함께 옮긴다 — 바와 탭이 다른 파일을 가리키면 어느 쪽이 진실인지 알 수 없다.
        for (const g of this.groups.values()) {
          const i = g.open.findIndex((o) => o.review && o.review.index === next);
          if (i >= 0) { this._activate(g, i, false); break; }
        }
        this._paintReviewBar();
      },
      onApproveFile: () => {
        const f = st.files[st.index];
        if (!f) return;
        for (let i = 0; i < f.hunks; i++) st.decisions[`${f.path}#${i}`] = "approve";
        this._refreshReviewBody();
      },
      onApproveAll: () => {
        for (const f of st.files) for (let i = 0; i < f.hunks; i++) st.decisions[`${f.path}#${i}`] = "approve";
        this._refreshReviewBody();
      },
      onSubmit: () => this._finishReview("submit"),
      onCancel: () => this._finishReview("cancel"),
    });
  }

  /**
   * 보내기/취소 — **결과를 감추지 않는다**. 못 보냈으면 바에 그대로 적고 리뷰를 닫지 않는다
   *  (닫아 버리면 사용자가 적은 코멘트가 통째로 사라진다).
   *  전송 경로: 이 PC 워크스페이스면 소켓 직결(opts.fs 없음 = 로컬 fsapi), 아니면 back 릴레이.
   */
  async _finishReview(kind) {
    const st = this.review;
    if (!st || st.sending) return;
    if (kind === "cancel" && !window.confirm(pvTx(REVIEW_TEXT).cancelConfirm)) return;
    st.sending = true;
    st.error = null;
    this._paintReviewBar();
    const isLocal = !this.opts.fs;   // 원격 어댑터가 주입돼 있으면 다른 PC 의 워크스페이스다
    try {
      if (kind === "cancel") await RV.cancelReview(st, isLocal, "user");
      else await RV.submitReview(st, isLocal);
      this.closeReview();
    } catch (e) {
      st.sending = false;
      st.error = String((e && e.message) || e);
      this._paintReviewBar();
    }
  }

  _refreshReviewBody() {
    for (const g of this.groups.values()) {
      const f = g.open[g.active];
      if (f && f.review) RV.renderReviewFile(g.previewHost, this.review, () => this._paintReviewBar());
    }
    this._paintReviewBar();
  }

  _jumpTo(group, line) {
    setTimeout(() => {
      const l = Math.max(0, (line | 0) - 1);
      try {
        group.ed.goto(l);
      } catch (_) {}
    }, 30);
  }
  _activate(group, i, focusEditor = true) {
    // 리뷰 탭 — 에디터가 아니라 리뷰 화면을 그린다(미리보기와 같은 자리를 쓴다).
    {
      const rf = group.open[i];
      if (rf && rf.review && this.review) {
        group.active = i;
        this.review.index = rf.review.index;
        group.editorHost.style.display = "none";
        group.empty.style.display = "none";
        group.pluginHost.style.display = "none";
        group.previewHost.style.display = "";
        RV.renderReviewFile(group.previewHost, this.review, () => this._paintReviewBar());
        this._renderTabs();
        this._renderBody();
        this._syncPreviewToggle(group);   // 리뷰 탭엔 preview 가 없다 → 자동으로 숨는다
        this._paintReviewBar();
        return;
      }
    }
    if (this._find && this._find.group === group) this.closeSearch();
    group.active = i;
    this._setActiveGroup(group.id);
    const f = group.open[i];
    group.empty.style.display = "none";
    group.pluginHost.style.display = "none";
    if (f.plug && !f.plug.off) { this._showPlugin(group, f); return; }
    // 미리보기 탭이면 에디터 대신 미리보기를 보여준다(둘 다 살아 있고 표시만 바꾼다).
    if (f.preview && !f.asText) {
      group.editorHost.style.display = "none";
      group.previewHost.style.display = "";
      this._renderPreview(group, f);
      this._renderTabs();
      this._renderBody();
      this._syncPreviewToggle(group);
      return;
    }
    group.previewHost.style.display = "none";
    group.editorHost.style.display = "";
    // 가상 diff 문서 = 읽기 전용. 일반 파일로 돌아오면 반드시 해제(show 가 매번 정한다).
    group.ed.show(f.doc, { readOnly: !!f.virtual || !!(f.plug && f.plug.editor.bytes) });
    this._renderTabs();
    this._renderBody();
    // ★ 원문 모드에서도 토글을 유지한다 — 종전엔 이 분기에 버튼이 아예 없어서 한 번 원문으로
    //   가면 미리보기로 되돌아올 길이 없었다(사용자 신고 증상).
    this._syncPreviewToggle(group);
    if (focusEditor) group.ed.focus();
  }
  // ── 플러그인 편집기 ──
  _showPlugin(group, f) {
    group.editorHost.style.display = "none"; group.previewHost.style.display = "none"; group.pluginHost.style.display = "";
    const old = f.plug.frame;
    if (old && !old.dead && f.plug.group !== group) { f.plug.frame = null; void old.flush().then(() => { old.o.onStop = null; old.stop(); old.el.remove(); if (group.open[group.active] === f) this._showPlugin(group, f); }); return; }
    if (!old || old.dead) {
      if (old) old.el.remove();
      const E = f.plug.editor; f.plug.group = group; f.plug.off = false;
      f.plug.frame = new PluginFrame(group.pluginHost, {
        plugin: E.plugin, hash: E.hash, entry: E.entry, title: E.title, surface: "editor", storage: E.storage,
        doc: () => ({ version: f.plug.version, readOnly: !!E.readOnly, ...(E.bytes ? { fileType: (E.extensions.find((x) => f.path.toLowerCase().endsWith(x.toLowerCase())) || "").replace(/^\./, ""), content: { kind: "bytes", bytes: unb64(f.bytes) } } : { content: { kind: "text", text: f.doc.getValue() } }) }),
        edit: ({ baseVersion, content }) => {
          if (E.readOnly || content.kind !== (E.bytes ? "bytes" : "text")) throw Object.assign(new Error("read only"), { code: "not_permitted" });
          if (baseVersion !== f.plug.version) throw Object.assign(new Error("The file changed outside this editor; edit the latest document."), { code: "conflict" });
          if (E.bytes) f.bytes = b64Bytes(content.bytes); else if (f.doc.getValue() !== content.text) { this._reloadingExternal = true; try { f.doc.setValue(content.text); } finally { this._reloadingExternal = false; } } else return { version: f.plug.version };
          this._dirtyFile(f);
          if (!E.bytes) this._scheduleAutosave(f.path);   // 바이트 파일(문서·표·그림)은 ⌘S 로만 저장한다 — 플러그인이 다시 쓴 파일을 몰래 덮지 않는다
          return { version: f.plug.version };
        },
        onSave: () => { this._setActiveGroup(group.id); void this.save(); },
        onStop: () => { f.plug.off = true; if (E.bytes && !f.preview) f.preview = { kind: "unsupported", size: 0 }; if (group.open[group.active] === f) this._activate(group, group.active, false); },
      });
    }
    for (const o of group.open) if (o.plug && o.plug.frame) o.plug.frame.el.style.display = o === f ? "" : "none";
    this._renderTabs(); this._renderBody(); this._syncPreviewToggle(group);
  }
  _dirtyFile(f) {
    if (f.dirty) return;
    for (const g of this.groups.values()) { let hit = false; for (const o of g.open) if (o.path === f.path && !o.dirty) { o.dirty = true; hit = true; } if (hit) this._renderGroupTabs(g); }
    syncGlobalDirty();
  }
  /** 바이트 파일 저장 — 그 사이 디스크가 바뀌었으면 묻고, 처음 덮을 때 원본 사본을 남긴다. */
  async _saveBytes(f, ask = true) {
    await f.plug.frame?.flush();
    if (!f.dirty) return;
    const now = f.bytes;
    let disk = null; try { disk = (await this.fs.fsReadBytes(f.path)).base64; } catch (_) { disk = null; }
    if (ask && disk != null && disk !== f.plug.saved && !window.confirm(i18n.t("이 파일이 다른 곳에서 바뀌었어요. 지금 내용으로 덮어쓸까요?"))) return;
    if (!f.plug.backup && disk != null) {
      f.plug.backup = true;
      try { await this.fs.fsMkdir(".codingpt/plugin-backups").catch(() => {}); await this.fs.fsWriteB64(`.codingpt/plugin-backups/${Date.now()}-${baseName(f.path)}`, disk); } catch (_) { /* 사본을 못 남겨도(6MB 초과 등) 저장은 사용자가 시킨 것 */ }
    }
    await this.fs.fsWriteB64(f.path, now);
    f.plug.saved = now;
    if (f.bytes === now) this._clearDirty(f.path);
  }
  _canToggle(f) { return !!f && (f.plug ? !!(f.preview || !f.plug.editor.bytes) : !!(f.preview && PV.canFallBackToText(f.preview.kind))); }
  /** 미리보기 ⇄ 원문. **양방향**이다 — 한쪽만 있으면 되돌아올 길이 없다(그게 이 라운드의 신고 증상). */
  _togglePreviewMode(group) {
    const f = group.open[group.active];
    if (!this._canToggle(f)) return;
    if (f.plug) {   // 플러그인 화면 ⇄ 기본 화면
      if (!f.plug.off && f.plug.frame) void f.plug.frame.flush();
      f.plug.off = !f.plug.off;
      if (f.plug.off && f.plug.editor.bytes && f.preview) f.preview.base64 = f.bytes;
      f.asText = f.plug.off && !f.preview;
      if (!f.plug.off) { f.plug.version++; f.plug.frame?.sendDoc(); }
    } else f.asText = !f.asText;
    this._activate(group, group.active);
  }

  /**
   * 토글의 노출/글리프를 활성 파일에 맞춘다. 터미널 모드 토글(_syncModeToggle)의 규칙을 그대로 쓴다:
   *  · 글리프는 **눌렀을 때 갈 곳**을 가리킨다(지금 상태가 아니라).
   *  · 상태를 색으로 칠하지 않는다(accent = 상태 신호 전용) — 글리프 교체로만 표현한다.
   *  · 글리프는 **실제로 바뀔 때만** 다시 쓴다(매번 쓰면 클릭이 죽는다).
   */
  /** 링크로 공유 — 디스크에 저장된 내용의 사본(확인 창을 거친다). */
  _share(path, dirty) {
    if (dirty) { import("./git-dialogs.js").then((m) => m.toast(i18n.t("저장하지 않은 변경이 있어요. 저장한 뒤 공유해 주세요"))); return; }
    void openShare({ path, host: this.fs.remote ? this.fs.hostDeviceId : (shareHost() || 0), label: path.startsWith(this.root + "/") ? `${baseName(this.root)} · ${path.slice(this.root.length + 1)}` : path, read: () => this.fs.fsRead(path) });
  }
  _syncPreviewToggle(group) {
    const b = group.modeBtn;
    if (!b) return;
    const f = group.open[group.active];
    const on = this._canToggle(f);
    group.shareBtn.classList.toggle("hidden", !(f && !f.review && shareable(f.path)));
    group.shareBtn.classList.toggle("alone", !on);
    b.classList.toggle("hidden", !on);
    if (!on) return;
    const raw = f.plug ? f.plug.off : f.asText;
    b.title = f.plug ? (raw ? f.plug.editor.title : i18n.t("기본 화면으로 보기")) : raw ? FPT.asPreview : FPT.asText;
    const want = raw ? "preview" : "code";
    if (group._modeGlyph !== want) {
      group._modeGlyph = want;
      b.innerHTML = raw ? icons.eye({ size: 15 }) : icons.code({ size: 15 });
    }
  }

  _renderTabs() {
    for (const group of this.groups.values()) this._renderGroupTabs(group);
  }
  _renderGroupTabs(group) {
    group.tablist.innerHTML = "";
    group.open.forEach((f, i) => {
      const t = document.createElement("div");
      t.className = "ide-tab" + (i === group.active ? " active" : "");
      t.innerHTML = `<span class="ide-tab-ic">${fileIcon(baseName(f.path), 13)}</span><span class="ide-tab-name">${esc(f.label || baseName(f.path))}</span>${f.dirty ? '<span class="ide-dirty"></span>' : ""}`;
      const x = document.createElement("span"); x.className = "ide-tab-x"; x.innerHTML = icons.x({ size: 11 });
      x.addEventListener("click", (e) => { e.stopPropagation(); this.closeFile(group, i); });
      t.appendChild(x);
      t.addEventListener("click", () => this._activate(group, i));
      t.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.pointerType === "touch" || e.target.closest(".ide-tab-x")) return;
        e.preventDefault();
        this._beginTabDrag(group, i, e);
      });
      group.tablist.appendChild(t);
    });
  }
  _markDirty(group) {
    if (this._reloadingExternal) return; // 외부 변경 반영(setValue)은 편집이 아님
    const f = group.open[group.active];
    if (!f || f.dirty || f.virtual) return; // 가상 문서(diff)는 dirty/저장 대상이 아님
    // 공유 버퍼(linkedDoc) — 같은 파일을 연 모든 그룹의 dirty 를 함께 표시.
    for (const g of this.groups.values()) {
      let hit = false;
      for (const o of g.open) if (o.path === f.path && !o.dirty) { o.dirty = true; hit = true; }
      if (hit) this._renderGroupTabs(g);
    }
    syncGlobalDirty();
  }
  async save() {
    const group = this.activeGroup;
    const f = group.open[group.active];
    if (!f || f.virtual) return; // 가상 문서(diff)는 ⌘S 무시(실파일 아님)
    const t = this._autoTimers.get(f.path);
    if (t) { clearTimeout(t); this._autoTimers.delete(f.path); }
    if (f.plug) {
      if (f.plug.editor.bytes) { try { await this._saveBytes(f); } catch (e) { this._toast(String(e)); } return; }
      await f.plug.frame?.flush();
    }
    const text = f.doc.getValue();
    try {
      await this.fs.fsWrite(f.path, text);
      // 쓰는 동안 추가 편집됐으면 dirty 유지(자동 저장이 이어서 기록).
      if (f.doc.getValue() !== text) { this._scheduleAutosave(f.path); return; }
      this._clearDirty(f.path);
    }
    catch (e) { this._toast(String(e)); }
  }
  // ── 자동 저장 — 마지막 편집 후 800ms 디바운스, 파일(path) 단위 ──
  _scheduleAutosave(path) {
    const t = this._autoTimers.get(path);
    if (t) clearTimeout(t);
    this._autoTimers.set(path, setTimeout(() => { this._autoTimers.delete(path); this._autosave(path).catch(() => {}); }, 800));
  }
  async _autosave(path) {
    let f = null;
    for (const g of this.groups.values()) { f = g.open.find((o) => o.path === path); if (f) break; }
    if (!f || !f.dirty || f.virtual) return;
    if (f.plug && f.plug.editor.bytes) return;
    const text = f.doc.getValue();
    try { await this.fs.fsWrite(path, text); } catch (e) { this._toast(String(e)); return; }
    if (f.doc.getValue() !== text) { this._scheduleAutosave(path); return; } // 쓰는 동안 추가 편집
    this._clearDirty(path);
  }
  _clearDirty(path) {
    for (const g of this.groups.values()) {
      let hit = false;
      for (const o of g.open) if (o.path === path && o.dirty) { o.dirty = false; hit = true; }
      if (hit) this._renderGroupTabs(g);
    }
    syncGlobalDirty();
  }
  closeFile(group, i) {
    const f = group.open[i];
    if (!f) return;
    if (f && f.plug) {
      if (f.dirty && f.plug.editor.bytes) {
        if (!window.confirm(i18n.t("저장하지 않은 변경이 있어요. 저장하고 닫을까요? (취소하면 계속 편집)"))) return;
        void this._saveBytes(f).then(() => { if (!f.dirty) this.closeFile(group, group.open.indexOf(f)); }, (e) => this._toast(String(e)));
        return;
      }
      if (f.plug.frame) { f.plug.frame.o.onStop = null; f.plug.frame.stop(); f.plug.frame.el.remove(); }
    }
    // 미저장 편집이 있으면 버리지 않고 플러시(자동 저장 정책 — 편집분 유실 방지).
    if (f && f.dirty) this._autosave(f.path).catch(() => {});
    group.open.splice(i, 1);
    if (f && f.doc) setTimeout(() => f.doc.release(), 0);   // 화면이 다음 글로 넘어간 뒤에 모델을 치운다
    syncGlobalDirty();
    if (group.active >= group.open.length) group.active = group.open.length - 1;
    if (group.active < 0) {
      group.ed.clear();
      group.editorHost.style.display = "none";
      group.previewHost.style.display = "none";
      group.pluginHost.style.display = "none";
      group.empty.style.display = "";
    }
    else this._activate(group, group.active);
    // 빈 그룹은 제거(마지막 하나는 유지).
    if (!group.open.length && this.groups.size > 1) {
      this._removeGroup(group);
      return;
    }
    this._renderGroupTabs(group);
    this._renderBody();
  }
  // ── ui_command(원격 조작) 진입점 — 홈-상대 경로(path)로 열린 파일 제어 ──
  //  ui-channel 이 ws 상대 → 홈-상대(normPath)로 맞춰 넘긴다. 표면(pane/혼합탭) 무관.
  //  열린 파일 탭 하나 닫기 — 활성 그룹 우선, 없으면 아무 그룹에서 찾아 기존 closeFile 로 닫는다.
  closeFileByPath(path) {
    let hit = null;
    const ag = this.activeGroup;
    if (ag) { const i = ag.open.findIndex((o) => o.path === path); if (i >= 0) hit = { group: ag, i }; }
    if (!hit) {
      for (const g of this.groups.values()) {
        const i = g.open.findIndex((o) => o.path === path);
        if (i >= 0) { hit = { group: g, i }; break; }
      }
    }
    if (!hit) return false;
    this.closeFile(hit.group, hit.i);
    return true;
  }
  // 지금 열린 파일 목록(중복 제거) — 활성 그룹의 활성 파일을 active 로 표시. 경로는 홈-상대(f.path).
  // 현재 활성 파일 + 커서 줄(스냅샷 IDE 상태 캡처용). 없으면 null.
  getActiveState() {
    const g = this.activeGroup;
    const f = g && g.open[g.active];
    if (!f || f.virtual) return null; // 가상 문서(diff)는 스냅샷 캡처 대상 아님
    let line = 0;
    try { const c = g.ed && g.ed.cursor(); if (c && typeof c.line === "number") line = c.line + 1; } catch (_) { /* noop */ }
    return { path: f.path, line };
  }

  listOpenFiles() {
    const g = this.activeGroup;
    const activePath = g && g.open[g.active] ? g.open[g.active].path : null;
    const seen = new Set();
    const list = [];
    for (const gg of this.groups.values()) {
      for (const f of gg.open) {
        if (f.virtual || seen.has(f.path)) continue; // 가상 문서(diff)는 실파일 목록에서 제외
        seen.add(f.path);
        list.push({ path: f.path, active: f.path === activePath });
      }
    }
    return list;
  }

  _removeGroup(group) {
    if (this.groups.size <= 1) return;
    const r = T.closeLeaf(this.egRoot, group.id);
    this.egRoot = r.tree;
    this.groups.delete(group.id);
    try { group.ed.dispose(); } catch (_) {}
    if (this.activeGroupId === group.id) {
      this.activeGroupId = r.focusId || (this.egRoot ? T.firstLeafId(this.egRoot) : null);
    }
    this._renderEditorArea();
    this._renderTabs();
    this._renderBody();
  }

  // ── 파일 탭 드래그(그룹 내 재배치 / 그룹 간 이동 / 편집영역 분할) ──
  _beginTabDrag(srcGroup, index, e) {
    const f = srcGroup.open[index];
    const sx = e.clientX, sy = e.clientY, pid = e.pointerId;
    let dragging = false, ghost = null, drop = null;
    const overlay = document.createElement("div"); overlay.className = "drag-overlay";
    let zoneEl = null, insEl = null, srcTabEl = null;
    const clearInd = () => {
      this.editorAreaEl.querySelectorAll(".ide-tab.drop-before,.ide-tab.drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
      zoneEl && zoneEl.classList.add("hidden");
    };
    const start = () => {
      dragging = true;
      document.body.classList.add("tab-dragging");
      srcTabEl = srcGroup.tablist.querySelectorAll(".ide-tab")[index];
      srcTabEl && srcTabEl.classList.add("drag-src"); // 드래그 중 원본 탭 흐리게(이 자리는 비워질 것)
      try { window.getSelection()?.removeAllRanges(); } catch (_) {}
      document.body.appendChild(overlay);
      try { overlay.setPointerCapture(pid); } catch (_) {}
      ghost = document.createElement("div"); ghost.className = "tab-ghost";
      ghost.innerHTML = `<span class="tg-ic">${fileIcon(baseName(f.path), 13)}</span>${esc(baseName(f.path))}`;
      document.body.appendChild(ghost);
      zoneEl = document.createElement("div"); zoneEl.className = "drop-zone hidden"; document.body.appendChild(zoneEl);
      insEl = document.createElement("div"); insEl.className = "tab-insert hidden"; document.body.appendChild(insEl);
      overlay.addEventListener("pointermove", move);
      overlay.addEventListener("pointerup", up);
      overlay.addEventListener("lostpointercapture", up);
    };
    const move = (ev) => {
      ghost.style.left = ev.clientX + 12 + "px"; ghost.style.top = ev.clientY + 12 + "px";
      overlay.style.pointerEvents = "none";
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      overlay.style.pointerEvents = "";
      clearInd();
      drop = null;
      const groupWrap = el && el.closest && el.closest(".eg");
      if (!groupWrap) { insEl.classList.add("hidden"); return; }
      const g = [...this.groups.values()].find((x) => x.wrap === groupWrap);
      if (!g) return;
      const barR = g.tabsBar.getBoundingClientRect();
      if (ev.clientY <= barR.bottom) {
        // 탭바 위 → 그 그룹의 위치에 삽입(재배치/이동). 상위 pane 탭과 동일 — 잡은 탭은 흐림(drag-src)
        //  으로만 표현하고 계산엔 전체 탭 포함, midX 로 인서트 라인.
        const tabs = [...g.tablist.querySelectorAll(".ide-tab")];
        let ti = tabs.length;
        for (let k = 0; k < tabs.length; k++) { const r = tabs[k].getBoundingClientRect(); if (ev.clientX < r.left + r.width / 2) { ti = k; break; } }
        drop = { group: g, mode: "tabbar", index: ti };
        const lineX = ti < tabs.length ? tabs[ti].getBoundingClientRect().left : (tabs.length ? tabs[tabs.length - 1].getBoundingClientRect().right : barR.left + 40);
        insEl.style.left = lineX - 1 + "px"; insEl.style.top = barR.top + 3 + "px"; insEl.style.height = barR.height - 6 + "px";
        insEl.classList.remove("hidden");
        return;
      }
      // 편집 영역 → 사분면(좌/우/상/하 28%)은 분할, 가운데는 그 그룹으로 이동.
      const r = g.wrap.getBoundingClientRect();
      const fx = (ev.clientX - r.left) / r.width;
      const fy = (ev.clientY - r.top) / r.height;
      const m = Math.min(fx, 1 - fx, fy, 1 - fy);
      let mode = "center";
      if (m < 0.28) {
        if (m === fx) mode = "split-left";
        else if (m === 1 - fx) mode = "split-right";
        else if (m === fy) mode = "split-top";
        else mode = "split-bottom";
      }
      drop = { group: g, mode };
      // 상위 pane 탭(displayDrop) 미러: 잡은 탭이 srcGroup 의 마지막 탭이라 그 그룹이 닫히면
      //  형제가 확장된 "최종 결과 기하"(rectAfterRemoval)로 예측을 그린다. 자기 그룹 단일탭=no-op(전체).
      const self = g === srcGroup;
      const single = srcGroup.open.length <= 1;
      if (self && single) mode = "center"; // 어디 놔도 no-op → 전체 표시
      const removed = !self && single;     // 마지막 탭을 다른 그룹으로 = srcGroup 닫힘
      const rectOfGroup = (id) => { const gg = this.groups.get(id); if (!gg) return null; const q = gg.wrap.getBoundingClientRect(); return { x: q.left, y: q.top, w: q.width, h: q.height }; };
      const rr = removed ? (T.rectAfterRemoval(this.egRoot, srcGroup.id, g.id, rectOfGroup) || rectOfGroup(g.id)) : rectOfGroup(g.id);
      // 본문(탭바 제외) 기준으로 반쪽(또는 center=전체) 박스.
      const barH = barR.height;
      const bodyTop = rr.y + barH, bodyH = rr.h - barH;
      let zx = rr.x, zy = bodyTop, zw = rr.w, zh = bodyH;
      if (mode === "split-left") zw = rr.w / 2;
      else if (mode === "split-right") { zx = rr.x + rr.w / 2; zw = rr.w / 2; }
      else if (mode === "split-top") zh = bodyH / 2;
      else if (mode === "split-bottom") { zy = bodyTop + bodyH / 2; zh = bodyH / 2; }
      zoneEl.style.left = zx + "px"; zoneEl.style.top = zy + "px"; zoneEl.style.width = zw + "px"; zoneEl.style.height = zh + "px";
      zoneEl.classList.remove("hidden");
    };
    const up = () => {
      window.removeEventListener("pointermove", preMove, true);
      window.removeEventListener("pointerup", preUp, true);
      overlay.removeEventListener("pointermove", move);
      overlay.removeEventListener("pointerup", up);
      overlay.removeEventListener("lostpointercapture", up);
      overlay.remove(); ghost?.remove(); zoneEl?.remove(); insEl?.remove();
      srcTabEl?.classList.remove("drag-src"); srcTabEl = null;
      document.body.classList.remove("tab-dragging");
      if (dragging) {
        this._applyTabDrop(srcGroup, index, drop);
        const sc = (ce) => { ce.stopPropagation(); ce.preventDefault(); window.removeEventListener("click", sc, true); };
        window.addEventListener("click", sc, true);
      }
    };
    const preMove = (ev) => {
      if (dragging) return;
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      start(); move(ev);
    };
    const preUp = () => up();
    window.addEventListener("pointermove", preMove, true);
    window.addEventListener("pointerup", preUp, true);
  }

  _applyTabDrop(srcGroup, index, drop) {
    if (!drop) return;
    const f = srcGroup.open[index];
    if (!f) return;
    if (drop.mode === "tabbar") {
      if (drop.group === srcGroup) {
        let to = drop.index > index ? drop.index - 1 : drop.index;
        to = Math.max(0, Math.min(srcGroup.open.length - 1, to));
        if (to === index) return;
        srcGroup.open.splice(index, 1);
        srcGroup.open.splice(to, 0, f);
        srcGroup.active = to;
        this._renderGroupTabs(srcGroup);
      } else {
        this._moveFile(srcGroup, index, drop.group, drop.index);
      }
      return;
    }
    if (drop.mode === "center") {
      if (drop.group === srcGroup) return;
      this._moveFile(srcGroup, index, drop.group, drop.group.open.length);
      return;
    }
    // 분할(좌/우/상/하): 편집영역 타일링 트리에 새 그룹 삽입 후 파일 이동.
    if (srcGroup === drop.group && srcGroup.open.length <= 1) return; // 자기 자신 단일파일 분할 무의미
    const dir = drop.mode === "split-left" || drop.mode === "split-right" ? "h" : "v";
    const before = drop.mode === "split-left" || drop.mode === "split-top";
    const newG = this._makeGroup();
    const r = T.split(this.egRoot, drop.group.id, dir, newG, before);
    this.egRoot = r.tree;
    this._renderEditorArea();
    const srcIdx = srcGroup.open.indexOf(f);
    this._moveFile(srcGroup, srcIdx, newG, 0);
    this._setActiveGroup(newG.id);
  }

  // 파일을 그룹 간 이동. 같은 Doc 을 두 CodeMirror 에 붙이면 오류나므로,
  //  소스 CM 에서 먼저 떼어낸(다른 doc 로 스왑) 뒤 대상 CM 에 붙인다.
  _moveFile(fromGroup, index, toGroup, insertIndex) {
    if (fromGroup === toGroup) return;
    const f = fromGroup.open[index];
    if (!f) return;
    fromGroup.open.splice(index, 1);
    if (fromGroup.active >= fromGroup.open.length) fromGroup.active = fromGroup.open.length - 1;
    // 소스에서 f.doc 를 해제(다른 파일 활성화 또는 빈 doc 로 스왑).
    if (fromGroup.active < 0) {
      fromGroup.ed.clear();
      fromGroup.editorHost.style.display = "none";
      fromGroup.pluginHost.style.display = "none";
      fromGroup.empty.style.display = "";
    } else {
      this._activate(fromGroup, fromGroup.active);
    }
    // 이제 대상에 붙인다.
    const at = Math.max(0, Math.min(toGroup.open.length, insertIndex));
    toGroup.open.splice(at, 0, f);
    this._activate(toGroup, at);
    if (!fromGroup.open.length && this.groups.size > 1) this._removeGroup(fromGroup);
    this._renderTabs();
    this._renderBody();
  }

  // ── 컨텍스트 메뉴 ──
  _menu(e, n) {
    closeMenu();
    const dirTarget = n.dir ? n.path : parentOf(n.path);
    const isRoot = n.path === this.root;
    const many = this._targets(n).length;   // 여러 개 선택에 대고 연 메뉴면 그 수
    const items = [];
    // VS Code 탐색기와 같은 묶음·순서(2026-10 사용자: "vscode 수준으로"). null = 구분선.
    if (!n.dir && this.opts.onOpenFile && many < 2) {
      items.push([i18n.t('열기'), () => this.opts.onOpenFile(n.path)]);
      items.push([i18n.t('옆으로 열기'), () => this.opts.onOpenFile(n.path, { split: true })]);
      items.push(null);
    }
    items.push([i18n.t('새 파일'), () => this._startCreate(dirTarget, false)]);
    items.push([i18n.t('새 폴더'), () => this._startCreate(dirTarget, true)]);
    if (!n.dir && many < 2 && shareable(n.path)) items.push([i18n.t('링크로 공유'), () => this._share ? this._share(n.path) : void openShare({ path: n.path, host: this.fs.remote ? this.fs.hostDeviceId : (shareHost() || 0), label: n.path, read: () => this.fs.fsRead(n.path) })]);
    if (!this.fs.remote) items.push([i18n.t('Finder에서 보기'), () => this._reveal(n)]);
    if (n.dir && many < 2) {
      items.push([i18n.t('폴더에서 찾기'), () => this._findIn(n.path)]);
      if (!isRoot && this.expanded.has(n.path)) items.push([i18n.t('하위 폴더 모두 접기'), () => this._collapseUnder(n.path)]);
    }
    items.push(null);
    if (!isRoot) {
      items.push([i18n.t('잘라내기'), () => this._clip(n, "cut"), "⌘X"]);
      items.push([i18n.t('복사'), () => this._clip(n, "copy"), "⌘C"]);
    }
    if (_clipboard && _clipboard.fs === this.fs) items.push([i18n.t('붙여넣기'), () => this._paste(dirTarget), "⌘V"]);
    if (!isRoot && many < 2) items.push([i18n.t('복제'), () => this._duplicate(n), "⌘D"]);
    items.push(null);
    items.push([i18n.t('경로 복사'), () => this._copyPath(n, false), "⌥⌘C"]);
    items.push([i18n.t('상대 경로 복사'), () => this._copyPath(n, true), "⇧⌥⌘C"]);
    if (!isRoot) {
      items.push(null);
      if (many < 2) items.push([i18n.t('이름 변경'), () => this._startRename(n), "↩"]);
      items.push([many > 1 ? i18n.t('{n}개 삭제', { n: many }) : i18n.t('삭제'), () => this._delete(n), "⌘⌫", "danger"]);
    }
    const menu = document.createElement("div");
    menu.className = "ctx-menu";
    for (const row of items) {
      if (!row) { const sep = document.createElement("div"); sep.className = "ctx-sep"; menu.appendChild(sep); continue; }
      const [label, fn, kbd, cls] = row.length === 3 && row[2] === "danger" ? [row[0], row[1], "", "danger"] : row;
      const it = document.createElement("div");
      it.className = "ctx-item" + (cls ? " " + cls : "");
      it.textContent = label;
      if (kbd) { const k = document.createElement("span"); k.className = "ctx-kbd"; k.textContent = kbd; it.appendChild(k); }
      it.addEventListener("click", () => { closeMenu(); fn(); });
      menu.appendChild(it);
    }
    document.body.appendChild(menu);
    const x = Math.min(e.clientX, window.innerWidth - 180);
    const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = x + "px"; menu.style.top = y + "px";
    activeMenu = menu;
    setTimeout(() => document.addEventListener("mousedown", closeMenuOnce, true), 0);
  }

  // ── 탐색기 조작(VS Code 미러) ──
  _clip(n, op) {
    const items = this._targets(n).map((x) => ({ path: x.path, dir: !!x.dir }));
    _clipboard = { op, items, fs: this.fs };
    this._toast(op === "cut" ? i18n.t('잘라냈어요') : i18n.t('복사했어요'));
  }
  /** 폴더에서 찾기 — 검색을 그 폴더 안으로 좁히고 검색칸으로 간다(Esc 로 풀린다). */
  _findIn(dir) {
    this.searchScope = dir === this.root ? null : dir;
    this.query = "";
    this._renderTree();
    this.treeEl.querySelector(".ide-search-input")?.focus();
  }
  _collapseUnder(dir) {
    for (const p of [...this.expanded]) if (p.startsWith(dir + "/")) this.expanded.delete(p);
    this._renderBody();
  }
  _uniqueName(dir, name) {
    const p = this._findNode(dir);
    const taken = new Set(((p && p.children) || []).map((c) => baseName(c.path)));
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 1; i < 100; i++) { const c = `${stem} copy${i > 1 ? " " + i : ""}${ext}`; if (!taken.has(c)) return c; }
    return `${stem} copy ${Date.now()}${ext}`;
  }
  async _copyTree(src, dst, isDir) {
    if (!isDir) {
      const r = await this.fs.fsReadBytes(src);
      const w = this.fs.fsWriteB64 || this.fs.fsWriteBytes;
      await w.call(this.fs, dst, r.base64 || "");
      return;
    }
    await this.fs.fsMkdir(dst);
    const t = await this.fs.fsTree(src, 1);
    const kids = (t && (t.children || (Array.isArray(t) ? t : []))) || [];
    for (const k of kids) await this._copyTree(k.path, dst + "/" + baseName(k.path), !!k.dir);
  }
  async _paste(dirTarget) {
    const c = _clipboard;
    if (!c) return;
    try {
      for (const it of c.items || []) {
        if (c.op === "cut") {
          if (dirTarget === it.path || dirTarget.startsWith(it.path + "/") || parentOf(it.path) === dirTarget) continue;
          const dest = dirTarget + "/" + baseName(it.path);
          await this.fs.fsRename(it.path, dest);
          for (const g of this.groups.values()) for (const fo of g.open) if (fo.path === it.path) fo.path = dest;
        } else {
          await this._copyTree(it.path, dirTarget + "/" + this._uniqueName(dirTarget, baseName(it.path)), it.dir);
          const pn0 = this._findNode(dirTarget); if (pn0 && pn0.children) pn0.children.push({ path: dirTarget + "/" + baseName(it.path), name: baseName(it.path), dir: it.dir });   // 다음 것의 이름 겹침 판정용
        }
      }
      if (c.op === "cut") { _clipboard = null; this.tree = null; }
      this.expanded.add(dirTarget);
      const pn = this._findNode(dirTarget); if (pn) pn.children = null;
      await this._reload();
    } catch (e) { this._toast(String(e)); }
  }
  async _duplicate(n) {
    const dir = parentOf(n.path);
    try {
      await this._copyTree(n.path, dir + "/" + this._uniqueName(dir, baseName(n.path)), !!n.dir);
      const pn = this._findNode(dir); if (pn) pn.children = null;
      await this._reload();
    } catch (e) { this._toast(String(e)); }
  }
  async _copyPath(n, relative) {
    const out = [];
    for (const x of this._targets(n)) {
      let t = x.path;
      if (relative) t = x.path === this.root ? "." : x.path.slice(this.root.length).replace(/^\/+/, "");
      else if (this.fs.fsAbs) { try { t = await this.fs.fsAbs(x.path); } catch (_) { /* 상대 경로 그대로 */ } }
      out.push(t);
    }
    const t = out.join("\n");
    try { await navigator.clipboard.writeText(t); this._toast(i18n.t('복사했어요')); } catch (_) { /* noop */ }
  }
  async _reveal(n) {
    try { const abs = await api.fsAbs(n.dir ? n.path : parentOf(n.path)); await api.openPath(abs); } catch (e) { this._toast(String(e)); }
  }
  collapseAll() { this.expanded = new Set([this.root]); this._renderBody(); }

  _startCreate(dirPath, isDir) {
    this.expanded.add(dirPath);
    if (this.tree === null) return;
    this.query = "";
    this._renderTree();
    const box = dirPath === this.root ? this.bodyEl.querySelector(".ide-tree-list") : this.bodyEl.querySelector(`.ide-children[data-parent="${cssEsc(dirPath)}"]`);
    if (!box) return;
    if (dirPath !== this.root) box.style.display = "";
    const depth = dirPath === this.root ? 0 : splitSegs(dirPath.slice(this.root.length)).length;
    const row = document.createElement("div");
    row.className = "ide-node new";
    row.style.paddingLeft = 6 + (dirPath === this.root ? 0 : depth) * 12 + "px";
    row.innerHTML = `<span class="ide-caret ghost"></span><span class="ide-icon">${isDir ? folderIcon(false, 15) : fileIcon("x", 15)}</span>`;
    const input = document.createElement("input");
    input.className = "ide-rename-input";
    input.placeholder = isDir ? i18n.t('폴더 이름') : i18n.t('파일 이름');
    row.appendChild(input);
    box.prepend(row);
    input.focus();
    const done = async (commit) => {
      const name = input.value.trim();
      row.remove();
      if (!commit || !name) return;
      const dest = joinPath(dirPath, name);
      try {
        if (isDir) await this.fs.fsMkdir(dest); else await this.fs.fsCreateFile(dest);
        const node = this._findNode(dirPath);
        if (node) node.children = null;
        await this._reload();
        if (!isDir) this.openFile(dest);
      } catch (e) { this._toast(String(e)); }
    };
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(true); else if (ev.key === "Escape") done(false); });
    input.addEventListener("blur", () => done(true));
  }

  _startRename(n) {
    const row = this.bodyEl.querySelector(`.ide-node[data-path="${cssEsc(n.path)}"]`);
    if (!row) return;
    const nameEl = row.querySelector(".ide-nname");
    const input = document.createElement("input");
    input.className = "ide-rename-input";
    input.value = n.name;
    nameEl.replaceWith(input);
    input.focus(); input.select();
    const done = async (commit) => {
      const name = input.value.trim();
      if (!commit || !name || name === n.name) { this._renderTree(); return; }
      try {
        const dest = joinPath(parentOf(n.path), name);
        await this.fs.fsRename(n.path, dest);
        if (this.selectedPath === n.path) this.selectedPath = dest; // 이름변경 후 선택 유지
        for (const g of this.groups.values()) for (const fo of g.open) if (fo.path === n.path) fo.path = dest;
        const pnode = this._findNode(parentOf(n.path));
        if (pnode) pnode.children = null;
        await this._reload();
        this._renderTabs();
      } catch (e) { this._toast(String(e)); this._renderTree(); }
    };
    input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(true); else if (ev.key === "Escape") done(false); });
    input.addEventListener("blur", () => done(true));
  }

  /**
   * 삭제 — 이 PC 의 파일은 **휴지통으로**(되돌릴 수 있다). 휴지통을 못 쓰는 곳(다른 PC·VM)은 영구 삭제라
   *  같은 대상에 한 번 더 눌러야 지운다(브라우저 confirm 은 웹뷰를 멈춰서 쓰지 않는다).
   */
  async _delete(n) {
    const targets = this._targets(n);
    if (!targets.length) return;
    const canTrash = this.fs === api && typeof api.fsTrash === "function";
    const key = targets.map((x) => x.path).join("\n");
    if (!canTrash && !(this._delArmed && this._delArmed.key === key && Date.now() - this._delArmed.at < 4000)) {
      this._delArmed = { key, at: Date.now() };
      this._toast(targets.length > 1 ? i18n.t('{n}개를 영구 삭제해요. 한 번 더 누르면 지워요', { n: targets.length }) : i18n.t('영구 삭제해요. 한 번 더 누르면 지워요'));
      return;
    }
    this._delArmed = null;
    try {
      let trashed = 0;
      for (const x of targets) {
        if (canTrash) {
          try { await api.fsTrash(x.path); trashed += 1; continue; } catch (e) {
            if (!/TRASH_UNSUPPORTED/.test(String(e))) throw e;
            //  휴지통을 못 쓰는 자리(다른 볼륨 등) — 확인을 받은 뒤에만 영구 삭제한다.
            if (!(this._delArmed2 && this._delArmed2 === key)) { this._delArmed2 = key; this._toast(i18n.t('휴지통으로 옮길 수 없는 위치예요. 한 번 더 누르면 영구 삭제해요')); return; }
          }
        }
        await this.fs.fsDelete(x.path);
      }
      this._delArmed2 = null;
      for (const x of targets) for (const g of this.groups.values()) {
        g.open = g.open.filter((f) => f.path !== x.path && !f.path.startsWith(x.path + "/"));
        if (g.active >= g.open.length) g.active = g.open.length - 1;
        if (g.active < 0) { g.editorHost.style.display = "none"; g.empty.style.display = ""; }
      }
      this.selected = new Set(); this.selectedPath = null; this.selAnchor = null;
      this.tree = null;
      if (trashed) this._toast(trashed > 1 ? i18n.t('{n}개를 휴지통으로 옮겼어요', { n: trashed }) : i18n.t('휴지통으로 옮겼어요'));
      await this._reload();
      this._renderTabs();
    } catch (e) { this._toast(String(e)); }
  }

  // ── 파일 DnD 이동 — pointerdown 대상(row)에 즉시 포인터 캡처(CodeMirror 선택 방지) ──
  _beginNodeDrag(n, e) {
    if (n.path === this.root || e.button !== 0) return;
    const row = e.currentTarget;
    if (!row) return;
    const sx = e.clientX, sy = e.clientY, pid = e.pointerId;
    let dragging = false, ghost = null, overFolder = null, overRow = null, overTerm = null, overTermEl = null;
    let zoneEl = null, insEl = null, dropEditor = null; // 에디터 그룹 위 드롭(파일 열기) 예측
    // 실제 pointerdown 이면 캡처 성공(CM 선택 방지). 실패 시 window 로 폴백(그래도 동작).
    let captured = false;
    try { row.setPointerCapture(pid); captured = true; } catch (_) {}
    const tgt = captured ? row : window;
    const opt = captured ? false : true;
    const clearDrop = () => {
      if (overRow) { overRow.classList.remove("drop"); overRow = null; }
      if (overTermEl) { overTermEl.classList.remove("os-drop"); overTermEl = null; }
      overTerm = null;
      dropEditor = null;
      zoneEl && zoneEl.classList.add("hidden");
      insEl && insEl.classList.add("hidden");
      this.treeEl.classList.remove("drop-root");
    };
    const start = () => {
      dragging = true;
      document.body.classList.add("tab-dragging");
      try { window.getSelection()?.removeAllRanges(); } catch (_) {}
      ghost = document.createElement("div"); ghost.className = "tab-ghost";
      const cnt = this._targets(n).length;
      ghost.innerHTML = `<span class="tg-ic">${fileIcon(n.name, 13)}</span>${esc(n.name)}` + (cnt > 1 ? `<span class="tg-n">+${cnt - 1}</span>` : "");
      document.body.appendChild(ghost);
      zoneEl = document.createElement("div"); zoneEl.className = "drop-zone hidden"; document.body.appendChild(zoneEl);
      insEl = document.createElement("div"); insEl.className = "tab-insert hidden"; document.body.appendChild(insEl);
    };
    const move = (ev) => {
      if (!dragging) { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return; start(); }
      ghost.style.left = ev.clientX + 14 + "px"; ghost.style.top = ev.clientY + 14 + "px";
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      clearDrop();
      overFolder = null;
      const tRow = el && el.closest && el.closest(".ide-node.dir");
      const path = tRow && tRow.dataset.path;
      const inTree = el && el.closest && el.closest(".ide-tree");
      if (path && path !== parentOf(n.path) && !path.startsWith(n.path)) {
        // 폴더 위 → 그 폴더로.
        overFolder = path; overRow = tRow; tRow.classList.add("drop");
      } else if (inTree && parentOf(n.path) !== this.root) {
        // 트리 빈 영역/루트 위 → 루트로(폴더 밖으로 빼기). 이미 루트면 대상 없음.
        overFolder = this.root;
        this.treeEl.classList.add("drop-root");
      } else if (!inTree && !n.dir) {
        // 트리 밖 터미널 pane 위 → 파일 경로 삽입(파일만; 폴더는 이동 전용). os-drop 과 동일 히트테스트.
        const tgt = termTargetAt(ev.clientX * (window.devicePixelRatio || 1), ev.clientY * (window.devicePixelRatio || 1));
        if (tgt) { overTerm = tgt; overTermEl = tgt.pane.el; overTermEl.classList.add("os-drop"); }
        else {
          // 에디터 그룹(.eg) 위 → 그 위치(탭바 순서/가운데/분할)에 파일 열기(예측 표시). 탭 드래그와 동일.
          const egWrap = el && el.closest && el.closest(".eg");
          const g = egWrap && [...this.groups.values()].find((x) => x.wrap === egWrap);
          if (g) {
            const barR = g.tabsBar.getBoundingClientRect();
            if (ev.clientY <= barR.bottom) {
              const tabs = [...g.tablist.querySelectorAll(".ide-tab")];
              let ti = tabs.length;
              for (let k = 0; k < tabs.length; k++) { const tr = tabs[k].getBoundingClientRect(); if (ev.clientX < tr.left + tr.width / 2) { ti = k; break; } }
              const lineX = ti < tabs.length ? tabs[ti].getBoundingClientRect().left : (tabs.length ? tabs[tabs.length - 1].getBoundingClientRect().right : barR.left + 40);
              dropEditor = { group: g, mode: "tabbar" };
              insEl.style.left = lineX - 1 + "px"; insEl.style.top = barR.top + 3 + "px"; insEl.style.height = barR.height - 6 + "px";
              insEl.classList.remove("hidden");
            } else {
              const r = g.wrap.getBoundingClientRect();
              const fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
              const m = Math.min(fx, 1 - fx, fy, 1 - fy);
              const bodyTop = barR.bottom, bodyH = r.bottom - barR.bottom;
              let mode = "center", zx = r.left, zy = bodyTop, zw = r.width, zh = bodyH;
              if (m < 0.28) {
                if (m === fx) { mode = "split-left"; zw = r.width / 2; }
                else if (m === 1 - fx) { mode = "split-right"; zx = r.left + r.width / 2; zw = r.width / 2; }
                else if (m === fy) { mode = "split-top"; zh = bodyH / 2; }
                else { mode = "split-bottom"; zy = bodyTop + bodyH / 2; zh = bodyH / 2; }
              }
              dropEditor = { group: g, mode };
              zoneEl.style.left = zx + "px"; zoneEl.style.top = zy + "px"; zoneEl.style.width = zw + "px"; zoneEl.style.height = zh + "px";
              zoneEl.classList.remove("hidden");
            }
          }
        }
      }
    };
    const finish = async () => {
      tgt.removeEventListener("pointermove", move, opt);
      tgt.removeEventListener("pointerup", finish, opt);
      row.removeEventListener("lostpointercapture", finish);
      try { row.releasePointerCapture(pid); } catch (_) {}
      // 드롭 대상은 clearDrop 이 상태(overTerm/overRow)를 지우기 전에 캡처한다 — clearDrop 이 overTerm 을
      //  null 로 만든 뒤 아래 분기가 읽으면 삽입이 절대 안 된다(실측 버그).
      const dropTerm = overTerm, dropFolder = overFolder, dropEd = dropEditor;
      clearDrop();
      ghost?.remove(); zoneEl?.remove(); insEl?.remove();
      document.body.classList.remove("tab-dragging");
      if (dragging) {
        const sc = (ce) => { ce.stopPropagation(); ce.preventDefault(); window.removeEventListener("click", sc, true); };
        window.addEventListener("click", sc, true);
        //  놓는 순간의 클릭만 삼킨다 — 클릭이 안 생긴 드롭(다른 행 위에서 놓음) 뒤에 남아 **다음 진짜 클릭**을 먹지 않게.
        setTimeout(() => window.removeEventListener("click", sc, true), 80);
      }
      if (dragging && dropEd) {
        // 에디터 그룹 위 드롭 = 그 위치에 파일 열기(터미널/폴더보다 우선).
        try { await this._openFileToDrop(n.path, dropEd.group, dropEd.mode); } catch (e) { this._toast(String(e)); }
      } else if (dragging && dropTerm) {
        // 파일을 터미널 pane 에 드롭 → 절대경로(원격은 폴백=워크스페이스 상대) 를 터미널에 삽입.
        try {
          const parts = [];
          for (const x of this._targets(n)) {
            let p = this.fs.fsAbs ? await this.fs.fsAbs(x.path).catch(() => null) : null;
            if (!p) p = x.path.startsWith(this.root + "/") ? x.path.slice(this.root.length + 1) : x.path;
            parts.push(shq(p));
          }
          insertIntoTerminal(dropTerm, parts.join(" ") + " ");
        } catch (e) { this._toast(String(e)); }
      } else if (dragging && dropFolder) {
        try {
          // ⌥ 누른 채 놓기 = 복사(VS Code 와 같다). 아니면 이동.
          const moved = [];
          for (const x of this._targets(n)) {
            const nm = x.name || baseName(x.path);
            if (!_dragAlt && !(parentOf(x.path) === dropFolder || dropFolder === x.path || dropFolder.startsWith(x.path + "/"))) moved.push(joinPath(dropFolder, nm));
            if (_dragAlt) {
              await this._copyTree(x.path, joinPath(dropFolder, this._uniqueName(dropFolder, nm)), !!x.dir);
            } else {
              if (parentOf(x.path) === dropFolder || dropFolder === x.path || dropFolder.startsWith(x.path + "/")) continue;   // 제자리·제 안으로는 안 옮긴다
              const dest = joinPath(dropFolder, nm);
              await this.fs.fsRename(x.path, dest);
              for (const g of this.groups.values()) for (const fo of g.open) if (fo.path === x.path) fo.path = dest;
            }
          }
          //  옮긴 것들이 새 자리에서 그대로 선택돼 있게(옛 경로가 선택에 남으면 다음 동작이 엉뚱한 것을 잡는다).
          if (moved.length) { this.selected = new Set(moved); this.selectedPath = moved[moved.length - 1]; this.selAnchor = this.selectedPath; }
          this.tree = null;
          this.searchTree = null;
          this.expanded.add(dropFolder);
          await this._reload();
        } catch (e) { this._toast(String(e)); }
      }
    };
    tgt.addEventListener("pointermove", move, opt);
    tgt.addEventListener("pointerup", finish, opt);
    row.addEventListener("lostpointercapture", finish);
  }

  _findNode(path, nodes = this.tree) {
    if (!nodes) return null;
    for (const n of nodes) {
      if (n.path === path) return n;
      if (n.dir && n.children) { const f = this._findNode(path, n.children); if (f) return f; }
    }
    return null;
  }

  refresh() { setTimeout(() => this.groups.forEach((g) => g.ed?.refresh()), 0); }
  /** 앱 테마 전환 → 모든 그룹 CM 테마 교체(pane.js onAppearanceChange 가 호출). */
  setTheme(name) { this.groups.forEach((g) => { try { g.ed?.setTheme(name); } catch (_) {} }); }

  // 파일트리에서 잡은 파일을 에디터 그룹 드롭 위치에 "여는" 동작(탭 이동 아님). tabbar/center=그 그룹,
  //  split-*=그 방향 새 그룹. 모바일 openRelToDrop 미러.
  async _openFileToDrop(path, group, mode) {
    if (mode === "tabbar" || mode === "center") {
      await this.openFile(path, undefined, group);
      this._setActiveGroup(group.id);
      return;
    }
    const dir = mode === "split-left" || mode === "split-right" ? "h" : "v";
    const before = mode === "split-left" || mode === "split-top";
    const newG = this._makeGroup();
    const r = T.split(this.egRoot, group.id, dir, newG, before);
    this.egRoot = r.tree;
    this._renderEditorArea();
    await this.openFile(path, undefined, newG);
    this._setActiveGroup(newG.id);
  }

  // ── 외부 변경 리컨실러 — 열린 파일(디스크) ↔ 버퍼 동기화 + 주기적 트리 갱신 ──
  //  dirty(내가 편집 중)인 파일은 보호(마지막 저장 승리 — 모바일 IDE 와 동일 정책).
  async _reconcileDisk() {
    if (this._reconciling) return;
    this._reconciling = true;
    try {
      const seen = new Set(); // 같은 path 는 linkedDoc 공유 — 한 번만
      for (const g of this.groups.values()) {
        for (const f of g.open) {
          if (f.dirty || f.virtual || (f.plug && f.plug.editor.bytes) || seen.has(f.path)) continue; // 바이트 플러그인 문서(저장 때 견준다)·가상 문서(diff)는 디스크 리컨실 제외
          seen.add(f.path);
          let content;
          try { content = await this.fs.fsRead(f.path); } catch (_) { continue; }
          if (typeof content !== "string" || f.dirty || f.doc.same(content)) continue;
          this._applyExternal(f, content);
        }
      }
      // 트리·git 표시는 여기서 **주기로 돌리지 않는다**(2026-10-23).
      //  ★ 0.1.385 는 7.2초 전체 재조회를 "없앴다"고 했지만 실제로는 30초로 늘린 것뿐이었고(키 입력만 보고 미뤄서
      //   스크롤 중엔 그대로 돌았다), 뒤에 6초 git 갱신까지 붙었다 — 사용자 "1~5분마다 끊긴다" 재발의 용의자.
      //  갱신은 사건으로만 한다: 창 포커스 복귀·패널 열기·내 파일 조작(기존) + 에이전트 한 턴이 끝났을 때
      //  (workspace-view 가 state.onAgentTurnEnd 로 부른다 — 에이전트가 고친 파일이 곧 표시된다).
    } finally { this._reconciling = false; }
  }
  async refreshTreeQuiet() {
    if (this._treeBusy) return;
    this._treeBusy = true;
    jobMark("tree");
    try {
      const t = await this.fs.fsTree(this.root, 4);
      const t0 = performance.now();
      if (JSON.stringify(t) !== JSON.stringify(this.tree)) { this.tree = t; this._renderTree(); }
      noteSlow("tree", performance.now() - t0);
    } catch (_) { /* noop */ } finally { this._treeBusy = false; }
    void this._refreshGit();
  }
  _applyExternal(f, content) {
    this._reloadingExternal = true;
    try {
      // 이 문서를 표시 중인 그룹들의 커서/스크롤 보존 후 교체(linkedDoc 라 한 번이면 전 그룹 반영)
      const views = [];
      for (const g of this.groups.values()) {
        const cf = g.open[g.active];
        if (cf && cf.path === f.path) views.push({ g, v: g.ed.view() });
      }
      f.doc.setValue(content);
      for (const v of views) v.g.ed.restore(v.v);
      for (const g of this.groups.values()) for (const o of g.open) if (o.path === f.path && o.plug) { o.plug.version++; o.plug.frame?.sendDoc(); }
      for (const g of this.groups.values()) { const cf = g.open[g.active]; if (cf && cf.path === f.path && cf.preview && !cf.asText && cf.preview.text != null) this._renderPreview(g, cf); }
    } finally { this._reloadingExternal = false; }
  }

  dispose() {
    if (this._syncTimer) { clearInterval(this._syncTimer); this._syncTimer = null; }
    // 대기 중 자동 저장 즉시 플러시(pane 닫기/앱 종료 시 편집분 유실 방지).
    this._autoTimers.forEach((t) => clearTimeout(t));
    this._autoTimers.clear();
    const seen = new Set();
    for (const g of this.groups.values()) for (const f of g.open) {
      if (f.plug && f.plug.frame) { f.plug.frame.o.onStop = null; f.plug.frame.stop(); }
      if (f.dirty && f.plug && f.plug.editor.bytes) { if (!seen.has(f.path)) { seen.add(f.path); this.fs.fsWriteB64(f.path, f.bytes).catch(() => {}); } continue; }
      if (f.dirty && !seen.has(f.path)) { seen.add(f.path); this.fs.fsWrite(f.path, f.doc.getValue()).catch(() => {}); }
    }
    _ideInstances.delete(this);
    syncGlobalDirty();
    this.closeSearch(); closeMenu();
    for (const g of this.groups.values()) { try { g.ed.dispose(); } catch (_) { /* noop */ } for (const f of g.open) { try { f.doc?.release(); } catch (_) { /* noop */ } } }
  }
  _toast(msg) {
    const d = document.createElement("div"); d.className = "ide-toast"; d.textContent = msg;
    this.mainEl.appendChild(d); setTimeout(() => d.remove(), 2800);
  }
}

// ── 컨텍스트 메뉴 전역 ──
let activeMenu = null;
let _dragAlt = false; // 트리 드래그 중 ⌥ 상태(놓는 순간 복사/이동 판정)
window.addEventListener("keydown", (e) => { if (e.key === "Alt") _dragAlt = true; }, true);
window.addEventListener("keyup", (e) => { if (e.key === "Alt") _dragAlt = false; }, true);
window.addEventListener("pointermove", (e) => { _dragAlt = e.altKey; }, true);
/** git 상태 글자 → 툴팁 문구. */
const GIT_TEXT = { M: '수정됨', A: '추가됨', D: '삭제됨', R: '이름 변경됨', C: '복사됨', U: '추적 안 함', "!": '충돌' };
let _clipboard = null; // 탐색기 잘라내기/복사 버퍼 { op, path, dir, fs } — 같은 전송 계층(fs) 안에서만 붙여넣는다
function closeMenu() { activeMenu?.remove(); activeMenu = null; }
function closeMenuOnce(e) {
  if (activeMenu && !activeMenu.contains(e.target)) { closeMenu(); document.removeEventListener("mousedown", closeMenuOnce, true); }
}
function cssEsc(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/"/g, '\\"'); }


const kind0 = (p) => PV.previewKind(p);
function unb64(s) { const b = atob(s || ""); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; }
function b64Bytes(buf) { const u = new Uint8Array(buf); let b = ""; for (let i = 0; i < u.length; i += 8192) b += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(b); }

// ── 미리보기 보조 ─────────────────────────────────────────────────────────────
/** UTF-8 문자열 → base64(한글 SVG 도 안전하게). btoa 는 라틴1만 받는다. */
function b64Utf8(s) {
  const bytes = new TextEncoder().encode(String(s || ""));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + "MB";
  if (v >= 1024) return Math.round(v / 1024) + "KB";
  return v + "B";
}

/** JSON 트리 — 객체/배열은 접었다 펼 수 있게. 잎은 값 그대로. */
function jsonTree(value, key = null, depth = 0) {
  const wrap = document.createElement("div");
  wrap.className = "ide-json-node";
  const isObj = value && typeof value === "object";
  if (!isObj) {
    wrap.innerHTML = (key != null ? `<span class="ide-json-key">${pvEsc(String(key))}</span><span class="ide-json-sep">:</span>` : "")
      + `<span class="ide-json-val ide-json-${value === null ? "null" : typeof value}">${pvEsc(JSON.stringify(value))}</span>`;
    return wrap;
  }
  const arr = Array.isArray(value);
  const entries = arr ? value.map((v, i) => [i, v]) : Object.entries(value);
  const head = document.createElement("div");
  head.className = "ide-json-head";
  const caret = document.createElement("span");
  caret.className = "ide-json-caret";
  head.append(caret);
  const label = document.createElement("span");
  label.innerHTML = (key != null ? `<span class="ide-json-key">${pvEsc(String(key))}</span><span class="ide-json-sep">:</span>` : "")
    + `<span class="ide-json-brace">${arr ? "[" : "{"}</span>`
    + `<span class="ide-json-count">${entries.length}</span>`
    + `<span class="ide-json-brace">${arr ? "]" : "}"}</span>`;
  head.append(label);
  const kids = document.createElement("div");
  kids.className = "ide-json-kids";
  // 깊은 문서가 열자마자 수천 줄이 되지 않게 3단계까지만 펼친다.
  const open = depth < 3;
  kids.style.display = open ? "" : "none";
  caret.textContent = open ? "▾" : "▸";
  head.addEventListener("click", () => {
    const now = kids.style.display === "none";
    kids.style.display = now ? "" : "none";
    caret.textContent = now ? "▾" : "▸";
  });
  for (const [k, v] of entries) kids.append(jsonTree(v, k, depth + 1));
  wrap.append(head, kids);
  return wrap;
}
