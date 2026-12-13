import { describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { Organizations, type KeyValue } from "../sharing/organizations";
import { platformClient, type Fetcher } from "./client";
import { createErrorMessage, createOrganization, listOrganizations, nameProblem, slugFromName, slugProblem, SLUG } from "./organization";
import { appVersionOf, MAX_BODY_BYTES } from "./usage";
import { hasFeature, limitOf, parsePlan, planName, readPlan } from "./plan";
import { DAY_MS, installationId, NO_PREP_USAGE, platformOf, reportUsage, resetStart, setUsageEnabled, usageCounters, usageEnabled, type UsagePayload } from "./usage";
import { collectUsage } from "./collect";
import { prepNode } from "../board/prep";
import type { Sharing } from "../sharing/session";

const API = "https://api.example.com";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function memory(): KeyValue & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (k) => map.get(k) ?? null, set: (k, v) => void map.set(k, v) };
}

function fakeApi(reply: (url: string, init: RequestInit) => Response | Promise<Response>, tokens = ["T-1"]) {
  const calls: { url: string; init: RequestInit }[] = [];
  let i = 0;
  const auth = { token: () => tokens[i] ?? null, refresh: vi.fn(async () => ++i < tokens.length), unverified: vi.fn() };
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

  it("reports the platform's unconfirmed e-mail answers and nothing else", async () => {
    for (const code of ["email_not_verified", "email_unverified"]) {
      const { client, auth } = fakeApi(() => json({ error: "Email not verified", code }, 403));
      expect((await client.send("GET", "/api/v1/me/scopes")).status).toBe(403);
      expect(auth.unverified).toHaveBeenCalledOnce();
    }
    const other = fakeApi(() => json({ error: "Forbidden", code: "user_token_required" }, 403));
    await other.client.send("GET", "/x");
    expect(other.auth.unverified).not.toHaveBeenCalled();
  });

  it("reports a 401 on the renewed token without retrying again", async () => {
    const { client, calls, auth } = fakeApi(() => json({}, 401), ["T-1", "T-2"]);
    expect((await client.send("GET", "/x")).status).toBe(401);
    expect(calls).toHaveLength(2);
    expect(auth.refresh).toHaveBeenCalledTimes(2);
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
    expect(slugProblem("admin")).toMatch(/reservado/);
    expect(slugProblem("trama")).toMatch(/reservado/);
    for (const s of ["abc", "a-b", "9z9", "a".repeat(100)]) expect(SLUG.test(s) && slugProblem(s) === null).toBe(true);
    expect(nameProblem("  ")).toMatch(/Escribe/);
    expect(nameProblem("Norte")).toBeNull();
    expect(nameProblem("x".repeat(255))).toBeNull();
    expect(nameProblem("x".repeat(256))).toMatch(/255/);
  });

  it("maps each of the platform's codes to one Spanish message, and unknown codes by status", () => {
    expect(createErrorMessage(400, "slug_invalid")).toMatch(/no se puede usar/);
    expect(createErrorMessage(400, "slug_reserved")).toMatch(/reservado/);
    expect(createErrorMessage(400, "name_invalid")).toMatch(/hasta 255/);
    expect(createErrorMessage(409, "slug_taken")).toMatch(/ya está en uso\. Prueba/);
    expect(createErrorMessage(409, "self_service_organization_exists")).toMatch(/Ya creaste una organización/);
    expect(createErrorMessage(401, null)).toBe("No pudimos conectar tu cuenta con ModularIoT. Intenta de nuevo en unos minutos.");
    expect(createErrorMessage(403, "email_unverified")).toMatch(/Confirma tu correo desde el mensaje que te enviamos/);
    expect(createErrorMessage(403, "user_token_required")).toMatch(/Inicia sesión con tu cuenta/);
    expect(createErrorMessage(403, "user_disabled")).toMatch(/desactivado/);
    expect(createErrorMessage(429, "rate_limited")).toMatch(/Espera un momento/);
    expect(createErrorMessage(409, "something_new")).toMatch(/en uso, o ya tienes/);
    expect(createErrorMessage(400, null)).toMatch(/Revisa el nombre/);
    expect(createErrorMessage(500, "slug_taken")).toMatch(/No se pudo crear/);
  });

  it("posts slug and name and returns the new organisation", async () => {
    const { client, calls } = fakeApi(() => json({ organizationId: "o-1", slug: "norte", displayName: "Norte", taxId: null, role: "OWNER", isParent: true, effectiveTaxIds: [], modules: [] }, 201));
    expect(await createOrganization(client, { slug: "norte", name: " Norte " })).toEqual({ slug: "norte", name: "Norte" });
    expect(calls[0].url).toBe(`${API}/api/v1/me/organizations`);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ slug: "norte", name: "Norte" });
  });

  it("throws the mapped message, reading the code from the body", async () => {
    const taken = fakeApi(() => json({ error: "Slug already in use: norte", code: "slug_taken" }, 409));
    await expect(createOrganization(taken.client, { slug: "norte", name: "Norte" })).rejects.toThrow(/ya está en uso\. Prueba/);
    const unverified = fakeApi(() => json({ error: "The email is not verified", code: "email_unverified" }, 403));
    await expect(createOrganization(unverified.client, { slug: "norte", name: "Norte" })).rejects.toThrow(/Confirma tu correo/);
    expect(unverified.auth.unverified).toHaveBeenCalledOnce();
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
  const answer = JSON.parse(`{"product":"trama","status":"TRIAL","offer":{"code":"PRO","name":"Pro"},"limits":{"members":1,"sharedBoards":20,"invitedReaders":50,"minRefreshSeconds":10},"features":{"platformConnection":true,"teams":false,"earlyAccess":false,"saml":false,"emailSupport":true,"prioritySupport":false,"invoice":false},"validUntil":"2026-12-15T12:00:00Z","trialEndsAt":"2026-12-15T12:00:00Z","introUntil":null,"introPrice":null,"source":"TRIAL"}`) as Record<string, unknown>;
  const enterprise = { product: "trama", status: "ACTIVE", offer: { code: "ENTERPRISE", name: "Enterprise" }, source: "MANUAL", validUntil: "2027-01-31T00:00:00Z", limits: { members: null, sharedBoards: null, invitedReaders: null, minRefreshSeconds: null }, features: { platformConnection: true, teams: true, earlyAccess: true, saml: true } };

  it("reads the platform's trial answer", () => {
    expect(parsePlan(answer)).toEqual({
      product: "trama",
      status: "TRIAL",
      offer: { code: "PRO", name: "Pro" },
      limits: { members: 1, sharedBoards: 20, invitedReaders: 50, minRefreshSeconds: 10 },
      features: { platformConnection: true, teams: false, earlyAccess: false, saml: false, emailSupport: true, prioritySupport: false, invoice: false },
      validUntil: "2026-12-15T12:00:00Z",
      trialEndsAt: "2026-12-15T12:00:00Z",
      introUntil: null,
      introPrice: null,
      source: "TRIAL",
    });
    expect(planName(parsePlan(answer))).toBe("Pro");
  });

  it("reads null limits as unlimited", () => {
    const plan = parsePlan(enterprise)!;
    expect(planName(plan)).toBe("Enterprise");
    expect(limitOf(plan, "minRefreshSeconds")).toBeNull();
    expect(hasFeature(plan, "saml")).toBe(true);
    expect(limitOf(parsePlan(answer), "sharedBoards")).toBe(20);
  });

  it("refuses an unknown status and tolerates missing or malformed fields", () => {
    expect(parsePlan({ ...answer, status: "GOLD" })).toBeNull();
    expect(parsePlan(null)).toBeNull();
    const thin = parsePlan({ status: "ACTIVE", offer: { code: "STARTER" }, limits: { sharedBoards: "3", members: -1 }, features: {} })!;
    expect(thin.offer).toEqual({ code: "STARTER", name: "STARTER" });
    expect(thin.limits?.sharedBoards).toBeNull();
    expect(thin.limits?.members).toBeNull();
    expect(thin.features?.teams).toBe(false);
    expect(limitOf(null, "sharedBoards")).toBeNull();
    expect(planName(null)).toBeNull();
  });

  it("reads the active organisation's plan; 404 and network failures are an unknown plan", async () => {
    const ok = fakeApi(() => json(answer));
    expect((await readPlan(ok.client, "norte"))?.status).toBe("TRIAL");
    expect(ok.calls[0].url).toBe(`${API}/api/v1/orgs/norte/products/trama/plan`);
    expect(await readPlan(fakeApi(() => json({}, 404)).client, "norte")).toBeNull();
    expect(await readPlan(fakeApi(() => Promise.reject(new TypeError("offline"))).client, "norte")).toBeNull();
    expect(await readPlan(fakeApi(() => json({}, 200), []).client, "norte")).toBeNull();
  });
});

