import { useCallback, useEffect, useRef, useState } from "react";
import { localServer, type Connection, type Credential, type CredentialKind } from "../dashboard/server";
import { CREATABLE, kindOf, sendsPlaintext, typeOf, type TypeId } from "../connections/registry";
import { ago, connectionMatches, credentialMatches, SESSION_LABEL, STATUS_LABEL } from "../connections/format";
import { motionVars } from "./onboarding/motion";
import { ConnectionForm } from "./connections/ConnectionForm";
import { CredentialForm, message } from "./connections/CredentialForm";
import { ConnectionDetail, CredentialDetail, PlatformDetail, ProjectDetail } from "./connections/Details";
import { Gallery, kindItems, shownItems, TYPE_ITEMS, type GalleryItem } from "./connections/Gallery";
import { KindMark, OriginBadge, PlugIcon, SearchIcon, ServiceMark, StatusIcon } from "./connections/marks";
import "./connections.css";

export { PlugIcon };

/** A connection to show when the dialog opens, from an AI app's `connection_open`; `seq` tells a repeat from the same one. */
export interface ConnectionTarget {
  id: string;
  focus: "credential" | "details";
  seq: number;
}

/** The form for a new connection of `type`. */
export interface NewConnectionTarget {
  type: TypeId;
  seq: number;
}

type Tab = "connections" | "credentials";
type View =
  | { kind: "list" }
  | { kind: "gallery" }
  | { kind: "new"; type: TypeId }
  | { kind: "connection"; id: string }
  | { kind: "edit"; id: string; credential?: boolean }
  | { kind: "credential-gallery" }
  | { kind: "new-credential"; credential: CredentialKind }
  | { kind: "credential"; ref: string }
  | { kind: "edit-credential"; ref: string };

const KIND_ITEMS = kindItems(CREATABLE);

interface Crumb {
  label: string;
  go?: () => void;
}

function used(at: string | undefined): string {
  return at ? `Usada ${ago(at)}` : "Sin uso";
}

function PlatformCard({ c, onOpen, index }: Readonly<{ c: Connection; onOpen: () => void; index: number }>) {
  const session = c.session!;
  const signedIn = session.state === "signed_in";
  return (
    <button className="conn-card" onClick={onOpen} style={{ ["--i" as string]: Math.min(index, 10) }} aria-label={`${c.name}, ${SESSION_LABEL[session.state]}`}>
      <div className="card-top">
        <ServiceMark type={c.type} size={30} />
        <div className="card-title">
          <span className="app-name">{c.name}</span>
          <span className="app-sub">{signedIn ? (session.organizationName ?? session.organization) : "Tu organización"}</span>
        </div>
        <StatusIcon status={signedIn ? c.status : "missing_credential"} label={SESSION_LABEL[session.state]} />
      </div>
      <div className="card-target">
        <span className="mono">{c.target}</span>
      </div>
      <div className="card-foot">
        <span className={signedIn ? "cred-mini" : "cred-mini warn"}>{SESSION_LABEL[session.state]}</span>
        <span className="card-used">{used(c.health.lastUsedAt)}</span>
      </div>
    </button>
  );
}

function ConnectionCard({ c, onOpen, index }: { c: Connection; onOpen: () => void; index: number }) {
  if (c.session) return <PlatformCard c={c} onOpen={onOpen} index={index} />;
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
      <div className="card-target">
        <span className="mono">{c.target}</span>
        {sendsPlaintext(c.settings) && (
          <span className="plain-badge" title="Con este modo TLS la contraseña puede viajar sin cifrar">
            sin cifrar
          </span>
        )}
      </div>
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

const CREDENTIAL_VIEWS = new Set<View["kind"]>(["credential-gallery", "new-credential", "credential", "edit-credential"]);

/** Where Escape goes from a view other than the list; null means back to the list. */
function parentOf(view: View): View | null {
  if (view.kind === "edit") return { kind: "connection", id: view.id };
  if (view.kind === "edit-credential") return { kind: "credential", ref: view.ref };
  if (view.kind === "new") return { kind: "gallery" };
  if (view.kind === "new-credential") return { kind: "credential-gallery" };
  return null;
}

/** A printable key typed outside a field and outside the gallery grid. */
function typesText(e: React.KeyboardEvent): boolean {
  if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return false;
  const target = e.target as HTMLElement;
  return !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) && !target.closest(".gallery-grid");
}

