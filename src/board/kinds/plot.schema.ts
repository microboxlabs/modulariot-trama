import { z } from "zod";
import { axesShape, scalesShape } from "./axes";

const column = z.string().min(1);
const series = column.nullable().default(null);

const bar = z.strictObject({
  type: z.literal("bar"),
  x: column,
  y: column,
  series,
  stack: z.boolean().default(true),
  orientation: z.enum(["vertical", "horizontal"]).default("vertical"),
  base: column.nullable().default(null),
  width: z.number().min(0.1).max(1).default(1),
  label: z.enum(["none", "value", "series"]).default("none"),
  order: z.enum(["value", "data"]).default("value"),
});
const bins = z.strictObject({
  type: z.literal("bins"),
  x: column,
  series,
  count: z.enum(["auto", "10", "20", "40"]).default("auto"),
  stack: z.boolean().default(true),
  cumulative: z.boolean().default(false),
  highlight: z.number().nullable().default(null),
});
const dot = z.strictObject({ type: z.literal("dot"), x: column, y: column, series, size: column.nullable().default(null) });
const line = z.strictObject({ type: z.literal("line"), x: column, y: column, series });
const area = z.strictObject({ type: z.literal("area"), x: column, y: column, series, stack: z.boolean().default(true) });
const tick = z.strictObject({ type: z.literal("tick"), x: column, y: column, series });
const text = z.strictObject({ type: z.literal("text"), x: column, y: column, text: column });
const orientation = z.enum(["vertical", "horizontal"]).default("vertical");
const box = z.strictObject({ type: z.literal("box"), x: column, y: column, series, orientation });
const arrow = z.strictObject({ type: z.literal("arrow"), x: column, y: column, x2: column, y2: column, series });
const candle = z.strictObject({ type: z.literal("candle"), x: column, open: column, close: column, high: column, low: column });
const hex = z.strictObject({ type: z.literal("hex"), x: column, y: column, count: z.enum(["auto", "10", "20", "40"]).default("auto"), shape: z.enum(["hex", "rect"]).default("hex") });
const rect = z.strictObject({
  type: z.literal("rect"),
  x: column,
  x2: column,
  y: column,
  y2: column.nullable().default(null),
  value: column.nullable().default(null),
  palette: z.enum(["auto", "sequential", "diverging", "diverging_reversed"]).default("auto"),
  series,
});
const density = z.strictObject({ type: z.literal("density"), x: column, y: column, series });
const cell = z.strictObject({
  type: z.literal("cell"),
  x: column,
  y: column,
  value: column,
  reduce: z.enum(["sum", "mean", "max", "min", "count"]).default("sum"),
  palette: z.enum(["auto", "sequential", "diverging", "diverging_reversed"]).default("auto"),
  label: z.boolean().default(false),
});
const rule = z.strictObject({
  type: z.literal("rule"),
  x: z.number().nullable().default(null),
  y: z.number().nullable().default(null),
  label: z.string().trim().max(40).default(""),
});

const mark = z.discriminatedUnion("type", [bar, bins, dot, line, area, tick, text, box, arrow, candle, hex, density, cell, rect, rule]);

export const MAX_MARKS = 8;

export const spec = z.strictObject({
  marks: z
    .array(mark)
    .max(MAX_MARKS)
    .default([])
    .superRefine((marks, ctx) => {
      marks.forEach((m, i) => {
        if (m.type === "rule" && (m.x === null) === (m.y === null)) ctx.addIssue({ code: "custom", path: [i], message: "a rule takes x or y, one of them" });
      });
    }),
  label: z.string().max(80).default(""),
  /** One panel per value of this column, all on the same axes. */
  facet: column.nullable().default(null),
  sort: z.enum(["data", "value", "name"]).default("data"),
  /** `ordinal`: the series are steps of one scale, coloured from the cool end to the warm one in the order they come. */
  colors: z.enum(["series", "ordinal"]).default("series"),
  ...axesShape,
  ...scalesShape,
});

export type PlotSpec = z.output<typeof spec>;
export type MarkSpec = PlotSpec["marks"][number];
export type MarkOf<T extends MarkSpec["type"]> = Extract<MarkSpec, { type: T }>;

export const MARK_LABEL: Record<MarkSpec["type"], string> = {
  bar: "Barras",
  bins: "Tramos",
  dot: "Puntos",
  line: "Línea",
  area: "Área",
  tick: "Marcas",
  text: "Texto",
  box: "Cajas",
  arrow: "Flechas",
  candle: "Velas",
  hex: "Hexágonos",
  density: "Densidad",
  cell: "Celdas",
  rect: "Rectángulos",
  rule: "Regla",
};
