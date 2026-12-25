import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readAppearance, resolve, setAppearance } from "../theme";
import { sharingApi } from "../sharing/api";
import type { Info, LoginConfig } from "../sharing/contract";
import { SharedView } from "../ui/sharing/SharedView";
import { TramaMark } from "../ui/Logo";
import { Legal } from "../ui/Legal";
import { MailLogo, ProviderLogo } from "../ui/ProviderLogo";
import { beginLogin, CALLBACK_PATH, EMAIL_CONNECTION, takeNotice, completeLogin, hasSession, keepToken, SIGNED_OUT_PATH, signedOutReturn, signOut, silentAllowed, viewerToken } from "./auth";
import { shareIdOf, signInStep, type Gate } from "./gate";

const ContrastIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="8" cy="8" r="5.8" />
    <path d="M8 2.2v11.6a5.8 5.8 0 0 0 0-11.6z" fill="currentColor" />
  </svg>
);

function ThemeButton() {
  const [night, setNight] = useState(() => resolve(readAppearance()) === "night");
  return (
    <button className="icon" aria-label={night ? "Modo día" : "Modo noche"} title={night ? "Modo día" : "Modo noche"} onClick={() => {
      setAppearance(document.documentElement, night ? "day" : "night");
      setNight(!night);
    }}>
      <ContrastIcon />
    </button>
  );
}

function DevSignIn({ info, onToken }: Readonly<{ info: Info; onToken: () => void }>) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const api = useMemo(() => sharingApi(location.origin, () => null), []);
  const input = useFocusOnMount<HTMLInputElement>();
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      const clean = email.trim().toLowerCase();
      if (!clean.includes("@")) return setError("Escribe un correo.");
      api.devToken({ sub: `dev:${clean}`, email: clean, name: clean.split("@")[0], tenant: clean.split("@")[1] }).then((t) => {
        keepToken(t.accessToken, Date.now() + t.expiresIn * 1000);
        onToken();
      }, (err: unknown) => setError(err instanceof Error ? err.message : String(err)));
    }}>
      <p className="shared-muted">Solo en desarrollo: el servidor {info.publicBaseUrl} entrega su propio token.</p>
      <label>Correo<input ref={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <button type="submit" className="signin">Entrar en desarrollo</button>
      {error && <p className="shared-muted" role="alert">{error}</p>}
    </form>
  );
}

function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => ref.current?.focus(), []);
  return ref;
}

/** One sign-in at a time: a second click while the first redirect is being prepared does nothing. */
export function OidcSignIn({ login, begin }: Readonly<{ login: LoginConfig; begin: (connection?: string) => Promise<void> }>) {
  const ref = useFocusOnMount<HTMLButtonElement>();
  const [busy, setBusy] = useState(false);
  const [notice] = useState(takeNotice);
  const start = (connection?: string) => {
    if (busy) return;
    setBusy(true);
    begin(connection).catch(() => setBusy(false));
  };
  const providers = login.connections ?? [];
  const note = notice && <output className="dialog-description signin-notice">{notice}</output>;
  if (providers.length === 0 && !login.passwordless) return <>{note}<button ref={ref} className="signin" disabled={busy} onClick={() => start()}>Iniciar sesión</button><Legal /></>;
  return (
    <>
      {note}
      <div className="signin-providers">
        {providers.map((c, i) => (
          <button key={c.connection} ref={i === 0 ? ref : undefined} type="button" className="secondary signin-provider" disabled={busy} onClick={() => start(c.connection)}>
            <ProviderLogo label={c.label} connection={c.connection} />
            <span>Continuar con {c.label}</span>
          </button>
        ))}
        {login.passwordless && (
          <button ref={providers.length === 0 ? ref : undefined} type="button" className="secondary signin-provider" disabled={busy} onClick={() => start(EMAIL_CONNECTION)}>
            <MailLogo />
            <span>Continuar con correo</span>
          </button>
        )}
      </div>
      <Legal />
    </>
  );
}

