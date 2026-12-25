// A dashboard server as Trama uses it: connections, credentials and operations.
// Requests go through the native side; the webview never sees a stored secret.
import type { QueryPaging } from "../board/document";
import { isDesktop } from "../storage/storage";
import { simulatedServer } from "./simulated";

export type DataSourceKind = "POSTGREST" | "POSTGRESQL" | "MYSQL" | "MARIADB" | "SQLITE" | "BIGQUERY" | "SAP_ODATA" | "SALESFORCE" | "ODOO" | "MAPBOX" | "MODULARIOT" | "PROJECT";

export type CredentialInput =
  | { kind: "NONE" }
  | { kind: "USERNAME_PASSWORD"; username: string; password?: string }
  | { kind: "BEARER"; token?: string }
  | { kind: "CUSTOM_HEADER"; header: string; value?: string }
  | { kind: "API_KEY_HEADER"; header: string; value?: string }
  | { kind: "API_KEY_QUERY"; param: string; value?: string }
  | { kind: "BASIC"; username: string; password?: string }
  | { kind: "OAUTH2_CLIENT_CREDENTIALS"; tokenUrl: string; clientId: string; clientSecret?: string; scope?: string; clientAuth?: "basic" | "body" }
  | { kind: "SERVICE_ACCOUNT"; projectId: string; clientEmail: string; privateKey?: string }
  | { kind: "SSH_KEY"; username: string; privateKey?: string; passphrase?: string };

export type CredentialKind = CredentialInput["kind"];
export type Origin = "local" | "remote";
export type HealthState = "active" | "untested" | "failing";
export type Stage = "config" | "credential" | "dns" | "tcp" | "tls" | "auth" | "http" | "query" | "limit" | "timeout";

export interface Problem {
  at: string;
  stage: Stage;
  message: string;
  code?: string;
  status?: number;
  detail?: string;
  operation?: string;
}

export interface Health {
  state: HealthState;
  lastTestAt?: string;
  lastTestOk?: boolean;
  lastUsedAt?: string;
  lastUsedBy?: string;
  lastUsedBoard?: string;
  useCount: number;
  lastError?: Problem;
}

export interface CredentialSummary {
  ref: string;
  name: string;
  kind: CredentialKind;
  preview?: string;
  fields?: Record<string, string>;
  updatedAt: string;
  health?: Health;
}

/** A credential as the list shows it: its summary, who uses it and where it lives. */
export interface Credential extends CredentialSummary {
  status: HealthState;
  usedBy: { id: string; name: string }[];
  origin: Origin;
}

export interface ConnectionTest {
  testable: boolean;
  success: boolean;
  status?: number;
  stage?: Stage;
  code?: string;
  detail?: string;
  testedAt: string;
  message: string;
}

export type ConnectionStatus = HealthState | "missing_credential";

export type Settings = Record<string, string | number>;

/** The server's datasource, the summary of its credential, a status and its origin. */
export interface Connection {
  id: string;
  name: string;
  type: DataSourceKind;
  description?: string;
  isActive: boolean;
  target: string;
  settings?: Settings;
  credentialRef?: string;
  updatedAt: string;
  credential: CredentialSummary | null;
  status: ConnectionStatus;
  health: Health;
  origin: Origin;
  /** Connections of its pool in this app; absent until it first runs a query. */
  pool?: PoolState;
  /** The ModularIoT connection only. */
  session?: PlatformSessionView;
}

export interface PlatformSessionView {
  state: "signed_in" | "expired" | "none";
  organization?: string;
  organizationName?: string;
}

/** What the window tells the native side about the ModularIoT session; held in memory there. */
export interface PlatformSessionInput {
  apiBase: string | null;
  token: string | null;
  organization: string | null;
  organizationName: string | null;
  expired: boolean;
}

export interface PoolState {
  inUse: number;
  idle: number;
  max: number;
  waiting: number;
}

export type CredentialChange =
  | { mode: "keep" }
  | { mode: "none" }
  | { mode: "pending" }
  | { mode: "use"; ref: string }
  | { mode: "set"; value: CredentialInput; name?: string };

