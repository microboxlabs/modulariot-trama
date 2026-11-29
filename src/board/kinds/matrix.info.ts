import { z } from "zod";
import { rulesSchema, stateMapSchema } from "./color";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  value: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  category: z.string().min(1).nullable().default(null),
  time: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  states: stateMapSchema,
});

export type MatrixSpec = z.output<typeof spec>;

export const info: KindInfo<MatrixSpec> = {
  id: "matrix",
  label: "Matriz de estado",
  category: "Estado",
  description: "Una celda fija por elemento, agrupadas; se ve de un vistazo cuáles cambiaron de estado",
  icon: "M2 2h3v3H2zM6.5 2h3v3h-3zM11 2h3v3h-3zM2 6.5h3v3H2zM6.5 6.5h3v3h-3zM11 6.5h3v3h-3zM2 11h3v3H2zM6.5 11h3v3h-3z",
  roles: [
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
    { id: "value", label: "Valor", type: "number", required: false, auto: true },
    { id: "category", label: "Grupo", type: "text", required: false, auto: true },
    { id: "time", label: "Tiempo", type: "time", required: false },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 340 },
  title: (s) => s.label || s.state || s.value || s.key,
};
