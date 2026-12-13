import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { canvasDropClaim, dropClaim, type DropEvent } from "./drops";
import { appInfo, type AiApps, type AppId } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import type { Project } from "../projects/projects";
import { effortSupport, liveModeLabel, permissionSupport, readChoice, writeChoice, type ChoiceKind } from "../session/controls";
import { dictation, dictationAvailable, joinDictated, reduceDictation, type DictationState } from "../session/dictation";
import { modelSupport, readModel, writeModel } from "../session/models";
import { attachSupport, withAttachments, type SavedAttachment } from "../session/references";
import type { Session, SessionInfo } from "../session/session";
import type { SessionRecord } from "../session/sessionIndex";
import { isDesktop } from "../storage/storage";
import { withNodeRefs, type NodeRef, type RefInfo } from "../board/attach";
import { AppMark } from "./AppMark";
import { agentWorking, fieldHeight, primaryAction, rowControls, statusLight } from "./composerState";
import { ArrowUpIcon, AttachmentIcon, CaretIcon, FolderIcon, GearIcon, HistoryIcon, LeftIcon, ListIcon, MicIcon, NoteIcon, PlusIcon, SparkIcon, StopIcon } from "./icons";
import { Menu, menuNumber, type MenuEntry } from "./Menu";
import { AttachedCards, type AttachedNode, type DrawNode } from "./NodeAttachments";

const WAIT_MS = 5 * 60_000;
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const CMD = MAC ? "⌘" : "Ctrl+";

interface Props {
  apps: AiApps;
  activeApp: AppId | null;
  /** The chosen app is connected (or not yet known to be disconnected). */
  activeReady: boolean;
  connectedApps: AppId[];
  onPick: (id: AppId) => void;
  activity: ActivityLog;
  board: { id: string; title: string } | null;
  /** Text the onboarding handed back after the person connected an app. */
  draft: string;
  onDraft: (text: string) => void;
  onNewNote: () => void;
  onAddComponent: () => void;
  /** Present when the board has queries. */
  onRemap?: () => void;
  onNewBoard: () => void;
  /** Starts the onboarding (nothing connected) or the AI settings, keeping the prompt. */
  onConnect: (prompt: string) => void;
  onToast: (text: string) => void;
  /** The project's agent session; CLI agents run in it. */
  session: Session;
  project: Project;
  projects: Project[];
  desktop: boolean;
  onOpenProject: (id: string) => void;
  onRevealProject: () => void;
  onRevealBoard: () => void;
  onSearchBoards: () => void;
  onNewProject: () => void;
  onAddFolder: () => void;
  onImportProject: () => void;
  onExportProject: () => void;
  /** A session just started from the composer: show the panel the first time. */
  onSessionStarted: (app: AppId) => void;
  onShowSession: () => void;
  onNewSession: (app: AppId) => void;
  onResume: (app: AppId, id: string) => void;
  /** Board nodes attached to the next message. */
  nodes: AttachedNode[];
  drawNode: DrawNode;
  onRemoveNode: (ref: NodeRef) => void;
  onFocusNode: (id: string) => void;
  /** The message went out with these nodes. */
  onNodesSent: (sent: RefInfo[]) => void;
}

/** What the agent receives: the person's words plus which board they are looking at. */
export function promptFor(text: string, board: { id: string; title: string } | null): string {
  if (!board) return text;
  return `${text}\n\n(Trama: trabaja en la pizarra «${board.title}», id ${board.id}, que tengo abierta. Usa las herramientas de Trama.)`;
}

type Open = null | "plus" | "history" | "target" | "project" | "model" | "effort" | "permission";

