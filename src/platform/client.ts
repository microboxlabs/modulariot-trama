// Calls to the platform API (MIOT_API_URL) with the session's bearer, through the native HTTP client on the desktop.
import { isDesktop } from "../storage/storage";

export type Fetcher = typeof fetch;

export interface PlatformAuth {
  token(): string | null;
  /** New tokens after a 401; false when the session could not be renewed. */
  refresh(): Promise<boolean>;
}

export interface PlatformClient {
  readonly base: string;
  /** The answer as is, after one renewal and retry on 401. Throws when there is no session or no network. */
  send(method: "GET" | "POST", path: string, body?: unknown): Promise<Response>;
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
      const res = await once(method, path, body);
      if (res.status !== 401 || !(await auth.refresh())) return res;
      return once(method, path, body);
    },
  };
}

export const orgPath = (slug: string, rest: string) => `/api/v1/orgs/${encodeURIComponent(slug)}${rest}`;
