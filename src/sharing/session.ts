// The desktop's connection to the sharing server: its info, who is signed in, and the token for requests.
import { NOT_ACCEPTED } from "../auth/renewal";
import { configuredServer, ShareError, sharingApi, UNREACHABLE, type SharingApi } from "./api";
import type { Identity, Info, Organization } from "./contract";
import { Organizations } from "./organizations";

export type SharingState =
  | { status: "unconfigured" }
  | { status: "loading" }
  | { status: "unreachable"; message: string }
  | { status: "signedOut"; info: Info; note?: string }
  | { status: "ready"; info: Info; me: Identity; dev: boolean };

const DEV_KEY = "trama-share:dev-session";

const unreachable = (e: unknown): SharingState => ({ status: "unreachable", message: e instanceof ShareError ? e.message : UNREACHABLE });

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
  readonly organizations: Organizations;

  /** `devTokens`: a development build may sign in with the server's `/dev/token` when the server runs with `--dev-auth`.
   * `platform`: without a sharing server, the organisations come from the platform; `renew` gets new tokens after a 401;
   * `unverified` reports that the platform refused the session because its e-mail is not confirmed. */
  constructor(
    base: string | null,
    private readonly sessionToken: () => string | null,
    private readonly devTokens = import.meta.env.DEV,
    fetcher?: typeof fetch,
    organizations?: Organizations,
    private readonly platform: { organizations?: () => Promise<Organization[]>; renew?: () => Promise<boolean>; unverified?: () => void } = {},
  ) {
    this.organizations = organizations ?? new Organizations();
    this.api = base ? sharingApi(base, () => this.token(), fetcher, () => this.organization()) : null;
    this.state = base ? { status: "loading" } : { status: "unconfigured" };
    if (this.devTokens) this.dev = readDev();
  }

  static fromEnv(sessionToken: () => string | null, platform?: Sharing["platform"]) {
    return new Sharing(configuredServer(), sessionToken, import.meta.env.DEV, undefined, undefined, platform);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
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
    return this.dev ? null : this.organizations.active();
  }

  /** Reads the person's organisations again when the last list is older than `maxAgeMs`. True when the active one changed. */
  async refreshOrganizations(maxAgeMs?: number): Promise<boolean> {
    const api = this.api;
    const list = api ? () => api.organizations() : this.platform.organizations;
    if (!list || !this.token() || this.dev || !this.organizations.stale(maxAgeMs)) return false;
    try {
      return this.organizations.accept(await list());
    } catch (e) {
      if (e instanceof ShareError && e.code === "email_unverified") this.platform.unverified?.();
      return false;
    }
  }

  /** Refreshes the list outside `load`; when the active organisation changed, everything that depends on it loads again. */
  async syncOrganizations(maxAgeMs?: number): Promise<void> {
    if (!(await this.refreshOrganizations(maxAgeMs))) return;
    this.touch();
    await this.load();
  }

  /** Makes `slug` the active organisation; lists, the dialog and `me` follow. */
  /** Runs before the active organisation changes. */
  beforeSwitch: (() => void) | undefined;

  async switchOrganization(slug: string): Promise<void> {
    if (slug !== this.organizations.get().active) this.beforeSwitch?.();
    if (!this.organizations.select(slug)) return;
    this.touch();
    await this.load();
  }

  private set(s: SharingState) {
    this.state = s;
    this.listeners.forEach((fn) => fn());
  }

  /** Reads the server's info and, with a token, who it is for. Call again after signing in or out. */
  async load(): Promise<void> {
    if (!this.api) {
      if (await this.refreshOrganizations(0)) this.touch();
      return;
    }
    const mine = ++this.loading;
    const current = () => mine === this.loading;
    if (this.state.status === "unconfigured" || this.state.status === "unreachable") this.set({ status: "loading" });
    let info: Info;
    try {
      info = await this.api.info();
    } catch (e) {
      if (current()) this.set(unreachable(e));
      return;
    }
    if (!this.token()) {
      if (current()) this.set({ status: "signedOut", info });
      return;
    }
    await this.refreshOrganizations(0);
    if (!current()) return;
    const next = await this.identify(this.api, info);
    if (current()) this.set(next);
  }

  private async identify(api: SharingApi, info: Info, retry = true): Promise<SharingState> {
    try {
      const me = await api.me();
      return { status: "ready", info, me, dev: !!this.dev };
    } catch (e) {
      if (!this.dev && e instanceof ShareError && e.status === 401 && (await this.platform.renew?.()) && retry) return this.identify(api, info, false);
      if (e instanceof ShareError && e.status === 401) return { status: "signedOut", info, note: this.token() ? NOT_ACCEPTED : "El servidor de compartir no aceptó tu sesión. Inicia sesión de nuevo." };
      return unreachable(e);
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
