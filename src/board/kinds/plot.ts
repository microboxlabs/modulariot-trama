import { interpolateRgb } from "d3-interpolate";
import { scaleLinear, type ScaleLinear } from "d3-scale";
import { THEME } from "../../theme";
import { AXES, axesOptions, axisTitles, bandAxis, linearAxis, logAxis, namesRoom, plotBox, slantBox, timeAxis, titleRoom, SCALES, scalesOptions, type Box, type Side } from "./axes";
import { sideColor, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, haloText, legend, message, missingMessage, noise, sampleReading, tooltip, type Tip } from "./draw";
import { num, sig } from "./format";
import { detail } from "./marks";
import { updatePlot, type PlotAxis, type PlotModel, type Ramp, type Shape, type TipData } from "./plot.data";
import { MARK_LABEL, spec, type PlotSpec } from "./plot.schema";
import type { Frame, LiveKind } from "./types";

interface Geometry {
  box: Box;
  sx: ScaleLinear<number, number>;
  sy: ScaleLinear<number, number>;
  radius: (size: number) => number;
}

function geometry(m: PlotModel, s: PlotSpec, f: Frame, top: number): Geometry {
  const end = f.body.y + f.body.h;
  const far = detail(f) === "far";
  const side = Math.max(10, f.h * 0.06);
  const legendRoom = m.legend.length || m.ramp ? 24 : 12;
  const y = top + (far ? 4 : Math.max(legendRoom, titleRoom(s)));
  const yRoom = m.y.type === "band" ? namesRoom(m.y.labels, f.body.w) : 48;
  const inner = far
    ? { x: f.body.x + side, y, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - y) }
    : plotBox({ x: f.body.x, y, w: f.body.w, h: end - y }, s, yRoom);
  const box = !far && m.x.type === "band" && !m.x.dates ? slantBox(inner, s.xAxis, m.x.labels) : inner;
  const dots = m.layers.flat().filter((sh) => sh.kind === "dot").length;
  const base = Math.max(2, Math.min(4.5, Math.sqrt((box.w * box.h * 0.08) / (Math.max(1, dots) * Math.PI))));
  return {
    box,
    sx: scaleLinear().domain([m.x.glide.lo, m.x.glide.hi]).range([box.x, box.x + box.w]),
    // Categories read from the top down; numbers and times grow upward.
    sy: scaleLinear().domain([m.y.glide.lo, m.y.glide.hi]).range(m.y.type === "band" ? [box.y, box.y + box.h] : [box.y + box.h, box.y]),
    radius: (size) => (m.maxSize > 0 ? 2.5 + 13.5 * Math.sqrt(Math.max(0, size) / m.maxSize) : base),
  };
}

const colorOf = (m: PlotModel, key: string | null) => (key === null ? THEME.brandInk : m.colors.color(key));

const numbers = (a: PlotAxis) => a.type === "linear" || a.type === "log";

function drawAxis(ctx: CanvasRenderingContext2D, a: PlotAxis, scale: ScaleLinear<number, number>, side: Side, g: Geometry, f: Frame) {
  if (a.type === "linear") linearAxis(ctx, { scale, side, box: g.box, px: f.px, zero: a.zero });
  else if (a.type === "log") logAxis(ctx, { scale, side, box: g.box, px: f.px });
  else if (a.type === "time") timeAxis(ctx, { scale, side, box: g.box, px: f.px, grid: false });
  else bandAxis(ctx, { labels: a.labels, at: (i) => scale(i + 0.5), step: Math.abs(scale(1) - scale(0)), side, box: g.box, room: namesRoom(a.labels, f.body.w), dates: a.dates });
}

type Span = Pick<Extract<Shape, { kind: "rect" }>, "horizontal" | "a0" | "a1" | "v0" | "v1">;
type BoxShape = Extract<Shape, { kind: "box" }>;
type Arrow = Extract<Shape, { kind: "arrow" }>;
type Poly = Extract<Shape, { kind: "poly" }>;

/** The rectangle of a bar, or of a box from end to end of its whiskers. */
const spanOf = (sh: Extract<Shape, { kind: "rect" }> | BoxShape): Span => (sh.kind === "rect" ? sh : { ...sh, v0: sh.lo, v1: sh.hi });

