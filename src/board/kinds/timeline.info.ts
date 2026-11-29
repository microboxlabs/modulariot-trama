import { z } from "zod";
import { rulesSchema } from "./color";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  time: z.string().min(1),
  end: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  value: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  window: z.enum(["auto", "1h", "6h", "24h"]).default("auto"),
  sort: z.enum(["name", "state"]).default("name"),
  rules: rulesSchema,
});

export type TimelineSpec = z.output<typeof spec>;

export const info: KindInfo<TimelineSpec> = {
  id: "timeline",
  label: "Línea de tiempo",
  category: "Estado",
  description: "Qué le pasó a cada unidad en las últimas horas: tramos de estado por carril que avanzan con el tiempo",
  icon: "M1.5 4h5M8 4h6.5M1.5 8h2.5M5.5 8h9M1.5 12h8M11 12h3.5",
  roles: [
    { id: "key", label: "Unidad (un carril cada una)", type: "text", required: true },
    { id: "time", label: "Inicio", type: "time", required: true },
    { id: "end", label: "Fin", type: "time", required: false },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
    { id: "value", label: "Valor (reglas)", type: "number", required: false },
  ],
  options: [
    {
      id: "window",
      label: "Ventana",
      type: "choice",
      choices: [
        { value: "auto", label: "Todo lo leído" },
        { value: "1h", label: "Última hora" },
        { value: "6h", label: "Últimas 6 horas" },
        { value: "24h", label: "Últimas 24 horas" },
      ],
    },
    { id: "sort", label: "Orden de los carriles", type: "choice", choices: [{ value: "name", label: "Por nombre" }, { value: "state", label: "Estado actual, crítico primero" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 320 },
  title: (s) => s.label || "Línea de tiempo",
};
