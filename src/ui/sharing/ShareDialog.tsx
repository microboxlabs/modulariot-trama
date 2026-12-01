import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating } from "@floating-ui/react";
import type { Auth } from "../../auth/useAuth";
import type { Assets } from "../../board/assets";
import type { BoardDoc } from "../../board/document";
import type { BoardView } from "../../board/view";
import type { LiveClient } from "../../live/client";
import { ShareError, type SharingApi } from "../../sharing/api";
import type { ApiError, DirectoryEntry, GeneralAccess, Identity, ShareDetail } from "../../sharing/contract";
import {
  accessOptions, COPY_LABEL, elsewhereOf, fromInvite, initials, invitees, membersLabel, parseEmails, principalKey, problemOf, screenOf, statusLine, suggestions, whoCanOpen, type Elsewhere, type Principal, type Problem, type Screen, type Suggestion,
} from "../../sharing/dialog";
import { boardFile, boardPng, exportName, saveExport } from "../../sharing/export";
import { credentialKindLabel, firstProblem, publishLine, publishPlan, withServerProblem, type PublishPlan } from "../../sharing/plan";
import { runPublish } from "../../sharing/publish";
import type { Sharing } from "../../sharing/session";
import { drawBoard, renderThumbnail } from "../../sharing/thumbnail";
import { ServiceMark } from "../connections/marks";
import { openExternal } from "../external";
import { BuildingIcon, CaretIcon, CloseIcon, CopyLinkIcon, FileIcon, GlobeIcon, ImageIcon, LockIcon, MoreIcon, PencilIcon, PlusIcon, TeamIcon } from "../icons";
import { Menu, type MenuEntry } from "../Menu";
import "./sharing.css";

interface Props {
  anchor: HTMLElement;
  sharing: Sharing;
  auth: Auth;
  doc: BoardDoc;
  assets: Assets;
  live: LiveClient;
  view: BoardView | null;
  onClose: () => void;
  onToast: (message: string) => void;
  onOpenConnections: () => void;
  onRename: (title: string) => void;
}

type Tab = "share" | "export";
type Busy = null | "publish" | "invite" | "access" | "unpublish" | "export";
type Refusal = { code: string; message: string; details?: NonNullable<ApiError["error"]["details"]> };

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const ACCESS_ICON = { solo_yo: LockIcon, organizacion: BuildingIcon, enlace: GlobeIcon } as const;
/** Layers the dialog opens in a portal; a click on them is not a click outside. */
const LAYER = "data-share-layer";

function ProblemLine({ problem }: Readonly<{ problem: Problem }>) {
  return (
    <p className="share-error" role="alert">
      {problem.text}
      {problem.link && (
        <>
          {" "}
          <button type="button" className="link" onClick={() => openExternal(problem.link!)}>Abrir el equipo en ModularIoT</button>
        </>
      )}
    </p>
  );
}

function Preview({ view, doc }: Readonly<{ view: BoardView | null; doc: BoardDoc }>) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (view && ref.current) drawBoard(view, doc, ref.current, 2);
  }, [view, doc]);
  return (
    <span className="share-thumb-frame" aria-hidden="true">
      <canvas ref={ref} className="share-thumb" />
    </span>
  );
}

/** The index after `i` among `n` items, wrapping at both ends; `i` is -1 when none is current. */
function cycle(i: number, n: number, back: boolean): number {
  if (!back) return (i + 1) % n;
  return i <= 0 ? n - 1 : i - 1;
}

function trapTab(e: KeyboardEvent, panel: HTMLElement) {
  const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  e.preventDefault();
  items[cycle(i, items.length, e.shiftKey)].focus();
}

function personDetail(p: Principal): string {
  if (p.type === "team") return membersLabel(p.members);
  return p.name ? p.email : "Por correo electrónico";
}

function MenuButton({ label, buttonLabel, className, items, menuClass = "", children }: Readonly<{ label: string; buttonLabel?: string; className: string; items: MenuEntry[]; menuClass?: string; children: ReactNode }>) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <span className="share-menu-anchor">
      <button ref={ref} type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-label={buttonLabel ?? label} onClick={() => setOpen((o) => !o)}>
        {children}
      </button>
      {open && (
        <Menu label={label} items={items} className={`share-menu ${menuClass}`} onClose={(refocus) => {
          setOpen(false);
          if (refocus) ref.current?.focus();
        }} />
      )}
    </span>
  );
}

