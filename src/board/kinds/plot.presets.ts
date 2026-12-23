// Kinds for the palette that are a composed plot with one mark: the person picks columns, not marks.
import { z } from "zod";
import { AXES, axesOptions, axesShape, SCALES, scalesOptions, scalesShape } from "./axes";
import { noise, sampleReading } from "./draw";
import { kind as plot } from "./plot";
import type { PlotModel } from "./plot.data";
import type { PlotSpec } from "./plot.schema";
import type { KindInfo, LiveKind, RoleDef, RoleId } from "./types";

const column = z.string().min(1);
const optional = column.nullable().default(null);
const common = { label: z.string().max(80).default(""), facet: optional, ...axesShape, ...scalesShape };
const COMMON = { label: "", facet: null, ...AXES, ...SCALES };
const need = (id: RoleId, label: string, type: RoleDef["type"] = "number"): RoleDef => ({ id, label, type, required: true });
const may = (id: RoleId, label: string): RoleDef => ({ id, label, type: "text", required: false });
const FACET = may("facet", "Un panel por cada valor de");

type Common = z.output<z.ZodObject<typeof common>>;

/** A kind that draws `marks(spec)` as a composed plot; the rest of its spec goes to the plot unchanged. */
function preset<S extends Common>(info: Omit<KindInfo<S>, "title"> & Pick<LiveKind<S>, "sample">, marks: (s: S) => PlotSpec["marks"]): LiveKind<S, PlotModel> {
  const title = (s: S) => s.label || info.label;
  const toPlot = (s: S): PlotSpec => {
    const { facet, xAxis, yAxis, xTitle, yTitle, xScale, yScale, xMin, xMax, yMin, yMax } = s;
    const sort = "sort" in s ? (s.sort as PlotSpec["sort"]) : "data";
    return { marks: marks(s), label: title(s), facet, sort, colors: "series", xAxis, yAxis, xTitle, yTitle, xScale, yScale, xMin, xMax, yMin, yMax };
  };
  return {
    ...info,
    title,
    update: (prev, r, s, t) => plot.update(prev, r, toPlot(s), t),
    draw: (ctx, m, s, f) => plot.draw(ctx, m, toPlot(s), f),
    hit: (m, s, f, p) => plot.hit(m, toPlot(s), f, p),
    summary: (m, s) => plot.summary(m, toPlot(s)),
  };
}

const boxSpec = z.strictObject({ category: column, value: column, series: optional, orientation: z.enum(["vertical", "horizontal"]).default("vertical"), ...common });

export const box = preset(
  {
    id: "box",
    label: "Cajas",
    category: "Estado",
    description: "Cómo se reparten las filas de cada categoría: mediana, mitad central, extremos y valores atípicos",
    icon: "M4 2.5v2M4 11.5v2M2.5 4.5h3v7h-3zM2.5 8h3M11.5 4v2.5M11.5 12v1.5M10 6.5h3V12h-3zM10 9.5h3",
    roles: [need("category", "Categoría", "text"), need("value", "Valor"), may("series", "Series (color)"), FACET],
    options: [
      { id: "orientation", label: "Dirección", type: "choice", choices: [{ value: "vertical", label: "Verticales" }, { value: "horizontal", label: "Horizontales" }] },
      ...axesOptions,
      ...scalesOptions,
    ],
    schema: boxSpec,
    migrate: (raw) => raw,
    size: { w: 480, h: 320 },
    sample: (step = 0) => {
      const zones = ["norte", "centro", "sur"];
      const rows = Array.from({ length: 90 }, (_, i) => ({ zona: zones[i % 3], minutos: Math.round(40 + (i % 3) * 8 + 14 * noise(i * 7 + step) + (i % 31 === 0 ? 45 : 0)) }));
      return { reading: sampleReading(rows), spec: { category: "zona", value: "minutos", series: null, orientation: "vertical" as const, ...COMMON, label: "Minutos de entrega" } };
    },
  },
  (s) => {
    const flat = s.orientation === "horizontal";
    return [{ type: "box", x: flat ? s.value : s.category, y: flat ? s.category : s.value, series: s.series, orientation: s.orientation }];
  },
);

const candleSpec = z.strictObject({ time: column, open: column, close: column, high: column, low: column, ...common });

