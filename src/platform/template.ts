// "Vista geográfica": the platform's fleet map on the ModularIoT connection, as board nodes.
import { newId, PILL, VIEW_GAP, type BoardEdge, type BoardNode, type BoardQuery, type LiveView } from "../board/document";
import { queryNode, viewNode } from "../board/query";
import { EMPTY_FILTER, FILTER_SIZE } from "../board/filter";
import { PLATFORM_CONNECTION_ID } from "./config";

export const GEO_TEMPLATE_ID = "plantilla-vista-geografica";
export const POSITIONS_PATH = "control-tower/map/positions";
export const SIGNAL_PATH = "control-tower/map/assets/{unidad}/signal";
export const PLACES_PATH = "places/items";

/** The places catalogue as one query: every page of 500 (the platform's default), refreshed every 10 minutes. */
export const PLACES_QUERY: Omit<BoardQuery, "connectionId"> = {
  kind: "HTTP_GET",
  path: PLACES_PATH,
  paging: { page: "page", size: "size", pageSize: 500 },
  parameters: [],
  refresh: { everySeconds: 600, timeoutSeconds: 60 },
  title: "Geocercas",
};

/** The map layer of the places query: polygons, circles and inner geofences as areas, routes as lines. */
export const PLACES_LAYER = {
  name: "Geocercas",
  kind: "shapes",
  columns: { geometry: "geojson.geometry", properties: "geojson.properties", key: "id", label: "name", color: "color", kind: "kind", parent: "parentId" },
  detail: {
    columns: ["externalCode", "kind", "address", "updatedAt"],
    fields: [
      { column: "externalCode", label: "Código" },
      { column: "kind", label: "Tipo", values: [{ value: "geofence", text: "Geocerca" }, { value: "inner_geofence", text: "Geocerca interior" }, { value: "route", text: "Trayecto" }] },
      { column: "address", label: "Dirección" },
      { column: "updatedAt", label: "Actualizada", format: "datetime" },
    ],
  },
} as const;

/** symptoms_condition with the platform's names: 0 stable, 1 under observation, 2 compromised, 3 critical, 4 code black, 6 under treatment. */
export const CONDITION_RULES = [
  { min: 0, max: 1, state: "ok", label: "Estable" },
  { min: 1, max: 2, state: "aviso", label: "En observación" },
  { min: 2, max: 3, state: "aviso", label: "Condición comprometida" },
  { min: 3, max: 4, state: "critico", label: "Condición crítica" },
  { min: 4, max: 5, state: "critico", label: "Código negro" },
  { min: 6, max: 7, state: "aviso", label: "Tratamiento" },
] as const;

/**
 * The platform's pin: colour from speed_limit_condition, badge from symptoms_condition. Its web app
 * derives lost_signal (signal.state offline at the newest frame) and engine_off (sensors.engine_status,
 * else engine_status, reads false, 0 or off) from the positions answer; these flags do the same.
 */
export const MARKER = {
  style: "modulariot",
  speed: "speed_limit_condition",
  condition: "symptoms_condition",
  lostSignal: { column: "signal.state", values: ["offline"], label: "Sin señal", newest: "signal.last_frame_at", since: "signal.offline_since" },
  engineOff: { column: "sensors.engine_status", fallback: ["engine_status"], values: ["false", "0", "off"], label: "Motor apagado" },
} as const;

/** The platform's trip filter: `in_trip` is not drawn on the pin, so the map declares it as a facet. */
export const TRIP_FACET = {
  column: "in_trip",
  label: "Estados de viaje",
  glyph: "trip",
  options: [
    { label: "Con viaje", values: ["true"], color: "#2563EB" },
    { label: "Sin viaje", values: ["false"], color: "#DC2626" },
  ],
} as const;

