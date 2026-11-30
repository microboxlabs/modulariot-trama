import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, isLive, queryKey, type BoardDoc } from "../board/document";
import { parseSpec } from "../board/kinds";
import { TYPES } from "../connections/registry";
import type { Connection } from "../dashboard/server";
import { simulatedServer } from "../dashboard/simulated";
import { ewkb, resolvePath, shape, wkbPoint } from "../dashboard/simulatedPlatform";
import { LiveClient, type LiveTransport, type WatchRequest } from "../live/client";
import { publishPlan } from "../sharing/plan";
import { TYPE_ITEMS } from "../ui/connections/Gallery";
import { PALETTE } from "../ui/live/palette";
import { platformApiBase, platformConfigured, PLATFORM_CONNECTION_ID } from "./config";
import { geoTemplate, GEO_TEMPLATE_ID, PLACES_PATH, POPUP_COLUMNS, POSITIONS_PATH, SIGNAL_PATH } from "./template";
import { inputOf, layerInputsOf, sourceOf } from "../board/query";
import { filterSpecOf, isFilterNode, quickHint, textColumns } from "../board/filter";
import { Feeds } from "../board/feed";
import { stateNames } from "../board/kinds/rows";
import type { QueryState } from "../live/client";

const API = "https://api.example.com";
const kept = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
const session = (organization: string | null, token: string | null = "t") => ({ apiBase: API, token, organization, organizationName: organization && `Org ${organization}`, expired: false });
const positions = { kind: "HTTP_GET" as const, path: POSITIONS_PATH, parameters: [] };
const signal = { kind: "HTTP_GET" as const, path: SIGNAL_PATH, parameters: [{ name: "unidad", type: "string" as const, required: true }] };

