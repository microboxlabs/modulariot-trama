import { useState, type FormEvent } from "react";
import { looksLikeEmail, RESET_SENT } from "../auth/auth0";
import type { Auth } from "../auth/useAuth";
import { Modal } from "./Modal";

type View = "signin" | "signup" | "reset" | "code";

const TITLES: Record<View, string> = {
  signin: "Inicia sesión",
  signup: "Crea tu cuenta",
  reset: "Recupera tu contraseña",
  code: "Entra con un código",
};

export function SignInScreen({ auth }: Readonly<{ auth: Auth }>) {
  const form = auth.form;
  const [view, setView] = useState<View>(auth.screen === "signup" ? "signup" : "signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!form) return null;

  const go = (next: View) => {
    setView(next);
    setError("");
    setNotice("");
    setPassword("");
  };

  const run = (action: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!looksLikeEmail(email)) {
      setError("Escribe un correo válido.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPassword("");
      setBusy(false);
    }
  };

  const providers = form.connections.length > 0 && (view === "signin" || view === "signup") && (
    <div className="signin-providers">
      {form.connections.map((c) => (
        <button key={c.connection} type="button" className="secondary signin-provider" disabled={busy} onClick={() => void auth.federated(c.connection)}>
          Continuar con {c.label}
        </button>
      ))}
    </div>
  );

  const emailField = (
    <input className="dialog-input" type="email" name="email" autoComplete="email" aria-label="Correo" placeholder="Correo" data-autofocus=""
      value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy || (view === "code" && codeSent)} />
  );

  let body: React.ReactNode = null;
  if ((view === "signin" || view === "signup") && form.realm) {
    const signup = view === "signup";
    body = (
      <form className="signin-form" onSubmit={run(() => (signup ? auth.register(email, password) : auth.withPassword(email, password)))}>
        {emailField}
        <input className="dialog-input" type="password" name="password" autoComplete={signup ? "new-password" : "current-password"} aria-label="Contraseña" placeholder="Contraseña"
          value={password} onChange={(e) => setPassword(e.target.value)} disabled={busy} />
        <button type="submit" className="signin" disabled={busy || !email || !password}>{signup ? "Crear cuenta" : "Iniciar sesión"}</button>
      </form>
    );
  } else if (view === "reset") {
    body = (
      <form className="signin-form" onSubmit={run(async () => {
        await auth.resetPassword(email);
        setNotice(RESET_SENT);
      })}>
        {emailField}
        <button type="submit" className="signin" disabled={busy || !email}>Enviar enlace</button>
      </form>
    );
  } else if (view === "code") {
    body = (
      <form className="signin-form" onSubmit={run(async () => {
        if (!codeSent) {
          await auth.sendCode(email);
          setCodeSent(true);
          setNotice("Te enviamos un código. Escríbelo aquí.");
        } else await auth.withCode(email, code);
      })}>
        {emailField}
        {codeSent && (
          <input className="dialog-input" name="code" inputMode="numeric" autoComplete="one-time-code" aria-label="Código" placeholder="Código"
            value={code} onChange={(e) => setCode(e.target.value)} disabled={busy} />
        )}
        <button type="submit" className="signin" disabled={busy || !email || (codeSent && !code.trim())}>{codeSent ? "Entrar" : "Enviar código"}</button>
        {codeSent && <button type="button" className="link" disabled={busy} onClick={() => { setCodeSent(false); setCode(""); setNotice(""); }}>Enviar otro código</button>}
      </form>
    );
  }

  return (
    <Modal label={TITLES[view]} className="sheet signin-screen" onClose={auth.closeScreen}>
      <h2>{TITLES[view]}</h2>
      {providers}
      {providers && body && <div className="signin-or"><span>o</span></div>}
      {body}
      {notice && <p className="dialog-description signin-notice" role="status">{notice}</p>}
      {error && <p className="dialog-error signin-error" role="alert">{error}</p>}
      <div className="signin-links">
        {view === "signin" && form.realm && <button type="button" className="link" onClick={() => go("reset")}>Olvidé mi contraseña</button>}
        {view === "signin" && form.code && <button type="button" className="link" onClick={() => go("code")}>Entrar con un código por correo</button>}
        {view === "signin" && <button type="button" className="link" onClick={() => go("signup")}>Crear cuenta</button>}
        {view !== "signin" && <button type="button" className="link" onClick={() => go("signin")}>{view === "signup" ? "Ya tengo cuenta" : "Volver"}</button>}
      </div>
    </Modal>
  );
}

export function VerifyEmail({ auth }: Readonly<{ auth: Auth }>) {
  const [busy, setBusy] = useState(false);
  if (auth.state.status !== "verifyEmail") return null;
  const { email, note } = auth.state;
  return (
    <Modal label="Confirma tu correo" className="sheet signin-screen" onClose={() => void auth.signOut()}>
      <h2>Confirma tu correo</h2>
      <p className="dialog-description">
        Te enviamos un mensaje{email ? ` a ${email}` : ""}. Abre el enlace que trae para confirmar tu dirección y luego vuelve aquí.
      </p>
      {note && <p className="dialog-error" role="status">{note}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void auth.signOut()}>Cerrar sesión</button>
        <button type="button" className="signin" data-autofocus="" disabled={busy} onClick={() => {
          setBusy(true);
          void auth.confirmEmail().finally(() => setBusy(false));
        }}>Ya lo confirmé</button>
      </div>
    </Modal>
  );
}
