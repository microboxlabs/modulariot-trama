/** A label beside the chart, joined to its part by a line. */
export interface Callout {
  key: string;
  /** 1 to the right of the chart, -1 to the left. */
  side: 1 | -1;
  /** Where the line leaves the part. */
  ax: number;
  ay: number;
  /** Where the line bends toward the label. */
  bx: number;
  /** Height the label points at, and the one it gets. */
  want: number;
  y: number;
  weight: number;
}

/** Spaces labels sorted by `want` at least `row` apart, inside `top` and `bottom`. */
function settle(list: Callout[], top: number, bottom: number, row: number) {
  let next = top;
  for (const c of list) {
    c.y = Math.max(c.want, next);
    next = c.y + row;
  }
  let limit = bottom;
  for (let i = list.length - 1; i >= 0; i--) {
    list[i].y = Math.min(list[i].y, limit);
    limit = list[i].y - row;
  }
}

function placeSide(list: Callout[], top: number, bottom: number, max: number, row: number, reach: number): Callout[] {
  const rows = Math.max(1, Math.min(max, Math.floor((bottom - top) / row) + 1));
  let kept = [...list].sort((a, b) => b.weight - a.weight).slice(0, rows).sort((a, b) => a.want - b.want);
  while (kept.length) {
    settle(kept, top, bottom, row);
    if (kept.every((c) => Math.abs(c.y - c.want) <= reach)) break;
    const moved = kept.filter((c) => Math.abs(c.y - c.want) > 0.5);
    const lightest = moved.reduce((a, c) => (c.weight < a.weight ? c : a), moved[0]);
    kept = kept.filter((c) => c !== lightest);
  }
  return kept;
}

/**
 * Gives the `max` heaviest labels of each side a height, `row` apart between `top` and `bottom`. Where
 * labels crowd, the lightest ones go until none is more than `reach` from the height it points at.
 */
export function placeCallouts(items: Callout[], top: number, bottom: number, max: number, row = 13, reach = 30): Callout[] {
  return ([-1, 1] as const).flatMap((side) => placeSide(items.filter((c) => c.side === side), top, bottom, max, row, reach));
}
