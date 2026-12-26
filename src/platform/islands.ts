// The organisation's islands (`/api/v1/orgs/{slug}/trama/islands`): enrollment, plan, sealed connections, board-server key and runs.
import { NOT_ACCEPTED } from "../auth/renewal";
import { orgPath, type PlatformClient } from "./client";
import { codeOf, UNVERIFIED_CODES } from "./organization";

export const PLACEMENTS = ["CUSTOMER_NETWORK", "MICROBOXLABS_CLOUD"] as const;
export type Placement = (typeof PLACEMENTS)[number];
export type IslandStatus = "PENDING" | "ENROLLED";
export type Transport = "websocket" | "http";
export type ApplyStatus = "APPLIED" | "APPLYING" | "FAILED";

export interface IslandPlanState {
  number: number;
  hash: string;
  appliedHash: string | null;
  applyStatus: ApplyStatus | null;
  applyError: string | null;
}

export interface ComponentHealth {
  healthy: boolean;
  lastError: string | null;
}

export interface IslandHealth extends ComponentHealth {
  components: Record<string, ComponentHealth>;
}

/** A connection sealed for the island; `name` is its id on the computer that sealed it. */
export interface SealedConnection {
  name: string;
  type: string;
  encryptionKeyId: string;
  updatedAt: string | null;
}

export interface BoardServer {
  runnerId: string;
  encryptionKeyId: string;
  updatedAt: string | null;
}

export interface EffectiveConnection {
  name: string;
  type: string;
  /** `install`: from the island's own configuration file. */
  source: "plan" | "install";
  host: string | null;
  usable: boolean;
}

/** effective.json as the island reported it. */
export interface Effective {
  plan: number | null;
  connections: EffectiveConnection[];
  tables: string[];
  boardServer: "connected" | "disconnected" | "none" | null;
}

export interface RunError {
  code: string;
  stage: string | null;
  message: string | null;
}

export interface RunTable {
  table: string;
  rows: number | null;
}

export interface Run {
  id: string;
  recipe: string;
  requestId: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: "ok" | "error";
  seconds: number | null;
  rowsRead: number | null;
  tables: RunTable[];
  findingsOpen: number | null;
  error: RunError | null;
}

export interface Island {
  id: string;
  name: string;
  placement: Placement;
  status: IslandStatus;
  online: boolean;
  /** How the island reached the platform last; null before it connects. */
  transport: Transport | null;
  lastSeenAt: string | null;
  enrolledAt: string | null;
  createdAt: string | null;
  version: string | null;
  /** The island's X25519 public key, base64url without padding. */
  encryptionKey: string | null;
  encryptionKeyId: string | null;
  plan: IslandPlanState | null;
  health: IslandHealth | null;
  connections: SealedConnection[];
  boardServer: BoardServer | null;
  effective: Effective | null;
  lastRun: Run | null;
}

/** Shown once: the platform keeps only its hash. */
export interface Enrollment {
  token: string;
  expiresAt: string | null;
}

export type ParameterValue = string | number | boolean;

/** `null`: the recipe runs when someone asks for a run. */
export type Schedule = { every: string } | { at: string[]; timeZone: string } | null;

export interface PlanRecipe {
  recipe: string;
  /** Role -> connection name. */
  connections: Record<string, string>;
  parameters: Record<string, ParameterValue>;
  /** Role -> absolute path on the island. */
  files: Record<string, string>;
  schedule: Schedule;
}

export interface PlanDocument {
  format: 1;
  recipes: PlanRecipe[];
  /** The platform writes them; the app sends them back as it read them. */
  requests: unknown[];
  limits: Record<string, unknown>;
  serveTables: boolean;
}

export interface PlanVersion {
  number: number;
  hash: string;
  document: PlanDocument;
  createdAt: string | null;
  createdBy: string | null;
}

export const EMPTY_PLAN: PlanDocument = { format: 1, recipes: [], requests: [], limits: {}, serveTables: false };

/** A refused or failed call: the platform's status and `code`, and the Spanish text to show. */
export class IslandError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

export const ADMINS_ONLY = "Solo los administradores de la organización administran islas.";
const UNREACHABLE = "No se pudo contactar a la plataforma. Revisa tu conexión e inténtalo de nuevo.";
const GONE = "La isla ya no existe.";

