// UI metadata for the connection types and credential kinds of dashboard-core's
// registry (src-tauri/crates/dashboard-core/src/registry.rs). registry.test.ts
// checks ids, fields and accepted kinds against registry.snapshot.json, which a
// Rust test keeps equal to the Rust table.
import type { CredentialKind, DataSourceKind, OperationKind } from "../dashboard/server";

/** `list`: names separated by commas. */
export type FieldType = "url" | "dataset" | "host" | "port" | "text" | "path" | "choice" | "integer" | "list";

export interface TypeField {
  key: string;
  type: FieldType;
  required: boolean;
  default?: string | number;
  choices?: string[];
  /** Bounds of an integer field. */
  min?: number;
  max?: number;
  /** Fields of a section are shown apart from the main ones. */
  section?: "pool" | "cost" | "paging";
  label: string;
  placeholder?: string;
  hint?: string;
}

export type TypeId = DataSourceKind | "SQLSERVER" | "MONGODB" | "REDIS";

export interface ConnectionType {
  id: TypeId;
  label: string;
  /** False for types shown as coming later. */
  available: boolean;
  /** Part of the app, never created: the ModularIoT session connection. The gallery leaves it out. */
  builtin?: boolean;
  /** What the gallery says under the name. */
  blurb: string;
  fields: TypeField[];
  credentials: CredentialKind[];
  credentialRequired: boolean;
  operation?: OperationKind;
  /** Shortest refresh interval of a board query on this type, in seconds. */
  minRefreshSeconds?: number;
  /** Read only by the queries of a data preparation: board queries on it do not run live. */
  preparationOnly?: true;
  /** Words the gallery search also matches. */
  keywords: string;
  /** Credential fields the type sets itself; the form does not ask for them. */
  preset?: Partial<Record<CredentialKind, Record<string, string>>>;
}

const PG_TLS = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];
const MYSQL_TLS = ["disabled", "preferred", "required", "verify-ca", "verify-identity"];

/** One line under the TLS select for each mode. */
export const TLS_HINT: Record<string, string> = {
  disable: "Sin cifrado. La contraseña y los datos viajan en claro.",
  disabled: "Sin cifrado. La contraseña y los datos viajan en claro.",
  allow: "Intenta sin cifrado y usa TLS solo si el servidor lo exige.",
  prefer: "Usa TLS si el servidor lo ofrece; si no, sigue sin cifrar.",
  preferred: "Usa TLS si el servidor lo ofrece; si no, sigue sin cifrar.",
  require: "Siempre cifra, pero no revisa el certificado del servidor.",
  required: "Siempre cifra, pero no revisa el certificado del servidor.",
  "verify-ca": "Cifra y revisa que una CA de confianza firmó el certificado.",
  "verify-full": "Cifra, revisa la CA y que el certificado sea de este servidor.",
  "verify-identity": "Cifra, revisa la CA y que el certificado sea de este servidor.",
};

const PLAINTEXT_TLS = new Set(["disable", "allow", "prefer", "disabled", "preferred"]);

export const verifiesCertificate = (mode: string | undefined) => !!mode?.startsWith("verify");

/** `localhost` or a literal loopback address. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Whether these settings can send the password unencrypted over the network. */
export function sendsPlaintext(settings: Record<string, string | number> | undefined): boolean {
  const host = settings?.host;
  return typeof host === "string" && host.trim() !== "" && PLAINTEXT_TLS.has(String(settings?.tls)) && !isLoopbackHost(host);
}

/** Pool settings of the PostgreSQL, MySQL and MariaDB types. */
export const POOL_FIELDS: TypeField[] = [
  { key: "poolMaxConnections", type: "integer", required: false, default: 2, min: 1, max: 16, section: "pool", label: "Máximo de conexiones", hint: "Consultas a la vez sobre esta base; las demás esperan en cola." },
  { key: "poolAcquireSeconds", type: "integer", required: false, default: 10, min: 1, max: 120, section: "pool", label: "Espera por una conexión (s)", hint: "Si todas siguen ocupadas pasado este tiempo, la consulta vuelve a la cola." },
  { key: "poolIdleSeconds", type: "integer", required: false, default: 60, min: 10, max: 3600, section: "pool", label: "Cierre por inactividad (s)", hint: "Una conexión sin uso se cierra después de este tiempo." },
  { key: "poolLifetimeSeconds", type: "integer", required: false, default: 1800, min: 60, max: 86400, section: "pool", label: "Vida máxima (s)", hint: "Cada conexión se reemplaza por una nueva pasado este tiempo." },
];

