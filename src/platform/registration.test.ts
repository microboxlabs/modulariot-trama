import { describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { Organizations, type KeyValue } from "../sharing/organizations";
import { platformClient, type Fetcher } from "./client";
import { createErrorMessage, createOrganization, listOrganizations, nameProblem, slugFromName, slugProblem, SLUG } from "./organization";
import { hasFeature, limitOf, parsePlan, readPlan, tierLabel } from "./plan";
import { DAY_MS, installationId, platformOf, reportUsage, resetStart, setUsageEnabled, usageCounters, usageEnabled, type UsagePayload } from "./usage";

const API = "https://api.example.com";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function memory(): KeyValue & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v) };
}

function fakeApi(reply: (url: string, init: RequestInit) => Response | Promise<Response>, tokens = ["T-1"]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const auth = { token: () => tokens[i] ?? null, refresh: vi.fn(async () => ++i < tokens.length) };
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply(url, init);
  }) as unknown as Fetcher;
  return { client: platformClient(API, auth, async () => fetcher), calls, auth };
}

describe("platform client", () => {
  it("sends the bearer and retries once with new tokens after a 401", async () => {
    let n = 0;
    const { client, calls, auth } = fakeApi(() => (n++ === 0 ? json({}, 401) : json({ ok: true })), ["T-1", "T-2"]);
    expect((await client.send("GET", "/api/v1/me/scopes")).status).toBe(200);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual(["Bearer T-1", "Bearer T-2"]);
    expect(auth.refresh).toHaveBeenCalledOnce();
  });

  it("returns the 401 when the session cannot be renewed", async () => {
    const { client, calls } = fakeApi(() => json({}, 401), ["T-1"]);
    expect((await client.send("GET", "/x")).status).toBe(401);
    expect(calls).toHaveLength(1);
  });
});

describe("organisation form", () => {
  it("suggests a slug from the name", () => {
    expect(slugFromName("  Transportes Ñandú & Cía. ")).toBe("transportes-nandu-cia");
    expect(slugFromName("---")).toBe("");
    expect(slugFromName("a".repeat(150))).toHaveLength(100);
    expect(slugFromName(`${"a".repeat(99)} b`)).toBe("a".repeat(99));
  });

  it("checks the slug and the name inline", () => {
    expect(slugProblem("norte")).toBeNull();
    expect(slugProblem("ab")).toMatch(/al menos 3/);
    expect(slugProblem("a".repeat(101))).toMatch(/hasta 100/);
    expect(slugProblem("Norte")).toMatch(/minúsculas/);
    expect(slugProblem("norte_sur")).toMatch(/minúsculas/);
    expect(slugProblem("-norte")).toMatch(/guion/);
    expect(slugProblem("norte-")).toMatch(/guion/);
    for (const s of ["abc", "a-b", "9z9", "a".repeat(100)]) expect(SLUG.test(s) && slugProblem(s) === null).toBe(true);
    expect(nameProblem("  ")).toMatch(/Escribe/);
    expect(nameProblem("Norte")).toBeNull();
    expect(nameProblem("x".repeat(201))).toMatch(/200/);
  });

  it("maps each failure to one Spanish message, refined by the code", () => {
    expect(createErrorMessage(409, null)).toMatch(/en uso, o ya tienes/);
    expect(createErrorMessage(409, "slug_taken")).toMatch(/ya está en uso\. Prueba/);
    expect(createErrorMessage(409, "already_has_organization")).toMatch(/Ya tienes una organización/);
    expect(createErrorMessage(409, "something_new")).toMatch(/en uso, o ya tienes/);
    expect(createErrorMessage(400, "slug_reserved")).toMatch(/reservado/);
    expect(createErrorMessage(400, null)).toMatch(/no se puede usar/);
    expect(createErrorMessage(403, null)).toMatch(/Confirma tu correo desde el mensaje que te enviamos/);
    expect(createErrorMessage(429, null)).toMatch(/Espera un momento/);
    expect(createErrorMessage(500, "slug_taken")).toMatch(/No se pudo crear/);
  });

  it("posts slug and name and returns the new organisation", async () => {
    const { client, calls } = fakeApi(() => json({ organizationId: "o-1", slug: "norte", displayName: "Norte", taxId: null, role: "OWNER", isParent: false, effectiveTaxIds: [], modules: [] }, 201));
    expect(await createOrganization(client, { slug: "norte", name: " Norte " })).toEqual({ slug: "norte", name: "Norte" });
    expect(calls[0].url).toBe(`${API}/api/v1/me/organizations`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ slug: "norte", name: "Norte" });
  });

  it("throws the mapped message, reading the code from the body", async () => {
    const taken = fakeApi(() => json({ code: "slug_taken" }, 409));
    await expect(createOrganization(taken.client, { slug: "norte", name: "Norte" })).rejects.toThrow(/ya está en uso\. Prueba/);
    const unverified = fakeApi(() => json({ error: { code: "x" } }, 403));
    await expect(createOrganization(unverified.client, { slug: "norte", name: "Norte" })).rejects.toThrow(/Confirma tu correo/);
    const offline = fakeApi(() => Promise.reject(new TypeError("network")));
    await expect(createOrganization(offline.client, { slug: "norte", name: "Norte" })).rejects.toThrow(/No se pudo crear/);
  });

  it("lists the organisations from me/scopes without invalid slugs", async () => {
    const { client, calls } = fakeApi(() => json([{ slug: "sur", displayName: "Sur" }, { slug: "_platform", displayName: "P" }, { slug: "norte", displayName: null }]));
    expect(await listOrganizations(client)).toEqual([{ slug: "norte", name: "norte" }, { slug: "sur", name: "Sur" }]);
    expect(calls[0].url).toBe(`${API}/api/v1/me/scopes`);
  });

  it("keeps a created organisation active while the server's list does not have it yet", () => {
    const orgs = new Organizations(memory(), () => 0);
    orgs.setAccount("acc", null);
    orgs.accept([]);
    expect(orgs.fetched()).toBe(true);
    expect(orgs.get()).toEqual({ list: [], active: null });
    orgs.include({ slug: "norte", name: "Norte" });
    expect(orgs.get().active).toBe("norte");
    orgs.accept([]);
    expect(orgs.get()).toEqual({ list: [{ slug: "norte", name: "Norte" }], active: "norte" });
    orgs.accept([{ slug: "norte", name: "Norte S.A." }]);
    expect(orgs.get().list).toEqual([{ slug: "norte", name: "Norte S.A." }]);
  });
});

