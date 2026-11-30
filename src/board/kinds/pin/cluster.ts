// Screen footprints of ModularIoT pins and clusters, and the merging that keeps drawn clusters apart.

/** Height of a cluster's drop for `n` units: 1.33 × a single pin at 2 units, 1.75 × at 100, 2 × from 1,000. */
export const clusterHeight = (single: number, n: number) => single * Math.min(2, 1.25 + 0.25 * Math.log10(Math.max(2, n)));

/** Size of a cluster's symptom badge against its drop, and how far ahead of the anchor its bottom sits. */
export const CLUSTER_BADGE = { scale: 0.6, at: 0.3 } as const;

/** The yellow count of a cluster of height `h`: offset from the anchor, size and font, `px` being a 28-unit pin's pixel. */
export function countPill(n: number, h: number, px: number) {
  const size = (11 + Math.min(2, Math.log10(Math.max(1, n)))) * px;
  const w = String(n).length * size * 0.62 + 14 * px;
  return { dx: -0.3 * h, dy: 0.26 * h, w, h: size + 9 * px, size };
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** What a cluster draws around its anchor: the upright drop (0.6 h wide, tip 0.57 h up, base 0.3 h down), its badge and its count. */
export function clusterBox(x: number, y: number, n: number, single: number, px: number, badge = true): Box {
  const h = clusterHeight(single, n);
  const p = countPill(n, h, px);
  const top = badge ? (CLUSTER_BADGE.at + 0.7 * CLUSTER_BADGE.scale) * h : 0.57 * h;
  return {
    x0: x + Math.min(-0.3 * h, p.dx - p.w / 2),
    x1: x + 0.3 * h,
    y0: y - top,
    y1: y + Math.max(0.3 * h, p.dy + p.h / 2),
  };
}

/** A single pin turns with its heading, so its drop takes a square around the anchor as wide as the drop is long. */
export const pinBox = (x: number, y: number, single: number): Box => ({ x0: x - 0.57 * single, x1: x + 0.57 * single, y0: y - 0.57 * single, y1: y + 0.57 * single });

const hits = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

export interface SpreadPoint {
  key: string;
  x: number;
  y: number;
  rank: number;
}

interface Item {
  keys: number[];
  sx: number;
  sy: number;
  box: Box;
}

const cellId = (gx: number, gy: number) => gx * 65_536 + gy;

function gridOf(live: readonly Item[], cell: number): Map<number, number[]> {
  const grid = new Map<number, number[]>();
  live.forEach((it, i) => {
    const k = cellId(Math.floor(it.box.x0 / cell), Math.floor(it.box.y0 / cell));
    const list = grid.get(k);
    if (list) list.push(i);
    else grid.set(k, [i]);
  });
  return grid;
}

function nearOf(live: readonly Item[], grid: Map<number, number[]>, cell: number, i: number, gone: Set<number>): number[] {
  const box = live[i].box;
  const gx = Math.floor(box.x0 / cell);
  const gy = Math.floor(box.y0 / cell);
  const near: number[] = [];
  for (let x = gx - 1; x <= gx + 1; x++) {
    for (let y = gy - 1; y <= gy + 1; y++) {
      for (const j of grid.get(cellId(x, y)) ?? []) if (j !== i && !gone.has(j) && hits(box, live[j].box)) near.push(j);
    }
  }
  return near;
}

/** One pass: each cluster, the largest first, takes in what it touches. Returns the remaining items, or null when nothing merged. */
function mergePass(live: Item[], boxOf: (it: Item) => Box): Item[] | null {
  let cell = 1;
  for (const it of live) cell = Math.max(cell, it.box.x1 - it.box.x0, it.box.y1 - it.box.y0);
  const grid = gridOf(live, cell);
  const order = live.map((_, i) => i).filter((i) => live[i].keys.length > 1).sort((a, b) => live[b].keys.length - live[a].keys.length || a - b);
  const gone = new Set<number>();
  let merged = false;
  for (const i of order) {
    if (gone.has(i)) continue;
    const near = nearOf(live, grid, cell, i, gone);
    if (!near.length) continue;
    const it = live[i];
    for (const j of near) {
      gone.add(j);
      it.keys.push(...live[j].keys);
      it.sx += live[j].sx;
      it.sy += live[j].sy;
    }
    it.box = boxOf(it);
    merged = true;
  }
  const rest = live.filter((_, i) => !gone.has(i));
  return merged ? rest : null;
}

/** Plain string order, as `<` compares. */
export const compareKeys = (a: string, b: string) => (a < b ? -1 : Number(a > b));

/**
 * Grows `groups` (keys of overlapping units, from `overlaps`) until no cluster's drawn footprint touches another
 * cluster or a pin: a cluster takes in every unit or cluster it touches, the largest first, and the pass repeats
 * with the new centres and sizes. `single` is a pin's height on screen; `badged` says whether a group draws a badge.
 */
export function separate(points: readonly SpreadPoint[], groups: readonly string[][], single: number, px: number, badged: (keys: string[]) => boolean = () => true): string[][] {
  const index = new Map(points.map((p, i) => [p.key, i]));
  const grouped = new Set<number>();
  const items: Item[] = [];
  const keysOf = (it: Item) => it.keys.map((i) => points[i].key);
  const boxOf = (it: Item): Box => {
    const x = it.sx / it.keys.length;
    const y = it.sy / it.keys.length;
    return it.keys.length > 1 ? clusterBox(x, y, it.keys.length, single, px, badged(keysOf(it))) : pinBox(x, y, single);
  };
  const add = (keys: number[]) => {
    const it: Item = { keys, sx: 0, sy: 0, box: { x0: 0, y0: 0, x1: 0, y1: 0 } };
    for (const i of keys) {
      it.sx += points[i].x;
      it.sy += points[i].y;
    }
    it.box = boxOf(it);
    items.push(it);
  };
  for (const g of groups) {
    const keys = g.map((k) => index.get(k)).filter((i): i is number => i !== undefined);
    for (const i of keys) grouped.add(i);
    if (keys.length) add(keys);
  }
  points.forEach((_, i) => grouped.has(i) || add([i]));

  let live = items;
  for (let pass = 0; pass < 32; pass++) {
    const next = mergePass(live, boxOf);
    if (!next) break;
    live = next;
  }
  const byRank = (a: number, b: number) => points[b].rank - points[a].rank || compareKeys(points[a].key, points[b].key);
  return live.filter((it) => it.keys.length > 1).map((it) => it.keys.toSorted(byRank).map((i) => points[i].key));
}

/** True when two drawn footprints share any area: the invariant `separate` keeps for clusters. */
export const overlapping = hits;
