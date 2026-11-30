import { easeCubicInOut } from "d3-ease";
import { geoDistance, geoGraticule, geoInterpolate, geoMercator, geoPath, type GeoProjection } from "d3-geo";
import type { MultiPoint } from "geojson";
import { cellText, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import type { Atlas } from "./atlas";
import { notifyKindsChanged } from "./index";
import { actionItems } from "./actions";
import { cellCols, cellRow, type CellCol } from "./cells";
import { KeyColors, SEVERITY, STATE_LABEL, sequential, stateColor, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, font, haloText, message, noise, sampleReading, tooltip, type Tip, missingMessage } from "./draw";
import { full, num, withUnit } from "./format";
import { defaultLayer, info, type MapSpec } from "./map.info";
import {
  affineOf,
  apply,
  boundsOfItems,
  boxAtZoom,
  drawLabels as drawLayerLabels,
  drawShapes,
  kindLabel,
  pillAt,
  shapeAt,
  splitKey,
  syncLayer,
  viewOf,
  zoomToSplit,
  type DataLayer,
  type Item,
  type LayerFeed,
  type MapView,
  type Pill,
} from "./geo/layer";
import { mercX, mercY } from "./geo/shape";
import { detail, Glide, progress, type Detail } from "./marks";
import { decimalsIn, flagHolds, givesStates, keyText, missingColumn, stateOfRow, ENGINE_OFF, LOST_SIGNAL } from "./rows";
import { fieldRow, isEmpty, sinceText } from "./fields";
import { badgeOf, clusterLook, drawBadge, drawCount, drawDrop, drawPinLabel, onDrop, pinAngle, pinLook } from "./pin/pin";
import { CLUSTER_BADGE, clusterHeight, compareKeys, separate } from "./pin/cluster";
import type { DetailCard, DetailRow, Frame, LiveKind, NodeAction, SearchHit, Underlay } from "./types";

type LonLat = [number, number];
type Project = (ll: LonLat) => [number, number] | null;
type Tiles = Extract<Underlay, { kind: "tiles" }>;

interface Ent {
  key: string;
  pos: LonLat;
  /** Positions the mark passes through since `movedAt`, ending at `pos`. */
  path: LonLat[];
  movedAt: number;
  /** Earlier positions, oldest first, without `pos`. */
  trail: LonLat[];
  state: State | null;
  stateText: string;
  stateAt: number;
  value: number | null;
  heading: number | null;
  t: number | null;
  bornAt: number;
  goneAt: number | null;
  /** The unit's latest row, for its detail card. */
  row: Row;
  /** Drawn inside a cluster bubble at near zoom, and since when. */
  clustered: boolean;
  clusteredAt: number;
  /** What the ModularIoT pin shows; null with other markers. */
  pin: Pin | null;
}

interface Pin {
  speed: number | null;
  condition: number | null;
  lost: boolean;
  off: boolean;
  /** Text beside the pin while it is grey. */
  label: string | null;
  /** When the lost signal started. */
  since: number | null;
}

type Camera = [number, number, number, number];

/** What the camera centres on instead of every unit: the selected unit, or the area a cluster's units span, which follows them. */
type Focus = { kind: "unit"; key: string } | { kind: "box"; box: Camera; keys: string[] };

interface Drawn {
  key: string;
  x: number;
  y: number;
  /** A pin's screen angle and height, for hit testing on its drop. */
  a?: number;
  h?: number;
}

interface Bubble {
  x: number;
  y: number;
  r: number;
  /** Worst state first. */
  keys: string[];
}

export interface MapModel {
  ents: Map<string, Ent>;
  lon: Glide;
  lat: Glide;
  /** Rows with a position, before the cap. */
  total: number;
  skipped: number;
  decimals: number;
  range: [number, number] | null;
  /** Marks drawn on their own in the last frame, for hit testing. */
  drawn: Drawn[];
  /** Cluster bubbles drawn at near zoom in the last frame. */
  bubbles: Bubble[];
  missing: string | null;
  /** Where the "no token" hint was drawn in the last frame. */
  hint: Box | null;
  /** Unit whose detail card is open. */
  sel: string | null;
  focus: Focus | null;
  /** Latitude span that shows every unit, for the focus zoom. */
  span: number;
  cols: CellCol[];
  /** Colour per distinct value of each toned column, kept across readings. */
  tones: Map<string, KeyColors>;
  /** Inputs after the first, in the spec's order. */
  layers: DataLayer[];
  /** Name pills drawn in the last frame. */
  pills: Pill[];
  /** The projection of the last frame, for layer hit tests. */
  geo: MapView | null;
  /** Layer item or pill under the pointer. */
  hot: string | null;
}

export const MAX_UNITS = 3000;
const MOVE_S = 1.6;
const ENTER_S = 0.8;
const EXIT_S = 0.8;
const PULSE_S = 1.4;
/** Smallest span shown, in degrees of latitude (about 2 km). */
const MIN_SPAN = 0.02;
/** Data spans of at least this many degrees show country outlines. */
const OUTLINE_SPAN = 2;
/** Latitude span the camera shows around a selected unit, about 6 km. */
const FOCUS_SPAN = 0.06;

let atlas: Atlas | null = null;
let atlasLoad: Promise<void> | null = null;

function loadAtlas() {
  atlasLoad ??= import("./atlas").then(
    (m) => {
      atlas = m.atlas;
      notifyKindsChanged();
    },
    (e: unknown) => console.warn("map atlas:", e),
  );
}

function empty(missing: string | null, layers: DataLayer[] = []): MapModel {
  return { ents: new Map(), lon: new Glide(-1, 1), lat: new Glide(-1, 1), total: 0, skipped: 0, decimals: 0, range: null, drawn: [], bubbles: [], missing, hint: null, sel: null, focus: null, span: 1, cols: [], tones: new Map(), layers, pills: [], geo: null, hot: null };
}

const liveUnits = (m: MapModel) => [...m.ents.values()].some((e) => e.goneAt === null);
const layerItems = (m: MapModel) => m.layers.some((l) => l.visible && l.items.length > 0);

/** Item `key` of a data layer, with its layer. */
function layerItem(m: MapModel, key: string): { l: DataLayer; it: Item } | null {
  const k = splitKey(key);
  const l = k ? m.layers.find((x) => x.source === k.source) : undefined;
  const it = l?.byId.get(k!.id);
  return l && it ? { l, it } : null;
}

interface Fix {
  key: string;
  pos: LonLat;
  t: number | null;
  row: Row;
}

function fixOf(row: Row, s: MapSpec): Fix | null {
  const lat = toNumber(row[s.lat]);
  const lon = toNumber(row[s.lon]);
  if (lat === null || lon === null || Math.abs(lat) > 85 || Math.abs(lon) > 180) return null;
  return { key: keyText(row[s.key]), pos: [lon, lat], t: s.time ? toTime(row[s.time]) : null, row };
}

/** Fixes per unit, oldest first; rows without time keep their order. */
function fixesByKey(rows: readonly Row[], s: MapSpec): { byKey: Map<string, Fix[]>; skipped: number } {
  const byKey = new Map<string, Fix[]>();
  let skipped = 0;
  for (const row of rows) {
    const f = fixOf(row, s);
    if (!f) {
      skipped++;
      continue;
    }
    const list = byKey.get(f.key);
    if (list) list.push(f);
    else byKey.set(f.key, [f]);
  }
  if (s.time) for (const list of byKey.values()) list.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  return { byKey, skipped };
}

const same = (a: LonLat, b: LonLat) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;

/** Where a unit's mark is at `t`, along the path of its last move. */
function posAt(e: Ent, t: number, reduced: boolean): LonLat {
  if (reduced || e.path.length < 2) return e.pos;
  const k = (t - e.movedAt) / MOVE_S;
  if (k >= 1) return e.pos;
  if (k <= 0) return e.path[0];
  const steps = e.path.length - 1;
  const at = easeCubicInOut(k) * steps;
  const i = Math.min(steps - 1, Math.floor(at));
  return geoInterpolate(e.path[i], e.path[i + 1])(at - i);
}

const stateOf = stateOfRow;

function moveEnt(e: Ent, fixes: Fix[], trail: number, t: number, animate: boolean) {
  const newer = fixes.filter((f) => e.t === null || f.t === null || f.t > e.t);
  const next = fixes.at(-1)!.pos;
  if (same(next, e.pos) && newer.length <= 1) return;
  const from = posAt(e, t, false);
  const via = newer.slice(0, -1).map((f) => f.pos).slice(-8);
  e.trail = [...e.trail, e.pos, ...via].slice(-trail);
  e.path = animate ? [from, ...via, next] : [next];
  e.pos = next;
  e.movedAt = t;
}

function headingOf(e: Ent, row: Row, s: MapSpec): number | null {
  if (s.heading) return toNumber(row[s.heading]);
  const last = e.trail.at(-1);
  if (!last || geoDistance(last, e.pos) < 1e-7) return e.heading;
  const [x0, y0] = last;
  const [x1, y1] = e.pos;
  const dx = (x1 - x0) * Math.cos((((y0 + y1) / 2) * Math.PI) / 180);
  return ((Math.atan2(dx, y1 - y0) * 180) / Math.PI + 360) % 360;
}

function updateEnt(old: Ent | undefined, fixes: Fix[], s: MapSpec, t: number, animate: boolean): Ent {
  const last = fixes.at(-1)!;
  const e: Ent = old ?? {
    key: last.key,
    pos: last.pos,
    path: [last.pos],
    movedAt: -Infinity,
    trail: fixes.slice(0, -1).map((f) => f.pos).slice(-s.trail),
    state: null,
    stateText: "",
    stateAt: -Infinity,
    value: null,
    heading: null,
    t: null,
    bornAt: animate ? t : -Infinity,
    goneAt: null,
    row: last.row,
    clustered: false,
    clusteredAt: -Infinity,
    pin: null,
  };
  if (old) {
    moveEnt(e, fixes, s.trail, t, animate);
    if (old.goneAt !== null) e.bornAt = animate ? t : -Infinity;
  }
  e.goneAt = null;
  e.value = s.value ? toNumber(last.row[s.value]) : null;
  const st = stateOf(last.row, e.value, s);
  if (old && st.state !== e.state && animate) e.stateAt = t;
  e.state = st.state;
  e.stateText = st.text;
  e.heading = headingOf(e, last.row, s);
  e.t = last.t;
  e.row = last.row;
  e.pin = pinOf(last.row, s);
  return e;
}

const isPinStyle = (s: MapSpec) => s.marker.style === "modulariot";

function pinOf(row: Row, s: MapSpec): Pin | null {
  if (!isPinStyle(s)) return null;
  const mk = s.marker;
  const lost = !!mk.lostSignal && flagHolds(row, mk.lostSignal, s.time);
  const off = !lost && !!mk.engineOff && flagHolds(row, mk.engineOff, s.time);
  let label: string | null = null;
  if (lost) label = mk.lostSignal!.label ?? LOST_SIGNAL;
  else if (off) label = mk.engineOff!.label ?? ENGINE_OFF;
  const since = lost && mk.lostSignal!.since ? toTime(row[mk.lostSignal!.since]) : null;
  return {
    speed: mk.speed ? toNumber(row[mk.speed]) : null,
    condition: mk.condition ? toNumber(row[mk.condition]) : null,
    lost,
    off,
    label,
    since,
  };
}

/** Units in order of what to keep under the cap: worst state first, then by key. */
function capped(byKey: Map<string, Fix[]>, s: MapSpec): [string, Fix[]][] {
  const list = [...byKey];
  if (list.length <= MAX_UNITS) return list;
  const rank = ([, f]: [string, Fix[]]) => {
    const st = stateOf(f.at(-1)!.row, s.value ? toNumber(f.at(-1)!.row[s.value]) : null, s).state;
    return st ? SEVERITY[st] : 0;
  };
  return list.toSorted((a, b) => rank(b) - rank(a) || a[0].localeCompare(b[0])).slice(0, MAX_UNITS);
}

/** The area the focus asks for: a box around the selected unit at most FOCUS_SPAN tall, or the focus box. */
function focusBox(m: MapModel): Camera | null {
  const f = m.focus;
  if (!f) return null;
  if (f.kind === "box") {
    f.box = boundsOf(m, f.keys) ?? f.box;
    return f.box;
  }
  const e = m.ents.get(f.key);
  if (e?.goneAt !== null) return null;
  const [lon, lat] = e.pos;
  const half = Math.min(FOCUS_SPAN, m.span) / 2;
  const cos = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const halfLon = (half * 1.6) / cos;
  return [lon - halfLon, lat - half, lon + halfLon, lat + half];
}

/** Target extent: the focus when there is one; otherwise refits only when units leave the shown area or gather in a much smaller part of it. */
function refit(m: MapModel, snap: boolean) {
  let w = Infinity, e = -Infinity, so = Infinity, n = -Infinity;
  for (const u of m.ents.values()) {
    if (u.goneAt !== null) continue;
    w = Math.min(w, u.pos[0]);
    e = Math.max(e, u.pos[0]);
    so = Math.min(so, u.pos[1]);
    n = Math.max(n, u.pos[1]);
  }
  if (!Number.isFinite(w)) {
    const b = boundsOfItems(m.layers.filter((l) => l.visible).flatMap((l) => l.items));
    if (b) [w, so, e, n] = b;
  }
  if (!Number.isFinite(w)) return;
  const midLat = (so + n) / 2;
  const cos = Math.max(0.2, Math.cos((midLat * Math.PI) / 180));
  const latSpan = Math.max(MIN_SPAN, n - so, ((e - w) * cos) / 1.6);
  const lonSpan = Math.max(MIN_SPAN / cos, e - w);
  const box = { w: (w + e) / 2 - lonSpan * 0.56, e: (w + e) / 2 + lonSpan * 0.56, s: midLat - latSpan * 0.56, n: midLat + latSpan * 0.56 };
  m.span = box.n - box.s;
  const focus = focusBox(m);
  if (focus) {
    m.lon.to(focus[0], focus[2], snap);
    m.lat.to(focus[1], focus[3], snap);
    return;
  }
  const inside = w >= m.lon.tlo && e <= m.lon.thi && so >= m.lat.tlo && n <= m.lat.thi;
  const small = box.e - box.w < (m.lon.thi - m.lon.tlo) * 0.45 && box.n - box.s < (m.lat.thi - m.lat.tlo) * 0.45;
  if (snap || !inside || small) {
    m.lon.to(box.w, box.e, snap);
    m.lat.to(box.s, box.n, snap);
  }
}

function valueRange(m: MapModel): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  for (const e of m.ents.values()) {
    if (e.value === null) continue;
    lo = Math.min(lo, e.value);
    hi = Math.max(hi, e.value);
  }
  return Number.isFinite(lo) ? [lo, hi] : null;
}

