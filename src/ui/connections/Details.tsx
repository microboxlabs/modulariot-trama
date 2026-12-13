import { useCallback, useEffect, useState } from "react";
import { localServer, type ActivityEvent, type Connection, type ConnectionTest, type Credential, type Problem, type Subject } from "../../dashboard/server";
import { kindOf, sendsPlaintext, typeOf } from "../../connections/registry";
import { ago, eventLine, poolLine, problemLine, problemText, SESSION_LABEL, STAGE_LABEL, STATUS_LABEL, testLine } from "../../connections/format";
import { Operations } from "../Operations";
import { message } from "./CredentialForm";
import { CopyIcon, KindMark, OriginBadge, ServiceMark, StatusIcon, type StatusTone } from "./marks";
import { connectionKind, track } from "../../telemetry/telemetry";

/** Records a connection test that could run; the result stays here. */
export function trackTest(type: string, t: ConnectionTest): ConnectionTest {
  if (t.testable) track("connection_tested", { kind: connectionKind(type), ok: t.success });
  return t;
}

/** Runs a test with the status icon's pulse, then a check or a shake. */
export function useTest(run: () => Promise<ConnectionTest>, onDone: () => void) {
  const [testing, setTesting] = useState(false);
  const [flash, setFlash] = useState<"ok" | "bad" | null>(null);
  const [result, setResult] = useState<ConnectionTest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = () => {
    if (testing) return;
    setTesting(true);
    setFlash(null);
    setError(null);
    run()
      .then((t) => {
        setResult(t);
        setFlash(t.testable ? (t.success ? "ok" : "bad") : null);
        onDone();
      }, (e) => setError(message(e)))
      .finally(() => setTesting(false));
  };
  return { testing, flash, result, error, start };
}

