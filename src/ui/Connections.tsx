import { useCallback, useEffect, useState } from "react";
import {
  localServer,
  serviceAccountFromJson,
  type Connection,
  type ConnectionDraft,
  type ConnectionTest,
  type CredentialChange,
  type CredentialInput,
  type CredentialKind,
  type DataSourceKind,
} from "../dashboard/server";
import { Operations } from "./Operations";
import "./connections.css";

export const PlugIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 1.8v3M10 1.8v3M4.2 4.8h7.6v2.6a3.8 3.8 0 0 1-7.6 0zM8 11.2v3" />
  </svg>
);

const TYPES: [DataSourceKind, string][] = [
  ["POSTGREST", "PostgREST"],
  ["BIGQUERY", "BigQuery"],
];

const KIND_LABEL: Record<CredentialKind, string> = {
  NONE: "Sin credencial",
  BEARER: "Token",
  API_KEY_HEADER: "Clave en encabezado",
  API_KEY_QUERY: "Clave en la URL",
  BASIC: "Usuario y contraseña",
  SERVICE_ACCOUNT: "Cuenta de servicio",
};

const KINDS: Record<DataSourceKind, CredentialKind[]> = {
  POSTGREST: ["NONE", "BEARER", "API_KEY_HEADER", "API_KEY_QUERY", "BASIC"],
  BIGQUERY: ["SERVICE_ACCOUNT", "BEARER"],
};

const STATUS: Record<Connection["status"], { label: string; tone: string }> = {
  ok: { label: "Lista", tone: "ok" },
  missing_credential: { label: "Falta credencial", tone: "warn" },
  test_failed: { label: "Error de prueba", tone: "bad" },
};

const PLACEHOLDER: Record<DataSourceKind, string> = {
  POSTGREST: "https://datos.ejemplo.com/rest/v1",
  BIGQUERY: "proyecto.dataset",
};

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function testLine(t: ConnectionTest): string {
  if (t.success) return t.status ? `Respondió ${t.status}` : "Respondió";
  if (t.status === 401 || t.status === 403) return `El destino rechazó la credencial (${t.status})`;
  if (t.status === 404) return "El destino no existe o la credencial no lo ve (404)";
  if (t.status) return `Respondió ${t.status}`;
  return t.testable ? "No se pudo llegar al destino" : "Esta conexión no se puede probar";
}

export function Connections() {
  const server = localServer();
  const [list, setList] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);

  const reload = useCallback(() => {
    setError(null);
    server.listConnections().then(setList, (e) => setError(message(e)));
  }, [server]);
  useEffect(reload, [reload]);

  const done = (saved?: Connection) => {
    setEditing(null);
    if (saved) setList((l) => [...(l ?? []).filter((c) => c.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)));
    else reload();
  };

  return (
    <div className="conn-list">
      <p className="ai-intro">
        Dónde están tus datos y cómo entrar. Las credenciales se guardan cifradas en este equipo y no se vuelven a mostrar.
      </p>
      {error && (
        <p className="ai-error" role="alert">
          {error}{" "}
          <button className="link" onClick={reload}>
            Reintentar
          </button>
        </p>
      )}
      {list === null && !error && <p className="ai-muted">Abriendo conexiones…</p>}
      {list?.length === 0 && editing !== "new" && (
        <div className="conn-empty">
          <PlugIcon />
          <p>Sin conexiones todavía.</p>
        </div>
      )}
      {list?.map((c) =>
        editing === c.id ? (
          <Editor key={c.id} existing={c} onDone={done} />
        ) : (
          <Row key={c.id} c={c} onEdit={() => setEditing(c.id)} onTested={(t) => setList((l) => l?.map((x) => (x.id === c.id ? withTest(x, t) : x)) ?? null)} />
        ),
      )}
      {editing === "new" ? (
        <Editor onDone={done} />
      ) : (
        list && (
          <button className="secondary small conn-add" onClick={() => setEditing("new")}>
            Nueva conexión
          </button>
        )
      )}
    </div>
  );
}

function withTest(c: Connection, t: ConnectionTest): Connection {
  const status = c.status === "missing_credential" ? c.status : t.success ? "ok" : "test_failed";
  return { ...c, lastTest: t, status };
}

