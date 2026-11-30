import { z } from "zod";
import { actionsSchema, formatsSchema } from "./actions";
import { rulesSchema, stateMapSchema } from "./color";
import { fieldsSchema } from "./fields";
import type { KindInfo } from "./types";
import { conditionSchema, MAX_CONDITIONS } from "../filter";

export const BASEMAP_IDS = ["esquematico", "calles", "satelite", "satelite_calles", "claro", "oscuro", "segun_tema"] as const;
export type BasemapId = (typeof BASEMAP_IDS)[number];

/** Base layers in the order the pickers show them; icons are 16 x 16 paths. */
export const BASEMAPS: { id: BasemapId; label: string; icon: string }[] = [
  { id: "esquematico", label: "Esquemático", icon: "M2.5 8h11M8 2.5v11M3.6 4.6C5 6 5 10 3.6 11.4M12.4 4.6C11 6 11 10 12.4 11.4M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z" },
  { id: "calles", label: "Calles", icon: "M2.5 13.5L6 2.5M13.5 13.5L10 2.5M8 3.5v1.6M8 7.2v1.6M8 10.9v1.6" },
  { id: "satelite", label: "Satélite", icon: "M5.2 5.2L3 3M3 3l2.7-.7M3 3l-.7 2.7M7 9l3-3M9.8 4.5l1.7 1.7M8.4 5.9L10.1 7.6M4.5 9.8l1.7 1.7M2.5 11.5l2 2M11 11a3.5 3.5 0 0 0 2.5-2.5" },
  { id: "satelite_calles", label: "Satélite con calles", icon: "M2.5 2.5h11v11h-11zM2.5 10.5l4-3l3 2.5l4-4M6.5 2.5v5" },
  { id: "claro", label: "Claro", icon: "M8 5.2a2.8 2.8 0 1 0 0 5.6a2.8 2.8 0 0 0 0-5.6zM8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1" },
  { id: "oscuro", label: "Oscuro", icon: "M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6z" },
  { id: "segun_tema", label: "Según el tema", icon: "M8 2.5a5.5 5.5 0 1 0 0 11zM8 2.5a5.5 5.5 0 0 1 0 11" },
];

export const TRAFFIC = { label: "Tránsito", icon: "M5.5 2.5h5v11h-5zM8 4.6v.01M8 8v.01M8 11.4v.01" };

const column = z.string().min(1);

export const detailSchema = z
  .strictObject({
    columns: z.array(column).min(1).max(12).nullable().default(null),
    lookup: z.strictObject({ query: z.string().min(1).max(128), parameter: z.string().min(1).max(128) }).nullable().default(null),
    fields: fieldsSchema,
  })
  .default({ columns: null, lookup: null, fields: [] });

export type MapDetail = z.output<typeof detailSchema>;

/** A column test that makes a unit `inactivo`, such as a lost signal or the engine off. */
export const flagSchema = z.strictObject({
  column,
  values: z.array(z.string().trim().min(1).max(80)).min(1).max(8),
  label: z.string().trim().min(1).max(40).optional(),
  fallback: z.array(column).max(2).optional(),
  newest: column.optional(),
  since: column.optional(),
});

/** Columns and values that make a unit `inactivo` before its state or value. */
export const inactiveSchema = z.array(flagSchema).max(4).default([]);

export const MARKER_STYLES = ["auto", "dot", "arrow", "modulariot"] as const;

/** How a unit is drawn; `modulariot` is the platform's pin, fed by these columns. */
export const markerSchema = z
  .strictObject({
    style: z.enum(MARKER_STYLES).default("auto"),
    speed: column.nullable().default(null),
    condition: column.nullable().default(null),
    lostSignal: flagSchema.nullable().default(null),
    engineOff: flagSchema.nullable().default(null),
  })
  .default({ style: "auto", speed: null, condition: null, lostSignal: null, engineOff: null });

export type MapMarker = z.output<typeof markerSchema>;

/** Conditions a map's legend applies to its own rows or a layer when no filter node feeds them. */
export const localFilterSchema = z.array(conditionSchema).max(MAX_CONDITIONS).default([]);

export const FACET_GLYPHS = ["dot", "trip"] as const;

/**
 * A column the map does not draw but its legend offers as a control, such as `in_trip`. Each option lets
 * through the rows whose cell is one of its `values` ("" for an empty cell); without options, a boolean
 * column offers Sí and No and another column its values, when it has at most 8.
 */
