// The recipes the browser dev build shows while the repo's recetas/ folder has none. Fictional data.
import { PROJECT_SCOPED } from "../board/document";
import type { RawPackage } from "./simulated";

const ROWS: unknown[][] = [
  ["P-1001", "Comercial Andina", "2026-11-03", "2026-11-04", 1250000],
  ["P-1002", "Ferretería Sur", "2026-11-05", "2026-11-19", 380000],
  ["P-1003", "Comercial Andina", "2026-11-08", "2026-11-08", 920000],
  ["P-1004", "Distribuidora Norte", "2026-11-10", "2026-11-25", 2140000],
  ["P-1005", "Ferretería Sur", "2026-11-12", "2026-11-15", 410000],
  ["P-1006", "Almacenes del Valle", "2026-11-15", "2026-11-16", 760000],
  ["P-1007", "Distribuidora Norte", "2026-11-18", "2026-12-02", 1830000],
  ["P-1008", "Almacenes del Valle", "2026-11-20", "2026-11-21", 540000],
];

const query = (ref: string, statement: string, title: string) => ({ op: "add_query", ref, connectionId: PROJECT_SCOPED, statement, title });

export const SAMPLE: RawPackage = {
  manifest: {
    format: 1,
    id: "ejemplo-entregas",
    version: "0.1.0",
    title: "Entregas atrasadas (ejemplo)",
    summary: "Receta de ejemplo del navegador. Lee una planilla de pedidos y muestra qué clientes reciben tarde y cuánto vale lo atrasado.",
    questions: ["¿Qué pedidos llegaron tarde?", "¿Qué clientes acumulan más días de atraso?", "¿Cuánto vale lo que llegó tarde?"],
    systems: [{ role: "planilla", type: "FILE", label: "Planilla de pedidos", requires: ["Una fila por pedido", "Fecha comprometida y fecha de entrega"] }],
    parameters: [{ name: "tolerancia", type: "number", title: "Días de tolerancia", default: 2, help: "Un pedido cuenta como atrasado cuando pasa estos días de la fecha comprometida." }],
    sources: [{
      name: "ej_pedidos_planilla",
      title: "Pedidos",
      system: "planilla",
      expects: [
        { name: "pedido", type: "text" },
        { name: "cliente", type: "text" },
        { name: "fecha_comprometida", type: "date" },
        { name: "fecha_entrega", type: "date" },
        { name: "monto", type: "number" },
      ],
      example: { rows: ROWS },
    }],
    steps: [{ name: "ej_atrasos", title: "Días de atraso", technique: "compute", says: "Cuenta los días entre la fecha comprometida y la entrega, menos la tolerancia.", inputs: ["ej_pedidos_planilla"], code: "pasos/atrasos.sql", key: ["pedido"] }],
    tables: [{ name: "ej_entregas", title: "Entregas", input: "ej_atrasos", description: "Una fila por pedido entregado, con sus días de atraso." }],
    boards: ["pizarras/1-atrasos.json"],
    controls: [{
      id: "atraso-largo",
      title: "Pedidos con más de 10 días de atraso",
      says: "Cada fila es un pedido que llegó más de 10 días tarde.",
      severity: "aviso",
      sql: "select pedido, cliente, dias_atraso from ej_entregas where dias_atraso > 10 order by dias_atraso desc",
      key: ["pedido"],
      message: "El pedido {pedido} de {cliente} llegó {dias_atraso} días tarde.",
    }],
  },
  files: {
    "LEEME.md": [
      "## Qué responde",
      "",
      "Qué pedidos llegaron tarde, qué clientes acumulan más días de atraso y cuánto vale lo atrasado.",
      "",
      "## Qué necesita",
      "",
      "Una planilla con una fila por pedido: `pedido`, `cliente`, `fecha_comprometida`, `fecha_entrega` y `monto`.",
      "",
      "## Supuestos",
      "",
      "- Un pedido sin fecha de entrega no cuenta.",
      "- Los días de tolerancia se restan a cada atraso.",
    ].join("\n"),
    "pasos/atrasos.sql": "select pedido, cliente, fecha_comprometida, fecha_entrega, monto,\n  greatest(0, date_diff('day', fecha_comprometida, fecha_entrega) - {{tolerancia}}) as dias_atraso\nfrom ej_pedidos_planilla\nwhere fecha_entrega is not null",
    "pizarras/1-atrasos.json": {
      title: "Entregas atrasadas",
      ops: [
        query("q1", "select cliente, sum(dias_atraso) as dias from ej_entregas group by cliente order by dias desc", "Días de atraso por cliente"),
        { op: "add_node", ref: "n1", kind: "query", x: 0, y: 80, queryId: "q1" },
        { op: "add_node", ref: "v1", kind: "live", x: 380, y: 0, w: 480, h: 300, view: { kind: "ranking", spec: { key: "cliente", value: "dias", label: "Días de atraso por cliente" } } },
        { op: "add_edge", from: "n1", to: "v1" },
        query("q2", "select sum(monto) as monto from ej_entregas where dias_atraso > 0", "Monto atrasado"),
        { op: "add_node", ref: "n2", kind: "query", x: 0, y: 420, queryId: "q2" },
        { op: "add_node", ref: "v2", kind: "live", x: 380, y: 380, view: { kind: "indicator", spec: { value: "monto", label: "Monto entregado tarde", sparkline: false } } },
        { op: "add_edge", from: "n2", to: "v2" },
      ],
    },
  },
};

