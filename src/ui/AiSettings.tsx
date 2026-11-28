import { useEffect, useState, useSyncExternalStore } from "react";
import { APPS, byProvider, connected, type AiApps, type AppInfo, type AppStatus } from "../ai/apps";
import { AppMark } from "./AppMark";

export function AiSettings({ apps }: { apps: AiApps }) {
  const snap = useSyncExternalStore(apps.subscribe, apps.get);
  useEffect(() => {
    void apps.detect();
    return () => apps.unwatch();
  }, [apps]);
  const active = apps.activeApp();

  return (
    <div className="ai-list">
      <p className="ai-intro">
        Trama no usa claves ni llama a modelos: tu app de IA, con tu plan, dibuja en Trama mediante su servidor MCP.
        {snap.simulated && " (Navegador: apps simuladas.)"}
      </p>
      {byProvider(APPS).map((g) => (
        <section key={g.id} className="provider" aria-label={g.name}>
          <h3 className="provider-name">{g.name}</h3>
          {g.apps.map((info) => (
            <AppRow key={info.id} info={info} apps={apps} s={snap.status?.find((x) => x.id === info.id)} active={active === info.id} />
          ))}
        </section>
      ))}
      <button className="link" onClick={() => apps.detect()} disabled={snap.detecting}>
        {snap.detecting ? "Buscando…" : "Volver a buscar"}
      </button>
    </div>
  );
}

function statusLine(info: AppInfo, s: AppStatus | undefined): string {
  if (!s) return "Buscando…";
  if (!s.installed) return "No instalado";
  const parts = ["Instalado"];
  if (s.version) parts.push(s.version);
  if (s.signedIn === true) parts.push(s.account ? `sesión de ${s.account}` : "sesión iniciada");
  if (s.signedIn === false) parts.push("sin sesión");
  if (info.kind === "chat" && s.signedIn === null) parts.push("la sesión se ve en la app");
  return parts.join(" · ");
}

function AppRow({ info, apps, s, active }: { info: AppInfo; apps: AiApps; s?: AppStatus; active: boolean }) {
  const snap = useSyncExternalStore(apps.subscribe, apps.get);
  const busy = snap.busy[info.id];
  const isOn = connected(s);
  const error = snap.error?.id === info.id ? snap.error.message : null;
  const backup = snap.backup?.id === info.id ? snap.backup.path : null;
  const [justConnected, setJustConnected] = useState(false);

  return (
    <section className={isOn ? "app-row on" : "app-row"} aria-label={info.name}>
      <AppMark id={info.id} dim={!!s && !s.installed} />
      <div className="app-main">
        <div className="app-head">
          <span className="app-name">{info.name}</span>
          {isOn && <span className="app-pill ok">Trama conectado</span>}
          {s?.registration === "other" && <span className="app-pill">Apunta a otra copia de Trama</span>}
          {active && <span className="app-pill">Recibe tus mensajes</span>}
        </div>
        <div className="app-sub">{statusLine(info, s)}</div>
        {s && !s.installed && <InstallHint info={info} apps={apps} />}
        {justConnected && isOn && s?.needsRestart && (
          <p className="app-note">Cierra y vuelve a abrir {info.name} para que cargue Trama.</p>
        )}
        {backup && <p className="app-note">Copia de seguridad de su configuración: <code>{backup}</code></p>}
        {error && (
          <p className="ai-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="app-actions">
        {s?.installed && info.login && s.signedIn === false && (
          <button className="secondary small" disabled={!!busy} onClick={() => apps.login(info.id)}>
            Iniciar sesión
          </button>
        )}
        {s?.installed && !isOn && (
          <button
            className="primary small"
            disabled={!!busy}
            onClick={async () => {
              await apps.connect(info.id);
              setJustConnected(true);
            }}
          >
            {busy === "connect" ? "Conectando…" : s.registration === "other" ? "Actualizar" : "Conectar"}
          </button>
        )}
        {isOn && !active && (
          <button className="link" onClick={() => apps.setActive(info.id)}>
            Enviarle mis mensajes
          </button>
        )}
        {(isOn || s?.registration === "other") && (
          <button className="link" disabled={!!busy} onClick={() => apps.disconnect(info.id)}>
            {busy === "disconnect" ? "Quitando…" : "Quitar"}
          </button>
        )}
      </div>
    </section>
  );
}

export function InstallHint({ info, apps }: { info: AppInfo; apps: AiApps }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!info.install) return;
    await navigator.clipboard.writeText(info.install).catch(() => {});
    setCopied(true);
    apps.watch((s) => !!s.status?.find((x) => x.id === info.id)?.installed);
  };
  return (
    <div className="install">
      {info.install ? (
        <>
          <code className="install-cmd">{info.install}</code>
          <button className="link" onClick={copy}>
            {copied ? "Copiado · pégalo en la terminal" : "Copiar"}
          </button>
        </>
      ) : null}
      <button
        className="link"
        onClick={() => {
          void apps.openPage(info.page);
          apps.watch((s) => !!s.status?.find((x) => x.id === info.id)?.installed);
        }}
      >
        {info.install ? "Instrucciones oficiales" : "Descargar"}
      </button>
    </div>
  );
}
