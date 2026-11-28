import { createOAuthDeviceAuth } from "@octokit/auth-oauth-device";
import { request } from "@octokit/request";
import { aiFetch, readError } from "../http";
import type { Connected, Progress, Provider } from "../types";

const clientId = import.meta.env.TRAMA_GITHUB_CLIENT_ID;

/** GitHub device flow with Trama's own OAuth app; the Copilot SDK accepts the resulting gho_ token. */
async function signIn(signal: AbortSignal, progress: (p: Progress) => void): Promise<Connected> {
  if (!clientId) throw new Error("Falta TRAMA_GITHUB_CLIENT_ID en esta compilación.");
  const fetch = (url: string | URL | Request, init?: RequestInit) => aiFetch(url, { ...init, signal });
  const gh = request.defaults({ request: { fetch } });
  const auth = createOAuthDeviceAuth({
    clientType: "oauth-app",
    clientId,
    scopes: ["read:user"],
    request: gh,
    onVerification: async (v) => {
      progress({ userCode: v.user_code, verificationUri: v.verification_uri });
      const { openUrl } = await import("@tauri-apps/plugin-opener").catch(() => ({ openUrl: null }));
      if (openUrl) await openUrl(v.verification_uri).catch(() => {});
    },
  });
  const { token } = await auth({ type: "oauth" });
  const res = await aiFetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  const user = (await res.json()) as { login?: string };
  return { account: user.login, plan: "Copilot", secret: JSON.stringify({ token }) };
}

export const copilot: Provider = {
  id: "copilot",
  name: "GitHub Copilot",
  kinds: ["subscription"],
  subscription: {
    mode: "oauth",
    configured: !!clientId,
    requirement: "Requiere una OAuth App de GitHub propia de Trama con el flujo de dispositivo activado.",
  },
  apiNote: "Copilot no tiene claves de pago por uso; se usa con la suscripción de la cuenta de GitHub.",
  signIn,
};
