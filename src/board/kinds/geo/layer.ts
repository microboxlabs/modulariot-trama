// Map inputs after the first: rows drawn as shapes (geofences, routes) or points, with grouped name pills.
import { cellText, toNumber, type Reading, type Row } from "../../../live/data";
import { categorical } from "../color";
import { font } from "../draw";
import { PathBuilder, svgPath } from "../../svgpath";
import { compareKeys } from "../pin/cluster";
import type { LayerColumns, LayerSpec } from "../map.info";
import { inArea, jsonObject, lineDistance2, mercX, mercY, parseGeometry, simplify, wkbGeometry, type Geo } from "./shape";

/** One map input after the first, as the board hands it to the map. */
export interface LayerFeed {
  source: string;
  reading?: Reading;
  /** The saved default or this session's choice. */
  visible: boolean;
  /** Name when the config has none: the source query's title. */
  name?: string;
}

export interface Item {
  /** Detail and selection key: LAYER_KEY, the source and the id. */
  key: string;
  id: string;
  geo: Geo;
  name: string;
  color: string;
  inner: boolean;
  parent: string | null;
  row: Row;
  /** The cell the geometry came from, to keep `geo` and paths when it did not change. */
  cell: unknown;
  label: { lines: string[]; w: number; h: number } | null;
  /** Path in local units (Mercator minus the bbox corner, times `scale`) per zoom bucket. */
  paths: Map<number, Path2D>;
}

export type Resolved = Required<{ [K in keyof LayerColumns]: string | null }>;

export interface DataLayer {
  source: string;
  spec: LayerSpec;
  index: number;
  kind: "points" | "shapes";
  name: string;
  color: string;
  visible: boolean;
  reading: Reading | undefined;
  cols: Resolved;
  items: Item[];
  byId: Map<string, Item>;
  minZoom: number;
  /** Children per parent id, for inner geofences. */
  inners: Map<string, Item[]>;
  /** Rows whose geometry could not be read. */
  skipped: number;
  groups: { zoom: number; list: Item[][] } | null;
}

export const LAYER_KEY = "\u0001";
export const layerKey = (source: string, id: string) => `${LAYER_KEY}${source}${LAYER_KEY}${id}`;
export function splitKey(key: string): { source: string; id: string } | null {
  if (!key.startsWith(LAYER_KEY)) return null;
  const i = key.indexOf(LAYER_KEY, 1);
  return i < 0 ? null : { source: key.slice(1, i), id: key.slice(i + 1) };
}

/** The platform's place colour, and the first layer's. */
export const PLACE_BLUE = "#1C64F2";
/** Polygons and lines show from this zoom; below it only the names. */
export const SHAPES_MIN_ZOOM = 10;
/** A parent's screen radius, in px, from which its inner geofences show. */
export const OPEN_INNER_PX = 72;
const M_PER_PX_Z0 = 78_271.51696402048;

export const layerColor = (index: number) => (index === 0 ? PLACE_BLUE : categorical(index - 1));
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const NAME = /^(name|nombre|title|titulo|label|etiqueta)$/i;
const tail = (c: string) => c.split(".").at(-1) ?? c;
const find = (cols: string[], re: RegExp) => cols.find((c) => re.test(tail(c))) ?? null;

function sample(r: Reading, col: string): unknown {
  for (const row of r.rows.slice(0, 50)) {
    const v = row[col];
    if (v !== null && v !== undefined && v !== "") return v;
  }
  return undefined;
}

const looksGeometry = (v: unknown) => {
  if (typeof v === "string" && !v.trimStart().startsWith("{")) return !!wkbGeometry(v.trim());
  const o = jsonObject(v);
  return !!o && (o.type === "Feature" || "coordinates" in o);
};

/** The layer's columns: the config's, the rest inferred from the reading. */
const autoKind = (geometry: string | null) => (geometry ? "shapes" : "points");

