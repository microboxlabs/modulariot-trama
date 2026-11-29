import { mapboxTokenProblem } from "../../connections/mapbox";
import { isDesktop } from "../../storage/storage";

/**
 * The public Mapbox token of the app's Mapbox connection, or null. The browser
 * build reads VITE_MAPBOX_TOKEN from the dev server's environment instead.
 * Kept in memory only.
 */
export async function fetchMapboxToken(): Promise<string | null> {
  let token: unknown = null;
  if (isDesktop()) {
    const { invoke } = await import("@tauri-apps/api/core");
    token = await invoke<string | null>("mapbox_public_token").catch(() => null);
  } else if (import.meta.env.DEV) {
    token = import.meta.env.VITE_MAPBOX_TOKEN;
  }
  return typeof token === "string" && !mapboxTokenProblem(token) ? token.trim() : null;
}

/** Changes when a Mapbox connection is added, edited, switched off or removed. */
export function tokenKey(connections: readonly { id: string; type: string; isActive?: boolean; updatedAt?: string; credential?: { updatedAt?: string } | null }[] | null): string {
  return (connections ?? [])
    .filter((c) => c.type === "MAPBOX")
    .map((c) => `${c.id}:${c.isActive}:${c.updatedAt}:${c.credential?.updatedAt ?? ""}`)
    .join("|");
}

/** Takes an error text out of reach of a token in a URL. */
export const scrub = (text: string) => text.replaceAll(/access_token=[^&\s"')]+/g, "access_token=…").replaceAll(/\b[ps]k\.[\w.-]{8,}/g, "…");
