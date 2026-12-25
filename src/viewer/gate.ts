// What the web viewer shows for a share link, from the server's answer.
import { ShareError } from "../sharing/api";
import { SHARE_ID_LENGTH, type Info, type View } from "../sharing/contract";
import type { EndReason } from "../sharing/feed";

export type SignIn = "oidc" | "dev" | "none";

export type Gate =
  | { kind: "loading" }
  | { kind: "board"; view: View }
  | { kind: "signIn"; method: SignIn; expired?: boolean }
  | { kind: "forbidden" }
  | { kind: "unverified" }
  | { kind: "notFound" }
  | { kind: "ended"; reason: EndReason }
  | { kind: "error"; message: string };

function trimSlashes(s: string): string {
  let start = 0;
  while (start < s.length && s[start] === "/") start++;
  let end = s.length;
  while (end > start && s[end - 1] === "/") end--;
  return s.slice(start, end);
}

export function shareIdOf(pathname: string): string | null {
  const id = trimSlashes(pathname);
  return id.length === SHARE_ID_LENGTH && /^[0-9A-Za-z]+$/.test(id) ? id : null;
}

export function signInMethod(info: Pick<Info, "devAuth" | "login"> | null): SignIn {
  if (info?.login) return "oidc";
  return info?.devAuth ? "dev" : "none";
}

export function gateOf(error: unknown, info: Pick<Info, "devAuth" | "login"> | null): Gate {
  if (!(error instanceof ShareError)) return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  if (error.status === 401) return { kind: "signIn", method: signInMethod(info) };
  if (error.status === 403) return { kind: "forbidden" };
  if (error.status === 404) return { kind: "notFound" };
  return { kind: "error", message: error.message };
}

/** How a sign-in gate proceeds: through the issuer's session without the person, or with a button. Never silent
 * while a token is in memory: an e-mail code session has no issuer session to come back to. */
export const signInStep = (gate: Extract<Gate, { kind: "signIn" }>, silentAllowed: boolean, hasToken = false): "silent" | "prompt" =>
  gate.method === "oidc" && silentAllowed && !hasToken ? "silent" : "prompt";

/** A live feed that ended turns into a gate; an expired session asks to sign in again. */
export function gateOfEnd(reason: EndReason, info: Pick<Info, "devAuth" | "login"> | null): Gate {
  if (reason === "expired" || reason === "unauthenticated") return { kind: "signIn", method: signInMethod(info), expired: true };
  if (reason === "forbidden" || reason === "access") return { kind: "forbidden" };
  if (reason === "not_found") return { kind: "notFound" };
  if (reason === "unverified") return { kind: "unverified" };
  return { kind: "ended", reason };
}

export const GATE_TEXT = {
  forbidden: { title: "No tienes acceso a esta pizarra", text: "Pide acceso a quien la compartió contigo." },
  notFound: { title: "No encontramos esta pizarra", text: "Revisa el enlace. Puede que ya no se comparta." },
  unverified: { title: "No pudimos confirmar tu acceso", text: "La pizarra se cerró porque ModularIoT no responde. Vuelve a abrirla en unos minutos." },
  unpublished: { title: "Esta pizarra ya no se comparte", text: "Quien la compartió dejó de publicarla." },
} as const;
