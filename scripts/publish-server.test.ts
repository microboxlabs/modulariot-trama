import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { publishToServer, withRetry } from "./publish-server.mjs";

const dmg = Buffer.alloc(4096, 7);

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "trama-publish-"));
  writeFileSync(join(dir, "Trama_0.2.0_universal.dmg"), dmg);
  writeFileSync(join(dir, "Trama_0.2.0_amd64.AppImage"), dmg);
  writeFileSync(join(dir, "Trama_0.2.0_x64-setup.exe"), dmg);
  writeFileSync(join(dir, "Trama_0.2.0_x64-setup.exe.sig"), "sig");
  writeFileSync(join(dir, "latest.json"), JSON.stringify({ version: "0.2.0" }));
  writeFileSync(join(dir, "SHA256SUMS.txt"), "sums\n");
  return dir;
}

type Call = { method: string; url: string; body?: unknown };

function fakeServer(answers: Record<string, number[]> = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: { method?: string; body?: unknown } = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body });
    const key = `${method} ${new URL(url).pathname}`;
    const queued = answers[key]?.shift();
    if (queued) return new Response("x", { status: queued });
    if (method === "PUT") return new Response("{}", { status: 201 });
    if (key.endsWith("/publish")) return new Response("{}", { status: 200 });
    if (key === "GET /downloads/latest.json") return Response.json({ version: "0.2.0" });
    return new Response(dmg.subarray(0, 1024), { status: 206 });
  };
  return { calls, fetch };
}

const run = (fetch: unknown, dir = folder()) =>
  publishToServer({ server: "https://trama.example.com", token: "t".repeat(40), version: "0.2.0", dir, fetch, sleep: async () => {}, log: () => {} });

describe("publish to a sharing server", () => {
  it("uploads every file, latest.json last, then publishes their checksums and checks the public files", async () => {
    const { calls, fetch } = fakeServer();
    const installers = ["Trama_0.2.0_amd64.AppImage", "Trama_0.2.0_universal.dmg", "Trama_0.2.0_x64-setup.exe"];
    await expect(run(fetch)).resolves.toEqual({ version: "0.2.0", installers });
    const puts = calls.filter((c) => c.method === "PUT").map((c) => c.url.split("/").pop());
    expect(puts).toEqual(["SHA256SUMS.txt", ...installers, "Trama_0.2.0_x64-setup.exe.sig", "latest.json"]);
    const publish = calls.find((c) => c.url.endsWith("/publish"));
    expect(JSON.parse(String(publish?.body)).files["Trama_0.2.0_universal.dmg"]).toBe(createHash("sha256").update(dmg).digest("hex"));
    expect(calls.slice(-4).map((c) => new URL(c.url).pathname)).toEqual(["/downloads/latest.json", ...installers.map((n) => `/downloads/0.2.0/${n}`)]);
  });

  it("retries 5xx and network errors with backoff", async () => {
    const { calls, fetch } = fakeServer({ "PUT /api/admin/downloads/0.2.0/latest.json": [503, 502] });
    await run(fetch);
    expect(calls.filter((c) => c.url.endsWith("/latest.json") && c.method === "PUT")).toHaveLength(3);
    const delays: number[] = [];
    let n = 0;
    const flaky = async () => {
      if (n++ < 2) throw new Error("reset");
      return new Response("", { status: 200 });
    };
    await withRetry(flaky, { delay: 100, sleep: async (ms: number) => void delays.push(ms) });
    expect(delays).toEqual([100, 200]);
  });

  it("stops on a refused upload and does not publish", async () => {
    const { calls, fetch } = fakeServer({ "PUT /api/admin/downloads/0.2.0/SHA256SUMS.txt": [401] });
    await expect(run(fetch)).rejects.toThrow(/upload SHA256SUMS.txt: HTTP 401/);
    expect(calls.some((c) => c.url.endsWith("/publish"))).toBe(false);
  });

  it("treats an already published version as done when the public latest.json has it", async () => {
    const { calls, fetch } = fakeServer({ "PUT /api/admin/downloads/0.2.0/SHA256SUMS.txt": [409] });
    await run(fetch);
    expect(calls.some((c) => c.url.endsWith("/publish"))).toBe(false);
  });

  it("fails when the public latest.json is another version", async () => {
    const fetch = async (url: string, init: { method?: string } = {}) =>
      init.method === "PUT" ? new Response("", { status: 201 }) : url.endsWith("/publish") ? new Response("", { status: 200 }) : Response.json({ version: "0.1.0" });
    await expect(run(fetch)).rejects.toThrow(/is 0.1.0, not 0.2.0/);
  });

  it("refuses plain http, a folder without latest.json and one without an installer", async () => {
    await expect(publishToServer({ server: "http://trama.example.com", token: "t", version: "0.2.0", dir: folder() })).rejects.toThrow(/https/);
    const dir = mkdtempSync(join(tmpdir(), "trama-publish-"));
    writeFileSync(join(dir, "Trama_0.2.0_universal.dmg"), dmg);
    await expect(run(fakeServer().fetch, dir)).rejects.toThrow(/No latest.json/);
    const empty = mkdtempSync(join(tmpdir(), "trama-publish-"));
    writeFileSync(join(empty, "latest.json"), "{}");
    await expect(run(fakeServer().fetch, empty)).rejects.toThrow(/No installer/);
  });
});
