import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDesktop } from "../storage/storage";
import { authConfig, identityOf, isExpired, type AuthConfig, type Identity, type Session } from "./handoff";
import {
  BROWSER_CALLBACK_PATH,
  browserBeginLogin,
  browserCompleteLogin,
  createRefreshStore,
  createSessionStore,
  desktopLogin,
  desktopOidcLogin,
  desktopRefresh,
  httpFetch,
  providerOf,
} from "./login";
import { AuthFailure, codeSignIn, formConfig, needsVerification, passwordSignIn, requestPasswordReset, signInOrSignUp, signUp, startEmailCode, UNREACHABLE } from "./auth0";
import { oidcConfig, renewAt, type OidcConfig, type Tokens } from "./oidc";
import { afterRefusal, forgetIdentity, lastIdentity, NOT_ACCEPTED, rememberIdentity, renewWith, retryWhileOffline } from "./renewal";

export type AuthMode = { kind: "handoff"; config: AuthConfig } | { kind: "oidc"; config: OidcConfig };

type Env = Parameters<typeof authConfig>[0] & Parameters<typeof oidcConfig>[0];

/** OIDC on the desktop when the build names an issuer and a client; otherwise the platform's CLI handoff. */
export function authMode(env: Env, desktop: boolean): AuthMode | null {
  const oidc = oidcConfig(env);
  if (oidc && desktop) return { kind: "oidc", config: oidc };
  const handoff = authConfig(env);
  return handoff ? { kind: "handoff", config: handoff } : null;
}

export type AuthState =
  | { status: "loading" }
  | { status: "signedOut"; note?: string }
  | { status: "pending" }
  /** `offline`: the token expired without network to renew it; the last identity, no token. `note`: a service refused a fresh token. */
  | { status: "signedIn"; identity: Identity; offline?: boolean; note?: string }
  /** Signed in with an e-mail account whose address is not confirmed yet; nothing is sent with this session. */
  | { status: "verifyEmail"; email?: string; note?: string };

export const EXPIRED = "Tu sesión venció. Inicia sesión de nuevo.";
export const STILL_UNVERIFIED = "Todavía no vemos tu correo confirmado. Abre el enlace del mensaje y vuelve a intentarlo.";

export type Auth = ReturnType<typeof useAuth>;

