import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ago } from "../connections/format";
import { typeOf } from "../connections/registry";
import { localServer, type Connection } from "../dashboard/server";
import type { SharingApi } from "../sharing/api";
import { LIMITS, type CreatedRunner, type RunnerSummary } from "../sharing/contract";
import { RUNNER_TOKEN_ENV, runnerConfig, servable } from "../sharing/runnerConfig";
import { message } from "./connections/CredentialForm";
import { ServiceMark } from "./connections/marks";
import { ServerIcon } from "./icons";
import "./runners.css";

export interface RunnersProps {
  api: Pick<SharingApi, "runners" | "createRunner" | "deleteRunner">;
  /** The sharing server URL written in the config file. */
  server: string;
}

const REFRESH_MS = 10_000;

function stateLine(r: RunnerSummary): string {
  if (r.online) return "Conectado";
  return r.lastSeenAt ? `Desconectado · visto ${ago(r.lastSeenAt)}` : "Desconectado · nunca se conectó";
}

/** The Nodos section of Settings: the person's runners, adding one and removing one. */
export function Runners({ api, server }: Readonly<RunnersProps>) {
  const [runners, setRunners] = useState<RunnerSummary[] | null>(null);
  const [local, setLocal] = useState<Connection[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<CreatedRunner | null>(null);

  const loads = useRef(0);
  const reload = useCallback(() => {
    const mine = ++loads.current;
    api.runners().then(
      (list) => {
        if (mine !== loads.current) return;
        setRunners(list);
        setError(null);
      },
      (e) => mine === loads.current && setError(message(e)),
    );
  }, [api]);
  useEffect(() => {
    reload();
    const timer = setInterval(reload, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);
  useEffect(() => {
    localServer().listConnections().then(setLocal, () => setLocal([]));
  }, []);
  const names = useMemo(() => new Map(local.map((c) => [c.id, c.name])), [local]);

  return (
    <div className="runners">
      <p className="ai-intro">
        Un nodo actualiza tus pizarras compartidas cuando Trama está cerrada en este computador. Corre en tu red con <code>trama-island serve</code> y las credenciales se quedan en su equipo.
      </p>
      {created && (
        <Created
          runner={created}
          server={server}
          local={local}
          onDone={() => {
            setCreated(null);
            reload();
          }}
        />
      )}
      {adding && (
        <NewRunner
          api={api}
          onCreated={(r) => {
            setAdding(false);
            setCreated(r);
            reload();
          }}
          onCancel={() => setAdding(false)}
        />
      )}
      {!adding && !created && (
        <button className="primary small runners-add" onClick={() => setAdding(true)}>
          Agregar nodo
        </button>
      )}
      {error && (
        <p className="ai-error" role="alert">
          {error}{" "}
          <button className="link" onClick={reload}>
            Reintentar
          </button>
        </p>
      )}
      {runners === null && !error && <p className="ai-muted">Abriendo nodos…</p>}
      {runners?.length === 0 && <p className="ai-muted">Sin nodos todavía.</p>}
      {runners?.map((r) => (
        <RunnerRow
          key={r.id}
          runner={r}
          names={names}
          remove={async () => {
            await api.deleteRunner(r.id);
            setRunners((list) => list?.filter((x) => x.id !== r.id) ?? null);
            reload();
          }}
        />
      ))}
    </div>
  );
}

function RunnerRow({ runner, names, remove }: Readonly<{ runner: RunnerSummary; names: Map<string, string>; remove: () => Promise<void> }>) {
  const [step, setStep] = useState<"idle" | "confirm" | "working">("idle");
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setStep("working");
    setError(null);
    try {
      await remove();
    } catch (e) {
      setError(message(e));
      setStep("confirm");
    }
  };
  return (
    <section className={runner.online ? "app-row on" : "app-row"} aria-label={runner.name}>
      <span className={runner.online ? "runner-mark on" : "runner-mark"}>
        <ServerIcon />
      </span>
      <div className="app-main">
        <span className="app-name">{runner.name}</span>
        <span className="app-sub">
          <span className={runner.online ? "ai-ok" : "ai-no"} />
          {stateLine(runner)}
        </span>
        {runner.connections.length > 0 && (
          <ul className="runner-conns" aria-label="Conexiones que atiende">
            {runner.connections.map((c) => (
              <li key={c.id} title={names.has(c.id) ? typeOf(c.type).label : c.id}>
                <ServiceMark type={c.type} size={16} />
                {names.get(c.id) ?? `${typeOf(c.type).label} · no está en este computador`}
              </li>
            ))}
          </ul>
        )}
        {step !== "idle" && (
          <div className="reset-confirm" role="alertdialog" aria-label={`Quitar ${runner.name}`}>
            <p>Sus consultas vuelven a actualizarse solo desde este computador.</p>
            <span className="confirm-actions">
              <button className="danger" autoFocus disabled={step === "working"} onClick={confirm}>
                {step === "working" ? "Quitando…" : "Quitar nodo"}
              </button>
              <button className="link" disabled={step === "working"} onClick={() => setStep("idle")}>
                Cancelar
              </button>
            </span>
          </div>
        )}
        {error && (
          <p className="ai-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="app-actions">
        {step === "idle" && (
          <button className="link" onClick={() => setStep("confirm")}>
            Quitar
          </button>
        )}
      </div>
    </section>
  );
}

function NewRunner({ api, onCreated, onCancel }: Readonly<{ api: RunnersProps["api"]; onCreated: (r: CreatedRunner) => void; onCancel: () => void }>) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => nameField.current?.focus(), []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.createRunner(name.trim()));
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <form className="runner-panel" aria-label="Agregar nodo" onSubmit={submit}>
      <label className="runner-label">
        <span>Nombre del nodo</span>
        <input ref={nameField} className="dialog-input" value={name} maxLength={80} placeholder="Servidor de la bodega" onChange={(e) => setName(e.target.value)} />
      </label>
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <span className="runner-actions">
        <button type="submit" className="primary small" disabled={busy || !name.trim()}>
          {busy ? "Creando…" : "Crear nodo"}
        </button>
        <button type="button" className="link" disabled={busy} onClick={onCancel}>
          Cancelar
        </button>
      </span>
    </form>
  );
}

function Created({ runner, server, local, onDone }: Readonly<{ runner: CreatedRunner; server: string; local: Connection[]; onDone: () => void }>) {
  const choices = useMemo(() => local.filter(servable), [local]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const config = useMemo(() => runnerConfig(server, choices.filter((c) => picked.has(c.id))), [server, choices, picked]);
  const toggle = (id: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <section className="runner-panel" aria-label={`Nodo ${runner.name}`}>
      <h3>Clave de «{runner.name}»</h3>
      <p className="ai-muted">Cópiala ahora: no se vuelve a mostrar.</p>
      <div className="runner-copy">
        <code className="runner-token">{runner.token}</code>
        <CopyButton text={runner.token} label="Copiar clave" done="Clave copiada" />
      </div>
      <h3>Archivo de configuración</h3>
      {choices.length ? (
        <>
          <p className="ai-muted">Marca las conexiones que atiende el nodo. Cada secreto va en una variable de entorno de su equipo, nunca en el archivo.</p>
          <div className="runner-choices">
            {choices.map((c) => (
              <label key={c.id} className="runner-choice">
                <input type="checkbox" checked={picked.has(c.id)} disabled={!picked.has(c.id) && picked.size >= LIMITS.maxRunnerConnections} onChange={() => toggle(c.id)} />
                <ServiceMark type={c.type} size={18} />
                <span>{c.name}</span>
                <span className="app-sub">{typeOf(c.type).label}</span>
              </label>
            ))}
          </div>
          <div className="runner-copy">
            {picked.size ? <pre className="runner-config">{config}</pre> : <p className="ai-muted runner-empty">Marca al menos una conexión.</p>}
            <CopyButton text={config} label="Copiar archivo" done="Archivo copiado" disabled={!picked.size} />
          </div>
          <p className="ai-muted">
            Guárdalo como <code>nodo.toml</code> en el equipo del nodo y ejecuta <code>trama-island serve --config nodo.toml</code> con la clave en la variable <code>{RUNNER_TOKEN_ENV}</code>.
          </p>
        </>
      ) : (
        <p className="ai-muted">Este computador no tiene conexiones que un nodo pueda atender.</p>
      )}
      <span className="runner-actions">
        <button className="primary small" onClick={onDone}>
          Listo
        </button>
      </span>
    </section>
  );
}

function CopyButton({ text, label, done, disabled = false }: Readonly<{ text: string; label: string; done: string; disabled?: boolean }>) {
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setResult({ text, ok: true }),
      () => setResult({ text, ok: false }),
    );
  let caption = label;
  if (result?.text === text) caption = result.ok ? done : "No se pudo copiar";
  return (
    <button type="button" className="secondary small" disabled={disabled} onClick={() => void copy()}>
      {caption}
    </button>
  );
}
