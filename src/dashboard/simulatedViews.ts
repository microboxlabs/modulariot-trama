// Invented, evolving rows for the browser build, one table per kind of view,
// so each view can be watched changing between readings.

type Row = Record<string, unknown>;
export type Generator = (now: number, parameters?: Record<string, unknown>) => Row[];

const STEP_MS = 10_000;

function noise(n: number): number {
  const x = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

const stepOf = (now: number) => Math.floor(now / STEP_MS);
const iso = (step: number) => new Date(step * STEP_MS).toISOString();

const ZONES = ["Norte", "Centro", "Sur", "Puerto", "Valle", "Costa", "Cordillera", "Llano", "Bahía", "Mina"];

/** 64 refrigerated units: a few drift warm, a few go silent and come back. */
const unidades: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  for (let u = 0; u < 64; u++) {
    if ((u * 7 + Math.floor(i / 9)) % 41 === 0) continue;
    const drift = u % 11 === 3 ? 3.5 + 3 * Math.sin(i / 7 + u) : 0;
    const temp = 3.2 + 1.1 * Math.sin(i / 12 + u * 0.7) + 0.4 * noise(i * 64 + u) + drift;
    let estado = "normal";
    if (temp >= 8) estado = "crítico";
    else if (temp >= 6) estado = "aviso";
    rows.push({ unidad: `U-${String(101 + u)}`, zona: ZONES[u % 5], temperatura: temp.toFixed(2), carga: Math.round(55 + 40 * Math.sin(i / 15 + u)), estado, ts: iso(i) });
  }
  return rows;
};

const pedidosPorZona: Generator = (now) => {
  const i = stepOf(now);
  return ZONES.map((zona, z) => ({ zona, pedidos: Math.round(140 + 90 * Math.sin(i / (6 + z) + z * 1.7) + 12 * noise(i + z)) }));
};

const CHANNELS = ["Web", "Tienda", "Teléfono", "Socios"];
const DEPOTS = ["Bodega Norte", "Bodega Central", "Bodega Sur"];
const CARRIERS = ["Flota propia", "Transporte externo"];
const OUTCOMES = ["Entregado", "En ruta", "Retrasado"];

/** Orders flowing channel → depot → carrier → outcome. */
const flujo: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  const w = (a: number, b: number) => Math.max(2, Math.round(40 + 30 * Math.sin(i / 8 + a * 1.9 + b * 0.7) + 8 * noise(i + a * 13 + b)));
  CHANNELS.forEach((c, a) => DEPOTS.forEach((d, b) => rows.push({ origen: c, destino: d, pedidos: w(a, b) })));
  DEPOTS.forEach((d, a) => CARRIERS.forEach((c, b) => rows.push({ origen: d, destino: c, pedidos: w(a + 5, b) * 2 })));
  CARRIERS.forEach((c, a) => OUTCOMES.forEach((o, b) => {
    const late = o === "Retrasado" && c === "Transporte externo" ? 1.6 + Math.sin(i / 10) : 1;
    rows.push({ origen: c, destino: o, pedidos: Math.round(w(a + 9, b) * (o === "Entregado" ? 4 : 1.2) * late) });
  }));
  return rows;
};

/** Sensors reporting through gateways to two servers; sensors join and leave. */
const enlaces: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  const gateways = ["GW-A", "GW-B", "GW-C", "GW-D", "GW-E"];
  gateways.forEach((g, k) => {
    rows.push({ origen: g, destino: k < 3 ? "Servidor 1" : "Servidor 2", mensajes: Math.round(300 + 120 * Math.sin(i / 9 + k)), grupo: "Pasarela" });
  });
  rows.push({ origen: "Servidor 1", destino: "Servidor 2", mensajes: 80, grupo: "Servidor" });
  for (let s = 0; s < 34; s++) {
    if ((s * 5 + Math.floor(i / 6)) % 17 === 0) continue;
    const roam = s % 9 === 4 && Math.floor(i / 12) % 2 === 1;
    const g = gateways[(s + (roam ? 1 : 0)) % gateways.length];
    rows.push({ origen: `S-${String(s + 1).padStart(2, "0")}`, destino: g, mensajes: Math.round(20 + 18 * Math.sin(i / 5 + s) + 6 * noise(i + s)), grupo: ["Frío", "Energía", "Acceso"][s % 3] });
  }
  return rows;
};

const LINES = ["Línea 1", "Línea 2", "Línea 3", "Compresores", "Iluminación"];