describe("configuration", () => {
  it("needs both the sign-in platform and its API", () => {
    expect(platformApiBase({ MIOT_BASE_URL: "https://app.example.com", MIOT_API_URL: `${API}/` })).toBe(API);
    expect(platformConfigured({ MIOT_BASE_URL: "https://app.example.com" })).toBe(false);
    expect(platformConfigured({ MIOT_API_URL: API })).toBe(false);
  });

  it("leaves the connection, its gallery card and the template out of a build without a platform", async () => {
    expect(platformConfigured()).toBe(false);
    expect(PALETTE.some((e) => e.id === GEO_TEMPLATE_ID)).toBe(false);
    expect(TYPE_ITEMS.some((t) => t.id === "MODULARIOT")).toBe(false);
    expect(TYPES.find((t) => t.id === "MODULARIOT")?.builtin).toBe(true);
    const server = simulatedServer({ fixtures: true, platform: null });
    await server.setPlatformSession(session("norte"));
    expect((await server.listConnections()).some((c) => c.id === PLATFORM_CONNECTION_ID)).toBe(false);
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, positions, {})).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("shaping, as dashboard-core does it", () => {
  it("flattens one level, keeps deeper values as text and reads WKB points", () => {
    const rows = shape([{ id: "A", signal: { state: "offline" }, sensors: { acceleration: { x: 1 } }, symptoms: [{ n: 1 }], tags: ["a"], location: "0101000020E610000000000000008051C000000000008040C0" }]);
    expect(rows[0]).toEqual({ id: "A", "signal.state": "offline", "sensors.acceleration": '{"x":1}', symptoms: '[{"n":1}]', tags: ["a"], "location.lon": -70, "location.lat": -33, location: "0101000020E610000000000000008051C000000000008040C0" });
    expect(shape({ state: "online" })).toEqual([{ state: "online" }]);
    expect(shape({ data: { items: [{ a: 1 }] } }, "data.items")).toEqual([{ a: 1 }]);
    expect(() => shape({ data: [] }, "rows")).toThrow();
    expect(shape([{ a: [{ t: "x".repeat(3000) }] }])).toEqual([{ a: null }]);
    expect(wkbPoint(ewkb(-70.5, -33.25))).toEqual([-70.5, -33.25]);
    expect(wkbPoint("010100000000000000008051C000000000008040C0")).toEqual([-70, -33]);
    expect(wkbPoint("nope")).toBeNull();
  });

  it("puts a path parameter in as one segment and refuses ones that leave it", () => {
    expect(resolvePath(SIGNAL_PATH, { unidad: "AB 12" }).segments).toEqual(["control-tower", "map", "assets", "AB 12", "signal"]);
    for (const bad of ["a/b", "..", ".", " ", "a\\b"]) expect(() => resolvePath(SIGNAL_PATH, { unidad: bad })).toThrow();
    expect(() => resolvePath(SIGNAL_PATH, {})).toThrow(/required/);
    for (const path of ["../iam/token", "a/../../b", "https://evil.example/x", "a?org=otra", "a//b"]) expect(() => resolvePath(path, {})).toThrow();
  });
});

describe("the simulated platform", () => {
  beforeEach(() => localStorage.removeItem("trama:sim-session"));

  it("lists the connection with its session and runs only with one", async () => {
    const server = simulatedServer({ platform: API });
    const mine = async () => (await server.listConnections()).find((c) => c.id === PLATFORM_CONNECTION_ID)!;
    expect((await mine()).session).toEqual({ state: "none" });
    expect((await mine()).status).toBe("missing_credential");
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, positions, {})).rejects.toMatchObject({ kind: "credential" });
    await server.setPlatformSession(session("norte"));
    expect((await mine()).session).toEqual({ state: "signed_in", organization: "norte", organizationName: "Org norte" });
    expect((await mine()).target).toBe(`${API}/api/v1/orgs/norte`);
    const run = await server.runQuery(PLATFORM_CONNECTION_ID, positions, {}, 500);
    for (const c of ["asset_id", "location.lat", "location.lon", "timestamp", "heading", "symptoms_condition", "signal.state", "engine_status", "gps_provider", ...POPUP_COLUMNS]) expect(run.columns).toContain(c);
    const unit = String(run.rows[0].asset_id);
    const one = await server.runQuery(PLATFORM_CONNECTION_ID, signal, { unidad: unit }, 1);
    expect(one.rows[0].state).toMatch(/online|offline/);
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, signal, { unidad: "NO-EXISTE" })).rejects.toMatchObject({ status: 404 });
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, signal, { unidad: "../../x" })).rejects.toMatchObject({ kind: "invalid" });
    await server.setPlatformSession({ ...session(null, null), expired: true });
    expect((await mine()).session?.state).toBe("expired");
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, positions, {})).rejects.toMatchObject({ kind: "credential", status: 401 });
  });

  it("reports a 403 when the person has no permission", async () => {
    const server = simulatedServer({ fixtures: true, platform: API });
    localStorage.setItem("trama:sim-session", "forbidden");
    await expect(server.runQuery(PLATFORM_CONNECTION_ID, positions, {})).rejects.toMatchObject({ status: 403 });
    localStorage.removeItem("trama:sim-session");
  });
});

describe("live keys", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("name the organisation, so switching it watches other keys", async () => {
    const q = { connectionId: PLATFORM_CONNECTION_ID, ...positions };
    expect(queryKey(q, "norte")).not.toBe(queryKey(q, "sur"));
    expect(JSON.parse(queryKey(q, "norte")).at(-1)).toEqual({ org: "norte" });
    expect(JSON.parse(queryKey({ ...q, connectionId: "pg" }, "norte"))).toHaveLength(4);

    const requests: WatchRequest[] = [];
    const transport: LiveTransport = { watch: async (r) => (requests.push(r), []), refresh: async () => {}, read: async () => null, listen: async () => () => {} };
    let org = "norte";
    const list = async () => [{ id: PLATFORM_CONNECTION_ID, type: "MODULARIOT", session: { state: "signed_in", organization: org } }] as Connection[];
    const live = LiveClient.create(transport, list);
    const doc = emptyBoard();
    doc.queries.q = { ...q, refresh: { everySeconds: 30 } };
    doc.nodes.n = { id: "n", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "q" };
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    expect(requests.at(-1)!.queries.map((w) => w.key)).toEqual([queryKey(q, "norte")]);
    org = "sur";
    await live.reloadConnections();
    await vi.advanceTimersByTimeAsync(200);
    expect(requests.at(-1)!.queries.map((w) => w.key)).toEqual([queryKey(q, "sur")]);
  });
});