/** The share popover of the open board, anchored to its Compartir button. */
export function ShareDialog({ anchor, sharing, auth, doc, assets, live, view, onClose, onToast, onOpenConnections, onRename }: Readonly<Props>) {
  const titleId = useId();
  const tabsId = useId();
  const state = useSyncExternalStore(sharing.subscribe, sharing.get);
  const [share, setShare] = useState<ShareDetail | null | undefined>(undefined);
  const [published, setPublished] = useState<BoardDoc | null | undefined>(undefined);
  const [elsewhere, setElsewhere] = useState<Elsewhere | null>(null);
  const orgs = useSyncExternalStore(sharing.organizations.subscribe, sharing.organizations.get);
  const [tab, setTab] = useState<Tab>("share");
  const [access, setAccess] = useState<GeneralAccess>("solo_yo");
  const [pending, setPending] = useState<Principal[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<Problem | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [confirmUnpublish, setConfirmUnpublish] = useState(false);
  const [devEmail, setDevEmail] = useState("duena@example.com");
  const [devName, setDevName] = useState("Dueña de prueba");
  const panel = useRef<HTMLDialogElement>(null);
  const liveVersion = useSyncExternalStore(live.subscribe, () => live.version);

  const { refs, floatingStyles } = useFloating({
    open: true,
    elements: { reference: anchor },
    placement: "bottom",
    strategy: "fixed",
    middleware: [offset(10), flip(), shift({ padding: 12 }), size({ padding: 12, apply: ({ availableHeight, elements }) => void elements.floating.style.setProperty("--share-max-h", `${Math.max(240, availableHeight)}px`) })],
    whileElementsMounted: autoUpdate,
  });

  const ready = state.status === "ready";
  const api = sharing.api;
  const me = state.status === "ready" ? state.me : null;
  const org = me?.tenantName ?? null;
  const allow = useMemo(() => (state.status === "ready" || state.status === "signedOut" ? state.info.allowNetworks : []), [state]);

  const loadShare = useCallback(async () => {
    if (!api || !ready) return;
    try {
      const item = await api.shareOf(doc.id);
      const other = elsewhereOf(item, sharing.organization(), sharing.organizations.get().list);
      setElsewhere(other);
      if (other) return;
      if (!item) {
        setShare(null);
        setPublished(null);
        return;
      }
      const [detail, board] = await Promise.all([api.detail(item.id), api.publishedBoard(item.id).catch(() => null)]);
      setShare(detail);
      setPublished(board);
    } catch (e) {
      setError(problemOf(e, org));
    }
    // doc.id only: the share follows the board, not its edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, ready, doc.id]);

  useEffect(() => {
    if (state.status === "loading") void sharing.load();
  }, [sharing, state.status]);
  useEffect(() => void loadShare(), [loadShare]);
  useEffect(() => void live.reloadConnections(), [live]);
  useEffect(() => setRefusal(null), [liveVersion, doc]);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => (panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current)?.focus());
    const outside = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!panel.current?.contains(t) && !anchor.contains(t) && !t.closest?.(`[${LAYER}]`)) close.current();
    };
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      if (opener?.isConnected) opener.focus();
    };
  }, [anchor]);

  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (confirmUnpublish) setConfirmUnpublish(false);
      else if (busy !== "publish") onClose();
    } else if (e.key === "Tab" && panel.current) trapTab(e, panel.current);
  };

  useEffect(() => {
    if (confirmUnpublish) requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>(".share-foot [data-autofocus]")?.focus());
  }, [confirmUnpublish]);

  const screen = screenOf(state, share, doc, published, import.meta.env.DEV, elsewhere);
  const basePlan = useMemo(() => (live.connections ? publishPlan(doc, live.connections, allow) : null), [doc, live.connections, liveVersion, allow]); // eslint-disable-line react-hooks/exhaustive-deps
  const plan = basePlan && refusal ? withServerProblem(basePlan, refusal) : basePlan;

  const run = async (what: Busy, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(problemOf(e, org));
    } finally {
      setBusy(null);
    }
  };

  const copy = (url: string) =>
    navigator.clipboard.writeText(url).then(
      () => onToast("Enlace copiado"),
      () => onToast("No se pudo copiar el enlace."),
    );

  const publish = async () => {
    setBusy("publish");
    setError(null);
    setRefusal(null);
    try {
      await live.reloadConnections();
      const fresh = publishPlan(doc, live.connections ?? [], allow);
      if (!fresh.ready) return;
      const first = !share;
      const next = await runPublish({
        sharing,
        board: doc,
        plan: fresh,
        assets,
        shareId: share?.id ?? null,
        access: first ? access : null,
        invites: first ? invitees(pending) : null,
        thumbnail: () => (view ? renderThumbnail(view, doc) : Promise.resolve(null)),
      });
      setShare(next);
      setPublished(doc);
      setPending([]);
      sharing.touch();
      if (first) await copy(next.url);
      else onToast("Publicación actualizada");
    } catch (e) {
      if (e instanceof ShareError && e.code === "already_shared") {
        await loadShare();
        if (!e.details?.organization) setError({ text: "Esta pizarra ya estaba publicada. Revisa la publicación y actualízala.", link: null });
      } else if (e instanceof ShareError && basePlan && withServerProblem(basePlan, e) !== basePlan) {
        setRefusal({ code: e.code, message: e.message, details: e.details });
      } else setError(problemOf(e, org));
    } finally {
      setBusy(null);
    }
  };

  const published_ = screen.kind === "published" ? screen.share : null;
  const people: Principal[] = published_ ? published_.invites.map(fromInvite) : pending;
  const taken = new Set([...people.map(principalKey), ...(me?.email ? [`e:${me.email}`] : []), ...(published_?.owner.email ? [`e:${published_.owner.email}`] : [])]);
  const currentAccess = published_?.access ?? access;

  const add = (list: Principal[]) => {
    const fresh = list.filter((p) => !taken.has(principalKey(p)));
    if (!fresh.length) return;
    if (!published_ || !api) {
      setPending((all) => [...all, ...fresh]);
      return;
    }
    void run("invite", async () => setShare(await api.invite(published_.id, invitees(fresh))));
  };

  const remove = (p: Principal) => {
    if (!published_ || !api) {
      setPending((all) => all.filter((x) => principalKey(x) !== principalKey(p)));
      return;
    }
    void run("invite", async () => setShare(await (p.type === "email" ? api.uninvite(published_.id, p.email) : api.uninviteTeam(published_.id, p.team))));
  };

  const changeAccess = (next: GeneralAccess) => {
    if (!published_ || !api) {
      setAccess(next);
      return;
    }
    void run("access", async () => {
      setShare(await api.setAccess(published_.id, next));
      sharing.touch();
    });
  };

  const unpublish = () =>
    run("unpublish", async () => {
      if (!published_ || !api) return;
      await api.unpublish(published_.id);
      setShare(null);
      setPublished(null);
      setConfirmUnpublish(false);
      sharing.touch();
      onToast("La pizarra ya no está compartida");
    });

  const exportAs = (kind: "trama" | "png") =>
    run("export", async () => {
      const blob = kind === "trama" ? boardFile(doc) : await boardPng(view!, doc);
      const saved = await saveExport(blob, exportName(doc.title, kind), kind === "trama" ? { name: "Pizarra de Trama", ext: "trama" } : { name: "Imagen PNG", ext: "png" });
      if (saved) onToast("Pizarra exportada");
    });

  const onTabKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next: Tab = tab === "share" ? "export" : "share";
    setTab(next);
    document.getElementById(`${tabsId}-${next}`)?.focus();
  };

  const shareBody =
    screen.kind === "published" || screen.kind === "unpublished" ? (
      <ShareForm
        api={api}
        titleId={titleId}
        taken={taken}
        busy={busy}
        people={people}
        published={published_}
        me={me}
        access={currentAccess}
        org={org}
        plan={plan}
        changed={screen.kind === "published" && screen.changed}
        error={error}
        confirmUnpublish={confirmUnpublish}
        onAdd={add}
        onRemove={remove}
        onAccess={changeAccess}
        onError={setError}
        onOpenConnections={onOpenConnections}
        onConfirmUnpublish={setConfirmUnpublish}
        onUnpublish={() => void unpublish()}
        onPublish={() => void publish()}
        onCopy={(url) => void copy(url)}
      />
    ) : (
      <ShareMessage
        screen={screen}
        sharing={sharing}
        auth={auth}
        activeName={sharing.organizations.nameOf(orgs.active)}
        busy={busy}
        dev={{ email: devEmail, name: devName, setEmail: setDevEmail, setName: setDevName }}
        onDevSignIn={() => void run("access", () => sharing.devSignIn(devEmail, devName))}
      />
    );

  const exportBody = <ExportList busy={busy} view={view} error={tab === "export" ? error : null} onExport={(kind) => void exportAs(kind)} />;

  return (
    <FloatingPortal>
      <dialog
        open
        ref={(el) => {
          panel.current = el;
          refs.setFloating(el);
        }}
        className="share-popover"
        style={floatingStyles}
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="share-head">
          <div className="share-head-text">
            <h2 id={titleId}>Compartir esta pizarra</h2>
            {published_ && <p className="share-status">{statusLine(published_)}{screen.kind === "published" && screen.changed ? " · Tiene cambios sin publicar" : ""}</p>}
          </div>
          {published_ && (
            <MenuButton label="Más opciones" className="icon share-head-button" menuClass="share-menu-down" items={[{ label: "Dejar de compartir", run: () => setConfirmUnpublish(true) }]}>
              <MoreIcon />
            </MenuButton>
          )}
          <button type="button" className="icon share-head-button" aria-label="Cerrar" onClick={onClose} disabled={busy === "publish"}>
            <CloseIcon />
          </button>
        </div>
        <BoardCard view={view} doc={doc} onRename={onRename} />
        <div className="share-tabs" role="tablist" aria-label="Compartir o exportar">
          {(["share", "export"] as const).map((t) => (
            <button key={t} id={`${tabsId}-${t}`} type="button" role="tab" aria-selected={tab === t} aria-controls={`${tabsId}-${t}-panel`} tabIndex={tab === t ? 0 : -1} onKeyDown={onTabKey} onClick={() => setTab(t)}>
              {t === "share" ? "Compartir" : "Exportación"}
            </button>
          ))}
        </div>
        <div id={`${tabsId}-${tab}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} className="share-panel">
          {tab === "share" ? shareBody : exportBody}
        </div>
      </dialog>
    </FloatingPortal>
  );
}

type MessageScreen = Exclude<Screen, { kind: "published" } | { kind: "unpublished" }>;

interface DevFields {
  email: string;
  name: string;
  setEmail: (v: string) => void;
  setName: (v: string) => void;
}

function ShareMessage({ screen, sharing, auth, activeName, busy, dev, onDevSignIn }: Readonly<{
  screen: MessageScreen;
  sharing: Sharing;
  auth: Auth;
  activeName: string | null;
  busy: Busy;
  dev: DevFields;
  onDevSignIn: () => void;
}>) {
  if (screen.kind === "unconfigured") return <p className="share-muted share-message">Este equipo no tiene un servidor para compartir configurado.</p>;
  if (screen.kind === "loading") return <p className="share-muted share-message" aria-busy="true">Cargando…</p>;
  if (screen.kind === "unreachable") {
    return (
      <div className="share-message">
        <p className="share-muted">{screen.message}</p>
        <button type="button" className="secondary small" onClick={() => void sharing.load()}>Reintentar</button>
      </div>
    );
  }
  if (screen.kind === "elsewhere") {
    const { name, member, slug } = screen.organization;
    return (
      <div className="share-message">
        <p>Esta pizarra está publicada en {name}.</p>
        {member ? (
          <>
            <p className="share-muted">Cambia a {name} para ver o actualizar la publicación. Ahora estás en {activeName}.</p>
            <button type="button" className="signin share-wide" data-autofocus="" onClick={() => void sharing.switchOrganization(slug)}>Cambiar a {name}</button>
          </>
        ) : (
          <p className="share-muted">Ya no perteneces a esa organización, así que no puedes cambiarla desde aquí.</p>
        )}
      </div>
    );
  }
  return <SignedOutMessage screen={screen} auth={auth} busy={busy} dev={dev} onDevSignIn={onDevSignIn} />;
}

function SignedOutMessage({ screen, auth, busy, dev, onDevSignIn }: Readonly<{
  screen: Extract<Screen, { kind: "signedOut" }>;
  auth: Auth;
  busy: Busy;
  dev: DevFields;
  onDevSignIn: () => void;
}>) {
  const pending = auth.state.status === "pending";
  return (
    <div className="share-message">
      <p>Para compartir, inicia sesión en ModularIoT.</p>
      {screen.note && <p className="share-muted">{screen.note}</p>}
      {auth.configured && (
        <button type="button" className="signin share-wide" data-autofocus="" disabled={pending} onClick={() => void auth.signIn()}>
          {pending ? "Continúa en el navegador…" : "Iniciar sesión"}
        </button>
      )}
      {auth.canSignUp && !pending && (
        <button type="button" className="link" onClick={() => void auth.signUp()}>Crear cuenta</button>
      )}
      {screen.dev && (
        <form className="share-dev" onSubmit={(e) => {
          e.preventDefault();
          onDevSignIn();
        }}>
          <p className="share-muted">Solo en desarrollo.</p>
          <label>Correo<input value={dev.email} onChange={(e) => dev.setEmail(e.target.value)} {...(auth.configured ? {} : { "data-autofocus": "" })} /></label>
          <label>Nombre<input value={dev.name} onChange={(e) => dev.setName(e.target.value)} /></label>
          <button type="submit" className="secondary small" disabled={busy !== null}>Entrar en desarrollo</button>
        </form>
      )}
      {!auth.configured && !screen.dev && <p className="share-muted">Esta compilación no tiene inicio de sesión configurado.</p>}
    </div>
  );
}

interface ShareFormProps {
  api: SharingApi | null;
  titleId: string;
  taken: ReadonlySet<string>;
  busy: Busy;
  people: Principal[];
  published: ShareDetail | null;
  me: Identity | null;
  access: GeneralAccess;
  org: string | null;
  plan: PublishPlan | null;
  changed: boolean;
  error: Problem | null;
  confirmUnpublish: boolean;
  onAdd: (list: Principal[]) => void;
  onRemove: (p: Principal) => void;
  onAccess: (a: GeneralAccess) => void;
  onError: (p: Problem | null) => void;
  onOpenConnections: () => void;
  onConfirmUnpublish: (v: boolean) => void;
  onUnpublish: () => void;
  onPublish: () => void;
  onCopy: (url: string) => void;
}

function ShareForm(p: Readonly<ShareFormProps>) {
  const { api, titleId, published, me, plan } = p;
  const owner = published ? published.owner : { name: me?.name ?? "", email: me?.email ?? null };
  const blocked = plan ? firstProblem(plan) : null;
  const isMe = !!me && (!published || published.owner.email === me.email);
  return (
    <>
      {api && <InviteField api={api} taken={p.taken} disabled={p.busy === "invite"} onAdd={p.onAdd} onError={(text) => p.onError(text === null ? null : { text, link: null })} />}
      <section className="share-section" aria-labelledby={`${titleId}-people`}>
        <h3 id={`${titleId}-people`}>Personas con acceso</h3>
        <ul className="share-people">
          <li>
            <span className="share-avatar" aria-hidden="true">{initials(owner.name || owner.email || "?")}</span>
            <span className="share-person">
              <span>{owner.name}{isMe ? " (tú)" : ""}</span>
              {owner.email && <span className="share-muted">{owner.email}</span>}
            </span>
            <span className="share-role-text">Propietario</span>
          </li>
          {p.people.map((person) => <PersonRow key={principalKey(person)} person={person} onRemove={p.onRemove} />)}
        </ul>
      </section>
      <section className="share-section" aria-labelledby={`${titleId}-access`}>
        <h3 id={`${titleId}-access`}>Acceso general</h3>
        <AccessPicker value={p.access} org={p.org} onChange={p.onAccess} />
      </section>
      {plan && (!published || p.changed || blocked) && (
        <PublishLine plan={plan} blocked={blocked} onOpenConnections={p.onOpenConnections} />
      )}
      {p.error && <ProblemLine problem={p.error} />}
      <ShareFoot {...p} blocked={blocked} />
    </>
  );
}

function PersonRow({ person, onRemove }: Readonly<{ person: Principal; onRemove: (p: Principal) => void }>) {
  const team = person.type === "team";
  return (
    <li>
      <span className="share-avatar" aria-hidden="true">{team ? <TeamIcon /> : initials(person.name ?? person.email)}</span>
      <span className="share-person">
        <span>{team ? person.name ?? person.team : person.name ?? person.email}</span>
        <span className="share-muted">{personDetail(person)}</span>
      </span>
      <MenuButton
        label={`Acceso de ${team ? person.name ?? person.team : person.email}`}
        className="share-role-button"
        items={[{ label: "Lector", hint: "Puede ver, pero no editar.", checked: true }, "sep", { label: "Quitar acceso", run: () => onRemove(person) }]}
      >
        Lector <CaretIcon />
      </MenuButton>
    </li>
  );
}

function ShareFoot({ published, busy, changed, blocked, confirmUnpublish, access, people, org, onConfirmUnpublish, onUnpublish, onPublish, onCopy }: Readonly<ShareFormProps & { blocked: ReturnType<typeof firstProblem> | null }>) {
  if (confirmUnpublish && published) {
    return (
      <div className="share-foot">
        <span className="share-foot-text">El enlace deja de funcionar para todos. La pizarra de este equipo no cambia.</span>
        <span className="share-foot-actions">
          <button type="button" className="secondary small" data-autofocus="" onClick={() => onConfirmUnpublish(false)}>Cancelar</button>
          <button type="button" className="signin danger" disabled={busy !== null} onClick={onUnpublish}>Dejar de compartir</button>
        </span>
      </div>
    );
  }
  return (
    <div className="share-foot">
      <span className="share-foot-text">{whoCanOpen(access, people.length, org)}</span>
      <span className="share-foot-actions">
        {changed && !blocked && (
          <button type="button" className="secondary small" disabled={busy !== null} onClick={onPublish}>
            {busy === "publish" ? "Actualizando…" : "Actualizar publicación"}
          </button>
        )}
        {published ? (
          <button type="button" className="signin share-copy" onClick={() => onCopy(published.url)}>
            <CopyLinkIcon /> {COPY_LABEL[published.access]}
          </button>
        ) : (
          <button type="button" className="signin share-copy" disabled={busy !== null || !!blocked} onClick={onPublish}>
            <CopyLinkIcon /> {busy === "publish" ? "Publicando…" : "Publicar y copiar enlace"}
          </button>
        )}
      </span>
    </div>
  );
}

function ExportList({ busy, view, error, onExport }: Readonly<{ busy: Busy; view: BoardView | null; error: Problem | null; onExport: (kind: "trama" | "png") => void }>) {
  return (
    <ul className="share-exports">
      <li>
        <button type="button" className="share-export" disabled={busy === "export"} onClick={() => onExport("trama")}>
          <span className="share-export-icon"><FileIcon /></span>
          <span className="share-person">
            <span>Archivo de Trama (.trama)</span>
            <span className="share-muted">La pizarra, para abrirla en Trama.</span>
          </span>
        </button>
      </li>
      <li>
        <button type="button" className="share-export" disabled={busy === "export" || !view} onClick={() => onExport("png")}>
          <span className="share-export-icon"><ImageIcon /></span>
          <span className="share-person">
            <span>Imagen (PNG)</span>
            <span className="share-muted">Un dibujo de la pizarra, sin el fondo de los mapas.</span>
          </span>
        </button>
      </li>
      {error && <li><ProblemLine problem={error} /></li>}
    </ul>
  );
}

function SuggestionAvatar({ suggestion }: Readonly<{ suggestion: Suggestion }>) {
  let icon: ReactNode;
  if (suggestion.principal.type === "team") icon = <TeamIcon />;
  else if (suggestion.typed) icon = <PlusIcon />;
  else icon = initials(suggestion.title);
  return <span className="share-avatar" aria-hidden="true">{icon}</span>;
}

function BoardCard({ view, doc, onRename }: Readonly<{ view: BoardView | null; doc: BoardDoc; onRename: (title: string) => void }>) {
  const [editing, setEditing] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing !== null) input.current?.select();
  }, [editing !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => {
    if (editing === null) return;
    const next = editing.trim() || "Sin título";
    if (next !== doc.title) onRename(next);
    setEditing(null);
  };
  return (
    <div className="share-card">
      <Preview view={view} doc={doc} />
      {editing === null ? (
        <>
          <span className="share-card-title">{doc.title}</span>
          <button type="button" className="icon share-head-button" aria-label="Cambiar el nombre de la pizarra" onClick={() => setEditing(doc.title)}>
            <PencilIcon />
          </button>
        </>
      ) : (
        <input
          ref={input}
          className="share-card-input"
          aria-label="Nombre de la pizarra"
          value={editing}
          onChange={(e) => setEditing(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(null);
            }
          }}
        />
      )}
    </div>
  );
}

function AccessPicker({ value, org, onChange }: Readonly<{ value: GeneralAccess; org: string | null; onChange: (a: GeneralAccess) => void }>) {
  const options = accessOptions(org);
  const Icon = ACCESS_ICON[value];
  const option = options.find((o) => o.value === value)!;
  return (
    <div className="share-access">
      <span className="share-access-icon" aria-hidden="true"><Icon /></span>
      <span className="share-access-text">
        <MenuButton
          label="Acceso general"
          buttonLabel={`Acceso general: ${option.label}`}
          className="share-access-button"
          items={options.map((o) => ({ label: o.label, hint: o.hint, checked: o.value === value, run: () => o.value !== value && onChange(o.value) }))}
        >
          {option.label} <CaretIcon />
        </MenuButton>
        <span className="share-muted">{option.hint}</span>
      </span>
    </div>
  );
}

function PublishLine({ plan, blocked, onOpenConnections }: Readonly<{ plan: PublishPlan; blocked: ReturnType<typeof firstProblem>; onOpenConnections: () => void }>) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const images = plan.images.length;
  const problems = plan.connections.filter((c) => c.problem).length + plan.board.length;
  const hasDetails = plan.connections.length > 0 || images > 0 || problems > 1;
  return (
    <div className="share-line">
      <div className="share-line-row">
        {blocked ? (
          <span className="share-problem" role="alert">{blocked.reason} {blocked.fix}</span>
        ) : (
          <span className="share-muted">{publishLine(plan)}</span>
        )}
        {blocked?.connection && <button type="button" className="link" onClick={onOpenConnections}>Abrir Conexiones</button>}
        {hasDetails && (
          <button type="button" className="link" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen((o) => !o)}>
            Detalles
          </button>
        )}
      </div>
      {open && (
        <ul id={detailsId} className="share-details">
          {plan.connections.map((c) => (
            <li key={c.id}>
              <ServiceMark type={c.type} size={18} />
              <span className="share-person">
                <span>{c.name}</span>
                <span className="share-muted">{c.credential ? `Credencial «${c.credential.name}» · ${credentialKindLabel(c.credential.kind)}` : "Sin credencial"}</span>
                {c.problem && c.problem.reason !== blocked?.reason && <span className="share-problem">{c.problem.reason} {c.problem.fix}</span>}
              </span>
            </li>
          ))}
          {plan.board.slice(blocked && !blocked.connection ? 1 : 0).map((p) => (
            <li key={p.reason}><span className="share-problem">{p.reason} {p.fix}</span></li>
          ))}
          {images > 0 && <li><span className="share-muted">{images === 1 ? "1 imagen de notas" : `${images} imágenes de notas`}</span></li>}
        </ul>
      )}
    </div>
  );
}

function InviteField({ api, taken, disabled, onAdd, onError }: Readonly<{
  api: SharingApi;
  taken: ReadonlySet<string>;
  disabled: boolean;
  onAdd: (list: Principal[]) => void;
  onError: (message: string | null) => void;
}>) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [found, setFound] = useState<DirectoryEntry[]>([]);
  const [recent, setRecent] = useState<DirectoryEntry[]>([]);
  const listId = useId();
  const optionId = (i: number) => `${listId}-${i}`;

  useEffect(() => {
    let alive = true;
    api.directory("", 8).then((r) => alive && setRecent(r), () => {});
    return () => {
      alive = false;
    };
  }, [api]);

  useEffect(() => {
    const q = text.trim();
    if (!q) {
      setFound([]);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => api.directory(q, 8).then((r) => alive && setFound(r), () => alive && setFound([])), 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [api, text]);

  const rows = suggestions(text, text.trim() ? found : recent, taken);
  const chips = suggestions("", recent, taken).slice(0, 4);

  const { refs, floatingStyles } = useFloating({
    open,
    placement: "bottom-start",
    strategy: "fixed",
    middleware: [offset(4), flip(), size({
        apply: ({ rects, elements }) => {
          elements.floating.style.width = `${rects.reference.width}px`;
        },
      })],
    whileElementsMounted: autoUpdate,
  });

  const pick = (p: Principal) => {
    onAdd([p]);
    setText("");
    setActive(-1);
    onError(null);
  };

  const addTyped = (raw: string) => {
    const { emails, invalid } = parseEmails(raw);
    if (emails.length) onAdd(emails.map((email) => ({ type: "email", email, name: null })));
    setText(invalid.join(" "));
    onError(invalid.length ? `«${invalid[0]}» no es un correo válido.` : null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      if (!rows.length) return;
      setActive((i) => cycle(i, rows.length, e.key === "ArrowUp"));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0 && rows[active]) pick(rows[active].principal);
      else if (text.trim()) addTyped(text);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
    } else if (e.key === "Tab") setOpen(false);
  };

  const showHint = text.trim() !== "" && !text.includes("@");
  return (
    <div className="share-invite">
      <div ref={refs.setReference} className="share-invite-box">
        <input
          className="share-invite-input"
          role="combobox"
          aria-label="Invita a personas o equipos por correo electrónico"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
          placeholder="Invita a personas o equipos por correo electrónico"
          value={text}
          disabled={disabled}
          data-autofocus=""
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            const v = e.target.value;
            setOpen(true);
            setActive(-1);
            if (/[\s,;]$/.test(v) && parseEmails(v).emails.length) addTyped(v);
            else setText(v);
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text");
            if (!/[\s,;]/.test(pasted.trim())) return;
            e.preventDefault();
            addTyped(`${text} ${pasted}`);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {open && (rows.length > 0 || showHint) && (
        <FloatingPortal>
          <div ref={refs.setFloating} style={floatingStyles} className="share-suggest" {...{ [LAYER]: "" }} onPointerDown={(e) => e.preventDefault()}>
            <ul id={listId} role="listbox" aria-label="Sugerencias">
              {rows.map((r, i) => (
                <li // NOSONAR the combobox input handles the keys of its options through aria-activedescendant
                  key={principalKey(r.principal)} id={optionId(i)} role="option" aria-selected={i === active} className="share-suggest-row" onClick={() => pick(r.principal)} onPointerEnter={() => setActive(i)}>
                  <SuggestionAvatar suggestion={r} />
                  <span className="share-person">
                    <span>{r.title}</span>
                    <span className="share-muted">{r.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
            {showHint && <p className="share-suggest-hint">Sigue escribiendo un correo electrónico.</p>}
          </div>
        </FloatingPortal>
      )}
      {chips.length > 0 && (
        <div className="share-chips" aria-label="Personas recientes">
          {chips.map((c) => (
            <button key={principalKey(c.principal)} type="button" className="share-chip" disabled={disabled} onClick={() => pick(c.principal)} aria-label={`Invitar a ${c.title}`}>
              <PlusIcon /> {c.principal.type === "email" ? c.principal.name?.split(" ")[0] ?? c.principal.email : c.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
