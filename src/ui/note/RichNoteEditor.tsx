import { Editor } from "@tiptap/core";
import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { Assets } from "../../board/assets";
import { ASSET_SCHEME } from "../../board/note/markdown";
import { ALIGNS, BACKGROUNDS, cardFill, COLORS, DEFAULT_STYLE, FONTS, inkOf, LABELS, markOf, noteStyle, SIZES, type Color, type NoteStyle } from "../../board/note/style";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { THEME } from "../../theme";
import { isDesktop } from "../../storage/storage";
import { claimDrops, type DroppedFile } from "../drops";
import { noteExtensions } from "./extensions";

interface Props {
  view: BoardView;
  store: BoardStore;
  assets: Assets;
  nodeId: string;
  initial: string;
  setDraft: (read: () => string) => void;
  onToast: (message: string) => void;
}

/** Raw HTML in a note stays text, as on the board. */
interface LiteralHtml {
  parseHTMLToken: (t: { text?: string; raw?: string; block?: boolean }) => unknown;
  htmlAsLiteralText: (html: string, block: boolean) => unknown;
}

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg)$/i;

const invoke = async <T,>(cmd: string, args?: Record<string, unknown>) => (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const ICONS = {
  bullet: "M6 4h7M6 8h7M6 12h7M3 4h.01M3 8h.01M3 12h.01",
  ordered: "M7 4h6M7 8h6M7 12h6M3 3v3M2.5 9.5h1.5l-1.5 2.5h1.5",
  task: "M2.5 3.5h3v3h-3zM2.5 9.5h3v3h-3zM3.3 11l.8.8 1.4-1.6M8 5h5.5M8 11h5.5",
  quote: "M3 4v8M6.5 5h6.5M6.5 8h6.5M6.5 11h4",
  code: "M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5",
  table: "M2.5 3h11v10h-11zM2.5 6.5h11M2.5 10h11M7 3v10",
  image: "M2.5 3h11v10h-11zM2.5 11l3.5-3.5 3 3 2-2 2.5 2.5M10.5 6h.01",
  link: "M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 014.5 9l1-1",
  left: "M2.5 4h11M2.5 8h7M2.5 12h9",
  center: "M2.5 4h11M4.5 8h7M3.5 12h9",
  right: "M2.5 4h11M6.5 8h7M4.5 12h9",
};

/** Keeps the toolbar's pressed states current. */
function useEditorTick(editor: Editor | null) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!editor) return;
    editor.on("transaction", tick);
    editor.on("focus", tick);
    editor.on("blur", tick);
    return () => {
      editor.off("transaction", tick);
      editor.off("focus", tick);
      editor.off("blur", tick);
    };
  }, [editor]);
}

const keep = (e: React.MouseEvent) => e.preventDefault();

function Btn({ label, on, run, children }: Readonly<{ label: string; on?: boolean; run: () => void; children: React.ReactNode }>) {
  return (
    <button type="button" className="ne-btn" aria-label={label} title={label} aria-pressed={on} onMouseDown={keep} onClick={run}>
      {children}
    </button>
  );
}

type Pop = "block" | "bg" | "font" | "color" | "link" | null;

