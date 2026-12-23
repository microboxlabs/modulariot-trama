// Service marks from thesvg.org (github.com/GLINCKER/thesvg at commit
// fb8fecae6cc048ebd25a595c94e54d14316b4871, retrieved 2026-11-28) and the
// PostgREST mark from ModularIoT's app, cleaned with design/logos/sanitize.py;
// originals in design/logos/. The marks are trademarks of their owners, used
// only to identify the services. See THIRD_PARTY_NOTICES.md.
import type { CredentialKind } from "../../dashboard/server";
import type { TypeId } from "../registry";

const FILES = import.meta.glob<string>("./*.svg", { query: "?raw", import: "default", eager: true });

interface Choice {
  file: string;
  /** Variant on day and night backgrounds; in thesvg, "light" is the file for light backgrounds. */
  day: string;
  night: string;
  /** Optical size relative to the shared box. */
  scale?: number;
  licence: string;
}

/** One row per service. Changing a mark is a one-line change here. */
export const SERVICE_LOGOS: Record<TypeId, Choice> = {
  POSTGREST: { file: "postgrest", day: "light", night: "dark", scale: 1.08, licence: "ModularIoT" },
  POSTGRESQL: { file: "postgresql", day: "default", night: "default", licence: "CC0-1.0" },
  MYSQL: { file: "mysql", day: "light", night: "dark", scale: 1.1, licence: "CC0-1.0" },
  MARIADB: { file: "mariadb", day: "default", night: "mono", scale: 1.12, licence: "CC0-1.0" },
  SQLITE: { file: "sqlite", day: "mono", night: "mono", scale: 0.9, licence: "CC0-1.0" },
  BIGQUERY: { file: "google-bigquery", day: "default", night: "default", scale: 0.92, licence: "CC0-1.0" },
  SAP_ODATA: { file: "sap", day: "default", night: "default", licence: "CC0-1.0" },
  SALESFORCE: { file: "salesforce", day: "default", night: "default", licence: "MIT" },
  ODOO: { file: "odoo", day: "default", night: "mono", licence: "CC0-1.0" },
  MAPBOX: { file: "mapbox", day: "mono", night: "mono", scale: 0.9, licence: "CC0-1.0" },
  MODULARIOT: { file: "modulariot", day: "light", night: "dark", scale: 0.92, licence: "ModularIoT" },
  PROJECT: { file: "proyecto", day: "mono", night: "mono", scale: 0.9, licence: "Trama" },
  SQLSERVER: { file: "microsoft-sql-server", day: "default", night: "default", licence: "MIT" },
  MONGODB: { file: "mongodb", day: "light", night: "dark", licence: "CC0-1.0" },
  REDIS: { file: "redis", day: "default", night: "default", scale: 0.94, licence: "CC0-1.0" },
};

/** Credential kinds with a brand; the others use a line icon. */
export const KIND_LOGOS: Partial<Record<CredentialKind, Choice>> = {
  OAUTH2_CLIENT_CREDENTIALS: { file: "oauth", day: "mono", night: "mono", scale: 0.9, licence: "MIT" },
  SERVICE_ACCOUNT: { file: "google-cloud", day: "default", night: "default", licence: "CC0-1.0" },
};

export interface Logo {
  day: string;
  night: string;
  scale: number;
}

function file(name: string, variant: string): string {
  const svg = FILES[`./${name}-${variant}.svg`];
  if (!svg) throw new Error(`Missing logo ${name}-${variant}.svg`);
  return svg;
}

function load(c: Choice): Logo {
  return { day: file(c.file, c.day), night: file(c.file, c.night), scale: c.scale ?? 1 };
}

export const LOGOS = Object.fromEntries(Object.entries(SERVICE_LOGOS).map(([id, c]) => [id, load(c)])) as Record<TypeId, Logo>;
export const KIND_LOGO = Object.fromEntries(Object.entries(KIND_LOGOS).map(([k, c]) => [k, load(c!)])) as Partial<Record<CredentialKind, Logo>>;
