import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating } from "@floating-ui/react";
import type { Auth } from "../../auth/useAuth";
import type { Assets } from "../../board/assets";
import type { BoardDoc } from "../../board/document";
import type { BoardView } from "../../board/view";
import type { LiveClient } from "../../live/client";
import { ShareError } from "../../sharing/api";
import type { GeneralAccess, ShareDetail } from "../../sharing/contract";
import { ACCESS_OPTIONS, LINK_WARNING, parseEmails, republishNeedsConfirm, screenOf, statusLine, whoCanOpen } from "../../sharing/dialog";
import { credentialKindLabel, publishPlan, withServerProblem, type PublishPlan } from "../../sharing/plan";
import { initialSteps, runPublish, STEP_LABEL, type StepId, type Steps } from "../../sharing/publish";
import type { Sharing } from "../../sharing/session";
import { drawBoard, renderThumbnail } from "../../sharing/thumbnail";
import { ServiceMark } from "../connections/marks";
import { BuildingIcon, CloseIcon, CopyLinkIcon, GlobeIcon, LockIcon } from "../icons";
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
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const ACCESS_ICON = { solo_yo: LockIcon, organizacion: BuildingIcon, enlace: GlobeIcon } as const;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function Preview({ view, doc }: Readonly<{ view: BoardView | null; doc: BoardDoc }>) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (view && ref.current) drawBoard(view, doc, ref.current);
  }, [view, doc]);
  return <canvas ref={ref} className="share-thumb" aria-hidden="true" />;
}

type Phase =
  | { kind: "idle" }
  | { kind: "confirm"; plan: PublishPlan; republish: boolean }
  | { kind: "publishing"; plan: PublishPlan; steps: Steps; republish: boolean }
  | { kind: "done"; share: ShareDetail; first: boolean }
  | { kind: "unpublish" };