export function resolveColumns(spec: LayerSpec, r: Reading | undefined): { kind: "points" | "shapes"; cols: Resolved } {
  const cols = r?.columns ?? [];
  const c = spec.columns;
  const geometry =
    c.geometry ??
    (spec.kind === "points" ? null : (cols.find((x) => /(geometry|geojson|geom|wkb|shape)$/i.test(tail(x)) && r && looksGeometry(sample(r, x))) ?? cols.find((x) => r && looksGeometry(sample(r, x))) ?? null));
  const prefix = geometry?.includes(".") ? geometry.slice(0, geometry.lastIndexOf(".")) : null;
  const properties = c.properties ?? (prefix && cols.includes(`${prefix}.properties`) ? `${prefix}.properties` : null);
  const lat = c.lat ?? find(cols, /^(lat|latitude|latitud)$/i);
  const lon = c.lon ?? find(cols, /^(lon|lng|longitude|longitud)$/i);
  const kind = spec.kind === "auto" ? autoKind(geometry) : spec.kind;
  return {
    kind,
    cols: {
      geometry,
      properties,
      lat,
      lon,
      key: c.key ?? (cols.includes("id") ? "id" : find(cols, /^(id|codigo|code|external_?code)$/i)),
      label: c.label ?? find(cols, NAME),
      color: c.color ?? (cols.includes("color") ? "color" : null),
      kind: c.kind ?? (cols.includes("kind") ? "kind" : null),
      parent: c.parent ?? find(cols, /^(parent_?id|parent)$/i),
    },
  };
}

/** The column the layer needs and the reading lacks, if any. */
export function missingOf(l: Pick<DataLayer, "kind" | "cols" | "reading">): string | null {
  if (!l.reading) return null;
  if (l.kind === "shapes") {
    const g = l.cols.geometry;
    if (!g) return "geometría";
    return l.reading.columns.includes(g) ? null : g;
  }
  for (const c of [l.cols.lat, l.cols.lon]) if (!c || !l.reading.columns.includes(c)) return c ?? (l.cols.lat ? "longitud" : "latitud");
  return null;
}

const sameCell = (a: unknown, b: unknown) => a === b || (Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1]);

function geoOf(l: DataLayer, row: Row, cell: unknown): Geo | null {
  const c = l.cols;
  if (l.kind === "shapes") return parseGeometry(cell, c.properties ? row[c.properties] : undefined);
  const lon = toNumber(row[c.lon!]);
  const lat = toNumber(row[c.lat!]);
  if (lon === null || lat === null || Math.abs(lat) > 85 || Math.abs(lon) > 180) return null;
  return parseGeometry({ type: "Point", coordinates: [lon, lat] });
}

function itemOf(l: DataLayer, row: Row, i: number, prev: Map<string, Item> | undefined): Item | null {
  const c = l.cols;
  const id = c.key ? cellText(row[c.key]) || String(i) : String(i);
  let cell: unknown;
  if (l.kind === "shapes") cell = row[c.geometry!];
  else cell = [row[c.lon!], row[c.lat!]];
  const old = prev?.get(id);
  const geo = old && sameCell(old.cell, cell) ? old.geo : geoOf(l, row, cell);
  if (!geo) return null;
  const tone = c.color ? cellText(row[c.color]).trim() : "";
  const kindText = c.kind ? cellText(row[c.kind]).toLowerCase() : "";
  const parent = c.parent ? cellText(row[c.parent]) || null : null;
  const name = (c.label ? cellText(row[c.label]).trim() : "") || id;
  const same = old?.geo === geo && old.name === name;
  return {
    key: layerKey(l.source, id),
    id,
    geo,
    name,
    color: HEX_COLOR.test(tone) ? tone : l.color,
    inner: kindText === "inner_geofence" || (kindText === "" && !!parent),
    parent,
    row,
    cell,
    label: same ? old.label : null,
    paths: same ? old.paths : new Map(),
  };
}

