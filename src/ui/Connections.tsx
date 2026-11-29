import { useCallback, useEffect, useRef, useState } from "react";
import { localServer, type Connection, type Credential } from "../dashboard/server";
import { kindOf, typeOf, type ConnectionType } from "../connections/registry";
import { ago, connectionMatches, credentialMatches, STATUS_LABEL } from "../connections/format";
import { motionVars } from "./onboarding/motion";
import { ConnectionForm } from "./connections/ConnectionForm";
import { CredentialForm, message } from "./connections/CredentialForm";
import { ConnectionDetail, CredentialDetail } from "./connections/Details";
import { Gallery } from "./connections/Gallery";
import { BackIcon, KindMark, OriginBadge, PlugIcon, SearchIcon, ServiceMark, StatusIcon } from "./connections/marks";
import "./connections.css";

export { PlugIcon };

type Tab = "connections" | "credentials";
type View =
  | { kind: "list" }
  | { kind: "gallery" }
  | { kind: "new"; type: ConnectionType }
  | { kind: "connection"; id: string }
  | { kind: "edit"; id: string }
  | { kind: "new-credential" }
  | { kind: "credential"; ref: string }
  | { kind: "edit-credential"; ref: string };

function used(at: string | undefined): string {
  return at ? `Usada ${ago(at)}` : "Sin uso";
}

function ConnectionCard({ c, onOpen, index }: { c: Connection; onOpen: () => void; index: number }) {
  const type = typeOf(c.type);
  return (
    <button className="conn-card" onClick={onOpen} style={{ ["--i" as string]: Math.min(index, 10) }} aria-label={`${c.name}, ${type.label}, ${STATUS_LABEL[c.status]}`}>
      <div className="card-top">
        <ServiceMark type={c.type} size={30} />
        <div className="card-title">
          <span className="app-name">{c.name}</span>
          <span className="app-sub">{type.label}</span>
        </div>
        <StatusIcon status={c.status} label={STATUS_LABEL[c.status]} />
      </div>
      <div className="card-target mono">{c.target}</div>
      <div className="card-foot">
        {c.credential ? (
          <span className="cred-mini">
            <KindMark kind={c.credential.kind} size={14} />
            {c.credential.name}
          </span>
        ) : c.status === "missing_credential" ? (
          <span className="cred-mini warn">Falta credencial</span>
        ) : (
          <span className="cred-mini muted">Sin credencial</span>
        )}
        <span className="card-used">{used(c.health.lastUsedAt)}</span>
        <OriginBadge origin={c.origin} />
      </div>
    </button>
  );
}

function CredentialCard({ c, onOpen, index }: { c: Credential; onOpen: () => void; index: number }) {
  return (
    <button className="conn-card" onClick={onOpen} style={{ ["--i" as string]: Math.min(index, 10) }} aria-label={`${c.name}, ${kindOf(c.kind).label}, ${STATUS_LABEL[c.status]}`}>
      <div className="card-top">
        <KindMark kind={c.kind} size={30} />
        <div className="card-title">
          <span className="app-name">{c.name}</span>
          <span className="app-sub">{kindOf(c.kind).label}</span>
        </div>
        <StatusIcon status={c.status} label={STATUS_LABEL[c.status]} />
      </div>
      <div className="card-target mono">{c.preview ?? "—"}</div>
      <div className="card-foot">
        <span className="cred-mini muted">{c.usedBy.length === 0 ? "Sin conexiones" : c.usedBy.length === 1 ? c.usedBy[0].name : `${c.usedBy.length} conexiones`}</span>
        <span className="card-used">{used(c.health?.lastUsedAt)}</span>
        <OriginBadge origin={c.origin} />
      </div>
    </button>
  );
}

