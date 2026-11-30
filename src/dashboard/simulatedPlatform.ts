// The browser build's stand-in for the ModularIoT organisation API: the map
// endpoints with the platform's field names, and the native side's shaping.
import type { ParameterValue } from "./server";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Row = Record<string, Json>;

const TEXT_MAX = 2048;
const LIST_MAX = 100;
/** A GeoJSON geometry's text may run to this many characters, with coordinates rounded to 6 decimals. */
export const GEOMETRY_MAX = 65_536;
const fits = (s: string) => [...s].length <= TEXT_MAX;
const GEOMETRY_TYPES = new Set(["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon"]);

const isGeometry = (v: Json): v is { [k: string]: Json } =>
  !!v && typeof v === "object" && !Array.isArray(v) && typeof v.type === "string" && GEOMETRY_TYPES.has(v.type) && Array.isArray(v.coordinates);

const round6 = (v: Json): Json => {
  if (typeof v === "number") return Math.round(v * 1e6) / 1e6;
  return Array.isArray(v) ? v.map(round6) : v;
};

/** Longitude and latitude of a hex WKB or EWKB 2D point. */
export function wkbPoint(hex: string): [number, number] | null {
  if (!(hex.length === 42 || hex.length === 50) || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2).map((_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  if (bytes[0] > 1) return null;
  const le = bytes[0] === 1;
  const view = new DataView(bytes.buffer);
  const kind = view.getUint32(1, le);
  const start = kind & 0x20_00_00_00 ? 9 : 5;
  if ((kind & ~0x20_00_00_00) !== 1 || bytes.length !== start + 16) return null;
  const lon = view.getFloat64(start, le);
  const lat = view.getFloat64(start + 8, le);
  return Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90 ? [lon, lat] : null;
}

/** Hex EWKB of a point with SRID 4326, as the platform sends `location`. */
export function ewkb(lon: number, lat: number): string {
  const view = new DataView(new ArrayBuffer(25));
  view.setUint8(0, 1);
  view.setUint32(1, 0x20_00_00_01, true);
  view.setUint32(5, 4326, true);
  view.setFloat64(9, lon, true);
  view.setFloat64(17, lat, true);
  return [...new Uint8Array(view.buffer)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function leaf(v: Json): Json {
  const nested = Array.isArray(v) ? v.length > LIST_MAX || v.some((i) => typeof i === "object" && i !== null) : typeof v === "object" && v !== null;
  if (!nested) return v;
  if (isGeometry(v)) {
    const text = JSON.stringify({ type: v.type, coordinates: round6(v.coordinates) });
    return text.length <= GEOMETRY_MAX ? text : null;
  }
  const text = JSON.stringify(v);
  return fits(text) ? text : null;
}

function flatten(row: Row): Row {
  const out: Row = {};
  const put = (key: string, v: Json) => {
    const point = typeof v === "string" ? wkbPoint(v) : null;
    if (point) {
      out[`${key}.lon`] = point[0];
      out[`${key}.lat`] = point[1];
    }
    out[key] = leaf(v);
  };
  for (const [key, v] of Object.entries(row)) {
    if (v && typeof v === "object" && !Array.isArray(v) && !isGeometry(v)) for (const [field, inner] of Object.entries(v as Record<string, Json>)) put(`${key}.${field}`, inner);
    else put(key, v);
  }
  return out;
}

const upstream = (message: string, status?: number, stage = "http") => Object.assign(new Error(message), { kind: "upstream", stage, ...(status ? { status } : {}) });

function listOf(v: Json): Json[] | null {
  if (Array.isArray(v)) return v;
  if (v && typeof v === "object") return [v];
  return v === null ? [] : null;
}

/** dashboard-core's `run::shape`: the value at `rows`, an object as one row, objects other than geometries flattened one level. */
export function shape(body: Json, rows?: string): Row[] {
  let v = body;
  if (rows) {
    for (const key of rows.split(".")) {
      if (!v || typeof v !== "object" || Array.isArray(v) || !(key in v)) throw upstream(`The answer has no "${rows}"`);
      v = v[key];
    }
  }
  const items = listOf(v);
  if (!items) throw upstream("The answer is not a list of rows or one object");
  return items.map((item) => (item && typeof item === "object" && !Array.isArray(item) ? flatten(item) : (item as unknown as Row)));
}

const SEGMENT = /^[A-Za-z0-9_.~-]+$/;
const PLACEHOLDER = /^\{([A-Za-z_]\w{0,127})\}$/;

/** The path's segments with `{name}` filled, as dashboard-core checks them; the names used. */
export function resolvePath(path: string, values: Record<string, ParameterValue | undefined>): { segments: string[]; used: string[] } {
  const raw = path.replace(/^\//, "");
  const bad = () => Object.assign(new Error('"path" must be a relative path such as rpc/trips_by_day: segments of letters, digits, _ . ~ - or a {parameter}, without .., ? or #'), { kind: "invalid" });
  if (!raw || raw.length > 1024) throw bad();
  const segments: string[] = [];
  const used: string[] = [];
  for (const s of raw.split("/")) {
    const name = PLACEHOLDER.exec(s)?.[1];
    if (name) {
      const value = values[name];
      if (value === undefined || value === null) throw Object.assign(new Error(`"${name}" is required: the path uses it`), { kind: "invalid" });
      const text = String(value);
      if (!text.trim() || [...text].length > 256 || text === "." || text === ".." || /[/\\\p{Cc}]/u.test(text)) {
        throw Object.assign(new Error(String.raw`"${name}" goes in the path: one segment of 1 to 256 characters, without / or \, and not . or ..`), { kind: "invalid" });
      }
      segments.push(text);
      used.push(name);
    } else if (!SEGMENT.test(s) || s === "." || s === "..") throw bad();
    else segments.push(s);
  }
  return { segments, used };
}

const PLACES: [string, number, number][] = [
  ["Santiago centro", -70.6506, -33.4378],
  ["Maipú", -70.7574, -33.5108],
  ["Puente Alto", -70.5757, -33.6117],
  ["Quilicura", -70.7298, -33.3654],
  ["Pudahuel", -70.7814, -33.4428],
  ["San Bernardo", -70.7004, -33.5922],
  ["Lampa", -70.8768, -33.2853],
  ["Colina", -70.6747, -33.2014],
];
/** Where units past the first UNITS run: ports and cities along the coast, for a fleet scaled up in the browser build. */
const COAST: [string, number, number][] = [
  ["Lima", -77.0428, -12.0464],
  ["Arequipa", -71.5375, -16.409],
  ["Arica", -70.3126, -18.4783],
  ["Iquique", -70.1357, -20.2133],
  ["Antofagasta", -70.4, -23.65],
  ["Copiapó", -70.3314, -27.3668],
  ["La Serena", -71.2542, -29.9027],
  ["Valparaíso", -71.6127, -33.0472],
  ["San Antonio", -71.6123, -33.5933],
  ["Rancagua", -70.7397, -34.1708],
  ["Talca", -71.6554, -35.4264],
  ["Concepción", -73.0498, -36.827],
  ["Temuco", -72.5904, -38.7359],
  ["Puerto Montt", -72.9424, -41.4693],
];
const CARRIERS = ["Transportes Andes", "Logística Sur", "Carga Norte"];
/** `gps_provider` is the official name of the integration that sent the frame. */
const PROVIDERS = ["GPS_Norte", "rastreo-sur", "Satelital Centro"];
/** The evaluator's symptom names, in English as the platform stores them. */
const SYMPTOMS = ["Speed Limit", "Route Deviation", "Risk Zone Stop", "Night Driving", "Continuous drive check"];
const UNITS = 24;

/** Units the simulator sends: 24, or `trama:sim-units` (up to 5,000) to try a large fleet. */
function unitCount(): number {
  try {
    const n = Number(globalThis.localStorage?.getItem("trama:sim-units"));
    return Number.isInteger(n) && n > 0 ? Math.min(5000, n) : UNITS;
  } catch {
    return UNITS;
  }
}
const STEP_MS = 10_000;

function noise(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

interface Unit {
  id: string;
  lon: number;
  lat: number;
  speed: number;
  heading: number;
  limit: number;
  offline: boolean;
  /** Engine sensor: true, false, or null when the device reports none (the platform then says "Off"). */
  engine: boolean | null;
  /** symptoms_condition: 0 stable, 1–4 rising, 6 under treatment. */
  condition: number;
  /** speed_limit_condition: null in the evaluator's case mode; 0–4 from the GPS database's speed symptoms. */
  speedLevel: number | null;
  at: string;
}

const spread = (u: number) => (u % 3 === 0 ? 1.2 : 0.15);

function unitAt(u: number, now: number): Unit {
  const step = Math.floor(now / STEP_MS);
  const [, lon0, lat0] = u < UNITS ? PLACES[u % PLACES.length] : COAST[u % COAST.length];
  const offline = u % 11 === 7;
  let engine: boolean | null = true;
  if (u % 9 === 4) engine = false;
  else if (u % 13 === 6) engine = null;
  const parked = engine !== true;
  const t = offline ? step - 400 : step;
  const angle = parked ? u * 0.7 : (u * 0.7 + t * 0.012) % (Math.PI * 2);
  const radius = u < UNITS ? 0.01 + (u % 5) * 0.004 : 0.02 + noise(u) * spread(u);
  const speed = parked ? 0 : Math.round(30 + 60 * noise(u * 31 + t));
  const condition = [0, 0, 0, 1, 0, 2, 0, 3, 6, 0, 1, 4][u % 12];
  const speedLevel = [null, null, 1, null, 3, null, 0, null, 4, null, 2, null][(u + Math.floor(u / 12)) % 12];
  return {
    id: `${String.fromCodePoint(65 + (u % 26))}${String.fromCodePoint(66 + ((u * 7) % 24))}${u < UNITS ? String(1000 + u * 37).slice(-4) : String(u).padStart(4, "0")}`,
    lon: lon0 + radius * Math.cos(angle),
    lat: lat0 + radius * Math.sin(angle),
    speed,
    heading: Math.round(((angle * 180) / Math.PI + 90) % 360),
    limit: u % 3 === 0 ? 60 : 90,
    offline,
    engine,
    condition,
    speedLevel,
    at: new Date(t * STEP_MS).toISOString(),
  };
}

function signalOf(u: Unit, now: number): Row {
  if (!u.offline) return { state: "online", last_frame_at: u.at, silence_s: 10, expected_s: 120 };
  const silence = Math.round((now - Date.parse(u.at)) / 1000);
  return { state: "offline", offline_since: u.at, last_frame_at: u.at, silence_s: silence, expected_s: 120 };
}

/** One row of the positions answer, with the field names and values the platform sends. */
function position(i: number, now: number): Row {
  const u = unitAt(i, now);
  const symptoms = u.condition ? [{ symptom_name: SYMPTOMS[i % SYMPTOMS.length], icu_condition: u.condition }] : [];
  const onTrip = (i + Math.floor(i / 12)) % 4 !== 3;
  const row: Row = {
    trip_id: onTrip ? `V-${20500 + i}` : null,
    driver_name: onTrip ? `Conductor ${i + 1}` : null,
    carrier_name: onTrip ? CARRIERS[i % CARRIERS.length] : null,
    start_time: onTrip ? new Date(Date.parse(u.at) - 3_600_000).toISOString() : null,
    estimated_arrival_time: null,
    asset_id: u.id,
    route: onTrip ? `${PLACES[i % PLACES.length][0]} - ${PLACES[(i + 3) % PLACES.length][0]}` : " - ",
    timestamp: u.at,
    location: ewkb(u.lon, u.lat),
    speed: u.speed,
    is_moving: u.speed > 0,
    heading: u.heading,
    request_id: `r-${i}-${Date.parse(u.at)}`,
    engine_status: u.engine === true ? "On" : "Off",
    speed_limit_condition: u.speedLevel,
    symptoms_condition: u.condition,
    associate_symptoms: symptoms,
    gps_provider: PROVIDERS[i % PROVIDERS.length],
    in_trip: onTrip,
    signal: signalOf(u, now),
  };
  if (u.speedLevel !== null) {
    row.speed_limit = u.limit;
    row.speed_limit_source = "osm";
    row.speed_limit_zone = u.limit === 60 ? "urbana" : "interurbana";
  }
  return row;
}

function positions(now: number): Row[] {
  return Array.from({ length: unitCount() }, (_, i) => position(i, now));
}

const notFound = () => upstream("La plataforma no encontró este recurso en la organización activa.", 404);

/** `trama:sim-places`: how many geofences the simulator sends (up to 4,000), or "forbidden" for a user without places:view. */
function placesSetting(): { count: number; forbidden: boolean } {
  try {
    const v = globalThis.localStorage?.getItem("trama:sim-places") ?? "";
    if (v === "forbidden") return { count: 0, forbidden: true };
    const n = Number(v);
    return { count: Number.isInteger(n) && n > 0 ? Math.min(4000, n) : 300, forbidden: false };
  } catch {
    return { count: 300, forbidden: false };
  }
}

const PLACE_COLORS = [null, "#1C64F2", "#0E9F6E", "#E3A008", "#E02424", "#7E3AF2", null];
const PLACE_NAMES = ["Bodega", "Centro de distribución", "Planta", "Patio", "Zona de descarga", "Terminal", "Base", "Punto de control"];

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** A rough polygon around (lon, lat) with `n` vertices and a radius of about `m` metres. */
function blob(lon: number, lat: number, m: number, n: number, seed: number): number[][] {
  const dLat = m / 111_320;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  const ring = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    const k = 0.7 + 0.3 * noise(seed * 17 + i);
    return [r6(lon + Math.cos(a) * dLon * k), r6(lat + Math.sin(a) * dLat * k)];
  });
  return [...ring, ring[0]];
}

function circle(lon: number, lat: number, m: number): number[][] {
  const dLat = m / 111_320;
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  return Array.from({ length: 49 }, (_, i) => [r6(lon + Math.cos((i / 48) * Math.PI * 2) * dLon), r6(lat + Math.sin((i / 48) * Math.PI * 2) * dLat)]);
}

/** Where place `i` is and about how large. */
function spot(i: number): { lon: number; lat: number; metres: number } {
  const home = i % 5 === 4 ? COAST[i % COAST.length] : PLACES[i % PLACES.length];
  const spread = i % 5 === 4 ? 0.25 : 0.18;
  return { lon: home[1] + (noise(i * 3 + 1) - 0.5) * spread * 2, lat: home[2] + (noise(i * 7 + 2) - 0.5) * spread * 2, metres: 120 + noise(i * 11) * 900 };
}

function placeName(kind: string, i: number, name: string): string {
  if (kind === "inner_geofence") return `Andén ${(i % 6) + 1}`;
  return kind === "route" ? `Ruta ${i + 1}` : name;
}

/** One place, with the fields `PlaceView` has; `i` picks its kind: polygons, some with holes, circles, inner geofences and routes. */
function place(i: number, total: number): Row {
  const { lon, lat, metres } = spot(i);
  let kind = "geofence";
  let parentId: string | null = null;
  let geojson: Json;
  const routes = Math.round(total * 0.08);
  const inners = Math.round(total * 0.12);
  if (i < routes) {
    kind = "route";
    const steps = 6 + (i % 20);
    const coords = Array.from({ length: steps }, (_, k) => [r6(lon + k * 0.01 + Math.sin(k + i) * 0.004), r6(lat + Math.cos(k * 0.7 + i) * 0.006 - k * 0.004)]);
    geojson = { type: "Feature", properties: { kind: "route", width_m: 50, waypoints: [] }, geometry: { type: "LineString", coordinates: coords } };
  } else if (i < routes + inners) {
    kind = "inner_geofence";
    const parent = routes + inners + ((i - routes) % Math.max(1, Math.round(total * 0.05)));
    parentId = uuid(parent + 1);
    const p = spot(parent);
    const a = noise(i * 5) * Math.PI * 2;
    const off = (p.metres * 0.4) / 111_320;
    const clon = p.lon + (Math.cos(a) * off) / Math.cos((p.lat * Math.PI) / 180);
    const clat = p.lat + Math.sin(a) * off;
    geojson = { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [blob(clon, clat, Math.min(90, p.metres * 0.22), 7, i)] } };
  } else if (i % 9 === 0) {
    geojson = { type: "Feature", properties: { shape: "circle", center: [r6(lon), r6(lat)], radius_m: Math.round(metres) }, geometry: { type: "Polygon", coordinates: [circle(lon, lat, metres)] } };
  } else if (i % 13 === 0) {
    geojson = { type: "Feature", properties: { radius_m: Math.round(metres * 0.6) }, geometry: { type: "Point", coordinates: [r6(lon), r6(lat)] } };
  } else {
    const outer = blob(lon, lat, metres, i % 50 === 1 ? 140 : 8 + (i % 24), i);
    const rings = i % 7 === 0 ? [outer, blob(lon, lat, metres * 0.35, 6, i + 1).reverse()] : [outer];
    geojson = { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rings } };
  }
  const name = `${PLACE_NAMES[i % PLACE_NAMES.length]} ${i + 1}`;
  return {
    id: uuid(i + 1),
    kind,
    parentId,
    externalCode: `G-${String(i + 1).padStart(4, "0")}`,
    name: placeName(kind, i, name),
    icon: null,
    color: PLACE_COLORS[i % PLACE_COLORS.length],
    address: null,
    categories: { selectable: false, values: [] },
    metadata: {},
    geojson,
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: null,
    currentVersion: "1",
    createdAt: "2026-01-01T00:00:00Z",
    createdBy: "sistema",
    updatedAt: "2026-01-01T00:00:00Z",
    updatedBy: "sistema",
    inners: null,
  };
}

const PLACE_KINDS = new Set(["geofence", "inner_geofence", "route"]);

/** `places/items`: the organisation's places, `page` (0-based) of `size` (1 to 2,000, default 500), optionally of one `kind`. */
function places(params: Record<string, unknown>): Json {
  const { count, forbidden } = placesSetting();
  if (forbidden) throw upstream("Tu usuario no tiene permiso para ver los lugares de esta organización.", 403, "auth");
  const size = params.size === undefined ? 500 : Number(params.size);
  const page = params.page === undefined ? 0 : Number(params.page);
  if (!Number.isInteger(size) || size < 1 || size > 2000 || !Number.isInteger(page) || page < 0) throw upstream("The target answered 400", 400);
  const kind = typeof params.kind === "string" && PLACE_KINDS.has(params.kind) ? params.kind : null;
  const all = Array.from({ length: count }, (_, i) => place(i, count)).filter((p) => !kind || p.kind === kind);
  return all.slice(page * size, page * size + size);
}

/** The answer of `GET /api/v1/orgs/{org}/<segments>?<params>`, as the platform sends it. */
export function platformAnswer(segments: string[], now = Date.now(), params: Record<string, unknown> = {}): Json {
  const path = segments.join("/");
  if (path === "places/items") return places(params);
  const all = positions(now);
  if (path === "control-tower/map/positions") return all;
  if (path === "control-tower/map/summary") {
    const offline = all.filter((p) => (p.signal as Row).state === "offline").length;
    return { total_assets: all.length, in_trip: all.filter((p) => p.in_trip).length, offline, with_symptoms: all.filter((p) => (p.symptoms_condition as number) > 0).length };
  }
  if (path === "control-tower/map/conditions") {
    const names = ["Stable", "Under Observation", "Compromised condition", "Critical condition", "Code Black"];
    return Object.fromEntries(names.map((n, level) => [n, all.filter((p) => p.symptoms_condition === level).length]));
  }
  const [a, b, c, asset, last] = segments;
  if (a === "control-tower" && b === "map" && c === "assets" && last === "signal" && segments.length === 5) {
    const found = all.find((p) => p.asset_id === asset);
    if (!found) throw notFound();
    return found.signal;
  }
  throw notFound();
}
