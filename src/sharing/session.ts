// The desktop's connection to the sharing server: its info, who is signed in, and the token for requests.
import { configuredServer, ShareError, sharingApi, UNREACHABLE, type SharingApi } from "./api";
import type { Identity, Info } from "./contract";

export type SharingState =
  | { status: "unconfigured" }
  | { status: "loading" }
  | { status: "unreachable"; message: string }
  | { status: "signedOut"; info: Info; note?: string }
  | { status: "ready"; info: Info; me: Identity; dev: boolean };

const DEV_KEY = "trama-share:dev-session";

interface DevSession {
  accessToken: string;
  expiresAt: number;
}

function readDev(): DevSession | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(DEV_KEY) ?? "null") as DevSession | null;
    return s && typeof s.accessToken === "string" && s.expiresAt > Date.now() ? s : null;
  } catch {
    return null;
  }
}

export class Sharing {
  readonly api: SharingApi | null;
  private state: SharingState;
  private readonly listeners = new Set<() => void>();
  private dev: DevSession | null = null;
  private loading = 0;

  /** `devTokens`: a development build may sign in with the server's `/dev/token` when the server runs with `--dev-auth`. */
  constructor(
    base: string | null,
    private readonly sessionToken: () => string | null,
    private readonly devTokens = import.meta.env.DEV,
    fetcher?: typeof fetch,
    private readonly sessionOrganization: () => string | null = () => null,
  ) {
    this.api = base ? sharingApi(base, () => this.token(), fetcher, () => this.organization()) : null;
    this.state = base ? { status: "loading" } : { status: "unconfigured" };
    if (this.devTokens) this.dev = readDev();
  }

  static fromEnv(sessionToken: () => string | null, organization: () => string | null = () => null) {
    return new Sharing(configuredServer(), sessionToken, import.meta.env.DEV, undefined, organization);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  get = () => this.state;

  /** Bumped after this app publishes, unpublishes or changes access, so lists load again. */
  revision = 0;

  touch() {
    this.revision++;
    this.listeners.forEach((fn) => fn());
  }

  token(): string | null {
    if (this.dev && this.dev.expiresAt <= Date.now()) this.dev = null;
    return this.dev?.accessToken ?? this.sessionToken();
  }

  /** The active organisation of the ModularIoT session; none with a development token. */
  organization(): string | null {
    return this.dev ? null : this.sessionOrganization();
  }

  private set(s: SharingState) {
    this.state = s;
    this.listeners.forEach((fn) => fn());
  }

  /** Reads the server's info and, with a token, who it is for. Call again after signing in or out. */
  async load(): Promise<void> {
    if (!this.api) return;
    const mine = ++this.loading;
    if (this.state.status === "unconfigured" || this.state.status === "unreachable") this.set({ status: "loading" });
    let info: Info;
    try {
      info = await this.api.info();
    } catch (e) {
      if (mine === this.loading) this.set({ status: "unreachable", message: e instanceof ShareError ? e.message : UNREACHABLE });
      return;
    }
    if (!this.token()) {
      if (mine === this.loading) this.set({ status: "signedOut", info });
      return;
    }
    try {
      const me = await this.api.me();
      if (mine === this.loading) this.set({ status: "ready", info, me, dev: !!this.dev });
    } catch (e) {
      if (mine !== this.loading) return;
      if (e instanceof ShareError && e.status === 401) this.set({ status: "signedOut", info, note: "El servidor de compartir no aceptó tu sesión. Inicia sesión de nuevo." });
      else this.set({ status: "unreachable", message: e instanceof ShareError ? e.message : UNREACHABLE });
    }
  }

  /** Development only: a token from the server's own issuer, kept for this tab. */
  async devSignIn(email: string, name: string): Promise<void> {
    if (!this.api || !this.devTokens) throw new Error("Solo disponible en desarrollo.");
    const clean = email.trim().toLowerCase();
    const r = await this.api.devToken({ sub: `dev:${clean}`, email: clean, name: name.trim() || clean, tenant: clean.split("@")[1] ?? "dev" });
    this.dev = { accessToken: r.accessToken, expiresAt: Date.now() + r.expiresIn * 1000 };
    try {
      sessionStorage.setItem(DEV_KEY, JSON.stringify(this.dev));
    } catch {
      // the token lasts as long as this page
    }
    await this.load();
  }

  devSignOut() {
    this.dev = null;
    try {
      sessionStorage.removeItem(DEV_KEY);
    } catch {
      // nothing kept
    }
    void this.load();
  }
}
