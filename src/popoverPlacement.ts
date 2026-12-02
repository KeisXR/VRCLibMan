/**
 * ポップオーバーを上に開くべきか判定する。
 * 下側の空きが `needed`（px）より狭く、上側のほうが広ければ true（`.up` を付ける）。
 */
export function popoverOpensUp(
  anchor: { top: number; bottom: number },
  viewHeight: number,
  needed = 240,
): boolean {
  const below = viewHeight - anchor.bottom - 12;
  const above = anchor.top - 12;
  return below < needed && above > below;
}
