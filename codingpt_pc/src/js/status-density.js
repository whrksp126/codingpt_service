// 상태바 접힘 판정(순수) — 참고 앱 status-bar-density / pickCollapsedUsageChips.
/** 색 기준 — 80%↑ 오류, 60%↑ 경고. */
export function usageTone(pct) { return pct >= 80 ? "err" : pct >= 60 ? "warn" : ""; }
/** 넘친 폭만큼 "+N" 으로 접을 칩 — 여유 있는 것(60% 미만)을 뒤에서부터, 그래도 모자라면 급한 것을 뒤에서부터. → 접을 id 목록. */
export function collapseChips(chips, over) {
  const drop = [];
  let left = over;
  const take = (pred) => {
    for (let i = chips.length - 1; i >= 0 && left > 0; i--) {
      const c = chips[i];
      if (drop.includes(c.id) || !pred(c)) continue;
      drop.push(c.id); left -= c.w;
    }
  };
  take((c) => c.pct < 60);
  take(() => true);
  return drop;
}