const consumo: Generator = (now) => {
  const end = stepOf(now);
  const rows: Row[] = [];
  for (let i = end - 59; i <= end; i++) {
    LINES.forEach((linea, k) => {
      const base = [120, 90, 70, 55, 25][k];
      const v = base * (1 + 0.35 * Math.sin(i / (8 + k * 3) + k)) + 6 * noise(i * 5 + k);
      rows.push({ ts: iso(i), linea, kw: Math.max(1, v).toFixed(1) });
    });
  }
  return rows;
};

const lecturasPorSensor: Generator = (now) => {
  const end = stepOf(now);
  const rows: Row[] = [];
  for (let i = end - 47; i <= end; i++) {
    for (let s = 0; s < 16; s++) {
      const hot = s === 5 && i % 40 > 26 ? 18 : 0;
      rows.push({ sensor: `Sensor ${String(s + 1).padStart(2, "0")}`, ts: iso(i), valor: (40 + 15 * Math.sin(i / 10 + s * 0.6) + 5 * noise(i * 16 + s) + hot).toFixed(1) });
    }
  }
  return rows;
};

const CATEGORIES: Record<string, string[]> = {
  Lácteos: ["Leche", "Yogur", "Queso", "Mantequilla"],
  Congelados: ["Helado", "Verduras", "Pescado"],
  Bebidas: ["Agua", "Jugo", "Bebida cola", "Té frío", "Café frío"],
  Panadería: ["Pan molde", "Galletas", "Queque"],
};

const inventario: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  DEPOTS.forEach((bodega, b) => {
    Object.entries(CATEGORIES).forEach(([categoria, products], c) => {
      products.forEach((producto, p) => {
        const k = b * 31 + c * 7 + p;
        rows.push({ bodega, categoria, producto, unidades: Math.max(10, Math.round(400 + 300 * Math.sin(i / 11 + k) + 60 * noise(i + k))) });
      });
    });
  });
  return rows;
};

const AREAS = ["Planta A", "Planta B", "Bodega", "Patio", "Oficinas", "Taller"];

/** 1,200 devices in six areas; a few change state each step, a handful drop out and come back. */
const estadoEquipos: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  for (let d = 0; d < 1200; d++) {
    if ((d * 13 + Math.floor(i / 7)) % 211 === 0) continue;
    const load = 45 + 20 * Math.sin(i / 9 + d * 0.37) + 12 * noise(i * 1200 + d) + (d % 97 === 11 ? 30 : 0);
    let estado = "normal";
    if (load >= 84) estado = "crítico";
    else if (load >= 72) estado = "aviso";
    rows.push({ equipo: `EQ-${String(d + 1).padStart(4, "0")}`, area: AREAS[d % 6], carga: Math.round(load), estado, ts: iso(i) });
  }
  return rows;
};

const TOWNS: [number, number][] = [
  [-71.62, -33.04], [-70.65, -33.45], [-70.74, -34.17], [-71.24, -34.98], [-71.66, -35.43],
  [-72.1, -36.6], [-73.05, -36.83], [-72.33, -37.47], [-71.25, -32.4], [-70.6, -32.83],
];
const ROUTES: [number, number][][] = [
  [0, 1, 2, 3, 4, 5, 6], [8, 9, 1, 2], [0, 9, 8], [5, 7, 6], [1, 3, 5, 7], [0, 1, 3, 4],
  [9, 2, 4, 6], [8, 0, 2, 7],
].map((r) => r.map((i) => TOWNS[i]));