function rectOf(sh: Span, g: Geometry): Box {
  const [ax, vx] = sh.horizontal ? [g.sy, g.sx] : [g.sx, g.sy];
  const a = [ax(sh.a0), ax(sh.a1)];
  const v = [vx(sh.v0), vx(sh.v1)];
  const along = { from: Math.min(...a), size: Math.abs(a[1] - a[0]) };
  const across = { from: Math.min(...v), size: Math.abs(v[1] - v[0]) };
  return sh.horizontal ? { x: across.from, y: along.from, w: across.size, h: along.size } : { x: along.from, y: across.from, w: along.size, h: across.size };
}

/** Half the length of a tick in axis units of its band, or in pixels without one. */
const TICK = 0.39;

function tickEnds(m: PlotModel, sh: Extract<Shape, { kind: "tick" }>, g: Geometry): [number, number, number, number] {
  const x = g.sx(sh.x);
  const y = g.sy(sh.y);
  if (m.x.type === "band") return [g.sx(sh.x - TICK), y, g.sx(sh.x + TICK), y];
  if (m.y.type === "band") return [x, g.sy(sh.y - TICK), x, g.sy(sh.y + TICK)];
  return [x, y - 6, x, y + 6];
}

function drawRule(ctx: CanvasRenderingContext2D, sh: Extract<Shape, { kind: "rule" }>, g: Geometry, f: Frame) {
  const { box } = g;
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = 1.5 * f.px;
  ctx.beginPath();
  if (sh.x === null) {
    ctx.moveTo(box.x, g.sy(sh.y!));
    ctx.lineTo(box.x + box.w, g.sy(sh.y!));
  } else {
    ctx.moveTo(g.sx(sh.x), box.y);
    ctx.lineTo(g.sx(sh.x), box.y + box.h);
  }
  ctx.stroke();
  if (!sh.label || detail(f) === "far") return;
  ctx.font = font(10, 600);
  ctx.fillStyle = THEME.accentText;
  if (sh.x === null) {
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    haloText(ctx, sh.label, box.x + box.w - 4, g.sy(sh.y!) - 3);
  } else {
    const left = g.sx(sh.x) + 5 + ctx.measureText(sh.label).width > box.x + box.w;
    ctx.textAlign = left ? "right" : "left";
    ctx.textBaseline = "top";
    haloText(ctx, sh.label, g.sx(sh.x) + (left ? -5 : 5), box.y + 1);
  }
  ctx.textAlign = "left";
}

function drawPath(ctx: CanvasRenderingContext2D, points: readonly (readonly [number, number])[], g: Geometry) {
  ctx.beginPath();
  points.forEach(([x, y], i) => (i ? ctx.lineTo(g.sx(x), g.sy(y)) : ctx.moveTo(g.sx(x), g.sy(y))));
}

function drawBox(ctx: CanvasRenderingContext2D, color: string, sh: BoxShape, g: Geometry, f: Frame) {
  const centre = (sh.a0 + sh.a1) / 2;
  const at = (a: number, v: number): [number, number] => (sh.horizontal ? [g.sx(v), g.sy(a)] : [g.sx(a), g.sy(v)]);
  const line = (from: [number, number], to: [number, number]) => {
    ctx.beginPath();
    ctx.moveTo(...from);
    ctx.lineTo(...to);
    ctx.stroke();
  };
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.25 * Math.max(1, f.px);
  line(at(centre, sh.lo), at(centre, sh.q1));
  line(at(centre, sh.q3), at(centre, sh.hi));
  const r = rectOf({ ...sh, v0: sh.q1, v1: sh.q3 }, g);
  ctx.fillStyle = withAlpha(color, sh.tone ? 0.85 : 0.3);
  ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  if (sh.tone) return;
  ctx.lineWidth = 2.5 * Math.max(1, f.px);
  line(at(sh.a0, sh.mid), at(sh.a1, sh.mid));
}

const TONE = { up: () => THEME.ok, down: () => THEME.danger };
const boxColor = (m: PlotModel, sh: BoxShape) => (sh.tone ? TONE[sh.tone]() : colorOf(m, sh.color));

const HEAD = 7;

function drawArrow(ctx: CanvasRenderingContext2D, color: string, sh: Arrow, g: Geometry, f: Frame) {
  const [x, y, x2, y2] = [g.sx(sh.x), g.sy(sh.y), g.sx(sh.x2), g.sy(sh.y2)];
  const turn = Math.atan2(y2 - y, x2 - x);
  const size = Math.min(HEAD * Math.max(1, f.px), Math.hypot(x2 - x, y2 - y));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 * Math.max(1, f.px);
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x2, y2);
  for (const side of [-0.45, 0.45]) {
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - size * Math.cos(turn + side), y2 - size * Math.sin(turn + side));
  }
  ctx.stroke();
  ctx.lineCap = "butt";
}

