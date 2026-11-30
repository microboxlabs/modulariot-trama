import { describe, expect, it } from "vitest";
import type { Reading } from "../live/data";
import { emptyBoard, isLive, type BoardDoc, type BoardNode } from "./document";
import { Feeds } from "./feed";
import { applyFilter, conditionText, filterSpecOf, type Condition } from "./filter";
import { parseSpec } from "./kinds";
import type { MapSpec } from "./kinds/map.info";
import { conditionOf, legendRows, legendTarget, selectedOf, withSelection, type LegendRow } from "./legend";
import { geoTemplate } from "../platform/template";
import { platformAnswer, shape } from "../dashboard/simulatedPlatform";

const reading = (rows: Record<string, unknown>[]): Reading => ({ columns: [...new Set(rows.flatMap((r) => Object.keys(r)))], rows: rows as Reading["rows"], at: "2026-11-30T10:00:00Z", rowCount: rows.length, truncated: false });

const templateSpec = (): MapSpec => {
  const map = geoTemplate(0, 0, 0).nodes.filter(isLive).find((n) => n.view.kind === "map")!;
  const r = parseSpec("map", map.view.spec);
  if (!("spec" in r)) throw new Error(r.problem);
  return r.spec as MapSpec;
};

const fleet = () => {
  const rows = shape(platformAnswer(["control-tower", "map", "positions"], Date.parse("2026-11-30T12:00:00Z")));
  return reading(rows as Record<string, unknown>[]);
};

const rowOf = (rows: LegendRow[], id: string) => rows.find((r) => r.id === id)!;

describe("map legend rows", () => {
  it("gives the template's map the platform's three rows, in its order and words", () => {
    const rows = legendRows(templateSpec(), fleet());
    expect(rows.map((r) => [r.id, r.label])).toEqual([["condition", "Condiciones"], ["speed", "Marcadores"], ["facet:in_trip", "Estados de viaje"]]);
    expect(rowOf(rows, "condition").options.map((o) => [o.label, o.values])).toEqual([
      ["Código negro", ["4"]], ["Condición crítica", ["3"]], ["En observación", ["1"]], ["Condición comprometida", ["2"]], ["Tratamiento", ["6"]], ["Estable", ["0"]],
    ]);
    expect(rowOf(rows, "speed").options.map((o) => [o.label, o.values])).toEqual([["Velocidad normal", ["0", "1", ""]], ["Velocidad grave", ["2", "3"]], ["Velocidad gravísima", ["4"]]]);
    expect(rowOf(rows, "facet:in_trip").options.map((o) => [o.label, o.values])).toEqual([["Con viaje", ["true"]], ["Sin viaje", ["false"]]]);
  });

  it("leaves out a row whose column the rows lack", () => {
    const r = fleet();
    const without = { ...r, columns: r.columns.filter((c) => c !== "in_trip" && c !== "speed_limit_condition") };
    expect(legendRows(templateSpec(), without).map((x) => x.id)).toEqual(["condition"]);
    expect(legendRows(templateSpec(), undefined)).toEqual([]);
  });

  it("gives every option of the simulated fleet at least one unit", () => {
    const r = fleet();
    for (const row of legendRows(templateSpec(), r)) {
      for (const o of row.options) {
        const c = conditionOf(row, [o.id], "n_map")!;
        expect(applyFilter(r, { conditions: [c], text: "" }).rows.length, `${row.label} · ${o.label}`).toBeGreaterThan(0);
      }
    }
  });

  it("offers a state row on a map coloured by state, and a kind row on a shapes layer", () => {
    const r = parseSpec("map", { key: "u", lat: "lat", lon: "lon", state: "estado", layers: [{ source: "n_geo", columns: { kind: "kind" } }] });
    const spec = ("spec" in r ? r.spec : null) as MapSpec;
    const own = reading([{ u: "A", lat: 1, lon: 1, estado: "ok" }]);
    const places = reading([{ kind: "geofence" }, { kind: "route" }]);
    const rows = legendRows(spec, own, [{ source: "n_geo", name: "Geocercas", spec: spec.layers[0], kind: "kind", reading: places }]);
    expect(rows.map((x) => [x.id, x.op, x.scope])).toEqual([["state", "state", null], ["kind:n_geo", "in", "n_geo"]]);
  });
});

