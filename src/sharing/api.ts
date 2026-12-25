// HTTP client of the sharing server (SHARING.md). Secrets never pass here: publishing with credentials runs natively.
import type { BoardDoc } from "../board/document";
import type { ApiError, CreatedRunner, DataRequest, DirectoryEntry, GeneralAccess, Identity, Info, Invitees, ListScope, Organization, RunnerSummary, ShareDetail, SharePage, Ticket, View } from "./contract";

export class ShareError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: ApiError["error"]["details"],
  ) {
    super(message);
  }
}

export const UNREACHABLE = "No se pudo contactar al servidor de compartir.";

export type TokenSource = () => string | null;

/** Names the active organisation on requests to a server in platform mode. */
export const ORGANIZATION_HEADER = "x-trama-organization";

export interface SharingApi {
  readonly base: string;
  info(): Promise<Info>;
  me(): Promise<Identity>;
  organizations(): Promise<Organization[]>;
  list(scope: ListScope, page?: { cursor?: string | null; limit?: number }): Promise<SharePage>;
  /** The owner's share of a local board, or null. */
  shareOf(boardId: string): Promise<SharePage["items"][number] | null>;
  detail(id: string): Promise<ShareDetail>;
  publishedBoard(id: string): Promise<BoardDoc>;
  setAccess(id: string, access: GeneralAccess): Promise<ShareDetail>;
  invite(id: string, who: Partial<Invitees>): Promise<ShareDetail>;
  uninvite(id: string, email: string): Promise<ShareDetail>;
  uninviteTeam(id: string, team: string): Promise<ShareDetail>;
  /** People and teams to invite; an empty query lists the ones invited last. */
  directory(query: string, limit?: number): Promise<DirectoryEntry[]>;
  unpublish(id: string): Promise<void>;
  putAsset(name: string, blob: Blob): Promise<void>;
  /** New rows of the share's `desktopQueries`; returns the ids stored. */
  putData(id: string, data: DataRequest["data"]): Promise<string[]>;
  /** The caller's runners, newest first. */
  runners(): Promise<RunnerSummary[]>;
  createRunner(name: string): Promise<CreatedRunner>;
  deleteRunner(id: string): Promise<void>;
  view(id: string): Promise<View>;
  /** An image the server holds for viewers: a thumbnail URL from the API or an asset of a share. */
  image(path: string): Promise<Blob>;
  ticket(id: string): Promise<Ticket>;
  eventsUrl(id: string, ticket: string): string;
  /** The detail lookup of map node `node` for its unit `key`. */
  lookup(id: string, node: string, key: string, signal?: AbortSignal): Promise<{ columns: string[]; row: Record<string, unknown> | null; at: string }>;
  devToken(who: { sub: string; email?: string; name?: string; tenant?: string }): Promise<{ accessToken: string; expiresIn: number }>;
  /** `keepalive`: the request may outlive the page, for a batch sent while the window closes. */
  telemetry(batch: unknown, keepalive?: boolean): Promise<void>;
}

