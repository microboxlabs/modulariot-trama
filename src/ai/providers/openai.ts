import * as oauth from "oauth4webapi";
import { BRAND } from "../../brand";
import { isDesktop } from "../../storage/storage";
import { aiFetch, readError } from "../http";
import type { Connected, Provider } from "../types";
import { SIWC, authServer, buildSiwcRequest, grantsPlanUsage, issuedClientId } from "./openai-siwc";
import { countModels } from "./shared";

const HOST_ID_KEY = "trama:openai-host-id";
const TIMEOUT_MS = 300_000;

const enabled = import.meta.env.TRAMA_OPENAI_PLAN_USAGE === "enabled";

/** Stable per-install identifier the flow requires; it is not a secret. */
function hostId(): string {
  let id: string | null = null;
  try {
    id = localStorage.getItem(HOST_ID_KEY);
    if (!id) {
      id = `trama-${crypto.randomUUID()}`;
      localStorage.setItem(HOST_ID_KEY, id);
    }
  } catch {
    id ??= `trama-${crypto.randomUUID()}`;
  }
  return id;
}

const pickModels = (body: unknown) => {
  const b = body as { data?: unknown[]; models?: unknown[] } | null;
  return b?.data ?? b?.models;
};

async function signIn(signal: AbortSignal, savedClientId?: string): Promise<Connected> {
  if (!isDesktop()) throw new Error("El inicio de sesión con ChatGPT solo está en la app de escritorio.");
  const [{ start, cancel, onUrl }, { openUrl }] = await Promise.all([
    import("@fabianlars/tauri-plugin-oauth"),
    import("@tauri-apps/plugin-opener"),
  ]);
  const port = await start();
  let unlisten = () => {};
  let timer = 0;
  try {
    const req = await buildSiwcRequest({ port, hostId: hostId(), appName: BRAND.full, savedClientId });
    const callbackUrl = await new Promise<string>((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("Se agotó el tiempo de espera del navegador.")), TIMEOUT_MS);
      signal.addEventListener("abort", () => reject(new DOMException("Cancelado", "AbortError")));
      onUrl(resolve)
        .then((off) => {
          unlisten = off;
          return openUrl(req.url);
        })
        .catch(reject);
    });
    const callback = new URL(callbackUrl);
    if (callback.pathname !== SIWC.callbackPath) throw new Error("Respuesta de inicio de sesión inesperada.");
    const clientId = issuedClientId(callback, req);
    const client: oauth.Client = { client_id: clientId };
    const params = oauth.validateAuthResponse(authServer, client, callback, req.state);
    const response = await oauth.authorizationCodeGrantRequest(
      authServer,
      client,
      oauth.None(),
      params,
      req.redirectUri,
      req.verifier,
      { additionalParameters: { resource: SIWC.resource }, [oauth.customFetch]: aiFetch, signal },
    );
    const tokens = await oauth.processAuthorizationCodeResponse(authServer, client, response, {
      expectedNonce: req.nonce,
      requireIdToken: true,
    });
    if (!grantsPlanUsage(tokens.scope)) {
      throw new Error("La cuenta no autorizó el uso del plan de ChatGPT en Trama.");
    }
    const claims = oauth.getValidatedIdTokenClaims(tokens);
    const email = typeof claims?.email === "string" ? claims.email : undefined;
    const check = await aiFetch(`${SIWC.resource}/models`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!check.ok) throw new Error(await readError(check));
    pickModels(await check.json());
    return {
      account: email,
      plan: "Plan de ChatGPT",
      secret: JSON.stringify({
        clientId,
        hostId: hostId(),
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
        scope: tokens.scope,
        sub: claims?.sub,
      }),
    };
  } finally {
    clearTimeout(timer);
    unlisten();
    cancel(port).catch(() => {});
  }
}

export const openai: Provider = {
  id: "openai",
  name: "OpenAI",
  kinds: ["subscription", "api"],
  subscription: {
    mode: "oauth",
    configured: enabled,
    requirement:
      "OpenAI ofrece el uso del plan de ChatGPT a apps de código abierto y a clientes privados seleccionados; Trama necesita esa aprobación.",
  },
  keyHint: "sk-…",
  signIn: (signal) => signIn(signal),
  validateKey: (key, signal) =>
    countModels("https://api.openai.com/v1/models", { Authorization: `Bearer ${key}` }, pickModels, signal),
};