function crumbsOf(view: View, name: string, nav: { go: (v: View) => void; back: () => void; open: (v: View) => void }): Crumb[] {
  if (view.kind === "list") return [{ label: "Conexiones" }];
  const credentials = CREDENTIAL_VIEWS.has(view.kind);
  const root: Crumb = { label: credentials ? "Credenciales" : "Conexiones", go: nav.back };
  switch (view.kind) {
    case "gallery":
    case "credential-gallery":
      return [root, { label: "Nueva" }];
    case "new":
      return [root, { label: "Nueva", go: () => nav.go({ kind: "gallery" }) }, { label: typeOf(view.type).label }];
    case "new-credential":
      return [root, { label: "Nueva", go: () => nav.go({ kind: "credential-gallery" }) }, { label: kindOf(view.credential).label }];
    case "connection":
    case "credential":
      return [root, { label: name }];
    case "edit":
      return [root, { label: name, go: () => nav.open({ kind: "connection", id: view.id }) }, { label: "Editar" }];
    case "edit-credential":
      return [root, { label: name, go: () => nav.open({ kind: "credential", ref: view.ref }) }, { label: "Editar" }];
  }
}

function shownTab(view: View, tab: Tab, onCredentials: boolean): Tab {
  if (onCredentials) return "credentials";
  return view.kind === "list" ? tab : "connections";
}

function placeholderOf(view: View, tab: Tab): string {
  if (view.kind === "gallery") return "Buscar un servicio";
  if (view.kind === "credential-gallery") return "Buscar un tipo de credencial";
  return tab === "connections" ? "Buscar por nombre, tipo, servidor o credencial" : "Buscar por nombre, tipo o conexión";
}

function Crumbs({ crumbs }: Readonly<{ crumbs: Crumb[] }>) {
  return (
    <h2 className="conn-crumbs">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        const path = crumbs
          .slice(0, i + 1)
          .map((p) => p.label)
          .join("/");
        return (
          <span key={path} className="crumb">
            {i > 0 && (
              <span className="crumb-sep" aria-hidden="true">
                ›
              </span>
            )}
            {c.go && !last ? (
              <button type="button" className="crumb-link" onClick={c.go}>
                {c.label}
              </button>
            ) : (
              <span className="crumb-here" aria-current={i > 0 ? "page" : undefined}>
                {c.label}
              </span>
            )}
          </span>
        );
      })}
    </h2>
  );
}

function ConnectionList({ error, reload, connections, tab, query, shownConnections, shownCredentials, go }: Readonly<{
  error: string | null;
  reload: () => void;
  connections: Connection[] | null;
  tab: Tab;
  query: string;
  shownConnections: Connection[];
  shownCredentials: Credential[];
  go: (next: View) => void;
}>) {
  return (
    <>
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
  );
}

interface Nav {
  go: (next: View) => void;
  back: (reloadToo?: boolean) => void;
  open: (next: View) => void;
  reload: () => void;
  setTab: (tab: Tab) => void;
}

