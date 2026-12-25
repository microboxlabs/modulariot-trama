// The desktop app's sign-in screen on the web viewer. Providers go through the issuer's page; the e-mail code
// goes through the issuer's Authentication API, as in the app.
import { useMemo, useRef, useState } from "react";
import { UNREACHABLE } from "../auth/auth0";
import type { LoginConfig } from "../sharing/contract";
import { SignInScreen, type AccessAuth } from "../ui/SignInScreen";
import { beginLogin, sendEmailCode, signInWithCode, takeNotice } from "./auth";

/** Shown again, after the browser's Back, without a reload. */
const pageShown = () => new Promise<void>((done) => addEventListener("pageshow", () => done(), { once: true }));

/** A provider redirect keeps the screen locked until the page leaves; it unlocks if the page comes back or the redirect cannot start. */
export function viewerAuth(login: LoginConfig, path: string, note: string | null, onSession: () => void): AccessAuth {
  const redirect = (connection?: string) => beginLogin(login, path, { connection }).then(pageShown, () => {
    throw new Error(UNREACHABLE);
  });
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

/** `onSession`: signed in with the e-mail code, without leaving the page. */
export function ViewerSignIn({ login, path, expired, onSession }: Readonly<{ login: LoginConfig; path: string; expired?: boolean; onSession: () => void }>) {
  const [notice] = useState(takeNotice);
  const session = useRef(onSession);
  session.current = onSession;
  const note = expired ? "Tu sesión venció. Vuelve a iniciar sesión." : notice;
  const auth = useMemo(() => viewerAuth(login, path, note, () => session.current()), [login, path, note]);
  return <SignInScreen auth={auth} />;
}
