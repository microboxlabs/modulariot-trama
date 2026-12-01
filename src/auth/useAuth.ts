import * as oauth from "oauth4webapi";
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
import { AuthFailure, codeSignIn, formConfig, needsVerification, passwordSignIn, requestPasswordReset, signUp as registerAccount, startEmailCode } from "./auth0";
import { oidcConfig, renewAt, type OidcConfig, type Tokens } from "./oidc";

export type AuthMode = { kind: "handoff"; config: AuthConfig } | { kind: "oidc"; config: OidcConfig };

type Env = Parameters<typeof authConfig>[0] & Parameters<typeof oidcConfig>[0];

/** OIDC on the desktop when the build names an issuer and a client; otherwise the platform's CLI handoff. */
export function authMode(env: Env, desktop: boolean): AuthMode | null {
  const oidc = oidcConfig(env);
  if (oidc && desktop) return { kind: "oidc", config: oidc };
  const handoff = authConfig(env);
  return handoff ? { kind: "handoff", config: handoff } : null;
}

/** The provider refused the refresh token, as opposed to a network failure. */
const rejected = (e: unknown) => e instanceof oauth.ResponseBodyError || e instanceof oauth.OperationProcessingError;

export type AuthState =
  | { status: "loading" }
  | { status: "signedOut"; note?: string }
  | { status: "pending" }
  | { status: "signedIn"; identity: Identity }
  /** Signed in with an e-mail account whose address is not confirmed yet; nothing is sent with this session. */
  | { status: "verifyEmail"; email?: string; note?: string };

export const EXPIRED = "Tu sesión venció. Inicia sesión de nuevo.";
export const STILL_UNVERIFIED = "Todavía no vemos tu correo confirmado. Abre el enlace del mensaje y vuelve a intentarlo.";

export type SignInScreen = "signin" | "signup";

export type Auth = ReturnType<typeof useAuth>;

export function useAuth() {
  const mode = useMemo(() => authMode(import.meta.env, isDesktop()), []);
  const sessionKey = mode?.kind === "oidc" ? mode.config.issuer : (mode?.config.baseUrl ?? null);
  const form = useMemo(() => (mode?.kind === "oidc" ? formConfig(import.meta.env) : null), [mode]);
  const [screen, setScreen] = useState<SignInScreen | null>(null);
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
    setState({ status: "signedIn", identity });
  }, [mode]);

  /** OIDC only: new tokens from the refresh token. On failure the app is signed out; local boards stay. */
  const renew = useCallback((): Promise<boolean> => {
    if (mode?.kind !== "oidc") return Promise.resolve(false);
    renewing.current ??= (async () => {
      const refreshToken = await refreshStore.read().catch(() => null);
      if (!refreshToken) {
        await forget(EXPIRED);
        return false;
      }
      try {
        const tokens = await desktopRefresh(mode.config, refreshToken);
        if (tokens.refreshToken && tokens.refreshToken !== refreshToken) await refreshStore.write(tokens.refreshToken);
        const session: Session = { baseUrl: mode.config.issuer, accessToken: tokens.idToken };
        await store.write(session);
        activate(session);
        return true;
      } catch (e) {
        await forget(EXPIRED, !rejected(e)).catch(() => {});
        return false;
      }
    })().finally(() => {
      renewing.current = null;
    });
    return renewing.current;
  }, [mode, store, refreshStore, forget, activate]);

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
    async (signup: boolean, connection?: string) => {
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
        const tokens = await desktopOidcLogin(mode.config, signup, ctl.signal, connection);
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

  /** Opens Trama's sign-in screen when the build configures it; otherwise the provider's or the platform's page. */
  const signIn = useCallback(() => (form ? setScreen("signin") : begin(false)), [begin, form]);
  const signUp = useCallback(() => (form ? setScreen("signup") : begin(true)), [begin, form]);
  const closeScreen = useCallback(() => setScreen(null), []);

  /** A federated provider, in the system browser, without the provider's own form. */
  const federated = useCallback((connection: string) => {
    setScreen(null);
    return begin(false, connection);
  }, [begin]);

  const settle = useCallback(async (tokens: Tokens) => {
    if (mode?.kind !== "oidc") return;
    if (tokens.refreshToken) await refreshStore.write(tokens.refreshToken);
    else await refreshStore.clear();
    await accept({ baseUrl: mode.config.issuer, accessToken: tokens.idToken }, true);
    setScreen(null);
  }, [mode, refreshStore, accept]);

  const oidcConfigOrThrow = useCallback(() => {
    if (mode?.kind !== "oidc") throw new AuthFailure("Esta compilación no tiene inicio de sesión configurado.");
    return mode.config;
  }, [mode]);

  const realmOrThrow = useCallback(() => {
    if (!form?.realm) throw new AuthFailure("Esta compilación no permite entrar con correo y contraseña.");
    return form.realm;
  }, [form]);

  /** E-mail and password. Errors are AuthFailure with the message to show. */
  const withPassword = useCallback(async (email: string, password: string) => {
    const config = oidcConfigOrThrow();
    const { as, fetcher } = await providerOf(config).catch(() => { throw new AuthFailure("No se pudo conectar con el servicio de inicio de sesión. Revisa tu conexión e intenta de nuevo."); });
    await settle(await passwordSignIn(as, config, realmOrThrow(), email, password, fetcher));
  }, [oidcConfigOrThrow, realmOrThrow, settle]);

  const register = useCallback(async (email: string, password: string) => {
    const config = oidcConfigOrThrow();
    await registerAccount(config, realmOrThrow(), email, password, await httpFetch());
    await withPassword(email, password);
  }, [oidcConfigOrThrow, realmOrThrow, withPassword]);

  const resetPassword = useCallback(async (email: string) => {
    await requestPasswordReset(oidcConfigOrThrow(), realmOrThrow(), email, await httpFetch());
  }, [oidcConfigOrThrow, realmOrThrow]);

  const sendCode = useCallback(async (email: string) => {
    await startEmailCode(oidcConfigOrThrow(), email, await httpFetch());
  }, [oidcConfigOrThrow]);

  const withCode = useCallback(async (email: string, code: string) => {
    const config = oidcConfigOrThrow();
    const { as, fetcher } = await providerOf(config).catch(() => { throw new AuthFailure("No se pudo conectar con el servicio de inicio de sesión. Revisa tu conexión e intenta de nuevo."); });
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
    canSignUp: mode?.kind === "oidc",
    form,
    screen,
    closeScreen,
    federated,
    withPassword,
    register,
    resetPassword,
    sendCode,
    withCode,
    confirmEmail,
    markUnverified,
    baseUrl: sessionKey,
    signIn,
    signUp,
    cancel,
    signOut,
    accessToken,
    refresh: renew,
  };
}
