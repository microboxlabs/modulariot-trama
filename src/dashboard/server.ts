// A dashboard server (@microboxlabs/miot-dashboard-server) as Trama uses it.
// Requests go through the native side; the webview never sees a server URL or token.
import { isDesktop } from "../storage/storage";

export type DataSourceKind = "POSTGREST" | "BIGQUERY";

export type CredentialInput =
  | { kind: "NONE" }
  | { kind: "BEARER"; token: string }
  | { kind: "API_KEY_HEADER"; header: string; value: string }
  | { kind: "API_KEY_QUERY"; param: string; value: string }
  | { kind: "BASIC"; username: string; password: string }
  | { kind: "SERVICE_ACCOUNT"; projectId: string; clientEmail: string; privateKey: string };

export type CredentialKind = CredentialInput["kind"];

export interface CredentialSummary {
  ref: string;
  kind: CredentialKind;
  preview?: string;
  updatedAt: string;
}

export interface ConnectionTest {
  testable: boolean;
  success: boolean;
  status?: number;
  testedAt: string;
  message: string;
}

export type ConnectionStatus = "ok" | "missing_credential" | "test_failed";

/** The server's datasource, the summary of its credential, and a status. */
export interface Connection {
  id: string;
  name: string;
  type: DataSourceKind;
  description?: string;
  isActive: boolean;
  target: string;
  credentialRef?: string;
  updatedAt: string;
  credential: CredentialSummary | null;
  status: ConnectionStatus;
  lastTest?: ConnectionTest;
}

export type CredentialChange = { mode: "keep" } | { mode: "none" } | { mode: "set"; value: CredentialInput };

export interface ConnectionDraft {
  id?: string;
  name: string;
  type: DataSourceKind;
  description?: string;
  isActive?: boolean;
  target: string;
  credential: CredentialChange;
}

export interface DashboardServer {
  listConnections(): Promise<Connection[]>;
  saveConnection(draft: ConnectionDraft): Promise<Connection>;
  deleteConnection(id: string): Promise<void>;
  testConnection(id: string): Promise<ConnectionTest>;
}

function nativeServer(server: string): DashboardServer {
  const call = async <T>(cmd: string, args: Record<string, unknown> = {}) => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(cmd, { server, ...args });
  };
  return {
    listConnections: () => call("dashboard_connections"),
    saveConnection: (input) => call("dashboard_connection_save", { input }),
    deleteConnection: (id) => call("dashboard_connection_delete", { id }),
    testConnection: (id) => call("dashboard_connection_test", { id }),
  };
}

function preview(input: CredentialInput): string | undefined {
  switch (input.kind) {
    case "NONE":
      return undefined;
    case "BASIC":
      return input.username;
    case "SERVICE_ACCOUNT":
      return input.clientEmail;
    case "BEARER":
      return input.token.length < 12 ? undefined : `…${input.token.slice(-4)}`;
    default:
      return input.value.length < 12 ? undefined : `…${input.value.slice(-4)}`;
  }
}

/** In-memory stand-in for the browser build, which has no native side. */
export function simulatedServer(): DashboardServer {
  const rows = new Map<string, Connection>();
  let n = 0;
  return {
    async listConnections() {
      return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
    async saveConnection(d) {
      if (d.type === "POSTGREST" && !/^https:\/\//.test(d.target)) {
        throw new Error("A PostgREST datasource target must use https");
      }
      const old = d.id ? rows.get(d.id) : undefined;
      const id = old?.id ?? `sim-${++n}`;
      let credential = old?.credential ?? null;
      let credentialRef = old?.credentialRef ?? (d.id ? undefined : `trama-${id}`);
      if (d.credential.mode === "none") {
        credential = null;
        credentialRef = undefined;
      } else if (d.credential.mode === "set") {
        credentialRef ??= `trama-${id}`;
        const now = new Date().toISOString();
        credential = { ref: credentialRef, kind: d.credential.value.kind, preview: preview(d.credential.value), updatedAt: now };
      }
      const row: Connection = {
        id,
        name: d.name,
        type: d.type,
        description: d.description,
        isActive: d.isActive ?? true,
        target: d.target,
        credentialRef,
        updatedAt: new Date().toISOString(),
        credential,
        status: credentialRef && !credential ? "missing_credential" : "ok",
      };
      rows.set(id, row);
      return row;
    },
    async deleteConnection(id) {
      rows.delete(id);
    },
    async testConnection(id) {
      const row = rows.get(id);
      const success = !!row && row.status !== "missing_credential";
      const test: ConnectionTest = {
        testable: true,
        success,
        status: success ? 200 : 401,
        testedAt: new Date().toISOString(),
        message: success ? "The target answered" : "The target refused the credential",
      };
      if (row) rows.set(id, { ...row, lastTest: test, status: success ? "ok" : row.status === "ok" ? "test_failed" : row.status });
      return test;
    },
  };
}

let local: DashboardServer | null = null;

/** The dashboard server that runs inside Trama on this computer. */
export function localServer(): DashboardServer {
  local ??= isDesktop() ? nativeServer("local") : simulatedServer();
  return local;
}

/** Reads a Google service account key file into the server's credential shape. */
export function serviceAccountFromJson(text: string): CredentialInput | null {
  try {
    const key = JSON.parse(text) as Record<string, unknown>;
    const { project_id, client_email, private_key } = key;
    if (typeof project_id !== "string" || typeof client_email !== "string" || typeof private_key !== "string") return null;
    return { kind: "SERVICE_ACCOUNT", projectId: project_id, clientEmail: client_email, privateKey: private_key };
  } catch {
    return null;
  }
}
