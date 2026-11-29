import { z } from "zod";
import { rulesSchema } from "./color";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  parent: z.string().min(1).nullable().default(null),
  category: z.string().min(1),
  key: z.string().min(1),
  value: z.string().min(1),
  state: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
});

export type TreemapSpec = z.output<typeof spec>;

export const info: KindInfo<TreemapSpec> = {
  id: "treemap",
  label: "Jerarquía",
  category: "Composición",
  description: "Partes de un todo en rectángulos que crecen y se reacomodan; clic en un grupo para acercar",
  icon: "M2 2.5h12v11H2zM8.5 2.5v11M2 8h6.5M8.5 9.5H14M11 9.5v4",
  roles: [
    { id: "parent", label: "Nivel superior", type: "text", required: false, auto: true },
    { id: "category", label: "Grupo", type: "text", required: true },
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 480, h: 360 },
  title: (s) => s.label || s.value,
};
