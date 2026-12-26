// What the Islas section says about an island, its plan and its runs.
import { ago } from "../../connections/format";
import { TYPES } from "../../connections/registry";
import type { Island, IslandPlanState, Placement, Run, RunError } from "../../platform/islands";

export const PLACEMENT_LABEL: Record<Placement, string> = {
  CUSTOMER_NETWORK: "En tu red",
  MICROBOXLABS_CLOUD: "En la nube de Microboxlabs",
};

/** The type's name, or its id when this version of Trama does not know it. */
export const typeLabel = (type: string) => TYPES.find((t) => t.id === type)?.label ?? type;

/** A sealed connection sent from a computer that is not this one. */
export const otherComputer = (type: string) => `${typeLabel(type)} de otro computador`;

export function statusLine(island: Island, now = Date.now()): string {
  if (island.status === "PENDING") return island.placement === "MICROBOXLABS_CLOUD" ? "Microboxlabs la está instalando" : "Esperando el alta";
  if (island.online) return "Conectada";
  return island.lastSeenAt ? `Desconectada · vista ${ago(island.lastSeenAt, now)}` : "Desconectada";
}

/** How a connected island reaches the platform; null while it is not connected. */
export function transportLine(island: Island): string | null {
  if (!island.online || !island.transport) return null;
  return island.transport === "http" ? "Por HTTP: consulta a la plataforma cada 30 s" : "Por WebSocket";
}

/** Null while the island has no plan or has not reported on it. */
export function planLine(plan: IslandPlanState | null): string | null {
  if (!plan?.applyStatus) return null;
  if (plan.applyStatus === "FAILED") return `El plan falló: ${plan.applyError ?? "sin detalle"}`;
  if (plan.applyStatus === "APPLYING" || (plan.appliedHash && plan.appliedHash !== plan.hash)) return "Aplicando el plan";
  return "Plan aplicado";
}

const RUN_ERROR: Record<string, string> = {
  connection_not_enabled: "La receta usa una conexión que la isla no tiene",
  connection_unreadable: "La isla no pudo abrir una conexión cifrada",
  recipe_not_found: "La isla no tiene esta receta",
  binding_invalid: "Las conexiones, archivos o parámetros de la receta no sirven",
  file_missing: "Falta un archivo",
  source_failed: "Falló la lectura de una fuente",
  step_failed: "Falló un paso de la receta",
  control_failed: "Falló un control",
  timeout: "Pasó el tiempo máximo de la ejecución",
  internal: "Error interno de la isla",
};

const STAGE: Record<string, string> = {
  plan: "plan",
  connection: "conexión",
  source: "lectura",
  step: "pasos",
  control: "controles",
  publish: "publicación",
  findings: "hallazgos",
};

const COMPONENT: Record<string, string> = { recetas: "Recetas", pizarras: "Pizarras compartidas" };

/** Null while the island and its components are healthy, or before it reports. The recipes component names the failed run as `<recipe>: <code>`. */
export function healthLine(island: Island): string | null {
  const health = island.health;
  if (!health) return null;
  const parts = Object.entries(health.components)
    .filter(([, c]) => !c.healthy)
    .map(([name, c]) => {
      const label = COMPONENT[name] ?? name;
      if (!c.lastError) return label;
      const [recipe, code] = c.lastError.split(": ");
      return code && RUN_ERROR[code] ? `${label}: ${recipe}, ${RUN_ERROR[code].toLowerCase()}` : `${label}: ${c.lastError}`;
    });
  if (parts.length) return parts.join(" · ");
  return health.healthy ? null : (health.lastError ?? "Con problemas");
}

export function runErrorText(error: RunError): string {
  const what = RUN_ERROR[error.code] ?? `Error ${error.code}`;
  const stage = error.stage ? ` (etapa: ${STAGE[error.stage] ?? error.stage})` : "";
  const detail = error.message ? `: ${error.message}` : "";
  return `${what}${stage}${detail}`;
}

const numbers = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 1 });
export const count = (n: number) => numbers.format(n);

export function duration(seconds: number): string {
  if (seconds < 60) return `${numbers.format(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${Math.floor(seconds % 60)} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

/** Status, when, duration, rows read and open findings, in one line. */
export function runLine(run: Run, now = Date.now()): string {
  return [
    run.status === "ok" ? "Correcta" : "Falló",
    ago(run.finishedAt ?? run.startedAt, now),
    run.seconds === null ? null : duration(run.seconds),
    run.rowsRead === null ? null : plural(run.rowsRead, "fila leída", "filas leídas"),
    run.findingsOpen ? plural(run.findingsOpen, "hallazgo abierto", "hallazgos abiertos") : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function tablesLine(run: Run): string | null {
  if (!run.tables.length) return null;
  const tables = run.tables.map((t) => (t.rows === null ? t.table : `${t.table} (${plural(t.rows, "fila", "filas")})`));
  return `Tablas: ${tables.join(", ")}`;
}

export function lastRunLine(run: Run | null, now = Date.now()): string | null {
  if (!run) return null;
  return `Última ejecución ${ago(run.finishedAt ?? run.startedAt, now)}${run.status === "error" ? ", falló" : ""}`;
}
