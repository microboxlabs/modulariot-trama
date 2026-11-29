import type { AppId } from "../ai/apps";
import { LOGOS } from "../ai/logos";
import { edgeShown, heldRect, progress, typedText, type Playback, type PlayStep } from "../agent/playback";
import type { Presence, PresenceHub, PresenceState, Target } from "../agent/presence";
import { FONT, THEME } from "../theme";
import type { BoardDoc, Rect } from "./document";
import { route, type Route } from "./edges";
import { bounds, cornerPoint, type Point } from "./geometry";
import { stepSpring, type Spring1 } from "./motion";
import { arrowHead } from "./paint";

const CURSOR_SPRING = { stiffness: 260, damping: 0.9 };
const LABEL_HOLD_S = 2.5;
const FADE_S = 0.35;
const HALO_RATE = 10;
const SCAN_S = 0.7;
export const TRAIL_S = 8;
const RESIZE_TAIL_S = 0.25;
const EDGE_PAD = 22;
const INDICATOR_R = 14;
const HIT_R = INDICATOR_R + 6;
/** The indicator stays put while the pointer is this close, so it does not slide away from a click. */
const HOLD_R = 44;
/** A click still counts where the indicator was this long ago. */
export const RECENT_S = 1;
const RECENT_MAX = 12;
const CHIP_H = 22;
const BADGE = 14;

interface Cursor {
  key: string;
  agent: string;
  app: AppId | null;
  state: PresenceState;
  label: string;
  labelW: number;
  x: Spring1;
  y: Spring1;
  tx: number;
  ty: number;
  placed: boolean;
  seq: number;
  /** Seconds (view clock) of the last change, for the label to fade after. */
  at: number;
  alpha: number;
  present: boolean;
  target: Target;
  /** Screen position of the edge indicator while the cursor is off screen. */
  edge: Point | null;
  /** Where the indicator was lately, for clicks that land just after it moved. */
  seen: Seen[];
}

export interface Seen {
  x: number;
  y: number;
  t: number;
}

/** The indicator keeps its place while the pointer is near it; otherwise it moves to `next`. */
export function holdEdge(prev: Point | null, next: Point, pointer: Point | null): Point {
  if (prev && pointer && Math.hypot(pointer.x - prev.x, pointer.y - prev.y) <= HOLD_R) return prev;
  return next;
}

/** True when `p` is on the indicator now or where it was within RECENT_S. */
export function hitsIndicator(edge: Point | null, seen: readonly Seen[], p: Point, t: number): boolean {
  if (edge && Math.hypot(p.x - edge.x, p.y - edge.y) <= HIT_R) return true;
  return seen.some((s) => t - s.t <= RECENT_S && Math.hypot(p.x - s.x, p.y - s.y) <= HIT_R);
}

function remember(seen: Seen[], e: Point, t: number) {
  const last = seen.at(-1);
  if (last && Math.hypot(last.x - e.x, last.y - e.y) < 3) {
    last.t = t;
    return;
  }
  const slot = seen.length >= RECENT_MAX ? seen.shift()! : { x: 0, y: 0, t: 0 };
  slot.x = e.x;
  slot.y = e.y;
  slot.t = t;
  seen.push(slot);
}

interface Run {
  key: string;
  pb: Playback;
  t0: number;
  before: BoardDoc;
  after: BoardDoc;
  byNode: Map<string, PlayStep>;
  byEdge: Map<string, PlayStep>;
  current: number;
  summary: string;
}

/** What the layer needs from the view. */
export interface LayerHost {
  rectOf(id: string): Rect | null;
  view(): { x: number; y: number; k: number; w: number; h: number };
  /** A step's change started showing. */
  onAct(step: PlayStep): void;
}

const images = new Map<string, HTMLImageElement>();