function drawShape(ctx: CanvasRenderingContext2D, m: PlotModel, sh: Shape, g: Geometry, f: Frame) {
  if (sh.kind === "box") return drawBox(ctx, boxColor(m, sh), sh, g, f);
  if (sh.kind === "arrow") return drawArrow(ctx, colorOf(m, sh.color), sh, g, f);
  if (sh.kind === "poly") return drawPoly(ctx, colorOf(m, sh.color), sh, g, f);
  drawBasic(ctx, m, sh, g, f);
}

function outline(ctx: CanvasRenderingContext2D, sh: Poly, g: Geometry) {
  ctx.beginPath();
  for (const ring of sh.rings) {
    ring.forEach(([x, y], i) => (i ? ctx.lineTo(g.sx(x), g.sy(y)) : ctx.moveTo(g.sx(x), g.sy(y))));
    ctx.closePath();
  }
}

/** A cell is set apart from its neighbours by a line of the card's colour; a level shows its edge. */
const SIDE = { down: "lo", up: "hi" } as const;
const toneColor = (sh: Poly, color: string) => (sh.cell?.tone ? sideColor(SIDE[sh.cell.tone]) : color);

function drawPoly(ctx: CanvasRenderingContext2D, base: string, sh: Poly, g: Geometry, f: Frame) {
  const color = toneColor(sh, base);
  outline(ctx, sh, g);
  ctx.fillStyle = withAlpha(color, sh.fill);
  ctx.fill("evenodd");
  ctx.strokeStyle = sh.line ? withAlpha(color, 0.6) : THEME.card;
  ctx.lineWidth = Math.max(0.75, f.px);
  ctx.lineJoin = "round";
  ctx.stroke();
}

/** The middle of a cell and how far its edge is from it, in frame units. */
function middleOf(sh: Poly, g: Geometry): { x: number; y: number; r: number } {
  const points = sh.rings[0].map(([x, y]) => [g.sx(x), g.sy(y)]);
  const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
  const [w, h] = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
  return { x: Math.min(...xs) + w / 2, y: Math.min(...ys) + h / 2, r: Math.min(w, h) * 0.43 };
}

/**
 * The text of a bar: in the middle of a part when it fits; at the end of a whole bar, inside when it fits and past it when not.
 * Without `outer` it draws the texts inside the bars; with it, the texts past their end, kept inside `outer`.
 */
function rectLabel(ctx: CanvasRenderingContext2D, sh: Extract<Shape, { kind: "rect" }>, r: Box, outer: Box | null = null) {
  const { text, at } = sh.label!;
  ctx.font = font(10.5, 550);
  const w = ctx.measureText(text).width;
  const [along, thick] = sh.horizontal ? [r.w, r.h] : [r.h, r.w];
  const inside = sh.horizontal ? along >= w + 10 && thick >= 12 : thick >= w + 4 && along >= 16;
  if (inside === (outer !== null)) return;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillStyle = inside ? THEME.card : THEME.muted;
  if (at === "middle") {
    if (inside) ctx.fillText(text, r.x + r.w / 2, r.y + r.h / 2);
  } else if (sh.horizontal) {
    if (thick >= 12) endLabelAcross(ctx, text, sh.v1 >= sh.v0, inside, r, outer);
  } else if (inside || thick >= w + 2) {
    endLabelUp(ctx, text, sh.v1 >= sh.v0, inside, r, outer);
  }
  ctx.textAlign = "left";
}

const within = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function endLabelAcross(ctx: CanvasRenderingContext2D, text: string, up: boolean, inside: boolean, r: Box, outer: Box | null) {
  const out = up === inside ? -1 : 1;
  ctx.textAlign = out < 0 ? "right" : "left";
  const x = (up ? r.x + r.w : r.x) + out * 5;
  const w = ctx.measureText(text).width;
  const [lo, hi] = out < 0 ? [w + 2, Infinity] : [-Infinity, -w - 2];
  ctx.fillText(text, outer ? within(x, outer.x + lo, outer.x + outer.w + hi) : x, r.y + r.h / 2);
}

function endLabelUp(ctx: CanvasRenderingContext2D, text: string, up: boolean, inside: boolean, r: Box, outer: Box | null) {
  const y = (up ? r.y : r.y + r.h) + (up === inside ? 9 : -8);
  ctx.fillText(text, r.x + r.w / 2, outer ? within(y, outer.y + 6, outer.y + outer.h - 6) : y);
}

