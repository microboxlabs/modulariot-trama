import { z } from "zod";
import { rulesSchema } from "./color";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  value: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  min: z.number().nullable().default(null),
  max: z.number().nullable().default(null),
});

export type BeeswarmSpec = z.output<typeof spec>;

export const info: KindInfo<BeeswarmSpec> = {
  id: "beeswarm",
  label: "Enjambre",
  category: "Estado",
  description: "Un punto por elemento sobre su valor; se ve quién está fuera de rango ahora",
  icon: "M2 13.5h12M4 10.5h.01M6.5 9h.01M6.5 11.5h.01M9 10h.01M9 7.5h.01M11.5 10.5h.01M13 8h.01",
  roles: [
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
  ],
  options: [
    { id: "min", label: "Mínimo del eje", type: "number", min: -1e12, max: 1e12 },
    { id: "max", label: "Máximo del eje", type: "number", min: -1e12, max: 1e12 },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 260 },
  title: (s) => s.label || s.value,
};
