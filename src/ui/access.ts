import type { AuthState } from "../auth/useAuth";

/** Set on the first session; a device that ever had one skips the splash. Not a secret. */
export const HAD_SESSION = "trama:had-session";

export type Gate = "app" | "loading" | "splash" | "signIn" | "verifyEmail";

/** What the window shows. A build without sign-in opens the app directly. */
export function gateOf(status: AuthState["status"], configured: boolean, hadSession: boolean, started: boolean): Gate {
  if (!configured || status === "signedIn") return "app";
  if (status === "loading") return "loading";
  if (status === "verifyEmail") return "verifyEmail";
  return hadSession || started ? "signIn" : "splash";
}
