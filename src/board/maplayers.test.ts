import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import { emptyBoard, type BoardDoc, type BoardNode, type BoardQuery } from "./document";
import { Feeds } from "./feed";
import { loadKind, parseSpec } from "./kinds";
import { kind as map, searchOf, type MapSpec } from "./kinds/map";
import { layerKey } from "./kinds/geo/layer";
import { syncEntry } from "./live";
import { adoptLayer, edgeFlow, inputOf, keepOneSource, layerInputsOf, outputsOf, queryIdsOf, renameLayerSource, sourceOf } from "./query";
import { BoardStore } from "./store";
import { layerNote, PLACES_FORBIDDEN } from "../ui/live/MapLayers";
import { pagedRows } from "../dashboard/simulated";
import { platformAnswer, shape } from "../dashboard/simulatedPlatform";

const reading = (rows: Record<string, unknown>[]): Reading => ({ columns: [...new Set(rows.flatMap((r) => Object.keys(r)))], rows, at: "2026-11-30T10:00:00Z", rowCount: rows.length, truncated: false });
const square = (lon: number, lat: number, d: number) => JSON.stringify({ type: "Polygon", coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]] });

const q = (title: string): BoardQuery => ({ connectionId: "c", kind: "HTTP_GET", path: title, parameters: [], refresh: { everySeconds: 30 }, title });
const queryNode = (id: string, queryId: string): BoardNode => ({ id, kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId });
const mapSpec = { key: "u", lat: "lat", lon: "lon" };

/** posiciones → filtro → mapa ← geocercas, plus a table under the filter. */
function board(layers: unknown[] = [{ source: "n_geo" }]): BoardDoc {
  return {
    ...emptyBoard(),
    queries: { q_pos: q("posiciones"), q_geo: q("places/items") },
    nodes: {
      n_pos: queryNode("n_pos", "q_pos"),
      n_geo: queryNode("n_geo", "q_geo"),
      n_f: { id: "n_f", kind: "filter", x: 0, y: 0, w: 380, h: 96, z: 1, spec: { conditions: [], text: "" } },
      n_map: { id: "n_map", kind: "live", x: 0, y: 0, w: 600, h: 400, z: 2, spec: {}, view: { kind: "map", spec: { ...mapSpec, layers } } },
      n_tab: { id: "n_tab", kind: "live", x: 0, y: 0, w: 600, h: 300, z: 2, spec: {}, view: { kind: "table", spec: { key: "u" } } },
    },
    edges: {
      e_1: { id: "e_1", from: "n_pos", to: "n_f" },
      e_2: { id: "e_2", from: "n_f", to: "n_map" },
      e_3: { id: "e_3", from: "n_f", to: "n_tab" },
      e_4: { id: "e_4", from: "n_geo", to: "n_map" },
    },
  };
}