export function Composer(props: Props) {
  const { apps, activeApp, activeReady, connectedApps, onPick, activity, board, draft, onDraft, onConnect, onToast, session, project } = props;
  const projectId = project.id;
  const [files, setFiles] = useState<Attachment[]>([]);
  const [open, setOpen] = useState<Open>(null);
  const [earlier, setEarlier] = useState<SessionRecord[] | null>(null);
  const [waiting, setWaiting] = useState<{ app: AppId; since: number } | null>(null);
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const last = useSyncExternalStore(activity.subscribe, activity.get);
  const st = useSyncExternalStore(session.subscribe, session.get);
  const info = useSyncExternalStore(session.subscribe, session.getInfo);

  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  const [permission, setPermission] = useState<string | null>(null);
  useEffect(() => {
    setModel(activeApp ? readModel(projectId, activeApp) : null);
    setEffort(activeApp ? readChoice("effort", projectId, activeApp) : null);
    setPermission(activeApp ? readChoice("permission", projectId, activeApp) : null);
  }, [activeApp, projectId]);

  const name = activeApp ? appInfo(activeApp).name : null;
  const cli = !!activeApp && appInfo(activeApp).kind === "cli";
  const canAttach = attachSupport(activeApp);
  const show = rowControls(activeApp, activeReady);
  const sameApp = "app" in st && st.app === activeApp;
  const live = sameApp && session.running();
  const working = agentWorking(st, activeApp);
  const primary = primaryAction(draft, sending, working);

  // ---------- attachments ----------
  const addFiles = useCallback(
    (more: Attachment[]) => {
      setFiles((cur) => {
        const next = [...cur, ...more];
        const problem = attachmentProblem(next);
        if (problem) {
          onToast(problem);
          return cur;
        }
        return next;
      });
    },
    [onToast],
  );

  useEffect(() => {
    if (!isDesktop()) return;
    let off = () => {};
    let gone = false;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen<DropEvent>("attachments-dropped", (e) => {
        const claim = dropClaim();
        if (claim) {
          claim(e.payload.files);
          return;
        }
        const rest = canvasDropClaim()?.(e.payload) ?? e.payload.files;
        if (!rest.length) return;
        addFiles(rest.map(fromPicked));
        field.current?.focus();
      }).then((u) => (gone ? u() : (off = u))),
    ).catch(() => { if (!gone) onToast("No se pudo activar la recepción de archivos arrastrados."); });
    return () => {
      gone = true;
      off();
    };
  }, [addFiles, onToast]);

  const pick = async () => {
    if (!isDesktop()) {
      onToast("Adjuntar archivos solo está en la app de escritorio.");
      return;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    addFiles((await invoke<Picked[]>("attachments_pick")).map(fromPicked));
    field.current?.focus();
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    const all = [...e.clipboardData.files];
    if (!all.length) return;
    e.preventDefault();
    const images = all.filter((f) => f.type.startsWith("image/"));
    if (images.length < all.length) onToast("Para adjuntar otros archivos, arrástralos aquí o usa + › Adjuntar archivos.");
    if (!images.length) return;
    if (!canAttach.ok) {
      onToast(canAttach.reason);
      return;
    }
    addFiles(await Promise.all(images.map(fromPasted)));
  };

  // ---------- settings ----------
  const idleSession = live && (st.status === "ready" || st.status === "done" || (st.status === "waiting" && st.reason === "input"));
  const apply = (cmd: string | null, what: string) => {
    if (!live) return;
    if (cmd && idleSession) void session.send(cmd);
    else onToast(`${what} se aplica a la próxima conversación.`);
  };

  const chooseModel = (value: string | null) => {
    if (!activeApp) return;
    setModel(value);
    writeModel(projectId, activeApp, value);
    const sw = modelSupport(activeApp)?.switchCommand;
    apply(value && sw ? sw(value) : null, "El modelo");
  };

  const choose = (kind: ChoiceKind, value: string | null) => {
    if (!activeApp) return;
    (kind === "effort" ? setEffort : setPermission)(value);
    writeChoice(kind, projectId, activeApp, value);
    const sup = kind === "effort" ? effortSupport(activeApp) : permissionSupport(activeApp);
    apply(sup?.switchCommand?.(value) ?? null, kind === "effort" ? "El esfuerzo" : "El modo de permisos");
  };

  // ---------- dictation ----------
  const [dict, setDict] = useState<DictationState>({ phase: "off" });
  const before = useRef("");
  // Cleared on send, so a final transcript arriving late does not refill the field.
  const accepting = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const canDictate = dictationAvailable();
  const dictating = dict.phase === "starting" || dict.phase === "listening";
  const dictatingRef = useRef(false);
  dictatingRef.current = dictating;

  useEffect(() => {
    if (!canDictate) return;
    let off = () => {};
    let gone = false;
    void dictation
      .listen((e) => {
        setDict((s) => reduceDictation(s, e));
        if (e.state === "text" && accepting.current) onDraft(joinDictated(before.current, e.text));
      })
      .then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off();
      void dictation.stop().catch(() => {});
    };
  }, [canDictate, onDraft]);

  const toggleDictation = async () => {
    if (dictating) {
      await dictation.stop().catch(() => {});
      return;
    }
    before.current = draftRef.current;
    accepting.current = true;
    try {
      setDict({ phase: "starting" });
      await dictation.start();
      field.current?.focus();
    } catch (e) {
      setDict({ phase: "error", problem: { code: "start", message: e instanceof Error ? e.message : String(e), settings: null } });
    }
  };

  // ---------- waiting for apps outside Trama ----------
  useEffect(() => {
    if (waiting && last && last.at >= waiting.since) setWaiting(null);
  }, [last, waiting]);

  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(() => setWaiting(null), WAIT_MS);
    return () => clearTimeout(id);
  }, [waiting]);

  // ---------- focus and size ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField = t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
      if (((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "l") || (e.key === "/" && !inField && !e.metaKey && !e.ctrlKey && !e.altKey)) {
        e.preventDefault();
        field.current?.focus();
      } else if (e.key === "Escape" && dictatingRef.current && !inField) {
        void dictation.stop().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const resize = useCallback(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${fieldHeight(el.scrollHeight)}px`;
  }, []);
  useLayoutEffect(resize, [draft, files.length, resize]);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    const ro = new ResizeObserver(resize);
    ro.observe(el.parentElement!);
    return () => ro.disconnect();
  }, [resize]);

  // ---------- send and stop ----------
  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    accepting.current = false;
    if (dictating) await dictation.stop().catch(() => {});
    if (!activeApp || !activeReady) {
      onConnect(text);
      return;
    }
    setSending(true);
    try {
      const sent = props.nodes.flatMap((n) => (n.info ? [n.info] : []));
      const base = withNodeRefs(promptFor(text, board), board?.id ?? null, sent);
      if (cli) {
        const saved = files.length ? await commitAttachments(projectId, files) : [];
        const { prompt, startImages } = withAttachments(activeApp, base, saved, !live);
        if (live) await session.send(prompt);
        else {
          await session.start(activeApp, prompt, "new", { images: startImages });
          props.onSessionStarted(activeApp);
        }
        onDraft("");
        setFiles([]);
        props.onNodesSent(sent);
        return;
      }
      const { prefilled } = await apps.send(activeApp, base);
      if (!prefilled) await navigator.clipboard.writeText(base).catch(() => {});
      const kind = appInfo(activeApp).kind;
      onToast(
        !prefilled ? `Copié tu mensaje. Pégalo en ${name}.` : kind === "chat" ? `Abrí ${name} con tu mensaje. Envíalo allí y mira la pizarra.` : `Abrí ${name}.`,
      );
      setWaiting({ app: activeApp, since: Date.now() });
      onDraft("");
      props.onNodesSent(sent);
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const stop = () => void session.interrupt().catch((e) => onToast(e instanceof Error ? e.message : String(e)));

  const onFieldKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (dictating) void dictation.stop().catch(() => {});
      else if (working) stop();
      else e.currentTarget.blur();
    }
  };

  // ---------- menus ----------
  const close = (refocus: boolean, trigger?: string) => {
    setOpen(null);
    if (refocus) document.querySelector<HTMLElement>(`[data-trigger="${trigger ?? open}"]`)?.focus();
  };
  const toggle = (which: Open) => setOpen((v) => (v === which || (which === "plus" && v === "history") ? null : which));

  useEffect(() => {
    if (open === "history") void session.sessions().then((list) => setEarlier(list.filter((r) => r.app === activeApp)));
  }, [open, session, activeApp]);

  const plusItems: MenuEntry[] =
    open === "history"
      ? [
          { label: "Volver", icon: <LeftIcon />, shortcut: "ArrowLeft", run: () => setOpen("plus"), stay: true },
          "sep",
          ...(earlier === null
            ? [{ heading: "Cargando…" }]
            : earlier.length === 0
              ? [{ heading: "Todavía no hay conversaciones guardadas" }]
              : earlier.slice(0, 10).map((r, index) => ({
                label: r.title, icon: <AppMark id={r.app} size={16} />, shortcut: menuNumber(index),
                hint: shortDate(r.lastAt), run: () => props.onResume(r.app, r.id),
              }))),
        ]
      : [
          {
            label: "Adjuntar archivos…",
            icon: <AttachmentIcon />,
            shortcut: "A",
            hint: !isDesktop() ? "Solo en la app de escritorio" : !canAttach.ok ? canAttach.reason : undefined,
            disabled: !isDesktop() || !canAttach.ok,
            run: () => void pick(),
          },
          "sep",
          { label: "Nueva nota", icon: <NoteIcon />, shortcut: "T", run: props.onNewNote },
          { label: "Agregar componente…", icon: <ListIcon />, shortcut: "I", run: props.onAddComponent },
          ...(props.onRemap ? [{
            label: "Cambiar conexión…", icon: <GearIcon />, shortcut: "R",
            hint: "Para todas las consultas de la pizarra", run: props.onRemap,
          }] : []),
          { label: "Nueva pizarra", icon: <FolderIcon />, shortcut: "P", run: props.onNewBoard },
          "sep",
          {
            label: "Nueva sesión…",
            icon: <PlusIcon />,
            shortcut: "N",
            hint: !isDesktop() ? "Solo en la app de escritorio" : cli && activeReady ? undefined : "Con una IA de terminal conectada",
            disabled: !isDesktop() || !cli || !activeReady,
            run: () => activeApp && props.onNewSession(activeApp),
          },
          {
            label: "Conversaciones anteriores",
            icon: <HistoryIcon />,
            shortcut: "H",
            disabled: !cli || !isDesktop(),
            run: () => {
              setEarlier(null);
              setOpen("history");
            },
            stay: true,
          },
          "sep",
          { label: connectedApps.length ? "Conectar otra IA" : "Conectar una IA", icon: <SparkIcon />, shortcut: "C",
            run: () => onConnect(connectedApps.length ? "" : draft.trim()) },
        ];

  const placeholder = dict.phase === "listening"
    ? "Escuchando… (Esc para terminar)"
    : dict.phase === "starting"
      ? "Preparando el micrófono…"
      : waiting
        ? `Esperando a ${appInfo(waiting.app).name}…`
        : name && activeReady
          ? `Pídele algo a ${name}`
          : name
            ? `Escribe; luego conectamos ${name}`
            : "Escribe lo que quieres ver en la pizarra";

  const modelLabel = modelSupport(activeApp)?.options.find((o) => o.value === model)?.label ?? "Predeterminado";
  const modelChip = model ? modelLabel : "Modelo";
  const effortSup = effortSupport(activeApp);
  const permSup = permissionSupport(activeApp);
  const liveMode = live && activeApp ? liveModeLabel(activeApp, info.permissionMode) : null;
  const permLabel = liveMode ?? permSup?.options.find((o) => o.value === permission)?.label ?? "Predeterminado";
  const permChip = liveMode || permission ? permLabel : "Permisos";
  const light = sameApp ? statusLight(st) : null;
  const others = props.projects.filter((p) => p.id !== project.id).slice(0, 8);

  return (
    <div className="composer-dock">
      <div
        className={`composer${dictating ? " dictating" : ""}${files.length ? " has-files" : ""}${props.nodes.length ? " has-nodes" : ""}`}
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget || e.button !== 0) return;
          e.preventDefault();
          field.current?.focus();
        }}
      >
        {dict.phase === "error" && (
          <div className="composer-alert" role="alert">
            <span>{dict.problem.message}</span>
            {dict.problem.settings && (
              <button className="link strong" onClick={() => void dictation.openSettings(dict.problem.settings!)}>
                Abrir Ajustes del Sistema
              </button>
            )}
            <button className="composer-file-x" aria-label="Cerrar aviso" onClick={() => setDict({ phase: "off" })}>
              ×
            </button>
          </div>
        )}
        {props.nodes.length > 0 && <AttachedCards items={props.nodes} draw={props.drawNode} onRemove={props.onRemoveNode} onFocus={props.onFocusNode} />}
        {files.length > 0 && (
          <ul className="composer-files" aria-label="Adjuntos">
            {files.map((f) => (
              <li key={f.key} className="composer-file">
                {f.preview ? <img src={f.preview} alt="" /> : <span className="composer-file-icon" aria-hidden="true">{f.image ? "▣" : extOf(f.name)}</span>}
                <span className="composer-file-name" title={f.name}>
                  {f.name}
                </span>
                <span className="composer-file-size">{formatSize(f.size)}</span>
                <button className="composer-file-x" aria-label={`Quitar ${f.name}`} onClick={() => setFiles((c) => c.filter((x) => x.key !== f.key))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {activeApp && !canAttach.ok && files.length > 0 && <span className="composer-note">{canAttach.reason}</span>}
        <div className="composer-main">
          <div className="composer-anchor">
            <button
              data-trigger="plus"
              className={open === "plus" || open === "history" ? "composer-round composer-plus open" : "composer-round composer-plus"}
              aria-label="Más acciones"
              title="Adjuntar, notas, conversaciones"
              aria-haspopup="menu"
              aria-expanded={open === "plus" || open === "history"}
              onClick={() => toggle("plus")}
            >
              <PlusIcon />
            </button>
            {(open === "plus" || open === "history") && (
              <Menu
                label={open === "history" ? "Conversaciones anteriores" : "Más acciones"}
                className={open === "history" ? "composer-menu wide" : "composer-menu"}
                items={plusItems}
                onClose={(r) => close(r, "plus")}
              />
            )}
          </div>
          <textarea
            ref={field}
            onPaste={(e) => void onPaste(e)}
            rows={1}
            className="composer-field"
            aria-label={name ? `Mensaje para ${name}` : "Mensaje para tu IA"}
            aria-keyshortcuts="Meta+L /"
            placeholder={placeholder}
            value={draft}
            onChange={(e) => onDraft(e.target.value)}
            onKeyDown={onFieldKey}
          />
          {canDictate && (
            <button
              className={dictating ? "composer-round composer-mic on" : "composer-round composer-mic"}
              aria-label={dictating ? "Terminar el dictado" : "Dictar"}
              aria-pressed={dictating}
              title={dictating ? "Terminar el dictado (Esc)" : "Dictar en este Mac, sin enviar tu voz a servidores"}
              onClick={() => void toggleDictation()}
            >
              <MicIcon />
            </button>
          )}
          {primary === "stop" ? (
            <button className="composer-round composer-send stop" aria-label={`Detener a ${name}`} title="Detener (Esc)" onClick={stop}>
              <StopIcon />
            </button>
          ) : (
            <button
              className="composer-round composer-send"
              aria-label={name ? `Enviar a ${name}` : "Enviar"}
              title={`Enviar (Enter) · Shift+Enter, nueva línea · ${CMD}L o / para escribir`}
              disabled={primary !== "send"}
              onClick={() => void send()}
            >
              <ArrowUpIcon />
            </button>
          )}
        </div>
      </div>

      <div className="composer-row" role="toolbar" aria-label="Ajustes del mensaje">
        <div className="composer-anchor">
          <button
            data-trigger="target"
            className={activeApp && !activeReady ? "chip target off" : "chip target"}
            aria-haspopup="menu"
            aria-expanded={open === "target"}
            aria-label={!activeApp ? "Elegir una IA" : activeReady ? `Tus mensajes van a ${name}. Cambiar de app` : `${name} no está conectada. Cambiar de app`}
            title={!activeApp ? "Elegir una IA" : activeReady ? `Tus mensajes van a ${name}` : `${name} no está conectada`}
            onClick={() => toggle("target")}
          >
            {activeApp ? <AppMark id={activeApp} size={20} dim={!activeReady} /> : <span className="chip-text">Elegir IA</span>}
            <CaretIcon />
          </button>
          {open === "target" && (
            <Menu
              label="Elegir app"
              className="row-menu"
              onClose={(r) => close(r, "target")}
              items={[
                ...connectedApps.map((id) => ({ label: appInfo(id).name, icon: <AppMark id={id} size={18} />, checked: id === activeApp, run: () => onPick(id) })),
                ...(connectedApps.length ? (["sep"] as MenuEntry[]) : []),
                { label: connectedApps.length ? "Conectar otra IA…" : "Conectar una IA…", checked: false, run: () => onConnect(connectedApps.length ? "" : draft.trim()) },
              ]}
            />
          )}
        </div>
        <div className="composer-anchor">
          <button
            data-trigger="project"
            className="chip project-chip"
            aria-haspopup="menu"
            aria-expanded={open === "project"}
            aria-label={`Pizarras y proyectos. ${project.name}`}
            title={props.desktop ? project.path : project.name}
            onClick={() => toggle("project")}
          >
            <FolderIcon />
            <span className="chip-text">{project.name}</span>
            <CaretIcon />
          </button>
          {open === "project" && (
            <Menu
              label="Pizarras y proyectos"
              className="row-menu"
              onClose={(r) => close(r, "project")}
              items={[
                { label: "Nueva pizarra", run: props.onNewBoard },
                { label: "Buscar pizarra…", run: props.onSearchBoards },
                ...(props.desktop ? [
                  { label: "Mostrar pizarra en Finder", run: props.onRevealBoard, disabled: !board },
                  "sep" as const,
                  { label: "Nuevo proyecto…", run: props.onNewProject },
                  { label: "Abrir carpeta existente…", run: props.onAddFolder },
                  { label: "Importar proyecto…", run: props.onImportProject },
                  { label: "Exportar proyecto…", run: props.onExportProject },
                  { label: "Abrir proyecto en Finder", run: props.onRevealProject },
                ] : []),
                ...(others.length ? [{ heading: "Cambiar a" }] : []),
                ...others.map((p) => ({ label: p.name, run: () => props.onOpenProject(p.id) })),
              ]}
            />
          )}
        </div>

        <div className="composer-row-end">
          {show.model && (
            <div className="composer-anchor">
              <button
                data-trigger="model"
                className="chip"
                aria-haspopup="menu"
                aria-expanded={open === "model"}
                aria-label={`Modelo de ${name}: ${modelLabel}`}
                title={`Modelo de ${name}`}
                onClick={() => toggle("model")}
              >
                <span className="chip-text">{modelChip}</span>
                <CaretIcon />
              </button>
              {open === "model" && (
                <Menu
                  label={`Modelo de ${name}`}
                  className="row-menu end"
                  onClose={(r) => close(r, "model")}
                  items={modelSupport(activeApp)!.options.map((o) => ({ label: o.label, checked: o.value === model, run: () => chooseModel(o.value) }))}
                />
              )}
            </div>
          )}
          {show.effort && effortSup && (
            <EffortChip
              open={open === "effort"}
              onToggle={() => toggle("effort")}
              onClose={(r) => close(r, "effort")}
              options={effortSup.options}
              value={effort}
              live={live ? info.effort : undefined}
              onChoose={(v) => choose("effort", v)}
            />
          )}
          {show.permission && permSup && (
            <div className="composer-anchor">
              <button
                data-trigger="permission"
                className="chip"
                aria-haspopup="menu"
                aria-expanded={open === "permission"}
                aria-label={`Permisos: ${permLabel}`}
                title={liveMode ? "Modo de la sesión abierta" : "Modo de permisos al iniciar"}
                onClick={() => toggle("permission")}
              >
                <ShieldIcon />
                <span className="chip-text">{permChip}</span>
                <CaretIcon />
              </button>
              {open === "permission" && (
                <Menu
                  label="Modo de permisos"
                  className="row-menu end wide"
                  onClose={(r) => close(r, "permission")}
                  items={[
                    ...permSup.options.map((o) => ({ label: o.label, hint: o.hint, checked: o.value === permission, run: () => choose("permission", o.value) })),
                    ...(liveMode ? ["sep" as const, { heading: `En la sesión abierta: ${liveMode}. Cámbialo con Shift+Tab en la terminal.` }] : []),
                  ]}
                />
              )}
            </div>
          )}
          {waiting ? (
            <button className="chip status waiting" title="Dejar de esperar" onClick={() => setWaiting(null)}>
              <span className="status-dot" aria-hidden="true" />
              <span className="chip-text">Esperando a {appInfo(waiting.app).name}</span>
              <span aria-hidden="true">×</span>
            </button>
          ) : (
            light && (
              <button className={`chip status ${light.light}`} aria-label={`Sesión: ${light.label}. Ver sesión`} title={usageTitle(info) ?? "Ver sesión"} onClick={props.onShowSession}>
                {typeof info.contextPercent === "number" && live ? <UsageRing pct={info.contextPercent} /> : <span className="status-dot" aria-hidden="true" />}
                <span className="chip-text">{light.label}</span>
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function usageTitle(info: SessionInfo): string | null {
  const parts: string[] = [];
  if (typeof info.contextPercent === "number") parts.push(`Contexto usado: ${info.contextPercent} %`);
  if (typeof info.limitPercent === "number") parts.push(`Límite de 5 horas: ${info.limitPercent} %`);
  return parts.length ? `${parts.join(" · ")} · Ver sesión` : null;
}

function UsageRing({ pct }: { pct: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg className="usage-ring" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r={r} className="usage-track" />
      <circle cx="8" cy="8" r={r} className="usage-fill" strokeDasharray={`${(c * Math.min(100, pct)) / 100} ${c}`} transform="rotate(-90 8 8)" />
    </svg>
  );
}

const ShieldIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 1.8 13 3.7v4c0 3-2.1 5.4-5 6.5-2.9-1.1-5-3.5-5-6.5v-4z" />
  </svg>
);

interface EffortProps {
  open: boolean;
  onToggle: () => void;
  onClose: (refocus: boolean) => void;
  options: { value: string | null; label: string }[];
  value: string | null;
  /** Level the running session reported, if it reports one. */
  live?: string;
  onChoose: (value: string | null) => void;
}

/** Reasoning effort as a chip that opens a slider of the documented levels. */
function EffortChip({ open, onToggle, onClose, options, value, live, onChoose }: EffortProps) {
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  const [at, setAt] = useState(index);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => setAt(index), [index, open]);

  const done = useCallback(
    (refocus: boolean) => {
      if (options[at] && options[at].value !== value) onChoose(options[at].value);
      onClose(refocus);
    },
    [at, options, value, onChoose, onClose],
  );
  const doneRef = useRef(done);
  doneRef.current = done;

  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLInputElement>("input")?.focus();
    const outside = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) doneRef.current(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const liveLabel = live ? options.find((o) => o.value === live)?.label : undefined;
  const label = options[index]?.label ?? "Auto";
  return (
    <div className="composer-anchor">
      <button
        data-trigger="effort"
        className="chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Esfuerzo de razonamiento: ${label}`}
        title="Esfuerzo de razonamiento"
        onClick={() => (open ? done(false) : onToggle())}
      >
        <span className="chip-text">Esfuerzo · {label}</span>
        <CaretIcon />
      </button>
      {open && (
        <div
          ref={ref}
          className="menu row-menu end effort-pop"
          role="dialog"
          aria-label="Esfuerzo de razonamiento"
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape" || e.key === "Enter") {
              e.preventDefault();
              done(true);
            }
          }}
        >
          <div className="effort-head">
            <span>Esfuerzo de razonamiento</span>
            <strong>{options[at]?.label}</strong>
          </div>
          <input
            type="range"
            min={0}
            max={options.length - 1}
            step={1}
            value={at}
            aria-valuetext={options[at]?.label}
            onChange={(e) => setAt(Number(e.target.value))}
            style={{ ["--fill" as string]: `${(at / (options.length - 1)) * 100}%` }}
          />
          <div className="effort-steps">
            {options.map((o, i) => (
              <button
                key={o.label}
                tabIndex={-1}
                className={i === at ? "on" : ""}
                style={{ left: `calc(9px + (100% - 18px) * ${i / (options.length - 1)})` }}
                onClick={() => setAt(i)}
              >
                {o.label}
              </button>
            ))}
          </div>
          <p className="effort-note">
            {liveLabel ? `La sesión abierta usa ${liveLabel}. ` : ""}Más esfuerzo: respuestas más pensadas y más lentas.
          </p>
        </div>
      )}
    </div>
  );
}

