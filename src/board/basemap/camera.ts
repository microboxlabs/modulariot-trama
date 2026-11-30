export type LonLat = [number, number];
/** West, south, east, north. */
export type Bounds = [number, number, number, number];

export interface View {
  center: LonLat;
  zoom: number;
}

/**
 * The camera of each tiled map for the session, by node id: a map follows its
 * data until the person moves it, then keeps the view they chose, also when
 * its GL map is created again. Zoom is kept at board zoom 1, since a map's
 * zoom depends on its size on screen.
 */
export class Cameras {
  private readonly moved = new Map<string, View>();

  follows(id: string): boolean {
    return !this.moved.has(id);
  }

  /** Records the view the person left map `id` at, sized for board zoom `k`. */
  remember(id: string, view: View, k: number) {
    this.moved.set(id, { center: view.center, zoom: view.zoom - Math.log2(k) });
  }

  /** The view the person left map `id` at, for board zoom `k`; null while it follows its data. */
  recall(id: string, k: number): View | null {
    const v = this.moved.get(id);
    return v ? { center: v.center, zoom: v.zoom + Math.log2(k) } : null;
  }

  /** Goes back to following the data. */
  reframe(id: string) {
    this.moved.delete(id);
  }
}

export const sessionCameras = new Cameras();

/** Where to centre a map showing `shown` so that `at` is in view, keeping the zoom; null when it already is. */
export function revealCenter(shown: Bounds, at: LonLat): LonLat | null {
  const [w, s, e, n] = shown;
  return at[0] >= w && at[0] <= e && at[1] >= s && at[1] <= n ? null : at;
}