describe("maps with several inputs", () => {
  it("keeps the first input without a layer config as the map's own rows; the others are layers", () => {
    const doc = board();
    expect(inputOf(doc, "n_map")?.id).toBe("n_f");
    expect(sourceOf(doc, "n_map")?.queryId).toBe("q_pos");
    expect(layerInputsOf(doc, "n_map").map((n) => n.id)).toEqual(["n_geo"]);
    expect(edgeFlow(doc, "e_4")).toMatchObject({ from: { id: "n_geo" }, to: { id: "n_map" } });
    expect(outputsOf(doc, "n_geo").map((n) => n.id)).toEqual(["n_map"]);
    expect(queryIdsOf(doc, doc.nodes.n_map)).toEqual(["q_pos", "q_geo"]);
  });

  it("without configs, takes the first edge as the map's own rows and the rest as layers with inferred settings", () => {
    const doc = board([]);
    expect(inputOf(doc, "n_map")?.id).toBe("n_f");
    expect(layerInputsOf(doc, "n_map").map((n) => n.id)).toEqual(["n_geo"]);
  });

  it("lets a map keep its inputs on a new edge, and records the new one as a layer", () => {
    const store = new BoardStore(board([]));
    store.edit((d) => {
      d.edges.e_5 = { id: "e_5", from: "n_pos", to: "n_map" };
      keepOneSource(d, "e_5");
      adoptLayer(d, "e_5");
    });
    const doc = store.get();
    expect(Object.keys(doc.edges)).toEqual(["e_1", "e_2", "e_3", "e_4", "e_5"]);
    expect((doc.nodes.n_map.view!.spec as MapSpec).layers).toEqual([{ source: "n_pos" }]);
    expect(inputOf(doc, "n_map")?.id).toBe("n_f");
    store.edit((d) => {
      d.edges.e_6 = { id: "e_6", from: "n_geo", to: "n_tab" };
      keepOneSource(d, "e_6");
    });
    expect(store.get().edges.e_3).toBeUndefined();
  });

  it("drops a layer's config when its edge goes, and undo brings both back", () => {
    const store = new BoardStore(board());
    store.edit((d) => {
      delete d.edges.e_4;
    });
    expect((store.get().nodes.n_map.view!.spec as MapSpec).layers).toEqual([]);
    store.undo();
    expect(store.get().edges.e_4).toBeDefined();
    expect((store.get().nodes.n_map.view!.spec as MapSpec).layers).toEqual([{ source: "n_geo" }]);
  });

  it("moves a layer's config to a filter put between its query and the map", () => {
    const store = new BoardStore(board());
    store.edit((d) => {
      d.nodes.n_g2 = { id: "n_g2", kind: "filter", x: 0, y: 0, w: 380, h: 96, z: 1, spec: { conditions: [], text: "" } };
      delete d.edges.e_4;
      d.edges.e_7 = { id: "e_7", from: "n_geo", to: "n_g2" };
      d.edges.e_8 = { id: "e_8", from: "n_g2", to: "n_map" };
      renameLayerSource(d, "n_map", "n_geo", "n_g2");
    });
    const doc = store.get();
    expect((doc.nodes.n_map.view!.spec as MapSpec).layers).toEqual([{ source: "n_g2" }]);
    expect(layerInputsOf(doc, "n_map").map((n) => n.id)).toEqual(["n_g2"]);
    expect(inputOf(doc, "n_map")?.id).toBe("n_f");
  });

  it("feeds each layer its own rows, narrowed only by the filters on its branch", () => {
    const doc = board();
    doc.nodes.n_f = { ...doc.nodes.n_f, spec: { conditions: [], text: "A1" } };
    const units = reading([{ u: "A1", lat: -33, lon: -70 }, { u: "B2", lat: -33.1, lon: -70.1 }]);
    const geo = reading([{ id: "g", name: "Bodega", "geojson.geometry": square(-70, -33, 0.01) }]);
    const states: Record<string, QueryState> = {
      q_pos: { key: "q_pos", status: "vivo", paused: false, everySeconds: 30, origin: "live", reading: units },
      q_geo: { key: "q_geo", status: "vivo", paused: false, everySeconds: 600, origin: "live", reading: geo },
    };
    const feeds = new Feeds();
    const live = { state: (id: string | undefined) => (id ? states[id] : undefined) };
    expect(feeds.state(doc, "n_map", live)!.reading!.rows.map((r) => r.u)).toEqual(["A1"]);
    expect(feeds.state(doc, "n_geo", live)!.reading).toBe(geo);
  });
});

const parsed = (raw: Record<string, unknown>): MapSpec => {
  const r = parseSpec("map", raw);
  if (!("spec" in r)) throw new Error(r.problem);
  return r.spec as MapSpec;
};

