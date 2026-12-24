import { describe, expect, it } from "vitest";
import type { Connection, CredentialSummary, DataSourceKind } from "../dashboard/server";
import { runnerConfig, servable } from "./runnerConfig";

const conn = (id: string, name: string, type: DataSourceKind, rest: Partial<Connection> = {}): Connection =>
  ({ id, name, type, isActive: true, target: "", updatedAt: "2026-12-24T00:00:00Z", credential: null, status: "active", health: { state: "active", useCount: 0 }, origin: "local", ...rest }) as Connection;
const credential = (kind: CredentialSummary["kind"], fields: Record<string, string> = {}, preview?: string): CredentialSummary => ({ ref: `k-${kind}`, name: "Clave", kind, fields, preview, updatedAt: "2026-12-24T00:00:00Z" });

const sales = conn("c_ventas", "Ventas", "POSTGRESQL", {
  target: "db.ejemplo.com:5432/ventas",
  settings: { host: "db.ejemplo.com", port: 5432, database: "ventas", tls: "verify-full" },
  credential: credential("USERNAME_PASSWORD", { username: "lector" }, "lector"),
});
const crm = conn("c_crm", "CRM", "SALESFORCE", {
  target: "http://127.0.0.1:18081",
  settings: { apiVersion: "62.0" },
  credential: credential("OAUTH2_CLIENT_CREDENTIALS", { tokenUrl: "http://127.0.0.1:18081/services/oauth2/token", clientId: "trama-demo" }),
});
const fleet = conn("c_flota", "Flota", "POSTGREST", { target: "https://datos.ejemplo.com/rest/v1", credential: credential("BEARER", {}, "…abcd") });
const store = conn("c_bodega", "Bodega", "SQLITE", { target: "/datos/bodega.db", settings: { path: "/datos/bodega.db" } });

describe("runnerConfig", () => {
  it("writes the server, the token variable and one block per connection", () => {
    expect(runnerConfig("https://trama.example.com", [sales, crm, fleet, store])).toBe(`# Nodo de Trama: trama-island serve --config nodo.toml
# La clave del nodo va en la variable de entorno TRAMA_RUNNER_TOKEN.
project = "~/trama-nodo"  # datos/isla/consultas.jsonl registra cada consulta

[server]
url = "https://trama.example.com"
token_env = "TRAMA_RUNNER_TOKEN"

# Ventas · PostgreSQL
[connections."c_ventas"]
type = "POSTGRESQL"
settings = { host = "db.ejemplo.com", port = 5432, database = "ventas", tls = "verify-full" }
credential = { kind = "USERNAME_PASSWORD", username = "lector", password_env = "VENTAS_PASSWORD" }
# Contraseña: va en la variable de entorno VENTAS_PASSWORD.

# CRM · Salesforce
[connections."c_crm"]
type = "SALESFORCE"
target = "http://127.0.0.1:18081"
settings = { apiVersion = "62.0" }
credential = { kind = "OAUTH2_CLIENT_CREDENTIALS", tokenUrl = "http://127.0.0.1:18081/services/oauth2/token", clientId = "trama-demo", clientSecret_env = "CRM_CLIENT_SECRET" }
# Client secret: va en la variable de entorno CRM_CLIENT_SECRET.

# Flota · PostgREST
[connections."c_flota"]
type = "POSTGREST"
target = "https://datos.ejemplo.com/rest/v1"
credential = { kind = "BEARER", token_env = "FLOTA_TOKEN" }
# Token: va en la variable de entorno FLOTA_TOKEN.

# Bodega · SQLite
[connections."c_bodega"]
type = "SQLITE"
settings = { path = "/datos/bodega.db" }
`);
  });

  it("never writes a secret, a preview or a key the registry does not list", () => {
    const leaky = conn("c_ventas", "Ventas", "POSTGRESQL", {
      settings: { host: "db.ejemplo.com", port: 5432, database: "ventas", clave: "s3cret-1" },
      credential: credential("USERNAME_PASSWORD", { username: "lector", password: "s3cret-2" }, "…et-2"),
    });
    const text = runnerConfig("https://trama.example.com", [leaky]);
    for (const leak of ["s3cret", "…et-2", "clave ="]) expect(text).not.toContain(leak);
    expect(text).toContain('credential = { kind = "USERNAME_PASSWORD", username = "lector", password_env = "VENTAS_PASSWORD" }\n');
  });

  it("names one environment variable per required secret, unique within the file", () => {
    const twin = conn("c_ventas_2", "Ventas", "POSTGRESQL", { credential: credential("USERNAME_PASSWORD", { username: "lector" }) });
    const odd = conn("c_odd", "2º Almacén (Ñuñoa)", "POSTGREST", { credential: credential("BEARER") });
    const tunnel = conn("c_tunel", "Túnel", "POSTGRESQL", { credential: credential("SSH_KEY", { username: "lector" }) });
    const text = runnerConfig("https://trama.example.com", [sales, twin, odd, tunnel]);
    const settings = text.split("\n").filter((l) => !l.startsWith("#")).join("\n");
    const vars = [...settings.matchAll(/_env = "([A-Z0-9_]+)"/g)].map((m) => m[1]);
    expect(vars).toEqual(["TRAMA_RUNNER_TOKEN", "VENTAS_PASSWORD", "VENTAS_PASSWORD_2", "C_2_ALMACEN_NUNOA_TOKEN", "TUNEL_PRIVATE_KEY"]);
    expect(text).toContain('# Frase de la clave (opcional): agrega passphrase_env = "VARIABLE" a credential y guarda el valor en esa variable de entorno.\n');
  });

  it("escapes strings and comments, so a name, id or target cannot add a line", () => {
    const odd = conn('c"1\\x', 'Ventas\n[server]\r\nurl = "https://otro.example.com"\u0000', "POSTGREST", { target: 'https://datos.ejemplo.com/a"b\\c\td\u007f' });
    const lines = runnerConfig("https://trama.example.com", [odd]).split("\n");
    expect(lines.filter((l) => l.startsWith("[server]") || l.startsWith("url ="))).toEqual(["[server]", 'url = "https://trama.example.com"']);
    expect(lines.slice(-5)).toEqual([
      '# Ventas [server]  url = "https://otro.example.com"  · PostgREST',
      '[connections."c\\"1\\\\x"]',
      'type = "POSTGREST"',
      'target = "https://datos.ejemplo.com/a\\"b\\\\c\\td\\u007f"',
      "",
    ]);
  });
});

describe("servable", () => {
  it("keeps the connections a runner can run board queries on", () => {
    const all = [sales, crm, fleet, store, conn("m", "Mapa", "MAPBOX"), conn("p", "Plataforma", "MODULARIOT"), conn("d", "Proyecto", "PROJECT"), conn("s", "SAP", "SAP_ODATA")];
    expect(all.filter(servable).map((c) => c.id)).toEqual(["c_ventas", "c_crm", "c_flota", "c_bodega"]);
  });
});