/** Builds or refreshes a layer from its config and feed; items whose geometry did not change keep their paths. */
export function syncLayer(prev: DataLayer | undefined, spec: LayerSpec, feed: LayerFeed, index: number): DataLayer {
  const { kind, cols } = resolveColumns(spec, feed.reading);
  const color = spec.color ?? layerColor(index);
  const name = spec.name || feed.name || (kind === "shapes" ? "Formas" : "Puntos");
  const sameShape = prev && prev.reading === feed.reading && prev.spec === spec && prev.index === index && prev.name === name;
  if (sameShape) {
    prev.visible = feed.visible;
    return prev;
  }
  const l: DataLayer = {
    source: feed.source,
    spec,
    index,
    kind,
    name,
    color,
    visible: feed.visible,
    reading: feed.reading,
    cols,
    items: [],
    byId: new Map(),
    minZoom: spec.minZoom ?? (kind === "shapes" ? SHAPES_MIN_ZOOM : 0),
    inners: new Map(),
    skipped: 0,
    groups: null,
  };
  if (!feed.reading || missingOf(l)) return l;
  const old = prev?.byId;
  feed.reading.rows.forEach((row, i) => {
    const it = itemOf(l, row, i, old);
    if (!it || l.byId.has(it.id)) {
      l.skipped += it ? 0 : 1;
      return;
    }
    l.items.push(it);
    l.byId.set(it.id, it);
  });
  for (const it of l.items) {
    if (!it.inner || !it.parent || !l.byId.has(it.parent)) continue;
    const list = l.inners.get(it.parent) ?? [];
    list.push(it);
    l.inners.set(it.parent, list);
  }
  return l;
}

/** Mercator to frame units: x' = a x + c y + e, y' = b x + d y + f. */
export type Affine = [number, number, number, number, number, number];

export interface MapView {
  m: Affine;
  /** Inverse, frame units to Mercator. */
  inv: Affine;
  /** Web Mercator zoom (512 px tiles) on screen. */
  zoom: number;
  /** Screen px per frame unit is 1 / px. */
  px: number;
  /** Mercator extent of the drawn box: x0, y0, x1, y1. */
  view: [number, number, number, number];
  dark: boolean;
}