describe("Vista geográfica", () => {
  it("creates the positions, signal and places queries, a map with the lookup and a geofence layer, and a table", () => {
    const t = geoTemplate(100, 200, 5);
    const queries = Object.entries(t.queries);
    expect(queries.map(([, q]) => [q.connectionId, q.path])).toEqual([[PLATFORM_CONNECTION_ID, POSITIONS_PATH], [PLATFORM_CONNECTION_ID, SIGNAL_PATH], [PLATFORM_CONNECTION_ID, PLACES_PATH]]);
    expect(queries[2][1]).toMatchObject({ refresh: { everySeconds: 600 }, paging: { page: "page", size: "size", pageSize: 500 }, title: "Geocercas" });
    expect(queries[0][1].refresh.everySeconds).toBe(30);
    const [map, table] = t.nodes.filter(isLive);
    expect(map.view.kind).toBe("map");
    const spec = parseSpec("map", map.view.spec);
    expect("spec" in spec).toBe(true);
    expect(map.view.spec.detail).toMatchObject({ columns: POPUP_COLUMNS, lookup: { query: queries[1][0], parameter: "unidad" } });
    expect(map.view.spec.marker).toMatchObject({ style: "modulariot", speed: "speed_limit_condition", condition: "symptoms_condition" });
    expect("spec" in parseSpec("table", table.view.spec)).toBe(true);
    const queryNodes = t.nodes.filter((n) => n.kind === "query");
    const filter = t.nodes.find(isFilterNode)!;
    expect(filter.spec).toEqual({ conditions: [], text: "" });
    expect(filterSpecOf(filter)).toEqual({ conditions: [], text: "" });
    expect(t.edges.map((e) => [e.from, e.to])).toEqual([[queryNodes[0].id, filter.id], [filter.id, map.id], [filter.id, table.id], [queryNodes[2].id, map.id]]);
    expect(t.nodes.map((n) => n.z)).toEqual([5, 6, 6, 6, 7, 8]);
    expect((spec as { spec: { layers: unknown[] } }).spec.layers).toEqual([expect.objectContaining({ source: queryNodes[2].id, name: "Geocercas", kind: "shapes", visible: true })]);
    const doc: BoardDoc = { ...emptyBoard(), queries: t.queries, nodes: Object.fromEntries(t.nodes.map((n) => [n.id, n])), edges: Object.fromEntries(t.edges.map((e) => [e.id, e])) };
    expect(inputOf(doc, map.id)?.id).toBe(filter.id);
    expect(layerInputsOf(doc, map.id).map((n) => n.id)).toEqual([queryNodes[2].id]);
    expect(sourceOf(doc, map.id)?.queryId).toBe(queries[0][0]);
  });

  it("maps the simulated fleet: offline and engine-off units are inactive, conditions give states", async () => {
    const server = simulatedServer({ platform: API });
    await server.setPlatformSession(session("norte"));
    const reading = await server.runQuery(PLATFORM_CONNECTION_ID, positions, {}, 500);
    const t = geoTemplate(0, 0, 1);
    const [mapNode] = t.nodes.filter(isLive);
    const parsed = parseSpec("map", mapNode.view.spec);
    if (!("spec" in parsed)) throw new Error(parsed.problem);
    const { kind: map } = await import("../board/kinds/map");
    const m = map.update(null, { ...reading, at: new Date().toISOString() }, parsed.spec as never, 0);
    const states = new Map([...m.ents.values()].map((e) => [e.key, e.state]));
    for (const row of reading.rows) {
      const lost = row["signal.state"] === "offline";
      const off = !lost && row.engine_status === "Off";
      const c = Number(row.symptoms_condition);
      let state = "critico";
      if (lost || off) state = "inactivo";
      else if (c === 0) state = "ok";
      else if (c <= 2 || c === 6) state = "aviso";
      expect(states.get(String(row.asset_id))).toBe(state);
      expect(m.ents.get(String(row.asset_id))!.pin).toMatchObject({ lost, off, condition: c });
    }
    const pins = [...m.ents.values()].map((e) => e.pin!);
    expect(pins.some((p) => p.lost) && pins.some((p) => p.off) && pins.some((p) => p.speed === 4)).toBe(true);
    expect(m.ents.size).toBe(reading.rowCount);
  });

  it("narrows the fleet to a plate typed in the quick box, and the map search finds it ignoring case", async () => {
    const server = simulatedServer({ platform: API });
    await server.setPlatformSession(session("norte"));
    const reading = { ...(await server.runQuery(PLATFORM_CONNECTION_ID, positions, {}, 500)), at: new Date().toISOString() };
    const t = geoTemplate(0, 0, 1);
    const doc: BoardDoc = { ...emptyBoard(), queries: t.queries, nodes: Object.fromEntries(t.nodes.map((n) => [n.id, n])), edges: Object.fromEntries(t.edges.map((e) => [e.id, e])) };
    const filter = t.nodes.find(isFilterNode)!;
    const [mapNode, tableNode] = t.nodes.filter(isLive);
    const plate = String(reading.rows[3].asset_id);
    doc.nodes[filter.id] = { ...filter, spec: { conditions: [], text: plate.toLowerCase() } };
    const queryId = Object.keys(t.queries)[0];
    const state: QueryState = { key: queryId, status: "vivo", paused: false, everySeconds: 30, origin: "live", reading };
    const feeds = new Feeds();
    const source = { state: (id: string | undefined) => (id === queryId ? state : undefined) };
    for (const v of [mapNode, tableNode]) expect(feeds.state(doc, v.id, source)!.reading!.rows.map((r) => r.asset_id)).toEqual([plate]);
    expect(quickHint(textColumns(reading), feeds.columnLabels(doc, filter.id))).toBe("Filtrar por patente, viaje…");
    const parsed = parseSpec("map", mapNode.view.spec);
    if (!("spec" in parsed)) throw new Error(parsed.problem);
    const { kind: map, searchOf } = await import("../board/kinds/map");
    const m = map.update(null, reading, parsed.spec as never, 0);
    expect(searchOf(m, parsed.spec as never, plate.toLowerCase())[0]).toMatchObject({ key: plate, title: plate });
    const trip = reading.rows[2];
    expect(searchOf(m, parsed.spec as never, String(trip.trip_id).toLowerCase())).toEqual([expect.objectContaining({ key: trip.asset_id, match: `trip_id: ${trip.trip_id}` })]);
  });
});