describe("map layers in the view", () => {
  const units = reading([{ u: "A1", lat: -33.0, lon: -70.0 }]);
  const places = reading([
    { id: "g1", name: "Bodega norte", kind: "geofence", color: "#0E9F6E", "geojson.geometry": square(-70.01, -33.01, 0.005) },
    { id: "g2", name: "Ruta costa", kind: "route", "geojson.geometry": JSON.stringify({ type: "LineString", coordinates: [[-70.2, -33], [-70.1, -33.1]] }) },
  ]);

  it("parses layer configs with defaults and refuses two configs for one source", () => {
    const s = parsed({ ...mapSpec, layers: [{ source: "n_geo", name: "Geocercas" }] });
    expect(s.layers[0]).toMatchObject({ source: "n_geo", name: "Geocercas", kind: "auto", visible: true, color: null, minZoom: null, columns: { geometry: null } });
    expect("problem" in parseSpec("map", { ...mapSpec, layers: [{ source: "a" }, { source: "a" }] })).toBe(true);
    expect("problem" in parseSpec("map", { ...mapSpec, layers: [{ source: "a", color: "red" }] })).toBe(true);
  });

  it("draws layers from the map's other inputs, finds, selects and describes their items", () => {
    const s = parsed({ ...mapSpec, layers: [{ source: "n_geo", name: "Geocercas" }] });
    const m = map.update(null, units, s, 0);
    map.layers!(m, s, [{ source: "n_geo", reading: places, visible: true }]);
    expect(m.layers[0]).toMatchObject({ name: "Geocercas", kind: "shapes" });
    expect(m.layers[0].items.map((it) => it.geo.kind)).toEqual(["area", "line"]);
    const key = layerKey("n_geo", "g1");
    expect(searchOf(m, s, "bodega")).toEqual([{ key, title: "Bodega norte", state: null, layer: "Geocercas" }]);
    const card = map.detail!(m, s, key, { edit: false, now: Date.now() })!;
    expect(card).toMatchObject({ title: "Bodega norte", state: { label: "Geocerca · Geocercas", color: "#0E9F6E" } });
    expect(card.rows.map((r) => r.label)).toEqual(["id", "kind"]);
    map.select!(m, s, key);
    expect(m.sel).toBe(key);
    expect(m.focus).toMatchObject({ kind: "box" });
    expect(map.selected!(m)).toMatchObject({ key });
    expect(map.summary(m, s)).toContain("capa «Geocercas» con 2 formas");
  });

  it("keeps layers when the map's own rows change, and drops them when the input goes", () => {
    const s = parsed({ ...mapSpec, layers: [] });
    const n = { id: "n_map", kind: "live" as const, x: 0, y: 0, w: 600, h: 400, z: 1, spec: {}, view: { kind: "map", spec: s } };
    return loadKind("map").then(() => {
      let e = syncEntry(undefined, n, units, 0, [{ source: "n_geo", reading: places, visible: true, name: "Geocercas" }]);
      expect((e.model as { layers: unknown[] }).layers).toHaveLength(1);
      const next = reading([{ u: "A1", lat: -33.2, lon: -70.0 }]);
      e = syncEntry(e, n, next, 1, [{ source: "n_geo", reading: places, visible: true, name: "Geocercas" }]);
      expect((e.model as { layers: { name: string }[] }).layers[0].name).toBe("Geocercas");
      e = syncEntry(e, n, next, 2, []);
      expect((e.model as { layers: unknown[] }).layers).toHaveLength(0);
    });
  });

  it("keeps the camera and the selection when a spec change does not move units, and frames again when it does", () => {
    const s = parsed({ ...mapSpec, layers: [{ source: "n_geo" }] });
    const node = (spec: MapSpec) => ({ id: "n_map", kind: "live" as const, x: 0, y: 0, w: 600, h: 400, z: 1, spec: {}, view: { kind: "map", spec } });
    const feeds = (visible: boolean) => [{ source: "n_geo", reading: places, visible, name: "Geocercas" }];
    return loadKind("map").then(() => {
      let e = syncEntry(undefined, node(s), units, 0, feeds(true));
      const fitted = map.camera!(e.model as never);
      map.select!(e.model as never, s, "A1");
      const chosen = map.camera!(e.model as never);
      expect(chosen).not.toEqual(fitted);
      const hidden = parsed({ ...s, layers: [{ source: "n_geo", visible: false }], marker: { style: "dot" }, trail: 3 });
      e = syncEntry(e, node(hidden), undefined, 1, feeds(false));
      expect(map.camera!(e.model as never)).toEqual(chosen);
      expect((e.model as { sel: string | null }).sel).toBe("A1");
      e = syncEntry(e, node(parsed({ ...hidden, key: "lat" })), units, 2, feeds(false));
      expect((e.model as { sel: string | null }).sel).toBeNull();
    });
  });

  it("shows a map of layers alone when its own rows are empty", () => {
    const s = parsed({ ...mapSpec, layers: [] });
    const m = map.update(null, { ...reading([]), columns: ["u", "lat", "lon"] }, s, 0);
    map.layers!(m, s, [{ source: "n_geo", reading: places, visible: true }]);
    expect(map.camera!(m)).not.toBeNull();
  });
});

