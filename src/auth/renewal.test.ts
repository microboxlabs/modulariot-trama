import * as oauth from "oauth4webapi";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RefreshStore } from "./login";
import { afterRefusal, forgetIdentity, FRESH_MS, freshlyIssued, lastIdentity, rememberIdentity, renewWith, retryWhileOffline } from "./renewal";

const kept = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });

const NOW = Date.UTC(2026, 11, 1, 12);
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.sig`;
const token = (issuedAgoMs: number, expiresInMs: number) => jwt({ sub: "auth0|1", iat: Math.floor((NOW - issuedAgoMs) / 1000), exp: Math.floor((NOW + expiresInMs) / 1000) });

function memoryStore(value: string | null): RefreshStore & { value: string | null } {
  const s = {
    value,
    read: async () => s.value,
    write: async (v: string) => {
      s.value = v;
    },
    clear: async () => {
      s.value = null;
    },
  };
  return s;
}

afterEach(() => {
  kept.clear();
  vi.useRealTimers();
});

describe("a 401 from a service", () => {
  it("on a token issued moments ago and still valid: no renewal, the not-accepted note", async () => {
    const renew = vi.fn(async () => true);
    const notAccepted = vi.fn();
    expect(await afterRefusal(token(10_000, 3_600_000), renew, notAccepted, NOW)).toBe(false);
    expect(renew).not.toHaveBeenCalled();
    expect(notAccepted).toHaveBeenCalledOnce();
  });

  it("on an expired or older token: renews as before", async () => {
    for (const t of [token(3_700_000, -100_000), token(FRESH_MS + 1000, 3_000_000), "opaque", null]) {
      const renew = vi.fn(async () => false);
      const notAccepted = vi.fn();
      expect(await afterRefusal(t, renew, notAccepted, NOW)).toBe(false);
      expect(renew).toHaveBeenCalledOnce();
      expect(notAccepted).not.toHaveBeenCalled();
    }
  });

  it("reads freshness from iat and exp only", () => {
    expect(freshlyIssued(token(0, 60_000), NOW)).toBe(true);
    expect(freshlyIssued(token(0, -1000), NOW)).toBe(false);
    expect(freshlyIssued(jwt({ exp: NOW / 1000 + 3600 }), NOW)).toBe(false);
  });
});

describe("renewal", () => {
  const tokens = { idToken: "id", expiresAt: NOW + 3_600_000, refreshToken: "R-2" };

  it("stores a rotated refresh token", async () => {
    const store = memoryStore("R-1");
    expect(await renewWith(store, async () => tokens)).toEqual({ kind: "renewed", tokens });
    expect(store.value).toBe("R-2");
  });

  it("without network: offline, the refresh token stays", async () => {
    const store = memoryStore("R-1");
    expect(await renewWith(store, async () => Promise.reject(new TypeError("Failed to fetch")))).toEqual({ kind: "offline" });
    expect(store.value).toBe("R-1");
  });

  it("refused by the provider: expired, the refresh token is deleted", async () => {
    for (const e of [new oauth.ResponseBodyError("invalid_grant", { cause: { error: "invalid_grant" }, response: new Response("{}", { status: 403 }) }), new oauth.OperationProcessingError("bad")]) {
      const store = memoryStore("R-1");
      expect(await renewWith(store, async () => Promise.reject(e))).toEqual({ kind: "expired" });
      expect(store.value).toBeNull();
    }
  });

  it("without a refresh token: expired", async () => {
    const refresh = vi.fn();
    expect(await renewWith(memoryStore(null), refresh)).toEqual({ kind: "expired" });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("offline", () => {
  it("keeps the last identity without any token, until sign-out", () => {
    expect(lastIdentity()).toBeNull();
    rememberIdentity({ subject: "auth0|1", name: "Ana", email: "ana@example.com", organization: "norte", expiresAt: NOW });
    expect(lastIdentity()).toEqual({ subject: "auth0|1", name: "Ana", email: "ana@example.com", organization: "norte" });
    expect([...kept.values()].join()).not.toMatch(/token|expiresAt/i);
    forgetIdentity();
    expect(lastIdentity()).toBeNull();
  });

  it("keeps only short printable text", () => {
    rememberIdentity({ name: "Ana\u0000\n", email: "x".repeat(400) });
    expect(lastIdentity()).toEqual({ name: "Ana", email: "x".repeat(320) });
    rememberIdentity({ name: " " });
    expect(lastIdentity()).toBeNull();
  });

  it("tries again when the network comes back and every interval, until cleaned up", () => {
    vi.useFakeTimers();
    const target = new EventTarget();
    const retry = vi.fn();
    const stop = retryWhileOffline(retry, 60_000, target as unknown as Window);
    target.dispatchEvent(new Event("online"));
    expect(retry).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120_000);
    expect(retry).toHaveBeenCalledTimes(3);
    stop();
    target.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(120_000);
    expect(retry).toHaveBeenCalledTimes(3);
  });
});