function onRoute(route: [number, number][], k: number): [number, number] {
  const steps = route.length - 1;
  const u = ((k % 2) + 2) % 2;
  const at = (u <= 1 ? u : 2 - u) * steps;
  const i = Math.min(steps - 1, Math.floor(at));
  const f = at - i;
  const [a, b] = [route[i], route[i + 1]];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

const PROVIDERS = ["GPS Norte", "Rastreo Sur", "Telemetría Andina"];
const MODELS = ["Furgón 3,5 t", "Camión 10 t", "Tracto 28 t", "Camioneta 1 t"];

/** The fact sheet of one vehicle of posiciones_flota, by its `unidad` parameter; none for other keys. */
const fichas: Generator = (_now, parameters = {}) => {
  const unidad = parameters.unidad;
  const m = /^V-(\d{4})$/.exec(typeof unidad === "string" ? unidad : "");
  const v = m ? Number(m[1]) - 1001 : -1;
  if (v < 0 || v >= 500) return [];
  return [{ unidad: `V-${1001 + v}`, modelo: MODELS[v % MODELS.length], anio: 2014 + (v % 11), patente: `TR${String(1000 + v * 7).slice(-4)}`, conductor: `Conductor ${1 + (v % 60)}` }];
};

/** 500 vehicles going back and forth on five invented routes; some stop, some lose signal. */
const posiciones: Generator = (now) => {
  const i = stepOf(now);
  const rows: Row[] = [];
  for (let v = 0; v < 500; v++) {
    const silent = (v * 13 + Math.floor(i / 7)) % 97 === 0;
    if ((v * 7 + Math.floor(i / 11)) % 89 === 0) continue;
    const stopped = (v + Math.floor(i / 5)) % 23 === 0;
    const speed = 0.0025 + (v % 7) * 0.0006;
    const moved = silent || stopped ? Math.floor(i / 5) * 5 : i;
    const [lon, lat] = onRoute(ROUTES[v % ROUTES.length], v * 0.0731 + moved * speed);
    const side = 0.05 * noise(v * 3.1);
    let estado = "en ruta";
    if (silent) estado = "sin señal";
    else if (stopped) estado = "detenido";
    const limite = [60, 80, 100, 120][v % 4];
    rows.push({ unidad: `V-${String(1001 + v)}`, lat: (lat + side).toFixed(5), lon: (lon + side * 0.6).toFixed(5), velocidad: stopped || silent ? 0 : Math.round(55 + 30 * Math.sin(i / 6 + v)), limite, estado, viaje: `T-${String(5000 + ((v * 37 + Math.floor(i / 60)) % 900))}`, proveedor: PROVIDERS[v % PROVIDERS.length], ts: iso(silent ? i - 6 : i) });
  }
  return rows;
};

/** 30 pressure sensors over the last 120 steps; a few build up and release. */
const presionPorSensor: Generator = (now) => {
  const end = stepOf(now);
  const rows: Row[] = [];
  for (let i = end - 119; i <= end; i++) {
    for (let s = 0; s < 30; s++) {
      const surge = s % 7 === 3 ? Math.max(0, 30 * Math.sin((i + s * 11) / 14)) : 0;
      const v = 48 + 14 * Math.sin(i / (9 + (s % 5)) + s * 0.8) + 4 * noise(i * 30 + s) + surge;
      rows.push({ ts: iso(i), sensor: `P-${String(s + 1).padStart(2, "0")}`, presion: v.toFixed(1) });
    }
  }
  return rows;
};

const UNIT_STATES = ["en ruta", "en ruta", "en ruta", "en ruta", "en carga", "en ruta", "detenido", "en ruta", "en carga", "sin señal"];
const SLOT_MS = 300_000;

/** 40 vehicles and their state changes over the last three hours, one row per change. */
const estadosUnidad: Generator = (now) => {
  const rows: Row[] = [];
  const last = Math.floor(now / SLOT_MS);
  const first = last - Math.ceil(10_800_000 / SLOT_MS);
  for (let u = 0; u < 40; u++) {
    for (let k = first; k <= last; k++) {
      if (k !== first && noise(u * 97 + k) < 0.45) continue;
      const at = k * SLOT_MS + Math.floor((noise(u * 13 + k * 7) + 1) * 0.45 * SLOT_MS);
      if (at > now) continue;
      const pick = Math.floor((noise(u * 31 + k * 3) + 1) * 5) % UNIT_STATES.length;
      rows.push({ unidad: `V-${String(201 + u)}`, desde: new Date(at).toISOString(), estado: UNIT_STATES[pick] });
    }
  }
  return rows;
};

export const VIEW_GENERATORS: Record<string, Generator> = {
  unidades,
  pedidos_zona: pedidosPorZona,
  flujo_pedidos: flujo,
  enlaces,
  consumo_linea: consumo,
  lecturas_sensor: lecturasPorSensor,
  inventario,
  estado_equipos: estadoEquipos,
  posiciones_flota: posiciones,
  fichas_unidad: fichas,
  presion_sensor: presionPorSensor,
  estados_unidad: estadosUnidad,
};

export const VIEW_TABLES: Record<string, RegExp> = {
  unidades: /from\s+unidades\b/,
  pedidos_zona: /from\s+pedidos_por_zona\b/,
  flujo_pedidos: /from\s+flujo_pedidos\b/,
  enlaces: /from\s+enlaces\b/,
  consumo_linea: /from\s+consumo_por_linea\b/,
  lecturas_sensor: /from\s+lecturas_por_sensor\b/,
  inventario: /from\s+inventario\b/,
  estado_equipos: /from\s+estado_equipos\b/,
  posiciones_flota: /from\s+posiciones_flota\b/,
  fichas_unidad: /from\s+fichas_unidad\b/,
  presion_sensor: /from\s+presion_por_sensor\b/,
  estados_unidad: /from\s+estados_por_unidad\b/,
};

const column = (name: string, type: string) => ({ name, type });
const T = "timestamp with time zone";

export const VIEW_SCHEMA = [
  { name: "unidades", kind: "view" as const, columns: [column("unidad", "text"), column("zona", "text"), column("temperatura", "numeric(5,2)"), column("carga", "integer"), column("estado", "text"), column("ts", T)] },
  { name: "pedidos_por_zona", kind: "view" as const, columns: [column("zona", "text"), column("pedidos", "integer")] },
  { name: "flujo_pedidos", kind: "view" as const, columns: [column("origen", "text"), column("destino", "text"), column("pedidos", "integer")] },
  { name: "enlaces", kind: "view" as const, columns: [column("origen", "text"), column("destino", "text"), column("mensajes", "integer"), column("grupo", "text")] },
  { name: "consumo_por_linea", kind: "view" as const, columns: [column("ts", T), column("linea", "text"), column("kw", "numeric(8,1)")] },
  { name: "lecturas_por_sensor", kind: "view" as const, columns: [column("sensor", "text"), column("ts", T), column("valor", "numeric(6,1)")] },
  { name: "inventario", kind: "table" as const, columns: [column("bodega", "text"), column("categoria", "text"), column("producto", "text"), column("unidades", "integer")] },
  { name: "estado_equipos", kind: "view" as const, columns: [column("equipo", "text"), column("area", "text"), column("carga", "integer"), column("estado", "text"), column("ts", T)] },
  { name: "posiciones_flota", kind: "view" as const, columns: [column("unidad", "text"), column("lat", "double precision"), column("lon", "double precision"), column("velocidad", "integer"), column("limite", "integer"), column("estado", "text"), column("viaje", "text"), column("proveedor", "text"), column("ts", T)] },
  { name: "fichas_unidad", kind: "view" as const, columns: [column("unidad", "text"), column("modelo", "text"), column("anio", "integer"), column("patente", "text"), column("conductor", "text")] },
  { name: "presion_por_sensor", kind: "view" as const, columns: [column("ts", T), column("sensor", "text"), column("presion", "numeric(6,1)")] },
  { name: "estados_por_unidad", kind: "view" as const, columns: [column("unidad", "text"), column("desde", T), column("estado", "text")] },
];

/** Stored operations of the sensor connection, one per table above. */
export const VIEW_OPERATIONS: [id: string, name: string, statement: string][] = [
  ["unidades", "Unidades refrigeradas", "select unidad, zona, temperatura, carga, estado, ts\nfrom unidades"],
  ["pedidos_zona", "Pedidos por zona", "select zona, pedidos\nfrom pedidos_por_zona"],
  ["flujo_pedidos", "Flujo de pedidos", "select origen, destino, pedidos\nfrom flujo_pedidos"],
  ["enlaces", "Enlaces de la red de sensores", "select origen, destino, mensajes, grupo\nfrom enlaces"],
  ["consumo_linea", "Consumo por línea", "select ts, linea, kw\nfrom consumo_por_linea\norder by ts"],
  ["lecturas_sensor", "Lecturas por sensor", "select sensor, ts, valor\nfrom lecturas_por_sensor\norder by ts"],
  ["inventario", "Inventario por bodega", "select bodega, categoria, producto, unidades\nfrom inventario"],
  ["estado_equipos", "Estado de equipos", "select equipo, area, carga, estado, ts\nfrom estado_equipos"],
  ["posiciones_flota", "Posiciones de la flota", "select unidad, lat, lon, velocidad, limite, estado, viaje, proveedor, ts\nfrom posiciones_flota"],
  ["presion_sensor", "Presión por sensor", "select ts, sensor, presion\nfrom presion_por_sensor\norder by ts"],
  ["estados_unidad", "Estados por unidad", "select unidad, desde, estado\nfrom estados_por_unidad\norder by desde"],
];
