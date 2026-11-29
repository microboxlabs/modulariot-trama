import { describe, expect, it } from "vitest";
import type { BoardDoc } from "../board/document";
import type { Connection } from "../dashboard/server";
import { firstProblem, privateHost, publishLine, publishPlan, withServerProblem } from "./plan";

const conn = (id: string, type: Connection["type"], extra: Partial<Connection> = {}): Connection => ({
  id, name: `Conexión ${id}`, type, isActive: true, target: "", updatedAt: "", status: "active", origin: "local",
  health: { state: "active", useCount: 0 },
  credential: { ref: `cred-${id}`, name: `Credencial ${id}`, kind: "USERNAME_PASSWORD", updatedAt: "" },
  ...extra,
});

function board(queries: Record<string, { connectionId: string; statement?: string; legacy?: boolean }>, map = false, image = false): BoardDoc {
  const nodes: BoardDoc["nodes"] = {};
  for (const id of Object.keys(queries)) nodes[`n_${id}`] = { id: `n_${id}`, kind: "query", queryId: id, x: 0, y: 0, w: 280, h: 56, z: 1, spec: {} };
  if (map) nodes.n_map = { id: "n_map", kind: "live", view: { kind: "map", spec: {} }, x: 0, y: 0, w: 300, h: 200, z: 2, spec: {} };
  if (image) nodes.n_note = { id: "n_note", kind: "note", x: 0, y: 0, w: 200, h: 100, z: 3, spec: { text: "![a](asset:0123456789abcdef0123456789abcdef.png)" } };
  return {
    format: "miot-board", version: 5, id: "b_1", title: "Planta", nodes, edges: {}, frames: {}, createdAt: "", updatedAt: "",
    queries: Object.fromEntries(Object.entries(queries).map(([id, q]) => [id, { connectionId: q.connectionId, kind: "SQL", statement: q.statement ?? "select 1", parameters: [], refresh: { everySeconds: 30 }, ...(q.legacy ? { legacy: { operationId: "x" } } : {}) }])),
  } as BoardDoc;
}

describe("publishPlan", () => {
  it("lists exactly the used connections and their credentials, and the images", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "db.example.com" } }), conn("other", "MYSQL", { settings: { host: "db.example.com" } })];
    const plan = publishPlan(board({ q1: { connectionId: "pg" }, q2: { connectionId: "pg" } }, false, true), local);
    expect(plan.connectionIds).toEqual(["pg"]);
    expect(plan.credentialRefs).toEqual(["cred-pg"]);
    expect(plan.connections[0].credential).toEqual({ ref: "cred-pg", name: "Credencial pg", kind: "USERNAME_PASSWORD" });
    expect(plan.images).toEqual(["0123456789abcdef0123456789abcdef.png"]);
    expect(plan.ready).toBe(true);
  });

  it("never sends the Mapbox connection, also for a map view", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "db.example.com" } }), conn("map", "MAPBOX", { credential: { ref: "cred-map", name: "Mapbox", kind: "API_KEY_QUERY", updatedAt: "" } })];
    const withMap = publishPlan(board({ q1: { connectionId: "pg" } }, true), local);
    expect(withMap.connectionIds).toEqual(["pg"]);
    expect(withMap.credentialRefs).toEqual(["cred-pg"]);
  });

  it("says in one line what goes with the publish", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "db.example.com" } }), conn("my", "MYSQL", { settings: { host: "db.example.com" } })];
    expect(publishLine(publishPlan(board({ q1: { connectionId: "pg" } }), local))).toBe("Se publica con la conexión «Conexión pg»");
    expect(publishLine(publishPlan(board({ q1: { connectionId: "pg" }, q2: { connectionId: "my" } }), local))).toBe("Se publica con 2 conexiones");
    expect(publishLine(publishPlan(board({}), local))).toBe("Se publica sin conexiones");
  });

  it("blocks SQLite, unsupported types, local certificates and private hosts, with a fix", () => {
    const local = [
      conn("lite", "SQLITE", { settings: { path: "/tmp/x.db" } }),
      conn("bq", "BIGQUERY"),
      conn("ca", "POSTGRESQL", { settings: { host: "db.example.com", caCert: "/etc/ca.pem" } }),
      conn("lan", "POSTGRESQL", { settings: { host: "192.168.1.20" } }),
      conn("rest", "POSTGREST", { target: "http://localhost:3000" }),
      conn("nocred", "POSTGRESQL", { settings: { host: "db.example.com" }, status: "missing_credential", credential: null }),
    ];
    const plan = publishPlan(board(Object.fromEntries(local.map((c) => [`q_${c.id}`, { connectionId: c.id }]))), local);
    expect(plan.ready).toBe(false);
    for (const c of plan.connections) {
      expect(c.problem?.reason, c.id).toBeTruthy();
      expect(c.problem?.fix, c.id).toBeTruthy();
    }
    expect(plan.connections.find((c) => c.id === "lite")?.problem?.reason).toContain("SQLite");
    expect(plan.connections.find((c) => c.id === "lan")?.problem?.reason).toContain("192.168.1.20");
    expect(firstProblem(plan)).toMatchObject({ connection: true });
  });

  it("follows the networks the server allows", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "127.0.0.1" } })];
    const doc = board({ q1: { connectionId: "pg" } });
    expect(publishPlan(doc, local).ready).toBe(false);
    expect(publishPlan(doc, local, ["127.0.0.0/8"]).ready).toBe(true);
  });

  it("reports board problems and missing connections", () => {
    const plan = publishPlan(board({ q1: { connectionId: "gone" }, q2: { connectionId: "x", statement: "  " }, q3: { connectionId: "x", legacy: true } }), []);
    expect(plan.board).toHaveLength(2);
    expect(firstProblem({ ...plan, connections: [] })).toMatchObject({ connection: false, reason: plan.board[0].reason });
    expect(plan.connections[0].problem?.reason).toContain("ya no existe");
    expect(plan.ready).toBe(false);
  });

  it("puts a server refusal on the connection it names", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "db.example.com" } })];
    const plan = withServerProblem(publishPlan(board({ q1: { connectionId: "pg" } }), local), { code: "host_unresolvable", message: "No se encontró db.example.com", details: { connectionId: "pg" } });
    expect(plan.ready).toBe(false);
    expect(plan.connections[0].problem).toEqual({ reason: "No se encontró db.example.com", fix: "Revisa el nombre del servidor en Ajustes › Conexiones." });
  });
});

describe("privateHost", () => {
  it("knows loopback, private and link-local literals", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.1.1", "100.64.0.1", "::1", "[::1]", "fd00::1", "printer.local"]) expect(privateHost(h), h).toBe(true);
    for (const h of ["db.example.com", "8.8.8.8", "172.32.0.1"]) expect(privateHost(h), h).toBe(false);
  });
});
