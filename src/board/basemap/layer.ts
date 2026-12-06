import type { LngLatBoundsLike, Map as GlMap, MapEventOf } from "mapbox-gl";
import type { MapSpec } from "../kinds/map.info";
import type { Underlay } from "../kinds/types";
import type { LiveEntry } from "../live";
import { nextExpiry, plan, type Seen } from "./budget";
import { revealCenter, sessionCameras, type Cameras } from "./camera";
import { CONGESTION, styleUrl, TRAFFIC_SOURCE } from "./styles";
import { scrub } from "./token";

type Gl = typeof import("./gl").default;
type Box = { x: number; y: number; w: number; h: number };
type Camera = [number, number, number, number];

let gl: Gl | null = null;
let glLoad: Promise<Gl | null> | null = null;

function loadGl(): Promise<Gl | null> {
  glLoad ??= import("./gl").then(
    (m) => (gl = m.default),
    (e: unknown) => {
      console.warn("mapbox-gl:", e);
      return null;
    },
  );
  return glLoad;
}

const TRAFFIC = "trama-traffic";
const RESIZE_MS = 160;
const FOLLOW_S = 0.9;

interface Item {
  style: string | null;
  traffic: boolean;
  camera: Camera | null;
  selected: { key: string; at: [number, number] } | null;
  body: Box;
  wanted: boolean;
  away?: NonNullable<Seen["away"]>;
}

interface Live {
  id: string;
  el: HTMLDivElement;
  chip: HTMLDivElement;
  /** Holds the "Reencuadrar" button, placed over the node by the board's overlay. */
  controls: HTMLDivElement | null;
  reframe: HTMLButtonElement | null;
  map: GlMap;
  ready: boolean;
  /** The current style finished loading, so layers can be added. */
  styled: boolean;
  style: string;
  traffic: boolean;
  /** Container size in CSS pixels and the board zoom it was sized at. */
  cw: number;
  ch: number;
  k0: number;
  body: Box;
  /** Camera last fitted, as text; empty to fit again. */
  fitted: string;
  /** The next fit animates even though `fitted` is empty. */
  ease: boolean;
  selKey: string | null;
  shown: boolean;
}

export interface CommitView {
  k: number;
  rectOf(id: string): Box | null;
  hovered: string | null;
  reduced: boolean;
}

const night = () => document.documentElement.dataset.theme === "night";

const HINT = "Clic para explorar el mapa";
/** Someone explored a map in this session, so the hint stays away. */
let explored = false;

/**
 * Mapbox GL maps under the board canvas, one per map node that asks for tiles,
 * placed where the board punches a hole in the node's body. Marks stay on the
 * board canvas, projected with the map's camera.
 */
export class BasemapLayer {
  private token: string | null = null;
  private readonly alive = new Map<string, Live>();
  private readonly seen = new Map<string, Seen>();
  private readonly frame = new Map<string, Item>();
  private k = 1;
  private resizeTimer = 0;
  private expiryTimer = 0;
  private quiet = false;
  private active: string | null = null;
  private offActive: AbortController | null = null;

  /**
   * `onChange(true)` when the map camera moved and the board should draw in
   * the same frame; `false` for a redraw on the next frame.
   */
  constructor(
    private readonly host: HTMLElement,
    private readonly canvas: HTMLElement,
    private readonly onChange: (now: boolean) => void,
    private readonly onPointer: (client: { x: number; y: number } | null) => void,
    private readonly onClick: (client: { x: number; y: number }) => void = () => {},
    private readonly controls: HTMLElement | null = null,
    private readonly cameras: Cameras = sessionCameras,
  ) {}

  setToken(token: string | null) {
    if (token === this.token) return;
    this.token = token;
    this.clear();
    this.onChange(false);
  }