describe("legend options as conditions", () => {
  const rows = legendRows(templateSpec(), fleet());
  const speed = rowOf(rows, "speed");
  const trip = rowOf(rows, "facet:in_trip");
  const condition = rowOf(rows, "condition");

  it("writes an `in` condition with the option words, and lets empty cells through as a normal speed", () => {
    const c = conditionOf(speed, ["normal"], "n_map")!;
    expect(c).toEqual({ op: "in", column: "speed_limit_condition", values: ["0", "1", ""], label: "Marcadores", names: { "0": "Velocidad normal", "1": "Velocidad normal", "": "Velocidad normal" }, from: "n_map" });
    expect(conditionText(c)).toBe("Marcadores: Velocidad normal");
    const r = reading([{ speed_limit_condition: null }, { speed_limit_condition: 1 }, { speed_limit_condition: 0 }, { speed_limit_condition: 2 }, { speed_limit_condition: 4 }]);
    expect(applyFilter(r, { conditions: [c], text: "" }).rows.map((x) => x.speed_limit_condition)).toEqual([null, 1, 0]);
  });

  it("adds options within a row and narrows across rows", () => {
    const r = reading([
      { speed_limit_condition: 2, in_trip: true },
      { speed_limit_condition: 4, in_trip: false },
      { speed_limit_condition: 1, in_trip: true },
      { speed_limit_condition: 3, in_trip: false },
    ]);
    let conditions: Condition[] = [];
    conditions = withSelection(conditions, speed, ["grave", "gravisima"], "n_map")!;
    expect(applyFilter(r, { conditions, text: "" }).rows).toHaveLength(3);
    conditions = withSelection(conditions, trip, [trip.options[1].id], "n_map")!;
    expect(applyFilter(r, { conditions, text: "" }).rows.map((x) => x.speed_limit_condition)).toEqual([4, 3]);
    expect(selectedOf(speed, conditions)).toEqual(["grave", "gravisima"]);
    expect(selectedOf(trip, conditions)).toEqual([trip.options[1].id]);
    conditions = withSelection(conditions, speed, [], "n_map")!;
    expect(conditions).toHaveLength(1);
    expect(applyFilter(r, { conditions, text: "" }).rows).toHaveLength(2);
  });

  it("replaces its own condition in place, keeps the others and refuses a thirteenth", () => {
    const typed: Condition = { op: "contains", column: "asset_id", value: "AB", label: "Patente" };
    let conditions = withSelection([typed], condition, ["4"], "n_map")!;
    conditions = withSelection(conditions, condition, ["4", "3"], "n_map")!;
    expect(conditions).toHaveLength(2);
    expect(conditions[0]).toBe(typed);
    expect(conditions[1]).toMatchObject({ op: "in", values: ["4", "3"] });
    const full = Array.from({ length: 12 }, (_, i): Condition => ({ op: "contains", column: `c${i}`, value: "x" }));
    expect(withSelection(full, condition, ["4"], "n_map")).toBeNull();
  });
});

/** posiciones → filtro → mapa ← geocercas; the map's own rows have a filter above, the layer does not. */
function board(): BoardDoc {
  const q = (id: string): BoardNode => ({ id, kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: `q_${id}` });
  return {
    ...emptyBoard(),
    queries: {},
    nodes: {
      n_pos: q("n_pos"),
      n_geo: q("n_geo"),
      n_f: { id: "n_f", kind: "filter", x: 0, y: 0, w: 380, h: 96, z: 1, spec: { conditions: [], text: "" } },
      n_map: { id: "n_map", kind: "live", x: 0, y: 0, w: 600, h: 400, z: 2, spec: {}, view: { kind: "map", spec: { key: "u", lat: "lat", lon: "lon", layers: [{ source: "n_geo" }] } } },
    },
    edges: {
      e_1: { id: "e_1", from: "n_pos", to: "n_f" },
      e_2: { id: "e_2", from: "n_f", to: "n_map" },
      e_4: { id: "e_4", from: "n_geo", to: "n_map" },
    },
  };
}

