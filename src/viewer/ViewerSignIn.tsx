// The desktop app's sign-in screen on the web viewer. Providers go through the issuer's page; the e-mail code
// goes through the issuer's Authentication API, as in the app.
import { useMemo, useRef, useState } from "react";
import type { LoginConfig } from "../sharing/contract";
import { SignInScreen, type AccessAuth } from "../ui/SignInScreen";
import { beginLogin, sendEmailCode, signInWithCode, takeNotice } from "./auth";

interface Handlers {
  /** A redirect that could not start. */
  onError: (e: unknown) => void;
  /** Signed in with the e-mail code, without leaving the page. */
  onSession: () => void;
}

/** One redirect at a time: a second click while the first is being prepared does nothing. */
export function viewerAuth(login: LoginConfig, path: string, note: string | null, { onError, onSession }: Handlers): AccessAuth {
  let starting = false;
  const redirect = async (connection?: string) => {
    if (starting) return;
    starting = true;
    await beginLogin(login, path, { connection }).catch((e: unknown) => {
      starting = false;
      onError(e);
    });
  };
  const connections = login.connections ?? [];
  return {
    state: note ? { status: "signedOut", note } : { status: "signedOut" },
    form: connections.length > 0 || login.passwordless ? { connections, code: login.passwordless === true } : null,
    federated: redirect,
    signIn: () => redirect(),
    sendCode: (email) => sendEmailCode(login, email),
    withCode: async (email, code) => {
      await signInWithCode(login, email, code);
      onSession();
    },
    cancel: () => {},
    confirmEmail: async () => {},
    signOut: async () => {},
  };
}

export function ViewerSignIn({ login, path, expired, onError, onSession }: Readonly<{ login: LoginConfig; path: string; expired?: boolean } & Handlers>) {
  const [notice] = useState(takeNotice);
  const handlers = useRef({ onError, onSession });
  handlers.current = { onError, onSession };
  const note = expired ? "Tu sesión venció. Vuelve a iniciar sesión." : notice;
  const auth = useMemo(() => viewerAuth(login, path, note, {
    onError: (e) => handlers.current.onError(e),
    onSession: () => handlers.current.onSession(),
  }), [login, path, note]);
  return <SignInScreen auth={auth} />;
}