export interface ConnectionDraft {
  id?: string;
  name: string;
  type: DataSourceKind;
  description?: string;
  isActive?: boolean;
  target?: string;
  settings?: Settings;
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

/** ODATA, SOQL and ODOO: the statement of a SAP, Salesforce or Odoo connection. */
export type OperationKind = "HTTP_GET" | "SQL" | "ODATA" | "SOQL" | "ODOO";

/** The operation body (dashboard-core CONTRACT.md). */
export interface OperationInput {
  name: string;
  kind: OperationKind;
  description?: string;
  isActive?: boolean;
  path?: string;
  statement?: string;
  parameters?: OperationParameter[];
  isolation?: { credentialScoped?: true; tenantParameter?: string };
}

/** A query body (dashboard-core CONTRACT.md): what a board keeps instead of an operation id. */
export interface QueryInput {
  kind: OperationKind;
  title?: string;
  path?: string;
  rows?: string;
  paging?: QueryPaging;
  statement?: string;
  parameters: Omit<OperationParameter, "const">[];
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

export interface ActivityEvent {
  at: string;
  event: "created" | "updated" | "test" | "run" | "token";
  by: string;
  board?: string;
  ok: boolean;
  operation?: string;
  stage?: Stage;
  message?: string;
}

export type Subject = "connection" | "credential";

/** The credential to test an unsaved connection with. */
export type DraftCredential = null | { ref: string } | (CredentialInput & { name?: string });

/** Tables, views and columns of a SQL connection, as dashboard-core reads them. */
export interface DbSchema {
  readAt: string;
  truncated: boolean;
  defaultSchema: string | null;
  /** `description`: project tables and their columns only. */
  schemas: { name: string; tables: { name: string; kind: "table" | "view"; description?: string; columns: { name: string; type: string; description?: string }[] }[] }[];
}

export interface RunOptions {
  timeoutSeconds?: number;
  liveKey?: string;
}

export interface DashboardServer {
  listConnections(): Promise<Connection[]>;
  saveConnection(draft: ConnectionDraft): Promise<Connection>;
  deleteConnection(id: string): Promise<void>;
  testConnection(id: string): Promise<ConnectionTest>;
  testDraft(draft: ConnectionDraft, credential: DraftCredential): Promise<ConnectionTest>;
  listCredentials(): Promise<Credential[]>;
  /** Creates under a new ref when `ref` is undefined. Omitted secret fields keep their stored value. */
  saveCredential(ref: string | undefined, value: CredentialInput & { name: string }): Promise<Credential>;
  deleteCredential(ref: string): Promise<void>;
  testCredential(ref: string): Promise<ConnectionTest>;
  activity(subject: Subject, id: string): Promise<ActivityEvent[]>;
  listOperations(connectionId: string): Promise<Operation[]>;
  /** Creates under a new id when `id` is undefined. */
  saveOperation(connectionId: string, id: string | undefined, input: OperationInput): Promise<Operation>;
  deleteOperation(connectionId: string, id: string): Promise<void>;
  runOperation(connectionId: string, id: string, parameters: Record<string, ParameterValue>, limit?: number): Promise<RunPreview>;
  /**
   * Runs a query body that is not stored, with the same rules as a stored operation.
   * `liveKey`: the board query key whose views take the rows when the run succeeds.
   */
  runQuery(connectionId: string, query: QueryInput, parameters: Record<string, ParameterValue>, limit?: number, options?: RunOptions): Promise<RunPreview>;
  /** Read-only schema of a SQL connection; kept for a while unless `refresh`. */
  connectionSchema(connectionId: string, refresh?: boolean): Promise<DbSchema>;
  /** The ModularIoT session of the window, or none. */
  setPlatformSession(session: PlatformSessionInput): Promise<void>;
}

/** The datasource body of a draft, as dashboard-core takes it. */
export function datasourceBody(d: ConnectionDraft): Record<string, unknown> {
  const body: Record<string, unknown> = { name: d.name, type: d.type, isActive: d.isActive ?? true };
  if (d.target) body.target = d.target;
  if (d.settings) body.settings = d.settings;
  return body;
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
    testDraft: (draft, credential) => call("dashboard_connection_test_draft", { body: datasourceBody(draft), credential }),
    listCredentials: () => call("dashboard_credentials"),
    saveCredential: (reference, value) => call("dashboard_credential_save", { reference: reference ?? null, value }),
    deleteCredential: (reference) => call("dashboard_credential_delete", { reference }),
    testCredential: (reference) => call("dashboard_credential_test", { reference }),
    activity: (subject, id) => call("dashboard_activity", { subject, id }),
    listOperations: (connectionId) => call("dashboard_operations", { connectionId }),
    saveOperation: (connectionId, id, input) => call("dashboard_operation_save", { connectionId, id: id ?? null, input }),
    deleteOperation: (connectionId, id) => call("dashboard_operation_delete", { connectionId, id }),
    runOperation: (connectionId, id, parameters, limit) => call("dashboard_operation_run", { connectionId, id, parameters, limit: limit ?? null }),
    runQuery: (connectionId, query, parameters, limit, options) =>
      call("dashboard_query_run", { connectionId, query, parameters, limit: limit ?? null, timeoutSeconds: options?.timeoutSeconds ?? null, liveKey: options?.liveKey ?? null }),
    connectionSchema: (connectionId, refresh) => call("dashboard_connection_schema", { connectionId, refresh: refresh ?? null }),
    setPlatformSession: async (session) => {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("platform_session_set", { session });
    },
  };
}

let local: DashboardServer | null = null;

/** The dashboard server that runs inside Trama on this computer. */
export function localServer(): DashboardServer {
  local ??= isDesktop() ? nativeServer("local") : simulatedServer({ fixtures: true });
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
