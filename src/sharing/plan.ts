// What a publish sends: the board, its images, and the connections the sharing server can run itself.
// Queries on any other connection go with the rows this computer read.
import { isQueryNode, queryText, type BoardDoc } from "../board/document";
import { boardAssets } from "../board/assets";
import { isPrepNode } from "../board/prep";
import { queryTitle } from "../board/query";
import type { Connection, CredentialKind, DataSourceKind } from "../dashboard/server";
import type { ShareDetail } from "./contract";

export interface Problem {
  reason: string;
  fix: string;
}

export interface PlanConnection {
  id: string;
  name: string;
  type: DataSourceKind;
  credential: { ref: string; name: string; kind: CredentialKind } | null;
  /** The server runs its queries; otherwise this computer sends their rows. */
  server: boolean;
}

export interface PublishPlan {
  boardId: string;
  images: string[];
  connections: PlanConnection[];
  /** Problems of the board itself, as a query without text. */
  board: Problem[];
  /** The connections and credentials uploaded: only those of `server` connections. */
  connectionIds: string[];
  credentialRefs: string[];
  ready: boolean;
}

const SHAREABLE: ReadonlySet<DataSourceKind> = new Set(["POSTGREST", "POSTGRESQL", "MYSQL", "MARIADB", "BIGQUERY"]);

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

/** Whether the server can run `c` itself: a type it has a driver for, a credential, no local certificate, and an address it reaches. */
function serverRuns(c: Connection, allow: readonly string[]): boolean {
  if (!SHAREABLE.has(c.type) || c.settings?.caCert || c.status === "missing_credential") return false;
  const host = hostOf(c);
  return host === null ? c.type === "BIGQUERY" : !privateHost(host, allow);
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
    if (!c) return { id, name: "Conexión de otro equipo", type: "POSTGRESQL", credential: null, server: false };
    const credential = c.credential ? { ref: c.credential.ref, name: c.credential.name, kind: c.credential.kind } : null;
    return { id, name: c.name, type: c.type, credential, server: serverRuns(c, allowNetworks) };
  });
  connections.sort((a, b) => a.name.localeCompare(b.name, "es"));
  const uploaded = connections.filter((c) => c.server);
  return {
    boardId: doc.id,
    images: boardAssets(doc),
    connections,
    board,
    connectionIds: uploaded.map((c) => c.id),
    credentialRefs: [...new Set(uploaded.flatMap((c) => (c.credential ? [c.credential.ref] : [])))],
    ready: !board.length,
  };
}

/** `doc` without its data preparation: sources, steps, tables and their edges stay on this computer. */
export function withoutPrep(doc: BoardDoc): BoardDoc {
  const nodes = Object.fromEntries(Object.entries(doc.nodes).filter(([, n]) => !isPrepNode(n)));
  const edges = Object.fromEntries(Object.entries(doc.edges).filter(([, e]) => nodes[e.from] && nodes[e.to]));
  return { ...doc, nodes, edges };
}

/** The first thing that stops the publish: a query the server would refuse. */
export const firstProblem = (plan: PublishPlan): Problem | null => plan.board[0] ?? null;

/** The one line above the footer saying what goes with the publish. */
export function publishLine(plan: Pick<PublishPlan, "connections">): string {
  const server = plan.connections.filter((c) => c.server);
  const local = plan.connections.length - server.length;
  if (!plan.connections.length) return "Se publica sin conexiones";
  let runs = `${server.length} conexiones`;
  if (server.length === 1) runs = `la conexión «${server[0].name}»`;
  if (!local) return `Se publica con ${runs}`;
  return server.length ? `Se publica con ${runs} y los datos que leyó este equipo` : "Se publica con los datos que leyó este equipo";
}

/** The line of a published board without changes: who updates its data now. Null without connections. */
export function publishedLine(plan: Pick<PublishPlan, "connections">, runners: ReadonlyMap<string, string>): string | null {
  const nodes = new Set<string>();
  let server = false;
  let computer = false;
  for (const c of plan.connections) {
    const runner = runners.get(c.id);
    if (c.server) server = true;
    else if (runner) nodes.add(runner);
    else computer = true;
  }
  const places = Number(server) + Number(computer) + nodes.size;
  if (places === 0) return null;
  if (places > 1) return "Los datos se actualizan desde varios lugares";
  if (server) return "El servidor actualiza los datos";
  if (computer) return "Los datos se actualizan mientras Trama está abierta en este equipo";
  return `La isla «${[...nodes][0]}» actualiza los datos`;
}

/** The name of the runner that runs each connection's queries, by connection id. `board` is the share's current version. */
export function runnerNames(share: Pick<ShareDetail, "runnerQueries">, board: Pick<BoardDoc, "queries">): Map<string, string> {
  return new Map(
    share.runnerQueries.flatMap((r) => {
      const id = board.queries[r.query]?.connectionId;
      return id ? [[id, r.runnerName] as const] : [];
    }),
  );
}

/** How a connection's data reaches the people who open the link. `runner`: the name of the runner that runs its queries. */
export function connectionLine(c: PlanConnection, runner?: string): string {
  if (!c.server) return runner ? `Las actualiza la isla «${runner}»` : "Datos leídos en este equipo; se actualizan mientras Trama está abierta";
  return c.credential ? `Credencial «${c.credential.name}» · ${credentialKindLabel(c.credential.kind)}` : "Sin credencial";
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