function GateMessage({ error, path, back }: Readonly<{ error: string | null; path: string; back: string | null }>) {
  if (error) return <><h1>No se pudo abrir la pizarra</h1><p className="shared-muted">{error}</p></>;
  if (path === CALLBACK_PATH) return <p className="shared-muted">Terminando el inicio de sesión…</p>;
  if (path === SIGNED_OUT_PATH) return <><h1>Cerraste la sesión</h1>{back && <a className="signin" href={back}>Volver a la pizarra</a>}</>;
  return <><h1>No encontramos esta pizarra</h1><p className="shared-muted">Revisa el enlace.</p></>;
}

function SilentSignIn({ run }: Readonly<{ run: () => void }>) {
  useEffect(run, [run]);
  return <p className="shared-muted" aria-busy="true">Abriendo tu sesión…</p>;
}

/** The web viewer of shared boards: `/<shareId>`, read-only, live. */
export function ViewerApp() {
  const api = useMemo(() => sharingApi(location.origin, () => viewerToken()), []);
  const [info, setInfo] = useState<Info | null>(null);
  const [session, setSession] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState(location.pathname);
  const shareId = shareIdOf(path);

  useEffect(() => {
    api.info().then(setInfo, () => setError("No se pudo contactar al servidor."));
  }, [api]);

  useEffect(() => {
    if (!info?.login || location.pathname !== CALLBACK_PATH) return;
    completeLogin(info.login).then(
      (back) => {
        history.replaceState(null, "", back);
        setPath(back);
        setSession((n) => n + 1);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, [info]);

  useEffect(() => {
    if (shareId) document.title = "Trama";
  }, [shareId]);

  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);
  const silent = useCallback(() => {
    if (info?.login) beginLogin(info.login, path, { silent: true }).catch(fail);
  }, [info, path, fail]);

  const signIn = (gate: Extract<Gate, { kind: "signIn" }>) => {
    if (signInStep(gate, silentAllowed()) === "silent") return <SilentSignIn run={silent} />;
    const lead = gate.expired ? "Tu sesión venció." : "Esta pizarra necesita una sesión.";
    if (gate.method === "dev" && info) return (
      <>
        <h1>{lead}</h1>
        <DevSignIn info={info} onToken={() => setSession((n) => n + 1)} />
      </>
    );
    if (gate.method === "oidc" && info?.login) return (
      <>
        <h1>{lead}</h1>
        <p className="shared-muted">Inicia sesión con tu cuenta de ModularIoT para verla.</p>
        <OidcSignIn login={info.login} begin={(connection) => beginLogin(info.login!, path, { connection }).catch((e: unknown) => {
          fail(e);
          throw e;
        })} />
      </>
    );
    return (
      <>
        <h1>{lead}</h1>
        <p className="shared-muted">Este servidor no tiene inicio de sesión configurado.</p>
      </>
    );
  };

  if (error || !shareId || path === CALLBACK_PATH) {
    const back = path === SIGNED_OUT_PATH ? signedOutReturn() : null;
    return (
      <div className="shared-gate">
        <div className="shared-gate-card">
          <TramaMark size={36} />
          <GateMessage error={error} path={path} back={back} />
        </div>
      </div>
    );
  }

  if (!info) return <div className="shared-gate" aria-busy="true" />;

  return (
    <SharedView
      api={api}
      shareId={shareId}
      info={info}
      session={session}
      signIn={signIn}
      onTitle={(t) => (document.title = `${t} · Trama`)}
      actions={
        <>
          <a href={`trama://share/${shareId}`} title="Abrir en la app de Trama (próximamente)">Abrir en Trama</a>
          {hasSession() && (info.login || info.devAuth) && (
            <button type="button" onClick={() => signOut(info.login, path).catch(fail)}>Cerrar sesión</button>
          )}
          <ThemeButton />
        </>
      }
    />
  );
}
