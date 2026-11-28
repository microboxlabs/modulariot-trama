import { errorText } from "./redact";
import type { SecretStore } from "./secrets";
import type { ConnState, Kind, Progress, Provider, ProviderId } from "./types";

export interface ActiveRef {
  provider: ProviderId;
  kind: Kind;
}

export interface Snapshot {
  states: Record<string, ConnState>;
  active: ActiveRef | null;
}

export interface Prefs {
  get(): ActiveRef | null;
  set(ref: ActiveRef | null): void;
}

interface Stored {
  v: 1;
  secret: string;
  account?: string;
  plan?: string;
}

const key = (id: ProviderId, kind: Kind) => `${id}.${kind}`;
const DISCONNECTED: ConnState = { status: "disconnected" };

export const API_PLAN = "API";

/** Connection state per provider and kind, backed by the secret store. */
export class AiConnections {
  private snap: Snapshot;
  private listeners = new Set<() => void>();
  private pending = new Map<string, AbortController>();

  constructor(
    private providers: Provider[],
    private secrets: SecretStore,
    private prefs: Prefs,
  ) {
    this.snap = { states: {}, active: null };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): Snapshot => this.snap;

  state(id: ProviderId, kind: Kind): ConnState {
    return this.snap.states[key(id, kind)] ?? DISCONNECTED;
  }

  /** "<Proveedor> · <plan o API>" for the active connection, or null. */
  activeLabel(): string | null {
    const a = this.snap.active;
    if (!a) return null;
    const s = this.state(a.provider, a.kind);
    if (s.status !== "connected") return null;
    const p = this.find(a.provider);
    return `${p.name} · ${s.plan ?? (a.kind === "api" ? API_PLAN : "Suscripción")}`;
  }

  async load() {
    for (const p of this.providers) {
      for (const kind of p.kinds) {
        try {
          const raw = await this.secrets.read(p.id, kind);
          const stored = raw ? (JSON.parse(raw) as Stored) : null;
          if (stored?.v === 1) this.set(p.id, kind, { status: "connected", account: stored.account, plan: stored.plan });
        } catch {
          this.set(p.id, kind, { status: "error", message: "No se pudo leer la credencial guardada." });
        }
      }
    }
    const active = this.prefs.get();
    this.patch({ active: active && this.state(active.provider, active.kind).status === "connected" ? active : null });
  }

  async connectSubscription(id: ProviderId) {
    const p = this.find(id);
    if (!p.signIn || p.subscription.mode !== "oauth" || !p.subscription.configured) return;
    this.pending.get(key(id, "subscription"))?.abort();
    const ctl = new AbortController();
    this.pending.set(key(id, "subscription"), ctl);
    this.set(id, "subscription", { status: "connecting" });
    try {
      const aborted = new Promise<never>((_, reject) =>
        ctl.signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
      const done = await Promise.race([
        p.signIn(ctl.signal, (pr: Progress) => {
          if (!ctl.signal.aborted) this.set(id, "subscription", { status: "connecting", ...pr });
        }),
        aborted,
      ]);
      await this.store(id, "subscription", done.secret, done.account, done.plan);
    } catch (e) {
      if (ctl.signal.aborted) this.set(id, "subscription", DISCONNECTED);
      else this.set(id, "subscription", { status: "error", message: errorText(e) });
    } finally {
      if (this.pending.get(key(id, "subscription")) === ctl) this.pending.delete(key(id, "subscription"));
    }
  }

  cancel(id: ProviderId, kind: Kind) {
    this.pending.get(key(id, kind))?.abort();
  }

  /** Checks a pasted key without storing it. Errors never contain the key. */
  async validateKey(id: ProviderId, apiKey: string, signal?: AbortSignal): Promise<{ models: number }> {
    const p = this.find(id);
    if (!p.validateKey) throw new Error("Este proveedor no usa claves de API.");
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("Escribe una clave.");
    try {
      return await p.validateKey(trimmed, signal);
    } catch (e) {
      throw new Error(errorText(e, [trimmed]));
    }
  }

  async saveKey(id: ProviderId, apiKey: string) {
    const trimmed = apiKey.trim();
    try {
      await this.store(id, "api", JSON.stringify({ key: trimmed }), undefined, API_PLAN);
    } catch (e) {
      this.set(id, "api", { status: "error", message: errorText(e, [trimmed]) });
    }
  }

  async disconnect(id: ProviderId, kind: Kind) {
    this.cancel(id, kind);
    try {
      await this.secrets.remove(id, kind);
    } catch (e) {
      this.set(id, kind, { status: "error", message: errorText(e) });
      return;
    }
    this.set(id, kind, DISCONNECTED);
    const a = this.snap.active;
    if (a?.provider === id && a.kind === kind) this.setActive(null);
  }

  setActive(ref: ActiveRef | null) {
    if (ref && this.state(ref.provider, ref.kind).status !== "connected") return;
    this.prefs.set(ref);
    this.patch({ active: ref });
  }

  private async store(id: ProviderId, kind: Kind, secret: string, account?: string, plan?: string) {
    const stored: Stored = { v: 1, secret, account, plan };
    await this.secrets.write(id, kind, JSON.stringify(stored));
    this.set(id, kind, { status: "connected", account, plan });
    if (!this.snap.active) this.setActive({ provider: id, kind });
  }

  private find(id: ProviderId): Provider {
    const p = this.providers.find((x) => x.id === id);
    if (!p) throw new Error(`Proveedor desconocido: ${id}`);
    return p;
  }

  private set(id: ProviderId, kind: Kind, s: ConnState) {
    this.patch({ states: { ...this.snap.states, [key(id, kind)]: s } });
  }

  private patch(p: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...p };
    for (const fn of this.listeners) fn();
  }
}

const ACTIVE_KEY = "trama:ai-active";

export const localPrefs: Prefs = {
  get() {
    try {
      return JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "null") as ActiveRef | null;
    } catch {
      return null;
    }
  },
  set(ref) {
    try {
      if (ref) localStorage.setItem(ACTIVE_KEY, JSON.stringify(ref));
      else localStorage.removeItem(ACTIVE_KEY);
    } catch {
      // the active choice is a convenience; losing it is harmless
    }
  },
};