/** The platform's English symptom names in its Spanish strings. */
const SYMPTOM_NAMES: [string, string][] = [
  ["Continuous drive check", "Conducción máxima continua"],
  ["Route Deviation", "Desviación de ruta"],
  ["Off Hours Driving", "Conducción fuera de horario"],
  ["Speed Limit Standard", "Exceso de límite de velocidad"],
  ["Double Driver Rotation Check", "Validación cambio doble conductor"],
  ["Risk Zone Stop", "Detención en zona de riesgo"],
  ["Lost Signal", "Perdida de reportabilidad GPS"],
  ["Speed Limit", "Exceso de límite de velocidad"],
  ["Check Load Securing Absence", "Ausencia de Amarre y Sujeción"],
  ["Continuous resting check", "Incumplimiento de descanso nocturno"],
  ["Night Risk Stay", "Pernoctación en zona de riesgo"],
  ["Night Driving", "Conducción nocturna"],
  ["Bad Sign", "Mala señal"],
  ["Speed Limit Custom", "Exceso de límite de velocidad"],
  ["Deviation_Eta_Late", "Plan de Ruta Atrasado"],
  ["Deviation_Eta_Early", "Plan de Ruta Adelantado"],
  ["Fatigue And Drowsiness", "Fatiga y Somnolencia"],
  ["Fatigue And Drowsiness Sensor", "Sensor de Fatiga y Somnolencia"],
];

/** The platform's pin popup, in its order and words. */
export const POPUP_COLUMNS = ["asset_id", "timestamp", "trip_id", "engine_status", "signal.state", "symptoms_condition", "associate_symptoms", "speed", "speed_limit", "speed_limit_source", "gps_provider"];

const SIGNAL_STATES = [
  { value: "online", text: "Con señal", state: "ok" },
  { value: "offline", text: "Sin señal", state: "inactivo" },
  { value: "unknown", text: "Sin datos del detector" },
] as const;

export const POPUP_FIELDS = [
  { column: "asset_id", label: "Patente" },
  { column: "timestamp", label: "Fecha y hora", format: "datetime" },
  { column: "trip_id", label: "Viaje" },
  { column: "engine_status", label: "Motor", values: [{ value: "off", text: "Motor apagado", state: "inactivo" }, { value: "false", text: "Motor apagado", state: "inactivo" }, { value: "0", text: "Motor apagado", state: "inactivo" }, { value: "on", text: "" }, { value: "true", text: "" }, { value: "1", text: "" }] },
  { column: "signal.state", label: "Estado de señal", with: "signal.offline_since", values: [{ value: "offline", text: "Sin señal", state: "inactivo" }, { value: "online", text: "" }, { value: "unknown", text: "" }] },
  { column: "symptoms_condition", label: "Condición", format: "pill", values: CONDITION_RULES.map((r) => ({ value: String(r.min), text: r.label, state: r.state })) },
  { column: "associate_symptoms", label: "Síntomas activos", format: "list", item: "symptom_name", values: SYMPTOM_NAMES.map(([value, text]) => ({ value, text })) },
  { column: "speed", label: "Velocidad", unit: "km/h", limit: "speed_limit" },
  { column: "speed_limit", label: "Límite de velocidad", unit: "km/h", with: "speed_limit_zone" },
  { column: "speed_limit_source", label: "Fuente del límite", format: "words" },
  { column: "gps_provider", label: "Proveedor de GPS", format: "words" },
  { column: "state", label: "Estado de señal", format: "pill", values: SIGNAL_STATES.map((v) => ({ ...v })) },
  { column: "offline_since", label: "Sin señal desde", format: "relative" },
  { column: "last_frame_at", label: "Último reporte", format: "relative" },
  { column: "silence_s", label: "Silencio actual", format: "duration" },
  { column: "expected_s", label: "Silencio esperado", format: "duration" },
];

const TABLE_COLUMNS = ["asset_id", "timestamp", "speed", "engine_status", "signal.state", "symptoms_condition", "trip_id", "driver_name", "carrier_name", "gps_provider"];