export function invert(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export const apply = (m: Affine, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** The affine map from Mercator to frame units, from three points projected with `project` around Mercator (cx, cy). */
export function affineOf(project: (ll: [number, number]) => [number, number] | null, cx: number, cy: number): Affine | null {
  const d = 1e-3;
  const ll = (x: number, y: number): [number, number] => [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
  const y0 = Math.min(0.99, Math.max(0.01, cy));
  const p0 = project(ll(cx, y0));
  const p1 = project(ll(cx + d, y0));
  const p2 = project(ll(cx, y0 + d));
  if (!p0 || !p1 || !p2) return null;
  const a = (p1[0] - p0[0]) / d, b = (p1[1] - p0[1]) / d;
  const c = (p2[0] - p0[0]) / d, dd = (p2[1] - p0[1]) / d;
  const m: Affine = [a, b, c, dd, p0[0] - a * cx - c * y0, p0[1] - b * cx - dd * y0];
  return m.every(Number.isFinite) && Math.abs(a * dd - b * c) > 0 ? m : null;
}

export function viewOf(m: Affine, box: { x: number; y: number; w: number; h: number }, px: number, dark: boolean): MapView {
  const inv = invert(m);
  const corners = [apply(inv, box.x, box.y), apply(inv, box.x + box.w, box.y), apply(inv, box.x, box.y + box.h), apply(inv, box.x + box.w, box.y + box.h)];
  const xs = corners.map((p) => p[0]);
  const ys = corners.map((p) => p[1]);
  const scale = Math.hypot(m[0], m[1]) / px;
  return { m, inv, zoom: Math.log2(scale / 512), px, view: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], dark };
}

const zoomForPx = (radiusM: number, lat: number, px: number) =>
  radiusM <= 0 ? 22 : Math.log2((px * M_PER_PX_Z0 * Math.max(0.05, Math.cos((lat * Math.PI) / 180))) / radiusM);

/** Zoom from which a parent's inner geofences show: its radius reaches OPEN_INNER_PX on screen. */
export const openZoom = (parent: Item) => zoomForPx(parent.geo.radiusM || 250, parent.geo.anchor[1], OPEN_INNER_PX);

/** Whether an item draws at `zoom`: inner geofences only once their parent is open. */
export function shown(l: DataLayer, it: Item, zoom: number): boolean {
  if (!it.inner || !it.parent) return true;
  const p = l.byId.get(it.parent);
  return !p || zoom >= openZoom(p);
}

const CHIP_H = 24;
const PAD_L = 4;
const ICON = 16;
const GAP = 4;
const PAD_R = 8;
export const MAX_TEXT = 168;
const LINE_H = 15;
const PAD_V = 4;
/** Air around each pill: pills closer than this on screen group. */
const MARGIN = 24;

export const nameFont = (inner: boolean) => font(inner ? 12 : 13, 400);
const GROUP_FONT = font(12, 500);

/** The name in lines of at most MAX_TEXT px, by words. */
export function wrapName(measure: (t: string) => number, name: string): string[] {
  const words = name.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && measure(next) > MAX_TEXT) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines.slice(0, 4) : [name];
}

/** A pill's size in screen px. */
export function labelOf(ctx: CanvasRenderingContext2D, it: Item): { lines: string[]; w: number; h: number } {
  if (it.label) return it.label;
  ctx.font = nameFont(it.inner);
  const lines = wrapName((t) => ctx.measureText(t).width, it.name);
  const tw = Math.max(...lines.map((t) => ctx.measureText(t).width));
  it.label = { lines, w: Math.ceil(PAD_L + ICON + GAP + tw + PAD_R), h: lines.length > 1 ? lines.length * LINE_H + PAD_V * 2 : CHIP_H };
  return it.label;
}

/** Vertical offset of a pill's centre from its anchor: above for parents, on it for inner ones. */
const dyOf = (it: Item, h: number) => (it.inner ? 0 : -18 - (h - CHIP_H) / 2);

const priority = (it: Item) => (it.inner ? 0 : 1e9) + it.geo.radiusM;

type Size = (it: Item) => { w: number; h: number };

type Group = { x0: number; y0: number; x1: number; y1: number; cx: number; cy: number; members: Item[] };
type GroupBox = Omit<Group, "members">;
const GROUP_CELL = 256;

function groupCells(g: Pick<Group, "x0" | "y0" | "x1" | "y1">): string[] {
  const out: string[] = [];
  for (let gx = Math.floor(g.x0 / GROUP_CELL); gx <= Math.floor(g.x1 / GROUP_CELL); gx++) {
    for (let gy = Math.floor(g.y0 / GROUP_CELL); gy <= Math.floor(g.y1 / GROUP_CELL); gy++) out.push(`${gx}:${gy}`);
  }
  return out;
}

/** The group overlapping `r` whose anchor is closest to its anchor. */
function nearestGroup(grid: Map<string, Group[]>, r: GroupBox): Group | null {
  let best: Group | null = null;
  let bd = Infinity;
  const seen = new Set<Group>();
  for (const id of groupCells(r)) {
    for (const g of grid.get(id) ?? []) {
      if (seen.has(g)) continue;
      seen.add(g);
      if (!(g.x0 < r.x1 && r.x0 < g.x1 && g.y0 < r.y1 && r.y0 < g.y1)) continue;
      const d = Math.hypot(g.cx - r.cx, g.cy - r.cy);
      if (d < bd) {
        bd = d;
        best = g;
      }
    }
  }
  return best;
}

/**
 * Pills that would overlap at `zoom`, grouped: each item, highest priority first, joins the group whose
 * leader's pill (plus MARGIN) it touches, the nearest when several; a group's area never grows.
 */
export function groupOverlaps(items: Item[], zoom: number, size: Size): Item[][] {
  const world = 512 * 2 ** zoom;
  const order = [...items].sort((a, b) => priority(b) - priority(a) || compareKeys(a.id, b.id));
  const groups: Group[] = [];
  const grid = new Map<string, Group[]>();
  for (const it of order) {
    const x = mercX(it.geo.anchor[0]) * world;
    const y = mercY(it.geo.anchor[1]) * world;
    const { w, h } = size(it);
    const cy = y + dyOf(it, h);
    const r = { x0: x - w / 2 - MARGIN / 2, x1: x + w / 2 + MARGIN / 2, y0: cy - h / 2 - MARGIN / 2, y1: cy + h / 2 + MARGIN / 2, cx: x, cy: y };
    const best = nearestGroup(grid, r);
    if (best) {
      best.members.push(it);
      continue;
    }
    const g = { ...r, members: [it] };
    groups.push(g);
    for (const id of groupCells(g)) {
      const list = grid.get(id);
      if (list) list.push(g);
      else grid.set(id, [g]);
    }
  }
  return groups.map((g) => g.members);
}

/** Groups with inner geofences kept apart: closed parents stand for their children; an open parent gives way to them. */
export function groupLabels(l: DataLayer, zoom: number, size: Size): Item[][] {
  const loose: Item[] = [];
  const open: Item[][] = [];
  for (const it of l.items) {
    if (it.inner && it.parent && l.byId.has(it.parent)) continue;
    const kids = l.inners.get(it.id);
    if (kids && zoom >= openZoom(it)) open.push(...groupOverlaps(kids, zoom, size));
    else loose.push(it);
  }
  return [...groupOverlaps(loose, zoom, size), ...open];
}

/** First zoom, in quarter steps up to 20, at which a group's members no longer all share one pill. */
export function zoomToSplit(members: Item[], zoom: number, size: Size): number {
  for (let z = zoom + 0.25; z < 20; z += 0.25) if (groupOverlaps(members, z, size).length > 1) return z;
  return 20;
}

/** "3 geocercas · 2 trayectos". */
export function groupText(members: Item[]): string {
  let areas = 0, lines = 0, points = 0;
  for (const it of members) {
    if (it.geo.kind === "line") lines++;
    else if (it.geo.kind === "point") points++;
    else areas++;
  }
  const part = (n: number, one: string, many: string) => {
    if (!n) return "";
    return `${n} ${n === 1 ? one : many}`;
  };
  return [part(areas, "geocerca", "geocercas"), part(lines, "trayecto", "trayectos"), part(points, "lugar", "lugares")].filter(Boolean).join(" · ");
}

export const kindLabel = (it: Item) => {
  if (it.geo.kind === "line") return "Trayecto";
  if (it.geo.kind === "point") return "Lugar";
  if (it.inner) return "Geocerca interior";
  return it.geo.circle ? "Geocerca circular" : "Geocerca";
};

const ICONS = new Map<string, Path2D>();
const ICON_PATHS = {
  area: "M3 5.2L8 2.5l5 2.7v5.6L8 13.5l-5-2.7z",
  circle: "M8 3a5 5 0 1 0 0 10a5 5 0 0 0 0-10z",
  line: "M2.8 12.2c3.2 0 2.4-3.4 5.2-3.4s2-4.6 5.2-4.6M2.8 12.2h.01M13.2 4.2h.01",
  point: "M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14zM8 8a1.5 1.5 0 1 0 0-3a1.5 1.5 0 0 0 0 3z",
};
function icon(name: keyof typeof ICON_PATHS): Path2D | null {
  if (typeof Path2D === "undefined") return null;
  let p = ICONS.get(name);
  if (!p) {
    p = svgPath(ICON_PATHS[name])!;
    ICONS.set(name, p);
  }
  return p;
}
function iconOf(it: Item): keyof typeof ICON_PATHS {
  if (it.geo.kind === "line") return "line";
  if (it.geo.kind === "point") return "point";
  return it.geo.circle ? "circle" : "area";
}

const PILL = {
  day: { text: "#111827", fill: "#ffffff", border: "#E5E7EB" },
  night: { text: "#F9FAFB", fill: "#1F2937", border: "#374151" },
  hot: { text: "#FFFFFF", fill: PLACE_BLUE, border: "#FFFFFF" },
};

export interface Pill {
  x: number;
  y: number;
  w: number;
  h: number;
  members: Item[];
  layer: DataLayer;
}

function drawIcon(ctx: CanvasRenderingContext2D, name: keyof typeof ICON_PATHS, x: number, y: number, s: number, color: string) {
  const p = icon(name);
  if (!p) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s / 16, s / 16);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke(p);
  ctx.restore();
}

