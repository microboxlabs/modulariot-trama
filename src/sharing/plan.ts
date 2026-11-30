// What a publish sends: the board, its images, and each connection with its credential, or why it cannot go.
import { isQueryNode, queryText, type BoardDoc } from "../board/document";
import { boardAssets } from "../board/assets";
import { queryTitle } from "../board/query";
import type { Connection, CredentialKind, DataSourceKind } from "../dashboard/server";
import type { ApiError } from "./contract";

export interface Problem {
  reason: string;
  fix: string;
}

export interface PlanConnection {
  id: string;
  name: string;
  type: DataSourceKind;
  credential: { ref: string; name: string; kind: CredentialKind } | null;
  problem?: Problem;
}

export interface PublishPlan {
  boardId: string;
  images: string[];
  connections: PlanConnection[];
  /** Problems of the board itself, as a query without text. */
  board: Problem[];
  connectionIds: string[];
  credentialRefs: string[];
  ready: boolean;
}

const SHAREABLE: ReadonlySet<DataSourceKind> = new Set(["POSTGREST", "POSTGRESQL", "MYSQL", "MARIADB"]);
const PICK_ANOTHER = "Elige otra conexión para sus consultas.";

function ipv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  const parts = m?.slice(1).map(Number);
  return parts?.every((p) => p <= 255) ? parts : null;
}

function inCidr(ip: number[], cidr: string): boolean {
  const [base, bitsText] = cidr.split("/");
  const net = ipv4(base);
  const bits = Number(bitsText ?? 32);
  if (!net || !(bits >= 0 && bits <= 32)) return false;
  const num = (p: number[]) => ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (num(ip) & mask) === (num(net) & mask);
}

const PRIVATE_V4 = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"]; // NOSONAR reserved ranges a host is refused for, not addresses this code connects to

/** True when the host is this computer or a private network address the server would refuse, outside `allow`. Names are resolved by the server. */
export function privateHost(raw: string, allow: readonly string[] = []): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const literal = host === "localhost" || host.endsWith(".localhost") ? "127.0.0.1" : host;
  const v4 = ipv4(literal);
  if (v4) return PRIVATE_V4.some((c) => inCidr(v4, c)) && !allow.some((c) => inCidr(v4, c));
  if (host.includes(":")) return host === "::1" || host === "::" || /^f[cd]/.test(host) || host.startsWith("fe80") || host.startsWith("::ffff:");
  return host.endsWith(".local");
}

function hostOf(c: Connection): string | null {
  if (c.type === "POSTGREST") {
    try {
      return new URL(c.target).hostname;
    } catch {
      return null;
    }
  }
  const h = c.settings?.host;
  return typeof h === "string" ? h : null;
}

const PLATFORM_FIX = "Quita sus consultas de la pizarra o pásalas a otra conexión.";

function problemOf(c: Connection, allow: readonly string[]): Problem | undefined {
  if (c.type === "MODULARIOT") return { reason: "Usa datos de tu sesión de ModularIoT; aún no se puede publicar.", fix: PLATFORM_FIX };
  if (c.type === "SQLITE") return { reason: "Es un archivo SQLite de este equipo; el servidor no lo puede abrir.", fix: PICK_ANOTHER };
  if (!SHAREABLE.has(c.type)) return { reason: `Las conexiones ${c.type === "BIGQUERY" ? "BigQuery" : c.type} todavía no se pueden compartir.`, fix: PICK_ANOTHER };
  if (c.settings?.caCert) return { reason: "Usa un certificado guardado en este equipo.", fix: "Quita el certificado en Ajustes › Conexiones, o elige otra conexión." };
  const host = hostOf(c);
  if (host && privateHost(host, allow)) return { reason: `${host} es una dirección de este equipo o de una red privada; el servidor no la alcanza.`, fix: "Usa una conexión con una dirección pública, o elige otra conexión." };
  if (c.status === "missing_credential") return { reason: "Le falta la credencial.", fix: "Agrégala en Ajustes › Conexiones." };
  return undefined;
}

