// The person's ModularIoT organisations and the active one, kept per account across restarts.
import type { Organization } from "./contract";

export interface KeyValue {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface OrganizationsState {
  list: Organization[];
  active: string | null;
}

const KEY = "trama:organization:";
export const REFRESH_MS = 5 * 60_000;

export const browserStorage: KeyValue = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      // the choice lasts as long as this window
    }
  },
};

/** The organisation `account` last made active on this computer. */
export const lastOrganization = (storage: KeyValue, account: string) => storage.get(KEY + account) || null;

export const rememberOrganization = (storage: KeyValue, account: string, slug: string) => storage.set(KEY + account, slug);

export class Organizations {
  private account: string | null = null;
  private hint: string | null = null;
  private fetchedAt: number | null = null;
  /** Created here and not yet in the server's list, which may be cached for a few minutes. */
  private created: Organization[] = [];
  private state: OrganizationsState = { list: [], active: null };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly storage: KeyValue = browserStorage,
    private readonly now: () => number = Date.now,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  get = () => this.state;

  active = () => this.state.active;

  nameOf(slug: string | null): string | null {
    if (!slug) return null;
    return this.state.list.find((o) => o.slug === slug)?.name ?? slug;
  }

  private set(next: OrganizationsState) {
    this.state = next;
    this.listeners.forEach((fn) => fn());
  }

  /** `account` signed in (null: signed out); `hint` is the organisation the sign-in named. */
  setAccount(account: string | null, hint: string | null) {
    if (account === this.account && hint === this.hint) return;
    this.account = account;
    this.hint = hint;
    this.fetchedAt = null;
    this.created = [];
    if (!account) {
      this.set({ list: [], active: null });
      return;
    }
    const active = lastOrganization(this.storage, account) ?? hint;
    this.set({ list: active ? [{ slug: active, name: active }] : [], active });
  }

  stale(maxAgeMs = REFRESH_MS) {
    return !!this.account && (this.fetchedAt === null || this.now() - this.fetchedAt >= maxAgeMs);
  }

  /** Whether a list from the server has arrived for this account. */
  fetched = () => this.fetchedAt !== null;

  /** A fresh list from the server. Returns true when the active organisation changed. */
  accept(fresh: readonly Organization[]): boolean {
    if (!this.account) return false;
    this.fetchedAt = this.now();
    this.created = this.created.filter((c) => !fresh.some((o) => o.slug === c.slug));
    const list = [...fresh, ...this.created];
    const has = (slug: string | null) => !!slug && list.some((o) => o.slug === slug);
    let active = this.state.active;
    if (!has(active)) active = has(this.hint) ? this.hint : (list[0]?.slug ?? null);
    const changed = active !== this.state.active;
    this.set({ list: [...list], active });
    return changed;
  }

  /** An organisation the person just created: listed and active. */
  include(org: Organization): boolean {
    if (!this.account) return false;
    this.fetchedAt = this.now();
    this.created = [...this.created.filter((c) => c.slug !== org.slug), org];
    rememberOrganization(this.storage, this.account, org.slug);
    this.set({ list: [...this.state.list.filter((o) => o.slug !== org.slug), org], active: org.slug });
    return true;
  }

  /** Makes `slug` the active organisation and remembers it for this account. */
  select(slug: string): boolean {
    if (!this.account || slug === this.state.active || !this.state.list.some((o) => o.slug === slug)) return false;
    rememberOrganization(this.storage, this.account, slug);
    this.set({ ...this.state, active: slug });
    return true;
  }
}
