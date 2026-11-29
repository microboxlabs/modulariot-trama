import { useState } from "react";
import { localServer, serviceAccountFromJson, type Credential, type CredentialInput, type CredentialKind } from "../../dashboard/server";
import { CREATABLE, kindOf } from "../../connections/registry";
import { KindMark } from "./marks";

export type Fields = Record<string, string>;

export function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The credential body from typed fields, or a message about what is missing.
 * With `keeping`, empty secret fields keep the stored value.
 */
export function credentialFrom(kind: CredentialKind, f: Fields, keeping = false): CredentialInput | string {
  const out: Record<string, string> = { kind };
  for (const field of kindOf(kind).fields) {
    const raw = f[field.key] ?? "";
    const value = field.secret || field.multiline ? raw : raw.trim();
    if (value.trim() !== "") out[field.key] = value;
    else if (!field.optional && !(field.secret && keeping)) return `Falta «${field.label}».`;
  }
  return out as unknown as CredentialInput;
}

export function KindPicker({ kinds, value, onChange }: { kinds: CredentialKind[]; value: CredentialKind; onChange: (k: CredentialKind) => void }) {
  return (
    <div className="kind-picker" role="radiogroup" aria-label="Tipo de credencial">
      {kinds.map((k) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} className={value === k ? "kind-option on" : "kind-option"} onClick={() => onChange(k)}>
          <KindMark kind={k} size={18} />
          <span>{kindOf(k).label}</span>
        </button>
      ))}
    </div>
  );
}

export function CredentialFields({ kind, fields, onChange, saved }: { kind: CredentialKind; fields: Fields; onChange: (f: Fields) => void; saved?: boolean }) {
  const info = kindOf(kind);
  const [json, setJson] = useState("");
  const set = (key: string, v: string) => onChange({ ...fields, [key]: v });
  if (kind === "NONE") return null;
  return (
    <div className="conn-secret">
      {kind === "SERVICE_ACCOUNT" && (
        <label className="conn-field">
          <span>Archivo JSON de la clave (opcional, completa los campos)</span>
          <textarea
            className="mono secret"
            rows={2}
            placeholder='{"type": "service_account", …}'
            value={json}
            spellCheck={false}
            onChange={(e) => {
              setJson(e.target.value);
              const sa = serviceAccountFromJson(e.target.value);
              if (sa && sa.kind === "SERVICE_ACCOUNT") onChange({ projectId: sa.projectId, clientEmail: sa.clientEmail, privateKey: sa.privateKey ?? "" });
            }}
          />
        </label>
      )}
      {info.fields.map((f) => (
        <label key={f.key} className="conn-field">
          <span>
            {f.label}
            {f.optional ? " (opcional)" : ""}
          </span>
          {f.choices ? (
            <select value={fields[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)}>
              <option value="">Predeterminado</option>
              {f.choices.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          ) : f.multiline ? (
            <textarea
              className={f.secret ? "mono secret" : "mono"}
              rows={3}
              placeholder={f.secret && saved ? "Guardada · escribe para reemplazarla" : f.placeholder}
              value={fields[f.key] ?? ""}
              onChange={(e) => set(f.key, e.target.value)}
              spellCheck={false}
            />
          ) : (
            <input
              type={f.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              placeholder={f.secret && saved ? "Guardada · escribe para reemplazarla" : f.placeholder}
              value={fields[f.key] ?? ""}
              onChange={(e) => set(f.key, e.target.value)}
            />
          )}
        </label>
      ))}
      <p className="conn-hint">
        Se guarda cifrada en este equipo y no se vuelve a mostrar. Trama solo muestra {kind === "USERNAME_PASSWORD" || kind === "BASIC" || kind === "SSH_KEY" ? "el usuario" : "los campos que no son secretos y los últimos caracteres"}.
      </p>
    </div>
  );
}

interface Props {
  existing?: Credential;
  /** Kinds offered; all creatable kinds by default. */
  kinds?: CredentialKind[];
  onDone: (saved?: Credential) => void;
}

export function CredentialForm({ existing, kinds = CREATABLE, onDone }: Props) {
  const [name, setName] = useState(existing?.name ?? "");
  const [kind, setKind] = useState<CredentialKind>(existing?.kind ?? kinds[0]);
  const [fields, setFields] = useState<Fields>(existing?.fields ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keeping = !!existing && existing.kind === kind;

  const save = () => {
    const value = credentialFrom(kind, fields, keeping);
    if (typeof value === "string") return setError(value);
    setBusy(true);
    setError(null);
    localServer()
      .saveCredential(existing?.ref, { ...value, name: name.trim() })
      .then(onDone, (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="conn-editor"
      aria-label={existing ? `Editar ${existing.name}` : "Nueva credencial"}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="editor-head">
        <KindMark kind={kind} size={30} />
        <input className="conn-name" placeholder="Nombre, por ejemplo Lector de ventas" value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-label="Nombre" />
      </div>
      {!existing && <KindPicker kinds={kinds} value={kind} onChange={(k) => (setKind(k), setFields({}))} />}
      <CredentialFields kind={kind} fields={fields} onChange={setFields} saved={keeping} />
      {existing && existing.usedBy.length > 0 && <p className="conn-hint">La usan {existing.usedBy.map((u) => u.name).join(", ")}. Un cambio vale para todas.</p>}
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <div className="conn-buttons">
        <button type="submit" className="primary small" disabled={busy || !name.trim()}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
        <button type="button" className="secondary small" onClick={() => onDone()} disabled={busy}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
