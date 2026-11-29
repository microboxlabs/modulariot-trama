import { Mark, type AnyExtension } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { assetName } from "../../board/note/markdown";
import { spanAt, spanAttrs } from "../../board/note/span";
import type { Color } from "../../board/note/style";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    noteColor: {
      setNoteColor: (attrs: { color?: Color | null; bg?: Color | null }) => ReturnType;
    };
  }
}

const isWeb = (url: string) => /^(https?:|mailto:)/i.test(url.trim());

/** Text colour and highlight from the note palette, stored as `[text]{.red .bg-yellow}`. */
export const NoteColor = Mark.create({
  name: "noteColor",
  addAttributes() {
    return {
      color: { default: null, parseHTML: (el) => el.getAttribute("data-color"), renderHTML: (a) => (a.color ? { "data-color": a.color } : {}) },
      bg: { default: null, parseHTML: (el) => el.getAttribute("data-bg"), renderHTML: (a) => (a.bg ? { "data-bg": a.bg } : {}) },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-color]" }, { tag: "span[data-bg]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes, 0];
  },
  markdownTokenName: "noteSpan",
  markdownTokenizer: {
    name: "noteSpan",
    level: "inline",
    start: (src: string) => src.indexOf("["),
    tokenize(src, _tokens, lexer) {
      const s = spanAt(src);
      if (!s) return undefined;
      return { type: "noteSpan", raw: src.slice(0, s.length), color: s.color, bg: s.bg, tokens: lexer.inlineTokens(s.inner) };
    },
  },
  parseMarkdown: (token, h) => h.applyMark("noteColor", h.parseInline(token.tokens ?? []), { color: token.color ?? null, bg: token.bg ?? null }),
  renderMarkdown: (node, h) => {
    const attrs = spanAttrs(node.attrs?.color, node.attrs?.bg);
    const inner = h.renderChildren(node);
    return attrs ? `[${inner}]${attrs}` : inner;
  },
  addCommands() {
    return {
      setNoteColor:
        (attrs) =>
        ({ commands, editor }) => {
          const next = { ...editor.getAttributes("noteColor"), ...attrs };
          if (!next.color && !next.bg) return commands.unsetMark("noteColor");
          return commands.setMark("noteColor", next);
        },
    };
  },
});

export interface ImageOptions {
  /** Object URL of a board image once it is loaded, or null. */
  resolve: (name: string) => string | null;
  /** Calls back when board images finish loading. */
  onLoad: (fn: () => void) => () => void;
}

function hostOf(url: string) {
  try {
    return new URL(url).host || url;
  } catch {
    return url.slice(0, 40);
  }
}

/** Board images show from the board's files; any other address shows as text and is never fetched. */
export function noteImage(o: ImageOptions) {
  return Image.extend({
    addNodeView() {
      return ({ node }) => {
        const dom = document.createElement("span");
        dom.className = "ne-img";
        const src = String(node.attrs.src ?? "");
        const alt = String(node.attrs.alt ?? "");
        const name = assetName(src);
        if (!name) {
          dom.classList.add("remote");
          dom.textContent = `▧ Imagen: ${alt || hostOf(src)}`;
          dom.title = `${src}\nLas imágenes de otros sitios no se cargan.`;
          return { dom };
        }
        const img = document.createElement("img");
        img.alt = alt;
        img.draggable = false;
        dom.append(img);
        const show = () => {
          const url = o.resolve(name);
          if (url && img.src !== url) img.src = url;
          dom.classList.toggle("loading", !url);
        };
        show();
        const off = o.onLoad(show);
        return { dom, destroy: off };
      };
    },
  }).configure({ inline: false, allowBase64: false });
}

export function noteExtensions(image: ImageOptions): AnyExtension[] {
  return [
    StarterKit.configure({
      underline: false,
      heading: { levels: [1, 2, 3] },
      link: { openOnClick: false, autolink: true, linkOnPaste: true, isAllowedUri: (url) => isWeb(url), protocols: [] },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    NoteColor,
    noteImage(image),
    Placeholder.configure({ placeholder: "Escribe una nota. # título, - lista, [] tarea" }),
    Markdown.configure({ markedOptions: { gfm: true, breaks: true }, indentation: { style: "space", size: 2 } }),
  ];
}
