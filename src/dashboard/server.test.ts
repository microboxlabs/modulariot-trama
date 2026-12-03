import { describe, expect, it } from "vitest";
import { credentialFrom } from "../ui/connections/CredentialForm";
import { locationFrom } from "../ui/connections/ConnectionForm";
import { sendsPlaintext, typeOf } from "../connections/registry";
import { datasourceBody, serviceAccountFromJson } from "./server";
import { simulatedServer } from "./simulated";

describe("serviceAccountFromJson", () => {
  it("reads a Google key file", () => {
    const json = JSON.stringify({ type: "service_account", project_id: "p", client_email: "a@p.iam", private_key: "-----BEGIN-----" });
    expect(serviceAccountFromJson(json)).toEqual({ kind: "SERVICE_ACCOUNT", projectId: "p", clientEmail: "a@p.iam", privateKey: "-----BEGIN-----" });
  });

  it("refuses text that is not a key file", () => {
    expect(serviceAccountFromJson("{")).toBeNull();
    expect(serviceAccountFromJson('{"project_id":"p"}')).toBeNull();
  });
});

describe("credentialFrom", () => {
  it("needs every required field of the kind", () => {
    expect(credentialFrom("API_KEY_HEADER", { header: "x-api-key" })).toMatch("Clave");
    expect(credentialFrom("API_KEY_HEADER", { header: " x-api-key ", value: "k" })).toEqual({ kind: "API_KEY_HEADER", header: "x-api-key", value: "k" });
    expect(credentialFrom("NONE", {})).toEqual({ kind: "NONE" });
    expect(credentialFrom("OAUTH2_CLIENT_CREDENTIALS", { tokenUrl: "https://a.example/t", clientId: "c", clientSecret: "s" })).toEqual({
      kind: "OAUTH2_CLIENT_CREDENTIALS",
      tokenUrl: "https://a.example/t",
      clientId: "c",
      clientSecret: "s",
    });
  });

  it("lets an edit keep stored secrets", () => {
    expect(credentialFrom("USERNAME_PASSWORD", { username: "lector" }, true)).toEqual({ kind: "USERNAME_PASSWORD", username: "lector" });
    expect(credentialFrom("USERNAME_PASSWORD", { username: "lector" })).toMatch("Contraseña");
  });
});

describe("sendsPlaintext", () => {
  it("flags modes that can skip TLS on a host that is not this computer", () => {
    for (const tls of ["disable", "allow", "prefer", "disabled", "preferred"]) expect(sendsPlaintext({ host: "db.example.com", tls })).toBe(true);
    for (const tls of ["require", "required", "verify-ca", "verify-full", "verify-identity"]) expect(sendsPlaintext({ host: "db.example.com", tls })).toBe(false);
    for (const host of ["localhost", "127.0.0.1", "::1", "[::1]"]) expect(sendsPlaintext({ host, tls: "disable" })).toBe(false);
    expect(sendsPlaintext({ host: "", tls: "disable" })).toBe(false);
  });
});

describe("locationFrom", () => {
  it("builds settings for databases and a target for URLs", () => {
    expect(locationFrom(typeOf("POSTGRESQL"), { host: " db.example.com ", port: "5433", database: "v", tls: "verify-full", caCert: "/ca.pem" })).toEqual({
      settings: { host: "db.example.com", port: 5433, database: "v", tls: "verify-full", caCert: "/ca.pem" },
    });
    expect(locationFrom(typeOf("POSTGRESQL"), { host: "h", database: "v", tls: "require", caCert: "/ca.pem" })).toEqual({ settings: { host: "h", database: "v", tls: "require" } });
    expect(locationFrom(typeOf("POSTGRESQL"), { host: "h", port: "99999", database: "v" })).toMatch("puerto");
    expect(locationFrom(typeOf("MYSQL"), { host: "h", port: "3306" })).toEqual({ settings: { host: "h", port: 3306 } });
    expect(locationFrom(typeOf("POSTGREST"), { target: "https://d.example/rest" })).toEqual({ target: "https://d.example/rest" });
    expect(locationFrom(typeOf("BIGQUERY"), { target: "acme-project.sales", maxBytesBilledGb: "5" })).toEqual({ target: "acme-project.sales", settings: { maxBytesBilledGb: 5 } });
    expect(locationFrom(typeOf("BIGQUERY"), { target: "acme-project.sales", maxBytesBilledGb: "500" })).toMatch("va de 1 a 100");
    expect(datasourceBody({ name: "x", type: "SQLITE", settings: { path: "/a.db" }, credential: { mode: "none" } })).toEqual({ name: "x", type: "SQLITE", isActive: true, settings: { path: "/a.db" } });
  });
});

describe("simulatedServer", () => {
  it("keeps a new connection waiting for its credential, then links a shared one", async () => {
    const server = simulatedServer();
    const c = await server.saveConnection({ name: "Flota", type: "POSTGREST", target: "https://d.example/rest/v1", credential: { mode: "pending" } });
    expect(c.status).toBe("missing_credential");
    const cred = await server.saveCredential(undefined, { name: "Token", kind: "BEARER", token: "0123456789abcdef" });
    const set = await server.saveConnection({ id: c.id, name: "Flota", type: "POSTGREST", target: c.target, credential: { mode: "use", ref: cred.ref } });
    expect(set.status).toBe("untested");
    expect(set.credential).toMatchObject({ kind: "BEARER", preview: "…cdef", name: "Token" });
    expect(JSON.stringify(await server.listConnections())).not.toContain("0123456789abcdef");
    expect(JSON.stringify(await server.listCredentials())).not.toContain("0123456789abcdef");
    await expect(server.deleteCredential(cred.ref)).rejects.toThrow("Flota");
  });

  it("starts with local and remote fixtures", async () => {
    const server = simulatedServer({ fixtures: true });
    const list = await server.listConnections();
    expect(new Set(list.map((c) => c.origin))).toEqual(new Set(["local", "remote"]));
    expect(list.map((c) => c.status)).toEqual(expect.arrayContaining(["active", "failing", "missing_credential"]));
  });
});

describe("simulated operations", () => {
  it("saves, lists and runs HTTP and SQL operations", async () => {
    const server = simulatedServer();
    const c = await server.saveConnection({ name: "Flota", type: "POSTGREST", target: "https://d.example/rest/v1", credential: { mode: "none" } });
    const op = await server.saveOperation(c.id, "viajes", { name: "Viajes", kind: "HTTP_GET", path: "/rpc/viajes", parameters: [{ name: "dia", type: "string", required: true }] });
    expect(op.path).toBe("rpc/viajes");
    expect(await server.listOperations(c.id)).toHaveLength(1);
    await expect(server.runOperation(c.id, "viajes", {})).rejects.toThrow("required");
    const run = await server.runOperation(c.id, "viajes", { dia: "2026-01-01" }, 2);
    expect(run).toMatchObject({ rowCount: 3, truncated: true });
    expect(run.columns).toContain("dia");
    await expect(server.saveOperation(c.id, undefined, { name: "x", kind: "HTTP_GET", path: "../x" })).rejects.toThrow();
    await expect(server.saveOperation(c.id, undefined, { name: "x", kind: "SQL", statement: "select 1" })).rejects.toThrow();
    const db = await server.saveConnection({ name: "Local", type: "SQLITE", settings: { path: "/tmp/a.db" }, credential: { mode: "none" } });
    expect(db.target).toBe("/tmp/a.db");
    await server.saveOperation(db.id, "q", { name: "q", kind: "SQL", statement: "select 1" });
    expect((await server.runOperation(db.id, "q", {})).rowCount).toBe(3);
  });
});
