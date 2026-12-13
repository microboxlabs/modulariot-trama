// Kinds for the palette that are a composed plot with one mark: the person picks columns, not marks.
import { z } from "zod";
import { AXES, axesOptions, axesShape, SCALES, scalesOptions, scalesShape } from "./axes";
import { noise, sampleReading } from "./draw";
import { kind as plot } from "./plot";
import type { PlotModel } from "./plot.data";
import type { PlotSpec } from "./plot.schema";
import type { KindInfo, LiveKind } from "./types";

const column = z.string().min(1);
const optional = column.nullable().default(null);
const common = { label: z.string().max(80).default(""), facet: optional, ...axesShape, ...scalesShape };
const COMMON = { label: "", facet: null, ...AXES, ...SCALES };
const FACET = { id: "facet", label: "Un panel por cada valor de", type: "text", required: false } as const;

type Common = z.output<z.ZodObject<typeof common>>;

/** A kind that draws `marks(spec)` as a composed plot; the rest of its spec goes to the plot unchanged. */
function preset<S extends Common>(info: Omit<KindInfo<S>, "title"> & Pick<LiveKind<S>, "sample">, marks: (s: S) => PlotSpec["marks"]): LiveKind<S, PlotModel> {
  const title = (s: S) => s.label || info.label;
  const toPlot = (s: S): PlotSpec => {
    const { facet, xAxis, yAxis, xTitle, yTitle, xScale, yScale, xMin, xMax, yMin, yMax } = s;
    return { marks: marks(s), label: title(s), facet, sort: "data", xAxis, yAxis, xTitle, yTitle, xScale, yScale, xMin, xMax, yMin, yMax };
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
    roles: [
      { id: "category", label: "Categoría", type: "text", required: true },
      { id: "value", label: "Valor", type: "number", required: true },
      { id: "series", label: "Series (color)", type: "text", required: false },
      FACET,
    ],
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
    roles: [
      { id: "time", label: "Período", type: "text", required: true },
      { id: "open", label: "Apertura", type: "number", required: true },
      { id: "close", label: "Cierre", type: "number", required: true },
      { id: "high", label: "Máximo", type: "number", required: true },
      { id: "low", label: "Mínimo", type: "number", required: true },
      FACET,
    ],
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
    roles: [
      { id: "x", label: "Antes, eje horizontal", type: "number", required: true },
      { id: "y", label: "Antes, eje vertical", type: "number", required: true },
      { id: "x2", label: "Después, eje horizontal", type: "number", required: true },
      { id: "y2", label: "Después, eje vertical", type: "number", required: true },
      { id: "name", label: "Nombre en la punta", type: "text", required: false },
      { id: "series", label: "Series (color)", type: "text", required: false },
      FACET,
    ],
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