function pillPalette(hot: boolean, dark: boolean) {
  if (hot) return PILL.hot;
  return dark ? PILL.night : PILL.day;
}

/** A pill's size and lines; sets the font they are measured in. */
function pillText(ctx: CanvasRenderingContext2D, g: Item[]): { w: number; h: number; lines: string[] } {
  const lead = g[0];
  if (g.length === 1) {
    const { w, h, lines } = labelOf(ctx, lead);
    ctx.font = nameFont(lead.inner);
    return { w, h, lines };
  }
  ctx.font = GROUP_FONT;
  const text = groupText(g);
  return { w: Math.ceil(PAD_L + ICON + GAP + ctx.measureText(text).width + PAD_R), h: CHIP_H, lines: [text] };
}

/** One pill at its anchor (x, y) in frame units; returns its box. */
function drawPill(ctx: CanvasRenderingContext2D, g: Item[], x: number, y: number, v: MapView, hot: boolean): { x: number; y: number; w: number; h: number } {
  const px = v.px;
  const lead = g[0];
  const pal = pillPalette(hot, v.dark);
  const k = hot ? 1.15 : 1;
  const { w, h, lines } = pillText(ctx, g);
  const s = px * k;
  const W = w * s, H = h * s;
  const cx = x, cy = y + dyOf(lead, h) * px;
  const bx = cx - W / 2, by = cy - H / 2;
  ctx.beginPath();
  ctx.roundRect(bx, by, W, H, (Math.min(h, CHIP_H) / 2) * s);
  ctx.fillStyle = pal.fill;
  ctx.fill();
  ctx.lineWidth = (hot ? 2 : 1) * px;
  ctx.strokeStyle = pal.border;
  ctx.stroke();
  const tint = g.length === 1 ? lead.color : PLACE_BLUE;
  drawIcon(ctx, g.length === 1 ? iconOf(lead) : "area", bx + PAD_L * s, cy - (ICON / 2) * s, ICON * s, hot ? pal.text : tint);
  ctx.save();
  ctx.scale(s, s);
  ctx.fillStyle = pal.text;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const tx = (bx + (PAD_L + ICON + GAP) * s) / s;
  const row = lines.length > 1 ? LINE_H : h;
  const top = lines.length > 1 ? PAD_V : 0;
  lines.forEach((t, i) => ctx.fillText(t, tx, (by + (top + i * row + row / 2 + 0.5) * s) / s));
  ctx.restore();
  return { x: bx, y: by, w: W, h: H };
}