describe("plan", () => {
  const answer = {
    product: "trama",
    tier: "STANDARD",
    source: "subscription",
    validUntil: "2027-01-01T00:00:00Z",
    limits: { members: 10, boards: null, connectionNodesPerBoard: 5, minRefreshSeconds: 30, sharedBoards: 20, invitedReaders: null },
    features: { platformConnection: true, teams: false, earlyAccess: true, saml: false },
  };

  it("reads tier, limits (null is unlimited) and features", () => {
    const plan = parsePlan(answer)!;
    expect(plan.tier).toBe("STANDARD");
    expect(tierLabel(plan)).toBe("Standard");
    expect(limitOf(plan, "members")).toBe(10);
    expect(limitOf(plan, "boards")).toBeNull();
    expect(hasFeature(plan, "earlyAccess")).toBe(true);
    expect(hasFeature(plan, "saml")).toBe(false);
  });

  it("refuses an unknown tier and tolerates missing or malformed fields", () => {
    expect(parsePlan({ ...answer, tier: "GOLD" })).toBeNull();
    expect(parsePlan(null)).toBeNull();
    const thin = parsePlan({ tier: "FREE", limits: { boards: "3", members: -1 } })!;
    expect(thin.limits.boards).toBeNull();
    expect(thin.limits.members).toBeNull();
    expect(thin.features.teams).toBe(false);
    expect(limitOf(null, "boards")).toBeNull();
    expect(tierLabel(null)).toBeNull();
  });

  it("reads the active organisation's plan; 404 and network failures are an unknown plan", async () => {
    const ok = fakeApi(() => json(answer));
    expect((await readPlan(ok.client, "norte"))?.tier).toBe("STANDARD");
    expect(ok.calls[0].url).toBe(`${API}/api/v1/orgs/norte/products/trama/plan`);
    expect(await readPlan(fakeApi(() => json({}, 404)).client, "norte")).toBeNull();
    expect(await readPlan(fakeApi(() => Promise.reject(new TypeError("offline"))).client, "norte")).toBeNull();
    expect(await readPlan(fakeApi(() => json({}, 200), []).client, "norte")).toBeNull();
  });
});

