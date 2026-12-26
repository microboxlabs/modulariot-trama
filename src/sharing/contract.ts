// Types of the sharing server API (src-tauri/crates/trama-server, SHARING.md).
// contract.snapshot.json is written by the server's tests; contract.test.ts keeps these constants equal to it.
import type { BoardDoc } from "../board/document";
import type { CredentialInput, CredentialKind, DataSourceKind } from "../dashboard/server";
import type { LiveUpdate } from "../live/client";
import type { Reading } from "../live/data";

export const GENERAL_ACCESS = ["solo_yo", "organizacion", "enlace"] as const;
/** `enlace` is public: anyone with the URL opens the board without a session. */
export type GeneralAccess = (typeof GENERAL_ACCESS)[number];

export const INVITE_ROLES = ["lector"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

export const VIEWER_ROLES = ["propietario", "lector", "publico"] as const;
export type ViewerRole = (typeof VIEWER_ROLES)[number];

export const EVENTS = ["ready", "update", "version", "revoked", "expired"] as const;
export type EventName = (typeof EVENTS)[number];

export const REVOKED_REASONS = ["unpublished", "access", "shutdown"] as const;
export type RevokedReason = (typeof REVOKED_REASONS)[number];

export const SHARE_ID_LENGTH = 22;

export const ERRORS = {
  invalid_request: 400,
  invalid_board: 400,
  invalid_asset: 400,
  invalid_thumbnail: 400,
  organization_required: 400,
  unauthenticated: 401,
  ticket_invalid: 401,
  forbidden: 403,
  not_member: 403,
  email_unverified: 403,
  plan_required: 403,
  plan_limit: 403,
  not_found: 404,
  already_shared: 409,
  not_live: 409,
  runner_limit: 409,
  body_too_large: 413,
  upload_list_mismatch: 422,
  connection_unused: 422,
  credential_not_listed: 422,
  asset_missing: 422,
  too_many_invites: 422,
  invitee_not_member: 422,
  key_not_shown: 422,
  rate_limited: 429,
  internal: 500,
  lookup_failed: 502,
  directory_unavailable: 503,
  newsletter_unavailable: 503,
} as const;
export type ErrorCode = keyof typeof ERRORS;

export const LIMITS = {
  maxRequestBytes: 65_536,
  maxPublishBytes: 16_777_216,
  maxBoardBytes: 4_194_304,
  maxDataBytes: 8_388_608,
  maxAssetBytes: 10_485_760,
  maxThumbnailBytes: 1_048_576,
  maxConnections: 50,
  maxRunners: 10,
  maxRunnerConnections: 50,
  maxQueries: 200,
  maxInvites: 100,
  maxEmailsPerRequest: 50,
  directoryMax: 20,
  pageDefault: 20,
  pageMax: 100,
  ticketSeconds: 60,
} as const;

/** `runner`: a runner token. */
export type Auth = "none" | "session" | "owner" | "viewer" | "runner" | "dev";
export interface Endpoint {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  auth: Auth;
}

export const ENDPOINTS: Endpoint[] = [
  { method: "GET", path: "/healthz", auth: "none" },
  { method: "GET", path: "/api/info", auth: "none" },
  { method: "GET", path: "/api/me", auth: "session" },
  { method: "GET", path: "/api/organizations", auth: "session" },
  { method: "PUT", path: "/api/assets/{name}", auth: "session" },
  { method: "POST", path: "/api/shares", auth: "session" },
  { method: "GET", path: "/api/shares", auth: "session" },
  { method: "GET", path: "/api/shares/{id}", auth: "owner" },
  { method: "GET", path: "/api/shares/{id}/board", auth: "owner" },
  { method: "POST", path: "/api/shares/{id}/versions", auth: "owner" },
  { method: "PUT", path: "/api/shares/{id}/data", auth: "owner" },
  { method: "PATCH", path: "/api/shares/{id}/access", auth: "owner" },
  { method: "POST", path: "/api/shares/{id}/invites", auth: "owner" },
  { method: "DELETE", path: "/api/shares/{id}/invites/{email}", auth: "owner" },
  { method: "DELETE", path: "/api/shares/{id}/teams/{team}", auth: "owner" },
  { method: "DELETE", path: "/api/shares/{id}", auth: "owner" },
  { method: "GET", path: "/api/connections", auth: "session" },
  { method: "GET", path: "/api/directory", auth: "session" },
  { method: "POST", path: "/api/runners", auth: "session" },
  { method: "GET", path: "/api/runners", auth: "session" },
  { method: "DELETE", path: "/api/runners/{id}", auth: "session" },
  { method: "POST", path: "/api/runner/stream", auth: "runner" },
  { method: "POST", path: "/api/runner/jobs/{job}", auth: "runner" },
  { method: "GET", path: "/api/view/{id}", auth: "viewer" },
  { method: "GET", path: "/api/view/{id}/thumbnail", auth: "viewer" },
  { method: "GET", path: "/api/view/{id}/assets/{name}", auth: "viewer" },
  { method: "POST", path: "/api/view/{id}/ticket", auth: "viewer" },
  { method: "GET", path: "/api/view/{id}/events", auth: "viewer" },
  { method: "POST", path: "/api/view/{id}/lookup", auth: "viewer" },
  { method: "POST", path: "/dev/token", auth: "dev" },
];

export interface ApiError {
  error: {
    code: ErrorCode;
    message: string;
    details?: { field?: string; connectionId?: string; credentialRef?: string; host?: string; shareId?: string; assets?: string[]; email?: string; team?: string; organization?: string; teamUrl?: string };
  };
}

export interface Identity {
  sub: string;
  /** The organisation: the token's tenant claim, or in platform mode the one the request named when the caller is a member. */
  tenant: string | null;
  tenantName: string | null;
  /** Team ids: the token's teams claim, or the platform's teams of the caller. */
  teams: string[];
  /** Lower case, present only when the token marks it verified. */
  email: string | null;
  name: string;
}

/** Where the web viewer signs in: Authorization Code with PKCE at `issuer`; the ID token is the session. */
export interface LoginConfig {
  issuer: string;
  clientId: string;
  scope: string;
  /** Sign-in providers, one button each. Empty: the issuer's own sign-in page. */
  connections?: { label: string; connection: string }[];
  /** Sign-in with a code sent by e-mail, through the issuer's page (connection `email`). */
  passwordless?: boolean;
}

export interface Info {
  publicBaseUrl: string;
  devAuth: boolean;
  /** `platform`: organisations and teams come from ModularIoT; requests name the organisation in `X-Trama-Organization`. */
  identity: "claims" | "platform";
  /** The platform page where members are invited, when configured. */
  teamUrl: string | null;
  /** The platform API as the browser reaches it; the islands console needs it. */
  platformApiUrl: string | null;
  login: LoginConfig | null;
  /** CIDR ranges uploaded connections may reach although private. */
  allowNetworks: string[];
  generalAccess: GeneralAccess[];
  roles: InviteRole[];
  limits: typeof LIMITS & { keepVersions: number; viewerGraceSeconds: number; writesPerMinute: number; lookupsPerMinute: number; requestsPerSecondPerIp: number };
}

// ---- publish

/** A connection the server can run, as the desktop stores it, under its local id. */
export interface UploadConnection {
  id: string;
  connection: {
    name: string;
    type: DataSourceKind;
    isActive: boolean;
    target?: string;
    settings?: Record<string, string | number>;
    description?: string | null;
    credentialRef?: string | null;
  };
}

/** The credential with every secret field filled in: the server re-encrypts it and never returns it. */
export interface UploadCredential {
  ref: string;
  credential: CredentialInput & { name?: string };
}

export interface PublishRequest {
  board: BoardDoc;
  connections: UploadConnection[];
  credentials: UploadCredential[];
  /** The ids the person confirmed in the upload dialog; must equal the ids in `connections` and `credentials`. */
  confirm: { connectionIds: string[]; credentialRefs: string[] };
  /** A schematic render of the board, without map tiles. */
  thumbnail?: { contentType: "image/png" | "image/jpeg" | "image/webp"; data: string } | null;
  /** `POST /api/shares` only. Default `solo_yo`. */
  access?: GeneralAccess;
  /** `POST /api/shares` only. */
  invites?: Invitees;
  /** The rows this computer last read, by query id; at most `maxDataBytes` in all. */
  data?: Record<string, Reading>;
}

/** `PUT /api/shares/{id}/data`: new rows of the queries in `ShareDetail.desktopQueries`. */
export interface DataRequest {
  data: Record<string, Reading>;
}

export interface Invitees {
  emails: string[];
  teams: string[];
}

// ---- shares

export interface Person {
  name: string;
  email: string | null;
}

export type Invite =
  | { type: "email"; email: string; role: InviteRole; invitedAt: string }
  /** `name` is the directory's name for the team when it was invited. */
  | { type: "team"; team: string; name: string | null; role: InviteRole; invitedAt: string };

export interface SharedConnection {
  id: string;
  name: string;
  type: DataSourceKind;
  target: string;
  updatedAt: string;
  credential: { ref: string; name: string; kind: CredentialKind } | null;
  /** Share ids whose kept versions use it. */
  shares: string[];
}

export interface ShareDetail {
  id: string;
  url: string;
  title: string;
  boardId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  owner: Person;
  access: GeneralAccess;
  invites: Invite[];
  /** Relative to the server; fetch it with the session token. */
  thumbnailUrl: string | null;
  /** The connections the server runs. */
  connections: SharedConnection[];
  /** Query ids of the current version whose rows this computer sends. */
  desktopQueries: string[];
  /** Queries of the current version that a runner of the owner runs. */
  runnerQueries: RunnerQuery[];
  versions: { version: number; createdAt: string }[];
}

export interface RunnerQuery {
  query: string;
  runner: string;
  runnerName: string;
}

export type ListScope = "mine" | "withMe";

export interface ShareListItem {
  id: string;
  /** Only on the owner's items (`scope=mine`). */
  boardId?: string;
  url: string;
  title: string;
  owner: Person;
  updatedAt: string;
  version: number;
  thumbnailUrl: string | null;
  /** `invites` counts people and teams. */
  access: { general: GeneralAccess; invites: number };
  role: Extract<ViewerRole, "propietario" | "lector">;
  /** The organisation the share was published in (platform slug); null without one. */
  organization?: string | null;
}

/** An organisation the caller may name in `X-Trama-Organization` (`GET /api/organizations`). */
export interface Organization {
  slug: string;
  name: string;
}

export interface SharePage {
  items: ShareListItem[];
  nextCursor: string | null;
}

export interface AccessRequest {
  access: GeneralAccess;
}

export interface InviteRequest extends Partial<Invitees> {
  role: InviteRole;
}

export type DirectoryEntry =
  | { type: "person"; email: string; name: string }
  | { type: "team"; id: string; name: string; members: number | null };

export interface AssetUploaded {
  name: string;
  size: number;
}

// ---- runners

/** A connection a runner declared: the id board queries name, and its type. */
export interface RunnerConnection {
  id: string;
  type: DataSourceKind;
}

export interface RunnerSummary {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
  /** The connections it declared last. */
  connections: RunnerConnection[];
}

/** `token` is in this answer only. */
export interface CreatedRunner extends RunnerSummary {
  token: string;
}

// ---- viewers

export interface View {
  id: string;
  version: number;
  title: string;
  owner: Person;
  updatedAt: string;
  access: GeneralAccess;
  role: ViewerRole;
  /** Queries without `statement`, `path`, parameter values or connection: `connectionId` is "" and `parameters` []. */
  board: BoardDoc;
  /** The server's public Mapbox token when the board has a map view; null draws maps without tiles. */
  mapboxToken: string | null;
  thumbnailUrl: string | null;
}

export interface Ticket {
  ticket: string;
  expiresInSeconds: number;
}

/** `key` is the board's query id (`BoardDoc.queries` key), not the desktop's query key. `origin` `snapshot`: rows the owner's desktop sent. */
export type ShareUpdate = LiveUpdate;

export type ShareEvent =
  | { event: "ready"; data: { id: string; version: number; role: ViewerRole; queries: string[] } }
  | { event: "update"; data: ShareUpdate }
  | { event: "version"; data: { version: number } }
  | { event: "revoked"; data: { reason: RevokedReason } }
  /** `unverified`: the platform could not confirm access within the offline grace. */
  | { event: "expired"; data: { reason?: "unverified" } };
