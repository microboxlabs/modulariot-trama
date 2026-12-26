import { describe, expect, it } from "vitest";
import type { PlatformClient } from "./client";
import { ADMINS_ONLY, dockerCommand, IslandError, islandMessage, islandsApi, parseIsland, parseRun, type PlanDocument } from "./islands";

const KEY = "q".repeat(43);
const ISLAND = {
  id: "0b6f6c62-1111-4c9e-9f7a-1d2a3b4c5d6e", name: "Bodega", placement: "CUSTOMER_NETWORK", status: "ENROLLED",
  online: true, lastSeenAt: "2026-12-24T10:00:00Z", enrolledAt: "2026-12-20T10:00:00Z", createdAt: "2026-12-20T09:00:00Z", version: "0.1.0",
  encryptionKey: KEY, encryptionKeyId: "a1b2c3d4e5f60718",
  plan: { number: 3, hash: "h3", appliedHash: "h3", applyStatus: "APPLIED", applyError: null },
  health: { healthy: false, lastError: "recetas", components: { recetas: { healthy: false, lastError: "ventas: source_failed" } } },
  connections: [{ name: "c_ventas", type: "POSTGRESQL", encryptionKeyId: "a1b2c3d4e5f60718", updatedAt: "2026-12-21T10:00:00Z" }, { name: "sin-tipo" }],
  boardServer: { runnerId: "R".repeat(22), encryptionKeyId: "a1b2c3d4e5f60718", updatedAt: "2026-12-21T10:00:00Z" },
  effective: { format: 1, plan: 3, connections: [{ name: "erp", type: "SAP_ODATA", source: "install", host: "sap.local", usable: false }, { name: "c_ventas", type: "POSTGRESQL", source: "plan", host: null, usable: true }], recipes: [], tables: ["pedidos"], serveTables: false, boardServer: "connected" },
  lastRun: { id: "r1", recipe: "sap-pedido-a-cobro", requestId: null, scheduledAt: null, startedAt: "2026-12-24T09:00:00Z", finishedAt: "2026-12-24T09:00:12Z", status: "error", seconds: 12.5, rowsRead: 100, bytesRead: 2048, sources: [], tables: [{ table: "pedidos", rows: 80, bytes: 1024 }], findingsOpen: 2, error: { code: "source_failed", stage: "source" } },
};

type Answer = { status: number; body?: unknown };

function fakeClient(answers: Record<string, Answer | (() => never)>) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const client: PlatformClient = {
    base: "https://api.example.com",
    async send(method, path, body) {
      calls.push({ method, path, body });
      const a = answers[`${method} ${path}`];
      if (!a) return new Response(JSON.stringify({ error: "No encontrado", code: "not_found" }), { status: 404 });
      if (typeof a === "function") return a();
      return a.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(a.body), { status: a.status });
    },
  };
  return { client, calls };
}

const BASE = "/api/v1/orgs/norte/trama/islands";
const ID = ISLAND.id;

describe("island model", () => {
  it("reads an island with its plan state, health, connections, board server and effective config", () => {
    const island = parseIsland(ISLAND)!;
    expect(island).toMatchObject({ name: "Bodega", placement: "CUSTOMER_NETWORK", status: "ENROLLED", online: true, encryptionKeyId: "a1b2c3d4e5f60718" });
    expect(island.plan).toEqual({ number: 3, hash: "h3", appliedHash: "h3", applyStatus: "APPLIED", applyError: null });
    expect(island.health?.components.recetas).toEqual({ healthy: false, lastError: "ventas: source_failed" });
    expect(island.connections.map((c) => c.name)).toEqual(["c_ventas"]);
    expect(island.boardServer?.runnerId).toBe("R".repeat(22));
    expect(island.effective).toEqual({ plan: 3, connections: [{ name: "erp", type: "SAP_ODATA", source: "install", host: "sap.local", usable: false }, { name: "c_ventas", type: "POSTGRESQL", source: "plan", host: null, usable: true }], tables: ["pedidos"], boardServer: "connected" });
    expect(island.lastRun).toMatchObject({ status: "error", seconds: 12.5, tables: [{ table: "pedidos", rows: 80 }], error: { code: "source_failed", stage: "source", message: null } });
  });

  it("takes absent parts as null and refuses an answer without id, name or a known placement", () => {
    const pending = parseIsland({ id: "x", name: "Planta", placement: "MICROBOXLABS_CLOUD", status: "PENDING", plan: null, health: null, boardServer: null, effective: null, lastRun: null })!;
    expect(pending).toMatchObject({ status: "PENDING", online: false, encryptionKey: null, plan: null, health: null, connections: [], boardServer: null, effective: null, lastRun: null });
    expect(parseIsland({ id: "x", name: "Planta", placement: "OTRA" })).toBeNull();
    expect(parseIsland({ name: "Planta", placement: "CUSTOMER_NETWORK" })).toBeNull();
    expect(parseIsland(null)).toBeNull();
    expect(parseRun({ id: "r", recipe: "x", startedAt: "2026-12-24T09:00:00Z", status: "rara" })).toBeNull();
  });
});

