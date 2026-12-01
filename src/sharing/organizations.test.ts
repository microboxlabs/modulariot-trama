import { describe, expect, it, vi } from "vitest";
import type { BoardDoc } from "../board/document";
import { elsewhereOf, screenOf } from "./dialog";
import { Organizations, type KeyValue } from "./organizations";
import { Sharing } from "./session";

const memory = (): KeyValue & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
};

const NORTE = { slug: "planta-norte", name: "Planta Norte" };
const SUR = { slug: "planta-sur", name: "Planta Sur" };

describe("organizations", () => {
  it("starts from the sign-in's organisation and keeps a valid choice per account", () => {
    const kv = memory();
    const o = new Organizations(kv);
    o.setAccount("a", "planta-norte");
    expect(o.get()).toEqual({ list: [{ slug: "planta-norte", name: "planta-norte" }], active: "planta-norte" });
    expect(o.accept([NORTE, SUR])).toBe(false);
    expect(o.select("planta-sur")).toBe(true);
    expect(o.select("otra")).toBe(false);

    const again = new Organizations(kv);
    again.setAccount("a", "planta-norte");
    expect(again.active()).toBe("planta-sur");
    const other = new Organizations(kv);
    other.setAccount("b", "planta-norte");
    expect(other.active()).toBe("planta-norte");
  });

  it("falls back when the active organisation is no longer listed", () => {
    const o = new Organizations(memory());
    o.setAccount("a", "planta-norte");
    expect(o.accept([SUR])).toBe(true);
    expect(o.active()).toBe("planta-sur");
    expect(o.accept([])).toBe(true);
    expect(o.active()).toBeNull();
  });

  it("is stale after the refresh interval and empty when signed out", () => {
    let now = 0;
    const o = new Organizations(memory(), () => now);
    expect(o.stale()).toBe(false);
    o.setAccount("a", null);
    expect(o.stale()).toBe(true);
    o.accept([NORTE]);
    now = 60_000;
    expect(o.stale()).toBe(false);
    now = 5 * 60_000;
    expect(o.stale()).toBe(true);
    o.setAccount(null, null);
    expect(o.get()).toEqual({ list: [], active: null });
  });
});

