import { describe, expect, it } from "vitest";
import type { BoardDoc } from "../board/document";
import type { Connection } from "../dashboard/server";
import { connectionLine, firstProblem, privateHost, publishedLine, publishLine, publishPlan, runnerNames, withoutPrep } from "./plan";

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
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "db.example.com" } }), conn("my", "MYSQL", { settings: { host: "db.example.com" } }), conn("lite", "SQLITE", { settings: { path: "/tmp/x.db" } })];
    expect(publishLine(publishPlan(board({ q1: { connectionId: "pg" } }), local))).toBe("Se publica con la conexión «Conexión pg»");
    expect(publishLine(publishPlan(board({ q1: { connectionId: "pg" }, q2: { connectionId: "my" } }), local))).toBe("Se publica con 2 conexiones");
    expect(publishLine(publishPlan(board({ q1: { connectionId: "pg" }, q2: { connectionId: "lite" } }), local))).toBe("Se publica con la conexión «Conexión pg» y los datos que leyó este equipo");
    expect(publishLine(publishPlan(board({ q1: { connectionId: "lite" } }), local))).toBe("Se publica con los datos que leyó este equipo");
    expect(publishLine(publishPlan(board({}), local))).toBe("Se publica sin conexiones");
  });

  it("keeps on this computer what the server cannot run, and still publishes", () => {
    const local = [
      conn("lite", "SQLITE", { settings: { path: "/tmp/x.db" } }),
      conn("ca", "POSTGRESQL", { settings: { host: "db.example.com", caCert: "/etc/ca.pem" } }),
      conn("lan", "POSTGRESQL", { settings: { host: "192.168.1.20" } }),
      conn("rest", "POSTGREST", { target: "http://localhost:3000" }),
      conn("nocred", "POSTGRESQL", { settings: { host: "db.example.com" }, status: "missing_credential", credential: null }),
      conn("bq", "BIGQUERY", { target: "acme.sales" }),
    ];
    const plan = publishPlan(board(Object.fromEntries(local.map((c) => [`q_${c.id}`, { connectionId: c.id }]))), local);
    expect(plan.ready).toBe(true);
    expect(firstProblem(plan)).toBeNull();
    expect(plan.connections.filter((c) => c.server).map((c) => c.id)).toEqual(["bq"]);
    expect(plan.connectionIds).toEqual(["bq"]);
    expect(plan.credentialRefs).toEqual(["cred-bq"]);
    expect(connectionLine(plan.connections.find((c) => c.id === "lite")!)).toBe("Datos leídos en este equipo; se actualizan mientras Trama está abierta");
  });

  it("names the runner that runs a connection's queries", () => {
    const local = [conn("lite", "SQLITE", { settings: { path: "/tmp/x.db" } }), conn("lan", "POSTGRESQL", { settings: { host: "192.168.1.20" } }), conn("bq", "BIGQUERY", { target: "acme.sales" })];
    const doc = board({ q_lite: { connectionId: "lite" }, q_lan: { connectionId: "lan" }, q_bq: { connectionId: "bq" } });
    const runners = runnerNames({ runnerQueries: [{ query: "q_lan", runner: "R", runnerName: "Bodega" }, { query: "q_gone", runner: "R", runnerName: "Bodega" }] }, doc);
    expect([...runners]).toEqual([["lan", "Bodega"]]);
    const plan = publishPlan(doc, local);
    expect(Object.fromEntries(plan.connections.map((c) => [c.id, connectionLine(c, runners.get(c.id))]))).toEqual({
      lite: "Datos leídos en este equipo; se actualizan mientras Trama está abierta",
      lan: "Las actualiza el nodo «Bodega»",
      bq: "Credencial «Credencial bq» · usuario y contraseña",
    });
    expect(connectionLine(plan.connections.find((c) => c.id === "bq")!, "Bodega")).toBe("Credencial «Credencial bq» · usuario y contraseña");
  });

  it("says who updates the data of a published board", () => {
    const local = [conn("lan", "POSTGRESQL", { settings: { host: "192.168.1.20" } }), conn("bq", "BIGQUERY", { target: "acme.sales" })];
    const line = (queries: Record<string, { connectionId: string }>, runners: [string, string][] = []) => publishedLine(publishPlan(board(queries), local), new Map(runners));
    expect(line({ q: { connectionId: "lan" } }, [["lan", "Bodega"]])).toBe("El nodo «Bodega» actualiza los datos");
    expect(line({ q: { connectionId: "lan" } })).toBe("Los datos se actualizan mientras Trama está abierta en este equipo");
    expect(line({ q: { connectionId: "bq" } })).toBe("El servidor actualiza los datos");
    expect(line({ q1: { connectionId: "lan" }, q2: { connectionId: "bq" } }, [["lan", "Bodega"]])).toBe("Los datos se actualizan desde varios lugares");
    expect(line({})).toBeNull();
  });

  it("sends the rows of a query on the project data, like a file on this computer", () => {
    const local = [conn("proyecto", "PROJECT", { credential: null, name: "Datos del proyecto" }), conn("bq", "BIGQUERY", { target: "acme.sales" })];
    const plan = publishPlan(board({ q1: { connectionId: "proyecto", statement: "select * from viajes" }, q2: { connectionId: "bq" } }), local);
    expect(plan.connectionIds).toEqual(["bq"]);
    expect(plan.connections.find((c) => c.id === "proyecto")?.server).toBe(false);
    expect(publishLine(plan)).toBe("Se publica con la conexión «Conexión bq» y los datos que leyó este equipo");
  });

  it("leaves the data preparation and its edges out of the published board", () => {
    const doc = board({ q1: { connectionId: "proyecto" } });
    doc.nodes.n_src = { id: "n_src", kind: "source", x: 0, y: 0, w: 280, h: 120, z: 4, spec: { name: "viajes_tms", title: "Viajes", origin: { type: "file" } } };
    doc.nodes.n_tab = { id: "n_tab", kind: "table", x: 0, y: 0, w: 280, h: 120, z: 5, spec: { name: "viajes", description: "" } };
    doc.edges = { e1: { id: "e1", from: "n_src", to: "n_tab" }, e2: { id: "e2", from: "n_tab", to: "n_q1" }, e3: { id: "e3", from: "n_q1", to: "n_q1" } };
    const out = withoutPrep(doc);
    expect(Object.keys(out.nodes)).toEqual(["n_q1"]);
    expect(Object.keys(out.edges)).toEqual(["e3"]);
    expect(Object.keys(doc.nodes)).toHaveLength(3);
  });

  it("follows the networks the server allows", () => {
    const local = [conn("pg", "POSTGRESQL", { settings: { host: "127.0.0.1" } })];
    const doc = board({ q1: { connectionId: "pg" } });
    expect(publishPlan(doc, local).connectionIds).toEqual([]);
    expect(publishPlan(doc, local, ["127.0.0.0/8"]).connectionIds).toEqual(["pg"]);
  });

  it("reports board problems; a connection missing here keeps its rows", () => {
    const plan = publishPlan(board({ q1: { connectionId: "gone" }, q2: { connectionId: "x", statement: "  " }, q3: { connectionId: "x", legacy: true } }), []);
    expect(plan.board).toHaveLength(2);
    expect(firstProblem(plan)).toEqual(plan.board[0]);
    expect(plan.connections).toMatchObject([{ id: "gone", server: false }]);
    expect(plan.ready).toBe(false);
  });
});

describe("privateHost", () => {
  it("knows loopback, private and link-local literals", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "169.254.1.1", "100.64.0.1", "::1", "[::1]", "fd00::1", "printer.local"]) expect(privateHost(h), h).toBe(true);
    for (const h of ["db.example.com", "8.8.8.8", "172.32.0.1"]) expect(privateHost(h), h).toBe(false);
  });
});