function ViewBody({ view, connection, credential, credentials, gallery, nav, onSignIn }: Readonly<{
  view: View;
  connection: Connection | undefined;
  credential: Credential | undefined;
  credentials: Credential[];
  gallery: { items: GalleryItem[]; query: string; onPick: (id: string) => void; search: React.RefObject<HTMLInputElement | null> };
  nav: Nav;
  onSignIn?: () => void;
}>) {
  const { go, back, open, reload, setTab } = nav;
  switch (view.kind) {
    case "list":
      return null;
    case "gallery":
    case "credential-gallery":
      return <Gallery items={gallery.items} label={view.kind === "gallery" ? "Tipos de conexión" : "Tipos de credencial"} query={gallery.query} onPick={gallery.onPick} search={gallery.search} />;
    case "new":
      return (
        <ConnectionForm
          key={view.type}
          type={typeOf(view.type)}
          credentials={credentials}
          onChangeType={() => go({ kind: "gallery" })}
          onDone={(saved) => {
            reload();
            if (saved) open({ kind: "connection", id: saved.id });
            else back(false);
          }}
        />
      );
    case "new-credential":
      return (
        <CredentialForm
          key={view.credential}
          kind={view.credential}
          onChangeKind={() => go({ kind: "credential-gallery" })}
          onDone={(saved) => {
            reload();
            if (saved) open({ kind: "credential", ref: saved.ref });
            else back(false);
          }}
        />
      );
  }
  if (connection) return <ConnectionBody view={view} connection={connection} credentials={credentials} nav={nav} onSignIn={onSignIn} />;
  if (credential && view.kind === "edit-credential") {
    return (
      <CredentialForm
        existing={credential}
        onDone={() => {
          reload();
          open({ kind: "credential", ref: credential.ref });
        }}
      />
    );
  }
  if (credential && view.kind === "credential") {
    return (
      <CredentialDetail
        key={credential.ref}
        credential={credential}
        onEdit={() => open({ kind: "edit-credential", ref: credential.ref })}
        onDeleted={() => back()}
        onChanged={reload}
        onOpenConnection={(id) => {
          setTab("connections");
          open({ kind: "connection", id });
        }}
      />
    );
  }
  return <p className="ai-muted">Ya no existe.</p>;
}

function ConnectionBody({ view, connection, credentials, nav, onSignIn }: Readonly<{ view: View; connection: Connection; credentials: Credential[]; nav: Nav; onSignIn?: () => void }>) {
  const { back, open, reload, setTab } = nav;
  if (view.kind === "edit") {
    return (
      <ConnectionForm
        type={typeOf(connection.type)}
        existing={connection}
        credentials={credentials}
        focusCredential={view.credential}
        onDone={() => {
          reload();
          open({ kind: "connection", id: connection.id });
        }}
      />
    );
  }
  if (connection.session) return <PlatformDetail key={connection.id} connection={connection} onSignIn={onSignIn} />;
  if (connection.type === "PROJECT") return <ProjectDetail key={connection.id} connection={connection} onChanged={reload} />;
  return (
    <ConnectionDetail
      key={connection.id}
      connection={connection}
      onEdit={() => open({ kind: "edit", id: connection.id })}
      onDeleted={() => back()}
      onChanged={reload}
      onOpenCredential={(ref) => {
        setTab("credentials");
        open({ kind: "credential", ref });
      }}
    />
  );
}

