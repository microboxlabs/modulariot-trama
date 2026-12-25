// In-memory stand-in for the browser build, which has no native side. With
// fixtures it starts with local and remote examples so every state renders.
import { typeOf } from "../connections/registry";
import type {
  ActivityEvent,
  Connection,
  ConnectionTest,
  Credential,
  CredentialInput,
  DashboardServer,
  DbSchema,
  Health,
  Operation,
  Origin,
  PlatformSessionInput,
  PlatformSessionView,
  QueryInput,
  Settings,
} from "./server";
import { platformApiBase, PLATFORM_CONNECTION_ID } from "../platform/config";
import { platformAnswer, resolvePath, shape } from "./simulatedPlatform";
import { DEFAULT_TIMEOUT_S, MAX_PAGES, PROJECT_SCOPED } from "../board/document";
import { seed } from "../live/seed";
import { simulatedProjectQuery } from "../prep/simulated";
import { VIEW_GENERATORS, VIEW_OPERATIONS, VIEW_SCHEMA, VIEW_TABLES } from "./simulatedViews";

const SECRET_KEYS = ["password", "token", "value", "clientSecret", "privateKey", "passphrase"];

function preview(input: CredentialInput): string | undefined {
  const tail = (s?: string) => (s && s.length >= 12 ? `…${s.slice(-4)}` : undefined);
  switch (input.kind) {
    case "NONE":
      return undefined;
    case "BASIC":
    case "USERNAME_PASSWORD":
    case "SSH_KEY":
      return input.username;
    case "SERVICE_ACCOUNT":
      return input.clientEmail;
    case "OAUTH2_CLIENT_CREDENTIALS":
      return input.clientId;
    case "BEARER":
      return tail(input.token);
    default:
      return tail(input.value);
  }
}

function publicFields(input: CredentialInput): Record<string, string> {
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "kind" && k !== "name" && !SECRET_KEYS.includes(k) && typeof v === "string")) as Record<string, string>;
}

function derivedTarget(type: string, target: string | undefined, s: Settings | undefined): string {
  if (type === "SQLITE") return String(s?.path ?? "");
  if (!s?.host) return target ?? "";
  const port = s.port ?? (type === "POSTGRESQL" ? 5432 : 3306);
  return s.database ? `${s.host}:${port}/${s.database}` : `${s.host}:${port}`;
}

