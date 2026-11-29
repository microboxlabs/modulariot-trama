import { z } from "zod";
import { rulesSchema } from "./color";
import type { KindInfo } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  lat: z.string().min(1),
  lon: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  value: z.string().min(1).nullable().default(null),
  heading: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  trail: z.number().int().min(0).max(30).default(10),
  outline: z.enum(["auto", "none"]).default("auto"),
});

export type MapSpec = z.output<typeof spec>;

export const info: KindInfo<MapSpec> = {
  id: "map",
  label: "Mapa de posiciones",
  category: "Mapas",
  description: "Unidades con latitud y longitud que se desplazan entre lecturas y dejan estela; mapa esquemático, sin teselas",
  icon: "M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14zM8 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z",
  roles: [
    { id: "key", label: "Unidad", type: "text", required: true },
    { id: "lat", label: "Latitud", type: "number", required: true },
    { id: "lon", label: "Longitud", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false, auto: true },
    { id: "state", label: "Estado (texto)", type: "text", required: false, auto: true },
    { id: "value", label: "Valor", type: "number", required: false },
    { id: "heading", label: "Rumbo (grados)", type: "number", required: false, auto: true },
  ],
  options: [
    { id: "trail", label: "Largo de la estela (lecturas)", type: "number", min: 0, max: 30 },
    { id: "outline", label: "Contornos de países", type: "choice", choices: [{ value: "auto", label: "Si la zona es amplia" }, { value: "none", label: "Ninguno" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 380 },
  title: (s) => s.label || "Posiciones",
};