export const facetSchema = z.strictObject({
  column,
  label: z.string().trim().min(1).max(40),
  glyph: z.enum(FACET_GLYPHS).default("dot"),
  options: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(40),
        values: z.array(z.string().max(200)).min(1).max(12),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().default(null),
      }),
    )
    .max(12)
    .nullable()
    .default(null),
});

export type MapFacet = z.output<typeof facetSchema>;

export const LAYER_KINDS = ["auto", "points", "shapes"] as const;
export const MAX_LAYERS = 12;
const optionalColumn = column.nullable().default(null);

/** Columns a data layer reads; null ones are inferred from the rows. */
export const layerColumnsSchema = z
  .strictObject({
    geometry: optionalColumn,
    properties: optionalColumn,
    lat: optionalColumn,
    lon: optionalColumn,
    key: optionalColumn,
    label: optionalColumn,
    color: optionalColumn,
    kind: optionalColumn,
    parent: optionalColumn,
  })
  .default({ geometry: null, properties: null, lat: null, lon: null, key: null, label: null, color: null, kind: null, parent: null });

/** A map input other than the first: its rows drawn as a layer of points or shapes. `source` is the node the edge comes from. */
export const layerSchema = z.strictObject({
  source: z.string().min(1).max(128),
  name: z.string().trim().max(60).default(""),
  kind: z.enum(LAYER_KINDS).default("auto"),
  visible: z.boolean().default(true),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().default(null),
  columns: layerColumnsSchema,
  minZoom: z.number().min(0).max(22).nullable().default(null),
  detail: z
    .strictObject({ columns: z.array(column).min(1).max(12).nullable().default(null), fields: fieldsSchema })
    .default({ columns: null, fields: [] }),
  filter: localFilterSchema,
});

export type LayerSpec = z.output<typeof layerSchema>;
export type LayerColumns = z.output<typeof layerColumnsSchema>;

/** The config of an input that has none yet. */
export const defaultLayer = (source: string): LayerSpec => layerSchema.parse({ source });

const spec = z.strictObject({
  key: z.string().min(1),
  lat: z.string().min(1),
  lon: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  value: z.string().min(1).nullable().default(null),
  heading: z.string().min(1).nullable().default(null),
  name: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  states: stateMapSchema,
  inactive: inactiveSchema,
  marker: markerSchema,
  trail: z.number().int().min(0).max(30).default(10),
  outline: z.enum(["auto", "none"]).default("auto"),
  basemap: z.enum(BASEMAP_IDS).default("esquematico"),
  traffic: z.boolean().default(false),
  formats: formatsSchema,
  actions: actionsSchema,
  detail: detailSchema,
  facets: z.array(facetSchema).max(6).default([]),
  filter: localFilterSchema,
  layers: z
    .array(layerSchema)
    .max(MAX_LAYERS)
    .refine((l) => new Set(l.map((x) => x.source)).size === l.length, "Cada capa tiene su propio nodo de origen")
    .default([]),
});

export type MapSpec = z.output<typeof spec>;

export const info: KindInfo<MapSpec> = {
  id: "map",
  label: "Mapa de posiciones",
  category: "Mapas",
  description: "Unidades con latitud y longitud que se desplazan entre lecturas y dejan estela, sobre un mapa esquemático o un mapa de Mapbox con calles, satélite y tránsito",
  icon: "M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14zM8 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z",
  roles: [
    { id: "key", label: "Unidad", type: "text", required: true },
    { id: "lat", label: "Latitud", type: "number", required: true },
    { id: "lon", label: "Longitud", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false, auto: true },
    { id: "state", label: "Estado (texto)", type: "text", required: false, auto: true },
    { id: "value", label: "Valor", type: "number", required: false },
    { id: "heading", label: "Rumbo (grados)", type: "number", required: false, auto: true },
    { id: "name", label: "Nombre en la ficha", type: "text", required: false },
  ],
  options: [
    { id: "trail", label: "Largo de la estela (lecturas)", type: "number", min: 0, max: 30 },
    { id: "outline", label: "Contornos de países", type: "choice", choices: [{ value: "auto", label: "Si la zona es amplia" }, { value: "none", label: "Ninguno" }] },
    { id: "basemap", label: "Mapa base", type: "choice", choices: BASEMAPS.map((b) => ({ value: b.id, label: b.label, icon: b.icon })) },
    { id: "traffic", label: "Tránsito en vivo", type: "boolean" },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 380 },
  title: (s) => s.label || "Posiciones",
};