export function Connections() {
  const server = localServer();
  const [tab, setTab] = useState<Tab>("connections");
  const [view, setView] = useState<View>({ kind: "list" });
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);

  const reload = useCallback(() => {
    setError(null);
    Promise.all([server.listConnections(), server.listCredentials()]).then(([c, k]) => {
      setConnections(c);
      setCredentials(k);
    }, (e) => setError(message(e)));
  }, [server]);
  useEffect(reload, [reload]);

  const go = (next: View) => {
    if (view.kind === "list") trigger.current = document.activeElement as HTMLElement | null;
    setView(next);
  };
  const back = (reloadToo = true) => {
    if (reloadToo) reload();
    setView({ kind: "list" });
    requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : search.current)?.focus());
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && view.kind !== "list") {
      e.preventDefault();
      e.stopPropagation();
      if (view.kind === "edit") setView({ kind: "connection", id: view.id });
      else if (view.kind === "edit-credential") setView({ kind: "credential", ref: view.ref });
      else back(false);
    } else if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    } else if (view.kind === "list" && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const target = e.target as HTMLElement;
      if (!/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) search.current?.focus();
    }
  };

  const connection = view.kind === "connection" || view.kind === "edit" ? connections?.find((c) => c.id === view.id) : undefined;
  const credential = view.kind === "credential" || view.kind === "edit-credential" ? credentials.find((c) => c.ref === view.ref) : undefined;
  const shownConnections = (connections ?? []).filter((c) => connectionMatches(c, query));
  const shownCredentials = credentials.filter((c) => credentialMatches(c, query));

  let body: React.ReactNode;
  if (view.kind === "gallery") {
    body = <Gallery onPick={(type) => setView({ kind: "new", type })} onBack={() => back(false)} />;
  } else if (view.kind === "new") {
    body = (
      <ConnectionForm
        type={view.type}
        credentials={credentials}
        onChangeType={() => setView({ kind: "gallery" })}
        onDone={(saved) => {
          reload();
          if (saved) setView({ kind: "connection", id: saved.id });
          else back(false);
        }}
      />
    );
  } else if (view.kind === "edit" && connection) {
    body = (
      <ConnectionForm
        type={typeOf(connection.type)}
        existing={connection}
        credentials={credentials}
        onDone={() => {
          reload();
          setView({ kind: "connection", id: connection.id });
        }}
      />
    );
  } else if (view.kind === "connection" && connection) {
    body = (
      <ConnectionDetail
        key={connection.id}
        connection={connection}
        onEdit={() => setView({ kind: "edit", id: connection.id })}
        onDeleted={() => back()}
        onChanged={reload}
        onOpenCredential={(ref) => (setTab("credentials"), setView({ kind: "credential", ref }))}
      />
    );
  } else if (view.kind === "new-credential") {
    body = <CredentialForm onDone={(saved) => (reload(), saved ? setView({ kind: "credential", ref: saved.ref }) : back(false))} />;
  } else if (view.kind === "edit-credential" && credential) {
    body = <CredentialForm existing={credential} onDone={() => (reload(), setView({ kind: "credential", ref: credential.ref }))} />;
  } else if (view.kind === "credential" && credential) {
    body = (
      <CredentialDetail
        key={credential.ref}
        credential={credential}
        onEdit={() => setView({ kind: "edit-credential", ref: credential.ref })}
        onDeleted={() => back()}
        onChanged={reload}
        onOpenConnection={(id) => (setTab("connections"), setView({ kind: "connection", id }))}
      />
    );
  } else if (view.kind !== "list") {
    body = <p className="ai-muted">Ya no existe.</p>;
  }

  return (
    <div className="conn-panel" style={motionVars()} onKeyDown={onKeyDown}>
      {view.kind === "list" ? (
        <>
          <div className="conn-toolbar">
            <div className="segmented conn-tabs" role="tablist" aria-label="Conexiones y credenciales">
              <button role="tab" aria-selected={tab === "connections"} className={tab === "connections" ? "on" : ""} onClick={() => setTab("connections")}>
                Conexiones <span className="tab-count">{connections?.length ?? 0}</span>
              </button>
              <button role="tab" aria-selected={tab === "credentials"} className={tab === "credentials" ? "on" : ""} onClick={() => setTab("credentials")}>
                Credenciales <span className="tab-count">{credentials.length}</span>
              </button>
            </div>
            <div className="conn-search">
              <SearchIcon />
              <input
                ref={search}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tab === "connections" ? "Buscar por nombre, tipo, servidor o credencial" : "Buscar por nombre, tipo o conexión"}
                aria-label="Buscar"
                data-autofocus=""
              />
            </div>
            <button className="primary small" onClick={() => go(tab === "connections" ? { kind: "gallery" } : { kind: "new-credential" })}>
              {tab === "connections" ? "Nueva conexión" : "Nueva credencial"}
            </button>
          </div>
          {error && (
            <p className="ai-error" role="alert">
              {error}{" "}
              <button className="link" onClick={reload}>
                Reintentar
              </button>
            </p>
          )}
          {connections === null && !error && <p className="ai-muted">Abriendo conexiones…</p>}
          {connections && tab === "connections" && (
            <div className="conn-grid" key={`c-${query === ""}`}>
              {shownConnections.map((c, i) => (
                <ConnectionCard key={c.id} c={c} index={i} onOpen={() => go({ kind: "connection", id: c.id })} />
              ))}
              {shownConnections.length === 0 && (
                <div className="conn-empty">
                  <PlugIcon />
                  <p>{query ? `Nada coincide con «${query}».` : "Sin conexiones todavía. Una conexión dice dónde están tus datos y qué credencial los abre."}</p>
                </div>
              )}
            </div>
          )}
          {connections && tab === "credentials" && (
            <div className="conn-grid" key={`k-${query === ""}`}>
              {shownCredentials.map((c, i) => (
                <CredentialCard key={c.ref} c={c} index={i} onOpen={() => go({ kind: "credential", ref: c.ref })} />
              ))}
              {shownCredentials.length === 0 && (
                <div className="conn-empty">
                  <PlugIcon />
                  <p>{query ? `Nada coincide con «${query}».` : "Sin credenciales todavía. Una credencial se guarda cifrada en este equipo y la pueden usar varias conexiones."}</p>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="conn-view">
          <button className="link conn-back" onClick={() => back(false)}>
            <BackIcon />
            {tab === "connections" ? "Conexiones" : "Credenciales"}
          </button>
          {body}
        </div>
      )}
    </div>
  );
}
