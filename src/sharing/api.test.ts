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
});