export function ErrorBox({ problem, where }: { problem: Problem; where: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(problemText(problem, where)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };
  return (
    <section className="error-box" aria-label="Último error">
      <div className="error-head">
        <span className="error-stage">{STAGE_LABEL[problem.stage]}</span>
        <span className="error-line">{problemLine(problem)}</span>
        <span className="app-sub">{ago(problem.at)}</span>
        <button type="button" className="link copy" onClick={copy} aria-label="Copiar el error">
          <CopyIcon />
          {copied ? "Copiado" : "Copiar"}
        </button>
      </div>
      <dl className="fields error-fields">
        {problem.operation && (
          <>
            <dt>Operación</dt>
            <dd>{problem.operation}</dd>
          </>
        )}
        <dt>Mensaje</dt>
        <dd>{problem.message}</dd>
        {problem.code && (
          <>
            <dt>Código</dt>
            <dd className="mono">{problem.code}</dd>
          </>
        )}
        {problem.status !== undefined && (
          <>
            <dt>HTTP</dt>
            <dd className="mono">{problem.status}</dd>
          </>
        )}
        {problem.detail && (
          <>
            <dt>Detalle</dt>
            <dd className="mono">{problem.detail}</dd>
          </>
        )}
      </dl>
    </section>
  );
}

export function Activity({ subject, id, version }: { subject: Subject; id: string; version: number }) {
  const [events, setEvents] = useState<ActivityEvent[] | null>(null);
  useEffect(() => {
    localServer().activity(subject, id).then(setEvents, () => setEvents([]));
  }, [subject, id, version]);
  if (!events) return <p className="ai-muted">Cargando actividad…</p>;
  if (events.length === 0) return <p className="conn-hint">Sin actividad todavía.</p>;
  return (
    <ol className="activity">
      {events.map((e, i) => (
        <li key={`${e.at}-${i}`} className={e.ok ? "ok" : "bad"}>
          <span className="activity-dot" aria-hidden />
          <span className="activity-what">{eventLine(e)}</span>
          <span className="activity-who">
            {e.by}
            {e.board ? ` · ${e.board}` : ""}
          </span>
          <time dateTime={e.at} title={new Date(e.at).toLocaleString("es")}>
            {ago(e.at)}
          </time>
        </li>
      ))}
    </ol>
  );
}

function lastUseText(h: Connection["health"]): string {
  if (!h.lastUsedAt) return "nunca";
  const board = h.lastUsedBoard ? ` en ${h.lastUsedBoard}` : "";
  return `${ago(h.lastUsedAt)} · ${h.lastUsedBy}${board}`;
}

function stateLabel(status: StatusTone) {
  return status === "testing" ? "Probando" : STATUS_LABEL[status];
}

export function ConnectionDetail({
  connection: c,
  onEdit,
  onDeleted,
  onChanged,
  onOpenCredential,
}: {
  connection: Connection;
  onEdit: () => void;
  onDeleted: () => void;
  onChanged: () => void;
  onOpenCredential: (ref: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => {
    setVersion((v) => v + 1);
    onChanged();
  }, [onChanged]);
  const test = useTest(() => localServer().testConnection(c.id).then((t) => trackTest(c.type, t)), bump);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const type = typeOf(c.type);
  const status: StatusTone = test.testing ? "testing" : c.status;
  const label = stateLabel(status);
  const h = c.health;

  const remove = () =>
    localServer()
      .deleteConnection(c.id)
      .then(onDeleted, (e) => setError(message(e)));

  return (
    <div className="detail" aria-label={c.name}>
      <header className="detail-head">
        <ServiceMark type={c.type} size={40} />
        <div className="detail-title">
          <h3>{c.name}</h3>
          <div className="app-sub">
            {type.label} · <span className="mono">{c.target}</span>
          </div>
        </div>
        <div className="detail-state">
          <StatusIcon status={status} label={label} flash={test.flash} />
          <span className={`state-label s-${status}`}>{label}</span>
          <OriginBadge origin={c.origin} />
        </div>
      </header>
      <div className="conn-buttons">
        <button className="primary small" onClick={test.start} aria-busy={test.testing} disabled={c.status === "missing_credential" || c.origin === "remote"}>
          {test.testing ? "Probando…" : "Probar"}
        </button>
        <button className="secondary small" onClick={onEdit} disabled={c.origin === "remote"}>
          {c.status === "missing_credential" ? "Elegir credencial" : "Editar"}
        </button>
        <span className="conn-delete">
          {confirm ? (
            <>
              <span>¿Eliminar la conexión y sus operaciones? La credencial se conserva.</span>
              <button className="link conn-danger" onClick={remove}>
                Eliminar
              </button>
              <button className="link" onClick={() => setConfirm(false)}>
                No
              </button>
            </>
          ) : (
            c.origin === "local" && (
              <button className="link conn-danger" onClick={() => setConfirm(true)}>
                Eliminar
              </button>
            )
          )}
        </span>
      </div>
      {test.result && (
        <p className={`test-line ${test.result.success ? "ok" : "bad"}`} role="status">
          {testLine(test.result)}
        </p>
      )}
      {(test.error || error) && (
        <p className="ai-error" role="alert">
          {test.error || error}
        </p>
      )}

      <div className="detail-cols">
        <section aria-label="Datos">
          <h4>Datos</h4>
          <dl className="fields">
            {type.fields.filter((f) => !f.section).map((f) => {
              const v = f.key === "target" ? c.target : c.settings?.[f.key];
              if (v === undefined || v === "") return null;
              return (
                <div key={f.key} className="field-pair">
                  <dt>{f.label}</dt>
                  <dd className={f.type === "text" ? undefined : "mono"}>{String(v)}
                    {f.key === "tls" && sendsPlaintext(c.settings) && <span className="plain-badge">sin cifrar</span>}
                  </dd>
                </div>
              );
            })}
            <div className="field-pair">
              <dt>Credencial</dt>
              <dd>
                {c.credential ? (
                  <button className="cred-chip" onClick={() => onOpenCredential(c.credential!.ref)}>
                    <KindMark kind={c.credential.kind} size={16} />
                    <span>{c.credential.name}</span>
                  </button>
                ) : c.status === "missing_credential" ? (
                  <span className="warn-text">Falta credencial</span>
                ) : (
                  "Sin credencial"
                )}
              </dd>
            </div>
          </dl>
        </section>
        <section aria-label="Uso">
          <h4>Uso</h4>
          <dl className="fields">
            <div className="field-pair">
              <dt>Última prueba</dt>
              <dd>{h.lastTestAt ? `${ago(h.lastTestAt)} · ${h.lastTestOk ? "bien" : "falló"}` : "nunca"}</dd>
            </div>
            <div className="field-pair">
              <dt>Último uso</dt>
              <dd>{lastUseText(h)}</dd>
            </div>
            <div className="field-pair">
              <dt>Consultas</dt>
              <dd>{h.useCount.toLocaleString("es")}</dd>
            </div>
            {type.fields.some((f) => f.section === "pool") && (
              <div className="field-pair">
                <dt>Pool de conexiones</dt>
                <dd>{poolLine(c)}</dd>
              </div>
            )}
          </dl>
        </section>
      </div>

      {h.lastError && <ErrorBox problem={h.lastError} where={c.name} />}

      <section aria-label="Operaciones">
        <h4>Operaciones</h4>
        {c.origin === "local" ? <Operations connection={c} onRun={bump} /> : <p className="conn-hint">Las operaciones de una conexión remota se editan en su servidor.</p>}
      </section>

      <section aria-label="Actividad">
        <h4>Actividad</h4>
        <Activity subject="connection" id={c.id} version={version} />
      </section>
    </div>
  );
}

/** The ModularIoT connection: the session and its organisation; nothing to fill in. */
export function PlatformDetail({ connection: c, onSignIn }: Readonly<{ connection: Connection; onSignIn?: () => void }>) {
  const session = c.session!;
  const signedIn = session.state === "signed_in";
  const status: StatusTone = signedIn ? c.status : "missing_credential";
  const h = c.health;
  return (
    <div className="detail" aria-label={c.name}>
      <header className="detail-head">
        <ServiceMark type="MODULARIOT" size={40} />
        <div className="detail-title">
          <h3>{c.name}</h3>
          <div className="app-sub">{signedIn ? `Organización ${session.organizationName ?? session.organization}` : "Datos de tu organización"}</div>
        </div>
        <div className="detail-state">
          <StatusIcon status={status} label={SESSION_LABEL[session.state]} />
          <span className={`state-label s-${status}`}>{SESSION_LABEL[session.state]}</span>
        </div>
      </header>
      {!signedIn && (
        <div className="conn-buttons">
          <button className="primary small" onClick={onSignIn} disabled={!onSignIn}>
            Iniciar sesión
          </button>
        </div>
      )}
      <p className="conn-hint">Las consultas leen la organización activa con tu sesión. Al cambiar de organización en tu cuenta, las vistas leen la nueva.</p>
      <div className="detail-cols">
        <section aria-label="Datos">
          <h4>Datos</h4>
          <dl className="fields">
            <div className="field-pair">
              <dt>Organización</dt>
              <dd>{signedIn ? (session.organizationName ?? session.organization) : "—"}</dd>
            </div>
            <div className="field-pair">
              <dt>Dirección</dt>
              <dd className="mono">{c.target || "—"}</dd>
            </div>
          </dl>
        </section>
        <section aria-label="Uso">
          <h4>Uso</h4>
          <dl className="fields">
            <div className="field-pair">
              <dt>Último uso</dt>
              <dd>{lastUseText(h)}</dd>
            </div>
            <div className="field-pair">
              <dt>Consultas</dt>
              <dd>{h.useCount.toLocaleString("es")}</dd>
            </div>
          </dl>
        </section>
      </div>
      {h.lastError && <ErrorBox problem={h.lastError} where={c.name} />}
    </div>
  );
}

/** The project data: tables that the boards of this project publish; nothing to fill in, edit or delete. */
export function ProjectDetail({ connection: c, onChanged }: Readonly<{ connection: Connection; onChanged: () => void }>) {
  const test = useTest(() => localServer().testConnection(c.id).then((t) => trackTest(c.type, t)), onChanged);
  const status: StatusTone = test.testing ? "testing" : c.status;
  const label = stateLabel(status);
  const h = c.health;
  return (
    <div className="detail" aria-label={c.name}>
      <header className="detail-head">
        <ServiceMark type="PROJECT" size={40} />
        <div className="detail-title">
          <h3>{c.name}</h3>
          <div className="app-sub">{typeOf(c.type).blurb}</div>
        </div>
        <div className="detail-state">
          <StatusIcon status={status} label={label} flash={test.flash} />
          <span className={`state-label s-${status}`}>{label}</span>
        </div>
      </header>
      <div className="conn-buttons">
        <button className="primary small" onClick={test.start} aria-busy={test.testing}>
          {test.testing ? "Probando…" : "Probar"}
        </button>
      </div>
      {test.result && (
        <p className={`test-line ${test.result.success ? "ok" : "bad"}`} role="status">
          {testLine(test.result)}
        </p>
      )}
      {test.error && (
        <p className="ai-error" role="alert">
          {test.error}
        </p>
      )}
      <p className="conn-hint">Las consultas leen con SQL las tablas que publican las pizarras de este proyecto, por ejemplo select * from viajes. No necesita credencial.</p>
      <section aria-label="Uso">
        <h4>Uso</h4>
        <dl className="fields">
          <div className="field-pair">
            <dt>Último uso</dt>
            <dd>{lastUseText(h)}</dd>
          </div>
        </dl>
      </section>
      {h.lastError && <ErrorBox problem={h.lastError} where={c.name} />}
    </div>
  );
}

export function CredentialDetail({
  credential: c,
  onEdit,
  onDeleted,
  onChanged,
  onOpenConnection,
}: {
  credential: Credential;
  onEdit: () => void;
  onDeleted: () => void;
  onChanged: () => void;
  onOpenConnection: (id: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => {
    setVersion((v) => v + 1);
    onChanged();
  }, [onChanged]);
  const test = useTest(() => localServer().testCredential(c.ref), bump);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status: StatusTone = test.testing ? "testing" : c.status;
  const label = stateLabel(status);
  const info = kindOf(c.kind);
  const inUse = c.usedBy.length > 0;

  const remove = () =>
    localServer()
      .deleteCredential(c.ref)
      .then(onDeleted, (e) => setError(message(e)));

  return (
    <div className="detail" aria-label={c.name}>
      <header className="detail-head">
        <KindMark kind={c.kind} size={40} />
        <div className="detail-title">
          <h3>{c.name}</h3>
          <div className="app-sub">
            {info.label}
            {c.preview ? ` · ${c.preview}` : ""}
          </div>
        </div>
        <div className="detail-state">
          <StatusIcon status={status} label={label} flash={test.flash} />
          <span className={`state-label s-${status}`}>{label}</span>
          <OriginBadge origin={c.origin} />
        </div>
      </header>
      <div className="conn-buttons">
        <button className="primary small" onClick={test.start} aria-busy={test.testing} disabled={c.origin === "remote"}>
          {test.testing ? "Probando…" : "Probar"}
        </button>
        <button className="secondary small" onClick={onEdit} disabled={c.origin === "remote"}>
          Editar
        </button>
        <span className="conn-delete">
          {inUse ? (
            <span title="Quita la credencial de esas conexiones antes de eliminarla">No se puede eliminar: la usan {c.usedBy.map((u) => u.name).join(", ")}</span>
          ) : confirm ? (
            <>
              <span>¿Eliminar la credencial?</span>
              <button className="link conn-danger" onClick={remove}>
                Eliminar
              </button>
              <button className="link" onClick={() => setConfirm(false)}>
                No
              </button>
            </>
          ) : (
            c.origin === "local" && (
              <button className="link conn-danger" onClick={() => setConfirm(true)}>
                Eliminar
              </button>
            )
          )}
        </span>
      </div>
      {test.result && (
        <p className={`test-line ${test.result.success ? "ok" : "bad"}`} role="status">
          {testLine(test.result)}
        </p>
      )}
      {(test.error || error) && (
        <p className="ai-error" role="alert">
          {test.error || error}
        </p>
      )}
      <div className="detail-cols">
        <section aria-label="Datos">
          <h4>Datos</h4>
          <dl className="fields">
            {info.fields
              .filter((f) => !f.secret && c.fields?.[f.key])
              .map((f) => (
                <div key={f.key} className="field-pair">
                  <dt>{f.label}</dt>
                  <dd className="mono">{c.fields![f.key]}</dd>
                </div>
              ))}
            <div className="field-pair">
              <dt>Secreto</dt>
              <dd>Cifrado en este equipo{c.preview && !c.fields?.username ? ` · termina en ${c.preview.replace("…", "")}` : ""}</dd>
            </div>
            <div className="field-pair">
              <dt>Actualizada</dt>
              <dd>{ago(c.updatedAt)}</dd>
            </div>
          </dl>
        </section>
        <section aria-label="Conexiones">
          <h4>La usan</h4>
          {inUse ? (
            <div className="cred-picks">
              {c.usedBy.map((u) => (
                <button key={u.id} className="cred-chip" onClick={() => onOpenConnection(u.id)}>
                  {u.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="conn-hint">Ninguna conexión todavía.</p>
          )}
          <dl className="fields">
            <div className="field-pair">
              <dt>Último uso</dt>
              <dd>{c.health?.lastUsedAt ? `${ago(c.health.lastUsedAt)} · ${c.health.lastUsedBy}` : "nunca"}</dd>
            </div>
          </dl>
        </section>
      </div>
      {c.health?.lastError && <ErrorBox problem={c.health.lastError} where={c.name} />}
      <section aria-label="Actividad">
        <h4>Actividad</h4>
        <Activity subject="credential" id={c.ref} version={version} />
      </section>
    </div>
  );
}
