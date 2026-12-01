// Renewing the OIDC session, and what a refused or failed renewal means for the person.
import { decodeJwt } from "jose";
import * as oauth from "oauth4webapi";
import { browserStorage, type KeyValue } from "../sharing/organizations";
import type { Identity } from "./handoff";
import type { RefreshStore } from "./login";
import type { Tokens } from "./oidc";

export const NOT_ACCEPTED = "No pudimos conectar tu cuenta con ModularIoT. Intenta de nuevo en unos minutos.";

/** A token issued this recently and not expired is not renewed after a 401: a new one would be refused too. */
export const FRESH_MS = 5 * 60_000;
/** While offline, renewal is tried again this often, and whenever the system reports the network back. */
export const OFFLINE_RETRY_MS = 2 * 60_000;

export function freshlyIssued(token: string, now = Date.now()): boolean {
  try {
    const { iat, exp } = decodeJwt(token);
    return typeof iat === "number" && typeof exp === "number" && exp * 1000 > now && now - iat * 1000 < FRESH_MS;
  } catch {
    return false;
  }
}

/** A service answered 401: renews, unless the token was issued moments ago; `notAccepted` reports that case instead. */
export async function afterRefusal(token: string | null, renew: () => Promise<boolean>, notAccepted: () => void, now = Date.now()): Promise<boolean> {
  if (token && freshlyIssued(token, now)) {
    notAccepted();
    return false;
  }
  return renew();
}

/** The provider refused the refresh token, as opposed to a network failure. */
export const rejected = (e: unknown) => e instanceof oauth.ResponseBodyError || e instanceof oauth.OperationProcessingError;

export type Renewal = { kind: "renewed"; tokens: Tokens } | { kind: "offline" } | { kind: "expired" };

/** New tokens from the stored refresh token. A refused refresh token is deleted; a network failure keeps it. */
export async function renewWith(refreshStore: RefreshStore, refresh: (refreshToken: string) => Promise<Tokens>): Promise<Renewal> {
  const refreshToken = await refreshStore.read().catch(() => null);
  if (!refreshToken) return { kind: "expired" };
  let tokens: Tokens;
  try {
    tokens = await refresh(refreshToken);
  } catch (e) {
    if (!rejected(e)) return { kind: "offline" };
    await refreshStore.clear().catch(() => {});
    return { kind: "expired" };
  }
  if (tokens.refreshToken && tokens.refreshToken !== refreshToken) await refreshStore.write(tokens.refreshToken);
  return { kind: "renewed", tokens };
}

const LAST_IDENTITY = "trama:last-identity";
const FIELD_MAX = 320;

/** A printable string of at most `FIELD_MAX` characters, or undefined. */
function field(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const clean = v.replace(/\p{Cc}/gu, "").trim().slice(0, FIELD_MAX);
  return clean || undefined;
}

function identityFields(v: Partial<Record<keyof Identity, unknown>>): Identity | null {
  const name = field(v.name);
  if (!name) return null;
  const subject = field(v.subject);
  const email = field(v.email);
  const organization = field(v.organization);
  return { name, ...(subject && { subject }), ...(email && { email }), ...(organization && { organization }) };
}

/** Name, e-mail, subject and organisation of the last session, for working offline. No token. */
export function rememberIdentity(identity: Identity, storage: KeyValue = browserStorage): void {
  const kept = identityFields(identity);
  storage.set(LAST_IDENTITY, kept ? JSON.stringify(kept) : "");
}

export function lastIdentity(storage: KeyValue = browserStorage): Identity | null {
  try {
    return identityFields(JSON.parse(storage.get(LAST_IDENTITY) || "null") ?? {});
  } catch {
    return null;
  }
}

export function forgetIdentity(storage: KeyValue = browserStorage): void {
  storage.set(LAST_IDENTITY, "");
}

/** Calls `retry` when the network comes back and every `every` ms; returns the cleanup. */
export function retryWhileOffline(retry: () => void, every = OFFLINE_RETRY_MS, target: Pick<Window, "addEventListener" | "removeEventListener"> = window): () => void {
  target.addEventListener("online", retry);
  const id = setInterval(retry, every);
  return () => {
    target.removeEventListener("online", retry);
    clearInterval(id);
  };
}
