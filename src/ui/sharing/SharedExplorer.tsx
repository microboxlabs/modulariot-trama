import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { SharingApi } from "../../sharing/api";
import type { GeneralAccess, ListScope, ShareListItem } from "../../sharing/contract";
import { ago } from "../../sharing/dialog";
import type { Sharing } from "../../sharing/session";
import { CloseIcon, SearchIcon } from "../icons";
import "./sharing.css";

export const SCOPE_LABEL: Record<ListScope, string> = { mine: "Por mí", withMe: "Conmigo" };
const ACCESS_LABEL: Record<GeneralAccess, string> = { solo_yo: "Solo invitados", organizacion: "Organización", enlace: "Enlace público" };

export function accessBadge(a: ShareListItem["access"]): string {
  const noun = a.invites === 1 ? "invitado" : "invitados";
  const invites = a.invites ? ` · ${a.invites} ${noun}` : "";
  return a.general === "solo_yo" && !a.invites ? "Solo tú" : ACCESS_LABEL[a.general] + invites;
}

function emptyText(query: string, scope: ListScope): string {
  if (query) return "Ninguna pizarra coincide con la búsqueda.";
  return scope === "mine" ? "Todavía no compartes ninguna pizarra. Usa Compartir en una pizarra para publicarla." : "Nadie ha compartido pizarras contigo todavía.";
}

export function matches(item: ShareListItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || item.title.toLowerCase().includes(q) || item.owner.name.toLowerCase().includes(q) || (item.owner.email ?? "").includes(q);
}

/** The server's thumbnail of a share, fetched with the session and shown from a blob URL. */
export function ShareThumb({ api, path }: Readonly<{ api: SharingApi; path: string | null }>) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    let made: string | null = null;
    api.image(path).then((blob) => {
      if (!alive) return;
      made = URL.createObjectURL(blob);
      setUrl(made);
    }, () => {});
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [api, path]);
  return url ? <img className="shared-card-thumb" src={url} alt="" /> : <span className="shared-card-thumb empty" aria-hidden="true" />;
}

export function useSharePage(sharing: Sharing, scope: ListScope, limit = 24) {
  const state = useSyncExternalStore(sharing.subscribe, sharing.get);
  const revision = useSyncExternalStore(sharing.subscribe, () => sharing.revision);
  const [items, setItems] = useState<ShareListItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = state.status === "ready";
  const tenant = state.status === "ready" ? state.me.tenant : null;
  const load = useCallback(async (cursor: string | null) => {
    if (!sharing.api || !ready) return;
    try {
      const page = await sharing.api.list(scope, { cursor, limit });
      setItems((cur) => (cursor && cur ? [...cur, ...page.items] : page.items));
      setNext(page.nextCursor);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    // tenant: the list belongs to the active organisation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharing, scope, limit, ready, tenant]);
  useEffect(() => {
    void load(null);
  }, [load, revision]);
  useEffect(() => {
    const again = () => void load(null);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [load]);
  return { state, items, next, error, more: () => load(next), reload: () => load(null) };
}

interface Props {
  sharing: Sharing;
  initial: ListScope;
  onOpen: (item: ShareListItem, scope: ListScope) => void;
  onSignIn: () => void;
  onSignUp?: () => void;
  onClose: () => void;
}

/** All boards shared by or with this person, in the main area. */
export function SharedExplorer({ sharing, initial, onOpen, onSignIn, onSignUp, onClose }: Readonly<Props>) {
  const [scope, setScope] = useState<ListScope>(initial);
  const [query, setQuery] = useState("");
  const { state, items, next, error, more } = useSharePage(sharing, scope);
  const shown = items?.filter((i) => matches(i, query)) ?? null;

  let body: React.ReactNode;
  if (state.status === "unconfigured") body = <p className="shared-muted">Este equipo no tiene un servidor para compartir configurado.</p>;
  else if (state.status === "unreachable") body = <p className="shared-muted">{state.message}</p>;
  else if (state.status === "signedOut") body = (
    <div className="shared-empty">
      <p className="shared-muted">Inicia sesión para ver las pizarras compartidas.</p>
      <button type="button" className="signin" onClick={onSignIn}>Iniciar sesión</button>
      {onSignUp && <button type="button" className="link" onClick={onSignUp}>Crear cuenta</button>}
    </div>
  );
  else if (error) body = <p className="shared-muted" role="alert">{error}</p>;
  else if (!shown) body = <p className="shared-muted" aria-busy="true">Cargando…</p>;
  else if (!shown.length) body = (
    <p className="shared-muted shared-empty">
      {emptyText(query, scope)}
    </p>
  );
  else body = (
    <>
      <ul className="shared-grid">
        {shown.map((item) => (
          <li key={item.id}>
            <button type="button" className="shared-card" onClick={() => onOpen(item, scope)}>
              {sharing.api && <ShareThumb api={sharing.api} path={item.thumbnailUrl} />}
              <span className="shared-card-title">{item.title}</span>
              <span className="shared-muted">{scope === "mine" ? `Versión ${item.version}` : item.owner.name} · {ago(item.updatedAt)}</span>
              <span className="shared-badge">{accessBadge(item.access)}</span>
            </button>
          </li>
        ))}
      </ul>
      {next && !query && <button type="button" className="secondary small shared-more" onClick={() => void more()}>Cargar más</button>}
    </>
  );

  return (
    <section className="shared-pane shared-explorer" aria-label="Pizarras compartidas">
      <header className="shared-explorer-head">
        <h2>Compartidas</h2>
        <div className="shared-tabs" role="tablist">
          {(["mine", "withMe"] as const).map((s) => (
            <button key={s} type="button" role="tab" aria-selected={scope === s} onClick={() => setScope(s)}>{SCOPE_LABEL[s]}</button>
          ))}
        </div>
        <label className="shared-search">
          <SearchIcon />
          <input aria-label="Buscar en compartidas" placeholder="Buscar" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button type="button" className="icon" aria-label="Cerrar" title="Cerrar" onClick={onClose}><CloseIcon /></button>
      </header>
      <div className="shared-explorer-body">{body}</div>
    </section>
  );
}

/** The sidebar's short lists of shared boards. */
export function SharedSidebar({ sharing, onOpen, onAll }: Readonly<{ sharing: Sharing; onOpen: (item: ShareListItem, scope: ListScope) => void; onAll: (scope: ListScope) => void }>) {
  const mine = useSharePage(sharing, "mine", 5);
  const withMe = useSharePage(sharing, "withMe", 5);
  if (mine.state.status !== "ready") return null;
  const group = (scope: ListScope, page: typeof mine) => (
    <div className="shared-side-group">
      <button type="button" className="shared-side-heading" onClick={() => onAll(scope)}>{SCOPE_LABEL[scope]}</button>
      {page.items?.length === 0 && <div className="none">Ninguna</div>}
      {page.items?.map((item) => (
        <button key={item.id} type="button" className="item shared-side-item" title={`${item.title} · ${accessBadge(item.access)}`} onClick={() => onOpen(item, scope)}>
          <span className="item-title">{item.title}</span>
        </button>
      ))}
      {page.next && <button type="button" className="link" onClick={() => onAll(scope)}>Ver todas</button>}
    </div>
  );
  return (
    <section className="board-folder shared-side" aria-label="Compartidas">
      <h3 className="sidebar-section-title">
        <button type="button" className="folder-toggle" onClick={() => onAll("mine")}>Compartidas</button>
      </h3>
      {group("mine", mine)}
      {group("withMe", withMe)}
    </section>
  );
}