  /** While drawing a live node that is not a tile: the tiles to draw over in `body`, or why there are none. */
  underlay(id: string, entry: LiveEntry, body: Box, shown: boolean): Underlay | undefined {
    if (entry.view.kind !== "map" || !entry.spec) return undefined;
    const spec = entry.spec as MapSpec;
    const style = styleUrl(spec.basemap, night());
    let away: Seen["away"];
    if (!style) away = "schematic";
    else if (!shown) away = "far";
    const camera = entry.model ? (entry.kind?.camera?.(entry.model) ?? null) : null;
    const selected = entry.model ? (entry.kind?.selected?.(entry.model) ?? null) : null;
    this.frame.set(id, { style, traffic: spec.traffic, camera, selected, body, wanted: !!style && shown && !!this.token, away });
    if (!style || !shown) return undefined;
    if (!this.token) return { kind: "no_token" };
    const live = this.alive.get(id);
    if (!live?.ready || !live.shown) return undefined;
    live.body = body;
    return {
      kind: "tiles",
      box: body,
      follow: this.cameras.follows(id),
      project: ([lon, lat]) => {
        const p = live.map.project([lon, lat]);
        return [body.x + (p.x * body.w) / live.cw, body.y + (p.y * body.h) / live.ch];
      },
    };
  }

  /** The Mapbox token maps use now, or null. */
  tokenNow(): string | null {
    return this.token;
  }

  /** Where the live map of node `id` looks, for a container `k` times smaller than the one on screen. */
  cameraOf(id: string): { center: [number, number]; zoom: number } | null {
    const live = this.alive.get(id);
    if (!live?.ready) return null;
    const c = live.map.getCenter();
    return { center: [c.lng, c.lat], zoom: live.map.getZoom() + Math.log2(1 / live.k0) };
  }

  /** True when node `id` shows tiles, so the board draws it without hover lift or tilt. */
  holds(id: string): boolean {
    return !!this.alive.get(id)?.shown;
  }

  /** The node-local box the tiles of node `id` fill, while it shows them. */
  boxOf(id: string): Box | null {
    const live = this.alive.get(id);
    return live?.shown ? live.body : null;
  }

  /** After the board drew a frame: keeps the maps within budget and places them under their nodes. */
  commit(v: CommitView, t: number) {
    this.k = v.k;
    this.markSeen(t);
    const keep = plan(new Set(this.alive.keys()), this.seen, t);
    for (const id of this.alive.keys()) if (!keep.has(id)) this.drop(id);
    for (const id of keep) {
      const item = this.frame.get(id);
      if (!this.alive.has(id) && item?.wanted) this.create(id, item, v);
    }
    for (const live of this.alive.values()) this.place(live, this.frame.get(live.id), v);
    this.frame.clear();
    this.scheduleExpiry(t);
  }

  /** Records which maps this frame wanted, and since when the others are not wanted. */
  private markSeen(t: number) {
    for (const [id, item] of this.frame) {
      const prev = this.seen.get(id);
      this.seen.set(id, item.wanted ? { wanted: true, wantedAt: t } : { wanted: false, wantedAt: prev?.wantedAt ?? -Infinity, away: item.away ?? "off_screen" });
    }
    for (const [id, s] of this.seen) {
      if (this.frame.has(id)) continue;
      if (this.alive.has(id)) this.seen.set(id, { wanted: false, wantedAt: s.wantedAt, away: "off_screen" });
      else this.seen.delete(id);
    }
  }

  activate(id: string) {
    const live = this.alive.get(id);
    if (!live?.ready || this.active === id) return;
    this.release();
    this.active = id;
    live.el.classList.add("active");
    live.controls?.classList.add("active");
    live.chip.textContent = "Explorando el mapa · Esc para soltar";
    if (!explored) {
      explored = true;
      for (const l of this.alive.values()) l.controls?.classList.add("explored");
    }
    this.canvas.style.pointerEvents = "none";
    this.handlers(live.map, true);
    const ac = new AbortController();
    this.offActive = ac;
    const opts = { capture: true, signal: ac.signal };
    const outside = (e: Event) => {
      if (!(e.target instanceof Node) || !(live.el.contains(e.target) || live.controls?.contains(e.target))) this.release();
    };
    window.addEventListener("pointerdown", outside, opts);
    window.addEventListener("wheel", outside, { ...opts, passive: true });
    window.addEventListener("keydown", (e) => e.key === "Escape" && this.release(), opts);
    window.addEventListener("blur", () => this.release(), { signal: ac.signal });
    live.el.addEventListener("pointermove", (e) => this.onPointer({ x: e.clientX, y: e.clientY }), { signal: ac.signal });
    live.el.addEventListener("pointerleave", () => this.onPointer(null), { signal: ac.signal });
    const click = (e: MapEventOf<"click">) => this.onClick({ x: e.originalEvent.clientX, y: e.originalEvent.clientY });
    live.map.on("click", click);
    ac.signal.addEventListener("abort", () => live.map.off("click", click));
    this.onChange(false);
  }