const BY_CODE: Record<string, string> = {
  managed_install: "Microboxlabs instala esta isla, así que no tiene clave de alta.",
  stale_key: "La isla cambió su clave de cifrado. Vuelve a cifrar y envía de nuevo.",
  offline: "La isla no está conectada.",
  not_found: GONE,
  rate_limited: "Hiciste muchos intentos seguidos. Espera un momento y vuelve a intentarlo.",
  ...Object.fromEntries([...UNVERIFIED_CODES].map((c) => [c, "Confirma tu correo desde el mensaje que te enviamos y vuelve a intentarlo."])),
};

/** The text for a failed call: by `code`, then by status; a 4xx without a known code shows the platform's own message. */
export function islandMessage(status: number, code: string | null, error: string | null = null): string {
  if (code && BY_CODE[code]) return BY_CODE[code];
  if (status === 401) return NOT_ACCEPTED;
  if (status === 403) return ADMINS_ONLY;
  if (status === 404) return GONE;
  if (status === 429) return BY_CODE.rate_limited;
  if (status >= 400 && status < 500) return error ?? "La plataforma rechazó el cambio.";
  if (status >= 500) return "La plataforma no respondió. Inténtalo en un momento.";
  return UNREACHABLE;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown) => (typeof v === "string" && v ? v : null);
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(record(v)).filter((e): e is [string, string] => typeof e[1] === "string"));

const APPLY_STATUSES: readonly ApplyStatus[] = ["APPLIED", "APPLYING", "FAILED"];
const BOARD_STATES = ["connected", "disconnected", "none"] as const;

function parsePlanState(raw: unknown): IslandPlanState | null {
  const r = record(raw);
  const number = count(r.number);
  if (number === null) return null;
  return {
    number,
    hash: text(r.hash) ?? "",
    appliedHash: text(r.appliedHash),
    applyStatus: APPLY_STATUSES.find((s) => s === r.applyStatus) ?? null,
    applyError: text(r.applyError),
  };
}

const parseComponent = (raw: unknown): ComponentHealth => {
  const r = record(raw);
  return { healthy: r.healthy === true, lastError: text(r.lastError) };
};

function parseHealth(raw: unknown): IslandHealth | null {
  if (raw === null || typeof raw !== "object") return null;
  const components = Object.fromEntries(Object.entries(record(record(raw).components)).map(([k, v]) => [k, parseComponent(v)]));
  return { ...parseComponent(raw), components };
}

function parseSealed(raw: unknown): SealedConnection | null {
  const r = record(raw);
  const name = text(r.name);
  const type = text(r.type);
  const encryptionKeyId = text(r.encryptionKeyId);
  return name && type && encryptionKeyId ? { name, type, encryptionKeyId, updatedAt: text(r.updatedAt) } : null;
}

function parseBoardServer(raw: unknown): BoardServer | null {
  const r = record(raw);
  const runnerId = text(r.runnerId);
  const encryptionKeyId = text(r.encryptionKeyId);
  return runnerId && encryptionKeyId ? { runnerId, encryptionKeyId, updatedAt: text(r.updatedAt) } : null;
}

function parseEffective(raw: unknown): Effective | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = record(raw);
  const connections = list(r.connections).flatMap((item): EffectiveConnection[] => {
    const c = record(item);
    const name = text(c.name);
    const type = text(c.type);
    if (!name || !type) return [];
    return [{ name, type, source: c.source === "install" ? "install" : "plan", host: text(c.host), usable: c.usable !== false }];
  });
  return {
    plan: count(r.plan),
    connections,
    tables: list(r.tables).filter((t): t is string => typeof t === "string"),
    boardServer: BOARD_STATES.find((s) => s === r.boardServer) ?? null,
  };
}

