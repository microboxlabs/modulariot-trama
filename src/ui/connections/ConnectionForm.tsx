import { useEffect, useRef, useState } from "react";
import {
  localServer,
  type Connection,
  type ConnectionDraft,
  type ConnectionTest,
  type Credential,
  type CredentialChange,
  type CredentialKind,
  type DataSourceKind,
  type DraftCredential,
  type Settings,
} from "../../dashboard/server";
import { isDesktop } from "../../storage/storage";
import { kindOf, sendsPlaintext, TLS_HINT, verifiesCertificate, type ConnectionType, type TypeField } from "../../connections/registry";
import { testLine } from "../../connections/format";
import { mapboxTokenProblem } from "../../connections/mapbox";
import { CredentialFields, credentialFrom, message, type Fields } from "./CredentialForm";
import { Gallery, kindItems } from "./Gallery";
import { trackTest } from "./Details";
import { KindMark, ServiceMark, StatusIcon } from "./marks";

type CredPick = { mode: "use"; ref: string } | { mode: "new" } | { mode: "none" };

function initialValues(type: ConnectionType, existing?: Connection): Fields {
  const out: Fields = {};
  for (const f of type.fields) {
    const v = f.key === "target" ? existing?.target : existing?.settings?.[f.key];
    out[f.key] = v !== undefined ? String(v) : f.default !== undefined ? String(f.default) : "";
  }
  return out;
}

function settingValue(f: TypeField, raw: string): string | number | null {
  if (f.type !== "port" && f.type !== "integer") return raw;
  const n = Number(raw);
  const [min, max] = f.type === "port" ? [1, 65535] : [f.min ?? 0, f.max ?? Number.MAX_SAFE_INTEGER];
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function rangeMessage(f: TypeField): string {
  return f.type === "port" ? "El puerto va de 1 a 65535." : `«${f.label}» va de ${f.min} a ${f.max}.`;
}

/** The type's fields as `target` or `settings`, or a message about the first bad one. */
export function locationFrom(type: ConnectionType, values: Fields): { target?: string; settings?: Settings } | string {
  const settings: Settings = {};
  let target: string | undefined;
  for (const f of type.fields) {
    const raw = (values[f.key] ?? "").trim();
    const hidden = f.key === "caCert" && !verifiesCertificate(values.tls);
    if (!raw && f.required) return `Falta «${f.label}».`;
    if (hidden || !raw) continue;
    if (f.key === "target") {
      target = raw;
      continue;
    }
    const value = settingValue(f, raw);
    if (value === null) return rangeMessage(f);
    settings[f.key] = value;
  }
  if (!type.fields.some((f) => f.key !== "target")) return { target };
  return target === undefined ? { settings } : { target, settings };
}

function FieldInput({ field, value, onChange }: { field: TypeField; value: string; onChange: (v: string) => void }) {
  if (field.type === "choice") {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={field.label}>
        {field.choices!.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    );
  }
  const pick = async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const filter = field.key === "caCert" ? { name: "Certificado PEM", extensions: ["pem", "crt", "cer"] } : { name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] };
    const file = await open({ multiple: false, directory: false, filters: [filter] });
    if (typeof file === "string") onChange(file);
  };
  return (
    <div className="field-row">
      <input
        className={field.type === "text" ? undefined : "mono"}
        inputMode={field.type === "port" || field.type === "integer" ? "numeric" : undefined}
        placeholder={field.placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        autoCapitalize="off"
        aria-label={field.label}
      />
      {field.type === "path" && isDesktop() && (
        <button type="button" className="secondary small" onClick={pick}>
          Elegir…
        </button>
      )}
    </div>
  );
}

interface Props {
  type: ConnectionType;
  existing?: Connection;
  credentials: Credential[];
  onDone: (saved?: Connection) => void;
  onChangeType?: () => void;
  /** Open on a new credential of the type's first kind, with its first field focused. */
  focusCredential?: boolean;
}

const NAME_EXAMPLE: Partial<Record<string, string>> = { POSTGREST: "Flota", MAPBOX: "Mapas" };

/** The credential the form opens on. */
function initialPick(type: ConnectionType, existing: Connection | undefined, compatible: Credential[], opensCredential: boolean): CredPick {
  if (opensCredential) return { mode: "new" };
  if (existing?.credential) return { mode: "use", ref: existing.credential.ref };
  if (existing && !existing.credentialRef && !type.credentialRequired) return { mode: "none" };
  if (compatible[0]) return { mode: "use", ref: compatible[0].ref };
  return type.credentials.some((k) => k !== "NONE") ? { mode: "new" } : { mode: "none" };
}

