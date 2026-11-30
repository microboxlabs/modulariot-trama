import type { ActivityEvent, Connection, ConnectionStatus, ConnectionTest, Credential, Problem, Stage } from "../dashboard/server";
import { kindOf, typeOf } from "./registry";

/** The ModularIoT connection's session, as its card and detail say it. */
export const SESSION_LABEL: Record<NonNullable<Connection["session"]>["state"], string> = {
  signed_in: "Sesión iniciada",
  expired: "La sesión venció",
  none: "Sin sesión",
};

export const STATUS_LABEL: Record<ConnectionStatus, string> = {
  active: "Activa",
  untested: "Sin probar",
  failing: "Falla",
  missing_credential: "Falta credencial",
};

export const STAGE_LABEL: Record<Stage, string> = {
  config: "Configuración",
  credential: "Credencial",
  dns: "DNS",
  tcp: "Conexión TCP",
  tls: "TLS",
  auth: "Autenticación",
  http: "HTTP",
  query: "Consulta",
  limit: "Límite",
  timeout: "Tiempo",
};

const STAGE_LINE: Record<Stage, string> = {
  config: "La configuración no sirve",
  credential: "Falta la credencial o no sirve aquí",
  dns: "El nombre del servidor no existe",
  tcp: "No se pudo llegar al servidor",
  tls: "Falló el cifrado TLS",
  auth: "Rechazó la credencial",
  http: "Respondió con un error",
  query: "Rechazó la consulta",
  limit: "Pasó un límite de filas o tamaño",
  timeout: "No terminó dentro del límite de tiempo",
};

const EVENT_LABEL: Record<ActivityEvent["event"], string> = {
  created: "Creada",
  updated: "Editada",
  test: "Prueba",
  run: "Consulta",
  token: "Token pedido",
};

export function eventLine(e: ActivityEvent): string {
  const what = e.event === "run" && e.operation ? `${EVENT_LABEL.run} «${e.operation}»` : EVENT_LABEL[e.event];
  if (e.ok) return what;
  return `${what}: ${e.stage ? STAGE_LINE[e.stage].toLowerCase() : "falló"}`;
}

const rtf = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

/** "hace 5 min", "ayer", "hace 3 días"; "ahora" under a minute. */
export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "nunca";
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  if (!Number.isFinite(s)) return "nunca";
  if (Math.abs(s) < 60) return "ahora";
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["minute", 60],
    ["hour", 3600],
    ["day", 86400],
    ["week", 604800],
    ["month", 2629800],
    ["year", 31557600],
  ];
  let unit = steps[0];
  for (const step of steps) if (Math.abs(s) >= step[1]) unit = step;
  const text = rtf.format(Math.round(s / unit[1]), unit[0]);
  return text.replace("minutos", "min").replace("minuto", "min");
}

export function testLine(t: ConnectionTest): string {
  if (!t.testable) return "Esta conexión no se puede probar aquí";
  if (t.success) return t.status ? `Respondió ${t.status}` : "Respondió";
  const base = t.stage ? STAGE_LINE[t.stage] : "No se pudo probar";
  return t.status ? `${base} (${t.status})` : t.code ? `${base} (${t.code})` : base;
}

export function problemLine(p: Problem): string {
  return `${STAGE_LINE[p.stage]}${p.status ? ` (${p.status})` : p.code ? ` (${p.code})` : ""}`;
}

/** The whole error as text, for the copy button. */
export function problemText(p: Problem, where: string): string {
  return [
    `Conexión: ${where}`,
    `Cuándo: ${p.at}`,
    `Etapa: ${STAGE_LABEL[p.stage]} (${p.stage})`,
    p.operation && `Operación: ${p.operation}`,
    p.status !== undefined && `HTTP: ${p.status}`,
    p.code && `Código: ${p.code}`,
    `Mensaje: ${p.message}`,
    p.detail && `Detalle: ${p.detail}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

function matches(query: string, haystack: (string | undefined)[]): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const text = fold(haystack.filter(Boolean).join(" "));
  return words.every((w) => text.includes(w));
}

/** Name, type, host or target, and credential name. */
export function connectionMatches(c: Connection, query: string): boolean {
  return matches(query, [c.name, typeOf(c.type).label, c.type, c.target, c.settings?.host as string | undefined, c.credential?.name, c.description]);
}

/** Name, kind, preview and the connections that use it. */
export function credentialMatches(c: Credential, query: string): boolean {
  return matches(query, [c.name, kindOf(c.kind).label, c.kind, c.preview, ...Object.values(c.fields ?? {}), ...c.usedBy.map((u) => u.name)]);
}

export function typeMatches(t: { label: string; keywords: string; blurb: string }, query: string): boolean {
  return matches(query, [t.label, t.keywords, t.blurb]);
}

/** «1 en uso · 1 inactiva · máximo 2», with those waiting; the settings when no pool is open. */
export function poolLine(c: Connection): string {
  const max = Number(c.settings?.poolMaxConnections ?? 2);
  const idle = Number(c.settings?.poolIdleSeconds ?? 60);
  const p = c.pool;
  if (!p || p.inUse + p.idle + p.waiting === 0) return `ninguna abierta · máximo ${max} · se cierran tras ${idle} s sin uso`;
  const parts = [`${p.inUse} en uso`, `${p.idle} ${p.idle === 1 ? "inactiva" : "inactivas"}`, `máximo ${p.max}`];
  if (p.waiting) parts.push(`${p.waiting} en espera`);
  return parts.join(" · ");
}