  release() {
    const id = this.active;
    if (!id) return;
    this.active = null;
    this.offActive?.abort();
    this.offActive = null;
    this.canvas.style.pointerEvents = "";
    const live = this.alive.get(id);
    if (live) {
      live.el.classList.remove("active");
      live.controls?.classList.remove("active");
      live.chip.textContent = HINT;
      this.handlers(live.map, false);
    }
    this.onPointer(null);
    this.onChange(false);
  }

  activeId(): string | null {
    return this.active;
  }

  clear() {
    this.release();
    for (const id of this.alive.keys()) this.drop(id);
    this.seen.clear();
    this.frame.clear();
  }

  destroy() {
    this.clear();
    clearTimeout(this.resizeTimer);
    clearTimeout(this.expiryTimer);
  }

  private handlers(map: GlMap, on: boolean) {
    for (const h of [map.scrollZoom, map.dragPan, map.doubleClickZoom, map.touchZoomRotate, map.keyboard]) {
      if (on) h.enable();
      else h.disable();
    }
    if (on) map.touchZoomRotate.disableRotation();
  }

  private create(id: string, item: Item, v: CommitView) {
    if (!gl) {
      void loadGl().then((g) => g && this.onChange(false));
      return;
    }
    const el = document.createElement("div");
    el.className = "basemap";
    el.dataset.node = id;
    const holder = document.createElement("div");
    holder.className = "basemap-map";
    const chip = document.createElement("div");
    chip.className = "basemap-chip";
    chip.textContent = HINT;
    el.append(holder);
    const cw = Math.max(1, Math.round(item.body.w * v.k));
    const ch = Math.max(1, Math.round(item.body.h * v.k));
    el.style.width = `${cw}px`;
    el.style.height = `${ch}px`;
    el.style.visibility = "hidden";
    this.host.append(el);
    const remembered = this.cameras.recall(id, v.k);
    let start: Partial<ConstructorParameters<Gl["Map"]>[0]> = { center: [0, 0], zoom: 1 };
    if (remembered) start = { center: remembered.center, zoom: remembered.zoom };
    else if (item.camera) start = { bounds: bounds(item.camera), fitBoundsOptions: { padding: pad(cw, ch), maxZoom: 16 } };
    const map = new gl.Map({
      container: holder,
      style: item.style!,
      accessToken: this.token!,
      projection: "mercator",
      attributionControl: false,
      logoPosition: "bottom-left",
      trackResize: false,
      performanceMetricsCollection: false,
      fadeDuration: v.reduced ? 0 : 300,
      respectPrefersReducedMotion: true,
      scrollZoom: false,
      dragPan: false,
      dragRotate: false,
      doubleClickZoom: false,
      touchZoomRotate: false,
      touchPitch: false,
      keyboard: false,
      boxZoom: false,
      pitchWithRotate: false,
      maxPitch: 0,
      ...start,
    });
    map.addControl(new gl.AttributionControl({ compact: false }), "bottom-right");
    const live: Live = { id, el, chip, controls: null, reframe: null, map, ready: false, styled: false, style: item.style!, traffic: item.traffic, cw, ch, k0: v.k, body: item.body, fitted: item.camera && !remembered ? key(item.camera) : "", ease: false, selKey: null, shown: false };
    this.addReframe(live);
    (live.controls ?? el).append(chip);
    map.on("load", () => {
      live.ready = true;
      this.onChange(false);
    });
    map.on("style.load", () => {
      live.styled = true;
      this.applyTraffic(live);
    });
    map.on("move", () => {
      if (!this.quiet && live.shown) this.onChange(true);
    });
    const byPerson = (e: MapEventOf<"dragstart"> | MapEventOf<"zoomstart">) => {
      if (!e.originalEvent) return;
      this.remember(live);
      this.showReframe(live);
    };
    map.on("dragstart", byPerson);
    map.on("zoomstart", byPerson);
    map.on("moveend", () => {
      if (!this.cameras.follows(id)) this.remember(live);
    });
    map.on("error", (e) => console.warn("Mapbox:", scrub(String((e.error as Error | undefined)?.message ?? "error"))));
    this.alive.set(id, live);
  }

