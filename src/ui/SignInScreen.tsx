import { useState, type FormEvent, type ReactNode } from "react";
import { OTPInput, REGEXP_ONLY_DIGITS } from "input-otp";
import { looksLikeEmail, RESET_SENT } from "../auth/auth0";
import type { Auth } from "../auth/useAuth";
import { BRAND } from "../brand";
import { openExternal } from "./external";
import { TramaMark } from "./Logo";
import { ProviderLogo } from "./ProviderLogo";

type View = "enter" | "reset" | "code";

const TITLES: Record<View, string> = {
  enter: "Accede a Trama",
  reset: "Recupera tu contraseña",
  code: "Entra con un código",
};

export type AccessAuth = Pick<Auth, "state" | "form" | "federated" | "withPassword" | "resetPassword" | "sendCode" | "withCode" | "signIn" | "cancel" | "confirmEmail" | "signOut">;

/** A full window with no close button: without a session there is no app behind it. */
/** Digits in the code the provider e-mails. */
export const CODE_LENGTH = 6;

/** Module-level so the ref is stable and focuses only on mount. */
export const focusOnMount = (el: HTMLElement | null) => el?.focus();

export function AccessFrame({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="access">
      <div className="access-drag" data-tauri-drag-region />
      <main className="access-panel" aria-label={label}>
        <TramaMark size={40} />
        {children}
      </main>
    </div>
  );
}

function Legal() {
  const link = (path: string, text: string) => (
    <a href={`${BRAND.site}/${path}`} onClick={(e) => {
      e.preventDefault();
      openExternal(e.currentTarget.href);
    }}>{text}</a>
  );
  return <p className="access-legal">Al continuar aceptas los {link("terms", "Términos")} y la {link("privacy", "Política de privacidad")}.</p>;
}

export function SignInScreen({ auth }: Readonly<{ auth: AccessAuth }>) {
  const form = auth.form;
  const [view, setView] = useState<View>("enter");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const pending = auth.state.status === "pending";
  const note = !tried && auth.state.status === "signedOut" ? auth.state.note : undefined;
  const locked = busy || pending;

  const go = (next: View) => {
    setView(next);
    setError("");
    setNotice("");
    setPassword("");
  };

  const run = (action: () => Promise<void>) => async (e?: FormEvent) => {
    e?.preventDefault();
    if (locked) return;
    setTried(true);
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

  const emailField = (
    <input className="dialog-input" type="email" name="email" autoComplete="email" aria-label="Correo" placeholder="Correo" ref={focusOnMount}
      value={email} onChange={(e) => setEmail(e.target.value)} disabled={locked || (view === "code" && codeSent)} />
  );

  let body: ReactNode;
  if (!form) {
    body = (
      <button type="button" className="signin access-wide" ref={focusOnMount} disabled={locked} onClick={() => {
        setTried(true);
        void auth.signIn();
      }}>Continuar</button>
    );
  } else if (view === "enter") {
    const providers = form.connections.length > 0 && (
      <div className="signin-providers">
        {form.connections.map((c) => (
          <button key={c.connection} type="button" className="secondary signin-provider" disabled={locked} onClick={() => {
            setTried(true);
            void auth.federated(c.connection);
          }}>
            <ProviderLogo label={c.label} connection={c.connection} />
            <span>Continuar con {c.label}</span>
          </button>
        ))}
      </div>
    );
    body = (
      <>
        {providers}
        {providers && form.realm && <div className="signin-or"><span>o</span></div>}
        {form.realm && (
          <form className="signin-form" onSubmit={run(() => auth.withPassword(email, password))}>
            {emailField}
            <input className="dialog-input" type="password" name="password" autoComplete="current-password" aria-label="Contraseña" placeholder="Contraseña"
              value={password} onChange={(e) => setPassword(e.target.value)} disabled={locked} />
            <button type="submit" className="signin" disabled={locked || !email || !password}>Continuar</button>
          </form>
        )}
      </>
    );
  } else if (view === "reset") {
    body = (
      <form className="signin-form" onSubmit={run(async () => {
        await auth.resetPassword(email);
        setNotice(RESET_SENT);
      })}>
        {emailField}
        <button type="submit" className="signin" disabled={locked || !email}>Enviar enlace</button>
      </form>
    );
  } else {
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
          <OTPInput name="code" maxLength={CODE_LENGTH} pattern={REGEXP_ONLY_DIGITS} inputMode="numeric" autoComplete="one-time-code" aria-label="Código"
            value={code} onChange={setCode} disabled={locked} ref={focusOnMount} containerClassName="code-slots"
            onComplete={(value: string) => void run(() => auth.withCode(email, value))()}
            render={({ slots }) => slots.map((slot, i) => (
              <div key={i} className={slot.isActive ? "code-slot active" : "code-slot"}>{slot.char}{slot.hasFakeCaret && <span className="code-caret" />}</div>
            ))} />
        )}
        <button type="submit" className="signin" disabled={locked || !email || (codeSent && code.length !== CODE_LENGTH)}>{codeSent ? "Entrar" : "Enviar código"}</button>
        {codeSent && <button type="button" className="link" disabled={locked} onClick={() => { setCodeSent(false); setCode(""); setNotice(""); }}>Enviar otro código</button>}
      </form>
    );
  }

  const message = error || note;
  return (
    <AccessFrame label={TITLES[view]}>
      <h1>{TITLES[view]}</h1>
      {body}
      {pending && (
        <output className="access-pending">
          <span className="dot busy" />
          {"Continúa en el navegador"}
          <button type="button" className="link" onClick={auth.cancel}>Cancelar</button>
        </output>
      )}
      {notice && <output className="dialog-description signin-notice">{notice}</output>}
      {message && <p className="dialog-error signin-error" role="alert">{message}</p>}
      {form && !pending && (
        <div className="signin-links">
          {view === "enter" && form.realm && <button type="button" className="link" onClick={() => go("reset")}>Olvidé mi contraseña</button>}
          {view === "enter" && form.code && <button type="button" className="link" onClick={() => go("code")}>Entrar con un código por correo</button>}
          {view !== "enter" && <button type="button" className="link" onClick={() => go("enter")}>Volver</button>}
        </div>
      )}
      <Legal />
    </AccessFrame>
  );
}

export function VerifyEmail({ auth }: Readonly<{ auth: AccessAuth }>) {
  const [busy, setBusy] = useState(false);
  if (auth.state.status !== "verifyEmail") return null;
  const { email, note } = auth.state;
  return (
    <AccessFrame label="Confirma tu correo">
      <h1>Confirma tu correo</h1>
      <p className="dialog-description">
        Te enviamos un mensaje{email ? ` a ${email}` : ""}. Abre el enlace que trae para confirmar tu dirección y luego vuelve aquí.
      </p>
      {note && <output className="dialog-error">{note}</output>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void auth.signOut()}>Cerrar sesión</button>
        <button type="button" className="signin" ref={focusOnMount} disabled={busy} onClick={() => {
          setBusy(true);
          void auth.confirmEmail().finally(() => setBusy(false));
        }}>Ya lo confirmé</button>
      </div>
    </AccessFrame>
  );
}
