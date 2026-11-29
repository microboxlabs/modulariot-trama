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

export class Organizations {
  private account: string | null = null;
  private hint: string | null = null;
  private fetchedAt: number | null = null;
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
    if (!account) {
      this.set({ list: [], active: null });
      return;
    }
    const active = this.storage.get(KEY + account) || hint;
    this.set({ list: active ? [{ slug: active, name: active }] : [], active });
  }

  stale(maxAgeMs = REFRESH_MS) {
    return !!this.account && (this.fetchedAt === null || this.now() - this.fetchedAt >= maxAgeMs);
  }

  /** A fresh list from the server. Returns true when the active organisation changed. */
  accept(list: readonly Organization[]): boolean {
    if (!this.account) return false;
    this.fetchedAt = this.now();
    const has = (slug: string | null) => !!slug && list.some((o) => o.slug === slug);
    let active = this.state.active;
    if (!has(active)) active = has(this.hint) ? this.hint : (list[0]?.slug ?? null);
    const changed = active !== this.state.active;
    this.set({ list: [...list], active });
    return changed;
  }

  /** Makes `slug` the active organisation and remembers it for this account. */
  select(slug: string): boolean {
    if (!this.account || slug === this.state.active || !this.state.list.some((o) => o.slug === slug)) return false;
    this.storage.set(KEY + this.account, slug);
    this.set({ ...this.state, active: slug });
    return true;
  }
}
