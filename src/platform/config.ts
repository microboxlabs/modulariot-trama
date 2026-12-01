// Whether this build has a ModularIoT platform: sign-in (MIOT_BASE_URL, or MIOT_OIDC_ISSUER with MIOT_OIDC_CLIENT_ID) and its organisation API (MIOT_API_URL), all fixed at build time.
import { authConfig } from "../auth/handoff";
import { oidcConfig } from "../auth/oidc";

export { ORGANIZATION_SCOPED as PLATFORM_CONNECTION_ID } from "../board/document";

type Env = { MIOT_BASE_URL?: string; MIOT_API_URL?: string; MIOT_OIDC_ISSUER?: string; MIOT_OIDC_CLIENT_ID?: string };

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** The API base URL, or null when the build has no platform. */
export function platformApiBase(env: Env = import.meta.env): string | null {
  const api = env.MIOT_API_URL?.trim();
  return api && (authConfig(env) || oidcConfig(env)) ? withoutTrailingSlashes(api) : null;
}

export const platformConfigured = (env?: Env) => platformApiBase(env) !== null;
