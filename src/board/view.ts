import { FONT, THEME } from "../theme";
import { noteNode, topZ, type BoardNode } from "./document";
import {
  DRAG_SPRING,
  SETTLE_SPRING,
  approach,
  clamp,
  decay,
  easeOutBack,
  easeOutCubic,
  flightView,
  planFlight,
  springAtRest,
  stepSpring,
  type Flight,
} from "./motion";
import type { BoardStore } from "./store";

export interface PerfStats {
  renders: number;
  p50: number;
  p95: number;
  visible: number;
  total: number;
  zoom: number;
  dpr: number;
}

const MIN_K = 0.05;
const MAX_K = 4;
const ENTER_S = 0.55;
const EXIT_S = 0.28;
const OPEN_STAGGER_S = 0.014;
const OPEN_STAGGER_MAX_S = 0.35;
const ENTER_RISE = 18;
const ACCENT = THEME.accent;

interface Drag {
  id: string;
  offX: number;
  offY: number;
  x: number;
  y: number;
  moved: boolean;
}

interface Anim {
  x: { p: number; v: number };
  y: { p: number; v: number };
  hover: number;
  sel: number;
  rot: number;
  born: number;
}

interface Ghost {
  node: BoardNode;
  anim: Anim;
  removedAt: number;
}

const now = () => performance.now() / 1000;

function newAnim(n: BoardNode, born: number, rise: number): Anim {
  return {
    x: { p: n.x, v: 0 },
    y: { p: n.y + rise, v: 0 },
    hover: 0,
    sel: 0,
    rot: 0,
    born,
  };
}

/** Draws one board on a 2D canvas and turns pointer input into store edits. */
export class BoardView {
  private ctx: CanvasRenderingContext2D;
  private cam = { x: 0, y: 0, k: 1 };
  private zoomTarget: { k: number; ax: number; ay: number } | null = null;
  private flight: Flight | null = null;
  private vel = { x: 0, y: 0 };
  private w = 0;
  private h = 0;
  private dpr = 1;
  private raf = 0;
  private lastTick = 0;
  private selected: string | null = null;
  private hovered: string | null = null;
  private drag: Drag | null = null;
  private pan: { x: number; y: number; t: number } | null = null;
  private down: { x: number; y: number } | null = null;
  private gestureK = 1;
  private anim = new Map<string, Anim>();
  private ghosts: Ghost[] = [];
  private lastSeen = new Map<string, BoardNode>();
  private reduced = false;
  private renderMs: number[] = [];
  private visible = 0;
  private unsubscribe: () => void = () => {};
  private resizeObserver: ResizeObserver;
  private abort = new AbortController();

  constructor(
    private canvas: HTMLCanvasElement,
    private store: BoardStore,
    private onZoom: (percent: number) => void,
  ) {
    this.ctx = canvas.getContext("2d")!;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.reduced = motion.matches;
    motion.addEventListener("change", (e) => (this.reduced = e.matches), {
      signal: this.abort.signal,
    });
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.listen();
    this.setStore(store);
  }

  setStore(store: BoardStore) {
    this.unsubscribe();
    this.store = store;
    this.selected = null;
    this.hovered = null;
    this.drag = null;
    this.ghosts = [];
    this.anim.clear();
    this.lastSeen = new Map(Object.entries(store.get().nodes));
    const t = now();
    const nodes = Object.values(store.get().nodes).sort((a, b) => a.y - b.y || a.x - b.x);
    nodes.forEach((n, i) => {
      const delay = this.reduced ? -ENTER_S : Math.min(i * OPEN_STAGGER_S, OPEN_STAGGER_MAX_S);
      this.anim.set(n.id, newAnim(n, t + delay, 0));
    });
    this.unsubscribe = store.subscribe(() => {
      if (this.selected && !store.get().nodes[this.selected]) this.selected = null;
      this.syncAnim();
      this.invalidate();
    });
    this.fit(false);
  }

  destroy() {
    this.unsubscribe();
    this.resizeObserver.disconnect();
    this.abort.abort();
    cancelAnimationFrame(this.raf);
  }