const sqlFields = (port: number, databaseRequired: boolean, dbPlaceholder: string, tls: string[]): TypeField[] => [
  { key: "host", type: "host", required: true, label: "Servidor", placeholder: "db.ejemplo.com" },
  { key: "port", type: "port", required: false, default: port, label: "Puerto" },
  { key: "database", type: "text", required: databaseRequired, label: "Base de datos", placeholder: dbPlaceholder },
  { key: "tls", type: "choice", required: false, default: tls.at(-1), choices: tls, label: "Modo TLS" },
  { key: "caCert", type: "path", required: false, label: "Certificado de la CA", placeholder: "/ruta/ca.pem" },
  ...POOL_FIELDS,
];

const LOGIN: CredentialKind[] = ["USERNAME_PASSWORD"];

export const TYPES: ConnectionType[] = [
  {
    id: "POSTGREST",
    label: "PostgREST",
    available: true,
    blurb: "API REST sobre PostgreSQL",
    fields: [{ key: "target", type: "url", required: true, label: "URL base", placeholder: "https://datos.ejemplo.com/rest/v1" }],
    credentials: ["NONE", "BEARER", "API_KEY_HEADER", "API_KEY_QUERY", "BASIC", "CUSTOM_HEADER", "OAUTH2_CLIENT_CREDENTIALS"],
    credentialRequired: false,
    operation: "HTTP_GET",
    keywords: "rest api http supabase",
  },
  {
    id: "POSTGRESQL",
    label: "PostgreSQL",
    available: true,
    blurb: "Base de datos",
    fields: sqlFields(5432, true, "ventas", PG_TLS),
    credentials: LOGIN,
    credentialRequired: true,
    operation: "SQL",
    keywords: "postgres sql pg",
  },
  {
    id: "MYSQL",
    label: "MySQL",
    available: true,
    blurb: "Base de datos",
    fields: sqlFields(3306, false, "opcional", MYSQL_TLS),
    credentials: LOGIN,
    credentialRequired: true,
    operation: "SQL",
    keywords: "sql",
  },
  {
    id: "MARIADB",
    label: "MariaDB",
    available: true,
    blurb: "Base de datos",
    fields: sqlFields(3306, false, "opcional", MYSQL_TLS),
    credentials: LOGIN,
    credentialRequired: true,
    operation: "SQL",
    keywords: "sql mysql",
  },
  {
    id: "SQLITE",
    label: "SQLite",
    available: true,
    blurb: "Archivo en este equipo, solo lectura",
    fields: [{ key: "path", type: "path", required: true, label: "Archivo", placeholder: "/Users/tu/datos.db" }],
    credentials: [],
    credentialRequired: false,
    operation: "SQL",
    keywords: "sql archivo file local",
  },
  {
    id: "BIGQUERY",
    label: "BigQuery",
    available: true,
    blurb: "Almacén de datos de Google",
    fields: [
      { key: "target", type: "dataset", required: true, label: "Proyecto y dataset", placeholder: "proyecto.dataset" },
      { key: "maxBytesBilledGb", type: "integer", required: false, default: 1, min: 1, max: 100, section: "cost", label: "Máximo por consulta (GB)", hint: "BigQuery cobra por los datos que lee cada consulta. Una consulta que leería más que esto no corre." },
    ],
    credentials: ["SERVICE_ACCOUNT", "BEARER"],
    credentialRequired: true,
    operation: "SQL",
    minRefreshSeconds: 300,
    keywords: "google gcp sql",
  },
  {
    id: "SAP_ODATA",
    label: "SAP OData",
    available: true,
    blurb: "S/4HANA y ECC por OData, para preparar datos",
    fields: [
      { key: "target", type: "url", required: true, label: "URL raíz de OData", placeholder: "https://s4.ejemplo.com/sap/opu/odata/sap/" },
      { key: "sapClient", type: "text", required: false, label: "Mandante (sap-client)", placeholder: "100" },
      { key: "services", type: "list", required: false, label: "Servicios", placeholder: "API_SALES_ORDER_SRV, API_BUSINESS_PARTNER", hint: "Separados por coma. Sus entity sets forman el esquema de la conexión y la prueba usa el primero." },
      { key: "pageSize", type: "integer", required: false, default: 1000, min: 1, max: 5000, section: "paging", label: "Filas por solicitud", hint: "Cuántas filas pide Trama a SAP en cada solicitud. No la subas sobre el máximo que acepta el servicio." },
    ],
    credentials: ["BASIC", "OAUTH2_CLIENT_CREDENTIALS", "BEARER"],
    credentialRequired: true,
    operation: "ODATA",
    preparationOnly: true,
    keywords: "sap s4hana s/4hana ecc erp odata gateway",
  },
  {
    id: "SALESFORCE",
    label: "Salesforce",
    available: true,
    blurb: "CRM: cuentas, oportunidades y casos con SOQL",
    fields: [
      { key: "target", type: "url", required: true, label: "URL de la instancia", placeholder: "https://miempresa.my.salesforce.com" },
      { key: "apiVersion", type: "text", required: false, default: "62.0", label: "Versión de la API" },
    ],
    credentials: ["OAUTH2_CLIENT_CREDENTIALS", "BEARER"],
    credentialRequired: true,
    operation: "SOQL",
    minRefreshSeconds: 60,
    keywords: "crm sfdc soql ventas oportunidades",
  },
  {
    id: "ODOO",
    label: "Odoo",
    available: true,
    blurb: "ERP: ventas, inventario y contabilidad",
    fields: [
      { key: "target", type: "url", required: true, label: "URL de Odoo", placeholder: "https://miempresa.odoo.com" },
      { key: "database", type: "text", required: true, label: "Base de datos", placeholder: "miempresa" },
      { key: "api", type: "choice", required: false, default: "json2", choices: ["json2", "jsonrpc"], label: "API", hint: "json2 es la API de Odoo 19 en adelante. Para Odoo 14 a 18 elige jsonrpc." },
    ],
    credentials: LOGIN,
    credentialRequired: true,
    operation: "ODOO",
    minRefreshSeconds: 60,
    keywords: "erp ventas inventario contabilidad openerp",
  },
  {
    id: "MAPBOX",
    label: "Mapbox",
    available: true,
    blurb: "Mapas con calles y satélite",
    fields: [],
    credentials: ["API_KEY_QUERY"],
    credentialRequired: true,
    keywords: "mapa mapas teselas satelite calles token",
    preset: { API_KEY_QUERY: { param: "access_token" } },
  },
  {
    id: "MODULARIOT",
    label: "ModularIoT",
    available: true,
    builtin: true,
    blurb: "Datos de tu organización con tu sesión",
    fields: [],
    credentials: [],
    credentialRequired: false,
    operation: "HTTP_GET",
    keywords: "plataforma flota mapa sesión organización",
  },
  {
    id: "PROJECT",
    label: "Datos del proyecto",
    available: true,
    builtin: true,
    blurb: "Tablas que publica la preparación de datos de este proyecto",
    fields: [],
    credentials: [],
    credentialRequired: false,
    operation: "SQL",
    keywords: "proyecto tablas preparación datos archivos local",
  },
  { id: "SQLSERVER", label: "Microsoft SQL Server", available: false, blurb: "Próximamente", fields: [], credentials: LOGIN, credentialRequired: true, keywords: "mssql sql server azure" },
  { id: "MONGODB", label: "MongoDB", available: false, blurb: "Próximamente", fields: [], credentials: LOGIN, credentialRequired: true, keywords: "mongo nosql" },
  { id: "REDIS", label: "Redis", available: false, blurb: "Próximamente", fields: [], credentials: LOGIN, credentialRequired: true, keywords: "cache" },
];