function Row({ c, onEdit, onTested }: { c: Connection; onEdit: () => void; onTested: (t: ConnectionTest) => void }) {
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ops, setOps] = useState(false);
  const status = STATUS[c.status];
  const test = () => {
    setTesting(true);
    setError(null);
    localServer()
      .testConnection(c.id)
      .then(onTested, (e) => setError(message(e)))
      .finally(() => setTesting(false));
  };
  return (
    <section className="app-row conn-row" aria-label={c.name}>
      <span className="conn-type">{c.type === "BIGQUERY" ? "BQ" : "PG"}</span>
      <div className="app-main">
        <div className="app-head">
          <span className="app-name">{c.name}</span>
          <span className={`app-pill conn-${status.tone}`}>{status.label}</span>
        </div>
        <div className="conn-target">{c.target}</div>
        <div className="app-sub">
          {c.credential ? [KIND_LABEL[c.credential.kind], c.credential.preview].filter(Boolean).join(" · ") : c.credentialRef ? "Credencial pendiente" : "Sin credencial"}
          {c.lastTest && ` · ${testLine(c.lastTest)}`}
        </div>
        {error && <p className="ai-error" role="alert">{error}</p>}
      </div>
      <div className="app-actions">
        <button className="secondary small" disabled={testing || c.status === "missing_credential"} onClick={test}>
          {testing ? "Probando…" : "Probar"}
        </button>
        <button className="secondary small" onClick={onEdit}>
          {c.status === "missing_credential" ? "Agregar credencial" : "Editar"}
        </button>
        <button className={ops ? "secondary small on" : "secondary small"} aria-expanded={ops} onClick={() => setOps(!ops)}>
          Operaciones
        </button>
      </div>
      {ops && <Operations connection={c} />}
    </section>
  );
}

type Fields = Record<string, string>;

const FIELDS: Record<CredentialKind, [key: string, label: string, secret: boolean][]> = {
  NONE: [],
  BEARER: [["token", "Token", true]],
  API_KEY_HEADER: [
    ["header", "Encabezado", false],
    ["value", "Clave", true],
  ],
  API_KEY_QUERY: [
    ["param", "Parámetro", false],
    ["value", "Clave", true],
  ],
  BASIC: [
    ["username", "Usuario", false],
    ["password", "Contraseña", true],
  ],
  SERVICE_ACCOUNT: [["json", "Archivo JSON de la clave", true]],
};

export function credentialFrom(kind: CredentialKind, f: Fields): CredentialInput | null {
  const filled = FIELDS[kind].every(([k]) => (f[k] ?? "").trim() !== "");
  if (!filled) return null;
  switch (kind) {
    case "NONE":
      return { kind };
    case "BEARER":
      return { kind, token: f.token.trim() };
    case "API_KEY_HEADER":
      return { kind, header: f.header.trim(), value: f.value.trim() };
    case "API_KEY_QUERY":
      return { kind, param: f.param.trim(), value: f.value.trim() };
    case "BASIC":
      return { kind, username: f.username, password: f.password };
    case "SERVICE_ACCOUNT":
      return serviceAccountFromJson(f.json);
  }
}