export function parseRun(raw: unknown): Run | null {
  const r = record(raw);
  const id = text(r.id);
  const recipe = text(r.recipe);
  const startedAt = text(r.startedAt);
  if (!id || !recipe || !startedAt || (r.status !== "ok" && r.status !== "error")) return null;
  const error = record(r.error);
  const code = text(error.code);
  return {
    id,
    recipe,
    requestId: text(r.requestId),
    startedAt,
    finishedAt: text(r.finishedAt),
    status: r.status,
    seconds: count(r.seconds),
    rowsRead: count(r.rowsRead),
    tables: list(r.tables).flatMap((t) => {
      const table = text(record(t).table);
      return table ? [{ table, rows: count(record(t).rows) }] : [];
    }),
    findingsOpen: count(r.findingsOpen),
    error: code ? { code, stage: text(error.stage), message: text(error.message) } : null,
  };
}

/** The island in an answer, or null when the answer is not one. */
export function parseIsland(raw: unknown): Island | null {
  const r = record(raw);
  const id = text(r.id);
  const name = text(r.name);
  const placement = PLACEMENTS.find((p) => p === r.placement);
  if (!id || !name || !placement) return null;
  return {
    id,
    name,
    placement,
    status: r.status === "ENROLLED" ? "ENROLLED" : "PENDING",
    online: r.online === true,
    transport: r.transport === "websocket" || r.transport === "http" ? r.transport : null,
    lastSeenAt: text(r.lastSeenAt),
    enrolledAt: text(r.enrolledAt),
    createdAt: text(r.createdAt),
    version: text(r.version),
    encryptionKey: text(r.encryptionKey),
    encryptionKeyId: text(r.encryptionKeyId),
    plan: parsePlanState(r.plan),
    health: parseHealth(r.health),
    connections: list(r.connections).flatMap((c) => parseSealed(c) ?? []),
    boardServer: parseBoardServer(r.boardServer),
    effective: parseEffective(r.effective),
    lastRun: r.lastRun ? parseRun(r.lastRun) : null,
  };
}

function parseEnrollment(raw: unknown): Enrollment | null {
  const r = record(raw);
  const token = text(r.token);
  return token ? { token, expiresAt: text(r.expiresAt) } : null;
}

function parseValue(v: unknown): ParameterValue | null {
  return typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ? v : null;
}

function parseSchedule(raw: unknown): Schedule {
  const r = record(raw);
  const every = text(r.every);
  if (every) return { every };
  const at = list(r.at).filter((t): t is string => typeof t === "string");
  const timeZone = text(r.timeZone);
  return at.length && timeZone ? { at, timeZone } : null;
}

function parsePlanRecipe(raw: unknown): PlanRecipe | null {
  const r = record(raw);
  const recipe = text(r.recipe);
  if (!recipe) return null;
  const parameters = Object.fromEntries(Object.entries(record(r.parameters)).flatMap(([k, v]) => {
    const value = parseValue(v);
    return value === null ? [] : [[k, value]];
  }));
  return { recipe, connections: strings(r.connections), parameters, files: strings(r.files), schedule: parseSchedule(r.schedule) };
}

export function parsePlanDocument(raw: unknown): PlanDocument {
  const r = record(raw);
  return {
    format: 1,
    recipes: list(r.recipes).flatMap((x) => parsePlanRecipe(x) ?? []),
    requests: list(r.requests),
    limits: record(r.limits),
    serveTables: r.serveTables === true,
  };
}

export interface IslandsApi {
  /** Newest first. */
  list(): Promise<Island[]>;
  /** `enrollment` only for CUSTOMER_NETWORK. */
  create(name: string, placement: Placement): Promise<{ island: Island; enrollment: Enrollment | null }>;
  get(id: string): Promise<Island>;
  remove(id: string): Promise<void>;
  /** A new enrollment token; the earlier unused ones stop working. */
  enroll(id: string): Promise<Enrollment>;
  /** Null when the island has no plan yet. */
  plan(id: string): Promise<PlanVersion | null>;
  savePlan(id: string, document: PlanDocument): Promise<{ number: number; hash: string }>;
  runNow(id: string, recipe: string): Promise<{ requestId: string; number: number }>;
  putConnection(id: string, name: string, value: { type: string; sealed: string; encryptionKeyId: string }): Promise<void>;
  removeConnection(id: string, name: string): Promise<void>;
  putBoardServer(id: string, value: { runnerId: string; sealed: string; encryptionKeyId: string }): Promise<void>;
  removeBoardServer(id: string): Promise<void>;
  /** Newest first; `limit` 1 to 200. */
  runs(id: string, page?: { limit?: number; before?: string }): Promise<Run[]>;
  restart(id: string): Promise<void>;
}