describe("island errors", () => {
  it("speaks Spanish by code, then by status", () => {
    expect(islandMessage(403, "forbidden")).toBe(ADMINS_ONLY);
    expect(islandMessage(409, "stale_key")).toMatch(/cambió su clave/);
    expect(islandMessage(409, "offline")).toBe("La isla no está conectada.");
    expect(islandMessage(409, "managed_install")).toMatch(/Microboxlabs instala esta isla/);
    expect(islandMessage(403, "email_not_verified")).toMatch(/Confirma tu correo/);
    expect(islandMessage(400, "plan_invalid", "La receta «x» no existe en el plan.")).toBe("La receta «x» no existe en el plan.");
    expect(islandMessage(400, null)).toBe("La plataforma rechazó el cambio.");
    expect(islandMessage(503, null)).toMatch(/no respondió/);
    expect(islandMessage(0, null)).toMatch(/No se pudo contactar/);
  });
});

describe("islands API", () => {
  it("lists the organisation's islands and keeps only readable ones", async () => {
    const { client, calls } = fakeClient({ [`GET ${BASE}`]: { status: 200, body: { items: [ISLAND, { id: "y" }] } } });
    const list = await islandsApi(client, "norte").list();
    expect(list.map((i) => i.name)).toEqual(["Bodega"]);
    expect(calls).toEqual([{ method: "GET", path: BASE, body: undefined }]);
  });

  it("says who may manage islands on a 403 and that the platform has none on a 404", async () => {
    const refused = fakeClient({ [`GET ${BASE}`]: { status: 403, body: { error: "Forbidden", code: "forbidden" } } });
    await expect(islandsApi(refused.client, "norte").list()).rejects.toMatchObject({ status: 403, message: ADMINS_ONLY });
    const missing = fakeClient({});
    await expect(islandsApi(missing.client, "norte").list()).rejects.toMatchObject({ status: 404, message: "Esta plataforma todavía no administra islas." });
    const offline = fakeClient({ [`GET ${BASE}`]: () => { throw new TypeError("network"); } });
    await expect(islandsApi(offline.client, "norte").list()).rejects.toBeInstanceOf(IslandError);
  });

  it("creates an island with its enrollment token, or none for the managed placement", async () => {
    const { client, calls } = fakeClient({
      [`POST ${BASE}`]: { status: 201, body: { island: { ...ISLAND, status: "PENDING" }, enrollment: { token: "mti_abc", expiresAt: "2026-12-24T11:00:00Z" } } },
    });
    const created = await islandsApi(client, "norte").create("Bodega", "CUSTOMER_NETWORK");
    expect(created.enrollment).toEqual({ token: "mti_abc", expiresAt: "2026-12-24T11:00:00Z" });
    expect(calls[0].body).toEqual({ name: "Bodega", placement: "CUSTOMER_NETWORK" });
    const cloud = fakeClient({ [`POST ${BASE}`]: { status: 201, body: { island: { ...ISLAND, placement: "MICROBOXLABS_CLOUD" }, enrollment: null } } });
    expect((await islandsApi(cloud.client, "norte").create("Nube", "MICROBOXLABS_CLOUD")).enrollment).toBeNull();
  });

  it("reads and writes the plan, and an island without one has none", async () => {
    const doc: PlanDocument = { format: 1, recipes: [{ recipe: "salesforce-embudo", connections: { crm: "c_crm" }, parameters: { meses: 6 }, files: {}, schedule: { at: ["06:00"], timeZone: "America/Santiago" } }], requests: [{ id: "q1", recipe: "salesforce-embudo", at: "2026-12-24T10:00:00Z" }], limits: { concurrentRuns: 1 }, serveTables: true };
    const { client, calls } = fakeClient({
      [`GET ${BASE}/${ID}/plan`]: { status: 200, body: { number: 4, hash: "h4", document: { ...doc, number: 4, recipes: [...doc.recipes, { connections: {} }] }, createdAt: "2026-12-24T10:00:00Z", createdBy: "ana@example.com" } },
      [`PUT ${BASE}/${ID}/plan`]: { status: 200, body: { number: 5, hash: "h5" } },
      [`GET ${BASE}/other/plan`]: { status: 404, body: { error: "Sin plan", code: "no_plan" } },
    });
    const api = islandsApi(client, "norte");
    const plan = await api.plan(ID);
    expect(plan?.number).toBe(4);
    expect(plan?.document).toEqual(doc);
    expect(await api.savePlan(ID, doc)).toEqual({ number: 5, hash: "h5" });
    expect(calls.at(-1)).toMatchObject({ method: "PUT", body: { document: doc } });
    expect(await api.plan("other")).toBeNull();
  });

  it("sends sealed values, run requests and restarts to their paths", async () => {
    const value = { type: "POSTGRESQL", sealed: "c2VsbGFkbw==", encryptionKeyId: "a1b2c3d4e5f60718" };
    const { client, calls } = fakeClient({
      [`PUT ${BASE}/${ID}/connections/c%2Fventas`]: { status: 204 },
      [`DELETE ${BASE}/${ID}/connections/c%2Fventas`]: { status: 204 },
      [`PUT ${BASE}/${ID}/board-server`]: { status: 409, body: { error: "Clave vieja", code: "stale_key" } },
      [`POST ${BASE}/${ID}/run-requests`]: { status: 202, body: { requestId: "q2", number: 6 } },
      [`POST ${BASE}/${ID}/restart`]: { status: 409, body: { error: "Sin conexión", code: "offline" } },
      [`GET ${BASE}/${ID}/runs?limit=50`]: { status: 200, body: { items: [ISLAND.lastRun, { id: "malo" }] } },
      [`DELETE ${BASE}/${ID}`]: { status: 204 },
    });
    const api = islandsApi(client, "norte");
    await api.putConnection(ID, "c/ventas", value);
    expect(calls[0].body).toEqual(value);
    await api.removeConnection(ID, "c/ventas");
    await expect(api.putBoardServer(ID, { runnerId: "R".repeat(22), sealed: "x", encryptionKeyId: "old" })).rejects.toMatchObject({ status: 409, code: "stale_key" });
    expect(await api.runNow(ID, "salesforce-embudo")).toEqual({ requestId: "q2", number: 6 });
    expect(calls.at(-1)?.body).toEqual({ recipe: "salesforce-embudo" });
    await expect(api.restart(ID)).rejects.toMatchObject({ code: "offline", message: "La isla no está conectada." });
    expect((await api.runs(ID)).map((r) => r.id)).toEqual(["r1"]);
    await api.remove(ID);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `${BASE}/${ID}` });
  });
});

describe("docker command", () => {
  it("names the platform, the token and the image, quoting what the shell would split", () => {
    expect(dockerCommand("https://api.example.com", "mti_AbC-123_x")).toBe(
      "docker run -d --name trama-island --restart unless-stopped -v trama-island:/data \\\n" +
        "  -e TRAMA_PLATFORM_URL=https://api.example.com -e TRAMA_ISLAND_ENROLLMENT=mti_AbC-123_x ghcr.io/microboxlabs/trama-island:" + __APP_VERSION__,
    );
    expect(dockerCommand("http://localhost:8080/a b", "x'y")).toContain("TRAMA_PLATFORM_URL='http://localhost:8080/a b' -e TRAMA_ISLAND_ENROLLMENT='x'\\''y'");
  });
});
