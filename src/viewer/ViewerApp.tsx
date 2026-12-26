import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readAppearance, resolve, setAppearance } from "../theme";
import { sharingApi } from "../sharing/api";
import type { Info } from "../sharing/contract";
import { GateCard, SharedView } from "../ui/sharing/SharedView";
import { beginLogin, CALLBACK_PATH, completeLogin, forgetToken, hasSession, keepToken, landingPath, SIGNED_OUT_PATH, signOut, silentAllowed, viewerToken } from "./auth";
import { shareIdOf, signInMethod, signInStep, type Gate } from "./gate";
import { CONSOLE_PATH, IslandsConsole } from "./IslandsConsole";
import { ViewerSignIn } from "./ViewerSignIn";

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

function GateMessage({ error, path }: Readonly<{ error: string | null; path: string }>) {
  if (error) return <><h1>No se pudo abrir la pizarra</h1><p className="shared-muted">{error}</p></>;
  if (path === CALLBACK_PATH) return <p className="shared-muted">Terminando el inicio de sesión…</p>;
  if (path === SIGNED_OUT_PATH) return <h1>Cerraste la sesión</h1>;
  return <><h1>No encontramos esta pizarra</h1><p className="shared-muted">Revisa el enlace.</p></>;
}

function SilentSignIn({ run }: Readonly<{ run: () => void }>) {
  useEffect(run, [run]);
  return <p className="shared-muted" aria-busy="true">Abriendo tu sesión…</p>;
}

function signInLead(expired: boolean | undefined, path: string) {
  if (expired) return "Tu sesión venció.";
  return path === CONSOLE_PATH ? "Inicia sesión para administrar las islas de tu organización." : "Esta pizarra necesita una sesión.";
}

/** The web viewer of shared boards (`/<shareId>`, read-only, live) and the islands console (`/islands`). */
export function ViewerApp() {
  const api = useMemo(() => sharingApi(location.origin, () => viewerToken()), []);
  const [info, setInfo] = useState<Info | null>(null);
  const [session, setSession] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [path, setPath] = useState(() => landingPath(location.pathname));
  const [consoleExpired, setConsoleExpired] = useState(false);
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
    if (path === CONSOLE_PATH) document.title = "Islas · Trama";
  }, [shareId, path]);

  const expireConsole = useCallback(() => {
    forgetToken();
    setConsoleExpired(true);
    setSession((n) => n + 1);
  }, []);

  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);
  const silent = useCallback(() => {
    if (info?.login) beginLogin(info.login, path, { silent: true }).catch(fail);
  }, [info, path, fail]);

  const signIn = (gate: Extract<Gate, { kind: "signIn" }>) => {
    if (signInStep(gate, silentAllowed(), viewerToken() !== null) === "silent") return <GateCard><SilentSignIn run={silent} /></GateCard>;
    if (gate.method === "oidc" && info?.login) return (
      <ViewerSignIn login={info.login} path={path} expired={gate.expired} onSession={() => setSession((n) => n + 1)} />
    );
    const lead = signInLead(gate.expired, path);
    if (gate.method === "dev" && info) return (
      <GateCard>
        <h1>{lead}</h1>
        <DevSignIn info={info} onToken={() => setSession((n) => n + 1)} />
      </GateCard>
    );
    return (
      <GateCard>
        <h1>{lead}</h1>
        <p className="shared-muted">Este servidor no tiene inicio de sesión configurado.</p>
      </GateCard>
    );
  };

  if (path === CONSOLE_PATH && !error) {
    if (!info) return <div className="shared-gate" aria-busy="true" />;
    if (!info.platformApiUrl) return <GateCard><h1>Este servidor no tiene la consola de islas</h1></GateCard>;
    if (!viewerToken()) return signIn({ kind: "signIn", method: signInMethod(info), expired: consoleExpired });
    return (
      <IslandsConsole
        key={session}
        platform={info.platformApiUrl}
        onExpired={expireConsole}
        actions={
          <>
            {(info.login || info.devAuth) && (
              <button type="button" className="text-button" onClick={() => signOut(info.login, path).catch(fail)}>Cerrar sesión</button>
            )}
            <ThemeButton />
          </>
        }
      />
    );
  }

  if (error || !shareId || path === CALLBACK_PATH) {
    return <GateCard><GateMessage error={error} path={path} /></GateCard>;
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