  fit(animate = true) {
    const nodes = Object.values(this.store.get().nodes);
    let k = 1;
    let cx = 0;
    let cy = 0;
    if (nodes.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of nodes) {
        x0 = Math.min(x0, n.x);
        y0 = Math.min(y0, n.y);
        x1 = Math.max(x1, n.x + n.w);
        y1 = Math.max(y1, n.y + n.h);
      }
      const pad = 80;
      k = clamp(Math.min((this.w - pad * 2) / (x1 - x0), (this.h - pad * 2) / (y1 - y0)), MIN_K, 1);
      cx = (x0 + x1) / 2;
      cy = (y0 + y1) / 2;
    }
    this.zoomTarget = null;
    this.vel = { x: 0, y: 0 };
    if (animate && !this.reduced && this.w) {
      const from = this.toWorld(this.w / 2, this.h / 2);
      this.flight = planFlight([from.x, from.y, this.w / this.cam.k], [cx, cy, this.w / k], now());
    } else {
      this.flight = null;
      this.cam = { k, x: this.w / 2 - cx * k, y: this.h / 2 - cy * k };
      this.onZoom(Math.round(k * 100));
    }
    this.invalidate();
  }

  zoomBy(factor: number) {
    this.zoomAt(this.w / 2, this.h / 2, factor);
  }

  deleteSelected() {
    const id = this.selected;
    if (!id) return;
    this.store.edit((d) => {
      delete d.nodes[id];
      for (const [edgeId, e] of Object.entries(d.edges)) {
        if (e.from === id || e.to === id) delete d.edges[edgeId];
      }
    });
  }

  stats(): PerfStats {
    const sorted = this.renderMs.slice().sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    return {
      renders: sorted.length,
      p50: q(0.5),
      p95: q(0.95),
      visible: this.visible,
      total: Object.keys(this.store.get().nodes).length,
      zoom: this.cam.k,
      dpr: this.dpr,
    };
  }

  private syncAnim() {
    const nodes = this.store.get().nodes;
    const t = now();
    for (const n of Object.values(nodes)) {
      if (!this.anim.has(n.id)) {
        this.anim.set(n.id, newAnim(n, this.reduced ? t - ENTER_S : t, this.reduced ? 0 : ENTER_RISE));
      }
    }
    for (const [id, a] of this.anim) {
      if (nodes[id]) continue;
      this.anim.delete(id);
      if (this.hovered === id) this.hovered = null;
      const last = this.lastSeen.get(id);
      if (last && !this.reduced) this.ghosts.push({ node: last, anim: a, removedAt: t });
    }
    this.lastSeen = new Map(Object.entries(nodes));
    this.ghosts = this.ghosts.filter((g) => !nodes[g.node.id]);
  }

  private toWorld(sx: number, sy: number) {
    return { x: (sx - this.cam.x) / this.cam.k, y: (sy - this.cam.y) / this.cam.k };
  }

  private local(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private stopCamera() {
    this.flight = null;
    this.zoomTarget = null;
    this.vel = { x: 0, y: 0 };
  }

  private zoomAt(sx: number, sy: number, factor: number) {
    this.flight = null;
    this.vel = { x: 0, y: 0 };
    const base = this.zoomTarget?.k ?? this.cam.k;
    const k = clamp(base * factor, MIN_K, MAX_K);
    if (this.reduced) {
      this.zoomTarget = null;
      this.setZoom(sx, sy, k);
    } else {
      this.zoomTarget = { k, ax: sx, ay: sy };
    }
    this.invalidate();
  }

  private setZoom(sx: number, sy: number, k: number) {
    const w = this.toWorld(sx, sy);
    this.cam.k = clamp(k, MIN_K, MAX_K);
    this.cam.x = sx - w.x * this.cam.k;
    this.cam.y = sy - w.y * this.cam.k;
    this.onZoom(Math.round(this.cam.k * 100));
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const first = this.w === 0;
    // Keep the same world point at the centre when the window changes size.
    if (!first) {
      this.cam.x += (r.width - this.w) / 2;
      this.cam.y += (r.height - this.h) / 2;
    }
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    if (first) this.fit(false);
    this.invalidate();
  }

  private sorted(): BoardNode[] {
    return Object.values(this.store.get().nodes).sort((a, b) => a.z - b.z);
  }

  private hit(wx: number, wy: number): BoardNode | null {
    const nodes = this.sorted();
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return n;
    }
    return null;
  }

  private setHovered(id: string | null) {
    if (id === this.hovered) return;
    this.hovered = id;
    this.invalidate();
  }

  private listen() {
    const c = this.canvas;
    const opts = { signal: this.abort.signal };

    c.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 && e.button !== 1) return;
        c.setPointerCapture(e.pointerId);
        this.stopCamera();
        const p = this.local(e);
        this.down = p;
        const w = this.toWorld(p.x, p.y);
        const n = e.button === 0 ? this.hit(w.x, w.y) : null;
        if (n) {
          this.selected = n.id;
          this.drag = { id: n.id, offX: w.x - n.x, offY: w.y - n.y, x: n.x, y: n.y, moved: false };
        } else {
          this.selected = null;
          this.pan = { ...p, t: performance.now() };
        }
        c.style.cursor = "grabbing";
        this.invalidate();
      },
      opts,
    );

    c.addEventListener(
      "pointermove",
      (e) => {
        const p = this.local(e);
        if (this.drag && this.down) {
          if (Math.hypot(p.x - this.down.x, p.y - this.down.y) > 3) this.drag.moved = true;
          if (this.drag.moved) {
            const w = this.toWorld(p.x, p.y);
            this.drag.x = w.x - this.drag.offX;
            this.drag.y = w.y - this.drag.offY;
            this.invalidate();
          }
        } else if (this.pan) {
          const t = performance.now();
          const dx = p.x - this.pan.x;
          const dy = p.y - this.pan.y;
          const dt = Math.max(1, t - this.pan.t);
          this.cam.x += dx;
          this.cam.y += dy;
          this.vel.x += ((dx / dt) * 1000 - this.vel.x) * 0.5;
          this.vel.y += ((dy / dt) * 1000 - this.vel.y) * 0.5;
          this.pan = { ...p, t };
          this.invalidate();
        } else {
          const w = this.toWorld(p.x, p.y);
          const n = this.hit(w.x, w.y);
          this.setHovered(n?.id ?? null);
          c.style.cursor = n ? "grab" : "default";
        }
      },
      opts,
    );

    const end = () => {
      const drag = this.drag;
      const pan = this.pan;
      this.drag = null;
      this.pan = null;
      this.down = null;
      c.style.cursor = this.hovered ? "grab" : "default";
      // A flick keeps gliding; a pan that stopped before release does not.
      if (!pan || this.reduced || performance.now() - pan.t > 70) this.vel = { x: 0, y: 0 };
      if (drag?.moved) {
        this.store.edit((d) => {
          const n = d.nodes[drag.id];
          if (!n) return;
          n.x = Math.round(drag.x);
          n.y = Math.round(drag.y);
          n.z = topZ(d) + 1;
        });
      }
      this.invalidate();
    };
    c.addEventListener("pointerup", end, opts);
    c.addEventListener("pointercancel", end, opts);
    c.addEventListener("pointerleave", () => !this.down && this.setHovered(null), opts);

    c.addEventListener(
      "dblclick",
      (e) => {
        const p = this.local(e);
        const w = this.toWorld(p.x, p.y);
        if (this.hit(w.x, w.y)) return;
        let id = "";
        this.store.edit((d) => {
          const n = noteNode(w.x, w.y, topZ(d) + 1);
          id = n.id;
          d.nodes[n.id] = n;
        });
        this.selected = id;
        this.invalidate();
      },
      opts,
    );

    c.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const p = this.local(e);
        const lines = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? this.h : 1;
        const trackpad =
          e.deltaMode === 0 &&
          (e.deltaX !== 0 || !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 40);
        if (e.ctrlKey || e.metaKey) {
          this.zoomAt(p.x, p.y, Math.exp(-e.deltaY * lines * 0.0105));
        } else if (trackpad) {
          this.stopCamera();
          this.cam.x -= e.deltaX;
          this.cam.y -= e.deltaY;
          this.invalidate();
        } else {
          this.zoomAt(p.x, p.y, Math.exp(-e.deltaY * lines * 0.0016));
        }
      },
      { passive: false, signal: this.abort.signal },
    );

    // WebKit (Safari and the macOS desktop shell) reports a trackpad pinch as
    // gesture events, not as ctrl+wheel.
    c.addEventListener(
      "gesturestart",
      (e) => {
        e.preventDefault();
        this.stopCamera();
        this.gestureK = this.cam.k;
      },
      opts,
    );
    c.addEventListener(
      "gesturechange",
      (e) => {
        e.preventDefault();
        const g = e as Event & { scale: number; clientX: number; clientY: number };
        const p = this.local(g);
        this.setZoom(p.x, p.y, this.gestureK * g.scale);
        this.invalidate();
      },
      opts,
    );
    c.addEventListener("contextmenu", (e) => e.preventDefault(), opts);
  }

  private invalidate() {
    if (!this.raf) this.raf = requestAnimationFrame((ts) => this.tick(ts));
  }

  private tick(ts: number) {
    this.raf = 0;
    const dt = Math.min(0.05, this.lastTick ? (ts - this.lastTick) / 1000 : 0.016);
    this.lastTick = ts;
    const t = now();
    let busy = this.stepCamera(dt, t);
    busy = this.stepNodes(dt, t) || busy;
    const t0 = performance.now();
    this.draw(t);
    this.renderMs.push(performance.now() - t0);
    if (this.renderMs.length > 300) this.renderMs.shift();
    if (busy) this.invalidate();
    else this.lastTick = 0;
  }

  private stepCamera(dt: number, t: number): boolean {
    if (this.flight) {
      const { view, done } = flightView(this.flight, t);
      const k = this.w / view[2];
      this.cam = { k, x: this.w / 2 - view[0] * k, y: this.h / 2 - view[1] * k };
      this.onZoom(Math.round(k * 100));
      if (done) this.flight = null;
    }
    const z = this.zoomTarget;
    if (z) {
      const next = approach(this.cam.k, z.k, 18, dt);
      const done = Math.abs(z.k - next) < z.k * 0.001;
      this.setZoom(z.ax, z.ay, done ? z.k : next);
      if (done) this.zoomTarget = null;
    }
    let gliding = false;
    if (!this.pan && (this.vel.x || this.vel.y)) {
      this.cam.x += this.vel.x * dt;
      this.cam.y += this.vel.y * dt;
      gliding = decay(this.vel, dt);
    }
    return !!this.flight || !!this.zoomTarget || gliding;
  }

  private stepNodes(dt: number, t: number): boolean {
    let busy = false;
    const nodes = this.store.get().nodes;
    for (const [id, a] of this.anim) {
      const n = nodes[id];
      if (!n) continue;
      const dragging = this.drag?.moved && this.drag.id === id;
      const tx = dragging ? this.drag!.x : n.x;
      const ty = dragging ? this.drag!.y : n.y;
      if (this.reduced) {
        a.x = { p: tx, v: 0 };
        a.y = { p: ty, v: 0 };
      } else if (t >= a.born) {
        const params = dragging ? DRAG_SPRING : SETTLE_SPRING;
        stepSpring(a.x, tx, params, dt);
        stepSpring(a.y, ty, params, dt);
        if (springAtRest(a.x, tx) && springAtRest(a.y, ty)) {
          a.x = { p: tx, v: 0 };
          a.y = { p: ty, v: 0 };
        } else busy = true;
      } else busy = true;

      const lift = (this.hovered === id && !this.down) || dragging ? 1 : 0;
      const sel = this.selected === id ? 1 : 0;
      const tilt = dragging && !this.reduced ? clamp(a.x.v * 0.00035, -0.07, 0.07) : 0;
      a.hover = this.settle(a.hover, lift, 14, dt);
      a.sel = this.settle(a.sel, sel, 18, dt);
      a.rot = this.settle(a.rot, tilt, 12, dt, 0.0005);
      if (a.hover !== lift || a.sel !== sel || a.rot !== tilt || t - a.born < ENTER_S) busy = true;
    }
    this.ghosts = this.ghosts.filter((g) => t - g.removedAt < EXIT_S);
    return busy || this.ghosts.length > 0;
  }

  private settle(from: number, to: number, rate: number, dt: number, eps = 0.002) {
    if (this.reduced) return to;
    const next = approach(from, to, rate, dt);
    return Math.abs(to - next) < eps ? to : next;
  }

  private draw(t: number) {
    const { ctx, cam, dpr, w, h } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = THEME.canvas;
    ctx.fillRect(0, 0, w, h);
    this.drawGrid();

    const x0 = -cam.x / cam.k;
    const y0 = -cam.y / cam.k;
    const x1 = x0 + w / cam.k;
    const y1 = y0 + h / cam.k;
    this.visible = 0;
    const dragId = this.drag?.moved ? this.drag.id : null;
    const order = this.sorted();
    if (dragId) {
      const i = order.findIndex((n) => n.id === dragId);
      if (i >= 0) order.push(order.splice(i, 1)[0]);
    }
    for (const g of this.ghosts) {
      const out = clamp((t - g.removedAt) / EXIT_S, 0, 1);
      this.drawAnimated(g.node, g.anim, 1 - easeOutCubic(out), 1 - 0.06 * out, false);
    }
    for (const n of order) {
      const a = this.anim.get(n.id);
      if (!a) continue;
      const x = a.x.p;
      const y = a.y.p;
      if (x > x1 || y > y1 || x + n.w < x0 || y + n.h < y0) continue;
      this.visible++;
      const enter = clamp((t - a.born) / ENTER_S, 0, 1);
      if (enter <= 0) continue;
      const scale = 0.92 + 0.08 * easeOutBack(enter);
      this.drawAnimated(n, a, easeOutCubic(enter), scale, n.id === dragId);
    }
  }

  private drawAnimated(n: BoardNode, a: Anim, alpha: number, scale: number, dragging: boolean) {
    const { ctx, cam, dpr } = this;
    const s = scale * (1 + 0.012 * a.hover + (dragging ? 0.025 : 0));
    ctx.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * cam.x, dpr * cam.y);
    ctx.translate(a.x.p + n.w / 2, a.y.p + n.h / 2);
    if (a.rot) ctx.rotate(a.rot);
    ctx.scale(s, s);
    ctx.translate(-n.w / 2, -n.h / 2);
    ctx.globalAlpha = alpha;
    this.drawNode(n, 1 / (cam.k * s), a.hover, a.sel);
    ctx.globalAlpha = 1;
  }

  private drawGrid() {
    const { ctx, cam, w, h } = this;
    let step = 24;
    while (step * cam.k < 16) step *= 2;
    const s = step * cam.k;
    const ox = ((cam.x % s) + s) % s;
    const oy = ((cam.y % s) + s) % s;
    ctx.fillStyle = THEME.dot;
    for (let y = oy; y < h; y += s) {
      for (let x = ox; x < w; x += s) ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
    }
  }

  private drawNode(n: BoardNode, px: number, lift: number, sel: number) {
    const { ctx, cam, dpr } = this;
    const z = dpr * Math.min(1.2, cam.k);
    ctx.save();
    if (cam.k > 0.3) {
      ctx.shadowColor = `rgba(0,0,0,${0.06 + 0.08 * lift})`;
      ctx.shadowBlur = (10 + 22 * lift) * z;
      ctx.shadowOffsetY = (2 + 10 * lift) * z;
    }
    ctx.beginPath();
    ctx.roundRect(0, 0, n.w, n.h, 12);
    ctx.fillStyle = THEME.card;
    ctx.fill();
    ctx.restore();

    ctx.lineWidth = px;
    ctx.strokeStyle = `rgba(0,0,0,${0.07 + 0.05 * Math.max(lift, sel)})`;
    ctx.stroke();

    if (sel > 0.01) {
      const gap = 4 * px;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(-gap, -gap, n.w + gap * 2, n.h + gap * 2, 12 + gap);
      ctx.strokeStyle = ACCENT;
      ctx.globalAlpha *= 0.5 * sel;
      ctx.lineWidth = 1.5 * px;
      ctx.stroke();
      ctx.restore();
    }

    if (cam.k * 14 < 5) return;
    const text = typeof n.spec.text === "string" ? n.spec.text : "";
    ctx.font = `500 14px ${FONT}`;
    ctx.fillStyle = THEME.ink;
    ctx.textBaseline = "top";
    ctx.fillText(text, 14, 14, n.w - 28);
  }
}
