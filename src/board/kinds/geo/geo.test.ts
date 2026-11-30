import { describe, expect, it } from "vitest";
import type { Reading } from "../../../live/data";
import { defaultLayer, layerSchema } from "../map.info";
import { affineOf, groupLabels, groupOverlaps, groupText, openZoom, resolveColumns, shown, syncLayer, viewOf, zoomToSplit, type Item } from "./layer";
import { inArea, lineDistance2, mercX, mercY, parseGeometry, simplify, wkbGeometry } from "./shape";

type Ring = [number, number][];

/** Hex WKB of points, lines and polygons; `srid` makes it EWKB, `le` picks the byte order. */
function wkb(type: number, body: Ring[] | [number, number], o: { le?: boolean; srid?: number } = {}): string {
  const le = o.le ?? true;
  const bytes: number[] = [];
  const u32 = (n: number) => {
    const b = new DataView(new ArrayBuffer(4));
    b.setUint32(0, n, le);
    bytes.push(...new Uint8Array(b.buffer));
  };
  const f64 = (n: number) => {
    const b = new DataView(new ArrayBuffer(8));
    b.setFloat64(0, n, le);
    bytes.push(...new Uint8Array(b.buffer));
  };
  bytes.push(le ? 1 : 0);
  u32(o.srid ? type | 0x2000_0000 : type);
  if (o.srid) u32(o.srid);
  if (type === 1) {
    const [x, y] = body as [number, number];
    f64(x);
    f64(y);
  } else if (type === 2) {
    const [line] = body as Ring[];
    u32(line.length);
    for (const [x, y] of line) (f64(x), f64(y));
  } else {
    const rings = body as Ring[];
    u32(rings.length);
    for (const r of rings) {
      u32(r.length);
      for (const [x, y] of r) (f64(x), f64(y));
    }
  }
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

const square = (lon: number, lat: number, d: number): Ring => [[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]];
const at = (lon: number, lat: number): [number, number] => [mercX(lon), mercY(lat)];

describe("geometry cells", () => {
  it("reads GeoJSON Features and geometries, as objects or JSON text, in [lon, lat]", () => {
    const outer = square(-70.6, -33.4, 0.01);
    const feature = { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [outer] } };
    for (const cell of [feature, JSON.stringify(feature), feature.geometry, JSON.stringify(feature.geometry)]) {
      const g = parseGeometry(cell)!;
      expect(g.kind).toBe("area");
      expect(g.anchor[0]).toBeCloseTo(-70.6, 6);
      expect(g.anchor[1]).toBeCloseTo(-33.4, 6);
      expect(inArea(g, ...at(-70.6, -33.4))).toBe(true);
      expect(inArea(g, ...at(-70.5, -33.4))).toBe(false);
    }
    expect(parseGeometry("{not json")).toBeNull();
    expect(parseGeometry({ type: "Polygon", coordinates: [[[200, 0], [0, 0], [0, 1]]] })).toBeNull();
    expect(parseGeometry(null)).toBeNull();
  });

  it("leaves holes out of polygons and reads every polygon of a MultiPolygon", () => {
    const g = parseGeometry({ type: "Polygon", coordinates: [square(-70, -33, 0.02), square(-70, -33, 0.005)] })!;
    expect(inArea(g, ...at(-70, -33))).toBe(false);
    expect(inArea(g, ...at(-70.012, -33))).toBe(true);
    const multi = parseGeometry({ type: "MultiPolygon", coordinates: [[square(-70, -33, 0.01)], [square(-71, -34, 0.01)]] })!;
    expect(inArea(multi, ...at(-71, -34))).toBe(true);
    expect(inArea(multi, ...at(-70.5, -33.5))).toBe(false);
  });

  it("reads lines and multi-lines, and measures distance to them", () => {
    const g = parseGeometry({ type: "MultiLineString", coordinates: [[[-70, -33], [-69.9, -33]], [[-70, -33.1], [-69.9, -33.1]]] })!;
    expect(g.kind).toBe("line");
    expect(g.parts).toHaveLength(2);
    expect(lineDistance2(g, ...at(-69.95, -33))).toBeLessThan(1e-14);
    expect(parseGeometry({ type: "LineString", coordinates: [[-70, -33]] })).toBeNull();
  });

  it("makes circles from a Point with a radius and from a Polygon flagged as one", () => {
    const point = parseGeometry({ type: "Feature", properties: { radius_m: 500 }, geometry: { type: "Point", coordinates: [-70, -33] } })!;
    expect(point).toMatchObject({ kind: "area", circle: true });
    expect(point.radiusM).toBeGreaterThan(490);
    expect(point.radiusM).toBeLessThan(510);
    const flagged = parseGeometry(
      { type: "Polygon", coordinates: [square(-70, -33, 0.001)] },
      JSON.stringify({ shape: "circle", center: [-70.5, -33.5], radius_m: 1000 }),
    )!;
    expect(flagged.circle).toBe(true);
    expect(flagged.anchor[0]).toBeCloseTo(-70.5, 3);
    expect(flagged.radiusM).toBeGreaterThan(990);
    expect(parseGeometry({ type: "Point", coordinates: [-70, -33] })).toMatchObject({ kind: "point", circle: false });
  });

  it("decodes hex WKB and EWKB in both byte orders", () => {
    const ring = square(-70, -33, 0.01);
    for (const hex of [wkb(3, [ring]), wkb(3, [ring], { srid: 4326 }), wkb(3, [ring], { le: false }), wkb(3, [ring], { le: false, srid: 4326 })]) {
      const g = parseGeometry(hex)!;
      expect(g.kind).toBe("area");
      expect(inArea(g, ...at(-70, -33))).toBe(true);
    }
    expect(parseGeometry(wkb(2, [[[-70, -33], [-69, -33]]]))?.kind).toBe("line");
    expect(parseGeometry(wkb(1, [-70, -33], { srid: 4326 }))?.kind).toBe("point");
    const holed = wkb(3, [square(-70, -33, 0.02), square(-70, -33, 0.005)]);
    expect(inArea(parseGeometry(holed)!, ...at(-70, -33))).toBe(false);
    const poly = wkb(3, [ring]).slice(2);
    const multi = `01060000000200000001${poly}01${poly}`;
    expect(wkbGeometry(multi)).toMatchObject({ type: "area", parts: [expect.any(Array), expect.any(Array)] });
    expect(wkbGeometry(wkb(3, [ring]).slice(0, -4))).toBeNull();
    expect(wkbGeometry("0107000000")).toBeNull();
    expect(wkbGeometry("zz")).toBeNull();
  });

  it("simplifies to a tolerance and keeps the ends", () => {
    const flat = Float64Array.from([0, 0, 1, 0.001, 2, -0.001, 3, 0, 3, 3, 0, 3, 0, 0]);
    const s = simplify(flat, 0.01, true);
    expect(s.length).toBeLessThan(flat.length);
    expect([s[0], s[1], s.at(-2), s.at(-1)]).toEqual([0, 0, 0, 0]);
    expect(simplify(flat, 0, true)).toBe(flat);
  });
});