export const candle = preset(
  {
    id: "candle",
    label: "Velas",
    category: "Tiempo",
    description: "Apertura, cierre, máximo y mínimo de cada período de un precio o un saldo",
    icon: "M4 2v2.5M4 10v3M2.5 4.5h3V10h-3zM11.5 3.5V6M11.5 11.5V14M10 6h3v5.5h-3z",
    roles: [need("time", "Período", "text"), need("open", "Apertura"), need("close", "Cierre"), need("high", "Máximo"), need("low", "Mínimo"), FACET],
    options: [...axesOptions, ...scalesOptions],
    schema: candleSpec,
    migrate: (raw) => raw,
    size: { w: 600, h: 320 },
    sample: (step = 0) => {
      const level = (i: number) => 100 + 12 * Math.sin((i + step) / 4) + 3 * noise(i * 5);
      const rows = Array.from({ length: 30 }, (_, i) => {
        const [open, close] = [level(i), level(i + 1)];
        const day = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10);
        return { dia: day, apertura: +open.toFixed(1), cierre: +close.toFixed(1), maximo: +(Math.max(open, close) + 2).toFixed(1), minimo: +(Math.min(open, close) - 2).toFixed(1) };
      });
      return { reading: sampleReading(rows), spec: { time: "dia", open: "apertura", close: "cierre", high: "maximo", low: "minimo", ...COMMON, label: "Saldo diario" } };
    },
  },
  (s) => [{ type: "candle", x: s.time, open: s.open, close: s.close, high: s.high, low: s.low }],
);

const arrowSpec = z.strictObject({ x: column, y: column, x2: column, y2: column, series: optional, name: optional, ...common });

export const arrow = preset(
  {
    id: "arrow",
    label: "Flechas",
    category: "Flujos y relaciones",
    description: "El cambio de cada fila entre dos momentos, en dos medidas a la vez: de un punto a otro",
    icon: "M2.5 12.5l4.5-6M7 6.5H4.5M7 6.5V9M8.5 13l5-3.5M13.5 9.5H11M13.5 9.5l-1 2.2M9 3l4 1.5M13 4.5l-2.2-.2M13 4.5l-1.4 1.6",
    roles: [need("x", "Antes, eje horizontal"), need("y", "Antes, eje vertical"), need("x2", "Después, eje horizontal"), need("y2", "Después, eje vertical"), may("name", "Nombre en la punta"), may("series", "Series (color)"), FACET],
    options: [...axesOptions, ...scalesOptions],
    schema: arrowSpec,
    migrate: (raw) => raw,
    size: { w: 520, h: 340 },
    sample: (step = 0) => {
      const zones = ["Norte", "Centro", "Sur", "Costa", "Valle"];
      const rows = zones.map((zona, i) => {
        const [costo, puntual] = [90 + i * 11, 72 + ((i * 7) % 5) * 4];
        return { zona, costo_antes: costo, puntual_antes: puntual, costo_despues: Math.round(costo - 12 + 20 * noise(i + step)), puntual_despues: Math.round(puntual + 9 - 10 * noise(i * 3 + step)) };
      });
      return { reading: sampleReading(rows), spec: { x: "costo_antes", y: "puntual_antes", x2: "costo_despues", y2: "puntual_despues", series: null, name: "zona", ...COMMON, label: "Costo y puntualidad" } };
    },
  },
  (s) => [
    { type: "arrow", x: s.x, y: s.y, x2: s.x2, y2: s.y2, series: s.series },
    ...(s.name ? [{ type: "text" as const, x: s.x2, y: s.y2, text: s.name }] : []),
  ],
);

/** Rows around two centres, for the previews of the kinds that show where rows concentrate. */
function clusters(step: number, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const [cx, cy] = i % 3 === 0 ? [62, 30] : [38, 55];
    const spread = (k: number) => 9 * (noise(i * k + step) + noise(i * (k + 4) + 2 * step));
    return { carga: +(cx + spread(3)).toFixed(1), minutos: +(cy + spread(7)).toFixed(1), turno: i % 3 === 0 ? "noche" : "día" };
  });
}

const COUNT = z.enum(["auto", "10", "20", "40"]).default("auto");
const hexSpec = z.strictObject({ x: column, y: column, count: COUNT, shape: z.enum(["hex", "rect"]).default("hex"), ...common });

export const hexbin = preset(
  {
    id: "hexbin",
    label: "Hexágonos",
    category: "Flujos y relaciones",
    description: "Cuántas filas caen en cada zona de dos medidas, cuando son demasiadas para verlas como puntos",
    icon: "M5 2.6l2.6 1.5v3L5 8.6 2.4 7.1v-3zM11 2.6l2.6 1.5v3L11 8.6 8.4 7.1v-3zM8 7.9l2.6 1.5v3L8 13.9l-2.6-1.5v-3z",
    roles: [need("x", "Eje horizontal"), need("y", "Eje vertical"), FACET],
    options: [
      { id: "count", label: "Hexágonos a lo ancho", type: "choice", choices: [{ value: "auto", label: "Automáticos" }, { value: "10", label: "Cerca de 10" }, { value: "20", label: "Cerca de 20" }, { value: "40", label: "Cerca de 40" }] },
      { id: "shape", label: "Forma de las zonas", type: "choice", choices: [{ value: "hex", label: "Hexágonos" }, { value: "rect", label: "Cuadros" }] },
      ...axesOptions,
      ...scalesOptions,
    ],
    schema: hexSpec,
    migrate: (raw) => raw,
    size: { w: 520, h: 340 },
    sample: (step = 0) => ({ reading: sampleReading(clusters(step, 600)), spec: { x: "carga", y: "minutos", count: "auto" as const, shape: "hex" as const, ...COMMON, label: "Carga y minutos" } }),
  },
  (s) => [{ type: "hex", x: s.x, y: s.y, count: s.count, shape: s.shape }],
);