export function typeOf(id: string): ConnectionType {
  return TYPES.find((t) => t.id === id) ?? TYPES[0];
}

export interface KindField {
  key: string;
  secret: boolean;
  optional?: boolean;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  choices?: [string, string][];
}

export interface CredentialKindInfo {
  kind: CredentialKind;
  label: string;
  blurb: string;
  fields: KindField[];
}

export const KINDS: CredentialKindInfo[] = [
  { kind: "NONE", label: "Sin credencial", blurb: "El destino es público", fields: [] },
  {
    kind: "USERNAME_PASSWORD",
    label: "Usuario y contraseña",
    blurb: "Para bases de datos",
    fields: [
      { key: "username", secret: false, label: "Usuario", placeholder: "lector" },
      { key: "password", secret: true, label: "Contraseña" },
    ],
  },
  { kind: "BEARER", label: "Token Bearer", blurb: "Authorization: Bearer …", fields: [{ key: "token", secret: true, label: "Token" }] },
  {
    kind: "CUSTOM_HEADER",
    label: "Encabezado",
    blurb: "Un encabezado HTTP a elección",
    fields: [
      { key: "header", secret: false, label: "Encabezado", placeholder: "X-Tenant-Key" },
      { key: "value", secret: true, label: "Valor" },
    ],
  },
  {
    kind: "API_KEY_HEADER",
    label: "Clave de API en encabezado",
    blurb: "apikey, x-api-key o authorization",
    fields: [
      { key: "header", secret: false, label: "Encabezado", placeholder: "x-api-key" },
      { key: "value", secret: true, label: "Clave" },
    ],
  },
  {
    kind: "API_KEY_QUERY",
    label: "Clave de API en la URL",
    blurb: "Un parámetro de la consulta",
    fields: [
      { key: "param", secret: false, label: "Parámetro", placeholder: "apikey" },
      { key: "value", secret: true, label: "Clave" },
    ],
  },
  {
    kind: "BASIC",
    label: "Básica",
    blurb: "Authorization: Basic …",
    fields: [
      { key: "username", secret: false, label: "Usuario" },
      { key: "password", secret: true, label: "Contraseña" },
    ],
  },
  {
    kind: "OAUTH2_CLIENT_CREDENTIALS",
    label: "OAuth2 de cliente",
    blurb: "Client credentials; el token vive solo en memoria",
    fields: [
      { key: "tokenUrl", secret: false, label: "URL del token", placeholder: "https://auth.ejemplo.com/oauth/token" },
      { key: "clientId", secret: false, label: "Client ID" },
      { key: "clientSecret", secret: true, label: "Client secret" },
      { key: "scope", secret: false, optional: true, label: "Scope", placeholder: "read:datos" },
      {
        key: "clientAuth",
        secret: false,
        optional: true,
        label: "Envío del secreto",
        choices: [
          ["basic", "Encabezado Basic"],
          ["body", "En el cuerpo"],
        ],
      },
    ],
  },
  {
    kind: "SERVICE_ACCOUNT",
    label: "Cuenta de servicio de Google",
    blurb: "Archivo JSON de la clave",
    fields: [
      { key: "projectId", secret: false, label: "Proyecto" },
      { key: "clientEmail", secret: false, label: "Correo de la cuenta" },
      { key: "privateKey", secret: true, label: "Clave privada", multiline: true },
    ],
  },
  {
    kind: "SSH_KEY",
    label: "Clave SSH",
    blurb: "Para túneles (próximamente)",
    fields: [
      { key: "username", secret: false, label: "Usuario" },
      { key: "privateKey", secret: true, label: "Clave privada", multiline: true, placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { key: "passphrase", secret: true, optional: true, label: "Frase de la clave" },
    ],
  },
];

export function kindOf(kind: CredentialKind): CredentialKindInfo {
  return KINDS.find((k) => k.kind === kind) ?? KINDS[0];
}

/** Kinds a person can create a credential of, in the order shown. */
export const CREATABLE: CredentialKind[] = KINDS.filter((k) => k.kind !== "NONE").map((k) => k.kind);