export default function RichNoteEditor({ view, store, assets, nodeId, initial, setDraft, onToast }: Readonly<Props>) {
  const mount = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [pop, setPop] = useState<Pop>(null);
  const [href, setHref] = useState("");
  const busy = useRef(false);
  const doc = useSyncExternalStore(store.subscribe, store.get);
  const node = doc.nodes[nodeId];
  const style = noteStyle(node?.spec ?? {});
  const board = doc.id;
  useEditorTick(editor);

  const addImages = async (blobs: { blob: Blob; name: string }[]) => {
    if (!editor) return;
    for (const { blob, name } of blobs) {
      try {
        const stored = await assets.add(board, blob);
        editor.chain().focus().setImage({ src: ASSET_SCHEME + stored, alt: name.replace(IMAGE_NAME, "") }).run();
      } catch (e) {
        onToast(`No se pudo agregar «${name}». ${(e as Error).message ?? e}`);
      }
    }
  };
  const addRef = useRef(addImages);
  addRef.current = addImages;

  const fromTokens = async (files: DroppedFile[]) => {
    const images = files.filter((f) => IMAGE_NAME.test(f.name));
    if (images.length < files.length) onToast("Solo se agregan imágenes PNG, JPEG, WebP, GIF o SVG.");
    const blobs: { blob: Blob; name: string }[] = [];
    for (const f of images) {
      try {
        blobs.push({ blob: new Blob([await invoke<ArrayBuffer>("board_image_source", { token: f.token })]), name: f.name });
      } catch (e) {
        onToast(`No se pudo leer «${f.name}». ${String(e)}`);
      }
    }
    await addRef.current(blobs);
  };
  const tokensRef = useRef(fromTokens);
  tokensRef.current = fromTokens;

  useEffect(() => {
    let changed = false;
    const imageFiles = (list: FileList | null | undefined) => [...(list ?? [])].filter((f) => f.type.startsWith("image/"));
    const ed = new Editor({
      element: mount.current!,
      extensions: noteExtensions({ resolve: (name) => assets.url(board, name), onLoad: (fn) => assets.onLoad(fn) }),
      content: "",
      editorProps: {
        attributes: { class: "ne-content", "data-scroll": "", spellcheck: "true", "aria-label": "Texto de la nota" },
        handleKeyDown: (_v, e) => {
          if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            view.endEdit();
            return true;
          }
          return false;
        },
        handlePaste: (_v, e) => {
          const files = imageFiles(e.clipboardData?.files);
          if (!files.length) return false;
          void addRef.current(files.map((f) => ({ blob: f, name: f.name || "imagen" })));
          return true;
        },
        handleDrop: (_v, e) => {
          const files = imageFiles((e as DragEvent).dataTransfer?.files);
          if (!files.length) return false;
          e.preventDefault();
          void addRef.current(files.map((f) => ({ blob: f, name: f.name })));
          return true;
        },
      },
    });
    const md = ed.markdown as unknown as LiteralHtml | undefined;
    if (md) md.parseHTMLToken = (t) => md.htmlAsLiteralText(String(t.text || t.raw || ""), !!t.block);
    ed.commands.setContent(initial, { contentType: "markdown", emitUpdate: false });
    ed.on("update", () => (changed = true));
    ed.on("blur", () => {
      setTimeout(() => {
        const host = mount.current?.closest(".note-editor");
        if (busy.current || !document.hasFocus() || (host && host.contains(document.activeElement))) return;
        view.endEdit();
      }, 0);
    });
    setDraft(() => (changed ? ed.getMarkdown().replace(/^\n+/, "").replace(/\s+$/, "") : initial));
    ed.commands.focus("end");
    setEditor(ed);
    const release = isDesktop() ? claimDrops((files) => void tokensRef.current(files)) : () => {};
    return () => {
      release();
      ed.destroy();
    };
    // The editor is created once per edit; the note's text is read only at the start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setStyle = <K extends keyof NoteStyle>(field: K, value: NoteStyle[K]) => {
    store.edit((d) => {
      const n = d.nodes[nodeId];
      if (!n) return;
      if (value === DEFAULT_STYLE[field]) delete n.spec[field];
      else n.spec[field] = value;
    });
  };

  const pick = async () => {
    if (!isDesktop()) {
      file.current?.click();
      return;
    }
    busy.current = true;
    try {
      await tokensRef.current(await invoke<DroppedFile[]>("board_image_pick"));
    } finally {
      busy.current = false;
    }
  };

  const night = document.documentElement.dataset.theme === "night";
  const e = editor;
  const sel = e && !e.state.selection.empty && e.isFocused;
  let bubble: { left: number; top: number } | null = null;
  if (e && sel && mount.current) {
    const host = mount.current.getBoundingClientRect();
    const k = host.width / Math.max(1, mount.current.offsetWidth);
    const at = e.view.coordsAtPos(e.state.selection.from);
    bubble = { left: (at.left - host.left) / k, top: (at.top - host.top) / k };
  }
  const blockLabel = !e ? "Texto" : e.isActive("heading", { level: 1 }) ? "Título 1" : e.isActive("heading", { level: 2 }) ? "Título 2" : e.isActive("heading", { level: 3 }) ? "Título 3" : "Texto";
  const colorAttrs = (e?.getAttributes("noteColor") ?? {}) as { color?: Color; bg?: Color };

  const applyLink = () => {
    if (!e) return;
    const url = href.trim();
    if (!url) e.chain().focus().extendMarkRange("link").unsetLink().run();
    else if (/^(https?:|mailto:)/i.test(url)) e.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    else if (/^[\w-]+(\.[\w-]+)+/.test(url)) e.chain().focus().extendMarkRange("link").setLink({ href: `https://${url}` }).run();
    else onToast("El enlace debe empezar con https:// o http://");
    setPop(null);
  };

  return (
    <>
      <div className="ne-bar" role="toolbar" aria-label="Formato de la nota">
        <div className="ne-group">
          <button type="button" className="ne-btn ne-wide" onMouseDown={keep} onClick={() => setPop(pop === "block" ? null : "block")} aria-expanded={pop === "block"}>
            {blockLabel}
          </button>
          {pop === "block" && e && (
            <div className="ne-pop" role="menu">
              <button type="button" onMouseDown={keep} onClick={() => (e.chain().focus().setParagraph().run(), setPop(null))}>Texto</button>
              {([1, 2, 3] as const).map((level) => (
                <button key={level} type="button" className={`ne-h${level}`} onMouseDown={keep} onClick={() => (e.chain().focus().toggleHeading({ level }).run(), setPop(null))}>
                  Título {level}
                </button>
              ))}
            </div>
          )}
        </div>
        <Btn label="Lista" on={e?.isActive("bulletList")} run={() => e?.chain().focus().toggleBulletList().run()}><Icon d={ICONS.bullet} /></Btn>
        <Btn label="Lista numerada" on={e?.isActive("orderedList")} run={() => e?.chain().focus().toggleOrderedList().run()}><Icon d={ICONS.ordered} /></Btn>
        <Btn label="Lista de tareas" on={e?.isActive("taskList")} run={() => e?.chain().focus().toggleTaskList().run()}><Icon d={ICONS.task} /></Btn>
        <Btn label="Cita" on={e?.isActive("blockquote")} run={() => e?.chain().focus().toggleBlockquote().run()}><Icon d={ICONS.quote} /></Btn>
        <Btn label="Bloque de código" on={e?.isActive("codeBlock")} run={() => e?.chain().focus().toggleCodeBlock().run()}><Icon d={ICONS.code} /></Btn>
        <Btn label="Tabla" run={() => e?.chain().focus().insertTable({ rows: 3, cols: 2, withHeaderRow: true }).run()}><Icon d={ICONS.table} /></Btn>
        <Btn label="Imagen" run={() => void pick()}><Icon d={ICONS.image} /></Btn>
        <span className="ne-sep" />
        <div className="ne-group">
          <button type="button" className="ne-btn" aria-label="Fondo" title="Fondo" onMouseDown={keep} onClick={() => setPop(pop === "bg" ? null : "bg")} aria-expanded={pop === "bg"}>
            <span className="ne-swatch" style={{ background: cardFill(style.background, night, THEME.card) }} />
          </button>
          {pop === "bg" && (
            <div className="ne-pop ne-swatches" role="menu" aria-label="Fondo">
              {BACKGROUNDS.map((b) => (
                <button key={b} type="button" title={LABELS.background[b]} aria-label={LABELS.background[b]} aria-pressed={style.background === b} onMouseDown={keep}
                  onClick={() => (setStyle("background", b), setPop(null))}>
                  <span className="ne-swatch" style={{ background: cardFill(b, night, THEME.card) }} />
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="ne-group">
          <button type="button" className="ne-btn" aria-label="Letra" title="Letra" onMouseDown={keep} onClick={() => setPop(pop === "font" ? null : "font")} aria-expanded={pop === "font"}>
            Aa
          </button>
          {pop === "font" && (
            <div className="ne-pop ne-font" role="menu" aria-label="Letra">
              <div className="ne-row">
                {FONTS.map((f) => (
                  <button key={f} type="button" className={`ne-f-${f}`} aria-pressed={style.font === f} onMouseDown={keep} onClick={() => setStyle("font", f)}>{LABELS.font[f]}</button>
                ))}
              </div>
              <div className="ne-row">
                {SIZES.map((s) => (
                  <button key={s} type="button" aria-pressed={style.size === s} onMouseDown={keep} onClick={() => setStyle("size", s)}>{LABELS.size[s]}</button>
                ))}
              </div>
              <div className="ne-row">
                {ALIGNS.map((a) => (
                  <button key={a} type="button" aria-label={LABELS.align[a]} title={LABELS.align[a]} aria-pressed={style.align === a} onMouseDown={keep} onClick={() => setStyle("align", a)}>
                    <Icon d={ICONS[a]} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" multiple hidden
          onChange={(ev) => {
            const list = [...(ev.target.files ?? [])];
            ev.target.value = "";
            void addImages(list.map((f) => ({ blob: f, name: f.name })));
          }} />
      </div>
      <div ref={mount} className="ne-mount" />
      {bubble && e && (
        <div className="ne-bubble" role="toolbar" aria-label="Formato del texto" style={{ left: bubble.left, top: bubble.top }}>
          <Btn label="Negrita" on={e.isActive("bold")} run={() => e.chain().focus().toggleBold().run()}><b>B</b></Btn>
          <Btn label="Cursiva" on={e.isActive("italic")} run={() => e.chain().focus().toggleItalic().run()}><i>I</i></Btn>
          <Btn label="Tachado" on={e.isActive("strike")} run={() => e.chain().focus().toggleStrike().run()}><s>S</s></Btn>
          <Btn label="Código" on={e.isActive("code")} run={() => e.chain().focus().toggleCode().run()}><Icon d={ICONS.code} /></Btn>
          <Btn label="Enlace" on={e.isActive("link")} run={() => (setHref(String(e.getAttributes("link").href ?? "")), setPop(pop === "link" ? null : "link"))}><Icon d={ICONS.link} /></Btn>
          <div className="ne-group">
            <button type="button" className="ne-btn" aria-label="Color" title="Color" onMouseDown={keep} onClick={() => setPop(pop === "color" ? null : "color")} aria-expanded={pop === "color"}>
              <span className="ne-a" style={{ color: colorAttrs.color ? inkOf(colorAttrs.color, night) : undefined, background: colorAttrs.bg ? markOf(colorAttrs.bg, night) : undefined }}>A</span>
            </button>
            {pop === "color" && (
              <div className="ne-pop ne-colors" role="menu" aria-label="Color">
                <span className="ne-label">Texto</span>
                <div className="ne-row">
                  {COLORS.map((c) => (
                    <button key={c} type="button" title={LABELS.color[c]} aria-label={`Texto ${LABELS.color[c]}`} aria-pressed={colorAttrs.color === c} onMouseDown={keep}
                      onClick={() => e.chain().focus().setNoteColor({ color: colorAttrs.color === c ? null : c }).run()}>
                      <span className="ne-a" style={{ color: inkOf(c, night) }}>A</span>
                    </button>
                  ))}
                </div>
                <span className="ne-label">Resaltado</span>
                <div className="ne-row">
                  {COLORS.map((c) => (
                    <button key={c} type="button" title={LABELS.color[c]} aria-label={`Resaltado ${LABELS.color[c]}`} aria-pressed={colorAttrs.bg === c} onMouseDown={keep}
                      onClick={() => e.chain().focus().setNoteColor({ bg: colorAttrs.bg === c ? null : c }).run()}>
                      <span className="ne-swatch" style={{ background: markOf(c, night) }} />
                    </button>
                  ))}
                </div>
                <button type="button" className="ne-clear" onMouseDown={keep} onClick={() => (e.chain().focus().setNoteColor({ color: null, bg: null }).run(), setPop(null))}>Quitar color</button>
              </div>
            )}
          </div>
          {pop === "link" && (
            <form className="ne-pop ne-link" onSubmit={(ev) => (ev.preventDefault(), applyLink())}>
              <input autoFocus value={href} placeholder="https://" aria-label="Dirección del enlace" onChange={(ev) => setHref(ev.target.value)}
                onKeyDown={(ev) => ev.key === "Escape" && (ev.preventDefault(), setPop(null), e.commands.focus())} />
              <button type="submit">Listo</button>
            </form>
          )}
        </div>
      )}
    </>
  );
}