  private drop(id: string) {
    if (this.active === id) this.release();
    const live = this.alive.get(id);
    if (!live) return;
    this.alive.delete(id);
    live.map.remove();
    live.el.remove();
    live.controls?.remove();
  }

  private remember(live: Live) {
    const c = live.map.getCenter();
    this.cameras.remember(live.id, { center: [c.lng, c.lat], zoom: live.map.getZoom() }, live.k0);
  }

  private addReframe(live: Live) {
    if (!this.controls) return;
    const box = document.createElement("div");
    box.className = explored ? "map-reframe explored" : "map-reframe";
    box.dataset.node = live.id;
    box.dataset.minK = String(REFRAME_MIN_K);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-reframe-button";
    button.title = "Reencuadrar";
    button.setAttribute("aria-label", "Reencuadrar");
    button.hidden = true;
    button.innerHTML = REFRAME_ICON;
    button.addEventListener("pointerdown", (e) => e.stopPropagation());
    button.addEventListener("click", () => this.refit(live.id));
    box.append(button);
    this.controls.append(box);
    live.controls = box;
    live.reframe = button;
  }

  private showReframe(live: Live) {
    const on = live.shown && !this.cameras.follows(live.id);
    if (live.reframe?.hidden === on) live.reframe.hidden = !on;
  }

  /** Goes back to the fitted view that follows the data. */
  refit(id: string) {
    this.cameras.reframe(id);
    const live = this.alive.get(id);
    if (!live) return;
    live.fitted = "";
    live.ease = true;
    this.showReframe(live);
    this.onChange(false);
  }

  private applyTraffic(live: Live) {
    const map = live.map;
    if (!live.styled) return;
    const has = !!map.getLayer(TRAFFIC);
    if (live.traffic && !has) addTraffic(map);
    else if (!live.traffic && has) {
      map.removeLayer(TRAFFIC);
      if (map.getSource(TRAFFIC)) map.removeSource(TRAFFIC);
    }
  }

  private place(live: Live, item: Item | undefined, v: CommitView) {
    const r = item?.wanted ? v.rectOf(live.id) : null;
    if (!item || !r) {
      this.hide(live);
      return;
    }
    this.syncLayers(live, item);
    live.body = item.body;
    const w = item.body.w * v.k;
    const h = item.body.h * v.k;
    if (Math.abs(w - live.cw) > 0.5 || Math.abs(h - live.ch) > 0.5) this.scheduleResize();
    const dpr = window.devicePixelRatio || 1;
    const x = Math.round((r.x + item.body.x * v.k) * dpr) / dpr;
    const y = Math.round((r.y + item.body.y * v.k) * dpr) / dpr;
    const sx = w / live.cw;
    const sy = h / live.ch;
    const scale = Math.abs(sx - 1) > 1e-3 || Math.abs(sy - 1) > 1e-3 ? ` scale(${sx}, ${sy})` : "";
    live.el.style.transform = `translate(${x}px, ${y}px)${scale}`;
    const hover = v.hovered === live.id && this.active !== live.id;
    live.el.classList.toggle("hover", hover);
    live.controls?.classList.toggle("hover", hover);
    if (live.ready && !live.shown) {
      live.shown = true;
      live.el.style.visibility = "visible";
      this.onChange(false);
    }
    this.showReframe(live);
    if (!live.ready) return;
    if (this.cameras.follows(live.id)) {
      live.selKey = item.selected?.key ?? null;
      if (item.camera) this.follow(live, item.camera, v.reduced);
    } else this.reveal(live, item.selected, v.reduced);
  }