function update(prev: MapModel | null, r: Reading, s: MapSpec, t: number): MapModel {
  const missing = missingColumn(r, [s.key, s.lat, s.lon, s.time, s.state, s.value, s.heading]);
  if (missing) return empty(missing, prev?.layers);
  const fresh = !prev || !!prev.missing;
  const m = fresh ? empty(null, prev?.layers) : prev;
  const animate = Number.isFinite(t) && !fresh;
  const { byKey, skipped } = fixesByKey(r.rows, s);
  const kept = capped(byKey, s);
  const seen = new Set<string>();
  for (const [key, fixes] of kept) {
    seen.add(key);
    m.ents.set(key, updateEnt(m.ents.get(key), fixes, s, t, animate));
  }
  for (const e of m.ents.values()) {
    if (seen.has(e.key) || e.goneAt !== null) continue;
    if (animate) e.goneAt = t;
    else m.ents.delete(e.key);
  }
  m.total = byKey.size;
  m.skipped = skipped;
  m.decimals = s.decimals ?? (s.value ? decimalsIn(r.rows, s.value) : 0);
  m.range = valueRange(m);
  m.cols = cellCols(r);
  toneColumns(m, r, s);
  if (m.focus?.kind === "unit" && !m.ents.get(m.focus.key)) m.focus = null;
  refit(m, fresh);
  return m;
}

function toneColumns(m: MapModel, r: Reading, s: MapSpec) {
  for (const f of s.formats) {
    if (!f.tone) continue;
    let tones = m.tones.get(f.column);
    if (!tones) {
      tones = new KeyColors();
      m.tones.set(f.column, tones);
    }
    for (const v of [...new Set(r.rows.map((row) => cellText(row[f.column])))].sort((a, b) => a.localeCompare(b, "es"))) tones.slot(v);
  }
}

function colorOf(m: MapModel, s: MapSpec, e: Ent): string {
  if (e.pin) return pinLook(e.pin.speed, e.pin.lost, e.pin.off).color;
  if (e.state) return stateColor(e.state);
  if (s.state || s.rules.length) return THEME.faint;
  if (e.value !== null && m.range && m.range[1] > m.range[0]) return sequential(0.45 + 0.55 * ((e.value - m.range[0]) / (m.range[1] - m.range[0])));
  return THEME.brandInk;
}

/** Units without signal draw at this opacity. */
const DIM = 0.5;

