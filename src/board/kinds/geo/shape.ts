// Geometry cells as shapes in normalised Web Mercator ([0, 1] across the world, y down).

export type GeoKind = "area" | "line" | "point";

export interface Geo {
  kind: GeoKind;
  /** Areas: rings (outer and holes, filled even-odd); lines: paths; points: one [x, y]. Flat x, y pairs in Mercator. */
  parts: Float64Array[];
  /** West, north, east, south in Mercator (x0 < x1, y0 < y1). */
  bbox: [number, number, number, number];
  /** Where the label goes, longitude and latitude. */
  anchor: [number, number];
  /** Distance from the anchor to the farthest vertex, in metres. */
  radiusM: number;
  circle: boolean;
}

const MAX_LAT = 85.05113;
const EARTH_M = 40_075_016.686;
const CIRCLE_STEPS = 64;
const MAX_VERTICES = 50_000;

export const mercX = (lon: number) => (lon + 180) / 360;
export function mercY(lat: number): number {
  const s = Math.sin((Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}
export const lonOf = (x: number) => x * 360 - 180;
export const latOf = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;

type Pos = [number, number];
type Raw = { type: "area" | "line"; parts: Pos[][] } | { type: "point"; at: Pos };

const isPos = (p: unknown): p is Pos =>
  Array.isArray(p) && p.length >= 2 && typeof p[0] === "number" && typeof p[1] === "number" && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const isLine = (l: unknown): l is Pos[] => Array.isArray(l) && l.length >= 2 && l.every(isPos);

function fromGeoJson(g: Record<string, unknown>): Raw | null {
  const c = g.coordinates;
  switch (g.type) {
    case "Point":
      return isPos(c) ? { type: "point", at: c } : null;
    case "LineString":
      return isLine(c) ? { type: "line", parts: [c] } : null;
    case "MultiLineString":
      return Array.isArray(c) && c.length && c.every(isLine) ? { type: "line", parts: c } : null;
    case "Polygon":
      return Array.isArray(c) && c.length && c.every(isLine) ? { type: "area", parts: c } : null;
    case "MultiPolygon":
      return Array.isArray(c) && c.length && c.every((p) => Array.isArray(p) && p.length && p.every(isLine)) ? { type: "area", parts: (c as Pos[][][]).flat() } : null;
    default:
      return null;
  }
}

const HEX = /^[0-9a-fA-F]+$/;

/** A hex WKB or EWKB geometry: points, lines, polygons and their multi forms; Z and M values are dropped. */
export function wkbGeometry(hex: string): Raw | null {
  if (hex.length < 10 || hex.length % 2 || !HEX.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const view = new DataView(bytes.buffer);
  let at = 0;
  let count = 0;
  const need = (n: number) => {
    if (at + n > bytes.length) throw new RangeError("short");
  };
  const header = () => {
    need(5);
    const order = bytes[at];
    if (order > 1) throw new RangeError("order");
    const le = order === 1;
    const raw = view.getUint32(at + 1, le);
    at += 5;
    let dims = 2;
    if (raw & 0x80_00_00_00) dims++;
    if (raw & 0x40_00_00_00) dims++;
    if (raw & 0x20_00_00_00) {
      need(4);
      at += 4;
    }
    let type = raw & 0x0f_ff_ff_ff;
    if (type > 1000) {
      dims += Math.floor(type / 1000) === 3 ? 2 : 1;
      type %= 1000;
    }
    return { le, type, dims };
  };
  const point = (le: boolean, dims: number): Pos => {
    need(dims * 8);
    const p: Pos = [view.getFloat64(at, le), view.getFloat64(at + 8, le)];
    at += dims * 8;
    if (!isPos(p)) throw new RangeError("range");
    return p;
  };
  const ring = (le: boolean, dims: number): Pos[] => {
    need(4);
    const n = view.getUint32(at, le);
    at += 4;
    count += n;
    if (count > MAX_VERTICES) throw new RangeError("size");
    return Array.from({ length: n }, () => point(le, dims));
  };
  const rings = (le: boolean, dims: number): Pos[][] => {
    need(4);
    const n = view.getUint32(at, le);
    at += 4;
    return Array.from({ length: n }, () => ring(le, dims));
  };
  const many = (le: boolean, read: () => Pos[][]): Pos[][] => {
    need(4);
    const n = view.getUint32(at, le);
    at += 4;
    return Array.from({ length: n }, read).flat();
  };
  const lines = (): Pos[][] => {
    const h = header();
    if (h.type !== 2) throw new RangeError("type");
    return [ring(h.le, h.dims)];
  };
  const areas = (): Pos[][] => {
    const h = header();
    if (h.type !== 3) throw new RangeError("type");
    return rings(h.le, h.dims);
  };
  try {
    const { le, type, dims } = header();
    let out: Raw | null = null;
    if (type === 1) out = { type: "point", at: point(le, dims) };
    else if (type === 2) out = { type: "line", parts: [ring(le, dims)] };
    else if (type === 3) out = { type: "area", parts: rings(le, dims) };
    else if (type === 5) out = { type: "line", parts: many(le, lines) };
    else if (type === 6) out = { type: "area", parts: many(le, areas) };
    if (!out || at !== bytes.length) return null;
    if (out.type !== "point" && !out.parts.some((p) => p.length >= 2)) return null;
    return out;
  } catch {
    return null;
  }
}

const object = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** A JSON object, or a JSON text of one; null otherwise. */
export function jsonObject(v: unknown): Record<string, unknown> | null {
  if (typeof v !== "string") return object(v);
  const t = v.trim();
  if (!t.startsWith("{")) return null;
  try {
    return object(JSON.parse(t));
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

function circleRing(center: Pos, radiusM: number): Pos[] {
  const cx = mercX(center[0]);
  const cy = mercY(center[1]);
  const r = radiusM / (EARTH_M * Math.max(0.01, Math.cos((center[1] * Math.PI) / 180)));
  return Array.from({ length: CIRCLE_STEPS + 1 }, (_, i) => {
    const a = (i / CIRCLE_STEPS) * Math.PI * 2;
    return [lonOf(cx + r * Math.cos(a)), latOf(cy + r * Math.sin(a))];
  });
}

/** Earth distance in metres, for radii. */
function metres(a: Pos, b: Pos): number {
  const r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r;
  const dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Twice the signed area of a ring and its centroid, in degrees. */
function ringCentroid(ring: Pos[]): { area: number; at: Pos } {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    a += f;
    cx += (ring[j][0] + ring[i][0]) * f;
    cy += (ring[j][1] + ring[i][1]) * f;
  }
  if (Math.abs(a) < 1e-14) {
    const n = ring.length;
    return { area: 0, at: [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n] };
  }
  return { area: a, at: [cx / (3 * a), cy / (3 * a)] };
}

function anchorOf(raw: Exclude<Raw, { type: "point" }>): Pos {
  if (raw.type === "line") {
    const longest = raw.parts.reduce((b, p) => (p.length > b.length ? p : b), raw.parts[0]);
    return longest[Math.floor(longest.length / 2)];
  }
  let best: { area: number; at: Pos } | null = null;
  for (const ring of raw.parts) {
    const c = ringCentroid(ring);
    if (!best || Math.abs(c.area) > Math.abs(best.area)) best = c;
  }
  return best!.at;
}

function toGeo(raw: Raw, circle: boolean): Geo | null {
  if (raw.type === "point") {
    const x = mercX(raw.at[0]);
    const y = mercY(raw.at[1]);
    return { kind: "point", parts: [Float64Array.of(x, y)], bbox: [x, y, x, y], anchor: raw.at, radiusM: 0, circle: false };
  }
  const parts = raw.parts.filter((p) => p.length >= (raw.type === "area" ? 3 : 2));
  if (!parts.length) return null;
  const anchor = anchorOf({ type: raw.type, parts });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, far = 0;
  const flat = parts.map((p) => {
    const out = new Float64Array(p.length * 2);
    p.forEach((q, i) => {
      const x = mercX(q[0]);
      const y = mercY(q[1]);
      out[i * 2] = x;
      out[i * 2 + 1] = y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    });
    return out;
  });
  for (const p of parts[0]) far = Math.max(far, metres(anchor, p));
  return { kind: raw.type, parts: flat, bbox: [x0, y0, x1, y1], anchor, radiusM: far, circle };
}

function radiusOf(...from: (Record<string, unknown> | null)[]): number | null {
  for (const o of from) {
    const r = num(o?.radius_m ?? o?.radiusM ?? o?.radius);
    if (r !== null && r > 0) return r;
  }
  return null;
}

function readCell(cell: unknown, extra: ReturnType<typeof jsonObject>): { raw: Raw; props: ReturnType<typeof jsonObject> } | null {
  if (typeof cell === "string" && !cell.trimStart().startsWith("{")) {
    const raw = wkbGeometry(cell.trim());
    return raw ? { raw, props: extra } : null;
  }
  const o = jsonObject(cell);
  if (!o) return null;
  const feature = o.type === "Feature";
  const geom = feature ? object(o.geometry) : o;
  const raw = geom ? fromGeoJson(geom) : null;
  if (!raw) return null;
  return { raw, props: feature ? { ...object(o.properties), ...extra } : extra };
}

/**
 * A shape from a geometry cell: a GeoJSON Feature or geometry (object or JSON text) or hex WKB.
 * `extra` is an optional properties cell. A Point with a radius, or a Polygon whose properties say
 * `shape: "circle"` with `center` and `radius_m`, becomes a circle.
 */
export function parseGeometry(cell: unknown, extra?: unknown): Geo | null {
  const read = readCell(cell, jsonObject(extra));
  if (!read) return null;
  const { raw, props } = read;
  const circle = props?.shape === "circle";
  if (raw.type === "point") {
    const r = radiusOf(props);
    return r ? toGeo({ type: "area", parts: [circleRing(raw.at, r)] }, true) : toGeo(raw, false);
  }
  if (raw.type === "area" && circle) {
    const r = radiusOf(props);
    const center = props?.center;
    if (r && isPos(center)) return toGeo({ type: "area", parts: [circleRing(center, r)] }, true);
  }
  return toGeo(raw, circle && raw.type === "area");
}

/** Squared distance from (px, py) to the segment from the origin to (dx, dy), `len` its squared length. */
function segmentDistance2(px: number, py: number, dx: number, dy: number, len: number): number {
  if (len === 0) return px * px + py * py;
  const k = Math.max(0, Math.min(1, (px * dx + py * dy) / len));
  const ex = px - k * dx, ey = py - k * dy;
  return ex * ex + ey * ey;
}

/** Douglas–Peucker on flat x, y pairs: points within `tol` of the simplified line are dropped; ends stay. */
export function simplify(flat: Float64Array, tol: number, closed: boolean): Float64Array {
  const n = flat.length / 2;
  if (n <= (closed ? 4 : 2) || tol <= 0) return flat;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const t2 = tol * tol;
  const stack: number[] = [0, n - 1];
  while (stack.length) {
    const b = stack.pop()!;
    const a = stack.pop()!;
    const ax = flat[a * 2], ay = flat[a * 2 + 1];
    const dx = flat[b * 2] - ax, dy = flat[b * 2 + 1] - ay;
    const len = dx * dx + dy * dy;
    let worst = -1, far = t2;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance2(flat[i * 2] - ax, flat[i * 2 + 1] - ay, dx, dy, len);
      if (d > far) {
        far = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push(a, worst, worst, b);
    }
  }
  return kept(flat, keep, closed);
}

/** The pairs `keep` marks, or `flat` itself when a closed ring would keep fewer than 4. */
function kept(flat: Float64Array, keep: Uint8Array, closed: boolean): Float64Array {
  let count = 0;
  for (const k of keep) count += k;
  if (closed && count < 4) return flat;
  const out = new Float64Array(count * 2);
  for (let i = 0, j = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    out[j++] = flat[i * 2];
    out[j++] = flat[i * 2 + 1];
  }
  return out;
}

/** True when Mercator point (x, y) is inside the area, holes excluded (even-odd). */
export function inArea(g: Geo, x: number, y: number): boolean {
  const [x0, y0, x1, y1] = g.bbox;
  if (g.kind !== "area" || x < x0 || x > x1 || y < y0 || y > y1) return false;
  let inside = false;
  for (const p of g.parts) {
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = p[i * 2], yi = p[i * 2 + 1], xj = p[j * 2], yj = p[j * 2 + 1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Squared distance from (x, y) to the nearest segment of a line shape, in Mercator. */
export function lineDistance2(g: Geo, x: number, y: number): number {
  let best = Infinity;
  for (const p of g.parts) {
    for (let i = 2; i < p.length; i += 2) {
      const ax = p[i - 2], ay = p[i - 1], dx = p[i] - ax, dy = p[i + 1] - ay;
      const len = dx * dx + dy * dy;
      const k = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len)) : 0;
      const ex = x - ax - k * dx, ey = y - ay - k * dy;
      best = Math.min(best, ex * ex + ey * ey);
    }
  }
  return best;
}