const BUCKETS = 21;

/** The item's path at zoom bucket `z`, simplified to half a pixel and in local units. */
function pathOf(it: Item, z: number): { path: Path2D; scale: number } | null {
  if (typeof Path2D === "undefined") return null;
  const [x0, y0, x1, y1] = it.geo.bbox;
  const scale = 1 / Math.max(x1 - x0, y1 - y0, 1e-12);
  let path = it.paths.get(z);
  if (!path) {
    path = buildPath(it, z, scale);
    if (it.paths.size >= 3) it.paths.delete(it.paths.keys().next().value!);
    it.paths.set(z, path);
  }
  return { path, scale };
}

function buildPath(it: Item, z: number, scale: number): Path2D {
  const [x0, y0] = it.geo.bbox;
  const tol = (0.5 / (512 * 2 ** z)) * scale;
  const path = new PathBuilder();
  for (const part of it.geo.parts) {
    const local = new Float64Array(part.length);
    for (let i = 0; i < part.length; i += 2) {
      local[i] = (part[i] - x0) * scale;
      local[i + 1] = (part[i + 1] - y0) * scale;
    }
    const s = z >= BUCKETS - 1 ? local : simplify(local, tol, it.geo.kind === "area");
    path.moveTo(s[0], s[1]);
    for (let i = 2; i < s.length; i += 2) path.lineTo(s[i], s[i + 1]);
    if (it.geo.kind === "area") path.closePath();
  }
  return path.build()!;
}

