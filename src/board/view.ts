import { FONT, THEME } from "../theme";
import { noteNode, topZ, type BoardNode } from "./document";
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
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

interface Drag {
  id: string;
  offX: number;
  offY: number;
  x: number;
  y: number;
  moved: boolean;
}

/** Draws one board on a 2D canvas and turns pointer input into store edits. */
export class BoardView {
  private ctx: CanvasRenderingContext2D;
  private cam = { x: 0, y: 0, k: 1 };
  private zoomTarget: { k: number; ax: number; ay: number } | null = null;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private raf = 0;
  private lastTick = 0;
  private selected: string | null = null;
  private drag: Drag | null = null;
  private pan: { x: number; y: number } | null = null;
  private down: { x: number; y: number } | null = null;
  private gestureK = 1;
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
    this.drag = null;
    this.unsubscribe = store.subscribe(() => {
      if (this.selected && !store.get().nodes[this.selected]) this.selected = null;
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
    if (animate && nodes.length) {
      // Move so the content centre lands on the screen centre, then ease the scale around it.
      this.cam.x = this.w / 2 - cx * this.cam.k;
      this.cam.y = this.h / 2 - cy * this.cam.k;
      this.zoomTarget = { k, ax: this.w / 2, ay: this.h / 2 };
    } else {
      this.zoomTarget = null;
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

  private toWorld(sx: number, sy: number) {
    return { x: (sx - this.cam.x) / this.cam.k, y: (sy - this.cam.y) / this.cam.k };
  }

  private local(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private zoomAt(sx: number, sy: number, factor: number) {
    const base = this.zoomTarget?.k ?? this.cam.k;
    this.zoomTarget = { k: clamp(base * factor, MIN_K, MAX_K), ax: sx, ay: sy };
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

  private listen() {
    const c = this.canvas;
    const opts = { signal: this.abort.signal };

    c.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 && e.button !== 1) return;
        c.setPointerCapture(e.pointerId);
        this.zoomTarget = null;
        const p = this.local(e);
        this.down = p;
        const w = this.toWorld(p.x, p.y);
        const n = e.button === 0 ? this.hit(w.x, w.y) : null;
        if (n) {
          this.selected = n.id;
          this.drag = { id: n.id, offX: w.x - n.x, offY: w.y - n.y, x: n.x, y: n.y, moved: false };
        } else {
          this.selected = null;
          this.pan = p;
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
          this.cam.x += p.x - this.pan.x;
          this.cam.y += p.y - this.pan.y;
          this.pan = p;
          this.invalidate();
        } else {
          const w = this.toWorld(p.x, p.y);
          c.style.cursor = this.hit(w.x, w.y) ? "grab" : "default";
        }
      },
      opts,
    );

    const end = () => {
      const drag = this.drag;
      this.drag = null;
      this.pan = null;
      this.down = null;
      c.style.cursor = "default";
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
          this.zoomTarget = null;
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
        this.zoomTarget = null;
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
    const t = this.zoomTarget;
    if (t) {
      const next = this.cam.k + (t.k - this.cam.k) * (1 - Math.exp(-dt * 18));
      const done = Math.abs(t.k - next) < t.k * 0.001;
      this.setZoom(t.ax, t.ay, done ? t.k : next);
      if (done) this.zoomTarget = null;
    }
    const t0 = performance.now();
    this.draw();
    this.renderMs.push(performance.now() - t0);
    if (this.renderMs.length > 300) this.renderMs.shift();
    if (this.zoomTarget) this.invalidate();
    else this.lastTick = 0;
  }

  private draw() {
    const { ctx, cam, dpr, w, h } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = THEME.canvas;
    ctx.fillRect(0, 0, w, h);
    this.drawGrid();

    ctx.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, dpr * cam.x, dpr * cam.y);
    const px = 1 / cam.k;
    const x0 = -cam.x / cam.k;
    const y0 = -cam.y / cam.k;
    const x1 = x0 + w / cam.k;
    const y1 = y0 + h / cam.k;
    this.visible = 0;
    for (const n of this.sorted()) {
      const dragging = this.drag?.moved && this.drag.id === n.id;
      const x = dragging ? this.drag!.x : n.x;
      const y = dragging ? this.drag!.y : n.y;
      if (x > x1 || y > y1 || x + n.w < x0 || y + n.h < y0) continue;
      this.visible++;
      this.drawNode(n, x, y, px, !!dragging);
    }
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

  private drawNode(n: BoardNode, x: number, y: number, px: number, lifted: boolean) {
    const { ctx, cam, dpr } = this;
    const selected = n.id === this.selected;
    ctx.save();
    if (cam.k > 0.3) {
      ctx.shadowColor = lifted ? "rgba(0,0,0,0.16)" : "rgba(0,0,0,0.07)";
      ctx.shadowBlur = (lifted ? 28 : 12) * cam.k * dpr;
      ctx.shadowOffsetY = (lifted ? 10 : 3) * cam.k * dpr;
    }
    ctx.beginPath();
    ctx.roundRect(x, y, n.w, n.h, 10);
    ctx.fillStyle = THEME.card;
    ctx.fill();
    ctx.restore();

    ctx.beginPath();
    ctx.roundRect(x, y, n.w, n.h, 10);
    ctx.strokeStyle = selected ? THEME.accent : THEME.line;
    ctx.lineWidth = (selected ? 2 : 1) * px;
    ctx.stroke();

    if (cam.k * 14 < 5) return;
    const text = typeof n.spec.text === "string" ? n.spec.text : "";
    ctx.font = `500 14px ${FONT}`;
    ctx.fillStyle = THEME.ink;
    ctx.textBaseline = "top";
    ctx.fillText(text, x + 14, y + 14, n.w - 28);
  }
}
