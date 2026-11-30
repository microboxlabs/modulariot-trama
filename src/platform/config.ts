// Whether this build has a ModularIoT platform: sign-in (MIOT_BASE_URL) and its organisation API (MIOT_API_URL), both fixed at build time.
import { authConfig } from "../auth/handoff";

export { ORGANIZATION_SCOPED as PLATFORM_CONNECTION_ID } from "../board/document";

type Env = { MIOT_BASE_URL?: string; MIOT_API_URL?: string };

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** The API base URL, or null when the build has no platform. */
export function platformApiBase(env: Env = import.meta.env): string | null {
  const api = env.MIOT_API_URL?.trim();
  return api && authConfig(env) ? withoutTrailingSlashes(api) : null;
}

export const platformConfigured = (env?: Env) => platformApiBase(env) !== null;