/** The share popover of the open board, anchored to its Compartir button. */
export function ShareDialog({ anchor, sharing, auth, doc, assets, live, view, onClose, onToast, onOpenConnections }: Readonly<Props>) {
  const titleId = useId();
  const state = useSyncExternalStore(sharing.subscribe, sharing.get);
  const [share, setShare] = useState<ShareDetail | null | undefined>(undefined);
  const [published, setPublished] = useState<BoardDoc | null | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [access, setAccess] = useState<GeneralAccess>("solo_yo");
  const [chips, setChips] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [devEmail, setDevEmail] = useState("duena@example.com");
  const [devName, setDevName] = useState("Dueña de prueba");
  const panel = useRef<HTMLDivElement>(null);
  useSyncExternalStore(live.subscribe, () => live.version);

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
  const loadShare = useCallback(async () => {
    if (!api || !ready) return;
    try {
      const item = await api.shareOf(doc.id);
      if (!item) {
        setShare(null);
        setPublished(null);
        return;
      }
      const [detail, board] = await Promise.all([api.detail(item.id), api.publishedBoard(item.id).catch(() => null)]);
      setShare(detail);
      setPublished(board);
    } catch (e) {
      setError(message(e));
    }
    // doc.id only: the share follows the board, not its edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, ready, doc.id]);

  useEffect(() => {
    if (state.status === "loading") void sharing.load();
  }, [sharing, state.status]);
  useEffect(() => void loadShare(), [loadShare]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus() ?? panel.current?.focus());
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !anchor.contains(t)) onClose();
    };
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      if (opener?.isConnected) opener.focus();
    };
  }, [anchor, onClose]);

  useEffect(() => {
    requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus());
  }, [phase.kind]);

  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (phase.kind === "confirm" || phase.kind === "unpublish") setPhase({ kind: "idle" });
      else if (phase.kind !== "publishing") onClose();
    } else if (e.key === "Tab" && panel.current) {
      const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length);
      if (!items.length) return;
      const i = items.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1;
      e.preventDefault();
      items[next].focus();
    }
  };

  const allow = state.status === "ready" || state.status === "signedOut" ? state.info.allowNetworks : [];
  const screen = screenOf(state, share, doc, published, import.meta.env.DEV);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const startPublish = (republish: boolean) => {
    setError(null);
    void live.reloadConnections().then(() => {
      const fresh = publishPlan(doc, live.connections ?? [], allow);
      if (republish && share && fresh.ready && !republishNeedsConfirm(fresh, share)) void publish(fresh, true);
      else setPhase({ kind: "confirm", plan: fresh, republish });
    });
  };

  const publish = async (p: PublishPlan, republish: boolean) => {
    setPhase({ kind: "publishing", plan: p, steps: initialSteps(p), republish });
    try {
      const next = await runPublish({
        sharing,
        board: doc,
        plan: p,
        assets,
        shareId: republish && share ? share.id : null,
        access: republish ? null : access,
        thumbnail: () => (view ? renderThumbnail(view, doc) : Promise.resolve(null)),
        onSteps: (steps) => setPhase({ kind: "publishing", plan: p, steps, republish }),
      });
      setShare(next);
      setPublished(doc);
      sharing.touch();
      setPhase({ kind: "done", share: next, first: !republish });
    } catch (e) {
      const planned = e instanceof ShareError ? withServerProblem(p, e) : p;
      if (e instanceof ShareError && e.code === "already_shared") {
        await loadShare();
        setPhase({ kind: "idle" });
        setError("Esta pizarra ya estaba compartida. Revisa la publicación y actualízala.");
        return;
      }
      setPhase({ kind: "confirm", plan: planned, republish });
      setError(message(e));
    }
  };

  const copy = (url: string) =>
    navigator.clipboard.writeText(url).then(
      () => onToast("Enlace copiado"),
      () => onToast("No se pudo copiar el enlace."),
    );

  const addChips = (text: string) => {
    const { emails, invalid } = parseEmails(text);
    setChips((c) => [...c, ...emails.filter((e) => !c.includes(e))]);
    setTyped(invalid.join(" "));
    if (invalid.length) setError(`«${invalid[0]}» no es un correo válido.`);
  };

  const invite = () =>
    run(async () => {
      if (!share || !api) return;
      const { emails, invalid } = parseEmails(typed);
      if (invalid.length) throw new Error(`«${invalid[0]}» no es un correo válido.`);
      const all = [...chips, ...emails.filter((e) => !chips.includes(e))];
      if (!all.length) return;
      setShare(await api.invite(share.id, all));
      setChips([]);
      setTyped("");
    });

  const changeAccess = (next: GeneralAccess) => {
    if (!share || !api) {
      setAccess(next);
      return;
    }
    void run(async () => {
      setShare(await api.setAccess(share.id, next));
      sharing.touch();
    });
  };

  const head = (
    <div className="share-head">
      <Preview view={view} doc={doc} />
      <div className="share-head-text">
        <h2 id={titleId}>Compartir «{doc.title}»</h2>
        {screen.kind === "published" && <p className="share-status">{statusLine(screen.share)}</p>}
        {screen.kind === "unpublished" && <p className="share-status">Sin publicar</p>}
      </div>
      <button type="button" className="icon share-close" aria-label="Cerrar" onClick={onClose} disabled={phase.kind === "publishing"}>
        <CloseIcon />
      </button>
    </div>
  );

  let body: React.ReactNode;
  if (phase.kind === "confirm" || phase.kind === "publishing") {
    body = <Confirm phase={phase} doc={doc} busy={phase.kind === "publishing"} onCancel={() => setPhase({ kind: "idle" })} onConfirm={() => void publish(phase.plan, phase.republish)} onOpenConnections={onOpenConnections} />;
  } else if (phase.kind === "done") {
    body = (
      <div className="share-section share-done" role="status">
        <p className="share-lead">{phase.first ? "La pizarra está publicada." : `Publicación actualizada a la versión ${phase.share.version}.`}</p>
        <div className="share-link">
          <input aria-label="Enlace" readOnly value={phase.share.url} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="signin" data-autofocus="" onClick={() => void copy(phase.share.url)}>Copiar enlace</button>
        </div>
        <p className="share-foot-text">{whoCanOpen(phase.share.access, phase.share.invites.length)}</p>
        <div className="share-actions">
          <button type="button" className="secondary small" onClick={() => setPhase({ kind: "idle" })}>Volver</button>
        </div>
      </div>
    );
  } else if (phase.kind === "unpublish" && share) {
    body = (
      <div className="share-section">
        <p className="share-lead">¿Dejar de compartir «{doc.title}»?</p>
        <p className="share-muted">El enlace deja de funcionar para todos. El servidor borra su copia de la pizarra y las credenciales que ninguna otra pizarra compartida usa. La pizarra de este equipo no cambia.</p>
        <div className="share-actions">
          <button type="button" className="secondary small" data-autofocus="" onClick={() => setPhase({ kind: "idle" })}>Cancelar</button>
          <button type="button" className="signin danger" disabled={busy} onClick={() => void run(async () => {
            await api!.unpublish(share.id);
            setShare(null);
            setPublished(null);
            sharing.touch();
            setPhase({ kind: "idle" });
            onToast("La pizarra ya no está compartida");
          })}>Dejar de compartir</button>
        </div>
      </div>
    );
  } else if (screen.kind === "unconfigured") {
    body = <p className="share-section share-muted">Este equipo no tiene un servidor para compartir configurado.</p>;
  } else if (screen.kind === "loading") {
    body = <p className="share-section share-muted" aria-busy="true">Cargando…</p>;
  } else if (screen.kind === "unreachable") {
    body = (
      <div className="share-section">
        <p className="share-muted">{screen.message}</p>
        <button type="button" className="secondary small" data-autofocus="" onClick={() => void sharing.load()}>Reintentar</button>
      </div>
    );
  } else if (screen.kind === "signedOut") {
    body = (
      <div className="share-section">
        <p className="share-lead">Compartir necesita una sesión de ModularIoT.</p>
        {screen.note && <p className="share-muted">{screen.note}</p>}
        <p className="share-muted">Con la sesión, el servidor sabe quién publica y a quién dejar entrar.</p>
        {auth.configured && (
          <button type="button" className="signin share-wide" data-autofocus="" disabled={auth.state.status === "pending"} onClick={() => void auth.signIn()}>
            {auth.state.status === "pending" ? "Continúa en el navegador…" : "Iniciar sesión"}
          </button>
        )}
        {screen.dev && (
          <form className="share-dev" onSubmit={(e) => {
            e.preventDefault();
            void run(() => sharing.devSignIn(devEmail, devName));
          }}>
            <p className="share-muted">Solo en desarrollo: el servidor corre con --dev-auth y entrega su propio token.</p>
            <label>Correo<input value={devEmail} onChange={(e) => setDevEmail(e.target.value)} {...(!auth.configured ? { "data-autofocus": "" } : {})} /></label>
            <label>Nombre<input value={devName} onChange={(e) => setDevName(e.target.value)} /></label>
            <button type="submit" className="secondary small" disabled={busy}>Entrar en desarrollo</button>
          </form>
        )}
        {!auth.configured && !screen.dev && <p className="share-muted">Esta compilación no tiene inicio de sesión configurado.</p>}
      </div>
    );
  } else if (screen.kind === "unpublished") {
    body = (
      <div className="share-section">
        <p className="share-muted">Publica la pizarra para crear un enlace. Nada sale de este equipo hasta que confirmes la lista de lo que se envía.</p>
        <AccessPicker value={access} onChange={setAccess} disabled={busy} />
        <div className="share-actions">
          <button type="button" className="signin" data-autofocus="" onClick={() => startPublish(false)}>Publicar…</button>
        </div>
      </div>
    );
  } else {
    const s = screen.share;
    const me = state.status === "ready" ? state.me : null;
    body = (
      <>
        {screen.changed && (
          <div className="share-section share-changed">
            <span>La pizarra cambió desde la versión {s.version}.</span>
            <button type="button" className="secondary small" onClick={() => startPublish(true)}>Actualizar publicación</button>
          </div>
        )}
        <div className="share-section">
          <div className="share-invite">
            <div className="share-chips" onClick={(e) => (e.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus()}>
              {chips.map((c) => (
                <span key={c} className="share-chip">
                  {c}
                  <button type="button" aria-label={`Quitar ${c}`} onClick={() => setChips((all) => all.filter((x) => x !== c))}>×</button>
                </span>
              ))}
              <input
                aria-label="Invitar por correo"
                placeholder={chips.length ? "" : "Invitar por correo"}
                value={typed}
                data-autofocus=""
                onChange={(e) => {
                  const v = e.target.value;
                  if (/[\s,;]$/.test(v)) addChips(v);
                  else setTyped(v);
                }}
                onPaste={(e) => {
                  e.preventDefault();
                  addChips(typed + " " + e.clipboardData.getData("text"));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (typed.trim()) addChips(typed);
                    else void invite();
                  } else if (e.key === "Backspace" && !typed && chips.length) setChips((c) => c.slice(0, -1));
                }}
              />
            </div>
            <span className="share-role" title="Las personas invitadas pueden ver la pizarra, no editarla">Lector</span>
            <button type="button" className="signin" disabled={busy || (!chips.length && !typed.trim())} onClick={() => void invite()}>Invitar</button>
          </div>
        </div>
        <div className="share-section">
          <h3>Personas con acceso</h3>
          <ul className="share-people">
            <li>
              <span className="share-avatar" aria-hidden="true">{initials(s.owner.name)}</span>
              <span className="share-person">
                <span>{s.owner.name}{me ? " (tú)" : ""}</span>
                {s.owner.email && <span className="share-muted">{s.owner.email}</span>}
              </span>
              <span className="share-muted">Propietario</span>
            </li>
            {s.invites.map((i) => (
              <li key={i.email}>
                <span className="share-avatar" aria-hidden="true">{initials(i.email)}</span>
                <span className="share-person"><span>{i.email}</span></span>
                <select aria-label={`Acceso de ${i.email}`} value="lector" disabled={busy} onChange={(e) => {
                  if (e.target.value === "quitar") void run(async () => setShare(await api!.uninvite(s.id, i.email)));
                }}>
                  <option value="lector">Lector</option>
                  <option value="quitar">Quitar acceso</option>
                </select>
              </li>
            ))}
          </ul>
        </div>
        <div className="share-section">
          <h3>Acceso general</h3>
          <AccessPicker value={s.access} onChange={changeAccess} disabled={busy} />
        </div>
        <div className="share-foot">
          <span className="share-foot-text">{whoCanOpen(s.access, s.invites.length)}</span>
          <button type="button" className="secondary small" onClick={() => void copy(s.url)}>
            <CopyLinkIcon /> Copiar enlace
          </button>
        </div>
        <div className="share-foot share-foot-end">
          <button type="button" className="link-danger" onClick={() => setPhase({ kind: "unpublish" })}>Dejar de compartir</button>
        </div>
      </>
    );
  }

  return (
    <FloatingPortal>
      <div
        ref={(el) => {
          panel.current = el;
          refs.setFloating(el);
        }}
        className="share-popover"
        style={floatingStyles}
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {head}
        {body}
        {error && <p className="share-error" role="alert">{error}</p>}
      </div>
    </FloatingPortal>
  );
}

