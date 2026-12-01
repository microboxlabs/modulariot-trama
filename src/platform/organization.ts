// The person's first organisation (`POST /api/v1/me/organizations`) and the direct list of their organisations (`GET /api/v1/me/scopes`).
import type { Organization } from "../sharing/contract";
import type { PlatformClient } from "./client";

export const SLUG = /^[a-z0-9][a-z0-9-]{1,98}[a-z0-9]$/;
export const NAME_MAX = 200;

/** An item of `GET /api/v1/me/scopes`; `POST /api/v1/me/organizations` answers one. */
export interface ScopeOrganization {
  organizationId: string;
  slug: string;
  displayName: string | null;
  taxId?: string | null;
  role?: string | null;
  isParent?: boolean;
  effectiveTaxIds?: string[];
  modules?: unknown;
}

/** The slug a name suggests: lowercase ASCII letters, digits and single hyphens, at most 100 characters. */
export function slugFromName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 100)
    .replace(/-+$/, "");
}

export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return "Escribe el nombre de tu organización.";
  if (n.length > NAME_MAX) return `El nombre puede tener hasta ${NAME_MAX} caracteres.`;
  return null;
}

export function slugProblem(slug: string): string | null {
  if (slug.length < 3) return "El identificador necesita al menos 3 caracteres.";
  if (slug.length > 100) return "El identificador puede tener hasta 100 caracteres.";
  if (/[^a-z0-9-]/.test(slug)) return "Usa solo minúsculas sin tilde, números y guiones.";
  if (!SLUG.test(slug)) return "El identificador no puede empezar ni terminar con un guion.";
  return null;
}

const BY_STATUS: Record<number, string> = {
  400: "Ese identificador no se puede usar. Prueba con otro.",
  401: "Tu sesión venció. Inicia sesión de nuevo.",
  403: "Confirma tu correo desde el mensaje que te enviamos y vuelve a intentarlo.",
  409: "Ese identificador ya está en uso, o ya tienes una organización.",
  429: "Hiciste muchos intentos seguidos. Espera un momento y vuelve a intentarlo.",
};

/** Codes the platform may send; any other code falls back to the message of its status. */
const BY_CODE: Record<string, string> = {
  slug_taken: "Ese identificador ya está en uso. Prueba con otro.",
  slug_reserved: "Ese identificador está reservado. Prueba con otro.",
  invalid_slug: "Ese identificador no se puede usar. Prueba con otro.",
  already_has_organization: "Ya tienes una organización. Vuelve a abrir Trama para verla.",
  email_not_verified: BY_STATUS[403],
};

export const CREATE_FAILED = "No se pudo crear la organización. Revisa tu conexión e intenta de nuevo.";

/** The Spanish message for a failed creation: by HTTP status, refined by the body's `code`. */
export function createErrorMessage(status: number, code: string | null): string {
  const byStatus = BY_STATUS[status];
  if (!byStatus) return CREATE_FAILED;
  return (code && BY_CODE[code]) || byStatus;
}

const codeOf = (body: unknown): string | null => {
  const b = body as { code?: unknown; error?: { code?: unknown } } | null;
  const code = b?.code ?? b?.error?.code;
  return typeof code === "string" ? code : null;
};

export const asOrganization = (s: Pick<ScopeOrganization, "slug" | "displayName">): Organization => ({ slug: s.slug, name: s.displayName?.trim() || s.slug });

/** Creates the organisation; throws an Error with the message to show. */
export async function createOrganization(client: PlatformClient, input: { slug: string; name: string }): Promise<Organization> {
  let res: Response;
  try {
    res = await client.send("POST", "/api/v1/me/organizations", { slug: input.slug, name: input.name.trim() });
  } catch {
    throw new Error(CREATE_FAILED);
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(createErrorMessage(res.status, codeOf(body)));
  const created = body as ScopeOrganization | null;
  if (!created || typeof created.slug !== "string" || !SLUG.test(created.slug)) throw new Error(CREATE_FAILED);
  return asOrganization(created);
}

/** The person's organisations straight from the platform, for builds without a sharing server. */
export async function listOrganizations(client: PlatformClient): Promise<Organization[]> {
  const res = await client.send("GET", "/api/v1/me/scopes");
  if (!res.ok) throw new Error(`El servidor respondió ${res.status}.`);
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error("Respuesta no válida.");
  return (body as ScopeOrganization[])
    .filter((s) => typeof s?.slug === "string" && SLUG.test(s.slug))
    .map(asOrganization)
    .sort((a, b) => a.name.localeCompare(b.name, "es") || a.slug.localeCompare(b.slug));
}
