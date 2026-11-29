// A dashboard server as Trama uses it: connections, credentials and operations.
// Requests go through the native side; the webview never sees a secret.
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

export type ParameterType = "string" | "number" | "boolean";
export type ParameterValue = string | number | boolean;

export interface OperationParameter {
  name: string;
  type: ParameterType;
  required?: boolean;
  const?: ParameterValue;
}

/** The operation body (dashboard-core CONTRACT.md). */
export interface OperationInput {
  name: string;
  kind: "HTTP_GET";
  description?: string;
  isActive?: boolean;
  path: string;
  parameters?: OperationParameter[];
  isolation?: { credentialScoped?: true; tenantParameter?: string };
}

export interface Operation extends OperationInput {
  id: string;
  connectionId: string;
  isActive: boolean;
  parameters: OperationParameter[];
  updatedAt: string;
}

export interface RunPreview {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
}

export interface DashboardServer {
  listConnections(): Promise<Connection[]>;
  saveConnection(draft: ConnectionDraft): Promise<Connection>;
  deleteConnection(id: string): Promise<void>;
  testConnection(id: string): Promise<ConnectionTest>;
  listOperations(connectionId: string): Promise<Operation[]>;
  /** Creates under a new id when `id` is undefined. */
  saveOperation(connectionId: string, id: string | undefined, input: OperationInput): Promise<Operation>;
  deleteOperation(connectionId: string, id: string): Promise<void>;
  runOperation(connectionId: string, id: string, parameters: Record<string, ParameterValue>, limit?: number): Promise<RunPreview>;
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
    listOperations: (connectionId) => call("dashboard_operations", { connectionId }),
    saveOperation: (connectionId, id, input) => call("dashboard_operation_save", { connectionId, id: id ?? null, input }),
    deleteOperation: (connectionId, id) => call("dashboard_operation_delete", { connectionId, id }),
    runOperation: (connectionId, id, parameters, limit) => call("dashboard_operation_run", { connectionId, id, parameters, limit: limit ?? null }),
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
  const ops = new Map<string, Operation>();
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
      for (const [k, o] of ops) if (o.connectionId === id) ops.delete(k);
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
    async listOperations(connectionId) {
      return [...ops.values()].filter((o) => o.connectionId === connectionId).sort((a, b) => a.name.localeCompare(b.name));
    },
    async saveOperation(connectionId, id, input) {
      if (!rows.has(connectionId)) throw new Error("Datasource not found");
      if (!input.name.trim()) throw new Error('"name" must be a non-empty string of at most 200 characters');
      if (!/^[A-Za-z0-9_.~-]+(\/[A-Za-z0-9_.~-]+)*$/.test(input.path.replace(/^\//, "")) || /(^|\/)\.\.?(\/|$)/.test(input.path)) {
        throw new Error('"path" must be a relative path such as rpc/trips_by_day');
      }
      const op: Operation = {
        isActive: true,
        parameters: [],
        isolation: { credentialScoped: true },
        ...input,
        path: input.path.replace(/^\//, ""),
        id: id ?? `op-${++n}`,
        connectionId,
        updatedAt: new Date().toISOString(),
      };
      ops.set(`${connectionId}/${op.id}`, op);
      return op;
    },
    async deleteOperation(connectionId, id) {
      ops.delete(`${connectionId}/${id}`);
    },
    async runOperation(connectionId, id, parameters, limit = 50) {
      const op = ops.get(`${connectionId}/${id}`);
      if (!op) throw new Error("Operation not found");
      const missing = op.parameters.find((p) => p.required && p.const === undefined && parameters[p.name] === undefined);
      if (missing) throw new Error(`"${missing.name}" is required`);
      const all = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, operacion: op.name, ...parameters }));
      return { columns: Object.keys(all[0]), rows: all.slice(0, limit), rowCount: all.length, truncated: all.length > limit };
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
