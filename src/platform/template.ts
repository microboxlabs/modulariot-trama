// "Vista geográfica": the platform's fleet map on the ModularIoT connection, as board nodes.
import { newId, PILL, VIEW_GAP, type BoardEdge, type BoardNode, type BoardQuery, type LiveView } from "../board/document";
import { queryNode, viewNode } from "../board/query";
import { FILTER_SIZE, type FilterSpec } from "../board/filter";
import { PLATFORM_CONNECTION_ID } from "./config";

export const GEO_TEMPLATE_ID = "plantilla-vista-geografica";
export const POSITIONS_PATH = "control-tower/map/positions";
export const SIGNAL_PATH = "control-tower/map/assets/{unidad}/signal";

/** symptoms_condition: 0 stable, 1 under observation, 2 compromised, 3 critical, 4 code black. */
export const CONDITION_RULES = [
  { min: 0, max: 1, state: "ok" },
  { min: 1, max: 2, state: "aviso" },
  { min: 2, max: null, state: "critico" },
] as const;

/** The platform greys a pin whose signal is lost or whose engine is off. */
export const INACTIVE = [
  { column: "signal.state", values: ["offline"], label: "Sin señal" },
  { column: "sensors.engine_status", values: ["false"], label: "Motor apagado" },
];

/** What the platform's pin popup shows that the positions answer has. */
export const POPUP_COLUMNS = ["trip_id", "timestamp", "signal.state", "signal.offline_since", "symptoms_condition", "associate_symptoms", "speed", "speed_limit", "speed_limit_zone", "telcom_gps_provider"];

const TABLE_COLUMNS = ["asset_id", "timestamp", "speed", "signal.state", "symptoms_condition", "trip_id", "driver_name", "carrier_name", "telcom_gps_provider"];

export interface Template {
  queries: Record<string, BoardQuery>;
  nodes: BoardNode[];
  edges: BoardEdge[];
  size: { w: number; h: number };
}

/** The platform's "Patente" chip, empty until someone types a plate. */
export const PLATE_FILTER: FilterSpec = { conditions: [{ op: "contains", column: "asset_id", value: "", label: "Patente" }], text: "" };

const MAP = { w: 720, h: 460 };
const TABLE = { w: 720, h: 320 };

/** The nodes at `x`, `y`, painted from `z`. */
export function geoTemplate(x: number, y: number, z: number): Template {
  const positionsId = newId("q");
  const signalId = newId("q");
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
      inactive: INACTIVE.map((r) => ({ ...r, values: [...r.values] })),
      trail: 10,
      detail: { columns: POPUP_COLUMNS, lookup: { query: signalId, parameter: "unidad" } },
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
  const filter: BoardNode = { id: newId("n"), kind: "filter", x: fx, y: y + (PILL.h - FILTER_SIZE.h) / 2, ...FILTER_SIZE, z: z + 1, spec: structuredClone(PLATE_FILTER) };
  const mapNode = viewNode(map, vx, y, MAP.w, MAP.h, z + 2);
  const tableNode = viewNode(table, vx, y + MAP.h + 40, TABLE.w, TABLE.h, z + 3);
  const edge = (from: string, to: string): BoardEdge => ({ id: newId("e"), from, to });
  return {
    queries: { [positionsId]: positions, [signalId]: signal },
    nodes: [pos, sig, filter, mapNode, tableNode],
    edges: [edge(pos.id, filter.id), edge(filter.id, mapNode.id), edge(filter.id, tableNode.id)],
    size: { w: vx - x + MAP.w, h: MAP.h + 40 + TABLE.h },
  };
}