/** Deterministic noise in [-1, 1] for a time step, so a reading repeats the rows it already showed. */
function noise(n: number): number {
  const x = Math.sin(n * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

const STEP_MS = 10_000;

type Generator = (now: number, parameters?: Record<string, unknown>) => Record<string, unknown>[];

/** Rows that grow by one point every 10 s, like a table receiving readings. */
const GENERATORS: Record<string, Generator> = {
  "sim-sensores/temperatura": (now) => {
    const end = Math.floor(now / STEP_MS);
    const rows: Record<string, unknown>[] = [];
    for (let i = end - 90; i <= end; i++) {
      const ts = new Date(i * STEP_MS).toISOString();
      rows.push({ ts, sala: "Sala A", temperatura: (21 + 1.6 * Math.sin(i / 14) + 0.25 * noise(i)).toFixed(2) });
      if (i % 9 !== 4) rows.push({ ts, sala: "Sala B", temperatura: (19.5 + 1.1 * Math.cos(i / 11) + 0.3 * noise(i + 7)).toFixed(2) });
    }
    return rows;
  },
  "sim-sensores/pedidos": (now) => {
    const end = Math.floor(now / STEP_MS);
    return Array.from({ length: 30 }, (_, k) => {
      const i = end - 29 + k;
      return { ts: new Date(i * STEP_MS).toISOString(), pedidos: Math.round(140 + 25 * Math.sin(i / 20) + 6 * noise(i)) };
    });
  },
  "sim-sensores/carga": (now) => {
    const end = Math.floor(now / STEP_MS);
    return Array.from({ length: 5000 }, (_, k) => {
      const i = end - 4999 + k;
      const gap = i % 700 > 680;
      return { minuto: new Date(i * STEP_MS).toISOString(), kw: gap ? null : (420 + 80 * Math.sin(i / 300) + 30 * Math.sin(i / 17) + 12 * noise(i)).toFixed(1) };
    });
  },
  ...Object.fromEntries(Object.entries(VIEW_GENERATORS).map(([table, gen]) => [`sim-sensores/${table}`, gen])),
};

const TABLES: Record<string, RegExp> = {
  temperatura: /from\s+lecturas\b/,
  pedidos: /from\s+pedidos_por_intervalo\b/,
  carga: /from\s+carga\b/,
  ...VIEW_TABLES,
};

function offline(): boolean {
  try {
    return localStorage.getItem("trama:sim-offline") === "1";
  } catch {
    return false;
  }
}

const column = (name: string, type: string) => ({ name, type });
const SIM_SCHEMA: DbSchema = {
  readAt: new Date().toISOString(),
  truncated: false,
  defaultSchema: "public",
  schemas: [
    {
      name: "public",
      tables: [
        { name: "lecturas", kind: "table", columns: [column("ts", "timestamp with time zone"), column("sala", "text"), column("temperatura", "numeric(5,2)")] },
        { name: "pedidos_por_intervalo", kind: "view", columns: [column("ts", "timestamp with time zone"), column("pedidos", "integer")] },
        { name: "carga", kind: "table", columns: [column("minuto", "timestamp with time zone"), column("kw", "double precision")] },
        { name: "ventas", kind: "table", columns: [column("dia", "date"), column("total", "numeric(12,2)")] },
        ...VIEW_SCHEMA,
      ],
    },
    {
      name: "miot_symptoms",
      tables: [
        { name: "treatment", kind: "table", columns: [column("id", "bigint"), column("symptom", "text"), column("started_at", "timestamp with time zone")] },
        { name: "MiotSymptoms", kind: "table", columns: [column("id", "bigint"), column("Treatment", "character varying(64)")] },
      ],
    },
  ],
};

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const fresh = (): Health => ({ state: "untested", useCount: 0 });

/** The statement without comments and string literals. */
function executableSql(sql: string): string {
  return sql.replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'[^']*'/g, " ");
}

/** The browser build's stand-in; `exportCredential` exists for the dev-only publish path. */
export type SimulatedServer = DashboardServer & { exportCredential(ref: string): Record<string, string> | null };

const PAGE_NAME = /^[A-Za-z_]\w{0,127}$/;
const limitError = (message: string) => Object.assign(new Error(message), { kind: "limit", stage: "limit" });

/** dashboard-core's paged run: pages until one is short, at most MAX_PAGES, the rows of all pages within 5,000. */
export function pagedRows(query: Pick<QueryInput, "paging" | "parameters">, fetch: (extra: Record<string, number>) => Record<string, unknown>[]): Record<string, unknown>[] {
  const p = query.paging;
  if (!p) return fetch({});
  const declared = new Set(query.parameters.map((x) => x.name));
  if (!PAGE_NAME.test(p.page) || !PAGE_NAME.test(p.size) || p.page === p.size || declared.has(p.page) || declared.has(p.size)) {
    throw Object.assign(new Error('"paging" names two query parameters the query does not declare'), { kind: "invalid" });
  }
  if (!Number.isInteger(p.pageSize) || p.pageSize < 1 || p.pageSize > 5000) throw Object.assign(new Error('"paging.pageSize" is 1 to 5,000'), { kind: "invalid" });
  const first = p.first ?? 0;
  const out: Record<string, unknown>[] = [];
  for (let page = first; page < first + MAX_PAGES; page++) {
    const rows = fetch({ [p.page]: page, [p.size]: p.pageSize });
    out.push(...rows);
    if (out.length > 5000) throw limitError("The answer has more than 5000 rows");
    if (rows.length < p.pageSize) return out;
  }
  throw limitError(`The answer has more than ${MAX_PAGES} pages of ${p.pageSize} rows`);
}

function simSession(): string | null {
  try {
    return localStorage.getItem("trama:sim-session");
  } catch {
    return null;
  }
}

function firstRows<T extends Parameters<typeof seed>[1]>(all: T, limit: number | undefined, liveKey: string | undefined) {
  if (liveKey) seed(liveKey, all);
  const max = limit ?? 50;
  return { ...all, rows: all.rows.slice(0, max), truncated: all.rowCount > max };
}

/** Waits as long as the statement's `pg_sleep(n)`, up to `timeout` seconds, and fails like a timeout past it. */
async function sleepLike(query: QueryInput, timeout: number) {
  const sleep = Number(/pg_sleep\(\s*([\d.]+)\s*\)/i.exec(executableSql(query.statement ?? ""))?.[1] ?? 0);
  if (sleep) await new Promise((r) => setTimeout(r, Math.min(sleep, timeout) * 1000));
  if (sleep > timeout) {
    throw Object.assign(new Error(`The statement did not finish within ${timeout} seconds`), { kind: "limit", stage: "timeout", engineCode: "57014" });
  }
}

function checkDeclared(query: QueryInput, parameters: Record<string, unknown>) {
  const undeclared = Object.keys(parameters).find((k) => !query.parameters.some((p) => p.name === k));
  if (undeclared) throw new Error(`The operation does not declare a parameter "${undeclared}"`);
}

/** `platform`: the ModularIoT API base, or null for a build without a platform. */
export function simulatedServer({ fixtures = false, platform = platformApiBase() }: { fixtures?: boolean; platform?: string | null } = {}): SimulatedServer {
  const rows = new Map<string, Connection>();
  let session: PlatformSessionInput | null = null;
  /** The browser build cannot sign in to a platform; `trama:sim-session` = signed_in, expired or forbidden stands in for it. */
  const sessionView = (): PlatformSessionView => {
    if (session?.token && session.organization) return { state: "signed_in", organization: session.organization, organizationName: session.organizationName ?? session.organization };
    const sim = fixtures ? simSession() : null;
    if (sim === "signed_in" || sim === "forbidden") return { state: "signed_in", organization: "flota-demo", organizationName: "Flota de demostración" };
    return { state: session?.expired || sim === "expired" ? "expired" : "none" };
  };
  const platformHealth: Health = { state: "untested", useCount: 0 };
  const platformConnection = (): Connection | null => {
    if (!platform) return null;
    const s = sessionView();
    const target = s.organization ? `${platform}/api/v1/orgs/${s.organization}` : platform;
    return { id: PLATFORM_CONNECTION_ID, name: "ModularIoT", type: "MODULARIOT", isActive: true, target, updatedAt: new Date().toISOString(), credential: null, status: s.state === "signed_in" ? platformHealth.state : "missing_credential", health: { ...platformHealth }, origin: "local", session: s };
  };
  /** The browser build has no data engine: the project connection answers with invented rows from the tables the simulated runs published. */
  const projectConnection = (): Connection => ({ id: PROJECT_SCOPED, name: "Datos del proyecto", type: "PROJECT", isActive: true, target: "", updatedAt: new Date().toISOString(), credential: null, status: "untested", health: { state: "untested", useCount: 0 }, origin: "local" });
  const ENGINE_MISSING = "Falta el motor de datos. Instálalo desde una fuente de la pizarra para leer las tablas del proyecto.";
  const engineMissing = () => Object.assign(new Error(ENGINE_MISSING), { kind: "unsupported", stage: "config", code: "engine_missing" });
  const runPlatform = (query: Parameters<SimulatedServer["runQuery"]>[1], parameters: Record<string, unknown>) => {
    if (!platform) throw Object.assign(new Error("Datasource not found"), { kind: "not_found" });
    if (query.kind !== "HTTP_GET") throw Object.assign(new Error("A ModularIoT connection runs HTTP_GET queries"), { kind: "unsupported" });
    const s = sessionView();
    const fail = (e: Error) => {
      platformHealth.lastError = { at: new Date().toISOString(), stage: "auth", message: e.message };
      throw e;
    };
    if (s.state !== "signed_in") fail(Object.assign(new Error(s.state === "expired" ? "Tu sesión de ModularIoT venció o ya no es válida. Inicia sesión de nuevo." : "No hay una sesión de ModularIoT. Inicia sesión para leer estos datos."), { kind: "credential", stage: s.state === "expired" ? "auth" : "credential", ...(s.state === "expired" ? { status: 401 } : {}) }));
    if (fixtures && simSession() === "forbidden") fail(Object.assign(new Error("Tu usuario no tiene permiso para ver estos datos en la organización activa."), { kind: "upstream", stage: "auth", status: 403 }));
    const values = parameters as Record<string, string | number | boolean | undefined>;
    const { segments, used } = resolvePath(query.path ?? "", values);
    const params = Object.fromEntries(Object.entries(values).filter(([k]) => !used.includes(k)));
    const all = pagedRows(query, (extra) => shape(platformAnswer(segments, Date.now(), { ...params, ...extra }), query.rows) as Record<string, unknown>[]);
    if (all.some((r) => Object.keys(r).length > 100)) throw Object.assign(new Error("A row has more than 100 columns"), { kind: "limit", stage: "limit" });
    Object.assign(platformHealth, { state: "active", lastUsedAt: new Date().toISOString(), lastUsedBy: "usuario", useCount: platformHealth.useCount + 1, lastError: undefined });
    const columns = [...new Set(all.flatMap((r) => Object.keys(r)))];
    return { columns, rows: all, rowCount: all.length, truncated: false };
  };
  const creds = new Map<string, Credential & { secret: Record<string, string> }>();
  const ops = new Map<string, Operation>();
  const log = new Map<string, ActivityEvent[]>();
  let n = 0;

  const note = (key: string, e: Omit<ActivityEvent, "at" | "by"> & { by?: string }) => {
    const list = log.get(key) ?? [];
    list.unshift({ at: new Date().toISOString(), by: "usuario", ...e });
    log.set(key, list.slice(0, 50));
  };
  const usedBy = (ref: string) => [...rows.values()].filter((c) => c.credentialRef === ref).map((c) => ({ id: c.id, name: c.name }));
  const credentialView = (ref: string): Credential | null => {
    const c = creds.get(ref);
    if (!c) return null;
    const { secret: _secret, ...rest } = c;
    return { ...rest, usedBy: usedBy(ref) };
  };
  const summaryOf = (ref?: string) => {
    const c = ref ? credentialView(ref) : null;
    if (!c) return null;
    const { usedBy: _u, status: _s, origin: _o, ...summary } = c;
    return summary;
  };
  const statusOf = (c: Connection): Connection["status"] =>
    (c.credentialRef || typeOf(c.type).credentialRequired) && !creds.has(c.credentialRef ?? "") ? "missing_credential" : c.health.state;
  const refresh = (c: Connection): Connection => {
    const r = { ...c, credential: summaryOf(c.credentialRef) };
    return { ...r, status: statusOf(r) };
  };

  const putCredential = (ref: string, value: CredentialInput & { name?: string }, origin: Origin = "local") => {
    const old = creds.get(ref);
    const merged: Record<string, string> = { ...(old && old.kind === value.kind ? old.secret : {}) };
    for (const [k, v] of Object.entries(value)) if (typeof v === "string" && v !== "") merged[k] = v;
    const input = merged as unknown as CredentialInput;
    if (value.kind === "CUSTOM_HEADER" && /^(host|cookie|content-length|connection)$/i.test(value.header)) {
      throw new Error(`The header "${value.header}" cannot be set by a credential`);
    }
    const now = new Date().toISOString();
    creds.set(ref, {
      ref,
      name: value.name?.trim() || old?.name || ref,
      kind: value.kind,
      preview: preview(input),
      fields: publicFields(input),
      updatedAt: now,
      health: old?.health ?? fresh(),
      status: old?.status ?? "untested",
      usedBy: [],
      origin,
      secret: merged,
    });
    note(`credential/${ref}`, { event: old ? "updated" : "created", ok: true });
  };

  const record = (c: Connection, ok: boolean, event: "test" | "run", extra: Partial<ActivityEvent> = {}) => {
    const now = new Date().toISOString();
    const health: Health = {
      ...c.health,
      state: ok ? "active" : "failing",
      ...(event === "test" ? { lastTestAt: now, lastTestOk: ok } : { lastUsedAt: now, lastUsedBy: "usuario", useCount: c.health.useCount + 1 }),
      ...(ok ? {} : { lastError: { at: now, stage: "auth", message: "The target refused the credential", status: 401 } }),
    };
    rows.set(c.id, refresh({ ...c, health }));
    note(`connection/${c.id}`, { event, ok, ...extra, ...(ok ? {} : { stage: "auth", message: "The target refused the credential" }) });
  };

  const testOf = (c: Pick<Connection, "type" | "credentialRef">): ConnectionTest => {
    const cred = c.credentialRef ? creds.get(c.credentialRef) : undefined;
    const needs = typeOf(c.type).credentialRequired || !!c.credentialRef;
    const success = !needs || (!!cred && !Object.values(cred.secret).some((v) => /wrong|mal/i.test(v)));
    return success
      ? { testable: true, success, status: c.type === "POSTGREST" ? 200 : undefined, testedAt: new Date().toISOString(), message: "The target answered" }
      : { testable: true, success, status: 401, stage: "auth", testedAt: new Date().toISOString(), message: "The target refused the credential" };
  };

  if (fixtures) {
    putCredential("sim-lector", { name: "Lector ventas", kind: "USERNAME_PASSWORD", username: "lector", password: "simulada" });
    putCredential("sim-token", { name: "Token flota", kind: "BEARER", token: "simulated-token-0000-abcd" });
    putCredential("sim-oauth", { name: "Portal clientes", kind: "OAUTH2_CLIENT_CREDENTIALS", tokenUrl: "https://auth.example.com/oauth/token", clientId: "trama-panel", clientSecret: "s" }, "remote");
    const base = { isActive: true, updatedAt: ago(600), credential: null, status: "untested" as const };
    const add = (c: Omit<Connection, "credential" | "status" | "updatedAt" | "isActive">) => rows.set(c.id, refresh({ ...base, ...c }));
    add({
      id: "sim-flota",
      name: "Flota",
      type: "POSTGREST",
      target: "https://datos.example.com/rest/v1",
      credentialRef: "sim-token",
      origin: "local",
      health: { state: "active", lastTestAt: ago(30), lastTestOk: true, lastUsedAt: ago(5), lastUsedBy: "Claude Code", lastUsedBoard: "Operación diaria", useCount: 42 },
    });
    add({
      id: "sim-ventas",
      name: "Ventas",
      type: "POSTGRESQL",
      target: "db.example.com:5432/ventas",
      settings: { host: "db.example.com", port: 5432, database: "ventas", tls: "verify-full" },
      credentialRef: "sim-lector",
      origin: "local",
      health: {
        state: "failing",
        lastTestAt: ago(90),
        lastTestOk: false,
        useCount: 7,
        lastUsedAt: ago(60 * 26),
        lastUsedBy: "usuario",
        lastError: { at: ago(90), stage: "auth", code: "28P01", message: "The database refused the user or password", detail: 'password authentication failed for user "lector"' },
      },
    });
    add({
      id: "sim-portal",
      name: "Portal clientes",
      type: "POSTGREST",
      target: "https://portal.example.com/api",
      credentialRef: "sim-oauth",
      origin: "remote",
      health: { state: "active", lastTestAt: ago(240), lastTestOk: true, lastUsedAt: ago(180), lastUsedBy: "Cursor", useCount: 3 },
    });
    add({ id: "sim-bodega", name: "Bodega", type: "MYSQL", target: "bodega.example.com:3306", settings: { host: "bodega.example.com", port: 3306, tls: "verify-identity" }, credentialRef: "sim-pendiente", origin: "local", health: fresh() });
    creds.get("sim-oauth")!.health = { state: "active", lastUsedAt: ago(180), lastUsedBy: "Cursor", useCount: 3 };
    creds.get("sim-oauth")!.status = "active";
    creds.get("sim-lector")!.health = { state: "failing", useCount: 7, lastError: rows.get("sim-ventas")!.health.lastError };
    creds.get("sim-lector")!.status = "failing";
    creds.get("sim-token")!.health = { state: "active", lastUsedAt: ago(5), lastUsedBy: "Claude Code", useCount: 42 };
    creds.get("sim-token")!.status = "active";
    log.set("connection/sim-flota", [
      { at: ago(5), event: "run", by: "Claude Code", board: "Operación diaria", ok: true, operation: "Viajes por día" },
      { at: ago(30), event: "test", by: "usuario", ok: true },
      { at: ago(600), event: "created", by: "usuario", ok: true },
    ]);
    log.set("connection/sim-ventas", [
      { at: ago(90), event: "test", by: "usuario", ok: false, stage: "auth", message: "The database refused the user or password" },
      { at: ago(60 * 26), event: "run", by: "usuario", ok: true, operation: "Ventas del mes" },
    ]);
    putCredential("sim-planta", { name: "Lector planta", kind: "USERNAME_PASSWORD", username: "lector_planta", password: "simulada" });
    creds.get("sim-planta")!.status = "active";
    add({
      id: "sim-sensores",
      name: "Sensores planta",
      type: "POSTGRESQL",
      target: "planta.example.com:5432/sensores",
      settings: { host: "planta.example.com", port: 5432, database: "sensores", tls: "verify-full" },
      credentialRef: "sim-planta",
      origin: "local",
      health: { state: "active", lastTestAt: ago(20), lastTestOk: true, useCount: 0 },
    });
    add({
      id: "sim-sensores-prueba",
      name: "Sensores planta (prueba)",
      type: "POSTGRESQL",
      target: "localhost:5432/sensores_prueba",
      settings: { host: "localhost", port: 5432, database: "sensores_prueba", tls: "disable" },
      credentialRef: "sim-planta",
      origin: "local",
      health: { state: "active", lastTestAt: ago(15), lastTestOk: true, useCount: 0 },
    });
    const sensor = (id: string, name: string, statement: string) =>
      ops.set(`sim-sensores/${id}`, { id, connectionId: "sim-sensores", name, kind: "SQL", statement, parameters: [], isActive: true, isolation: { credentialScoped: true }, updatedAt: ago(30) });
    sensor("temperatura", "Temperatura por sala", "select ts, sala, temperatura\nfrom lecturas\nwhere ts > now() - interval '15 minutes'\norder by ts");
    sensor("pedidos", "Pedidos en curso", "select ts, pedidos\nfrom pedidos_por_intervalo\norder by ts desc\nlimit 30");
    sensor("carga", "Carga eléctrica (14 h)", "select minuto, kw\nfrom carga\norder by minuto");
    for (const [id, name, statement] of VIEW_OPERATIONS) sensor(id, name, statement);
    ops.set("sim-ventas/mes", {
      id: "mes",
      connectionId: "sim-ventas",
      name: "Ventas del mes",
      kind: "SQL",
      statement: "select dia, total\nfrom ventas\nwhere dia >= $1::date\norder by dia",
      parameters: [{ name: "desde", type: "string", required: true }],
      isActive: true,
      isolation: { credentialScoped: true },
      updatedAt: ago(600),
    });
  }

  /** Generated rows for a statement the fixtures know by its table, three echo rows otherwise. */
  const generatorOf = (connectionId: string, op: Pick<Operation, "statement" | "path">): Generator | undefined => {
    const text = (op.statement ?? op.path ?? "").toLowerCase();
    const prefix = connectionId === "sim-sensores-prueba" ? "sim-sensores" : connectionId;
    const table = Object.entries(TABLES).find(([, re]) => re.test(text))?.[0];
    const gen = table ? GENERATORS[`${prefix}/${table}`] : undefined;
    if (!gen || connectionId !== "sim-sensores-prueba") return gen;
    return (now) => gen(now).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? (Number(v) * 0.5).toFixed(2) : v])));
  };

  const run = (connectionId: string, op: Pick<Operation, "name" | "kind" | "statement" | "path"> & { parameters: { name: string; required?: boolean; const?: unknown }[] }, parameters: Record<string, unknown>, limit: number) => {
    const missing = op.parameters.find((p) => p.required && p.const === undefined && parameters[p.name] === undefined);
    if (missing) throw new Error(`"${missing.name}" is required`);
    const unknown = op.kind === "SQL" ? /\bnope\b/i.exec(op.statement ?? "") : null;
    if (unknown) {
      throw Object.assign(new Error("The database refused the statement"), { stage: "query", kind: "upstream", engineCode: "42703", detail: 'column "nope" does not exist', position: Array.from((op.statement ?? "").slice(0, unknown.index)).length + 1 });
    }
    if (op.kind === "SQL" && /^\s*(insert|update|delete|create|drop|alter|truncate)\b/i.test(op.statement ?? "")) {
      throw Object.assign(new Error("The database refused the statement"), { stage: "query", kind: "upstream" });
    }
    const generate = generatorOf(connectionId, op);
    if (generate && offline()) {
      throw Object.assign(new Error("Could not reach the database"), { stage: "tcp", kind: "upstream" });
    }
    const all = generate ? generate(Date.now(), parameters) : Array.from({ length: 3 }, (_, i) => ({ id: i + 1, operacion: op.name, ...parameters }));
    const conn = rows.get(connectionId);
    if (conn) record(conn, true, "run", { operation: op.name });
    const columns = [...new Set(all.flatMap((r) => Object.keys(r)))];
    return { columns, rows: all.slice(0, limit), rowCount: all.length, truncated: all.length > limit };
  };

  return {
    exportCredential(ref) {
      const c = creds.get(ref);
      if (!c) return null;
      const { name: _name, ...secret } = c.secret;
      return { ...secret, kind: c.kind };
    },
    async listConnections() {
      const mine = platformConnection();
      return [projectConnection(), ...[...rows.values()].map(refresh).concat(mine ? [mine] : []).sort((a, b) => a.name.localeCompare(b.name))];
    },
    async setPlatformSession(next) {
      session = next;
    },
    async saveConnection(d) {
      if (d.type === "MODULARIOT" || d.id === PLATFORM_CONNECTION_ID) throw new Error("The ModularIoT connection is part of Trama and is not created");
      if (d.type === "PROJECT" || d.id === PROJECT_SCOPED) throw new Error("The project connection is part of Trama and is not created");
      if (d.type === "POSTGREST" && !/^https:\/\//.test(d.target ?? "")) throw new Error("A PostgREST datasource target must use https");
      const old = d.id ? rows.get(d.id) : undefined;
      const id = old?.id ?? `sim-${++n}`;
      let credentialRef = old?.credentialRef;
      if (d.credential.mode === "none") credentialRef = undefined;
      else if (d.credential.mode === "pending") credentialRef ??= `pending-${id}`;
      else if (d.credential.mode === "use") credentialRef = d.credential.ref;
      else if (d.credential.mode === "set") {
        credentialRef = `sim-cred-${++n}`;
        putCredential(credentialRef, { ...d.credential.value, name: d.credential.name ?? `Credencial de ${d.name}` });
      }
      const row = refresh({
        id,
        name: d.name,
        type: d.type,
        description: d.description,
        isActive: d.isActive ?? true,
        target: derivedTarget(d.type, d.target, d.settings),
        settings: d.settings,
        credentialRef,
        updatedAt: new Date().toISOString(),
        credential: null,
        status: "untested",
        health: old?.health ?? fresh(),
        origin: old?.origin ?? "local",
      });
      rows.set(id, row);
      note(`connection/${id}`, { event: old ? "updated" : "created", ok: true });
      return row;
    },
    async deleteConnection(id) {
      if (id === PROJECT_SCOPED) throw new Error("The project connection is part of Trama and is not deleted");
      rows.delete(id);
      for (const [k, o] of ops) if (o.connectionId === id) ops.delete(k);
    },
    async testConnection(id) {
      if (id === PROJECT_SCOPED) return { testable: true, success: false, stage: "config", code: "engine_missing", message: ENGINE_MISSING, testedAt: new Date().toISOString() };
      const row = rows.get(id);
      if (!row) throw new Error("Datasource not found");
      await new Promise((r) => setTimeout(r, 600));
      const test = testOf(row);
      record(row, test.success, "test");
      return test;
    },
    async testDraft(d, credential) {
      await new Promise((r) => setTimeout(r, 500));
      if (credential && "ref" in credential) return testOf({ type: d.type, credentialRef: credential.ref });
      const bad = credential && Object.values(credential).some((v) => typeof v === "string" && /wrong|mal/i.test(v));
      return testOf({ type: d.type, credentialRef: bad ? "missing" : credential ? undefined : d.type === "POSTGREST" ? undefined : "missing" });
    },
    async listCredentials() {
      return [...creds.keys()].map((r) => credentialView(r)!).sort((a, b) => a.name.localeCompare(b.name));
    },
    async saveCredential(ref, value) {
      const r = ref ?? `sim-cred-${++n}`;
      putCredential(r, value, creds.get(r)?.origin);
      return credentialView(r)!;
    },
    async deleteCredential(ref) {
      const users = usedBy(ref);
      if (users.length) throw new Error(`La usan ${users.map((u) => u.name).join(", ")}`);
      creds.delete(ref);
    },
    async testCredential(ref) {
      const c = creds.get(ref);
      if (!c) throw new Error("Credential not found");
      await new Promise((r) => setTimeout(r, 600));
      const users = usedBy(ref);
      if (c.kind !== "OAUTH2_CLIENT_CREDENTIALS" && users.length === 0) {
        return { testable: false, success: false, testedAt: new Date().toISOString(), message: "No connection uses this credential; it is tested through a connection" };
      }
      const success = !Object.values(c.secret).some((v) => /wrong|mal/i.test(v));
      c.health = { ...(c.health ?? fresh()), state: success ? "active" : "failing" };
      c.status = c.health.state;
      note(`credential/${ref}`, { event: "test", ok: success });
      return { testable: true, success, testedAt: new Date().toISOString(), message: success ? "The token URL issued a token" : "Refused", ...(success ? {} : { stage: "auth" as const }) };
    },
    async activity(subject, id) {
      return log.get(`${subject}/${id}`) ?? [];
    },
    async listOperations(connectionId) {
      return [...ops.values()].filter((o) => o.connectionId === connectionId).sort((a, b) => a.name.localeCompare(b.name));
    },
    async saveOperation(connectionId, id, input) {
      const conn = rows.get(connectionId);
      if (!conn) throw new Error("Datasource not found");
      if (!input.name.trim()) throw new Error('"name" must be a non-empty string of at most 200 characters');
      if (input.kind !== typeOf(conn.type).operation) throw new Error(`A ${typeOf(conn.type).label} connection does not run ${input.kind} operations`);
      if (input.kind === "HTTP_GET") {
        const path = (input.path ?? "").replace(/^\//, "");
        if (!/^[A-Za-z0-9_.~-]+(\/[A-Za-z0-9_.~-]+)*$/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path)) throw new Error('"path" must be a relative path such as rpc/trips_by_day');
        input = { ...input, path };
      } else if (!input.statement?.trim()) {
        throw new Error('"statement" must be one SQL statement');
      }
      const op: Operation = { isActive: true, parameters: [], isolation: { credentialScoped: true }, ...input, id: id ?? `op-${++n}`, connectionId, updatedAt: new Date().toISOString() };
      ops.set(`${connectionId}/${op.id}`, op);
      return op;
    },
    async deleteOperation(connectionId, id) {
      ops.delete(`${connectionId}/${id}`);
    },
    async runOperation(connectionId, id, parameters, limit = 50) {
      const op = ops.get(`${connectionId}/${id}`);
      if (!op) throw new Error("Operation not found");
      return run(connectionId, op, parameters, limit);
    },
    async connectionSchema(connectionId) {
      if (connectionId === PROJECT_SCOPED) throw engineMissing();
      const conn = rows.get(connectionId);
      if (!conn) throw Object.assign(new Error("Datasource not found"), { kind: "not_found" });
      if (typeOf(conn.type).operation !== "SQL") throw Object.assign(new Error("Only SQL connections have a schema"), { kind: "unsupported" });
      return SIM_SCHEMA;
    },
    async runQuery(connectionId, query, parameters, limit, options) {
      if (connectionId === PROJECT_SCOPED) {
        const all = simulatedProjectQuery(query.statement ?? "", 5000);
        return firstRows(all, limit, options?.liveKey);
      }
      if (connectionId === PLATFORM_CONNECTION_ID) {
        checkDeclared(query, parameters);
        const all = runPlatform(query, parameters);
        return firstRows(all, limit, options?.liveKey);
      }
      const conn = rows.get(connectionId);
      if (!conn) throw Object.assign(new Error("Datasource not found"), { kind: "not_found" });
      if (query.kind !== typeOf(conn.type).operation) throw new Error(`A ${typeOf(conn.type).label} connection runs ${typeOf(conn.type).operation} operations, not ${query.kind}`);
      if (!(query.kind === "HTTP_GET" ? query.path : query.statement)?.trim()) throw new Error("The query has no text");
      checkDeclared(query, parameters);
      await sleepLike(query, options?.timeoutSeconds ?? DEFAULT_TIMEOUT_S);
      const op = { name: query.title ?? "Consulta de pizarra", ...query };
      const all = run(connectionId, op, parameters, 5000);
      return firstRows(all, limit, options?.liveKey);
    },
  };
}