const reading = (rows: Record<string, unknown>[]): Reading => ({ columns: [...new Set(rows.flatMap((r) => Object.keys(r)))], rows, at: "2026-11-30T10:00:00Z", rowCount: rows.length, truncated: false });

const feature = (ring: Ring) => JSON.stringify({ type: "Polygon", coordinates: [ring] });

function places(n: number, spacing: number): Record<string, unknown>[] {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Bodega ${i}`, kind: "geofence", parentId: null, color: i === 0 ? "#E02424" : null, "geojson.geometry": feature(square(-70 + i * spacing, -33, 0.002)) }));
}

const size = () => ({ w: 100, h: 24 });

describe("data layers", () => {
  it("infers the geometry, name, key, colour, kind and parent columns", () => {
    const r = reading([{ id: "a", name: "Uno", kind: "geofence", parentId: null, color: null, "geojson.type": "Feature", "geojson.geometry": feature(square(-70, -33, 0.01)), "geojson.properties": "{}" }]);
    expect(resolveColumns(defaultLayer("n_1"), r)).toEqual({
      kind: "shapes",
      cols: { geometry: "geojson.geometry", properties: "geojson.properties", lat: null, lon: null, key: "id", label: "name", color: "color", kind: "kind", parent: "parentId" },
    });
    expect(resolveColumns(defaultLayer("n_1"), reading([{ codigo: "x", latitud: -33, longitud: -70 }]))).toMatchObject({ kind: "points", cols: { lat: "latitud", lon: "longitud", key: "codigo" } });
  });

  it("keeps an item's geometry and paths across readings when its cell did not change", () => {
    const spec = defaultLayer("n_1");
    const a = syncLayer(undefined, spec, { source: "n_1", reading: reading(places(3, 0.1)), visible: true }, 0);
    expect(a.items).toHaveLength(3);
    expect(a.items[0].color).toBe("#E02424");
    expect(a.items[1].color).toBe("#1C64F2");
    const rows = places(3, 0.1);
    rows[2]["geojson.geometry"] = feature(square(-60, -30, 0.002));
    const b = syncLayer(a, spec, { source: "n_1", reading: reading(rows), visible: true }, 0);
    expect(b.items[0].geo).toBe(a.items[0].geo);
    expect(b.items[0].paths).toBe(a.items[0].paths);
    expect(b.items[2].geo).not.toBe(a.items[2].geo);
    expect(syncLayer(b, spec, { source: "n_1", reading: b.reading, visible: false }, 0)).toBe(b);
    expect(b.visible).toBe(false);
  });

  it("counts rows without a readable geometry and refuses a layer whose geometry column is gone", () => {
    const rows = [...places(2, 0.1), { id: "bad", name: "x", "geojson.geometry": "nope" }];
    const l = syncLayer(undefined, defaultLayer("n_1"), { source: "n_1", reading: reading(rows), visible: true }, 1);
    expect(l.items).toHaveLength(2);
    expect(l.skipped).toBe(1);
    const spec = layerSchema.parse({ source: "n_1", columns: { geometry: "otra" } });
    expect(syncLayer(undefined, spec, { source: "n_1", reading: reading(rows), visible: true }, 0).items).toHaveLength(0);
  });

  it("groups pills that would overlap, by priority, until a zoom separates them", () => {
    const l = syncLayer(undefined, defaultLayer("n_1"), { source: "n_1", reading: reading(places(5, 0.01)), visible: true }, 0);
    const far = groupOverlaps(l.items, 8, size);
    expect(far).toHaveLength(1);
    expect(far[0]).toHaveLength(5);
    const near = groupOverlaps(l.items, 16, size);
    expect(near).toHaveLength(5);
    const z = zoomToSplit(l.items, 8, size);
    expect(z).toBeGreaterThan(8);
    expect(groupOverlaps(l.items, z, size).length).toBeGreaterThan(1);
    expect(groupOverlaps(l.items, z - 0.25, size)).toHaveLength(1);
    expect(groupText(far[0])).toBe("5 geocercas");
  });

  it("shows inner geofences only once their parent is large on screen, and groups them apart", () => {
    const rows = [
      { id: "p", name: "Planta", kind: "geofence", parentId: null, "geojson.geometry": feature(square(-70, -33, 0.01)) },
      { id: "i1", name: "Andén 1", kind: "inner_geofence", parentId: "p", "geojson.geometry": feature(square(-70.003, -33, 0.001)) },
      { id: "i2", name: "Andén 2", kind: "inner_geofence", parentId: "p", "geojson.geometry": feature(square(-69.997, -33, 0.001)) },
      { id: "r", name: "Ruta 1", kind: "route", parentId: null, "geojson.geometry": JSON.stringify({ type: "LineString", coordinates: [[-70.2, -33], [-70.1, -33.1]] }) },
    ];
    const l = syncLayer(undefined, defaultLayer("n_1"), { source: "n_1", reading: reading(rows), visible: true }, 0);
    const parent = l.byId.get("p")!;
    const open = openZoom(parent);
    expect(open).toBeGreaterThan(10);
    expect(open).toBeLessThan(16);
    const inner = l.byId.get("i1")!;
    expect(shown(l, inner, open - 0.5)).toBe(false);
    expect(shown(l, inner, open + 0.1)).toBe(true);
    const closed = groupLabels(l, open - 0.5, size).flat().map((it: Item) => it.id);
    expect(closed).not.toContain("i1");
    expect(closed).toContain("p");
    const opened = groupLabels(l, open + 3, size).flat().map((it: Item) => it.id);
    expect(opened).toEqual(expect.arrayContaining(["i1", "i2", "r"]));
    expect(opened).not.toContain("p");
    expect(groupText([l.byId.get("p")!, l.byId.get("r")!])).toBe("1 geocerca · 1 trayecto");
  });

  it("finds the Mercator affine of a projection and its zoom", () => {
    const world = 512 * 2 ** 12;
    const project = ([lon, lat]: [number, number]): [number, number] => [mercX(lon) * world - 1000, mercY(lat) * world - 2000];
    const m = affineOf(project, 0.3, 0.6)!;
    expect(m[0]).toBeCloseTo(world, 3);
    expect(m[3]).toBeCloseTo(world, 3);
    expect(Math.abs(m[1]) + Math.abs(m[2])).toBeLessThan(1e-3);
    const v = viewOf(m, { x: 0, y: 0, w: 800, h: 600 }, 1, false);
    expect(v.zoom).toBeCloseTo(12, 6);
    expect(v.view[2] - v.view[0]).toBeCloseTo(800 / world, 9);
  });
});