function markImage(app: AppId, night: boolean, onLoad: () => void): HTMLImageElement | null {
  const key = `${app}:${night ? "n" : "d"}`;
  let img = images.get(key);
  if (!img) {
    const logo = LOGOS[app];
    img = new Image();
    img.onload = onLoad;
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(night ? logo.night : logo.day)}`;
    images.set(key, img);
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

const SCRATCH: Route = { p0: { x: 0, y: 0 }, c0: { x: 0, y: 0 }, c1: { x: 0, y: 0 }, p1: { x: 0, y: 0 }, from: "right", to: "left" };
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** The part of a curve from its start to `t`, in a shared scratch route (de Casteljau). */
export function partialRoute(r: Route, t: number): Route {
  const { p0, c0, c1, p1 } = r;
  const ax = lerp(p0.x, c0.x, t);
  const ay = lerp(p0.y, c0.y, t);
  const bx = lerp(c0.x, c1.x, t);
  const by = lerp(c0.y, c1.y, t);
  const cx = lerp(c1.x, p1.x, t);
  const cy = lerp(c1.y, p1.y, t);
  const dx = lerp(ax, bx, t);
  const dy = lerp(ay, by, t);
  const ex = lerp(bx, cx, t);
  const ey = lerp(by, cy, t);
  SCRATCH.p0.x = p0.x;
  SCRATCH.p0.y = p0.y;
  SCRATCH.c0.x = ax;
  SCRATCH.c0.y = ay;
  SCRATCH.c1.x = dx;
  SCRATCH.c1.y = dy;
  SCRATCH.p1.x = lerp(dx, ex, t);
  SCRATCH.p1.y = lerp(dy, ey, t);
  return SCRATCH;
}

export function strokePartial(ctx: CanvasRenderingContext2D, r: Route, t: number, head: number) {
  const s = partialRoute(r, t);
  ctx.beginPath();
  ctx.moveTo(s.p0.x, s.p0.y);
  ctx.bezierCurveTo(s.c0.x, s.c0.y, s.c1.x, s.c1.y, s.p1.x, s.p1.y);
  ctx.stroke();
  if (t > 0.9) arrowHead(ctx, s, head);
}

/** Where the cursor tip rests on a node it works on. */
function restPoint(r: Rect): Point {
  return { x: r.x + Math.max(r.w - 22, r.w * 0.6), y: r.y + Math.min(16, r.h / 2) };
}

/**
 * Agent cursors, the playback of their patches, and the marks they leave: halos on the
 * node they work on, a sweep on what they read, and a fading outline on what they changed.
 */
export class AgentLayer {
  private readonly cursors = new Map<string, Cursor>();
  private readonly runs = new Map<string, Run>();
  private readonly halos = new Map<string, number>();
  private readonly scans = new Map<string, number>();
  private readonly touched = new Map<string, number>();
  private hub: PresenceHub | null = null;
  private lastFocus = 0;
  focus: { rect: Rect; seq: number } | null = null;
  reduced = false;
  /** The person's pointer over the canvas, in screen pixels. */
  pointer: Point | null = null;

  constructor(
    private readonly host: LayerHost,
    private readonly redraw: () => void,
  ) {}

  setHub(hub: PresenceHub | null) {
    this.hub = hub;
  }

  clear() {
    this.runs.clear();
    this.halos.clear();
    this.scans.clear();
    this.touched.clear();
    this.focus = null;
  }

  /** Starts playing a patch; any patch still playing jumps to its end first. */
  start(key: string, pb: Playback, t0: number, docs: { before: BoardDoc; after: BoardDoc }, summary: string): Run[] {
    const cut = this.fastForward(t0);
    const run: Run = { key, pb, t0, ...docs, byNode: new Map(), byEdge: new Map(), current: -1, summary };
    for (const s of pb.steps) {
      if (s.nodeId) run.byNode.set(s.nodeId, s);
      if (s.edgeId) run.byEdge.set(s.edgeId, s);
      for (const e of s.edges) run.byEdge.set(e, s);
      if (s.nodeId && s.kind !== "delete") this.touched.set(s.nodeId, t0 + s.end);
    }
    this.runs.set(key, run);
    this.redraw();
    return cut;
  }

  /** Ends every playback now; returns them so the view can show their final state. */
  fastForward(t: number): Run[] {
    const cut = [...this.runs.values()].filter((r) => t < r.t0 + r.pb.total);
    this.runs.clear();
    return cut;
  }

  /** The person touched a node: its own playback stops and it shows its document state. */
  cancel(id: string): PlayStep | null {
    for (const r of this.runs.values()) {
      const s = r.byNode.get(id);
      if (s) {
        r.byNode.delete(id);
        return s;
      }
    }
    return null;
  }

  /** True when the playback of the given document is still running; another document means the board changed. */
  stale(doc: BoardDoc): boolean {
    for (const r of this.runs.values()) if (r.after !== doc) return true;
    return false;
  }

  private stepOf(id: string, edge = false): { s: PlayStep; t0: number } | null {
    for (const r of this.runs.values()) {
      const s = edge ? r.byEdge.get(id) : r.byNode.get(id);
      if (s) return { s, t0: r.t0 };
    }
    return null;
  }

  held(id: string, t: number): Rect | null {
    const f = this.runs.size ? this.stepOf(id) : null;
    return f ? heldRect(f.s, t - f.t0) : null;
  }

  typed(id: string, t: number): string | null {
    const f = this.runs.size ? this.stepOf(id) : null;
    return f ? typedText(f.s, t - f.t0) : null;
  }

  /** 1 when an edge is fully drawn; less while it is drawn in or retracted. */
  edge(id: string, t: number): number {
    const f = this.runs.size ? this.stepOf(id, true) : null;
    return f ? edgeShown(f.s, t - f.t0) : 1;
  }

  /** Opacity of a node whose look changes: a short dip while the new look comes in. */
  alpha(id: string, t: number): number {
    const f = this.runs.size ? this.stepOf(id) : null;
    if (!f?.s.pulse || f.s.kind !== "config") return 1;
    const p = progress(f.s, t - f.t0);
    return p > 0 && p < 1 ? 1 - 0.4 * Math.sin(Math.PI * p) : 1;
  }

  /** Edges removed by a playback that still show: [id, from, to] from the board before. */
  private *leaving(): Generator<[string, string, string, PlayStep, number]> {
    for (const r of this.runs.values()) {
      for (const [id, s] of r.byEdge) {
        const e = r.before.edges[id];
        if (e && !r.after.edges[id]) yield [id, e.from, e.to, s, r.t0];
      }
    }
  }

  scan(id: string, t: number) {
    if (!this.reduced) this.scans.set(id, t);
  }

  // ---- per frame

  /** Advances cursors and playback; true while something moves. */
  step(dt: number, t: number): boolean {
    let busy = this.stepRuns(t);
    busy = this.syncCursors(t) || busy;
    for (const c of this.cursors.values()) busy = this.moveCursor(c, dt, t) || busy;
    busy = this.stepHalos(dt) || busy;
    for (const [id, at] of this.scans) if (t - at > SCAN_S) this.scans.delete(id);
    for (const [id, at] of this.touched) if (t - at > TRAIL_S) this.touched.delete(id);
    return busy || this.scans.size > 0;
  }

  /** Something fades slowly: a few frames a second are enough. */
  get slow(): boolean {
    return this.touched.size > 0;
  }

  private stepRuns(t: number): boolean {
    for (const r of this.runs.values()) {
      const at = t - r.t0;
      let i = r.current;
      while (i + 1 < r.pb.steps.length && r.pb.steps[i + 1].start <= at) i++;
      if (i !== r.current) {
        for (let j = r.current + 1; j <= i; j++) this.host.onAct(r.pb.steps[j]);
        r.current = i;
        this.announce(r, i, t);
      }
      if (at > r.pb.total + 0.05) {
        this.runs.delete(r.key);
        this.hub?.step(r.key, r.summary, null, Date.now());
      }
    }
    return this.runs.size > 0;
  }

  private announce(r: Run, i: number, t: number) {
    const s = r.pb.steps[i];
    const label = r.pb.rushed && i >= r.pb.steps.length - r.pb.rushed ? `y ${r.pb.rushed} cambios más` : s.label;
    const ids = s.nodeId ? [s.nodeId] : [];
    const until = Date.now() + Math.max(0, r.t0 + r.pb.total - t) * 1000;
    this.hub?.step(r.key, label, ids.length ? { nodes: ids } : null, until);
  }

  private syncCursors(t: number): boolean {
    const list = this.hub?.list() ?? [];
    for (const c of this.cursors.values()) c.present = false;
    for (const p of list) this.syncCursor(p, t);
    let fading = false;
    for (const c of this.cursors.values()) if (!c.present) fading = true;
    return fading;
  }

  private syncCursor(p: Presence, t: number) {
    let c = this.cursors.get(p.key);
    if (!c) {
      c = { key: p.key, agent: p.agent, app: p.app, state: p.state, label: "", labelW: 0, x: { p: 0, v: 0 }, y: { p: 0, v: 0 }, tx: 0, ty: 0, placed: false, seq: -1, at: t, alpha: 0, present: true, target: null, edge: null, seen: [] };
      this.cursors.set(p.key, c);
    }
    c.present = true;
    if (c.seq === p.seq) return;
    c.seq = p.seq;
    c.state = p.state;
    c.at = t;
    if (p.label !== c.label) {
      c.label = p.label;
      c.labelW = -1;
    }
    if (p.target) c.target = p.target;
    if (p.scan && p.target && "nodes" in p.target) for (const id of p.target.nodes) this.scan(id, t);
    const rect = this.targetRect(c.target);
    if (rect && p.state !== "idle" && p.state !== "thinking") this.focus = { rect, seq: ++this.lastFocus };
  }

  private targetRect(target: Target): Rect | null {
    if (!target) return null;
    if ("region" in target) return target.region;
    return bounds(target.nodes.map((id) => this.host.rectOf(id)).filter((r): r is Rect => !!r));
  }

  /** Where a cursor heads now: the step it plays, else its presence target, else where it is. */
  private aim(c: Cursor, t: number): Point | null {
    const r = this.runs.get(c.key);
    const s = r && r.current >= 0 ? r.pb.steps[r.current] : null;
    if (r && s) return this.stepPoint(r, s, t);
    const rect = this.targetRect(c.target);
    if (!rect) return null;
    return "region" in (c.target ?? {}) ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : restPoint(rect);
  }

  private stepPoint(r: Run, s: PlayStep, t: number): Point | null {
    if (s.edgeId) return this.edgeTip(r, s, t);
    const rect = s.nodeId ? this.host.rectOf(s.nodeId) : null;
    if (!rect) return null;
    if (s.kind === "resize" && s.corner) return cornerPoint(rect, s.corner);
    if (s.kind === "move") return { x: rect.x + rect.w / 2, y: rect.y + 14 };
    if (s.kind === "create" || s.kind === "delete") return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    return restPoint(rect);
  }

  private edgeTip(r: Run, s: PlayStep, t: number): Point | null {
    const e = r.after.edges[s.edgeId!] ?? r.before.edges[s.edgeId!];
    const a = e && this.host.rectOf(e.from);
    const b = e && this.host.rectOf(e.to);
    if (!a || !b) return null;
    const p = partialRoute(route(a, b), edgeShown(s, t - r.t0));
    return { x: p.p1.x, y: p.p1.y };
  }

  private moveCursor(c: Cursor, dt: number, t: number): boolean {
    const want = c.present ? 1 : 0;
    c.alpha = this.reduced ? want : c.alpha + (want - c.alpha) * Math.min(1, dt / FADE_S * 3);
    if (!c.present && c.alpha < 0.02) {
      this.cursors.delete(c.key);
      return true;
    }
    const aim = this.aim(c, t);
    if (aim) {
      c.tx = aim.x;
      c.ty = aim.y;
    }
    if (!c.placed) {
      const v = this.host.view();
      if (!aim) {
        c.tx = (v.w * 0.62 - v.x) / v.k;
        c.ty = (v.h * 0.4 - v.y) / v.k;
      }
      c.x = { p: c.tx, v: 0 };
      c.y = { p: c.ty, v: 0 };
      c.placed = true;
    }
    if (this.reduced) {
      c.x.p = c.tx;
      c.y.p = c.ty;
    } else {
      stepSpring(c.x, c.tx, CURSOR_SPRING, dt);
      stepSpring(c.y, c.ty, CURSOR_SPRING, dt);
    }
    const moving = Math.abs(c.x.p - c.tx) > 0.3 || Math.abs(c.y.p - c.ty) > 0.3 || Math.abs(c.x.v) + Math.abs(c.y.v) > 2;
    const labelFading = t - c.at < LABEL_HOLD_S + FADE_S;
    return moving || c.alpha !== want || labelFading || (c.state === "thinking" && !this.reduced);
  }

  /** Nodes an agent works on now: the step it plays, else what it reads or edits. */
  private haloTargets(): Set<string> {
    const want = new Set<string>();
    for (const c of this.cursors.values()) {
      if (c.state !== "idle" && c.state !== "thinking" && c.present) for (const id of this.workingOn(c)) want.add(id);
    }
    return want;
  }

  private workingOn(c: Cursor): string[] {
    const r = this.runs.get(c.key);
    if (r) {
      const id = r.current >= 0 ? r.pb.steps[r.current].nodeId : null;
      return id ? [id] : [];
    }
    return c.target && "nodes" in c.target ? c.target.nodes : [];
  }

  private stepHalos(dt: number): boolean {
    const want = this.haloTargets();
    for (const id of want) if (!this.halos.has(id)) this.halos.set(id, 0);
    let busy = false;
    for (const [id, v] of this.halos) busy = this.stepHalo(id, v, want.has(id) ? 1 : 0, dt) || busy;
    return busy;
  }

  private stepHalo(id: string, v: number, to: number, dt: number): boolean {
    const next = this.reduced ? to : v + (to - v) * Math.min(1, HALO_RATE * dt);
    if (to === 0 && next < 0.02) this.halos.delete(id);
    else this.halos.set(id, Math.abs(to - next) < 0.01 ? to : next);
    return next !== to;
  }

  // ---- drawing

  /** Under the nodes: edges that are leaving. In world space. */
  drawUnder(ctx: CanvasRenderingContext2D, t: number, px: number) {
    if (!this.runs.size) return;
    ctx.strokeStyle = `rgba(${THEME.edgeRgb}, 0.34)`;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 1.5 * px;
    for (const [, from, to, s, t0] of this.leaving()) {
      const a = this.host.rectOf(from);
      const b = this.host.rectOf(to);
      const shown = edgeShown(s, t - t0);
      if (!a || !b || shown <= 0) continue;
      ctx.globalAlpha = 0.4 + 0.6 * shown;
      strokePartial(ctx, route(a, b), shown, 7 * px);
    }
    ctx.globalAlpha = 1;
  }

  /** Over the nodes: halos, sweeps, trails and resize handles. In world space. */
  drawOver(ctx: CanvasRenderingContext2D, t: number, px: number) {
    ctx.strokeStyle = THEME.accent;
    ctx.fillStyle = THEME.accent;
    for (const [id, at] of this.touched) this.drawTrail(ctx, id, t - at, px);
    for (const [id, v] of this.halos) this.drawHalo(ctx, id, v, px);
    for (const [id, at] of this.scans) this.drawScan(ctx, id, (t - at) / SCAN_S);
    this.drawHandles(ctx, t, px);
    ctx.globalAlpha = 1;
  }

  private drawTrail(ctx: CanvasRenderingContext2D, id: string, age: number, px: number) {
    const r = this.host.rectOf(id);
    if (!r || age < 0) return;
    const gap = 3 * px;
    ctx.globalAlpha = 0.5 * (1 - age / TRAIL_S);
    ctx.lineWidth = px;
    ctx.beginPath();
    ctx.roundRect(r.x - gap, r.y - gap, r.w + gap * 2, r.h + gap * 2, 12 + gap);
    ctx.stroke();
  }

  private drawHalo(ctx: CanvasRenderingContext2D, id: string, v: number, px: number) {
    const r = this.host.rectOf(id);
    if (!r) return;
    for (let i = 0; i < 3; i++) {
      const gap = (4 + i * 3) * px;
      ctx.globalAlpha = v * (0.55 - i * 0.18);
      ctx.lineWidth = (i === 0 ? 1.6 : 1) * px;
      ctx.beginPath();
      ctx.roundRect(r.x - gap, r.y - gap, r.w + gap * 2, r.h + gap * 2, 12 + gap);
      ctx.stroke();
    }
  }

  private drawScan(ctx: CanvasRenderingContext2D, id: string, p: number) {
    const r = this.host.rectOf(id);
    if (!r || p < 0 || p > 1) return;
    const e = 1 - Math.pow(1 - p, 2);
    const band = Math.min(48, r.h * 0.35);
    const y = r.y - band + (r.h + band) * e;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 12);
    ctx.clip();
    const fade = Math.sin(Math.PI * p);
    for (let i = 0; i < 4; i++) {
      ctx.globalAlpha = 0.05 * fade * (i + 1);
      ctx.fillRect(r.x, y + (band * i) / 4, r.w, band / 4);
    }
    ctx.globalAlpha = 0.5 * fade;
    ctx.fillRect(r.x, y + band - 1, r.w, 2);
    ctx.restore();
  }

  private drawHandles(ctx: CanvasRenderingContext2D, t: number, px: number) {
    for (const r of this.runs.values()) {
      for (const s of r.pb.steps) {
        if (s.kind !== "resize" || !s.corner || !s.nodeId) continue;
        const at = t - r.t0;
        if (at < s.start || at > s.end + RESIZE_TAIL_S) continue;
        const rect = this.host.rectOf(s.nodeId);
        if (!rect) continue;
        const q = cornerPoint(rect, s.corner);
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(q.x, q.y, 4.5 * px, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  /** Cursors and edge indicators, in screen space. */
  drawCursors(ctx: CanvasRenderingContext2D, t: number) {
    const v = this.host.view();
    const night = document.documentElement.dataset.theme === "night";
    for (const c of this.cursors.values()) {
      if (c.alpha < 0.01) continue;
      const sx = v.x + c.x.p * v.k;
      const sy = v.y + c.y.p * v.k;
      const inside = sx > -4 && sy > -4 && sx < v.w - 8 && sy < v.h - 8;
      c.edge = inside ? null : holdEdge(c.edge, this.edgePoint(sx, sy, v.w, v.h), this.pointer);
      if (c.edge) remember(c.seen, c.edge, t);
      ctx.globalAlpha = c.alpha;
      if (c.edge) this.drawIndicator(ctx, c, sx, sy, night);
      else this.drawCursor(ctx, c, sx, sy, t, night);
    }
    ctx.globalAlpha = 1;
  }

  private edgePoint(sx: number, sy: number, w: number, h: number): Point {
    const cx = w / 2;
    const cy = h / 2;
    const dx = sx - cx;
    const dy = sy - cy;
    const s = Math.min(Math.abs((cx - EDGE_PAD) / (dx || 1e-6)), Math.abs((cy - EDGE_PAD) / (dy || 1e-6)));
    return { x: cx + dx * s, y: cy + dy * s };
  }

  private drawBadge(ctx: CanvasRenderingContext2D, c: Cursor, x: number, y: number, size: number, night: boolean) {
    const img = c.app ? markImage(c.app, night, this.redraw) : null;
    if (img) {
      const s = size * (c.app ? LOGOS[c.app].scale : 1);
      ctx.drawImage(img, x - s / 2, y - s / 2, s, s);
      return;
    }
    ctx.fillStyle = THEME.ink;
    ctx.font = `700 ${Math.round(size * 0.7)}px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((c.agent[0] ?? "?").toUpperCase(), x, y + 0.5);
    ctx.textAlign = "left";
  }

  private drawCursor(ctx: CanvasRenderingContext2D, c: Cursor, sx: number, sy: number, t: number, night: boolean) {
    const alpha = ctx.globalAlpha;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + 4.6, sy + 15);
    ctx.lineTo(sx + 7.8, sy + 9);
    ctx.lineTo(sx + 14.5, sy + 6.8);
    ctx.closePath();
    ctx.lineJoin = "round";
    ctx.lineWidth = 2;
    ctx.strokeStyle = THEME.card;
    ctx.stroke();
    ctx.fillStyle = THEME.accent;
    ctx.fill();

    const quiet = t - c.at;
    const show = c.state === "idle" ? Math.max(0, 1 - Math.max(0, quiet - LABEL_HOLD_S) / FADE_S) : 1;
    ctx.font = `600 11.5px ${FONT}`;
    if (c.labelW < 0) c.labelW = c.label ? ctx.measureText(c.label).width : 0;
    const textW = c.labelW * (this.reduced ? Math.round(show) : show);
    const x = sx + 11;
    const y = sy + 14;
    const w = BADGE + 12 + (textW > 0 ? textW + 7 : 0);
    ctx.save();
    ctx.shadowColor = `rgba(${THEME.shadowRgb},${Math.min(0.5, 0.12 * Number(THEME.shadowK))})`;
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, w, CHIP_H, CHIP_H / 2);
    ctx.fillStyle = THEME.card;
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = 1;
    ctx.strokeStyle = THEME.lineStrong;
    ctx.stroke();
    this.drawBadge(ctx, c, x + 6 + BADGE / 2, y + CHIP_H / 2, BADGE, night);
    if (textW > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w - 6, CHIP_H);
      ctx.clip();
      ctx.globalAlpha = alpha * show;
      ctx.fillStyle = THEME.ink;
      ctx.textBaseline = "middle";
      ctx.fillText(c.label, x + 6 + BADGE + 6, y + CHIP_H / 2 + 0.5);
      ctx.restore();
    }
    if (c.state === "thinking" && !this.reduced) this.drawBreath(ctx, x + 6 + BADGE / 2, y + CHIP_H / 2, t, alpha);
  }

  private drawBreath(ctx: CanvasRenderingContext2D, x: number, y: number, t: number, alpha: number) {
    const b = 0.5 + 0.5 * Math.sin(t * 3.4);
    ctx.globalAlpha = alpha * (0.18 + 0.3 * b);
    ctx.strokeStyle = THEME.accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, BADGE / 2 + 3 + 2 * b, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = alpha;
  }

  private drawIndicator(ctx: CanvasRenderingContext2D, c: Cursor, sx: number, sy: number, night: boolean) {
    const e = c.edge!;
    const ang = Math.atan2(sy - e.y, sx - e.x);
    const tipX = e.x + Math.cos(ang) * (INDICATOR_R + 6);
    const tipY = e.y + Math.sin(ang) * (INDICATOR_R + 6);
    ctx.fillStyle = THEME.accent;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(e.x + Math.cos(ang + 0.5) * INDICATOR_R, e.y + Math.sin(ang + 0.5) * INDICATOR_R);
    ctx.lineTo(e.x + Math.cos(ang - 0.5) * INDICATOR_R, e.y + Math.sin(ang - 0.5) * INDICATOR_R);
    ctx.closePath();
    ctx.fill();
    ctx.save();
    ctx.shadowColor = `rgba(${THEME.shadowRgb},${Math.min(0.5, 0.14 * Number(THEME.shadowK))})`;
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.arc(e.x, e.y, INDICATOR_R, 0, Math.PI * 2);
    ctx.fillStyle = THEME.card;
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = THEME.accent;
    ctx.stroke();
    this.drawBadge(ctx, c, e.x, e.y, 16, night);
  }

  /** The agent whose edge indicator is under a screen point. */
  indicatorAt(p: Point, t: number): string | null {
    for (const c of this.cursors.values()) {
      if (c.alpha > 0.01 && hitsIndicator(c.edge, c.seen, p, t)) return c.key;
    }
    return null;
  }

  /** World point of an agent's cursor. */
  cursorOf(key: string): Point | null {
    const c = this.cursors.get(key);
    return c?.placed ? { x: c.tx, y: c.ty } : null;
  }
}