describe("where the legend writes", () => {
  const rows = legendRows(templateSpec(), fleet());
  const speed = rowOf(rows, "speed");

  it("writes into the filter above the map's own rows, travelling its edge upwards, and keeps a layer without one local", () => {
    const doc = board();
    expect(legendTarget(doc, "n_map", null)).toMatchObject({ kind: "filter", node: { id: "n_f" }, edges: [{ id: "e_2", up: false }] });
    expect(legendTarget(doc, "n_map", "n_geo")).toEqual({ kind: "local" });
  });

  it("reads back what the filter node holds, so a chip edited or removed there changes the map's controls", () => {
    const doc = board();
    const feeds = new Feeds();
    const f = doc.nodes.n_f;
    f.spec = { conditions: withSelection(filterSpecOf(f).conditions, speed, ["grave"], "n_map"), text: "" };
    expect(selectedOf(speed, feeds.specOf(f).conditions)).toEqual(["grave"]);
    const edited = { ...f, spec: { conditions: [{ op: "in", column: "speed_limit_condition", values: ["4"], label: "Marcadores" }], text: "" } };
    expect(selectedOf(speed, feeds.specOf(edited).conditions)).toEqual(["gravisima"]);
    const removed = { ...f, spec: { conditions: [], text: "" } };
    expect(selectedOf(speed, feeds.specOf(removed).conditions)).toEqual([]);
  });

  it("in view mode overrides the filter for the session until Restablecer", () => {
    const doc = board();
    const feeds = new Feeds();
    const f = doc.nodes.n_f;
    feeds.setSession(f.id, { conditions: withSelection([], speed, ["normal"], "n_map")!, text: "" });
    expect(feeds.overridden(f)).toBe(true);
    expect(selectedOf(speed, feeds.specOf(f).conditions)).toEqual(["normal"]);
    feeds.reset(f.id);
    expect(selectedOf(speed, feeds.specOf(f).conditions)).toEqual([]);
  });

  it("without a filter above, keeps the choice on the map: saved, or for the session in view mode, and narrows its rows", () => {
    const feeds = new Feeds();
    const saved = withSelection([], speed, ["gravisima"], "n_map")!;
    expect(feeds.localOf("n_map", null, saved)).toBe(saved);
    const session = withSelection([], speed, ["grave"], "n_map")!;
    feeds.setLocal("n_map", null, session);
    expect(feeds.localOf("n_map", null, saved)).toBe(session);
    expect(feeds.localOverridden("n_map", () => saved)).toBe(true);
    const r = reading([{ speed_limit_condition: 2 }, { speed_limit_condition: 4 }]);
    const out = feeds.narrowed("n_map", null, r, session);
    expect(out.rows).toEqual([{ speed_limit_condition: 2 }]);
    expect(feeds.narrowed("n_map", null, r, [...session])).toBe(out);
    feeds.reset("n_map");
    expect(feeds.localOf("n_map", null, saved)).toBe(saved);
    expect(feeds.localOverridden("n_map", () => saved)).toBe(false);
  });
});

describe("a filtered map", () => {
  it("removes the units the legend leaves out, so its clusters count only the rest", async () => {
    const { kind: map, overlaps } = await import("./kinds/map");
    const spec = templateSpec();
    const r = fleet();
    const m = map.update(null, r, spec, 0);
    const before = [...m.ents.values()].filter((e) => e.goneAt === null).length;
    const black = conditionOf(rowOf(legendRows(spec, r), "condition"), ["4"], "n_map")!;
    const narrowed = applyFilter(r, { conditions: [black], text: "" });
    map.update(m, narrowed, spec, 1);
    const live = [...m.ents.values()].filter((e) => e.goneAt === null);
    expect(live).toHaveLength(narrowed.rows.length);
    expect(live.length).toBeLessThan(before);
    expect(live.every((e) => e.pin?.condition === 4)).toBe(true);
    const points = live.map((e) => ({ key: e.key, x: 0, y: 0, rank: 0 }));
    expect(overlaps(points, 10).flat()).toHaveLength(live.length);
  });
});
