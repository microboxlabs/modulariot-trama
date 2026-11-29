/** How many tiled maps (each a WebGL context) live at once. */
export const MAX_LIVE = 6;
/** Seconds a map stays alive after it left the screen, so panning back does not reload it. */
export const LINGER_OFF_SCREEN_S = 10;
/** Seconds it stays after the board zoomed out to far view. */
export const LINGER_FAR_S = 2;

export interface Seen {
  /** Tiles asked for, a token exists, on screen and in near view this frame. */
  wanted: boolean;
  /** Seconds when it was last wanted. */
  wantedAt: number;
  /** Why it is not wanted now; decides how long it lingers. */
  away?: "off_screen" | "far" | "schematic";
}

/**
 * Which maps to keep, given the ones alive and what each node needed this frame.
 * Wanted maps that are alive stay first, then new wanted ones by id, then
 * lingering ones by how recently they were wanted, up to MAX_LIVE.
 */
export function plan(alive: ReadonlySet<string>, seen: ReadonlyMap<string, Seen>, t: number, max = MAX_LIVE): Set<string> {
  const wanted = [...seen].filter(([, s]) => s.wanted).map(([id]) => id);
  const order = [...wanted.filter((id) => alive.has(id)), ...wanted.filter((id) => !alive.has(id)).sort((a, b) => a.localeCompare(b))];
  const lingering = [...alive]
    .filter((id) => {
      const s = seen.get(id);
      if (!s || s.wanted || s.away === "schematic") return false;
      return t - s.wantedAt < (s.away === "far" ? LINGER_FAR_S : LINGER_OFF_SCREEN_S);
    })
    .sort((a, b) => seen.get(b)!.wantedAt - seen.get(a)!.wantedAt);
  return new Set([...order, ...lingering].slice(0, max));
}

/** Seconds until the next lingering map expires, or null when none lingers. */
export function nextExpiry(alive: ReadonlySet<string>, seen: ReadonlyMap<string, Seen>, t: number): number | null {
  let next: number | null = null;
  for (const id of alive) {
    const s = seen.get(id);
    if (!s || s.wanted) continue;
    const left = s.wantedAt + (s.away === "far" ? LINGER_FAR_S : LINGER_OFF_SCREEN_S) - t;
    if (left > 0 && (next === null || left < next)) next = left;
  }
  return next;
}
