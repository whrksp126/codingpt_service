// 워크스페이스 목록 보기 설정 — 판정만(순수). 참고 앱 WorkspaceOptions 의 정렬·필터·카드 모양을 우리 목록에 맞춘 것.
// ⚠ 앱(codingpt_app/src/workspace/home/wsView.ts)에 같은 구현이 있고 대조 테스트(test/sidebar-view.mjs)가 비교한다.
// 항목 = { id, name, pinned?, at?, attention?, unread?, online?, live?, active? }

export const SORTS = ["manual", "activity", "recent", "name"];
export const DEFAULT_VIEW = { sort: "manual", hideOffline: false, hideIdle: false, unreadOnly: false, compact: false };

export function normView(v) {
  const o = v && typeof v === "object" ? v : {};
  return {
    sort: SORTS.includes(o.sort) ? o.sort : "manual",
    hideOffline: !!o.hideOffline, hideIdle: !!o.hideIdle, unreadOnly: !!o.unreadOnly, compact: !!o.compact,
  };
}
export function activeFilters(view) {
  return (view.hideOffline ? 1 : 0) + (view.hideIdle ? 1 : 0) + (view.unreadOnly ? 1 : 0);
}
/** 거르고 줄 세운다. 지금 보고 있는 것은 거르지 않는다(눈앞의 것이 목록에서 사라지면 길을 잃는다). 고정은 늘 위. */
export function viewList(items, view) {
  const kept = (items || []).map((x, i) => ({ x, i })).filter(({ x }) => x.active || (
    !(view.hideOffline && x.online === false) && !(view.hideIdle && !x.live) && !(view.unreadOnly && !x.unread && !x.attention)));
  const pin = (r) => (r.x.pinned ? 0 : 1);
  const name = (r) => String(r.x.name || "").toLowerCase();
  const rank = (r) => (r.x.attention ? 0 : r.x.unread ? 1 : r.x.live ? 2 : 3);
  kept.sort((a, b) => {
    const p = pin(a) - pin(b);
    if (p) return p;
    if (view.sort === "name") return name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : a.i - b.i;
    if (view.sort === "recent") return ((b.x.at || 0) - (a.x.at || 0)) || (a.i - b.i);
    if (view.sort === "activity") return (rank(a) - rank(b)) || ((b.x.at || 0) - (a.x.at || 0)) || (a.i - b.i);
    return a.i - b.i;
  });
  return kept.map((r) => r.x);
}