describe("usage", () => {
  const SECRET = ["Ventas Confidenciales", "SELECT secreto FROM clientes", "conexion-privada", "db.interna.example.com", "Nota con texto privado", "Fila de datos privada"];

  function board(opts: { archived?: boolean } = {}): BoardDoc {
    const b = emptyBoard(SECRET[0]);
    b.queries.q1 = { connectionId: SECRET[2], kind: "SQL", statement: SECRET[1], parameters: [{ name: "host", type: "string", value: SECRET[3] }], refresh: { everySeconds: 45 }, title: SECRET[0] };
    b.queries.q2 = { connectionId: SECRET[2], kind: "HTTP_GET", path: "/rows", parameters: [], refresh: { everySeconds: 15 } };
    b.nodes.n1 = { id: "n1", kind: "query", queryId: "q1", x: 0, y: 0, w: 1, h: 1, z: 0, spec: { title: SECRET[0] } };
    b.nodes.n2 = { id: "n2", kind: "query", queryId: "q2", x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.v1 = { id: "v1", kind: "live", view: { kind: "table", spec: { title: SECRET[5] } }, x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.v2 = { id: "v2", kind: "live", view: { kind: SECRET[2], spec: {} }, x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.t1 = { id: "t1", kind: "note", x: 0, y: 0, w: 1, h: 1, z: 0, spec: { text: SECRET[4] } };
    if (opts.archived) b.archivedAt = "2026-01-01T00:00:00Z";
    return b;
  }

  const kinds = ["table", "map"];
  const extras = { sharedBoards: 2, sessionsWithAgent: 3 };

  it("counts the boards with exactly the agreed keys", () => {
    const empty = emptyBoard("Vacía");
    const counters = usageCounters([board(), board({ archived: true }), empty], extras, kinds);
    expect(counters).toEqual({
      boards: 2,
      boardsWithQueries: 1,
      maxConnectionNodesPerBoard: 2,
      connectionNodes: 2,
      viewNodes: 2,
      noteNodes: 1,
      sharedBoards: 2,
      minRefreshSeconds: 15,
      sessionsWithAgent: 3,
      "views.table": 1,
      "views.map": 0,
    });
    expect(Object.values(counters).every((n) => Number.isInteger(n))).toBe(true);
  });

  it("sends nothing but counts: no title, query, connection, host or row text", async () => {
    resetStart();
    const store = memory();
    const { client, calls } = fakeApi(() => json({}, 202));
    expect(await reportUsage({ store, client, organization: "norte", user: "u-1", appVersion: "1.2.3", platform: "macos", now: Date.UTC(2026, 11, 1), collect: async () => ({ boards: [board()], extras, viewKinds: kinds }) })).toBe(true);
    expect(calls[0].url).toBe(`${API}/api/v1/orgs/norte/products/trama/usage`);
    const sent = String(calls[0].init.body);
    for (const s of SECRET) expect(sent).not.toContain(s);
    const payload = JSON.parse(sent) as UsagePayload;
    expect(Object.keys(payload).sort()).toEqual(["appVersion", "at", "counters", "installation", "platform"]);
    expect(payload).toMatchObject({ appVersion: "1.2.3", platform: "macos", at: "2026-12-01T00:00:00.000Z", installation: installationId(store) });
  });

  it("sends once per start and once a day per installation and person", async () => {
    resetStart();
    const store = memory();
    const { client, calls } = fakeApi(() => json({}, 202));
    const input = (now: number, user = "u-1") => ({ store, client, organization: "norte", user, appVersion: "1", platform: "linux" as const, now, collect: async () => ({ boards: [], extras, viewKinds: kinds }) });
    expect(await reportUsage(input(0 + DAY_MS))).toBe(true);
    expect(await reportUsage(input(2 * DAY_MS))).toBe(false);
    resetStart();
    expect(await reportUsage(input(1.5 * DAY_MS))).toBe(false);
    resetStart();
    expect(await reportUsage(input(1.5 * DAY_MS, "u-2"))).toBe(true);
    resetStart();
    expect(await reportUsage(input(2 * DAY_MS))).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("sends nothing when the switch is off, and fails silently", async () => {
    resetStart();
    const store = memory();
    expect(usageEnabled(store)).toBe(true);
    setUsageEnabled(store, false);
    const collect = vi.fn(async () => ({ boards: [], extras, viewKinds: kinds }));
    const { client, calls } = fakeApi(() => json({}, 202));
    expect(await reportUsage({ store, client, organization: "norte", user: "u", appVersion: "1", platform: "linux", collect })).toBe(false);
    expect(calls).toHaveLength(0);
    expect(collect).not.toHaveBeenCalled();
    setUsageEnabled(store, true);
    const failing = fakeApi(() => Promise.reject(new TypeError("offline")));
    await expect(reportUsage({ store, client: failing.client, organization: "norte", user: "u", appVersion: "1", platform: "linux", collect })).resolves.toBe(false);
  });

  it("keeps one installation id and names the platform", () => {
    const store = memory();
    expect(installationId(store, () => "i-1")).toBe("i-1");
    expect(installationId(store, () => "i-2")).toBe("i-1");
    expect(platformOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macos");
    expect(platformOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(platformOf("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });
});