export const SAMPLE_CONNECTED: RawPackage = {
  manifest: {
    format: 1,
    id: "ejemplo-ventas-metas",
    version: "0.1.0",
    title: "Ventas contra metas (ejemplo)",
    summary: "Receta de ejemplo del navegador con dos sistemas. Compara las ventas del mes con las metas de cada región.",
    questions: ["¿Qué regiones van bajo su meta?", "¿Cuánto falta para la meta del mes?"],
    systems: [
      { role: "ventas", type: "POSTGRESQL", label: "Base de ventas", requires: ["Tabla ventas"] },
      { role: "metas", type: "MARIADB", label: "Base de metas", requires: ["Tabla metas_mensuales"] },
    ],
    parameters: [{ name: "desde", type: "date", title: "Desde", default: "2026-12-01" }],
    sources: [
      {
        name: "ej_ventas", title: "Ventas", system: "ventas", statement: "select region, dia, total from ventas where dia >= '{{desde}}'",
        expects: [{ name: "region", type: "text" }, { name: "dia", type: "date" }, { name: "total", type: "number" }],
      },
      {
        name: "ej_metas", title: "Metas", system: "metas", statement: "select region, meta from metas_mensuales",
        expects: [{ name: "region", type: "text" }, { name: "meta", type: "number" }],
      },
    ],
    steps: [{ name: "ej_avance", title: "Avance por región", technique: "join", says: "Suma las ventas por región y las une con su meta.", inputs: ["ej_ventas", "ej_metas"], code: "pasos/avance.sql", key: ["region"] }],
    tables: [{ name: "ej_avance_metas", title: "Avance de metas", input: "ej_avance", description: "Una fila por región con ventas y meta del mes." }],
    boards: ["pizarras/1-avance.json"],
    controls: [],
  },
  files: {
    "LEEME.md": "## Qué responde\n\nQué regiones van bajo su meta del mes y cuánto les falta.",
    "pasos/avance.sql": "select v.region, sum(v.total) as ventas, m.meta\nfrom ej_ventas v join ej_metas m using (region)\ngroup by v.region, m.meta",
    "pizarras/1-avance.json": {
      title: "Avance de metas",
      ops: [
        query("q1", "select region, ventas / meta * 100 as avance from ej_avance_metas order by avance", "Avance por región"),
        { op: "add_node", ref: "n1", kind: "query", x: 0, y: 80, queryId: "q1" },
        { op: "add_node", ref: "v1", kind: "live", x: 380, y: 0, w: 480, h: 300, view: { kind: "ranking", spec: { key: "region", value: "avance", label: "Avance de la meta", unit: "%" } } },
        { op: "add_edge", from: "n1", to: "v1" },
      ],
    },
  },
};
