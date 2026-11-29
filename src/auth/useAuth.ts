import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDesktop } from "../storage/storage";
import { authConfig, identityOf, isExpired, type Identity, type Session } from "./handoff";
import {
  BROWSER_CALLBACK_PATH,
  browserBeginLogin,
  browserCompleteLogin,
  createSessionStore,
  desktopLogin,
} from "./login";

export type AuthState =
  | { status: "loading" }
  | { status: "signedOut"; note?: string }
  | { status: "pending" }
  | { status: "signedIn"; identity: Identity };

const EXPIRED = "Tu sesión venció. Inicia sesión de nuevo.";

export type Auth = ReturnType<typeof useAuth>;

export function useAuth() {
  const config = useMemo(() => authConfig(import.meta.env), []);
  const store = useMemo(createSessionStore, []);
  const [state, setState] = useState<AuthState>({ status: "loading" });
  const pending = useRef<AbortController | null>(null);
  const token = useRef<string | null>(null);
  const org = useRef<string | null>(null);

  const accept = useCallback(
    async (session: Session, persist: boolean) => {
      const identity = identityOf(session);
      if (isExpired(identity) || session.baseUrl !== config?.baseUrl) {
        token.current = null;
        org.current = null;
        await store.clear();
        setState({ status: "signedOut", ...(isExpired(identity) && { note: EXPIRED }) });
        return;
      }
      if (persist) await store.write(session);
      token.current = session.accessToken;
      org.current = session.organizationId ?? null;
      setState({ status: "signedIn", identity });
    },
    [config, store],
  );

  const fail = (e: unknown) => {
    if (e instanceof DOMException && e.name === "AbortError") setState({ status: "signedOut" });
    else setState({ status: "signedOut", note: e instanceof Error ? e.message : String(e) });
  };

  useEffect(() => {
    const restore = async () => {
      if (config && !isDesktop() && location.pathname === BROWSER_CALLBACK_PATH) {
        await accept(await browserCompleteLogin(config), true);
        return;
      }
      const saved = await store.read();
      if (saved) await accept(saved, false);
      else setState({ status: "signedOut" });
    };
    restore().catch(fail);
  }, [accept, config, store]);

  const expiresAt = state.status === "signedIn" ? state.identity.expiresAt : undefined;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const id = window.setTimeout(
      () => {
        token.current = null;
        org.current = null;
        void store.clear().then(() => setState({ status: "signedOut", note: EXPIRED }));
      },
      Math.min(Math.max(0, expiresAt - Date.now()), 2 ** 31 - 1),
    );
    return () => clearTimeout(id);
  }, [expiresAt, store]);

  const signIn = useCallback(async () => {
    if (!config) return;
    if (!isDesktop()) {
      browserBeginLogin(config);
      return;
    }
    const ctl = new AbortController();
    pending.current = ctl;
    setState({ status: "pending" });
    try {
      await accept(await desktopLogin(config, ctl.signal), true);
    } catch (e) {
      fail(e);
    } finally {
      pending.current = null;
    }
  }, [accept, config]);

  const cancel = useCallback(() => pending.current?.abort(), []);

  const signOut = useCallback(async () => {
    token.current = null;
    org.current = null;
    await store.clear().catch(fail);
    setState({ status: "signedOut" });
  }, [store]);

  /** The session's access token, for the sharing server; null when signed out. */
  const accessToken = useCallback(() => token.current, []);
  /** The session's active organisation (platform slug); null when signed out or unknown. */
  const organization = useCallback(() => org.current, []);

  return { state, configured: !!config, baseUrl: config?.baseUrl ?? null, signIn, cancel, signOut, accessToken, organization };
}