const visibleIn = (it: Item, v: MapView, pad: number) => {
  const [x0, y0, x1, y1] = it.geo.bbox;
  return x1 >= v.view[0] - pad && x0 <= v.view[2] + pad && y1 >= v.view[1] - pad && y0 <= v.view[3] + pad;
};

const withAlpha = (hex: string, a: number) => {
  const h = hex.length === 4 ? hex.replace(/^#(.)(.)(.)$/, "#$1$1$2$2$3$3") : hex;
  const n = Number.parseInt(h.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

function areaAlpha(on: boolean, inner: boolean): number {
  if (on) return 0.5;
  return inner ? 0.38 : 0.22;
}

function drawPath(ctx: CanvasRenderingContext2D, it: Item, p: { path: Path2D; scale: number }, v: MapView, s: number, on: boolean) {
  const [x0, y0] = it.geo.bbox;
  const k = 1 / p.scale;
  ctx.save();
  ctx.transform(v.m[0] * k, v.m[1] * k, v.m[2] * k, v.m[3] * k, v.m[0] * x0 + v.m[2] * y0 + v.m[4], v.m[1] * x0 + v.m[3] * y0 + v.m[5]);
  const unit = v.px / (s * k);
  if (it.geo.kind === "area") {
    ctx.fillStyle = withAlpha(it.color, areaAlpha(on, it.inner));
    ctx.fill(p.path, "evenodd");
    ctx.lineWidth = (on ? 3.5 : 1.5) * unit;
    ctx.strokeStyle = it.color;
  } else {
    ctx.lineWidth = (on ? 4 : 2.5) * unit;
    ctx.strokeStyle = withAlpha(it.color, on ? 1 : 0.8);
  }
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke(p.path);
  ctx.restore();
}

function drawPoint(ctx: CanvasRenderingContext2D, it: Item, v: MapView, on: boolean) {
  const [x, y] = apply(v.m, it.geo.parts[0][0], it.geo.parts[0][1]);
  const r = (on ? 6 : 4.5) * v.px;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = it.color;
  ctx.fill();
  ctx.lineWidth = 1.5 * v.px;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
}

/** Polygons, lines and points of one layer; `hot` is the hovered or selected key. Returns how many were drawn. */
export function drawShapes(ctx: CanvasRenderingContext2D, l: DataLayer, v: MapView, hot: ReadonlySet<string>): number {
  if (!l.visible || v.zoom < l.minZoom) return 0;
  const z = Math.max(0, Math.min(BUCKETS - 1, Math.floor(v.zoom)));
  const s = Math.hypot(v.m[0], v.m[1]);
  let n = 0;
  const points: Item[] = [];
  for (const it of l.items) {
    if (!visibleIn(it, v, 0) || !shown(l, it, v.zoom)) continue;
    if (it.geo.kind === "point") {
      points.push(it);
      continue;
    }
    const p = pathOf(it, z);
    if (!p) continue;
    drawPath(ctx, it, p, v, s, hot.has(it.key));
    n++;
  }
  for (const it of points) {
    drawPoint(ctx, it, v, hot.has(it.key));
    n++;
  }
  return n;
}

/** Name pills of one layer, grouped where they would overlap; returns the pills drawn, for hit tests. */
export function drawLabels(ctx: CanvasRenderingContext2D, l: DataLayer, v: MapView, hot: ReadonlySet<string>): Pill[] {
  if (!l.visible || !l.items.length) return [];
  const size: Size = (it) => labelOf(ctx, it);
  const zk = Math.round(v.zoom * 1000) / 1000;
  if (l.groups?.zoom !== zk) l.groups = { zoom: zk, list: groupLabels(l, zk, size) };
  const out: Pill[] = [];
  const hotOnes: { g: Item[]; x: number; y: number }[] = [];
  const margin = 200 * v.px;
  const [vx0, vy0, vx1, vy1] = [apply(v.m, v.view[0], v.view[1]), apply(v.m, v.view[2], v.view[3])].flat();
  const [lx, hx] = [Math.min(vx0, vx1) - margin, Math.max(vx0, vx1) + margin];
  const [ly, hy] = [Math.min(vy0, vy1) - margin, Math.max(vy0, vy1) + margin];
  for (const g of l.groups.list) {
    const lead = g[0];
    const [x, y] = apply(v.m, mercX(lead.geo.anchor[0]), mercY(lead.geo.anchor[1]));
    if (x < lx || x > hx || y < ly || y > hy) continue;
    if (g.some((it) => hot.has(it.key))) {
      hotOnes.push({ g, x, y });
      continue;
    }
    out.push({ ...drawPill(ctx, g, x, y, v, false), members: g, layer: l });
  }
  for (const { g, x, y } of hotOnes) out.push({ ...drawPill(ctx, g, x, y, v, g.length === 1), members: g, layer: l });
  return out;
}

function hitsShape(it: Item, mx: number, my: number, tol: number): boolean {
  if (it.geo.kind === "area") return inArea(it.geo, mx, my);
  if (it.geo.kind === "line") return lineDistance2(it.geo, mx, my) <= tol * tol;
  return (it.geo.parts[0][0] - mx) ** 2 + (it.geo.parts[0][1] - my) ** 2 <= tol * tol;
}

/** The smallest shape of one layer under map point (mx, my). */
function layerShapeAt(l: DataLayer, zoom: number, mx: number, my: number, tol: number): Item | null {
  let best: Item | null = null;
  let bestArea = Infinity;
  for (const it of l.items) {
    const [x0, y0, x1, y1] = it.geo.bbox;
    if (mx < x0 - tol || mx > x1 + tol || my < y0 - tol || my > y1 + tol || !shown(l, it, zoom)) continue;
    if (!hitsShape(it, mx, my, tol)) continue;
    const area = it.geo.kind === "area" ? (x1 - x0) * (y1 - y0) : 0;
    if (area < bestArea) {
      bestArea = area;
      best = it;
    }
  }
  return best;
}

/** The topmost shape under frame point (x, y): areas by containment, smallest first; lines and points within 6 px. */
export function shapeAt(layers: DataLayer[], v: MapView, x: number, y: number): Item | null {
  const [mx, my] = apply(v.inv, x, y);
  const tol = (6 * v.px) / Math.hypot(v.m[0], v.m[1]);
  for (let li = layers.length - 1; li >= 0; li--) {
    const l = layers[li];
    if (!l.visible || (v.zoom < l.minZoom && l.kind === "shapes")) continue;
    const best = layerShapeAt(l, v.zoom, mx, my, tol);
    if (best) return best;
  }
  return null;
}

export const pillAt = (pills: Pill[], x: number, y: number) => pills.findLast((p) => x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) ?? null;

/** Mercator bbox of several items, as west, south, east and north in degrees, padded by a fifth. */
export function boundsOfItems(items: Item[]): [number, number, number, number] | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of items) {
    x0 = Math.min(x0, it.geo.bbox[0]);
    y0 = Math.min(y0, it.geo.bbox[1]);
    x1 = Math.max(x1, it.geo.bbox[2]);
    y1 = Math.max(y1, it.geo.bbox[3]);
  }
  if (!Number.isFinite(x0)) return null;
  const pad = Math.max((x1 - x0) * 0.2, (y1 - y0) * 0.2, 2e-6);
  const lon = (x: number) => x * 360 - 180;
  const lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return [lon(x0 - pad), lat(y1 + pad), lon(x1 + pad), lat(y0 - pad)];
}

/** Box around the members' anchors that shows them at `zoom` in a `w` x `h` px view. */
export function boxAtZoom(members: Item[], zoom: number, w: number, h: number): [number, number, number, number] {
  const xs = members.map((it) => mercX(it.geo.anchor[0]));
  const ys = members.map((it) => mercY(it.geo.anchor[1]));
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const world = 512 * 2 ** zoom;
  const hw = w / 2 / world, hh = h / 2 / world;
  const lon = (x: number) => x * 360 - 180;
  const lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return [lon(cx - hw), lat(cy + hh), lon(cx + hw), lat(cy - hh)];
}