/** The plan for `doc` with this computer's connections. `allowNetworks` comes from the server's info. */
export function publishPlan(doc: BoardDoc, local: readonly Connection[], allowNetworks: readonly string[] = []): PublishPlan {
  const used = new Set<string>();
  const board: Problem[] = [];
  for (const n of Object.values(doc.nodes)) {
    const q = isQueryNode(n) ? doc.queries[n.queryId] : undefined;
    if (!q) continue;
    if (q.legacy) board.push({ reason: `La consulta «${queryTitle(q)}» guarda una operación antigua.`, fix: "Ábrela en modo edición para actualizarla." });
    else if (!queryText(q).trim()) board.push({ reason: `La consulta «${queryTitle(q)}» no tiene texto.`, fix: "Escríbela o elimínala." });
    else used.add(q.connectionId);
  }
  const connections: PlanConnection[] = [...used].map((id) => {
    const c = local.find((x) => x.id === id);
    if (!c) return { id, name: "Conexión que falta", type: "POSTGRESQL", credential: null, problem: { reason: "La conexión ya no existe en este equipo.", fix: PICK_ANOTHER } };
    const credential = c.credential ? { ref: c.credential.ref, name: c.credential.name, kind: c.credential.kind } : null;
    return { id, name: c.name, type: c.type, credential, problem: problemOf(c, allowNetworks) };
  });
  connections.sort((a, b) => a.name.localeCompare(b.name, "es"));
  const connectionIds = connections.map((c) => c.id);
  const credentialRefs = [...new Set(connections.flatMap((c) => (c.credential ? [c.credential.ref] : [])))];
  return {
    boardId: doc.id,
    images: boardAssets(doc),
    connections,
    board,
    connectionIds,
    credentialRefs,
    ready: !board.length && connections.every((c) => !c.problem),
  };
}

/** The first thing that stops the publish: a connection's problem, then the board's. */
export function firstProblem(plan: PublishPlan): (Problem & { connection: boolean }) | null {
  const c = plan.connections.find((x) => x.problem);
  if (c?.problem) return { ...c.problem, connection: true };
  return plan.board[0] ? { ...plan.board[0], connection: false } : null;
}

/** The one line above the footer saying what goes with the publish. */
export function publishLine(plan: Pick<PublishPlan, "connections">): string {
  const n = plan.connections.length;
  if (n === 0) return "Se publica sin conexiones";
  if (n === 1) return `Se publica con la conexión «${plan.connections[0].name}»`;
  return `Se publica con ${n} conexiones`;
}

const FIXES: Partial<Record<string, string>> = {
  private_address: "Usa una conexión con una dirección pública, o elige otra conexión.",
  host_unresolvable: "Revisa el nombre del servidor en Ajustes › Conexiones.",
  sqlite_not_publishable: PICK_ANOTHER,
  platform_session_not_publishable: PLATFORM_FIX,
  connection_type_not_publishable: PICK_ANOTHER,
  ca_cert_not_publishable: "Quita el certificado en Ajustes › Conexiones, o elige otra conexión.",
  invalid_connection: "Revisa la conexión en Ajustes › Conexiones.",
  invalid_credential: "Revisa la credencial en Ajustes › Conexiones.",
};

/** Marks the connection a server refusal names, so the plan shows it with its reason. */
export function withServerProblem(plan: PublishPlan, error: { code: string; message: string; details?: NonNullable<ApiError["error"]["details"]> }): PublishPlan {
  const id = error.details?.connectionId;
  const ref = error.details?.credentialRef;
  const hit = (c: PlanConnection) => (id && c.id === id) || (ref && c.credential?.ref === ref);
  if (!plan.connections.some(hit)) return plan;
  const fix = FIXES[error.code] ?? PICK_ANOTHER;
  return { ...plan, ready: false, connections: plan.connections.map((c) => (hit(c) ? { ...c, problem: { reason: error.message, fix } } : c)) };
}

const KIND_LABEL: Record<CredentialKind, string> = {
  NONE: "sin credencial",
  USERNAME_PASSWORD: "usuario y contraseña",
  BEARER: "token",
  CUSTOM_HEADER: "encabezado",
  API_KEY_HEADER: "clave en encabezado",
  API_KEY_QUERY: "clave en la dirección",
  BASIC: "usuario y contraseña (Basic)",
  OAUTH2_CLIENT_CREDENTIALS: "OAuth 2",
  SERVICE_ACCOUNT: "cuenta de servicio",
  SSH_KEY: "clave SSH",
};

export const credentialKindLabel = (k: CredentialKind) => KIND_LABEL[k] ?? k;
