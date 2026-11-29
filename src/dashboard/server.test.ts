import { describe, expect, it } from "vitest";
import { credentialFrom, testLine } from "../ui/Connections";
import { serviceAccountFromJson, simulatedServer } from "./server";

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
  it("needs every field of the kind", () => {
    expect(credentialFrom("API_KEY_HEADER", { header: "x-api-key" })).toBeNull();
    expect(credentialFrom("API_KEY_HEADER", { header: " x-api-key ", value: "k" })).toEqual({ kind: "API_KEY_HEADER", header: "x-api-key", value: "k" });
    expect(credentialFrom("NONE", {})).toEqual({ kind: "NONE" });
  });
});

describe("testLine", () => {
  it("names the outcome", () => {
    const base = { testable: true, testedAt: "", message: "" };
    expect(testLine({ ...base, success: true, status: 200 })).toBe("Respondió 200");
    expect(testLine({ ...base, success: false, status: 401 })).toBe("El destino rechazó la credencial (401)");
    expect(testLine({ ...base, success: false })).toBe("No se pudo llegar al destino");
  });
});

describe("simulatedServer", () => {
  it("keeps a new connection without a secret waiting for its credential", async () => {
    const server = simulatedServer();
    const c = await server.saveConnection({ name: "Flota", type: "POSTGREST", target: "https://d.example/rest/v1", credential: { mode: "keep" } });
    expect(c.status).toBe("missing_credential");
    const set = await server.saveConnection({ id: c.id, name: "Flota", type: "POSTGREST", target: c.target, credential: { mode: "set", value: { kind: "BEARER", token: "0123456789abcdef" } } });
    expect(set.status).toBe("ok");
    expect(set.credential).toMatchObject({ kind: "BEARER", preview: "…cdef" });
    expect(JSON.stringify(await server.listConnections())).not.toContain("0123456789abcdef");
  });
});
