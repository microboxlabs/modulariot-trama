// The hatch: diagonal accent lines that mark rows that are not the complete data, or rows left out.
import { THEME } from "../theme";
import { withAlpha } from "./kinds/color";

/** Units between two lines; each line is one unit wide. */
export const HATCH_GAP = 5;
/** Tile pixels per board unit, so the lines stay sharp when zoomed in. */
const RES = 8;

const patterns = new Map<string, CanvasPattern | null>();

function tile(accent: string): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  c.width = HATCH_GAP * RES;
  c.height = HATCH_GAP * RES;
  const g = c.getContext("2d");
  if (!g) return null;
  g.fillStyle = withAlpha(accent, 0.1);
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = withAlpha(accent, 0.55);
  g.fillRect(0, 0, RES, c.height);
  return c;
}

/** The hatch as a fill or stroke style in board units, for the current theme; the flat tint where a context has no patterns. */
export function hatch(ctx: CanvasRenderingContext2D): CanvasPattern | string {
  const key = THEME.accent;
  let p = patterns.get(key);
  if (p === undefined) {
    const t = typeof ctx.createPattern === "function" ? tile(key) : null;
    p = t ? ctx.createPattern(t, "repeat") : null;
    if (p && typeof DOMMatrix !== "undefined") p.setTransform(new DOMMatrix().rotateSelf(45).scaleSelf(1 / RES));
    patterns.set(key, p);
  }
  return p ?? withAlpha(THEME.accent, 0.1);
}

/** A round swatch of hatch with its accent ring, as quality chips start. */
export function hatchSwatch(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, px: number) {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = hatch(ctx);
  ctx.fill();
  ctx.strokeStyle = withAlpha(THEME.accent, 0.5);
  ctx.lineWidth = Math.max(px, 0.75);
  ctx.stroke();
}
