import { bisector } from "d3-array";
import { Marks, MOVE_S, progress, type Mark } from "./marks";
import type { Shape } from "./plot.data";
import type { Frame } from "./types";

type Nums = Record<string, number>;
type Line = Extract<Shape, { kind: "path" | "area" }>;

/** A bar of a new category grows from zero with the rest of its stack; one added to a category that was there grows from its own base. */
const enter = (v: Nums): Nums => ("v1" in v ? { ...v, v0: v.known ? v.v0 : 0, v1: v.known ? v.v0 : 0 } : v);
const exit = (v: Nums): Nums => ("v1" in v ? { ...v, v0: 0, v1: 0 } : v);

function valuesOf(sh: Shape, known: boolean): Nums {
  if (sh.kind === "rect") return { a0: sh.a0, a1: sh.a1, v0: sh.v0, v1: sh.v1, known: Number(known) };
  if (sh.kind === "dot") return { x: sh.x, y: sh.y, size: sh.size };
  if (sh.kind === "tick" || sh.kind === "text") return { x: sh.x, y: sh.y };
  if (sh.kind === "box") return { a0: sh.a0, a1: sh.a1, lo: sh.lo, q1: sh.q1, mid: sh.mid, q3: sh.q3, hi: sh.hi };
  if (sh.kind === "arrow") return { x: sh.x, y: sh.y, x2: sh.x2, y2: sh.y2 };
  return {};
}

function nameOf(sh: Shape): string {
  switch (sh.kind) {
    case "rect":
      return `r|${sh.tip.title}|${sh.color}`;
    case "dot":
    case "tick":
      return `d|${sh.color}`;
    case "text":
      return `t|${sh.text}`;
    case "rule":
      return `u|${sh.x}|${sh.y}`;
    case "box":
      return `b|${sh.tip.title}|${sh.color}`;
    case "arrow":
      return `a|${sh.color}`;
    case "poly":
      return `g|${sh.id}`;
    default:
      return `p|${sh.color}`;
  }
}

type Curve = (x: number) => number[] | null;

/** The values of a line or an area at any position inside its range, to move from; null outside it. */
function curveOf(sh: Line): Curve {
  const points = [...sh.points].sort((a, b) => a[0] - b[0]);
  const at = bisector((p: number[]) => p[0]).left;
  return (x) => {
    const i = at(points, x);
    const q = points[i];
    if (!q) return null;
    if (q[0] === x) return q.slice(1);
    const p = points[i - 1];
    if (!p) return null;
    const k = (x - p[0]) / (q[0] - p[0]);
    return p.slice(1).map((v, n) => v + (q[n + 1] - v) * k);
  };
}

/**
 * The shapes of a plot between two readings. Bars keep their identity by
 * category and series, dots and ticks by series and row order, texts by their
 * text; lines and areas move from the height the last reading had at each position.
 */
interface MotionOptions {
  leaving: boolean;
  lines: boolean;
}
const ALL: MotionOptions = { leaving: true, lines: true };

export class Motion {
  private readonly marks = new Marks<Nums>({ enter, exit });
  private shapes = new Map<string, Shape>();
  private lines = new Map<string, { from: Curve; since: number }>();
  private cats = new Set<string>();
  private leaving = true;
  /** Keys of the latest reading's shapes, by layer and position. */
  private keys: string[][] = [];

  /**
   * `leaving` false drops the shapes that left at once: on an axis of categories their position now belongs to another one.
   * `lines` false redraws lines and areas without moving them, for when a position no longer means the same category.
   */
  set(layers: readonly Shape[][], t: number, o: MotionOptions = ALL) {
    this.leaving = o.leaving;
    const cats = new Set<string>();
    const next = new Map<string, Shape>();
    const lines = new Map<string, { from: Curve; since: number }>();
    const targets: [string, Nums][] = [];
    this.keys = layers.map((layer, i) =>
      layer.map((sh) => {
        const name = `${i}|${nameOf(sh)}`;
        let key = name;
        let n = 1;
        while (next.has(key)) key = `${name}|${++n}`;
        next.set(key, sh);
        const cat = sh.kind === "rect" ? `${i}|${sh.tip.title}` : null;
        if (cat) cats.add(cat);
        targets.push([key, valuesOf(sh, cat !== null && this.cats.has(cat))]);
        const old = this.shapes.get(key);
        if (o.lines && (sh.kind === "path" || sh.kind === "area") && old?.kind === sh.kind && Number.isFinite(t)) {
          lines.set(key, { from: curveOf(this.lineAt(key, old, { t, reduced: false })), since: t });
        }
        return key;
      }),
    );
    this.cats = cats;
    this.marks.set(targets, t);
    for (const mk of this.marks.all()) if (!next.has(mk.key)) next.set(mk.key, this.shapes.get(mk.key)!);
    this.shapes = next;
    this.lines = lines;
  }

  /** Moves the shapes to the frame's time; true while any is still moving. */
  step(f: Pick<Frame, "t" | "reduced">): boolean {
    const busy = this.marks.step(f.t, f.reduced);
    if (f.reduced) return busy;
    for (const l of this.lines.values()) if (f.t - l.since < MOVE_S) return true;
    return busy;
  }

  /** The shapes as they are now, in drawing order, with the opacity of each. */
  *drawn(f: Pick<Frame, "t" | "reduced">): Generator<{ shape: Shape; alpha: number }> {
    for (const mk of this.marks.all()) {
      if (mk.phase === "exit" && !this.leaving) continue;
      yield { shape: this.shapeAt(mk, f), alpha: mk.alpha };
    }
  }

  /** The shapes of the latest reading as they are drawn now, by layer and position like the layers given to `set`. */
  layersAt(f: Pick<Frame, "t" | "reduced">): Shape[][] {
    return this.keys.map((keys) => keys.map((k) => this.shapeAt(this.marks.get(k)!, f)));
  }

  private shapeAt(mk: Mark<Nums>, f: Pick<Frame, "t" | "reduced">): Shape {
    const sh = this.shapes.get(mk.key)!;
    if (sh.kind === "path" || sh.kind === "area") return this.lineAt(mk.key, sh, f);
    return mk.v === mk.to && mk.phase !== "exit" ? sh : ({ ...sh, ...mk.v } as Shape);
  }

  private lineAt(key: string, sh: Line, f: Pick<Frame, "t" | "reduced">): Line {
    const l = this.lines.get(key);
    const k = l ? progress(f, l.since, MOVE_S) : 1;
    if (!l || k >= 1) return sh;
    const points = sh.points.map((p) => {
      const from = l.from(p[0]);
      return from ? [p[0], ...p.slice(1).map((v, i) => from[i] + (v - from[i]) * k)] : p;
    });
    return { ...sh, points } as Line;
  }
}
