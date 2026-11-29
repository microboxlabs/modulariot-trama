import { geoBounds } from "d3-geo";
import type { Feature, Geometry, MultiLineString } from "geojson";
import { feature, mesh } from "topojson-client";
import type { GeometryCollection, Topology } from "topojson-specification";
import countries from "world-atlas/countries-110m.json";

export interface Country {
  feature: Feature<Geometry>;
  /** [[west, south], [east, north]] in degrees. */
  bounds: [[number, number], [number, number]];
}

export interface Atlas {
  countries: Country[];
  borders: MultiLineString;
}

const topo = countries as unknown as Topology<{ countries: GeometryCollection }>;
const all = feature(topo, topo.objects.countries);

/** Natural Earth 1:110m countries (public domain) via world-atlas; schematic only. */
export const atlas: Atlas = {
  countries: all.features.map((f) => ({ feature: f, bounds: geoBounds(f) })),
  borders: mesh(topo, topo.objects.countries, (a, b) => a !== b),
};
