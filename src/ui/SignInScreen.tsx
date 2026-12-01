import { useState, type FormEvent, type ReactNode } from "react";
import { OTPInput, REGEXP_ONLY_DIGITS } from "input-otp";
import { looksLikeEmail } from "../auth/auth0";
import type { Auth } from "../auth/useAuth";
import { BRAND } from "../brand";
import { openExternal } from "./external";
import { TramaMark } from "./Logo";
import { ProviderLogo } from "./ProviderLogo";
import { WINDOWS_CHROME, WindowControls } from "./WindowControls";

export type AccessAuth = Pick<Auth, "state" | "form" | "federated" | "sendCode" | "withCode" | "signIn" | "cancel" | "confirmEmail" | "signOut">;

/** Digits in the code the provider e-mails. */
export const CODE_LENGTH = 6;
const SLOT_KEYS = Array.from({ length: CODE_LENGTH }, (_, i) => `digit-${i + 1}`);

/** Module-level so the ref is stable and focuses only on mount. */
export const focusOnMount = (el: HTMLElement | null) => el?.focus();

export function AccessBar() {
  return <div className="access-drag" data-tauri-drag-region>{WINDOWS_CHROME && <WindowControls />}</div>;
}

export function AccessFrame({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="access">
      <AccessBar />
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

/** A full window with no close button: without a session there is no app behind it. */
export function SignInScreen({ auth }: Readonly<{ auth: AccessAuth }>) {
  const form = auth.form;
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const pending = auth.state.status === "pending";
  const note = !tried && auth.state.status === "signedOut" ? auth.state.note : undefined;
  const locked = busy || pending;

  const run = async (action: () => Promise<void>) => {
    if (locked) return;
    setTried(true);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    const to = email.trim();
    if (!looksLikeEmail(to)) {
      setTried(true);
      setError("Escribe un correo válido.");
      return;
    }
    void run(async () => {
      await auth.sendCode(to);
      setCode("");
      setSentTo(to);
    });
  };

  const enter = (to: string, value: string) => void run(() => auth.withCode(to, value));

  const resend = (to: string) => void run(async () => {
    await auth.sendCode(to);
    setCode("");
    setNotice("Te enviamos un código nuevo.");
  });

  const otherEmail = () => {
    setSentTo(null);
    setCode("");
    setError("");
    setNotice("");
  };

  let title = "Accede a Trama";
  let body: ReactNode;
  if (!form) {
    body = (
      <button type="button" className="signin access-wide" ref={focusOnMount} disabled={locked} onClick={() => {
        setTried(true);
        void auth.signIn();
      }}>Continuar</button>
    );
  } else if (sentTo) {
    title = "Revisa tu correo";
    body = (
      <form className="signin-form" onSubmit={(e) => {
        e.preventDefault();
        enter(sentTo, code);
      }}>
        <OTPInput name="code" maxLength={CODE_LENGTH} pattern={REGEXP_ONLY_DIGITS} inputMode="numeric" autoComplete="one-time-code" aria-label="Código"
          value={code} onChange={setCode} disabled={locked} ref={focusOnMount} containerClassName="code-slots"
          onComplete={(value: string) => enter(sentTo, value)}
          render={({ slots }) => SLOT_KEYS.map((key, i) => (
            <div key={key} className={slots[i].isActive ? "code-slot active" : "code-slot"}>{slots[i].char}{slots[i].hasFakeCaret && <span className="code-caret" />}</div>
          ))} />
        <p className="dialog-description signin-sent">Te enviamos un código a <strong>{sentTo}</strong>.</p>
        <button type="submit" className="signin" disabled={locked || code.length !== CODE_LENGTH}>Entrar</button>
      </form>
    );
  } else {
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
        {providers && form.code && <div className="signin-or"><span>o</span></div>}
        {form.code && (
          <form className="signin-form" noValidate onSubmit={send}>
            <input className="dialog-input" type="email" name="email" autoComplete="email" aria-label="Correo" placeholder="Correo" ref={focusOnMount}
              value={email} onChange={(e) => setEmail(e.target.value)} disabled={locked} />
            <button type="submit" className="signin" disabled={locked || !email.trim()}>Continuar</button>
          </form>
        )}
      </>
    );
  }

  const message = error || note;
  return (
    <AccessFrame label={title}>
      <h1>{title}</h1>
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
      {form && sentTo && (
        <div className="signin-links">
          <button type="button" className="link" disabled={locked} onClick={() => resend(sentTo)}>Enviar otro código</button>
          <button type="button" className="link" disabled={busy} onClick={otherEmail}>Usar otro correo</button>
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
