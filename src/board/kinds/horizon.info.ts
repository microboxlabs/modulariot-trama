import { z } from "zod";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  time: z.string().min(1),
  value: z.string().min(1),
  series: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  bands: z.number().int().min(2).max(4).default(3),
  sort: z.enum(["name", "value"]).default("name"),
});

export type HorizonSpec = z.output<typeof spec>;

export const info: KindInfo<HorizonSpec> = {
  id: "horizon",
  label: "Horizonte",
  category: "Series",
  description: "Muchas series en poco alto: bandas plegadas que avanzan con la ventana de tiempo",
  icon: "M1.5 4.5h13M1.5 8h13M1.5 11.5h13M2 4.5l3-2 3 1 3-1.5 3 1M2 8l3-1 3-2 3 1 3-.5M2 11.5l3-1.5 3 .5 3-2 3 1",
  roles: [
    { id: "time", label: "Tiempo", type: "time", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Serie (una fila cada una)", type: "text", required: true },
  ],
  options: [
    { id: "bands", label: "Bandas", type: "number", min: 2, max: 4 },
    { id: "sort", label: "Orden de las filas", type: "choice", choices: [{ value: "name", label: "Por nombre" }, { value: "value", label: "Último valor, mayor primero" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 340 },
  title: (s) => s.label || s.value,
};