function alphaOf(e: Ent, f: Frame): number {
  const born = progress(f, e.bornAt, ENTER_S) * (e.state === "inactivo" && !e.pin ? DIM : 1);
  if (e.goneAt === null) return born;
  return born * (1 - progress(f, e.goneAt, EXIT_S));
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function boxOf(ctx: CanvasRenderingContext2D, s: MapSpec, f: Frame, tiles: Tiles | null): Box {
  if (tiles) {
    if (f.lod === "far") farTitle(ctx, info.title(s), f);
    return { ...tiles.box };
  }
  if (f.lod === "far") {
    const top = farTitle(ctx, info.title(s), f);
    const pad = Math.max(10, f.h * 0.04);
    return { x: pad, y: top, w: f.w - pad * 2, h: f.h - top - pad - farCountSize(f.h, f.px) * 1.4 };
  }
  return { x: f.body.x + 8, y: f.body.y + 4, w: f.body.w - 16, h: f.body.h - 22 };
}

function projectionOf(m: MapModel, box: Box): GeoProjection {
  const corners: MultiPoint = { type: "MultiPoint", coordinates: [[m.lon.lo, m.lat.lo], [m.lon.hi, m.lat.hi]] };
  return geoMercator().fitExtent([[box.x, box.y], [box.x + box.w, box.y + box.h]], corners);
}

function drawOutlines(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, p: GeoProjection, f: Frame): boolean {
  const span = m.lat.hi - m.lat.lo;
  if (s.outline === "none" || span < OUTLINE_SPAN) return drawGraticule(ctx, m, p, f);
  if (!atlas) {
    loadAtlas();
    return true;
  }
  const path = geoPath(p, ctx);
  const [w, e, so, n] = [m.lon.lo - span, m.lon.hi + span, m.lat.lo - span, m.lat.hi + span];
  ctx.beginPath();
  for (const c of atlas.countries) {
    const [[cw, cs], [ce, cn]] = c.bounds;
    const wraps = cw > ce;
    if (cs > n || cn < so || (!wraps && (cw > e || ce < w))) continue;
    path(c.feature);
  }
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.045)`;
  ctx.fill();
  ctx.beginPath();
  path(atlas.borders);
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.14)`;
  ctx.lineWidth = f.px;
  ctx.stroke();
  return false;
}