const dateFmt = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const shortDate = (ms: number) => dateFmt.format(new Date(ms));

interface Picked {
  token: string;
  name: string;
  size: number;
  image: boolean;
}

interface Attachment {
  key: string;
  name: string;
  size: number;
  image: boolean;
  token?: string;
  base64?: string;
  preview?: string;
}

const MAX_FILES = 10;
const MAX_FILE = 25 * 1024 * 1024;
const MAX_TOTAL = 100 * 1024 * 1024;

/** The same limits the shell enforces, checked when files are added so nothing is dropped silently. */
export function attachmentProblem(list: { name: string; size: number }[]): string | null {
  if (list.length > MAX_FILES) return `Puedes adjuntar hasta ${MAX_FILES} archivos por mensaje.`;
  const big = list.find((f) => f.size > MAX_FILE);
  if (big) return `«${big.name}» pesa ${Math.round(big.size / 1048576)} MB; el máximo por archivo es 25 MB.`;
  if (list.reduce((t, f) => t + f.size, 0) > MAX_TOTAL) return "Los adjuntos de un mensaje no pueden sumar más de 100 MB.";
  return null;
}

const fromPicked = (p: Picked): Attachment => ({ key: p.token, name: p.name, size: p.size, image: p.image, token: p.token });

async function fromPasted(f: File): Promise<Attachment> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
  return {
    key: crypto.randomUUID(),
    name: f.name && f.name !== "image.png" ? f.name : `imagen-pegada-${stamp}.${ext}`,
    size: f.size,
    image: true,
    base64: btoa(bin),
    preview: URL.createObjectURL(f),
  };
}

async function commitAttachments(project: string, files: Attachment[]): Promise<SavedAttachment[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const items = files.map((f) => (f.token ? { kind: "picked", token: f.token } : { kind: "pasted", name: f.name, base64: f.base64 }));
  return invoke<SavedAttachment[]>("attachments_commit", { project, items });
}

const extOf = (name: string) => (name.split(".").pop() ?? "").slice(0, 4).toUpperCase() || "ARCH";
const formatSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