const densitySpec = z.strictObject({ x: column, y: column, series: optional, points: z.boolean().default(true), ...common });

export const density = preset(
  {
    id: "density",
    label: "Densidad",
    category: "Flujos y relaciones",
    description: "Dónde se concentran las filas en dos medidas: curvas de nivel, una familia por serie",
    icon: "M8 2.5c3.2 0 5.5 2 5.5 5s-2.6 6-5.8 6S2.5 11 2.5 8 4.8 2.5 8 2.5zM8 5c1.7 0 3 1 3 2.7S9.6 11 7.9 11 5 9.7 5 8s1.3-3 3-3zM8 7.3a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8z",
    roles: [need("x", "Eje horizontal"), need("y", "Eje vertical"), may("series", "Series (color)"), FACET],
    options: [{ id: "points", label: "Dibujar cada fila como un punto", type: "boolean" }, ...axesOptions, ...scalesOptions],
    schema: densitySpec,
    migrate: (raw) => raw,
    size: { w: 520, h: 340 },
    sample: (step = 0) => ({ reading: sampleReading(clusters(step, 240)), spec: { x: "carga", y: "minutos", series: "turno", points: true, ...COMMON, label: "Carga y minutos por turno" } }),
  },
  (s) => [
    { type: "density", x: s.x, y: s.y, series: s.series },
    ...(s.points ? [{ type: "dot" as const, x: s.x, y: s.y, series: s.series, size: null }] : []),
  ],
);

const cellsSpec = z.strictObject({
  x: column,
  y: column,
  value: column,
  reduce: z.enum(["sum", "mean", "max", "min", "count"]).default("sum"),
  palette: z.enum(["auto", "sequential", "diverging", "diverging_reversed"]).default("auto"),
  labels: z.boolean().default(false),
  sort: z.enum(["data", "value", "name"]).default("data"),
  ...common,
});

export const cells = preset(
  {
    id: "cells",
    label: "Celdas",
    category: "Estado",
    description: "Un valor por cada cruce de dos categorías, como color: días por mes, hora por lugar, una matriz de correlaciones",
    icon: "M2.5 2.5h3v3h-3zM6.5 2.5h3v3h-3zM10.5 2.5h3v3h-3zM2.5 6.5h3v3h-3zM6.5 6.5h3v3h-3zM10.5 6.5h3v3h-3zM2.5 10.5h3v3h-3zM6.5 10.5h3v3h-3zM10.5 10.5h3v3h-3z",
    roles: [need("x", "Columnas", "text"), need("y", "Filas", "text"), need("value", "Valor (color)"), FACET],
    options: [
      { id: "reduce", label: "Varias filas en una celda", type: "choice", choices: [{ value: "sum", label: "Suma" }, { value: "mean", label: "Promedio" }, { value: "max", label: "Máximo" }, { value: "min", label: "Mínimo" }, { value: "count", label: "Cuenta" }] },
      { id: "palette", label: "Colores", type: "choice", choices: [{ value: "auto", label: "Automáticos" }, { value: "sequential", label: "De menos a más" }, { value: "diverging", label: "Dos colores desde el cero" }, { value: "diverging_reversed", label: "Dos colores desde el cero, invertidos" }] },
      { id: "labels", label: "Escribir el valor en cada celda", type: "boolean" },
      { id: "sort", label: "Orden de las categorías", type: "choice", choices: [{ value: "data", label: "Como llegan" }, { value: "value", label: "Filas de mayor a menor" }, { value: "name", label: "Por nombre" }] },
      ...axesOptions,
    ],
    schema: cellsSpec,
    migrate: (raw) => raw,
    size: { w: 560, h: 320 },
    sample: (step = 0) => {
      const days = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
      const rows = days.flatMap((dia, d) => Array.from({ length: 12 }, (_, h) => ({ hora: `${String(h * 2).padStart(2, "0")}h`, dia, viajes: Math.round(40 + 30 * Math.sin((h + step) / 2) * (d < 5 ? 1 : 0.4) + 12 * noise(d * 13 + h)) })));
      return { reading: sampleReading(rows), spec: { x: "hora", y: "dia", value: "viajes", reduce: "sum" as const, palette: "auto" as const, labels: false, sort: "data" as const, ...COMMON, label: "Viajes por hora y día" } };
    },
  },
  (s) => [{ type: "cell", x: s.x, y: s.y, value: s.value, reduce: s.reduce, palette: s.palette, label: s.labels }],
);