describe("usage", () => {
  const SECRET = ["Ventas Confidenciales", "SELECT secreto FROM clientes", "conexion-privada", "db.interna.example.com", "Nota con texto privado", "Fila de datos privada"];

  function board(opts: { archived?: boolean; prep?: boolean } = {}): BoardDoc {
    const b = emptyBoard(SECRET[0]);
    b.queries.q1 = { connectionId: SECRET[2], kind: "SQL", statement: SECRET[1], parameters: [{ name: "host", type: "string", value: SECRET[3] }], refresh: { everySeconds: 45 }, title: SECRET[0] };
    b.queries.q2 = { connectionId: SECRET[2], kind: "HTTP_GET", path: "/rows", parameters: [], refresh: { everySeconds: 15 } };
    b.nodes.n1 = { id: "n1", kind: "query", queryId: "q1", x: 0, y: 0, w: 1, h: 1, z: 0, spec: { title: SECRET[0] } };
    b.nodes.n2 = { id: "n2", kind: "query", queryId: "q2", x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.v1 = { id: "v1", kind: "live", view: { kind: "table", spec: { title: SECRET[5] } }, x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.v2 = { id: "v2", kind: "live", view: { kind: SECRET[2], spec: {} }, x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
    b.nodes.t1 = { id: "t1", kind: "note", x: 0, y: 0, w: 1, h: 1, z: 0, spec: { text: SECRET[4] } };
    if (opts.prep) {
      b.queries.q3 = { connectionId: "proyecto", kind: "SQL", statement: "select * from viajes", parameters: [], refresh: { everySeconds: 60 } };
      b.nodes.n3 = { id: "n3", kind: "query", queryId: "q3", x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
      b.nodes.s1 = prepNode("source", { name: "viajes_tms", title: SECRET[0], origin: { type: "file" } }, 0, 0, 1);
      b.nodes.s1.id = "s1";
      b.nodes.p1 = prepNode("step", { name: "viajes_limpios", title: "Limpiar", technique: "clean", says: SECRET[4], language: "sql", code: SECRET[1] }, 0, 0, 2);
      b.nodes.p1.id = "p1";
      b.nodes.p2 = prepNode("step", { name: "viajes_unidos", title: "Unir", technique: "join", says: "", language: "sql", code: "select 1" }, 0, 0, 3);
      b.nodes.p2.id = "p2";
      b.nodes.t2 = prepNode("table", { name: "viajes", description: SECRET[5] }, 0, 0, 4);
      b.nodes.t2.id = "t2";
    }
    if (opts.archived) b.archivedAt = "2026-01-01T00:00:00Z";
    return b;
  }

  const kinds = ["table", "map"];
  const extras = { sharedBoards: 2, sessionsWithAgent: 3, prep: NO_PREP_USAGE };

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
      prepSources: 0,
      prepSteps: 0,
      prepTables: 0,
      boardsReadingProject: 0,
      prepRuns: 0,
      prepRunSeconds: 0,
      prepRowsRead: 0,
      prepReadMb: 0,
      prepStoredMb: 0,
      "views.table": 1,
      "views.map": 0,
    });
    expect(Object.values(counters).every((n) => Number.isInteger(n))).toBe(true);
  });

  it("counts prep nodes and boards reading the project on boards that are not archived, and the day's runs", () => {
    const runs = { runs: 3, seconds: 41.7, rowsRead: 18_486, bytesRead: 824_690, bytesStored: 5e12 };
    const c = usageCounters([board({ prep: true }), board({ prep: true, archived: true }), board()], { ...extras, prep: runs }, kinds);
    expect(c).toMatchObject({ prepSources: 1, prepSteps: 2, prepTables: 1, boardsReadingProject: 1, prepRuns: 3, prepRunSeconds: 41, prepRowsRead: 18_486, prepReadMb: 1, prepStoredMb: 5_000_000 });
    expect(usageCounters([], { ...extras, prep: { ...runs, bytesRead: 1_000_000, bytesStored: 1_000_001 } }, kinds)).toMatchObject({ prepReadMb: 1, prepStoredMb: 2 });
    expect(c.boardsWithQueries).toBe(2);
    expect(Object.values(c).every((n) => Number.isInteger(n) && n >= 0)).toBe(true);
  });

  it("reports without the day's runs when the command fails", async () => {
    const sharing = { api: null, get: () => ({ status: "idle" }) } as unknown as Sharing;
    const ok = await collectUsage([], sharing, async () => ({ runs: 2, seconds: 5, rowsRead: 10, bytesRead: 20, bytesStored: 30 }), null);
    expect(ok.extras.prep).toEqual({ runs: 2, seconds: 5, rowsRead: 10, bytesRead: 20, bytesStored: 30 });
    const failed = await collectUsage([], sharing, () => Promise.reject(new Error("unknown command prep_usage")), null);
    expect(failed.extras.prep).toEqual(NO_PREP_USAGE);
    expect(usageCounters(failed.boards, failed.extras, kinds).prepRuns).toBe(0);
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

  it("keeps one installation id in the platform's format and names the platform", () => {
    const store = memory();
    expect(installationId(store)).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(installationId(store, () => "otro-id-1")).toBe(installationId(store));
    const old = memory();
    old.set("trama:installation", "no válido");
    expect(installationId(old, () => "nuevo-id-1")).toBe("nuevo-id-1");
    expect(platformOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macos");
    expect(platformOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(platformOf("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });

  it("keeps every field inside the platform's formats and limits", async () => {
    resetStart();
    const store = memory();
    const { client, calls } = fakeApi(() => new Response(null, { status: 204 }));
    const many = Array.from({ length: 40 }, (_, i) => `kind${i}`);
    const kinds = ["table", "9bad", "con espacio", "x".repeat(33), ...many];
    const huge = { sharedBoards: 5e12, sessionsWithAgent: -3, prep: { ...NO_PREP_USAGE, seconds: Number.NaN } };
    expect(await reportUsage({ store, client, organization: "norte", user: "u", appVersion: "0.2.0-beta.1+build.7 (dev)", platform: "windows", collect: async () => ({ boards: [board()], extras: huge, viewKinds: kinds }) })).toBe(true);
    const sent = String(calls[0].init.body);
    expect(new TextEncoder().encode(sent).length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    const p = JSON.parse(sent) as UsagePayload;
    expect(p.installation).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(p.appVersion).toMatch(/^[A-Za-z0-9.+-]{1,32}$/);
    expect(p.platform).toMatch(/^[A-Za-z0-9._-]{1,32}$/);
    expect(p.at).toMatch(/^[0-9T:.+Z-]{10,40}$/);
    expect(Number.isNaN(Date.parse(p.at))).toBe(false);
    const views = Object.keys(p.counters).filter((k) => k.startsWith("views."));
    expect(views).toHaveLength(32);
    for (const k of views) expect(k.slice(6)).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);
    for (const n of Object.values(p.counters)) expect(Number.isInteger(n) && n >= 0 && n <= 1_000_000_000).toBe(true);
    expect(p.counters.sharedBoards).toBe(1_000_000_000);
    expect(p.counters.sessionsWithAgent).toBe(0);
  });

  it("sends the app version with build metadata", () => {
    expect(appVersionOf("1.4.0+20261201.abc")).toBe("1.4.0+20261201.abc");
    expect(appVersionOf("1.4.0 dev")).toBe("1.4.0-dev");
    expect(appVersionOf("")).toBe("0");
    expect(appVersionOf("9".repeat(40))).toHaveLength(32);
  });

  it("drops a refusal silently and tries again on a later start", async () => {
    resetStart();
    const store = memory();
    for (const status of [400, 403, 429]) {
      resetStart();
      const { client } = fakeApi(() => json({ error: "x", code: "field_invalid" }, status));
      await expect(reportUsage({ store, client, organization: "norte", user: "u", appVersion: "1", platform: "linux", collect: async () => ({ boards: [], extras, viewKinds: kinds }) })).resolves.toBe(false);
    }
    resetStart();
    const ok = fakeApi(() => new Response(null, { status: 204 }));
    expect(await reportUsage({ store, client: ok.client, organization: "norte", user: "u", appVersion: "1", platform: "linux", collect: async () => ({ boards: [], extras, viewKinds: kinds }) })).toBe(true);
  });
});