describe("layer notes", () => {
  const base = { key: "k", paused: false, everySeconds: 600, origin: "live" as const };
  it("says when the person may not see the organisation's places, and other reasons a layer is empty", () => {
    const forbidden: QueryState = { ...base, status: "error", error: { at: "", kind: "upstream", stage: "auth", status: 403, message: "x" } };
    expect(layerNote(forbidden, "places/items")).toEqual({ text: PLACES_FORBIDDEN, failed: true });
    expect(layerNote(forbidden, "otra/cosa")?.text).toBe("Tu usuario no tiene permiso para ver estos datos");
    expect(layerNote(undefined, "places/items")?.failed).toBe(false);
    const empty: QueryState = { ...base, status: "vivo", reading: reading([]) };
    expect(layerNote(empty, "places/items")?.text).toBe("Sin datos");
    const rows: QueryState = { ...base, status: "vivo", reading: reading([{ a: 1 }]) };
    expect(layerNote(rows, "x", { items: 0, missing: "geometría" })).toEqual({ text: "La consulta no tiene la columna «geometría»", failed: true });
    expect(layerNote(rows, "x", { items: 3, missing: null })).toBeNull();
  });
});

describe("paged ModularIoT queries", () => {
  afterEach(() => vi.unstubAllGlobals());
  const query = { parameters: [], paging: { page: "page", size: "size", pageSize: 2 } };
  const pages = (n: number) => (extra: Record<string, number>) => {
    const from = extra.page * extra.size;
    return Array.from({ length: Math.max(0, Math.min(extra.size, n - from)) }, (_, i) => ({ i: from + i }));
  };

  it("reads pages until one is short", () => {
    expect(pagedRows(query, pages(5)).map((r) => r.i)).toEqual([0, 1, 2, 3, 4]);
    expect(pagedRows(query, pages(4)).map((r) => r.i)).toEqual([0, 1, 2, 3]);
    const seen: number[] = [];
    pagedRows({ ...query, paging: { ...query.paging, first: 1 } }, (e) => (seen.push(e.page), []));
    expect(seen).toEqual([1]);
  });

  it("stops at 10 pages and 5,000 rows, and refuses page names the query declares", () => {
    expect(() => pagedRows(query, pages(100))).toThrow("more than 10 pages");
    expect(() => pagedRows({ parameters: [], paging: { page: "page", size: "size", pageSize: 2000 } }, pages(6000))).toThrow("more than 5000 rows");
    expect(() => pagedRows({ parameters: [{ name: "page", type: "number" }], paging: query.paging }, pages(1))).toThrow("paging");
    expect(() => pagedRows({ parameters: [], paging: { page: "p", size: "p", pageSize: 2 } }, pages(1))).toThrow("paging");
  });

  it("serves the places catalogue in pages, with geometries longer than other text cells", () => {
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "trama:sim-places" ? "1200" : null) });
    const rows = pagedRows({ parameters: [], paging: { page: "page", size: "size", pageSize: 500 } }, (extra) => shape(platformAnswer(["places", "items"], 0, extra)) as Record<string, unknown>[]);
    expect(rows).toHaveLength(1200);
    const kinds = new Set(rows.map((r) => r.kind));
    expect([...kinds].sort()).toEqual(["geofence", "inner_geofence", "route"]);
    expect(rows.every((r) => typeof r["geojson.geometry"] === "string")).toBe(true);
    expect(rows.some((r) => String(r["geojson.geometry"]).length > 2048)).toBe(true);
    expect(rows.some((r) => String(r["geojson.properties"]).includes("circle"))).toBe(true);
    expect(rows.some((r) => JSON.parse(String(r["geojson.geometry"])).coordinates.length === 2)).toBe(true);
    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "trama:sim-places" ? "forbidden" : null) });
    expect(() => platformAnswer(["places", "items"], 0, {})).toThrow(expect.objectContaining({ status: 403 }));
  });
});