  /** Pans a moved map to a newly selected unit when it is out of view, keeping the zoom. */
  private reveal(live: Live, selected: Item["selected"], reduced: boolean) {
    const k = selected?.key ?? null;
    if (k === live.selKey) return;
    live.selKey = k;
    if (!selected) return;
    const b = live.map.getBounds();
    if (!b) return;
    const center = revealCenter([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], selected.at);
    if (center) live.map.easeTo({ center, duration: reduced ? 0 : FOLLOW_S * 1000 });
  }

  private hide(live: Live) {
    live.controls?.classList.remove("hover");
    if (!live.shown) return;
    live.shown = false;
    live.el.style.visibility = "hidden";
    this.showReframe(live);
  }

  private syncLayers(live: Live, item: Item) {
    if (item.style && item.style !== live.style) {
      live.style = item.style;
      live.styled = false;
      live.map.setStyle(item.style);
    }
    if (item.traffic !== live.traffic) {
      live.traffic = item.traffic;
      this.applyTraffic(live);
    }
  }

  private follow(live: Live, camera: Camera, reduced: boolean) {
    if (key(camera) === live.fitted) return;
    const first = live.fitted === "" && !live.ease;
    live.ease = false;
    live.fitted = key(camera);
    live.map.fitBounds(bounds(camera), { padding: pad(live.cw, live.ch), maxZoom: 16, duration: first || reduced ? 0 : FOLLOW_S * 1000 });
  }

  private scheduleResize() {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => this.resizeAll(), RESIZE_MS);
  }

  /** Sizes each map to its node at the current zoom, keeping what it shows. */
  private resizeAll() {
    const k = this.k;
    this.quiet = true;
    try {
      for (const live of this.alive.values()) {
        const w = Math.max(1, Math.round(live.body.w * k));
        const h = Math.max(1, Math.round(live.body.h * k));
        if (w === live.cw && h === live.ch) continue;
        const zoomed = Math.abs(k - live.k0) > 1e-6;
        const zoom = live.map.getZoom() + Math.log2(k / live.k0);
        live.cw = w;
        live.ch = h;
        live.k0 = k;
        live.el.style.width = `${w}px`;
        live.el.style.height = `${h}px`;
        live.map.resize();
        if (zoomed) live.map.jumpTo({ zoom });
        else live.fitted = "";
        if (live.ready) renderNow(live.map);
      }
    } finally {
      this.quiet = false;
    }
    this.onChange(true);
  }

  private scheduleExpiry(t: number) {
    clearTimeout(this.expiryTimer);
    const left = nextExpiry(new Set(this.alive.keys()), this.seen, t);
    if (left !== null) this.expiryTimer = window.setTimeout(() => this.onChange(false), left * 1000 + 50);
  }
}

const REFRAME_MIN_K = 1 / 1.2;
const REFRAME_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3"/><circle cx="8" cy="8" r="1.6"/></svg>';

const key = (c: Camera) => c.map((x) => x.toFixed(6)).join(",");
const bounds = (c: Camera): LngLatBoundsLike => [[c[0], c[1]], [c[2], c[3]]];
const pad = (w: number, h: number) => Math.max(0, Math.min(16, w / 5, h / 5));

/** Paints the map now, so a resize (which clears the canvas) does not show a blank frame. */
function renderNow(map: GlMap) {
  const internal = map as unknown as { _render?: (t: number) => void };
  try {
    internal._render?.(performance.now());
  } catch {
    map.triggerRepaint();
  }
}

/** The traffic overlay under the first label layer of `map`'s style. */
export function addTraffic(map: GlMap) {
  if (!map.getSource(TRAFFIC)) map.addSource(TRAFFIC, { type: "vector", url: TRAFFIC_SOURCE });
  const before = map.getStyle()?.layers?.find((l) => l.type === "symbol")?.id;
  map.addLayer(
    {
      id: TRAFFIC,
      type: "line",
      source: TRAFFIC,
      "source-layer": "traffic",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["match", ["get", "congestion"], "low", CONGESTION.low, "moderate", CONGESTION.moderate, "heavy", CONGESTION.heavy, "severe", CONGESTION.severe, CONGESTION.low],
        "line-width": ["interpolate", ["linear"], ["zoom"], 8, 0.8, 12, 1.8, 16, 3.6],
        "line-opacity": 0.85,
      },
    },
    before,
  );
}