/** Positions as the platform answers: api_modular_map_positions, then the case levels and signal the modulith adds. */
const AT = "2026-11-30T11:48:00Z";
const POSITIONS_ANSWER = [
  { trip_id: "V-1", driver_name: "Conductor", carrier_name: "Transportes", start_time: AT, estimated_arrival_time: null, asset_id: "AA1001", route: "A - B", timestamp: AT, location: ewkb(-70.6, -33.4), speed: 0, is_moving: false, heading: 90, request_id: "r1", engine_status: "Off", speed_limit_condition: null, symptoms_condition: 2, associate_symptoms: [{ symptom_name: "Route Deviation", icu_condition: 2 }], gps_provider: "GPS_Norte", in_trip: true, signal: { state: "online", offline_since: null, last_frame_at: AT, silence_s: 30, expected_s: 120 } },
  { trip_id: null, driver_name: null, carrier_name: null, start_time: null, estimated_arrival_time: null, asset_id: "AA1002", route: " - ", timestamp: AT, location: ewkb(-70.61, -33.41), speed: 0, is_moving: false, heading: 0, request_id: "r2", engine_status: "On", speed_limit_condition: null, symptoms_condition: 0, associate_symptoms: [], gps_provider: "rastreo-sur", in_trip: false, signal: { state: "offline", offline_since: AT, last_frame_at: AT, silence_s: 720, expected_s: 120 } },
  { trip_id: "V-3", driver_name: "Otro", carrier_name: "Carga", start_time: AT, estimated_arrival_time: null, asset_id: "AA1003", route: "C - D", timestamp: AT, location: ewkb(-70.62, -33.42), speed: 72, is_moving: true, heading: 180, request_id: "r3", engine_status: "On", speed_limit_condition: 4, speed_limit: 60, speed_limit_source: "osm", speed_limit_zone: "urbana", symptoms_condition: 3, associate_symptoms: [{ symptom_name: "Speed Limit", icu_condition: 3 }], gps_provider: "GPS_Norte", in_trip: true, signal: { state: "online", offline_since: null, last_frame_at: AT, silence_s: 10, expected_s: 120 } },
];