function server(shares: Record<string, { id: string; organization: string }[]>) {
  const calls: { path: string; org: string | null }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://trama.example.com", "");
    const org = (init.headers as Record<string, string>)["x-trama-organization"] ?? null;
    calls.push({ path, org });
    const body = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (path === "/api/info") return body({ identity: "platform", devAuth: false, allowNetworks: [] });
    if (path === "/api/organizations") return body({ items: [NORTE, SUR] });
    if (path === "/api/me") return body({ sub: "u", tenant: org, tenantName: org === SUR.slug ? SUR.name : NORTE.name, teams: [], email: "u@example.com", name: "U" });
    if (path.startsWith("/api/shares")) return body({ items: shares[org ?? ""] ?? [], nextCursor: null });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("organisations through the sharing server", () => {
  const refusing = (status: number, body: unknown) =>
    (async (url: string) => {
      const path = url.replace("https://trama.example.com", "");
      if (path === "/api/info") return new Response(JSON.stringify({ identity: "platform", devAuth: false, allowNetworks: [] }), { status: 200 });
      if (path === "/api/organizations" || path === "/api/me") return new Response(JSON.stringify(body), { status });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

  it("reports an unconfirmed e-mail instead of an empty list", async () => {
    const unverified = vi.fn();
    const s = new Sharing("https://trama.example.com", () => "t", false, refusing(403, { error: { code: "email_unverified", message: "Confirma tu correo" } }), new Organizations(memory()), { unverified });
    s.organizations.setAccount("a", null);
    await s.load();
    expect(unverified).toHaveBeenCalledOnce();
  });

  it("does not read other refusals as an unconfirmed e-mail", async () => {
    const unverified = vi.fn();
    const s = new Sharing("https://trama.example.com", () => "t", false, refusing(403, { error: { code: "forbidden", message: "No" } }), new Organizations(memory()), { unverified });
    s.organizations.setAccount("a", null);
    await s.load();
    expect(unverified).not.toHaveBeenCalled();
  });

  it("a 401 on a renewed session says the account could not be connected, without asking to sign in", async () => {
    const renew = vi.fn(async () => true);
    const s = new Sharing("https://trama.example.com", () => "t", false, refusing(401, { error: { code: "unauthenticated", message: "x" } }), new Organizations(memory()), { renew });
    s.organizations.setAccount("a", null);
    await s.load();
    expect(s.get()).toMatchObject({ status: "signedOut", note: "No pudimos conectar tu cuenta con ModularIoT. Intenta de nuevo en unos minutos." });
  });
});

describe("switching organisation", () => {
  it("reloads who the person is and bumps the lists, with the new organisation on every request", async () => {
    const { calls, fetcher } = server({});
    const s = new Sharing("https://trama.example.com", () => "t", false, fetcher, new Organizations(memory()));
    s.organizations.setAccount("a", "planta-norte");
    await s.load();
    expect(s.get()).toMatchObject({ status: "ready", me: { tenant: "planta-norte" } });
    const revision = s.revision;

    await s.switchOrganization("planta-sur");
    expect(s.revision).toBe(revision + 1);
    expect(s.get()).toMatchObject({ status: "ready", me: { tenant: "planta-sur", tenantName: "Planta Sur" } });
    await s.api!.list("mine");
    expect(calls.at(-1)).toEqual({ path: "/api/shares?scope=mine&limit=20", org: "planta-sur" });

    await s.switchOrganization("planta-sur");
    expect(s.revision).toBe(revision + 1);
  });

  it("has no organisation without an account", async () => {
    const { fetcher } = server({});
    const s = new Sharing("https://trama.example.com", () => "t", false, fetcher, new Organizations(memory()));
    s.organizations.setAccount(null, null);
    await s.load();
    expect(s.organization()).toBeNull();
    await s.switchOrganization("planta-sur");
    expect(s.organization()).toBeNull();
  });
});

describe("a board published in another organisation", () => {
  const doc = { id: "b1", title: "T" } as BoardDoc;
  const ready = { status: "ready", info: {}, me: {}, dev: false } as never;

  it("names the organisation it is published in and offers the switch only to members", async () => {
    const { fetcher } = server({ "planta-sur": [{ id: "S1", organization: "planta-norte" }] });
    const s = new Sharing("https://trama.example.com", () => "t", false, fetcher, new Organizations(memory()));
    s.organizations.setAccount("a", "planta-norte");
    await s.load();
    await s.switchOrganization("planta-sur");
    const item = await s.api!.shareOf("b1");
    const where = elsewhereOf(item, s.organization(), s.organizations.get().list);
    expect(where).toEqual({ slug: "planta-norte", name: "Planta Norte", member: true });
    expect(screenOf(ready, null, doc, null, false, where)).toEqual({ kind: "elsewhere", organization: where });
    expect(elsewhereOf({ organization: "antigua" }, "planta-sur", [NORTE, SUR])).toEqual({ slug: "antigua", name: "antigua", member: false });
  });

  it("is the normal dialog when the share is in the active organisation or has none", () => {
    expect(elsewhereOf({ organization: "planta-norte" }, "planta-norte", [NORTE])).toBeNull();
    expect(elsewhereOf({ organization: null }, "planta-norte", [NORTE])).toBeNull();
    expect(elsewhereOf(null, "planta-norte", [NORTE])).toBeNull();
    expect(elsewhereOf({ organization: "planta-norte" }, null, [NORTE])).toBeNull();
    expect(screenOf({ status: "ready", info: {}, me: {}, dev: false } as never, null, { id: "b1" } as BoardDoc, null, false, null)).toEqual({ kind: "unpublished" });
  });
});
