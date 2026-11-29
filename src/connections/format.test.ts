import { describe, expect, it } from "vitest";
import type { Connection, Credential } from "../dashboard/server";
import { ago, connectionMatches, credentialMatches, eventLine, poolLine, problemText, testLine } from "./format";

const conn = (over: Partial<Connection>): Connection => ({
  id: "c",
  name: "Ventas",
  type: "POSTGRESQL",
  isActive: true,
  target: "db.example.com:5432/ventas",
  settings: { host: "db.example.com", port: 5432, database: "ventas" },
  updatedAt: "",
  credential: { ref: "r", name: "Lector", kind: "USERNAME_PASSWORD", updatedAt: "" },
  status: "active",
  health: { state: "active", useCount: 0 },
  origin: "local",
  ...over,
});

describe("search", () => {
  it("matches name, type, host and credential, ignoring accents and case", () => {
    expect(connectionMatches(conn({}), "postgresql")).toBe(true);
    expect(connectionMatches(conn({}), "DB.EXAMPLE")).toBe(true);
    expect(connectionMatches(conn({}), "lector ventas")).toBe(true);
    expect(connectionMatches(conn({ name: "Logística" }), "logistica")).toBe(true);
    expect(connectionMatches(conn({}), "mysql")).toBe(false);
    const cred: Credential = { ref: "r", name: "Lector", kind: "BEARER", updatedAt: "", status: "active", usedBy: [{ id: "c", name: "Flota" }], origin: "local" };
    expect(credentialMatches(cred, "flota")).toBe(true);
    expect(credentialMatches(cred, "bearer")).toBe(true);
  });
});

describe("text", () => {
  it("says how long ago", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(ago("2026-11-28T11:55:00Z", now)).toBe("hace 5 min");
    expect(ago("2026-11-28T11:59:40Z", now)).toBe("ahora");
    expect(ago("2026-11-27T12:00:00Z", now)).toBe("ayer");
    expect(ago(undefined, now)).toBe("nunca");
  });

  it("names test outcomes and events by stage", () => {
    const base = { testable: true, testedAt: "", message: "" };
    expect(testLine({ ...base, success: true, status: 200 })).toBe("Respondió 200");
    expect(testLine({ ...base, success: false, status: 401, stage: "auth" })).toBe("Rechazó la credencial (401)");
    expect(testLine({ ...base, success: false, stage: "dns" })).toBe("El nombre del servidor no existe");
    expect(eventLine({ at: "", event: "run", by: "x", ok: true, operation: "Viajes" })).toBe("Consulta «Viajes»");
    expect(eventLine({ at: "", event: "test", by: "x", ok: false, stage: "tcp" })).toBe("Prueba: no se pudo llegar al servidor");
    const text = problemText({ at: "t", stage: "auth", message: "m", code: "28P01", detail: "password authentication failed" }, "Ventas");
    expect(text).toContain("Código: 28P01");
    expect(text).toContain("Etapa: Autenticación");
  });
});

describe("poolLine", () => {
  const base = { settings: { poolMaxConnections: 4, poolIdleSeconds: 60 } } as unknown as Connection;
  it("says what is open, idle and waiting", () => {
    expect(poolLine(base)).toBe("ninguna abierta · máximo 4 · se cierran tras 60 s sin uso");
    expect(poolLine({ ...base, pool: { inUse: 2, idle: 1, max: 4, waiting: 3 } })).toBe("2 en uso · 1 inactiva · máximo 4 · 3 en espera");
    expect(poolLine({ ...base, pool: { inUse: 0, idle: 2, max: 4, waiting: 0 } })).toBe("0 en uso · 2 inactivas · máximo 4");
  });
});
