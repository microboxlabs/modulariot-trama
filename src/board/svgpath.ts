// Path2D objects that keep their SVG path data, so the SVG export can draw what canvas code fills and strokes.
const data = new WeakMap<Path2D, string>();

const num = (n: number) => String(Number(n.toPrecision(8)));

/** A Path2D of SVG path data `d`; null where Path2D does not exist. */
export function svgPath(d: string): Path2D | null {
  if (typeof Path2D === "undefined") return null;
  const p = new Path2D(d);
  data.set(p, d);
  return p;
}

/** The SVG path data of a path made by `svgPath`. */
export const pathData = (p: Path2D): string | undefined => data.get(p);

/** Builds SVG path data with the Path2D calls the board uses. */
export class PathBuilder {
  private readonly parts: string[] = [];

  moveTo(x: number, y: number) {
    this.parts.push(`M${num(x)} ${num(y)}`);
  }

  lineTo(x: number, y: number) {
    this.parts.push(`L${num(x)} ${num(y)}`);
  }

  closePath() {
    this.parts.push("Z");
  }

  /** A whole axis-aligned ellipse as its own subpath. */
  ellipse(cx: number, cy: number, rx: number, ry: number) {
    const r = `${num(rx)} ${num(ry)} 0 1 0`;
    this.parts.push(`M${num(cx + rx)} ${num(cy)}A${r} ${num(cx - rx)} ${num(cy)}A${r} ${num(cx + rx)} ${num(cy)}Z`);
  }

  add(d: string) {
    this.parts.push(d);
  }

  build(): Path2D | null {
    return svgPath(this.parts.join(""));
  }
}
