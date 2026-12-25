// Calls to the platform API (MIOT_API_URL) with the session's bearer, through the native HTTP client on the desktop.
import { isDesktop } from "../storage/storage";
import { UNVERIFIED_CODES } from "./organization";

export type Fetcher = typeof fetch;

export interface PlatformAuth {
  token(): string | null;
  /** Called on a 401: true when new tokens were obtained and a retry may succeed. */
  refresh(): Promise<boolean>;
  /** The platform refused the session because its e-mail is not confirmed. */
  unverified?(): void;
}

async function refusedUnverified(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  const body = (await res.clone().json().catch(() => null)) as { code?: unknown } | null;
  return typeof body?.code === "string" && UNVERIFIED_CODES.has(body.code);
}

export interface PlatformClient {
  readonly base: string;
  /** The answer as is, after one renewal and retry on 401; a second 401 is reported to `auth.refresh` without another retry. Throws when there is no session or no network. */
  send(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<Response>;
}

export class NoSession extends Error {
  constructor() {
    super("Sin sesión.");
  }
}

const defaultFetcher = async (): Promise<Fetcher> =>
  isDesktop() ? (await import("@tauri-apps/plugin-http")).fetch : (...a: Parameters<Fetcher>) => fetch(...a);

export function platformClient(base: string, auth: PlatformAuth, fetcher: () => Promise<Fetcher> = defaultFetcher): PlatformClient {
  const once = async (method: string, path: string, body: unknown) => {
    const token = auth.token();
    if (!token) throw new NoSession();
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    return (await fetcher())(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error" });
  };
  return {
    base,
    async send(method, path, body) {
      let res = await once(method, path, body);
      if (res.status === 401 && (await auth.refresh())) {
        res = await once(method, path, body);
        if (res.status === 401) await auth.refresh();
      }
      if (auth.unverified && (await refusedUnverified(res))) auth.unverified();
      return res;
    },
  };
}

export const orgPath = (slug: string, rest: string) => `/api/v1/orgs/${encodeURIComponent(slug)}${rest}`;
