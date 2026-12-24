import { describe, expect, it } from "vitest";
import { sharingApi } from "./api";

describe("sharing api", () => {
  it("names the active organisation on every request", async () => {
    const seen: Record<string, string>[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      seen.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
    }) as unknown as typeof fetch;
    let org: string | null = "planta-norte";
    const api = sharingApi("https://trama.example.com", () => "t", fetcher, () => org);
    await api.list("mine");
    org = null;
    await api.list("mine");
    expect(seen[0]).toEqual({ authorization: "Bearer t", "x-trama-organization": "planta-norte" });
    expect(seen[1]).toEqual({ authorization: "Bearer t" });
  });

  it("refuses share ids and tickets that are not 22 base62 characters", async () => {
    const id = "A".repeat(22);
    let ticket = "b".repeat(22);
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ticket, expiresInSeconds: 60 }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = sharingApi("https://trama.example.com", () => "t", fetcher);
    await api.ticket(id);
    expect(api.eventsUrl(id, ticket)).toBe(`https://trama.example.com/api/view/${id}/events?ticket=${ticket}`);
    await expect(api.ticket("../shares/x")).rejects.toMatchObject({ code: "invalid_request" });
    ticket = "x&y=1";
    await expect(api.ticket(id)).rejects.toMatchObject({ code: "invalid_request" });
    expect(() => api.eventsUrl(id, ticket)).toThrow();
    expect(urls).toHaveLength(2);
  });

  it("lists, creates and deletes runners", async () => {
    const id = "R".repeat(22);
    const runner = { id, name: "Bodega", createdAt: "2026-12-24T10:00:00Z", lastSeenAt: null, online: false, connections: [] };
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : null });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (init.method === "POST") return new Response(JSON.stringify({ ...runner, token: `${id}.secreto` }), { status: 201 });
      return new Response(JSON.stringify({ items: [runner] }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = sharingApi("https://trama.example.com/", () => "t", fetcher);
    expect(await api.runners()).toEqual([runner]);
    expect((await api.createRunner("Bodega")).token).toBe(`${id}.secreto`);
    await api.deleteRunner(id);
    expect(calls).toEqual([
      { method: "GET", url: "https://trama.example.com/api/runners", body: null },
      { method: "POST", url: "https://trama.example.com/api/runners", body: { name: "Bodega" } },
      { method: "DELETE", url: `https://trama.example.com/api/runners/${id}`, body: null },
    ]);
    await expect(api.deleteRunner("../shares/x")).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(3);
  });
});
