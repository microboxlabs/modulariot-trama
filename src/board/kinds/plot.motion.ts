import { Marks, MOVE_S, progress } from "./marks";
import type { Shape } from "./plot.data";
import type { Frame } from "./types";

type Nums = Record<string, number>;
type Line = Extract<Shape, { kind: "path" | "area" }>;

/** Bars grow from and shrink to zero, so the segments of a stack stay joined; the other shapes fade where they are. */
const flat = (v: Nums): Nums => ("v1" in v ? { ...v, v0: 0, v1: 0 } : v);

function valuesOf(sh: Shape): Nums {
  if (sh.kind === "rect") return { a0: sh.a0, a1: sh.a1, v0: sh.v0, v1: sh.v1 };
  if (sh.kind === "dot") return { x: sh.x, y: sh.y, size: sh.size };
  if (sh.kind === "tick" || sh.kind === "text") return { x: sh.x, y: sh.y };
  return {};
}

function nameOf(sh: Shape): string {
  switch (sh.kind) {
    case "rect":
      return `r|${sh.tip.title}|${sh.color}`;
    case "dot":
    case "tick":
      return `d|${sh.x}|${sh.y}|${sh.color}`;
    case "text":
      return `t|${sh.text}`;
    case "rule":
      return `u|${sh.x}|${sh.y}`;
    default:
      return `p|${sh.color}`;
  }
}

/** The values of a line or an area at each position, to move from. */
const heights = (sh: Line): Map<number, number[]> => new Map(sh.points.map((p) => [p[0], p.slice(1)]));

/**
 * The shapes of a plot between two readings. A shape keeps its identity by
 * mark, name and series: bars and labels move, lines and areas move at the
 * positions both readings have, everything else fades in or out.
 */
export class Motion {
  private readonly marks = new Marks<Nums>({ enter: flat, exit: flat });
  private shapes = new Map<string, Shape>();
  private lines = new Map<string, { from: Map<number, number[]>; since: number }>();
  private leaving = true;

  /** `leaving` false drops the shapes that left at once: on an axis of categories their position now belongs to another one. */
  set(layers: readonly Shape[][], t: number, leaving = true) {
    this.leaving = leaving;
    const next = new Map<string, Shape>();
    const lines = new Map<string, { from: Map<number, number[]>; since: number }>();
    const targets: [string, Nums][] = [];
    layers.forEach((layer, i) => {
      for (const sh of layer) {
        const name = `${i}|${nameOf(sh)}`;
        let key = name;
        for (let n = 2; next.has(key); n++) key = `${name}|${n}`;
        next.set(key, sh);
        targets.push([key, valuesOf(sh)]);
        const old = this.shapes.get(key);
        if ((sh.kind === "path" || sh.kind === "area") && old?.kind === sh.kind && Number.isFinite(t)) lines.set(key, { from: heights(old), since: t });
      }
    });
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
      const sh = this.shapes.get(mk.key)!;
      if (mk.phase === "exit" && !this.leaving) continue;
      if (sh.kind === "path" || sh.kind === "area") yield { shape: this.lineAt(mk.key, sh, f), alpha: mk.alpha };
      else yield { shape: mk.v === mk.to && mk.phase !== "exit" ? sh : ({ ...sh, ...mk.v } as Shape), alpha: mk.alpha };
    }
  }

  private lineAt(key: string, sh: Line, f: Pick<Frame, "t" | "reduced">): Line {
    const l = this.lines.get(key);
    const k = l ? progress(f, l.since, MOVE_S) : 1;
    if (!l || k >= 1) return sh;
    const points = sh.points.map((p) => {
      const from = l.from.get(p[0]);
      return from ? [p[0], ...p.slice(1).map((v, i) => from[i] + (v - from[i]) * k)] : p;
    });
    return { ...sh, points } as Line;
  }
}