export function Connections({ onSignIn, target }: Readonly<{ onSignIn?: () => void; target?: ConnectionTarget | NewConnectionTarget | null }> = {}) {
  const server = localServer();
  const [tab, setTab] = useState<Tab>("connections");
  const [view, setView] = useState<View>({ kind: "list" });
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [typeQuery, setTypeQuery] = useState("");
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
  useEffect(() => {
    if (!target) return;
    setTab("connections");
    setQuery("");
    if ("type" in target) {
      setView({ kind: "new", type: target.type });
      return;
    }
    setConnections(null);
    setView(target.focus === "credential" ? { kind: "edit", id: target.id, credential: true } : { kind: "connection", id: target.id });
    reload();
  }, [target, reload]);

  const picking = view.kind === "gallery" || view.kind === "credential-gallery";
  const showsRecord = view.kind === "connection" || view.kind === "edit" || view.kind === "credential" || view.kind === "edit-credential";
  const waiting = showsRecord && connections === null;
  const items: GalleryItem[] = view.kind === "credential-gallery" ? KIND_ITEMS : TYPE_ITEMS;

  const go = (next: View) => {
    if (view.kind === "list") trigger.current = document.activeElement as HTMLElement | null;
    if (next.kind === "gallery" || next.kind === "credential-gallery") {
      setTypeQuery("");
      requestAnimationFrame(() => search.current?.focus());
    }
    setView(next);
  };
  const back = (reloadToo = true) => {
    if (reloadToo) reload();
    setView({ kind: "list" });
    requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : search.current)?.focus());
  };
  const pick = (id: string) => {
    if (view.kind === "credential-gallery") setView({ kind: "new-credential", credential: id as CredentialKind });
    else setView({ kind: "new", type: id as TypeId });
  };
  const up = () => {
    const parent = parentOf(view);
    if (parent) go(parent);
    else back(false);
  };

  const searching = view.kind === "list" || picking;
  const onEscape = (e: React.KeyboardEvent) => {
    const value = picking ? typeQuery : query;
    if (value && searching) {
      e.preventDefault();
      e.stopPropagation();
      (picking ? setTypeQuery : setQuery)("");
    } else if (view.kind !== "list") {
      e.preventDefault();
      e.stopPropagation();
      up();
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") onEscape(e);
    else if (searching && typesText(e)) search.current?.focus();
  };

  const onSearchKey = (e: React.KeyboardEvent) => {
    if (!picking) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      search.current?.closest(".conn-panel")?.querySelector<HTMLElement>(".gallery-cell")?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = shownItems(items, typeQuery).find((t) => t.available);
      if (first) pick(first.id);
    }
  };

  const switchTab = (next: Tab) => {
    setTab(next);
    if (view.kind !== "list") back(false);
  };

  const connection = view.kind === "connection" || view.kind === "edit" ? connections?.find((c) => c.id === view.id) : undefined;
  const credential = view.kind === "credential" || view.kind === "edit-credential" ? credentials.find((c) => c.ref === view.ref) : undefined;
  const shownConnections = (connections ?? []).filter((c) => connectionMatches(c, query));
  const shownCredentials = credentials.filter((c) => credentialMatches(c, query));

  const onCredentials = CREDENTIAL_VIEWS.has(view.kind);
  const crumbs = crumbsOf(view, (connection ?? credential)?.name ?? "—", { go, back: () => back(false), open: setView });

  const body = (
    <ViewBody
      view={view}
      connection={connection}
      credential={credential}
      credentials={credentials}
      gallery={{ items, query: typeQuery, onPick: pick, search }}
      nav={{ go, back, open: setView, reload, setTab }}
      onSignIn={onSignIn}
    />
  );

  const tabOf = shownTab(view, tab, onCredentials);
  const placeholder = placeholderOf(view, tab);

  return (
    <div className="conn-panel" style={motionVars()} onKeyDown={onKeyDown}>
      <Crumbs crumbs={crumbs} />
      {(view.kind === "list" || picking) && (
        <div className="conn-toolbar">
          <div className="segmented conn-tabs" role="tablist" aria-label="Conexiones y credenciales">
            <button role="tab" aria-selected={tabOf === "connections"} className={tabOf === "connections" ? "on" : ""} onClick={() => switchTab("connections")}>
              Conexiones <span className="tab-count">{connections?.length ?? 0}</span>
            </button>
            <button role="tab" aria-selected={tabOf === "credentials"} className={tabOf === "credentials" ? "on" : ""} onClick={() => switchTab("credentials")}>
              Credenciales <span className="tab-count">{credentials.length}</span>
            </button>
          </div>
          <div className="conn-search">
            <SearchIcon />
            <input
              ref={search}
              value={picking ? typeQuery : query}
              onChange={(e) => (picking ? setTypeQuery : setQuery)(e.target.value)}
              onKeyDown={onSearchKey}
              placeholder={placeholder}
              aria-label={picking ? "Buscar un tipo" : "Buscar"}
              data-autofocus=""
            />
          </div>
          <button
            className={picking ? "primary small conn-new placeholder" : "primary small conn-new"}
            onClick={() => go(tab === "connections" ? { kind: "gallery" } : { kind: "credential-gallery" })}
            aria-hidden={picking || undefined}
            disabled={picking}
          >
            {tabOf === "connections" ? "Nueva conexión" : "Nueva credencial"}
          </button>
        </div>
      )}
      {view.kind === "list" && (
        <ConnectionList error={error} reload={reload} connections={connections} tab={tab} query={query} shownConnections={shownConnections} shownCredentials={shownCredentials} go={go} />
      )}
      {waiting && <p className="ai-muted">{error ?? "Abriendo conexiones…"}</p>}
      {view.kind !== "list" && !waiting && (
        <div className={picking ? "conn-view gallery" : "conn-view"} key={view.kind}>
          {body}
        </div>
      )}
    </div>
  );
}