function AccessPicker({ value, onChange, disabled }: Readonly<{ value: GeneralAccess; onChange: (a: GeneralAccess) => void; disabled?: boolean }>) {
  const Icon = ACCESS_ICON[value];
  const option = ACCESS_OPTIONS.find((o) => o.value === value)!;
  return (
    <>
      <div className="share-access">
        <span className="share-access-icon"><Icon /></span>
        <span className="share-access-text">
          <select aria-label="Acceso general" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as GeneralAccess)}>
            {ACCESS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <span className="share-muted">{option.hint}</span>
        </span>
      </div>
      {value === "enlace" && <p className="share-warning" role="note">{LINK_WARNING}</p>}
    </>
  );
}

const STEP_TEXT = { pending: "En espera", running: "Enviando", done: "Listo", error: "Falló" } as const;

function Confirm({ phase, doc, busy, onCancel, onConfirm, onOpenConnections }: Readonly<{
  phase: Extract<Phase, { kind: "confirm" | "publishing" }>;
  doc: BoardDoc;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onOpenConnections: () => void;
}>) {
  const { plan } = phase;
  const nodes = Object.keys(doc.nodes).length;
  const images = plan.images.length;
  return (
    <div className="share-section share-confirm">
      <h3 tabIndex={-1} data-autofocus="">Esto sale de este equipo</h3>
      <ul className="share-leaving">
        <li>La pizarra «{doc.title}», {nodes === 1 ? "1 nodo" : `${nodes} nodos`}</li>
        <li>{images === 0 ? "Ninguna imagen" : images === 1 ? "1 imagen" : `${images} imágenes`}</li>
        {plan.connections.length === 0 && <li>Ninguna conexión</li>}
        {plan.connections.map((c) => (
          <li key={c.id} className={c.problem ? "share-conn blocked" : "share-conn"}>
            <ServiceMark type={c.type} size={20} />
            <span className="share-conn-text">
              <span>{c.name}</span>
              <span className="share-muted">
                {c.credential ? `Credencial «${c.credential.name}» · ${credentialKindLabel(c.credential.kind)}` : "Sin credencial"}
              </span>
              {c.problem && (
                <span className="share-problem">
                  {c.problem.reason} {c.problem.fix}
                </span>
              )}
              {c.note && !c.problem && <span className="share-note">{c.note}</span>}
            </span>
          </li>
        ))}
      </ul>
      {plan.board.map((p) => (
        <p key={p.reason} className="share-problem">{p.reason} {p.fix}</p>
      ))}
      {!plan.ready && (
        <p className="share-muted">
          Corrige lo marcado para publicar.{" "}
          <button type="button" className="link" onClick={onOpenConnections}>Abrir Conexiones</button>
        </p>
      )}
      <p className="share-muted">Los secretos de las credenciales viajan cifrados al servidor de compartir y nunca se muestran a quienes abren el enlace.</p>
      {phase.kind === "publishing" && (
        <ol className="share-steps" aria-live="polite">
          {(Object.keys(STEP_LABEL) as StepId[]).map((id) => (
            <li key={id} data-state={phase.steps[id].state}>
              <span>{STEP_LABEL[id]}</span>
              <span className="share-muted">{phase.steps[id].detail ?? STEP_TEXT[phase.steps[id].state]}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="share-actions">
        <button type="button" className="secondary small" onClick={onCancel} disabled={busy}>Cancelar</button>
        <button type="button" className="signin" onClick={onConfirm} disabled={busy || !plan.ready}>
          {busy ? "Publicando…" : phase.republish ? "Actualizar publicación" : "Publicar"}
        </button>
      </div>
    </div>
  );
}
