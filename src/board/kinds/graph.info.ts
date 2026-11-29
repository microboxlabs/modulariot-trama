import { z } from "zod";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  source: z.string().min(1),
  target: z.string().min(1),
  value: z.string().min(1).nullable().default(null),
  category: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  labels: z.enum(["auto", "none"]).default("auto"),
});

export type GraphSpec = z.output<typeof spec>;

export const info: KindInfo<GraphSpec> = {
  id: "graph",
  label: "Red",
  category: "Flujos y relaciones",
  description: "Entidades y sus relaciones: los nodos llegan, se enlazan y se acomodan",
  icon: "M4 4.5a1.5 1.5 0 1 0 0-.01M12 3a1.5 1.5 0 1 0 0-.01M8.5 12.5a1.5 1.5 0 1 0 0-.01M5.3 5.3l2.4 5.6M10.6 4.2 5.5 4.4M11.5 4.5l-2.3 6.6",
  roles: [
    { id: "source", label: "Origen", type: "text", required: true },
    { id: "target", label: "Destino", type: "text", required: true },
    { id: "value", label: "Peso", type: "number", required: false },
    { id: "category", label: "Grupo del origen", type: "text", required: false },
  ],
  options: [{ id: "labels", label: "Nombres", type: "choice", choices: [{ value: "auto", label: "Los que caben" }, { value: "none", label: "Ninguno" }] }],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 400 },
  title: (s) => s.label || `${s.source} → ${s.target}`,
};