/** The texts past the end of bars, drawn after the clip of the marks so a bar at the edge of the plot keeps its text. */
function drawOuterLabels(ctx: CanvasRenderingContext2D, m: PlotModel, g: Geometry, f: Frame) {
  if (detail(f) === "far") return;
  const dim = ctx.globalAlpha;
  for (const { shape, alpha } of m.motion.drawn(f)) {
    if (shape.kind !== "rect" || !shape.label) continue;
    ctx.globalAlpha = dim * alpha;
    rectLabel(ctx, shape, rectOf(shape, g), f.body);
  }
  ctx.globalAlpha = dim;
}

function drawRect(ctx: CanvasRenderingContext2D, color: string, sh: Extract<Shape, { kind: "rect" }>, g: Geometry, f: Frame) {
  const r = rectOf(sh, g);
  const plain = sh.color === null ? 0.78 : 0.9;
  ctx.fillStyle = sh.accent ? THEME.accent : withAlpha(color, sh.fill ?? plain);
  ctx.fillRect(r.x, r.y, r.w, r.h);
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = Math.max(0.75, f.px);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  if (sh.label && detail(f) !== "far") rectLabel(ctx, sh, r);
}

/** Relative luminance of a CSS colour. */
function luminance(css: string): number {
  const [r, g, b] = interpolateRgb(css, css)(0)
    .match(/[\d.]+/g)!
    .map((v) => {
      const c = Number(v) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const inks = new Map<string, string>();

/** The card colour or ink, whichever contrasts more with `color` laid at `alpha` over the card. */
function inkOn(color: string, alpha: number): string {
  const id = `${THEME.card}|${color}|${alpha.toFixed(2)}`;
  let ink = inks.get(id);
  if (!ink) {
    const under = luminance(interpolateRgb(THEME.card, color)(alpha));
    const ratio = (l: number) => (Math.max(l, under) + 0.05) / (Math.min(l, under) + 0.05);
    ink = ratio(luminance(THEME.card)) > ratio(luminance(THEME.ink)) ? THEME.card : THEME.ink;
    if (inks.size > 512) inks.clear();
    inks.set(id, ink);
  }
  return ink;
}

function drawText(ctx: CanvasRenderingContext2D, m: PlotModel, sh: Extract<Shape, { kind: "text" }>, g: Geometry) {
  ctx.font = font(10.5, 550);
  ctx.textAlign = "center";
  ctx.textBaseline = sh.dot === null ? "middle" : "bottom";
  const lift = sh.dot === null ? 0 : g.radius(sh.dot) + 3;
  if (sh.on) {
    ctx.fillStyle = inkOn(sh.on.tone ? sideColor(SIDE[sh.on.tone]) : colorOf(m, null), sh.on.fill);
    ctx.fillText(sh.text, g.sx(sh.x), g.sy(sh.y) - lift);
  } else {
    ctx.fillStyle = THEME.muted;
    haloText(ctx, sh.text, g.sx(sh.x), g.sy(sh.y) - lift);
  }
  ctx.textAlign = "left";
}

function drawBasic(ctx: CanvasRenderingContext2D, m: PlotModel, sh: Exclude<Shape, BoxShape | Arrow | Poly>, g: Geometry, f: Frame) {
  if (sh.kind === "rule") return drawRule(ctx, sh, g, f);
  if (sh.kind === "text") return drawText(ctx, m, sh, g);
  const color = colorOf(m, sh.color);
  ctx.strokeStyle = color;
  ctx.lineJoin = "round";
  if (sh.kind === "rect") {
    drawRect(ctx, color, sh, g, f);
  } else if (sh.kind === "dot") {
    ctx.fillStyle = withAlpha(color, 0.62);
    ctx.lineWidth = 0.75 * f.px;
    ctx.beginPath();
    ctx.arc(g.sx(sh.x), g.sy(sh.y), g.radius(sh.size), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (sh.kind === "tick") {
    const [x0, y0, x1, y1] = tickEnds(m, sh, g);
    ctx.lineWidth = 2 * Math.max(1, f.px);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  } else if (sh.kind === "path") {
    ctx.lineWidth = 1.75 * Math.min(1.5, Math.max(0.75, f.px));
    drawPath(ctx, sh.points, g);
    ctx.stroke();
  } else {
    ctx.fillStyle = withAlpha(color, 0.3);
    drawPath(ctx, [...sh.points.map((p) => [p[0], p[2]] as const), ...sh.points.toReversed().map((p) => [p[0], p[1]] as const)], g);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 1.5 * Math.min(1.5, Math.max(0.75, f.px));
    drawPath(ctx, sh.points.map((p) => [p[0], p[2]] as const), g);
    ctx.stroke();
  }
}

interface Hover {
  layer: number;
  shape: number;
  /** Vertex of a line or an area. */
  point: number;
  x: number;
  y: number;
  tip: TipData;
  color: string | null;
}

const REACH = 9;

/** The points of a shape a pointer can land on, in pixels, with the tooltip of each. */
function targets(m: PlotModel, sh: Shape, g: Geometry): { x: number; y: number; r: number; tip: TipData }[] {
  if (sh.kind === "dot") return [{ x: g.sx(sh.x), y: g.sy(sh.y), r: g.radius(sh.size), tip: sh.tip }];
  if (sh.kind === "tick") {
    const [x0, y0, x1, y1] = tickEnds(m, sh, g);
    return [{ x: (x0 + x1) / 2, y: (y0 + y1) / 2, r: Math.hypot(x1 - x0, y1 - y0) / 2, tip: sh.tip }];
  }
  if (sh.kind === "path") return sh.points.map((p, i) => ({ x: g.sx(p[0]), y: g.sy(p[1]), r: 0, tip: sh.tips[i] }));
  if (sh.kind === "arrow") {
    const [x, y, x2, y2] = [g.sx(sh.x), g.sy(sh.y), g.sx(sh.x2), g.sy(sh.y2)];
    return [{ x: x2, y: y2, r: 0, tip: sh.tip }, { x: (x + x2) / 2, y: (y + y2) / 2, r: 0, tip: sh.tip }];
  }
  if (sh.kind === "area") return sh.points.flatMap((p, i) => (sh.tips[i] ? [{ x: g.sx(p[0]), y: g.sy(p[2]), r: 0, tip: sh.tips[i] }] : []));
  if (sh.kind === "poly" && sh.tip) return [{ ...middleOf(sh, g), tip: sh.tip }];
  return [];
}

const HIT = 6;

/** `r` with at least `HIT` on each side, so a box of equal values can be pointed at. */
function thick(r: Box): Box {
  const [w, h] = [Math.max(r.w, HIT), Math.max(r.h, HIT)];
  return { x: r.x - (w - r.w) / 2, y: r.y - (h - r.h) / 2, w, h };
}

/** What the pointer is on: the last mark drawn first; inside a mark, the nearest point. */
function hoverOf(m: PlotModel, layers: Shape[][], g: Geometry, p: { x: number; y: number } | null): Hover | null {
  const { box } = g;
  if (!p || p.x < box.x - 4 || p.x > box.x + box.w + 4 || p.y < box.y - 4 || p.y > box.y + box.h + 4) return null;
  for (let layer = layers.length - 1; layer >= 0; layer--) {
    let best: Hover | null = null;
    let bestD = Infinity;
    layers[layer].forEach((sh, shape) => {
      if (sh.kind === "poly" && sh.cell && sh.tip) {
        const [[x0, y0], , [x1, y1]] = sh.rings[0];
        const [ax, ay, bx, by] = [g.sx(x0), g.sy(y0), g.sx(x1), g.sy(y1)];
        if (bestD > 0 && p.x >= Math.min(ax, bx) && p.x <= Math.max(ax, bx) && p.y >= Math.min(ay, by) && p.y <= Math.max(ay, by)) {
          best = { layer, shape, point: 0, x: p.x, y: p.y, tip: sh.tip, color: null };
          bestD = 0;
        }
        return;
      }
      if (sh.kind === "rect" || sh.kind === "box") {
        const r = sh.kind === "box" ? thick(rectOf(spanOf(sh), g)) : rectOf(spanOf(sh), g);
        if (bestD > 0 && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) {
          best = { layer, shape, point: 0, x: p.x, y: p.y, tip: sh.tip, color: sh.color };
          bestD = 0;
        }
        return;
      }
      targets(m, sh, g).forEach((t, point) => {
        const d = Math.max(0, Math.hypot(t.x - p.x, t.y - p.y) - t.r);
        if (d < REACH && d < bestD) {
          best = { layer, shape, point, x: t.x, y: t.y, tip: t.tip, color: "color" in sh ? sh.color : null };
          bestD = d;
        }
      });
    });
    if (best) return best;
  }
  return null;
}

function drawHover(ctx: CanvasRenderingContext2D, sh: Shape, h: Hover, g: Geometry, f: Frame) {
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = 1.5 * f.px;
  if (sh.kind === "rect" || sh.kind === "box") {
    const r = rectOf(sh.kind === "rect" ? sh : { ...sh, v0: sh.q1, v1: sh.q3 }, g);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
  } else if (sh.kind === "poly") {
    outline(ctx, sh, g);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(h.x, h.y, sh.kind === "dot" ? g.radius(sh.size) : 3.5, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function tipOf(m: PlotModel, h: Hover): Tip {
  return { title: h.tip.title, lines: h.tip.lines.map((l, i) => ({ ...l, color: i === 0 && h.color !== null ? colorOf(m, h.color) : undefined })) };
}

const shapesOf = (m: PlotModel) => (m.panels.length ? m.panels.flatMap((p) => p.model.layers) : m.layers);

function blank(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, f: Frame): boolean {
  const { x, y, w, h } = f.body;
  if (m.missing) missingMessage(ctx, m.missing, x, y, w, h);
  else if (!s.marks.length) message(ctx, "Agrega marcas en el menú del nodo", x, y, w, h);
  else if (m.problem) message(ctx, m.problem, x, y, w, h);
  else if (!shapesOf(m).some((l) => l.some((sh) => sh.kind !== "rule"))) message(ctx, "Sin datos", x, y, w, h);
  else return false;
  return true;
}

/** What the opacity of the cells means: a strip from the low end to the high one, at the right of the line under `top`; returns where its text starts. */
function drawRamp(ctx: CanvasRenderingContext2D, ramp: Ramp, f: Frame, top: number, right = 0): number {
  const text = (v: number) => num(v, Math.min(ramp.decimals, 2));
  ctx.font = font(10, 500);
  const [lo, hi] = [text(ramp.lo), text(ramp.hi)];
  const x1 = f.body.x + f.body.w - right - 12 - ctx.measureText(hi).width - 6;
  const x0 = x1 - 72;
  const strip = ctx.createLinearGradient(x0, 0, x1, 0);
  const [below, above] = ramp.reversed ? (["hi", "lo"] as const) : (["lo", "hi"] as const);
  const stops: [number, string][] = ramp.diverging
    ? [[0, withAlpha(sideColor(below), 0.94)], [0.5, withAlpha(sideColor(below), 0.06)], [0.5, withAlpha(sideColor(above), 0.06)], [1, withAlpha(sideColor(above), 0.94)]]
    : [[0, withAlpha(THEME.brandInk, 0.06)], [1, withAlpha(THEME.brandInk, 0.94)]];
  for (const [at, color] of stops) strip.addColorStop(at, color);
  ctx.fillStyle = strip;
  ctx.beginPath();
  ctx.roundRect(x0, top + 7, 72, 6, 3);
  ctx.fill();
  ctx.fillStyle = THEME.faint;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(hi, x1 + 6, top + 10);
  ctx.textAlign = "right";
  ctx.fillText(`${ramp.label}  ${lo}`, x0 - 6, top + 10);
  ctx.textAlign = "left";
  return x0 - 6 - ctx.measureText(`${ramp.label}  ${lo}`).width;
}

/** The legend at the left of the line under `top`, ending before `end`. */
function drawLegend(ctx: CanvasRenderingContext2D, m: PlotModel, f: Frame, top: number, used: { left: number; right: number }, end: number) {
  const x = f.body.x + 12 + used.left;
  legend(ctx, m.legend.map((k) => ({ label: k, color: colorOf(m, k) })), x, top + 4, Math.min(f.body.w - 24 - used.left - used.right, end - 12 - x));
}

function drawAround(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, g: Geometry, f: Frame, top: number) {
  const used = axisTitles(ctx, g.box, f.body, { xAxis: s.xAxis, yAxis: s.yAxis, x: s.xTitle, y: s.yTitle, xNumbers: numbers(m.x), yNumbers: numbers(m.y) });
  const near = detail(f) === "near";
  if (m.notes.length && near) cornerNote(ctx, m.notes.join(" · "), { body: { ...f.body, y: top, h: 20, w: f.body.w - used.right } });
  const end = !m.notes.length && m.ramp && near ? drawRamp(ctx, m.ramp, f, top, used.right) : Infinity;
  if (m.legend.length) drawLegend(ctx, m, f, top, used, end);
}

/** One plot inside the body of `f`, from `top` down; true while it is still moving. */
function drawPanel(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, f: Frame, top: number): boolean {
  const level = detail(f);
  const glidingX = m.x.glide.step(f);
  const glidingY = m.y.glide.step(f);
  const g = geometry(m, s, f, top);
  const moving = m.motion.step(f);
  const layers = m.motion.layersAt(f);
  const hover = level === "far" ? null : hoverOf(m, layers, g, f.hover);
  if (level !== "far") {
    drawAxis(ctx, m.y, g.sy, s.yAxis, g, f);
    drawAxis(ctx, m.x, g.sx, s.xAxis, g, f);
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x - 2, g.box.y - 2, g.box.w + 4, g.box.h + 4);
  ctx.clip();
  const dim = ctx.globalAlpha;
  for (const { shape, alpha } of m.motion.drawn(f)) {
    ctx.globalAlpha = dim * alpha;
    drawShape(ctx, m, shape, g, f);
  }
  ctx.globalAlpha = dim;
  if (hover) drawHover(ctx, layers[hover.layer][hover.shape], hover, g, f);
  ctx.restore();
  drawOuterLabels(ctx, m, g, f);
  if (level !== "far") drawAround(ctx, m, s, g, f, top);
  if (hover && f.hover) tooltip(ctx, tipOf(m, hover), f.hover, f.body);
  return glidingX || glidingY || moving;
}

const NAME = 15;

/** Where the grid of panels goes under `top`: below the legend, the note and the titles drawn above, over the title drawn below. */
function gridOf(m: PlotModel, s: PlotSpec, f: Frame, top: number): Box {
  const near = detail(f) !== "far";
  const above = m.legend.length || m.notes.length || m.ramp || s.yTitle || (s.xTitle && s.xAxis === "top");
  const y = top + (near && above ? 22 : 0);
  const foot = near && s.xTitle && s.xAxis === "bottom" ? 16 : 0;
  return { x: f.body.x, y, w: f.body.w, h: f.body.y + f.body.h - foot - y };
}

/** The frame of each panel in the grid `area`, with the pointer only in the one it is over. */
function cells(m: PlotModel, f: Frame, area: Box): Frame[] {
  const n = m.panels.length;
  const rows = Math.ceil(n / Math.max(1, Math.min(n, Math.ceil(Math.sqrt((n * area.w) / (area.h * 1.3))))));
  const cols = Math.ceil(n / rows);
  const [w, h] = [area.w / cols, area.h / rows];
  return m.panels.map((_, i) => {
    const body = { x: area.x + (i % cols) * w, y: area.y + Math.floor(i / cols) * h, w, h };
    const over = f.hover && f.hover.x >= body.x && f.hover.x < body.x + w && f.hover.y >= body.y && f.hover.y < body.y + h;
    return { ...f, body, hover: over ? f.hover : null };
  });
}

const panelSpec = (s: PlotSpec): PlotSpec => ({ ...s, xTitle: "", yTitle: "" });

/** The legend, the note and the axis titles of a plot with panels, once around the grid `area`. */
function drawAroundGrid(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, f: Frame, top: number, area: Box) {
  const [first] = m.panels;
  // axisTitles writes above `box.y` and under `box.y + box.h` at the distances of a plot's ticks.
  const box = { x: f.body.x + 12, y: top + 26 + (s.xAxis === "top" ? 13 : 0), w: f.body.w - 24, h: 0 };
  box.h = area.y + area.h - 19 - box.y;
  const used = axisTitles(ctx, box, f.body, { xAxis: s.xAxis, yAxis: s.yAxis, x: s.xTitle, y: s.yTitle, xNumbers: numbers(first.model.x), yNumbers: numbers(first.model.y) });
  if (m.notes.length) cornerNote(ctx, m.notes.join(" · "), { body: { ...f.body, y: top, h: 20, w: f.body.w - used.right } });
  const end = !m.notes.length && m.ramp ? drawRamp(ctx, m.ramp, f, top, used.right) : Infinity;
  if (m.legend.length) drawLegend(ctx, m, f, top, used, end);
}

function drawFacets(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, f: Frame, top: number): boolean {
  const near = detail(f) !== "far";
  const area = gridOf(m, s, f, top);
  if (near) drawAroundGrid(ctx, m, s, f, top, area);
  let busy = false;
  cells(m, f, area).forEach((cell, i) => {
    if (near) {
      ctx.font = font(10.5, 600);
      ctx.fillStyle = THEME.muted;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(fit(ctx, m.panels[i].name, cell.body.w - 20), cell.body.x + 12, cell.body.y + 2);
    }
    busy = drawPanel(ctx, m.panels[i].model, panelSpec(s), cell, cell.body.y + (near ? NAME : 0)) || busy;
  });
  return busy;
}

function draw(ctx: CanvasRenderingContext2D, m: PlotModel, s: PlotSpec, f: Frame): boolean {
  if (blank(ctx, m, s, f)) return false;
  const top = detail(f) === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  return m.panels.length ? drawFacets(ctx, m, s, f, top) : drawPanel(ctx, m, s, f, top);
}

/** What the pointer is on in a plot with panels: the panel's index before the mark's. */
function hitFacets(m: PlotModel, s: PlotSpec, f: Frame, p: { x: number; y: number }): string | null {
  const frames = cells(m, { ...f, hover: p }, gridOf(m, s, f, f.body.y));
  const i = frames.findIndex((c) => c.hover);
  if (i < 0) return null;
  const sub = m.panels[i].model;
  const h = hoverOf(sub, sub.motion.layersAt(f), geometry(sub, panelSpec(s), frames[i], frames[i].body.y + NAME), p);
  return h ? `${i}/${h.layer}:${h.shape}:${h.point}` : null;
}

const rangeOf = (name: string, a: PlotAxis) => {
  if (!numbers(a)) return "";
  const value = (v: number) => sig(a.type === "log" ? 10 ** v : v);
  return `; eje ${name}${a.type === "log" ? " logarítmico" : ""} de ${value(a.glide.tlo)} a ${value(a.glide.thi)}`;
};

export const kind: LiveKind<PlotSpec, PlotModel> = {
  id: "plot",
  label: "Gráfico compuesto",
  category: "Composición",
  description: "Varias marcas sobre los mismos ejes: barras, líneas, áreas, puntos, tramos, reglas y textos",
  sample: (step = 0) => {
    const rows = Array.from({ length: 12 }, (_, i) => {
      const ventas = 80 * (1 + 0.3 * Math.sin((i + step) / 2.5)) + 6 * noise(i * 3 + step);
      return { mes: `2026-${String(i + 1).padStart(2, "0")}-01`, ventas: Math.round(ventas), meta: Math.round(70 + i * 2.5) };
    });
    const marks: PlotSpec["marks"] = [
      { type: "bar", x: "mes", y: "ventas", series: null, stack: true, orientation: "vertical", base: null, width: 1, label: "none", order: "value" },
      { type: "line", x: "mes", y: "meta", series: null },
      { type: "rule", x: null, y: 100, label: "Récord" },
    ];
    return { reading: sampleReading(rows), spec: { marks, label: "Ventas y meta", facet: null, sort: "data", colors: "series", ...AXES, ...SCALES } };
  },
  icon: "M2 13.5h12M3.5 13.5v-4h2v4M7 13.5v-6.5h2v6.5M10.5 13.5v-3h2v3M2.5 6.5l3.5-2.5 3 1.5 4.5-3",
  roles: [{ id: "facet", label: "Un panel por cada valor de", type: "text", required: false }],
  options: [
    { id: "sort", label: "Orden de las categorías", type: "choice", choices: [{ value: "data", label: "Como llegan" }, { value: "value", label: "Mayor primero" }, { value: "name", label: "Por nombre" }] },
    { id: "colors", label: "Colores de las series", type: "choice", choices: [{ value: "series", label: "Uno por serie" }, { value: "ordinal", label: "Escala de frío a cálido" }] },
    ...axesOptions,
    ...scalesOptions,
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 340 },
  title: (s) => s.label || s.marks.map((m) => MARK_LABEL[m.type]).join(" + ") || "Gráfico compuesto",
  update: updatePlot,
  draw,
  hit(m, s, f, p) {
    if (m.missing || m.problem) return null;
    if (m.panels.length) return hitFacets(m, s, f, p);
    if (!m.layers.length) return null;
    const h = hoverOf(m, m.motion.layersAt(f), geometry(m, s, f, f.body.y), p);
    return h ? `${h.layer}:${h.shape}:${h.point}` : null;
  },
  summary(m, s) {
    const name = `Gráfico «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!s.marks.length) return `${name}: sin marcas.`;
    if (m.problem) return `${name}: ${m.problem}`;
    if (m.panels.length) {
      const [first] = m.panels;
      const names = m.panels.map((p) => p.name).join(", ");
      return `${name}: ${m.panels.length} paneles por ${s.facet} (${names}) con los mismos ejes; en «${first.name}»: ${first.model.phrases.join("; ")}${rangeOf("horizontal", first.model.x)}${rangeOf("vertical", first.model.y)}.`;
    }
    return `${name}: ${m.phrases.join("; ")}${rangeOf("horizontal", m.x)}${rangeOf("vertical", m.y)}.`;
  },
};