export interface Template {
  queries: Record<string, BoardQuery>;
  nodes: BoardNode[];
  edges: BoardEdge[];
  size: { w: number; h: number };
}

const MAP = { w: 720, h: 460 };
const TABLE = { w: 720, h: 320 };

/** The nodes at `x`, `y`, painted from `z`. */
export function geoTemplate(x: number, y: number, z: number): Template {
  const positionsId = newId("q");
  const signalId = newId("q");
  const placesId = newId("q");
  const places: BoardQuery = { connectionId: PLATFORM_CONNECTION_ID, ...structuredClone(PLACES_QUERY) } as BoardQuery;
  const positions: BoardQuery = { connectionId: PLATFORM_CONNECTION_ID, kind: "HTTP_GET", path: POSITIONS_PATH, parameters: [], refresh: { everySeconds: 30 }, title: "Posiciones de la flota" };
  const signal: BoardQuery = {
    connectionId: PLATFORM_CONNECTION_ID,
    kind: "HTTP_GET",
    path: SIGNAL_PATH,
    parameters: [{ name: "unidad", type: "string", required: true }],
    refresh: { everySeconds: 300 },
    title: "Señal de la unidad",
    paused: true,
  };
  const map: LiveView = {
    kind: "map",
    spec: {
      key: "asset_id",
      lat: "location.lat",
      lon: "location.lon",
      time: "timestamp",
      heading: "heading",
      value: "symptoms_condition",
      label: "Vista geográfica",
      rules: CONDITION_RULES.map((r) => ({ ...r })),
      marker: structuredClone(MARKER),
      facets: [structuredClone(TRIP_FACET)],
      trail: 10,
      detail: { columns: POPUP_COLUMNS, lookup: { query: signalId, parameter: "unidad" }, fields: structuredClone(POPUP_FIELDS) },
    },
  };
  const table: LiveView = {
    kind: "table",
    spec: { key: "asset_id", value: "symptoms_condition", columns: TABLE_COLUMNS, sort: "symptoms_condition", desc: true, label: "Unidades", rules: CONDITION_RULES.map((r) => ({ ...r })) },
  };
  const qx = x;
  const fx = x + PILL.w + VIEW_GAP;
  const vx = fx + FILTER_SIZE.w + VIEW_GAP;
  const pos = queryNode(positionsId, qx, y, z, false);
  const sig = queryNode(signalId, qx, y + PILL.h + 40, z + 1, false);
  const geo = queryNode(placesId, qx, y + (PILL.h + 40) * 2, z + 1, false);
  map.spec.layers = [{ source: geo.id, ...structuredClone(PLACES_LAYER) }];
  const filter: BoardNode = { id: newId("n"), kind: "filter", x: fx, y: y + (PILL.h - FILTER_SIZE.h) / 2, ...FILTER_SIZE, z: z + 1, spec: structuredClone(EMPTY_FILTER) };
  const mapNode = viewNode(map, vx, y, MAP.w, MAP.h, z + 2);
  const tableNode = viewNode(table, vx, y + MAP.h + 40, TABLE.w, TABLE.h, z + 3);
  const edge = (from: string, to: string): BoardEdge => ({ id: newId("e"), from, to });
  return {
    queries: { [positionsId]: positions, [signalId]: signal, [placesId]: places },
    nodes: [pos, sig, geo, filter, mapNode, tableNode],
    edges: [edge(pos.id, filter.id), edge(filter.id, mapNode.id), edge(filter.id, tableNode.id), edge(geo.id, mapNode.id)],
    size: { w: vx - x + MAP.w, h: MAP.h + 40 + TABLE.h },
  };
}

/** The template with no query refreshing faster than every `seconds`. */
export function withRefreshFloor(t: Template, seconds: number): Template {
  const queries = Object.fromEntries(
    Object.entries(t.queries).map(([id, q]) => [id, { ...q, refresh: { ...q.refresh, everySeconds: Math.max(q.refresh.everySeconds, seconds) } }]),
  );
  return { ...t, queries };
}