export function sharingApi(base: string, token: TokenSource, fetcher: typeof fetch = (...a) => fetch(...a), organization: () => string | null = () => null): SharingApi {
  const root = trimTrailingSlashes(base);
  const call = async (method: string, path: string, init: { body?: unknown; raw?: Blob; auth?: boolean; signal?: AbortSignal; keepalive?: boolean } = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    const t = init.auth === false ? null : token();
    if (t) headers.authorization = `Bearer ${t}`;
    const org = organization();
    if (org) headers[ORGANIZATION_HEADER] = org;
    let body: BodyInit | undefined;
    if (init.raw) body = init.raw;
    else if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    let res: Response;
    try {
      res = await fetcher(root + path, { method, headers, body, credentials: "omit", redirect: "error", signal: init.signal, keepalive: init.keepalive });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw new ShareError(0, "unreachable", UNREACHABLE);
    }
    if (res.ok) return res;
    const err = (await res.json().catch(() => null)) as ApiError | null;
    throw new ShareError(res.status, err?.error?.code ?? "http", err?.error?.message ?? `El servidor respondió ${res.status}.`, err?.error?.details);
  };
  const json = async <T>(method: string, path: string, body?: unknown) => (await call(method, path, { body })).json() as Promise<T>;
  return {
    base: root,
    info: () => json("GET", "/api/info"),
    me: () => json("GET", "/api/me"),
    organizations: async () => (await json<{ items: Organization[] }>("GET", "/api/organizations")).items,
    list: (scope, page = {}) => {
      const q = new URLSearchParams({ scope, limit: String(page.limit ?? 20) });
      if (page.cursor) q.set("cursor", page.cursor);
      return json("GET", `/api/shares?${q}`);
    },
    shareOf: async (boardId) => (await json<SharePage>("GET", `/api/shares?scope=mine&boardId=${encodeURIComponent(boardId)}`)).items[0] ?? null,
    detail: (id) => json("GET", `/api/shares/${encodeURIComponent(id)}`),
    publishedBoard: (id) => json("GET", `/api/shares/${encodeURIComponent(id)}/board`),
    setAccess: (id, access) => json("PATCH", `/api/shares/${encodeURIComponent(id)}/access`, { access }),
    invite: (id, who) => json("POST", `/api/shares/${encodeURIComponent(id)}/invites`, { ...who, role: "lector" }),
    uninvite: (id, email) => json("DELETE", `/api/shares/${encodeURIComponent(id)}/invites/${encodeURIComponent(email)}`),
    uninviteTeam: (id, team) => json("DELETE", `/api/shares/${encodeURIComponent(id)}/teams/${encodeURIComponent(team)}`),
    directory: async (query, limit = 8) => (await json<{ items: DirectoryEntry[] }>("GET", `/api/directory?${new URLSearchParams({ q: query, limit: String(limit) })}`)).items,
    unpublish: async (id) => {
      await call("DELETE", `/api/shares/${encodeURIComponent(id)}`);
    },
    putAsset: async (name, blob) => {
      await call("PUT", `/api/assets/${encodeURIComponent(name)}`, { raw: blob });
    },
    putData: async (id, data) => (await json<{ stored: string[] }>("PUT", `/api/shares/${serverId(id)}/data`, { data })).stored,
    runners: async () => (await json<{ items: RunnerSummary[] }>("GET", "/api/runners")).items,
    createRunner: (name) => json("POST", "/api/runners", { name }),
    deleteRunner: async (id) => {
      await call("DELETE", `/api/runners/${serverId(id)}`);
    },
    view: (id) => json("GET", `/api/view/${encodeURIComponent(id)}`),
    image: async (path) => {
      if (!isViewPath(root, path)) throw new ShareError(0, "invalid_request", "Ruta de imagen no válida.");
      return (await call("GET", path)).blob();
    },
    ticket: async (id) => {
      const t = await json<Ticket>("POST", `/api/view/${serverId(id)}/ticket`);
      serverId(t.ticket);
      return t;
    },
    eventsUrl: (id, ticket) => `${root}/api/view/${serverId(id)}/events?ticket=${serverId(ticket)}`,
    lookup: async (id, node, key, signal) => (await call("POST", `/api/view/${serverId(id)}/lookup`, { body: { node, key }, signal })).json(),
    devToken: async (who) => (await call("POST", "/dev/token", { body: who, auth: false })).json(),
    telemetry: async (batch, keepalive) => {
      await call("POST", "/api/telemetry", { body: batch, keepalive });
    },
  };
}

const SERVER_ID = /^[0-9A-Za-z]{22}$/;

/** Share ids, runner ids and tickets are 22 base62 characters (SHARING.md); any other value is refused before it reaches a URL. */
export function serverId(value: string): string {
  if (!SERVER_ID.test(value)) throw new ShareError(0, "invalid_request", "Identificador no válido.");
  return value;
}

/** The sharing server this build talks to, from TRAMA_PUBLIC_SHARING_URL; null when none is configured. */
export function configuredServer(env: { TRAMA_PUBLIC_SHARING_URL?: string } = import.meta.env): string | null {
  const url = env.TRAMA_PUBLIC_SHARING_URL?.trim();
  return url ? trimTrailingSlashes(url) : null;
}

export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

/** A path under the server's `/api/view/` once resolved, so a path from a response cannot reach another endpoint or host. */
function isViewPath(root: string, path: string): boolean {
  if (!path.startsWith("/api/view/")) return false;
  try {
    const base = new URL(root);
    const url = new URL(root + path);
    return url.origin === base.origin && url.pathname.startsWith(`${trimTrailingSlashes(base.pathname)}/api/view/`);
  } catch {
    return false;
  }
}