/** Faint parallels and meridians when the area is too small for country outlines. */
function drawGraticule(ctx: CanvasRenderingContext2D, m: MapModel, p: GeoProjection, f: Frame): boolean {
  const span = Math.max(m.lat.hi - m.lat.lo, 1e-6);
  const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find((x) => span / x <= 6) ?? 10;
  const g = geoGraticule().step([step, step]).extent([[m.lon.lo - span, m.lat.lo - span], [m.lon.hi + span, m.lat.hi + span]]);
  ctx.beginPath();
  geoPath(p, ctx)(g());
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.06)`;
  ctx.lineWidth = f.px;
  ctx.stroke();
  return false;
}

interface Mark {
  e: Ent;
  ll: LonLat;
  x: number;
  y: number;
  a: number;
  color: string;
}

function marksOf(m: MapModel, s: MapSpec, p: Project, f: Frame): Mark[] {
  const out: Mark[] = [];
  for (const e of m.ents.values()) {
    const a = alphaOf(e, f);
    if (e.goneAt !== null && a <= 0) {
      m.ents.delete(e.key);
      continue;
    }
    const ll = posAt(e, f.t, f.reduced);
    const xy = p(ll);
    if (xy) out.push({ e, ll, x: xy[0], y: xy[1], a, color: colorOf(m, s, e) });
  }
  const sev = (k: Mark) => {
    if (k.e.key === m.sel) return 9;
    return k.e.state ? SEVERITY[k.e.state] : 0;
  };
  return out.sort((a, b) => sev(a) - sev(b));
}

/** Trails batched by colour and age, so 500 trails cost a few dozen strokes. */
function drawTrails(ctx: CanvasRenderingContext2D, marks: Mark[], s: MapSpec, p: Project, f: Frame) {
  if (!s.trail) return;
  const groups = new Map<string, LonLat[][][]>();
  for (const k of marks) {
    const pts = k.e.trail.map((ll) => p(ll)).filter((q): q is LonLat => !!q);
    pts.push([k.x, k.y]);
    if (pts.length < 2) continue;
    let byAge = groups.get(k.color);
    if (!byAge) {
      byAge = Array.from({ length: s.trail + 1 }, () => []);
      groups.set(k.color, byAge);
    }
    const n = pts.length - 1;
    for (let i = 0; i < n; i++) byAge[s.trail - n + i + 1]?.push([pts[i], pts[i + 1]]);
  }
  ctx.lineCap = "round";
  ctx.lineWidth = Math.max(1.4 * f.px, 1.6);
  for (const [color, byAge] of groups) {
    byAge.forEach((segs, age) => {
      if (!segs.length) return;
      ctx.strokeStyle = withAlpha(color, 0.05 + 0.4 * (age / byAge.length) ** 1.5);
      ctx.beginPath();
      for (const [[x0, y0], [x1, y1]] of segs) {
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
      ctx.stroke();
    });
  }
}

function drawPulse(ctx: CanvasRenderingContext2D, k: Mark, r: number, f: Frame): boolean {
  const q = progress(f, k.e.stateAt, PULSE_S);
  if (q >= 1) return false;
  ctx.globalAlpha = k.a * (1 - q) * 0.6;
  ctx.strokeStyle = k.color;
  ctx.lineWidth = Math.max(f.px, r * 0.35);
  ctx.beginPath();
  ctx.arc(k.x, k.y, r * (1.3 + 2.4 * q), 0, Math.PI * 2);
  ctx.stroke();
  return true;
}

function drawUnit(ctx: CanvasRenderingContext2D, k: Mark, r: number, f: Frame, arrows: boolean) {
  ctx.globalAlpha = k.a;
  ctx.fillStyle = k.color;
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = Math.max(f.px, r * 0.3);
  ctx.beginPath();
  if (arrows && k.e.heading !== null) {
    const a = (k.e.heading * Math.PI) / 180;
    const pt = (ang: number, d: number) => [k.x + Math.sin(a + ang) * d, k.y - Math.cos(a + ang) * d] as const;
    ctx.moveTo(...pt(0, r * 1.7));
    ctx.lineTo(...pt(2.45, r * 1.15));
    ctx.lineTo(...pt(0, r * 0.35));
    ctx.lineTo(...pt(-2.45, r * 1.15));
    ctx.closePath();
  } else ctx.arc(k.x, k.y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fill();
}

/** The amber ring of the unit whose card is open. */
function drawSelection(ctx: CanvasRenderingContext2D, k: Mark, r: number, f: Frame) {
  ctx.globalAlpha = k.a;
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = Math.max(3 * f.px, r * 0.9);
  ctx.beginPath();
  ctx.arc(k.x, k.y, r * 2.3, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = Math.max(1.6 * f.px, r * 0.45);
  ctx.stroke();
}

interface Cluster {
  x: number;
  y: number;
  n: number;
  /** Units per state; "" for units without one. */
  states: Map<State | "", number>;
  color: string;
}

/** Units binned on a screen grid; a bin of one stays a dot. */
function clusters(marks: Mark[], cell: number): Cluster[] {
  const bins = new Map<string, Cluster & { sx: number; sy: number }>();
  for (const k of marks) {
    if (k.e.goneAt !== null) continue;
    const id = `${Math.floor(k.x / cell)}:${Math.floor(k.y / cell)}`;
    let b = bins.get(id);
    if (!b) {
      b = { x: 0, y: 0, sx: 0, sy: 0, n: 0, states: new Map(), color: k.color };
      bins.set(id, b);
    }
    b.n++;
    b.sx += k.x;
    b.sy += k.y;
    b.x = b.sx / b.n;
    b.y = b.sy / b.n;
    const st = k.e.state ?? "";
    b.states.set(st, (b.states.get(st) ?? 0) + 1);
  }
  return [...bins.values()];
}

const RING_ORDER: (State | "")[] = ["critico", "aviso", "ok", "inactivo", ""];

/** A neutral disc with the count, ringed by the share of each state. */
function drawCluster(ctx: CanvasRenderingContext2D, c: Cluster, r: number, f: Frame) {
  ctx.fillStyle = THEME.card;
  ctx.beginPath();
  ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = Math.max(2 * f.px, r * 0.22);
  let a0 = -Math.PI / 2;
  for (const st of RING_ORDER) {
    const n = c.states.get(st);
    if (!n) continue;
    const a1 = a0 + (n / c.n) * Math.PI * 2;
    ctx.strokeStyle = withAlpha(st ? stateColor(st) : THEME.brandInk, st === "critico" || st === "aviso" ? 1 : 0.5);
    ctx.beginPath();
    ctx.arc(c.x, c.y, r - ctx.lineWidth / 2, a0, a1);
    ctx.stroke();
    a0 = a1;
  }
  if (r / f.px >= 9) {
    ctx.font = font(Math.min(r * 0.8, 11 * f.px), 650);
    ctx.fillStyle = THEME.ink;
    ctx.fillText(String(c.n), c.x, c.y + 0.5 * f.px);
  }
}

function drawClusters(ctx: CanvasRenderingContext2D, marks: Mark[], f: Frame) {
  const cell = 30 * f.px;
  const list = clusters(marks, cell).sort((a, b) => a.n - b.n);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.globalAlpha = 1;
  for (const c of list) {
    if (c.n > 1) {
      drawCluster(ctx, c, Math.min(cell * 0.42, (5 + Math.sqrt(c.n) * 1.1) * f.px), f);
      continue;
    }
    ctx.fillStyle = c.color;
    ctx.beginPath();
    ctx.arc(c.x, c.y, 3.2 * f.px, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.textAlign = "left";
}

/** Keys beside the marks that have room, worst states first. */
function drawLabels(ctx: CanvasRenderingContext2D, marks: Mark[], r: number, box: Box) {
  const size = 10.5;
  ctx.font = font(size, 600);
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.ink;
  const taken: Box[] = [];
  const flagged = marks.filter((k) => k.e.state && SEVERITY[k.e.state] >= SEVERITY.aviso);
  const order = (marks.length > 60 ? flagged : marks).toReversed();
  let shown = 0;
  for (const k of order) {
    if (shown >= 24 || k.a < 0.6) continue;
    const w = ctx.measureText(k.e.key).width;
    const b = { x: k.x + r * 1.8, y: k.y - size * 0.7, w: w + 2, h: size * 1.4 };
    if (b.x + b.w > box.x + box.w || b.y < box.y || b.y + b.h > box.y + box.h) continue;
    if (taken.some((o) => b.x < o.x + o.w && o.x < b.x + b.w && b.y < o.y + o.h && o.y < b.y + b.h)) continue;
    taken.push(b);
    ctx.globalAlpha = k.a;
    haloText(ctx, k.e.key, b.x, k.y);
    shown++;
  }
}

/** A 1/4-width bar with a round distance, bottom left. */
function scaleBar(ctx: CanvasRenderingContext2D, p: GeoProjection, box: Box, f: Frame) {
  const y = box.y + box.h - 8 * f.px;
  const x0 = box.x + 6;
  const a = p.invert?.([x0, y]);
  const b = p.invert?.([x0 + box.w * 0.25, y]);
  if (!a || !b) return;
  const km = geoDistance(a, b) * 6371;
  if (Number.isNaN(km) || km <= 0) return;
  const nice = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000].findLast((d) => d <= km) ?? km;
  const w = (box.w * 0.25 * nice) / km;
  ctx.globalAlpha = 1;
  ctx.strokeStyle = THEME.faint;
  ctx.lineWidth = f.px;
  ctx.beginPath();
  ctx.moveTo(x0, y - 3 * f.px);
  ctx.lineTo(x0, y);
  ctx.lineTo(x0 + w, y);
  ctx.lineTo(x0 + w, y - 3 * f.px);
  ctx.stroke();
  ctx.font = font(9.5, 500);
  ctx.fillStyle = THEME.faint;
  ctx.textBaseline = "bottom";
  ctx.fillText(nice < 1 ? `${num(nice * 1000)} m` : `${num(nice)} km`, x0 + w + 5, y + 2);
}

function tipOf(m: MapModel, s: MapSpec, key: string): Tip | null {
  const e = m.ents.get(key);
  if (!e) return null;
  const color = colorOf(m, s, e);
  const lines: Tip["lines"] = [];
  if (e.stateText || e.state) lines.push({ label: "Estado", value: e.stateText || STATE_LABEL[e.state!], color });
  if (e.value !== null) lines.push({ label: s.value ?? "Valor", value: withUnit(num(e.value, m.decimals), s.unit), color: e.state ? undefined : color });
  lines.push({ label: "Posición", value: `${num(e.pos[1], 4)}, ${num(e.pos[0], 4)}` });
  if (e.heading !== null) lines.push({ label: "Rumbo", value: `${num(e.heading)}°` });
  return { title: e.key, lines, foot: e.t === null ? undefined : full(new Date(e.t)) };
}

function bubbleAt(m: MapModel, p: { x: number; y: number } | null): Bubble | null {
  if (!p) return null;
  return m.bubbles.find((b) => (b.x - p.x) ** 2 + (b.y - p.y) ** 2 <= (b.r + 2) ** 2) ?? null;
}

/** Units per state text, worst state first: "Estable 2", "Motor apagado 1". */
function textCounts(m: MapModel, keys: Iterable<string>): { label: string; n: number; state: State | null }[] {
  const out = new Map<string, { label: string; n: number; state: State | null }>();
  for (const k of keys) {
    const e = m.ents.get(k);
    if (!e) continue;
    const label = e.stateText || (e.state ? STATE_LABEL[e.state] : "Sin estado");
    const c = out.get(label) ?? { label, n: 0, state: e.state };
    c.n++;
    out.set(label, c);
  }
  const rank = (st: State | null) => RING_ORDER.indexOf(st ?? "");
  return [...out.values()].sort((a, b) => rank(a.state) - rank(b.state) || b.n - a.n);
}

function bubbleTip(m: MapModel, b: Bubble): Tip {
  const lines = textCounts(m, b.keys).map((c) => ({ label: c.label, value: num(c.n), color: c.state ? stateColor(c.state) : undefined }));
  return { title: `${num(b.keys.length)} unidades`, lines, foot: "Clic para acercar o elegir una" };
}

function hoverKey(m: MapModel, p: { x: number; y: number } | null, f: Frame): Drawn | null {
  if (!p) return null;
  for (let i = m.drawn.length - 1; i >= 0; i--) {
    const d = m.drawn[i];
    if (d.h !== undefined && onDrop(p, d.x, d.y, d.a ?? 0, d.h)) return d;
  }
  let best: Drawn | null = null;
  let bd = (10 * f.px) ** 2;
  for (const d of m.drawn) {
    if (d.h !== undefined) continue;
    const dd = (d.x - p.x) ** 2 + (d.y - p.y) ** 2;
    if (dd < bd) {
      bd = dd;
      best = d;
    }
  }
  return best;
}

function stateCounts(m: MapModel): Map<State, number> {
  const out = new Map<State, number>();
  for (const e of m.ents.values()) if (e.state && e.goneAt === null) out.set(e.state, (out.get(e.state) ?? 0) + 1);
  return out;
}

/** Live units and, when any, how many are in each flagged state, bottom left in far view. */
const farCountSize = (h: number, px: number) => Math.max(11 * px, Math.min(h * 0.07, 30));

/** Over tiles the counts go top left, clear of the logo and attribution at the bottom. */
function countsBox(box: Box, f: Frame): Box {
  const pad = Math.max(10, f.h * 0.04);
  return { x: box.x + pad, y: box.y, w: box.w, h: pad - farCountSize(f.h, f.px) * 0.2 };
}

function farCounts(ctx: CanvasRenderingContext2D, m: MapModel, box: Box, f: Frame) {
  const size = farCountSize(f.h, f.px);
  ctx.font = font(size, 650);
  ctx.textBaseline = "alphabetic";
  let x = box.x;
  const y = box.y + box.h + size * 1.2;
  const live = [...m.ents.values()].filter((e) => e.goneAt === null).length;
  const parts: [string, string][] = [[num(live), THEME.ink]];
  const counts = stateCounts(m);
  for (const st of ["critico", "aviso"] as const) {
    const n = counts.get(st);
    if (n) parts.push([`${num(n)} ${STATE_LABEL[st].toLowerCase()}`, stateColor(st)]);
  }
  const grey = [...m.ents.values()].filter((e) => e.goneAt === null && e.state === "inactivo").map((e) => e.key);
  for (const c of textCounts(m, grey)) parts.push([`${num(c.n)} ${c.label.toLowerCase()}`, stateColor("inactivo")]);
  ctx.globalAlpha = 1;
  for (const [text, color] of parts) {
    ctx.fillStyle = color;
    haloText(ctx, text, x, y, size * 0.25);
    x += ctx.measureText(text).width + size * 0.8;
  }
}

function footNote(m: MapModel, tiles: boolean): string {
  const parts = tiles ? [] : ["Mapa esquemático · sin teselas"];
  if (m.total > MAX_UNITS) parts.push(`${num(MAX_UNITS)} de ${num(m.total)} unidades`);
  if (m.skipped) parts.push(`${num(m.skipped)} filas sin posición`);
  return parts.join(" · ");
}

const HINT = "Falta el token de Mapbox · Abrir Conexiones";

/** Left inset of notes at the top left of the body: clear of the legend's buttons when the map has any. */
function noteLeft(s: MapSpec): number {
  const legend = (isPinStyle(s) && (!!s.marker.condition || !!s.marker.speed)) || s.facets.length > 0 || (!isPinStyle(s) && givesStates(s));
  return legend ? 50 : 10;
}

/** A pill at the top left of the body that opens Conexiones. */
function drawHint(ctx: CanvasRenderingContext2D, f: Frame, left: number): Box {
  ctx.font = font(10.5, 600);
  const w = ctx.measureText(HINT).width + 16;
  const b = { x: f.body.x + left, y: f.body.y + 8, w, h: 20 };
  ctx.globalAlpha = 1;
  ctx.fillStyle = THEME.card;
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = f.px;
  ctx.beginPath();
  ctx.roundRect(b.x, b.y, b.w, b.h, 10);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = THEME.accentText;
  ctx.textBaseline = "middle";
  ctx.fillText(HINT, b.x + 8, b.y + b.h / 2 + 0.5);
  return b;
}

/** Notes that the schematic map keeps in the corner, top left on tiles, which keep the corners for the attribution. */
function tileNote(ctx: CanvasRenderingContext2D, text: string, box: Box, left: number) {
  if (!text) return;
  ctx.globalAlpha = 1;
  ctx.font = font(10, 600);
  ctx.fillStyle = THEME.ink;
  ctx.textBaseline = "top";
  haloText(ctx, text, box.x + left, box.y + 8);
}

const inside = (b: Box | null, p: { x: number; y: number }) => !!b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

const markRadius = (level: Detail, f: Frame) => (level === "near" ? 4 : 3.2) * Math.max(1, f.px * 0.9);

function drawMarks(ctx: CanvasRenderingContext2D, marks: Mark[], level: Detail, f: Frame, sel: string | null, style: MapSpec["marker"]["style"]): { busy: boolean; r: number } {
  const r = markRadius(level, f);
  const arrows = style === "arrow" || (style === "auto" && marks.length <= (level === "near" ? 150 : 60));
  let busy = false;
  for (const k of marks) {
    if (drawPulse(ctx, k, r, f)) busy = true;
    if (k.e.key === sel) drawSelection(ctx, k, r, f);
    drawUnit(ctx, k, r, f, arrows);
  }
  return { busy, r };
}

/** Screen distance, in mark radii, under which two units read as one and fold into a bubble. */
const OVERLAP = 2.2;
const CLUSTER_S = 0.35;

type OverlapPoint = { key: string; x: number; y: number; rank: number };

function cellGrid(points: readonly OverlapPoint[], cell: (v: number) => number): Map<string, number[]> {
  const grid = new Map<string, number[]>();
  points.forEach((p, i) => {
    const id = `${cell(p.x)}:${cell(p.y)}`;
    const list = grid.get(id);
    if (list) list.push(i);
    else grid.set(id, [i]);
  });
  return grid;
}

/**
 * Groups of keys whose marks overlap: each unit not yet grouped, worst first, takes the others within
 * `radius` of it. Units alone are left out.
 */
export function overlaps(points: readonly OverlapPoint[], radius: number): string[][] {
  const cell = (v: number) => Math.floor(v / radius);
  const grid = cellGrid(points, cell);
  const byRank = (a: number, b: number) => points[b].rank - points[a].rank || compareKeys(points[a].key, points[b].key);
  const taken = new Set<number>();
  const nearOf = (i: number): number[] => {
    const p = points[i];
    const close = (j: number) => j !== i && !taken.has(j) && (points[j].x - p.x) ** 2 + (points[j].y - p.y) ** 2 < radius * radius;
    const near: number[] = [];
    for (let gx = cell(p.x) - 1; gx <= cell(p.x) + 1; gx++) {
      for (let gy = cell(p.y) - 1; gy <= cell(p.y) + 1; gy++) near.push(...(grid.get(`${gx}:${gy}`) ?? []).filter(close));
    }
    return near;
  };
  const out: string[][] = [];
  for (const i of points.map((_, j) => j).sort(byRank)) {
    if (taken.has(i)) continue;
    const near = nearOf(i);
    if (!near.length) continue;
    for (const j of [i, ...near]) taken.add(j);
    out.push([i, ...near].sort(byRank).map((j) => points[j].key));
  }
  return out;
}

const rankOf = (e: Ent) => (e.state ? SEVERITY[e.state] : -1);

/**
 * Folds overlapping units into bubbles at near zoom. Units fade between their dot and the bubble as they
 * join or leave one; the selected unit and units leaving the data stay dots.
 */
function foldOverlaps(m: MapModel, marks: Mark[], group: (points: OverlapPoint[]) => string[][], f: Frame): { dots: Mark[]; bubbles: (Bubble & { a: number; states: Map<State | "", number> })[]; busy: boolean } {
  const free = marks.filter((k) => k.e.goneAt === null && k.e.key !== m.sel);
  const groups = group(free.map((k) => ({ key: k.e.key, x: k.x, y: k.y, rank: rankOf(k.e) })));
  const inGroup = new Set(groups.flat());
  let busy = false;
  const fade = (e: Ent) => {
    const now = inGroup.has(e.key);
    if (now !== e.clustered) {
      e.clustered = now;
      e.clusteredAt = f.t;
    }
    const q = progress(f, e.clusteredAt, CLUSTER_S);
    if (q < 1) busy = true;
    return q;
  };
  const dots: Mark[] = [];
  for (const k of marks) {
    const q = fade(k.e);
    const a = k.a * (k.e.clustered ? 1 - q : q);
    if (a > 0.01) dots.push({ ...k, a });
  }
  const byKey = new Map(marks.map((k) => [k.e.key, k]));
  const bubbles = groups.map((keys) => {
    const ks = keys.map((key) => byKey.get(key)!);
    const states = new Map<State | "", number>();
    for (const k of ks) states.set(k.e.state ?? "", (states.get(k.e.state ?? "") ?? 0) + 1);
    const x = ks.reduce((t, k) => t + k.x, 0) / ks.length;
    const y = ks.reduce((t, k) => t + k.y, 0) / ks.length;
    const a = Math.min(...ks.map((k) => progress(f, k.e.clusteredAt, CLUSTER_S)));
    const radius = Math.max(9, Math.min(14, 6 + Math.sqrt(ks.length) * 1.4)) * f.px;
    return { x, y, r: radius, keys, a, states };
  });
  return { dots, bubbles, busy };
}

function drawBubbles(ctx: CanvasRenderingContext2D, bubbles: ReturnType<typeof foldOverlaps>["bubbles"], f: Frame) {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const b of bubbles) {
    ctx.globalAlpha = b.a;
    drawCluster(ctx, { x: b.x, y: b.y, n: b.keys.length, states: b.states, color: "" }, b.r, f);
  }
  ctx.textAlign = "left";
  ctx.globalAlpha = 1;
}

/** The area a cluster's units span, at least MIN_SPAN tall; null when they share one spot. */
function boundsOf(m: MapModel, keys: string[]): Camera | null {
  let w = Infinity, e = -Infinity, so = Infinity, n = -Infinity;
  for (const k of keys) {
    const u = m.ents.get(k);
    if (!u) continue;
    w = Math.min(w, u.pos[0]);
    e = Math.max(e, u.pos[0]);
    so = Math.min(so, u.pos[1]);
    n = Math.max(n, u.pos[1]);
  }
  if (!Number.isFinite(w) || (e - w < 1e-4 && n - so < 1e-4)) return null;
  const lat = (so + n) / 2;
  const half = Math.max(MIN_SPAN, (n - so) * 1.3) / 2;
  const cos = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const halfLon = Math.max(half / cos, ((e - w) * 1.3) / 2);
  return [(w + e) / 2 - halfLon, lat - half, (w + e) / 2 + halfLon, lat + half];
}

/** Zooms to a bubble's units when the map can move and that separates them; otherwise lists them. */
function clickBubble(m: MapModel, b: Bubble, f: Frame) {
  const tiles = f.underlay?.kind === "tiles" ? f.underlay : null;
  const box = boundsOf(m, b.keys);
  const shown = m.lat.thi - m.lat.tlo;
  const canMove = tiles?.follow !== false && !!box && shown > MIN_SPAN * 1.05;
  if (!canMove) return { kind: "pick" as const, keys: b.keys };
  m.focus = { kind: "box", box, keys: b.keys };
  refit(m, false);
  return true;
}

function moving(m: MapModel, f: Frame): boolean {
  if (f.reduced) return false;
  for (const e of m.ents.values()) {
    if (f.t - e.movedAt < MOVE_S || f.t - e.bornAt < ENTER_S || e.goneAt !== null) return true;
  }
  return false;
}

/** Height of a ModularIoT pin, in world units; it keeps its screen size when the board zooms out. */
const PIN_PX = 28;
const pinHeight = (f: Frame) => PIN_PX * Math.max(1, f.px * 0.9);
/** Units at most this many on their own get the grey pins' labels. */
const FEW_LABELS = 8;

function pinTurn(k: Mark, p: Project): number {
  return pinAngle(p, k.ll, k.e.heading ?? 0);
}

function drawPinRing(ctx: CanvasRenderingContext2D, x: number, y: number, h: number, f: Frame) {
  const r = h * 0.3 + 5 * f.px;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = 4 * f.px;
  ctx.stroke();
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = 2 * f.px;
  ctx.stroke();
}

function pinLabelText(e: Ent): string | null {
  if (!e.pin?.label) return null;
  return e.pin.since === null ? e.pin.label : `${e.pin.label} · ${sinceText(e.pin.since, Date.now())}`;
}

/** One pin with its pulse, selection ring and badge; true while the pulse animates. */
function drawPin(ctx: CanvasRenderingContext2D, m: MapModel, k: Mark, a: number, size: number, h: number, f: Frame): boolean {
  const pin = k.e.pin;
  if (!pin) return false;
  ctx.globalAlpha = k.a;
  const busy = drawPulse(ctx, k, h * 0.25, f);
  ctx.globalAlpha = k.a;
  if (k.e.key === m.sel) drawPinRing(ctx, k.x, k.y, size, f);
  drawDrop(ctx, pinLook(pin.speed, pin.lost, pin.off), k.x, k.y, a, size);
  const badge = badgeOf(pin.condition);
  if (badge) drawBadge(ctx, badge, k.x, k.y, a, size);
  return busy;
}

/** The platform's pins: drops turned to their heading with the symptom badge, clusters as larger drops with the count. */
function drawPins(ctx: CanvasRenderingContext2D, m: MapModel, marks: Mark[], f: Frame, at: { level: Detail; box: Box; p: Project }): boolean {
  const h = pinHeight(f);
  const pinsOf = (keys: string[]) => keys.map((key) => m.ents.get(key)?.pin).filter((u): u is Pin => !!u);
  const badged = (keys: string[]) => clusterLook(pinsOf(keys)).badge !== null;
  const fold = foldOverlaps(m, marks, (points) => separate(points, overlaps(points, h * 0.45 * OVERLAP), h, h / PIN_PX, badged), f);
  const alone = fold.dots.filter((k) => !k.e.clustered);
  const turns = new Map(fold.dots.map((k) => [k.e.key, pinTurn(k, at.p)]));
  m.drawn = alone.map((k) => ({ key: k.e.key, x: k.x, y: k.y, a: turns.get(k.e.key), h }));
  m.bubbles = fold.bubbles.map((b) => ({ ...b, r: clusterHeight(h, b.keys.length) * 0.3 }));
  const hover = at.level === "far" || bubbleAt(m, f.hover) ? null : hoverKey(m, f.hover, f)?.key;
  let busy = fold.busy;
  for (const k of fold.dots) {
    if (drawPin(ctx, m, k, turns.get(k.e.key) ?? 0, k.e.key === hover ? h * 1.12 : h, h, f)) busy = true;
  }
  const clusters = fold.bubbles.map((b) => ({ b, c: clusterLook(pinsOf(b.keys)), ch: clusterHeight(h, b.keys.length) }));
  for (const { b, c, ch } of clusters) {
    ctx.globalAlpha = b.a;
    drawDrop(ctx, c.look, b.x, b.y, 0, ch);
  }
  for (const { b, c, ch } of clusters) {
    ctx.globalAlpha = b.a;
    if (c.badge) drawBadge(ctx, c.badge, b.x, b.y, 0, ch, CLUSTER_BADGE);
  }
  for (const { b, ch } of clusters) {
    ctx.globalAlpha = b.a;
    drawCount(ctx, b.keys.length, b.x, b.y, ch, h / PIN_PX);
  }
  ctx.globalAlpha = 1;
  if (at.level === "near") drawPinLabels(ctx, m, alone, h, f, at.box);
  return busy;
}

function drawPinLabels(ctx: CanvasRenderingContext2D, m: MapModel, alone: Mark[], h: number, f: Frame, box: Box) {
  const labelled = new Set<string>();
  const shown = alone.filter((k) => inside(box, k));
  for (const k of shown) {
    const text = shown.length <= FEW_LABELS || k.e.key === m.sel ? pinLabelText(k.e) : null;
    if (!text || k.a < 0.6) continue;
    labelled.add(k.e.key);
    ctx.globalAlpha = k.a;
    drawPinLabel(ctx, text, k.x + h * 0.4, k.y, f.px);
  }
  ctx.globalAlpha = 1;
  drawLabels(ctx, alone.filter((k) => !labelled.has(k.e.key)), h * 0.25, box);
}

type FootAt = { level: Detail; box: Box; geo: GeoProjection | null };

const DARK_BASEMAPS = new Set<MapSpec["basemap"]>(["oscuro", "satelite", "satelite_calles"]);
const nightTheme = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "night";

/** Whether name pills go dark: on dark, satellite and hybrid tiles, or on the schematic map in the night theme. */
function darkPills(s: MapSpec, tiles: boolean): boolean {
  if (!tiles || s.basemap === "segun_tema") return nightTheme();
  return DARK_BASEMAPS.has(s.basemap);
}

/** The keys drawn highlighted: the hovered item or pill and the selected item. */
function hotKeys(m: MapModel): Set<string> {
  const out = new Set<string>();
  if (m.hot) out.add(m.hot);
  if (m.sel && splitKey(m.sel)) out.add(m.sel);
  return out;
}

/** Shapes, then names, of the map's data layers; units draw over them. The hovered item comes from the last frame's pills. */
function drawDataLayers(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, f: Frame, at: { level: Detail; box: Box; p: Project; tiles: boolean }) {
  const last = m.pills;
  m.pills = [];
  m.geo = null;
  m.hot = null;
  if (!m.layers.length) return;
  const affine = affineOf(at.p, mercX((m.lon.lo + m.lon.hi) / 2), mercY((m.lat.lo + m.lat.hi) / 2));
  if (!affine) return;
  const v = viewOf(affine, at.box, f.px, darkPills(s, at.tiles));
  m.geo = v;
  if (f.hover && at.level !== "far" && !hoverKey(m, f.hover, f) && !bubbleAt(m, f.hover)) {
    m.hot = pillAt(last, f.hover.x, f.hover.y)?.members[0].key ?? shapeAt(m.layers, v, f.hover.x, f.hover.y)?.key ?? null;
  }
  const hot = hotKeys(m);
  for (const l of m.layers) drawShapes(ctx, l, v, hot);
  if (at.level === "far") return;
  for (const l of m.layers) m.pills.push(...drawLayerLabels(ctx, l, v, hot));
}

function drawMarksLayer(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, f: Frame, at: FootAt & { p: Project; tiles: boolean }): boolean {
  const { level, box, geo, p } = at;
  let busy = geo ? drawOutlines(ctx, m, s, geo, f) : false;
  drawDataLayers(ctx, m, s, f, at);
  const marks = marksOf(m, s, p, f);
  m.bubbles = [];
  if (level === "far") {
    m.drawn = marks.map((k) => ({ key: k.e.key, x: k.x, y: k.y }));
    drawClusters(ctx, marks, f);
    return busy;
  }
  drawTrails(ctx, marks, s, p, f);
  if (isPinStyle(s)) return drawPins(ctx, m, marks, f, { level, box, p }) || busy;
  const r = markRadius(level, f);
  const fold = foldOverlaps(m, marks, (points) => overlaps(points, r * OVERLAP), f);
  const alone = fold.dots.filter((k) => !k.e.clustered);
  m.drawn = alone.map((k) => ({ key: k.e.key, x: k.x, y: k.y }));
  m.bubbles = fold.bubbles;
  const out = drawMarks(ctx, fold.dots, level, f, m.sel, s.marker.style);
  drawBubbles(ctx, fold.bubbles, f);
  busy ||= out.busy || fold.busy;
  if (level === "near") drawLabels(ctx, alone, out.r, box);
  return busy;
}

function drawFoot(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, f: Frame, at: FootAt & { tiles: Tiles | null }) {
  const { level, box, geo, tiles } = at;
  if (level === "far") farCounts(ctx, m, tiles ? countsBox(box, f) : box, f);
  else if (geo) {
    scaleBar(ctx, geo, box, f);
    cornerNote(ctx, footNote(m, false), f);
  } else tileNote(ctx, footNote(m, true), box, noteLeft(s));
}

/** Draws the message shown instead of the map; false when there is a map to draw. */
function drawEmpty(ctx: CanvasRenderingContext2D, m: MapModel, f: Frame): boolean {
  if (m.missing) missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
  else if (!m.ents.size && !layerItems(m)) message(ctx, m.skipped ? "Sin posiciones válidas" : "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
  else return false;
  return true;
}

function drawTips(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, f: Frame, level: Detail) {
  const bubble = level === "far" ? null : bubbleAt(m, f.hover);
  const hover = level === "far" || bubble ? null : hoverKey(m, f.hover, f);
  const tip = hover && hover.key !== m.sel ? tipOf(m, s, hover.key) : null;
  if (hover && tip) tooltip(ctx, tip, hover, f.body);
  if (bubble) tooltip(ctx, bubbleTip(m, bubble), { x: bubble.x, y: bubble.y }, f.body);
}

function draw(ctx: CanvasRenderingContext2D, m: MapModel, s: MapSpec, f: Frame): boolean {
  if (drawEmpty(ctx, m, f)) return false;
  const tiles: Tiles | null = f.underlay?.kind === "tiles" ? f.underlay : null;
  const glide = !tiles && (m.lon.step(f, 3.5) || m.lat.step(f, 3.5));
  const level = detail(f);
  const box = boxOf(ctx, s, f, tiles);
  const geo = tiles ? null : projectionOf(m, box);
  const p: Project = tiles ? tiles.project : (ll) => geo!(ll);
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  const busy = drawMarksLayer(ctx, m, s, f, { level, box, geo, p, tiles: !!tiles });
  ctx.restore();
  ctx.globalAlpha = 1;
  drawFoot(ctx, m, s, f, { level, box, geo, tiles });
  m.hint = f.underlay?.kind === "no_token" && level !== "far" ? drawHint(ctx, f, noteLeft(s)) : null;
  drawTips(ctx, m, s, f, level);
  return busy || glide || moving(m, f);
}

/** Columns a card lists: the spec's, or every column but the position, the key it is titled by and the state its pill shows. */
function detailColumns(m: MapModel, s: MapSpec): string[] {
  if (s.detail.columns) return s.detail.columns;
  const skip = new Set([s.lat, s.lon, s.state, s.name ?? s.key]);
  return m.cols.map((c) => c.name).filter((c) => !skip.has(c)).slice(0, 12);
}

function detailRow(m: MapModel, s: MapSpec, e: Ent, name: string, now: number): DetailRow | null {
  const col = m.cols.find((c) => c.name === name);
  const field = s.detail.fields.find((x) => x.column === name);
  if (field) return fieldRow(field, e.row, col, now);
  const v = e.row[name];
  if (isEmpty(v)) return null;
  const value = name === s.value;
  const row = cellRow(name, v, col, { unit: value ? s.unit : "", decimals: value ? s.decimals : null, relative: name === s.time, now });
  const fmt = s.formats.find((x) => x.column === name);
  const st = fmt?.rules.length ? stateOfValue(toNumber(v), fmt.rules) : null;
  if (st) return { ...row, color: stateColor(st), title: [STATE_LABEL[st], row.title].filter(Boolean).join(" · ") };
  const tones = fmt?.tone ? m.tones.get(name) : undefined;
  if (tones && row.value !== "—") return { ...row, color: tones.color(cellText(v)) };
  return row;
}

/** The state pill of a unit: its state's colour, or its mark's when it has no state. */
function pillOf(m: MapModel, s: MapSpec, e: Ent): { label: string; color: string } | null {
  const label = e.stateText || (e.state ? STATE_LABEL[e.state] : "");
  if (!label) return null;
  return { label, color: e.state ? stateColor(e.state) : colorOf(m, s, e) };
}

/** The card of a data layer's item: its name, its kind as the pill and its row. */
function layerDetail(m: MapModel, key: string, now: number): DetailCard | null {
  const found = layerItem(m, key);
  if (!found) return null;
  const { l, it } = found;
  const skip = new Set([l.cols.geometry, l.cols.properties, l.cols.label, l.cols.lat, l.cols.lon, l.cols.color].filter((c): c is string => !!c));
  const cols = cellCols(l.reading ?? { columns: [], rows: [] });
  const names = l.spec.detail.columns ?? cols.map((c) => c.name).filter((c) => !skip.has(c) && !/(^|\.)(geojson|geometry)(\.|$)/i.test(c)).slice(0, 12);
  const rows = names
    .map((name) => {
      const field = l.spec.detail.fields.find((x) => x.column === name);
      const col = cols.find((c) => c.name === name);
      if (field) return fieldRow(field, it.row, col, now);
      const v = it.row[name];
      return isEmpty(v) ? null : cellRow(name, v, col, { now });
    })
    .filter((r): r is DetailRow => !!r);
  return { key, title: it.name, state: { label: `${kindLabel(it)} · ${l.name}`, color: it.color }, rows, gone: false, actions: [], lookup: null, fields: l.spec.detail.fields };
}

export function detailOf(m: MapModel, s: MapSpec, key: string, o: { edit: boolean; now: number }): DetailCard | null {
  if (splitKey(key)) return layerDetail(m, key, o.now);
  const e = m.ents.get(key);
  if (!e) return null;
  const off = s.marker.engineOff;
  const engine = e.pin?.lost && off ? new Set([off.column, ...(off.fallback ?? [])]) : null;
  return {
    key,
    title: s.name ? keyText(e.row[s.name]) : e.key,
    state: pillOf(m, s, e),
    rows: detailColumns(m, s).filter((c) => !engine?.has(c)).map((c) => detailRow(m, s, e, c, o.now)).filter((r): r is DetailRow => !!r),
    gone: e.goneAt !== null,
    actions: actionItems(s.actions, e.row, s.key, o.edit, "Agregar a la conversación"),
    lookup: s.detail.lookup,
    fields: s.detail.fields,
  };
}

const fold = (v: string) => v.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

/** `starts` when a text starts with `f`, `starts + 1` when one contains it, else -1. */
function matchRank(texts: string[], f: string, starts: number): number {
  if (texts.some((t) => t.startsWith(f))) return starts;
  return texts.some((t) => t.includes(f)) ? starts + 1 : -1;
}

type Ranked = { rank: number; hit: SearchHit };

function unitHits(m: MapModel, s: MapSpec, f: string): Ranked[] {
  const cols = detailColumns(m, s);
  const ranked: Ranked[] = [];
  for (const e of m.ents.values()) {
    if (e.goneAt !== null) continue;
    const title = s.name ? keyText(e.row[s.name]) : e.key;
    let rank = matchRank([title, e.key].map(fold), f, 0);
    let match: string | undefined;
    if (rank < 0) {
      const col = cols.find((c) => fold(cellText(e.row[c])).includes(f));
      if (!col) continue;
      rank = 2;
      match = `${col}: ${cellText(e.row[col])}`;
    }
    ranked.push({ rank, hit: { key: e.key, title, state: pillOf(m, s, e), ...(match ? { match } : {}) } });
  }
  return ranked;
}

function layerHits(m: MapModel, f: string): Ranked[] {
  const ranked: Ranked[] = [];
  for (const l of m.layers) {
    if (!l.visible) continue;
    for (const it of l.items) {
      const rank = matchRank([fold(it.name)], f, 3);
      if (rank >= 0) ranked.push({ rank, hit: { key: it.key, title: it.name, state: null, layer: l.name } });
    }
  }
  return ranked;
}

/** Units whose key, name or card columns contain `q`: title matches first, those that start with it before. */
export function searchOf(m: MapModel, s: MapSpec, q: string, max = 8): SearchHit[] {
  const f = fold(q);
  if (!f) return [];
  const ranked = [...unitHits(m, s, f), ...layerHits(m, f)];
  ranked.sort((a, b) => a.rank - b.rank || a.hit.title.localeCompare(b.hit.title, "es", { numeric: true }));
  return ranked.slice(0, max).map((r) => r.hit);
}

function select(m: MapModel, key: string | null) {
  m.sel = key;
  const item = key ? layerItem(m, key) : null;
  const box = item ? boundsOfItems([item.it]) : null;
  if (box) m.focus = { kind: "box", box, keys: [] };
  else if (key && !item) m.focus = { kind: "unit", key };
  else if (m.focus?.kind === "unit" || (m.focus?.kind === "box" && !m.focus.keys.length)) m.focus = null;
  refit(m, false);
}

/** Feeds the inputs after the first into their layers, in the order the spec lists them. */
function setLayers(m: MapModel, feeds: LayerFeed[], s: MapSpec) {
  const prev = new Map(m.layers.map((l) => [l.source, l]));
  const order = (f: LayerFeed) => {
    const i = s.layers.findIndex((c) => c.source === f.source);
    return i < 0 ? s.layers.length : i;
  };
  const sorted = feeds.toSorted((a, b) => order(a) - order(b));
  const before = layerItems(m);
  m.layers = sorted.map((f, i) => syncLayer(prev.get(f.source), s.layers.find((c) => c.source === f.source) ?? defaultLayer(f.source), f, i));
  if (m.sel && splitKey(m.sel) && !layerItem(m, m.sel)) m.sel = null;
  if (!liveUnits(m) && !before && layerItems(m)) refit(m, true);
}

/** Click on a name pill: one name frames its shape and opens its card; a group zooms in until it splits. */
function clickPill(m: MapModel, pill: Pill, f: Frame): NodeAction | boolean {
  const lead = pill.members[0];
  if (pill.members.length === 1) {
    select(m, lead.key);
    return { kind: "detail", key: lead.key, frame: true };
  }
  const v = m.geo;
  if (!v) return false;
  const size = (it: Item) => it.label ?? { w: 120, h: 24 };
  const z = zoomToSplit(pill.members, v.zoom, size) + 0.4;
  const box = boxAtZoom(pill.members, z, (f.body.w / f.px) * 0.85, (f.body.h / f.px) * 0.85);
  m.focus = { kind: "box", box, keys: [] };
  refit(m, false);
  return { kind: "reframe" };
}

const ROUTES: LonLat[][] = [
  [[-71.62, -33.04], [-71.2, -33.3], [-70.65, -33.45], [-70.75, -34.17]],
  [[-70.65, -33.45], [-70.95, -32.6], [-71.35, -32.1], [-71.25, -31.2]],
  [[-71.6, -33.6], [-71.4, -34.4], [-72.0, -35.0], [-71.65, -35.45]],
];

function along(route: LonLat[], k: number): LonLat {
  const steps = route.length - 1;
  const u = ((k % 2) + 2) % 2;
  const at = (u <= 1 ? u : 2 - u) * steps;
  const i = Math.min(steps - 1, Math.floor(at));
  return geoInterpolate(route[i], route[i + 1])(at - i);
}

function sampleRowsAt(step: number) {
  return Array.from({ length: 18 }, (_, u) => {
    const route = ROUTES[u % ROUTES.length];
    const silent = u === 7 || u === 12;
    const k = (u * 0.37 + (silent ? 0 : step) * (0.018 + (u % 4) * 0.004)) % 2;
    const [lon, lat] = along(route, k);
    const limite = [60, 80, 100][u % 3];
    const boost = u === 5 ? 25 : 0;
    const velocidad = silent ? 0 : Math.max(0, Math.round(limite * 0.8 + 18 * Math.sin(step * 0.4 + u) + boost + 3 * noise(u + step)));
    let estado = velocidad > limite ? "exceso" : "en ruta";
    if (silent) estado = "sin señal";
    else if (velocidad < 5) estado = "detenido";
    return { unidad: `C-${String(201 + u)}`, lat: lat.toFixed(5), lon: lon.toFixed(5), estado, velocidad, limite, proveedor: ["GPS Norte", "Rastreo Sur"][u % 2] };
  });
}

/** Columns that decide which units exist and where: a change to one of them frames the map again. */
const FRAMING = ["key", "lat", "lon", "time"] as const;

/** Keeps the camera, focus and selection across a spec change that does not move or replace units. */
function carry(m: MapModel, prev: MapSpec, next: MapSpec): MapModel | null {
  if (m.missing || FRAMING.some((c) => prev[c] !== next[c])) return null;
  return m;
}

export const kind: LiveKind<MapSpec, MapModel> = {
  ...info,
  update,
  carry,
  draw,
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { key: "unidad", lat: "lat", lon: "lon", time: null, state: "estado", value: "velocidad", heading: null, name: null, label: "Camiones en ruta", unit: "km/h", decimals: null, rules: [],
      states: [{ value: "sin señal", state: "inactivo" }, { value: "exceso", state: "critico" }, { value: "detenido", state: "aviso" }], inactive: [], marker: { style: "auto", speed: null, condition: null, lostSignal: null, engineOff: null }, trail: 10, outline: "auto", basemap: "esquematico", traffic: false, formats: [], actions: [], detail: { columns: null, lookup: null, fields: [] }, facets: [], filter: [], layers: [] },
  }),
  hit(m, _s, f, p) {
    if (m.missing || detail(f) === "far") return null;
    if (inside(m.hint, p)) return "\u0000hint";
    const b = bubbleAt(m, p);
    if (b) return `\u0000bubble:${b.keys[0]}`;
    const unit = hoverKey(m, p, f)?.key;
    if (unit) return unit;
    const pill = pillAt(m.pills, p.x, p.y);
    if (pill) return `\u0000pill:${pill.members[0].key}:${pill.members.length}`;
    return m.geo ? (shapeAt(m.layers, m.geo, p.x, p.y)?.key ?? null) : null;
  },
  click(m, _s, f, p) {
    if (f.lod === "near" && inside(m.hint, p)) return { kind: "open_connections" };
    if (m.missing || detail(f) === "far") return false;
    const b = bubbleAt(m, p);
    if (b) return clickBubble(m, b, f);
    const hit = hoverKey(m, p, f);
    if (hit) {
      select(m, hit.key);
      return { kind: "detail", key: hit.key };
    }
    const pill = pillAt(m.pills, p.x, p.y);
    if (pill) return clickPill(m, pill, f);
    const shape = m.geo ? shapeAt(m.layers, m.geo, p.x, p.y) : null;
    if (shape) {
      select(m, shape.key);
      return { kind: "detail", key: shape.key };
    }
    if (m.focus?.kind === "box") {
      m.focus = null;
      refit(m, false);
    }
    return false;
  },
  camera(m) {
    if (m.missing || (!m.ents.size && !layerItems(m))) return null;
    return [m.lon.tlo, m.lat.tlo, m.lon.thi, m.lat.thi];
  },
  selected(m) {
    const item = m.sel ? layerItem(m, m.sel) : null;
    if (item) return { key: item.it.key, at: item.it.geo.anchor };
    const e = m.sel ? m.ents.get(m.sel) : undefined;
    return e?.goneAt === null ? { key: e.key, at: e.pos } : null;
  },
  layers: (m, s, feeds) => setLayers(m, feeds, s),
  select: (m, _s, key) => select(m, key),
  detail: detailOf,
  search: (m, s, q, max) => searchOf(m, s, q, max),
  anchor(m, key) {
    const pill = m.pills.find((x) => x.members.some((it) => it.key === key));
    if (pill) return { x: pill.x + pill.w / 2, y: pill.y + pill.h };
    const item = layerItem(m, key);
    if (item && m.geo) {
      const [x, y] = apply(m.geo.m, mercX(item.it.geo.anchor[0]), mercY(item.it.geo.anchor[1]));
      return { x, y };
    }
    const d = m.drawn.find((x) => x.key === key) ?? m.bubbles.find((b) => b.keys.includes(key));
    return d ? { x: d.x, y: d.y } : null;
  },
  summary(m, s) {
    const name = `Mapa «${info.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    const live = [...m.ents.values()].filter((e) => e.goneAt === null);
    const layers = m.layers.filter((l) => l.items.length).map((l) => `capa «${l.name}» con ${num(l.items.length)} ${l.kind === "shapes" ? "formas" : "puntos"}${l.visible ? "" : " (oculta)"}`);
    const layerText = layers.length ? `; ${layers.join(", ")}` : "";
    if (!live.length) return `${name}: sin posiciones${layerText}.`;
    const counts = stateCounts(m);
    const states = (["critico", "aviso", "inactivo"] as const).filter((st) => counts.get(st)).map((st) => (st === "inactivo" ? `${counts.get(st)} sin señal` : `${counts.get(st)} en ${STATE_LABEL[st].toLowerCase()}`));
    const lat = (m.lat.tlo + m.lat.thi) / 2;
    const lon = (m.lon.tlo + m.lon.thi) / 2;
    const km = geoDistance([m.lon.tlo, lat], [m.lon.thi, lat]) * 6371;
    const worst = live.filter((e) => e.state === "critico").slice(0, 3).map((e) => e.key);
    const tail = worst.length ? `; en crítico: ${worst.join(", ")}` : "";
    const cap = m.total > MAX_UNITS ? ` (de ${num(m.total)})` : "";
    const stateText = states.length ? `, ${states.join(", ")}` : "";
    return `${name}: ${num(live.length)} unidades${cap}${stateText}; zona centrada en ${num(lat, 3)}, ${num(lon, 3)}, unos ${num(Math.max(1, km))} km de ancho${tail}${layerText}.`;
  },
};

export type { MapSpec };