const BAD_ANSWER = "La plataforma respondió algo que Trama no entiende.";

export function islandsApi(client: PlatformClient, slug: string): IslandsApi {
  const path = (rest = "") => orgPath(slug, `/trama/islands${rest}`);
  const one = (id: string, rest = "") => path(`/${encodeURIComponent(id)}${rest}`);
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await client.send(method, url, body);
    } catch {
      throw new IslandError(0, null, UNREACHABLE);
    }
    const json: unknown = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) throw new IslandError(res.status, codeOf(json), islandMessage(res.status, codeOf(json), text(record(json).error)));
    return json;
  };
  const island = (raw: unknown) => {
    const parsed = parseIsland(raw);
    if (!parsed) throw new IslandError(0, null, BAD_ANSWER);
    return parsed;
  };
  return {
    async list() {
      try {
        return list(record(await call("GET", path())).items).flatMap((i) => parseIsland(i) ?? []);
      } catch (e) {
        if (e instanceof IslandError && e.status === 404) throw new IslandError(404, e.code, "Esta plataforma todavía no administra islas.");
        throw e;
      }
    },
    async create(name, placement) {
      const r = record(await call("POST", path(), { name, placement }));
      return { island: island(r.island), enrollment: parseEnrollment(r.enrollment) };
    },
    get: async (id) => island(await call("GET", one(id))),
    remove: async (id) => {
      await call("DELETE", one(id));
    },
    async enroll(id) {
      const enrollment = parseEnrollment(await call("POST", one(id, "/enrollment")));
      if (!enrollment) throw new IslandError(0, null, BAD_ANSWER);
      return enrollment;
    },
    async plan(id) {
      try {
        const r = record(await call("GET", one(id, "/plan")));
        return { number: count(r.number) ?? 0, hash: text(r.hash) ?? "", document: parsePlanDocument(r.document), createdAt: text(r.createdAt), createdBy: text(r.createdBy) };
      } catch (e) {
        if (e instanceof IslandError && e.code === "no_plan") return null;
        throw e;
      }
    },
    async savePlan(id, document) {
      const r = record(await call("PUT", one(id, "/plan"), { document }));
      return { number: count(r.number) ?? 0, hash: text(r.hash) ?? "" };
    },
    async runNow(id, recipe) {
      const r = record(await call("POST", one(id, "/run-requests"), { recipe }));
      return { requestId: text(r.requestId) ?? "", number: count(r.number) ?? 0 };
    },
    putConnection: async (id, name, value) => {
      await call("PUT", one(id, `/connections/${encodeURIComponent(name)}`), value);
    },
    removeConnection: async (id, name) => {
      await call("DELETE", one(id, `/connections/${encodeURIComponent(name)}`));
    },
    putBoardServer: async (id, value) => {
      await call("PUT", one(id, "/board-server"), value);
    },
    removeBoardServer: async (id) => {
      await call("DELETE", one(id, "/board-server"));
    },
    async runs(id, page = {}) {
      const q = new URLSearchParams({ limit: String(page.limit ?? 50) });
      if (page.before) q.set("before", page.before);
      return list(record(await call("GET", one(id, `/runs?${q}`))).items).flatMap((r) => parseRun(r) ?? []);
    },
    restart: async (id) => {
      await call("POST", one(id, "/restart"));
    },
  };
}

export const ISLAND_IMAGE = `ghcr.io/microboxlabs/trama-island:${__APP_VERSION__}`;

const QUOTE_IN_QUOTES = String.raw`'\''`;

/** A shell word as is when it holds only safe characters, else in single quotes. */
const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", QUOTE_IN_QUOTES)}'`);

/** The command that installs a CUSTOMER_NETWORK island with Docker. */
export function dockerCommand(platform: string, token: string): string {
  return String.raw`docker run -d --name trama-island --restart unless-stopped -v trama-island:/data \
  -e TRAMA_PLATFORM_URL=${shellWord(platform)} -e TRAMA_ISLAND_ENROLLMENT=${shellWord(token)} ${ISLAND_IMAGE}`;
}