function TestLine({ test, testing }: Readonly<{ test: ConnectionTest | null; testing: boolean }>) {
  if (testing) {
    return (
      <output className="test-line">
        <StatusIcon status="testing" flash={null} />
        <span>Probando…</span>
        {test?.detail && <code className="test-detail">{test.detail}</code>}
      </output>
    );
  }
  if (!test) return null;
  return (
    <output className={`test-line ${test.success ? "ok" : "bad"}`}>
      <StatusIcon status={test.success ? "active" : "failing"} flash={test.success ? "ok" : "bad"} />
      <span>{testLine(test)}</span>
      {test.detail && <code className="test-detail">{test.detail}</code>}
    </output>
  );
}

export function ConnectionForm({ type, existing, credentials, onDone, onChangeType, focusCredential }: Readonly<Props>) {
  const nameField = useRef<HTMLInputElement>(null);
  const secretFields = useRef<HTMLDivElement>(null);
  const accepted = type.credentials.filter((k) => k !== "NONE");
  const opensCredential = !!focusCredential && accepted.length > 0;
  useEffect(() => {
    const first = opensCredential ? secretFields.current?.querySelector<HTMLElement>("input, textarea, select") : null;
    (first ?? nameField.current)?.focus();
  }, [opensCredential]);
  const compatible = credentials.filter((c) => type.credentials.includes(c.kind));
  const [name, setName] = useState(existing?.name ?? "");
  const [values, setValues] = useState<Fields>(() => initialValues(type, existing));
  const [pick, setPick] = useState<CredPick>(() => initialPick(type, existing, compatible, opensCredential));
  const [newKind, setNewKind] = useState<CredentialKind>(accepted[0] ?? "NONE");
  const [secret, setSecret] = useState<Fields>({});
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ConnectionTest | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pickKind = (k: CredentialKind) => {
    setNewKind(k);
    setSecret({});
  };

  const linked = pick.mode === "use" ? compatible.find((c) => c.ref === pick.ref) : undefined;

  const build = (): { draft: ConnectionDraft; credential: DraftCredential } | string => {
    const where = locationFrom(type, values);
    if (typeof where === "string") return where;
    let change: CredentialChange;
    let credential: DraftCredential = null;
    if (accepted.length === 0 || pick.mode === "none") change = { mode: "none" };
    else if (pick.mode === "use") {
      change = { mode: "use", ref: pick.ref };
      credential = { ref: pick.ref };
    } else {
      const value = credentialFrom(newKind, secret, false, type.preset?.[newKind]);
      if (typeof value === "string") return value;
      const problem = type.id === "MAPBOX" && value.kind === "API_KEY_QUERY" ? mapboxTokenProblem(value.value ?? "") : null;
      if (problem) return problem;
      change = { mode: "set", value, name: `${kindOf(newKind).label} · ${name.trim() || type.label}` };
      credential = value;
    }
    const draft: ConnectionDraft = {
      id: existing?.id,
      name: name.trim(),
      type: type.id as DataSourceKind,
      isActive: existing?.isActive ?? true,
      description: existing?.description,
      ...where,
      credential: change,
    };
    return { draft, credential };
  };

  const save = () => {
    const built = build();
    if (typeof built === "string") return setError(built);
    setBusy(true);
    setError(null);
    localServer()
      .saveConnection(built.draft)
      .then(onDone, (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  const tryIt = () => {
    if (testing) return;
    const built = build();
    if (typeof built === "string") return setError(built);
    setTesting(true);
    setError(null);
    setTest(null);
    localServer()
      .testDraft({ ...built.draft, name: built.draft.name || type.label }, built.credential)
      .then((t) => setTest(trackTest(type.id, t)), (e) => setError(message(e)))
      .finally(() => setTesting(false));
  };

  const set = (key: string, v: string) => {
    setValues({ ...values, [key]: v });
    setTest(null);
  };

  const main = type.fields.filter((f) => !f.section);
  const pool = type.fields.filter((f) => f.section === "pool");
  const cost = type.fields.filter((f) => f.section === "cost");
  const paging = type.fields.filter((f) => f.section === "paging");
  const field = (f: TypeField) =>
    f.key === "caCert" && !verifiesCertificate(values.tls) ? null : (
      <label key={f.key} className={`conn-field f-${f.key}${f.type === "url" || f.type === "list" ? " f-wide" : ""}`}>
        <span>
          {f.label}
          {!f.required && f.default === undefined ? " (opcional)" : ""}
        </span>
        <FieldInput field={f} value={values[f.key] ?? ""} onChange={(v) => set(f.key, v)} />
        {f.key === "tls" && TLS_HINT[values.tls] && <span className="conn-hint">{TLS_HINT[values.tls]}</span>}
        {f.hint && <span className="conn-hint">{f.hint}</span>}
      </label>
    );

  return (
    <form
      className="conn-editor"
      aria-label={existing ? `Editar ${existing.name}` : `Nueva conexión ${type.label}`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="editor-head">
        <ServiceMark type={type.id} size={34} />
        <div className="editor-title">
          <input ref={nameField} className="conn-name" placeholder={`Nombre, por ejemplo ${NAME_EXAMPLE[type.id] ?? "Ventas"}`} value={name} onChange={(e) => setName(e.target.value)} aria-label="Nombre" />
          <span className="app-sub">
            {type.label}
            {onChangeType && !existing && (
              <>
                {" · "}
                <button type="button" className="link" onClick={onChangeType}>
                  Cambiar tipo
                </button>
              </>
            )}
          </span>
        </div>
      </div>

      <div className={main.length > 1 ? "field-grid" : undefined}>
        {main.map(field)}
        {sendsPlaintext(values) && (
          <p className="conn-warn f-wide" role="note">
            Con {values.tls}, la contraseña puede viajar sin cifrar hasta {values.host.trim()}. Usa {type.id === "POSTGRESQL" ? "require o verify-full" : "required o verify-identity"} si el servidor tiene TLS.
          </p>
        )}
      </div>

      {pool.length > 0 && (
        <details className="conn-advanced">
          <summary>Avanzado · Pool de conexiones</summary>
          <p className="conn-hint">Trama abre conexiones a esta base cuando una consulta las necesita y las reutiliza. Estos valores limitan cuántas abre y cuánto tiempo las mantiene.</p>
          <div className="field-grid">{pool.map(field)}</div>
        </details>
      )}

      {cost.length > 0 && (
        <details className="conn-advanced">
          <summary>Avanzado · Costo</summary>
          <div className="field-grid">{cost.map(field)}</div>
        </details>
      )}

      {paging.length > 0 && (
        <details className="conn-advanced">
          <summary>Avanzado · Paginación</summary>
          <div className="field-grid">{paging.map(field)}</div>
        </details>
      )}

      {accepted.length > 0 && (
        <div className="conn-field">
          <span>Credencial</span>
          <div className="link-row" aria-hidden="true">
            <ServiceMark type={type.id} size={22} />
            <svg className="link-line" key={pick.mode === "use" ? pick.ref : pick.mode} viewBox="0 0 100 4" preserveAspectRatio="none">
              <path d="M0 2H100" pathLength={1} className={pick.mode === "use" || pick.mode === "new" ? "drawn" : "idle"} />
            </svg>
            {pick.mode === "use" && linked ? <KindMark kind={linked.kind} size={22} /> : pick.mode === "new" ? <KindMark kind={newKind} size={22} /> : <span className="link-empty" />}
          </div>
          <div className="cred-picks" role="radiogroup" aria-label="Credencial">
            {compatible.map((c) => (
              <button
                key={c.ref}
                type="button"
                role="radio"
                aria-checked={pick.mode === "use" && pick.ref === c.ref}
                className={pick.mode === "use" && pick.ref === c.ref ? "cred-chip on" : "cred-chip"}
                onClick={() => (setPick({ mode: "use", ref: c.ref }), setTest(null))}
              >
                <KindMark kind={c.kind} size={16} />
                <span>{c.name}</span>
                <StatusIcon status={c.status} label={c.status} />
              </button>
            ))}
            <button type="button" role="radio" aria-checked={pick.mode === "new"} className={pick.mode === "new" ? "cred-chip on" : "cred-chip"} onClick={() => (setPick({ mode: "new" }), setTest(null))}>
              + Nueva credencial
            </button>
            {type.credentials.includes("NONE") && (
              <button type="button" role="radio" aria-checked={pick.mode === "none"} className={pick.mode === "none" ? "cred-chip on" : "cred-chip"} onClick={() => (setPick({ mode: "none" }), setTest(null))}>
                Sin credencial
              </button>
            )}
          </div>
          {pick.mode === "new" && (
            <>
              {accepted.length > 1 && <Gallery compact items={kindItems(accepted)} label="Tipo de credencial" selected={newKind} onPick={pickKind} />}
              {type.id === "MAPBOX" && <p className="conn-hint">Pega el token público (pk.…) de tu cuenta de Mapbox. Trama no acepta tokens secretos (sk.…). Los mapas de todas las pizarras usan esta conexión.</p>}
              {type.id === "ODOO" && <p className="conn-hint">Usuario: el correo con que entras a Odoo. Contraseña: una clave de API, que creas en Odoo en Preferencias → Seguridad de la cuenta → Nueva clave API.</p>}
              <div ref={secretFields}>
                <CredentialFields kind={newKind} fields={secret} onChange={setSecret} preset={type.preset?.[newKind]} />
              </div>
            </>
          )}
        </div>
      )}

      <TestLine test={test} testing={testing} />
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <div className="conn-buttons">
        <button type="submit" className="primary small" disabled={busy || !name.trim()}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
        <button type="button" className="secondary small" onClick={tryIt} aria-busy={testing} disabled={busy}>
          Probar
        </button>
        <button type="button" className="secondary small" onClick={() => onDone()} disabled={busy}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