export function useAuth() {
  const mode = useMemo(() => authMode(import.meta.env, isDesktop()), []);
  const sessionKey = mode?.kind === "oidc" ? mode.config.issuer : (mode?.config.baseUrl ?? null);
  const form = useMemo(() => (mode?.kind === "oidc" ? formConfig(import.meta.env) : null), [mode]);
  const store = useMemo(createSessionStore, []);
  const refreshStore = useMemo(createRefreshStore, []);
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const pending = useRef<AbortController | null>(null);
  const token = useRef<string | null>(null);
  const renewing = useRef<Promise<boolean> | null>(null);

  const forget = useCallback(
    async (note?: string, keepRefresh = false) => {
      token.current = null;
      await store.clear();
      if (!keepRefresh) await refreshStore.clear();
      forgetIdentity();
      setState({ status: "signedOut", ...(note && { note }) });
    },
    [store, refreshStore],
  );

  /** Makes the session current, unless its e-mail account still has to confirm the address. */
  const activate = useCallback((session: Session) => {
    const identity = identityOf(session);
    if (mode?.kind === "oidc" && needsVerification(session.accessToken)) {
      token.current = null;
      setState({ status: "verifyEmail", ...(identity.email && { email: identity.email }) });
      return;
    }
    token.current = session.accessToken;
    rememberIdentity(identity);
    setState({ status: "signedIn", identity });
  }, [mode]);

  /** OIDC only: new tokens from the refresh token. Without network the last identity stays, offline; when the provider refuses, the app is signed out. Local boards stay. */
  const renew = useCallback((): Promise<boolean> => {
    if (mode?.kind !== "oidc") return Promise.resolve(false);
    renewing.current ??= (async () => {
      try {
        const outcome = await renewWith(refreshStore, (refreshToken) => desktopRefresh(mode.config, refreshToken));
        const offline = outcome.kind === "offline" ? lastIdentity() : null;
        if (offline) {
          token.current = null;
          setState({ status: "signedIn", identity: offline, offline: true });
          return false;
        }
        if (outcome.kind !== "renewed") {
          await forget(EXPIRED, outcome.kind === "offline");
          return false;
        }
        const session: Session = { baseUrl: mode.config.issuer, accessToken: outcome.tokens.idToken };
        await store.write(session);
        activate(session);
        return true;
      } catch {
        await forget(EXPIRED, true).catch(() => {});
        return false;
      }
    })().finally(() => {
      renewing.current = null;
    });
    return renewing.current;
  }, [mode, store, refreshStore, forget, activate]);

  /** A service answered 401. A token issued moments ago is not renewed again: the note says the account could not be connected. */
  const refused = useCallback(
    () => afterRefusal(token.current, renew, () => setState((s) => (s.status === "signedIn" ? { ...s, note: NOT_ACCEPTED } : s))),
    [renew],
  );

  const offline = state.status === "signedIn" && !!state.offline;
  useEffect(() => (offline ? retryWhileOffline(() => void renew()) : undefined), [offline, renew]);

  const accept = useCallback(
    async (session: Session, persist: boolean) => {
      const identity = identityOf(session);
      if (session.baseUrl !== sessionKey) {
        await forget();
        return;
      }
      if (isExpired(identity)) {
        if (mode?.kind === "oidc") await renew();
        else await forget(EXPIRED);
        return;
      }
      if (persist) await store.write(session);
      activate(session);
    },
    [sessionKey, mode, store, renew, forget, activate],
  );

  const fail = (e: unknown) => {
    if (e instanceof DOMException && e.name === "AbortError") setState({ status: "signedOut" });
    else setState({ status: "signedOut", note: e instanceof Error ? e.message : String(e) });
  };

  useEffect(() => {
    const restore = async () => {
      if (mode?.kind === "handoff" && !isDesktop() && location.pathname === BROWSER_CALLBACK_PATH) {
        await accept(await browserCompleteLogin(mode.config), true);
        return;
      }
      const saved = await store.read();
      if (saved) await accept(saved, false);
      else if (mode?.kind === "oidc" && (await refreshStore.read().catch(() => null))) await renew();
      else setState({ status: "signedOut" });
    };
    restore().catch(fail);
  }, [accept, mode, store, refreshStore, renew]);

  const expiresAt = state.status === "signedIn" ? state.identity.expiresAt : undefined;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const oidc = mode?.kind === "oidc";
    const at = oidc ? renewAt(expiresAt) : expiresAt;
    const id = window.setTimeout(
      () => {
        if (oidc) void renew();
        else void forget(EXPIRED);
      },
      Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1),
    );
    return () => clearTimeout(id);
  }, [expiresAt, mode, renew, forget]);

  const begin = useCallback(
    async (connection?: string) => {
      if (!mode) return;
      if (mode.kind === "handoff" && !isDesktop()) {
        browserBeginLogin(mode.config);
        return;
      }
      const ctl = new AbortController();
      pending.current = ctl;
      setState({ status: "pending" });
      try {
        if (mode.kind === "handoff") {
          await accept(await desktopLogin(mode.config, ctl.signal), true);
          return;
        }
        const tokens = await desktopOidcLogin(mode.config, ctl.signal, connection);
        if (tokens.refreshToken) await refreshStore.write(tokens.refreshToken);
        else await refreshStore.clear();
        await accept({ baseUrl: mode.config.issuer, accessToken: tokens.idToken }, true);
      } catch (e) {
        fail(e);
      } finally {
        pending.current = null;
      }
    },
    [accept, mode, refreshStore],
  );

  /** The provider's or the platform's own page, for builds without Trama's form. */
  const signIn = useCallback(() => begin(), [begin]);

  /** A federated provider, in the system browser, without the provider's own form. */
  const federated = useCallback((connection: string) => begin(connection), [begin]);

  const settle = useCallback(async (tokens: Tokens) => {
    if (mode?.kind !== "oidc") return;
    if (tokens.refreshToken) await refreshStore.write(tokens.refreshToken);
    else await refreshStore.clear();
    await accept({ baseUrl: mode.config.issuer, accessToken: tokens.idToken }, true);
  }, [mode, refreshStore, accept]);

  const oidcConfigOrThrow = useCallback(() => {
    if (mode?.kind !== "oidc") throw new AuthFailure("Esta compilación no tiene inicio de sesión configurado.");
    return mode.config;
  }, [mode]);

  const realmOrThrow = useCallback(() => {
    if (!form?.realm) throw new AuthFailure("Esta compilación no permite entrar con correo y contraseña.");
    return form.realm;
  }, [form]);

  /** E-mail and password: signs in, or creates the account first. Errors are AuthFailure with the message to show. */
  const withPassword = useCallback(async (email: string, password: string) => {
    const config = oidcConfigOrThrow();
    const realm = realmOrThrow();
    const signIn = async () => {
      const { as, fetcher } = await providerOf(config).catch(() => { throw new AuthFailure(UNREACHABLE); });
      await settle(await passwordSignIn(as, config, realm, email, password, fetcher));
    };
    await signInOrSignUp(signIn, async () => signUp(config, realm, email, password, await httpFetch()));
  }, [oidcConfigOrThrow, realmOrThrow, settle]);

  const resetPassword = useCallback(async (email: string) => {
    await requestPasswordReset(oidcConfigOrThrow(), realmOrThrow(), email, await httpFetch());
  }, [oidcConfigOrThrow, realmOrThrow]);

  const sendCode = useCallback(async (email: string) => {
    await startEmailCode(oidcConfigOrThrow(), email, await httpFetch());
  }, [oidcConfigOrThrow]);

  const withCode = useCallback(async (email: string, code: string) => {
    const config = oidcConfigOrThrow();
    const { as, fetcher } = await providerOf(config).catch(() => { throw new AuthFailure(UNREACHABLE); });
    await settle(await codeSignIn(as, config, email, code, fetcher));
  }, [oidcConfigOrThrow, settle]);

  /** The platform answered that the e-mail is not confirmed: same screen as an unconfirmed ID token. */
  const markUnverified = useCallback(() => {
    token.current = null;
    setState((s) => (s.status === "signedIn" ? { status: "verifyEmail", ...(s.identity.email && { email: s.identity.email }) } : s));
  }, []);

  /** "Ya lo confirmé": new tokens, which carry the confirmed address once the person opened the link. */
  const confirmEmail = useCallback(async () => {
    if (mode?.kind !== "oidc") {
      await forget("Inicia sesión de nuevo para usar tu correo confirmado.");
      return;
    }
    await renew();
    setState((s) => (s.status === "verifyEmail" ? { ...s, note: STILL_UNVERIFIED } : s));
  }, [mode, renew, forget]);

  const cancel = useCallback(() => pending.current?.abort(), []);

  /** Ends the session on this computer. The provider's own session is not ended; the next sign-in asks for the account again. */
  const signOut = useCallback(async () => {
    await forget().catch(fail);
  }, [forget]);

  /** The session's bearer (the ID token with OIDC), for the platform and the sharing server; null when signed out. */
  const accessToken = useCallback(() => token.current, []);

  return {
    state,
    configured: !!mode,
    form,
    federated,
    withPassword,
    resetPassword,
    sendCode,
    withCode,
    confirmEmail,
    markUnverified,
    baseUrl: sessionKey,
    signIn,
    cancel,
    signOut,
    accessToken,
    refresh: renew,
    refused,
  };
}