describe("Vista geográfica on the platform's answer", () => {
  it("reads provider, engine and lost signal from the fields the platform's popup reads", async () => {
    const rows = shape(POSITIONS_ANSWER as never);
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const reading = { columns, rows, at: AT, rowCount: rows.length, truncated: false } as never;
    const [mapNode] = geoTemplate(0, 0, 1).nodes.filter(isLive);
    const parsed = parseSpec("map", mapNode.view.spec);
    if (!("spec" in parsed)) throw new Error(parsed.problem);
    const spec = parsed.spec as never;
    const { kind: map } = await import("../board/kinds/map");
    const m = map.update(null, reading, spec, 0);
    const now = Date.parse(AT) + 12 * 60_000;
    const card = (key: string) => {
      const c = map.detail!(m, spec, key, { edit: false, now })!;
      return { state: c.state?.label, rows: Object.fromEntries(c.rows.map((r) => [r.label, r.value])) };
    };
    expect(card("AA1001")).toEqual({
      state: "Motor apagado",
      rows: { Patente: "AA1001", "Fecha y hora": expect.stringMatching(/^30\/11\/2026 /), Viaje: "V-1", Motor: "Motor apagado", Condición: "Condición comprometida", "Síntomas activos": "Desviación de ruta", Velocidad: "0 km/h", "Proveedor de GPS": "GPS Norte" },
    });
    expect(card("AA1002")).toEqual({ state: "Sin señal", rows: { Patente: "AA1002", "Fecha y hora": expect.any(String), "Estado de señal": "Sin señal · hace 12 min", Condición: "Estable", Velocidad: "0 km/h", "Proveedor de GPS": "rastreo sur" } });
    expect(card("AA1003")).toMatchObject({ state: "Condición crítica", rows: { Velocidad: "72 km/h · 12 km/h por encima del límite", "Límite de velocidad": "60 km/h · urbana", "Fuente del límite": "osm", "Síntomas activos": "Exceso de límite de velocidad" } });
    expect(m.ents.get("AA1001")!.pin).toMatchObject({ off: true, lost: false, condition: 2, speed: null, label: "Motor apagado" });
    expect(m.ents.get("AA1002")!.pin).toMatchObject({ off: false, lost: true, label: "Sin señal", since: Date.parse(AT) });
    expect(m.ents.get("AA1003")!.pin).toMatchObject({ off: false, lost: false, condition: 3, speed: 4 });
  });

  it("names the filter's states in the platform's words", () => {
    const [mapNode] = geoTemplate(0, 0, 1).nodes.filter(isLive);
    expect(stateNames(mapNode.view.spec as never)).toEqual({ ok: "Estable", aviso: "En observación · Condición comprometida · Tratamiento", critico: "Condición crítica · Código negro", inactivo: "Sin señal · Motor apagado" });
  });
});

describe("sharing", () => {
  it("does not publish a board that reads the ModularIoT session", () => {
    const doc: BoardDoc = emptyBoard();
    doc.queries.q = { connectionId: PLATFORM_CONNECTION_ID, ...positions, refresh: { everySeconds: 30 } };
    doc.nodes.n = { id: "n", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "q" };
    const local = [{ id: PLATFORM_CONNECTION_ID, name: "ModularIoT", type: "MODULARIOT", isActive: true, target: "", updatedAt: "", status: "active", origin: "local", health: { state: "active", useCount: 0 }, credential: null, session: { state: "signed_in", organization: "norte" } }] as Connection[];
    const plan = publishPlan(doc, local);
    expect(plan.ready).toBe(false);
    expect(plan.connections[0].problem?.reason).toBe("Usa datos de tu sesión de ModularIoT; aún no se puede publicar.");
    expect(plan.credentialRefs).toEqual([]);
  });
});
