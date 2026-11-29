import { z } from "zod";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  source: z.string().min(1),
  target: z.string().min(1),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  particles: z.boolean().default(true),
  align: z.enum(["justify", "left"]).default("justify"),
});

export type SankeySpec = z.output<typeof spec>;

export const info: KindInfo<SankeySpec> = {
  id: "sankey",
  label: "Flujo",
  category: "Flujos y relaciones",
  description: "Volúmenes que pasan entre etapas; los enlaces engrosan y los nodos se reordenan con cada lectura",
  icon: "M2 4h2.5c4 0 4 8 8 8H14M2 4h2.5c4 0 4-1 8-1H14M1.5 2.5v3M14.5 1.5v3M14.5 10.5v3",
  roles: [
    { id: "source", label: "Origen", type: "text", required: true },
    { id: "target", label: "Destino", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
  ],
  options: [
    { id: "particles", label: "Partículas al llegar cada lectura", type: "boolean" },
    { id: "align", label: "Alineación", type: "choice", choices: [{ value: "justify", label: "Finales a la derecha" }, { value: "left", label: "Por etapa desde la izquierda" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 340 },
  title: (s) => s.label || `${s.source} → ${s.target}`,
};