function Editor({ existing, onDone }: { existing?: Connection; onDone: (saved?: Connection) => void }) {
  const [name, setName] = useState(existing?.name ?? "");
  const [type, setType] = useState<DataSourceKind>(existing?.type ?? "POSTGREST");
  const [target, setTarget] = useState(existing?.target ?? "");
  const saved = existing?.credential?.kind ?? (existing && !existing.credentialRef ? "NONE" : undefined);
  const [kind, setKind] = useState<CredentialKind>(saved ?? KINDS[type][1] ?? KINDS[type][0]);
  const [replace, setReplace] = useState(!existing?.credential);
  const [fields, setFields] = useState<Fields>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const pickType = (t: DataSourceKind) => {
    setType(t);
    if (!KINDS[t].includes(kind)) setKind(KINDS[t][0]);
  };
  const keepsSaved = kind === saved && !replace;

  const change = (): CredentialChange | string => {
    if (kind === "NONE") return { mode: "none" };
    if (keepsSaved) return { mode: "keep" };
    const value = credentialFrom(kind, fields);
    if (value) return { mode: "set", value };
    if (kind === "SERVICE_ACCOUNT" && fields.json?.trim()) return "El JSON no tiene project_id, client_email y private_key.";
    if (existing?.credential) return "Completa la credencial nueva o cancela el cambio.";
    return { mode: "keep" };
  };

  const save = () => {
    const credential = change();
    if (typeof credential === "string") return setError(credential);
    const draft: ConnectionDraft = { id: existing?.id, name: name.trim(), type, target: target.trim(), isActive: existing?.isActive ?? true, description: existing?.description, credential };
    setBusy(true);
    setError(null);
    localServer()
      .saveConnection(draft)
      .then(onDone, (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  const remove = () => {
    if (!existing) return;
    setBusy(true);
    localServer()
      .deleteConnection(existing.id)
      .then(() => onDone(), (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="conn-editor"
      aria-label={existing ? `Editar ${existing.name}` : "Nueva conexión"}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <input className="conn-name" placeholder="Nombre, por ejemplo Flota" value={name} onChange={(e) => setName(e.target.value)} data-autofocus="" autoFocus aria-label="Nombre" />
      <div className="segmented conn-types" role="radiogroup" aria-label="Tipo">
        {TYPES.map(([id, label]) => (
          <button key={id} type="button" role="radio" aria-checked={type === id} className={type === id ? "on" : ""} onClick={() => pickType(id)}>
            {label}
          </button>
        ))}
      </div>
      <label className="conn-field">
        <span>{type === "BIGQUERY" ? "Proyecto y dataset" : "URL base"}</span>
        <input className="mono" placeholder={PLACEHOLDER[type]} value={target} onChange={(e) => setTarget(e.target.value)} spellCheck={false} autoCapitalize="off" />
      </label>
      <div className="conn-field">
        <span>Credencial</span>
        <div className="conn-kinds" role="radiogroup" aria-label="Credencial">
          {KINDS[type].map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? "conn-chip on" : "conn-chip"} onClick={() => setKind(k)}>
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>
      </div>
      {keepsSaved && existing?.credential ? (
        <div className="conn-saved">
          <span>
            Guardada{existing.credential.preview ? ` · ${existing.credential.preview}` : ""}
          </span>
          <button type="button" className="link" onClick={() => setReplace(true)}>
            Reemplazar
          </button>
        </div>
      ) : (
        <SecretFields kind={kind} fields={fields} onChange={setFields} />
      )}
      {error && <p className="ai-error" role="alert">{error}</p>}
      <div className="conn-buttons">
        <button type="submit" className="primary small" disabled={busy || !name.trim() || !target.trim()}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
        <button type="button" className="secondary small" onClick={() => onDone(undefined)} disabled={busy}>
          Cancelar
        </button>
        {existing && (
          <span className="conn-delete">
            {confirm ? (
              <>
                <span>¿Eliminar la conexión y su credencial?</span>
                <button type="button" className="link conn-danger" onClick={remove} disabled={busy}>
                  Eliminar
                </button>
                <button type="button" className="link" onClick={() => setConfirm(false)}>
                  No
                </button>
              </>
            ) : (
              <button type="button" className="link conn-danger" onClick={() => setConfirm(true)}>
                Eliminar
              </button>
            )}
          </span>
        )}
      </div>
    </form>
  );
}

function SecretFields({ kind, fields, onChange }: { kind: CredentialKind; fields: Fields; onChange: (f: Fields) => void }) {
  if (kind === "NONE") return null;
  return (
    <div className="conn-secret">
      {FIELDS[kind].map(([key, label, secret]) => (
        <label key={key} className="conn-field">
          <span>{label}</span>
          {key === "json" ? (
            <textarea
              className="mono"
              rows={3}
              placeholder='{"type": "service_account", …}'
              value={fields[key] ?? ""}
              onChange={(e) => onChange({ ...fields, [key]: e.target.value })}
              spellCheck={false}
            />
          ) : (
            <input
              type={secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              placeholder={key === "header" ? "x-api-key" : key === "param" ? "apikey" : undefined}
              value={fields[key] ?? ""}
              onChange={(e) => onChange({ ...fields, [key]: e.target.value })}
            />
          )}
        </label>
      ))}
      <p className="conn-hint">Se guarda cifrada en este equipo. Después solo verás su tipo{kind === "BASIC" ? " y el usuario" : " y los últimos caracteres"}.</p>
    </div>
  );
}
