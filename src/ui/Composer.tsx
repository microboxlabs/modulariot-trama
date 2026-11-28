import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appInfo, type AiApps, type AppId } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import type { Session } from "../session/session";
import { modelSupport, readModel, writeModel } from "../session/models";
import { attachSupport, withAttachments, type SavedAttachment } from "../session/references";
import { isDesktop } from "../storage/storage";
import { AppMark } from "./AppMark";

const WAIT_MS = 5 * 60_000;
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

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
  onNewBoard: () => void;
  /** Nothing is connected: start the onboarding, keeping the prompt. */
  onConnect: (prompt: string) => void;
  onToast: (text: string) => void;
  /** The project's agent session; CLI agents run in it. */
  session: Session;
  projectId: string;
  /** A session just started from the composer: show the panel the first time. */
  onSessionStarted: (app: AppId) => void;
}

/** What the agent receives: the person's words plus which board they are looking at. */
export function promptFor(text: string, board: { id: string; title: string } | null): string {
  if (!board) return text;
  return `${text}\n\n(Trama: trabaja en la pizarra «${board.title}», id ${board.id}, que tengo abierta. Usa las herramientas de Trama.)`;
}

export function Composer({
  apps,
  activeApp,
  activeReady,
  connectedApps,
  onPick,
  activity,
  board,
  draft,
  onDraft,
  onNewNote,
  onNewBoard,
  onConnect,
  onToast,
  session,
  onSessionStarted,
  projectId,
}: Props) {
  const [files, setFiles] = useState<Attachment[]>([]);
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => setModel(activeApp ? readModel(projectId, activeApp) : null), [activeApp, projectId]);
  const models = modelSupport(activeApp);
  const canAttach = attachSupport(activeApp);

  const addFiles = (more: Attachment[]) => {
    setFiles((cur) => {
      const next = [...cur, ...more];
      const problem = attachmentProblem(next);
      if (problem) {
        onToast(problem);
        return cur;
      }
      return next;
    });
  };

  useEffect(() => {
    if (!isDesktop()) return;
    let off = () => {};
    let gone = false;
    import("@tauri-apps/api/event").then(({ listen }) =>
      listen<Picked[]>("attachments-dropped", (e) => addFiles(e.payload.map(fromPicked))).then((u) => (gone ? u() : (off = u))),
    );
    return () => {
      gone = true;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pick = async () => {
    if (!isDesktop()) {
      onToast("Adjuntar archivos solo está en la app de escritorio.");
      return;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    addFiles((await invoke<Picked[]>("attachments_pick")).map(fromPicked));
  };

  const onPaste = async (e: React.ClipboardEvent) => {
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    e.preventDefault();
    if (!canAttach.ok) {
      onToast(canAttach.reason);
      return;
    }
    addFiles(await Promise.all(images.map(fromPasted)));
  };

  const chooseModel = (value: string | null) => {
    if (!activeApp) return;
    setModel(value);
    writeModel(projectId, activeApp, value);
    const st = session.get();
    if (!session.running() || !("app" in st) || st.app !== activeApp) return;
    const cmd = value && models?.switchCommand ? models.switchCommand(value) : null;
    if (cmd) void session.send(cmd);
    else onToast("El modelo nuevo se aplica a la próxima conversación.");
  };
  const field = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState(false);
  const [targets, setTargets] = useState(false);
  const [waiting, setWaiting] = useState<{ app: AppId; since: number } | null>(null);
  const [sending, setSending] = useState(false);
  const last = useSyncExternalStore(activity.subscribe, activity.get);

  useEffect(() => {
    if (waiting && last && last.at >= waiting.since) setWaiting(null);
  }, [last, waiting]);

  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(() => setWaiting(null), WAIT_MS);
    return () => clearTimeout(id);
  }, [waiting]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField = t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable;
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "l") || (e.key === "/" && !inField && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        field.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const name = activeApp ? appInfo(activeApp).name : null;

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (!activeApp || !activeReady) {
      onConnect(text);
      return;
    }
    setSending(true);
    try {
      const base = promptFor(text, board);
      if (appInfo(activeApp).kind === "cli") {
        const st = session.get();
        const running = session.running() && "app" in st && st.app === activeApp;
        const saved = files.length ? await commitAttachments(projectId, files) : [];
        const { prompt, startImages } = withAttachments(activeApp, base, saved, !running);
        if (running) await session.send(prompt);
        else {
          await session.start(activeApp, prompt, "new", { model, images: startImages });
          onSessionStarted(activeApp);
        }
        onDraft("");
        setFiles([]);
        return;
      }
      const prompt = base;
      const { prefilled } = await apps.send(activeApp, prompt);
      if (!prefilled) await navigator.clipboard.writeText(prompt).catch(() => {});
      const kind = appInfo(activeApp).kind;
      onToast(
        !prefilled
          ? `Copié tu mensaje. Pégalo en ${name}.`
          : kind === "chat"
            ? `Abrí ${name} con tu mensaje. Envíalo allí y mira la pizarra.`
            : `Abrí ${name}.`,
      );
      setWaiting({ app: activeApp, since: Date.now() });
      onDraft("");
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const placeholder = waiting
    ? `Esperando a ${appInfo(waiting.app).name}…`
    : name && activeReady
      ? `Pídele algo a ${name}`
      : name
        ? `Escribe; luego conectamos ${name}`
        : "Escribe lo que quieres ver en la pizarra";

  return (
    <div className={`composer${waiting ? " waiting" : ""}${files.length ? " has-files" : ""}`}>
      {menu && (
        <PlusMenu
          onClose={() => setMenu(false)}
          items={[
            ...(activeApp && canAttach.ok ? ([["Adjuntar archivos…", () => void pick()]] as [string, () => void][]) : []),
            ["Nueva nota", onNewNote],
            ["Nueva pizarra", onNewBoard],
            [activeApp ? "Apps de IA" : "Conectar una IA", () => onConnect(draft.trim())],
          ]}
        />
      )}
      <button
        className={menu ? "composer-plus open" : "composer-plus"}
        aria-label="Añadir"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((v) => !v)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      {waiting ? (
        <span className="composer-wait" aria-hidden="true">
          <AppMark id={waiting.app} size={22} />
        </span>
      ) : activeApp ? (
        <>
          <button
            className={activeReady ? "composer-target" : "composer-target off"}
            aria-haspopup="menu"
            aria-expanded={targets}
            aria-label={activeReady ? `Tus mensajes van a ${name}. Cambiar de app` : `${name} no está conectada. Cambiar de app`}
            title={activeReady ? name! : `${name} no está conectada`}
            onClick={() => setTargets((v) => !v)}
          >
            <AppMark id={activeApp} size={22} dim={!activeReady} />
          </button>
          {models && activeReady && (
            <select
              className="composer-model"
              aria-label={`Modelo de ${name}`}
              title={`Modelo de ${name}`}
              value={model ?? ""}
              onChange={(e) => chooseModel(e.target.value || null)}
            >
              {models.options.map((o) => (
                <option key={o.label} value={o.value ?? ""}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </>
      ) : null}
      {targets && activeApp && (
        <PlusMenu
          onClose={() => setTargets(false)}
          items={[
            ...connectedApps.map((id): [string, () => void] => [
              `${id === activeApp ? "✓ " : ""}${appInfo(id).name}`,
              () => onPick(id),
            ]),
            ["Apps de IA…", () => onConnect("")],
          ]}
        />
      )}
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
      <textarea
        ref={field}
        onPaste={(e) => void onPaste(e)}
        rows={1}
        className="composer-field"
        aria-label="Mensaje para tu IA"
        placeholder={placeholder}
        value={draft}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {!activeApp && !draft && (
        <button className="composer-nudge" onClick={() => onConnect("")}>
          Conectar IA
        </button>
      )}
      {waiting && (
        <button className="composer-nudge" onClick={() => setWaiting(null)}>
          Dejar de esperar
        </button>
      )}
      <button
        className="composer-send"
        aria-label={name ? `Enviar a ${name}` : "Enviar"}
        title={`Enviar (Enter) · ${MAC ? "⌘" : "Ctrl"} L para escribir`}
        disabled={!draft.trim() || sending}
        onClick={() => void send()}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
        </svg>
      </button>
    </div>
  );
}

function PlusMenu({ items, onClose }: { items: [string, () => void][]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };
  return (
    <div ref={ref} className="menu composer-menu" role="menu" aria-label="Añadir" onKeyDown={onKeyDown}>
      {items.map(([label, run]) => (
        <button
          key={label}
          role="menuitem"
          className="menu-row"
          onClick={() => {
            onClose();
            run();
          }}
        >
          <span className="menu-label">{label}</span>
        </button>
      ))}
    </div>
  );
}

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
