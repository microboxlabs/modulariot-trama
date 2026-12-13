import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionSource } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { MariaSQL, MySQL, PostgreSQL, SQLite, sql, type SQLDialect, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, HighlightStyle, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder as placeholderText, tooltips, type DecorationSet } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import type { SqlDialectId } from "./sqlSchema";

const DIALECTS: Record<SqlDialectId, SQLDialect> = { POSTGRESQL: PostgreSQL, MYSQL: MySQL, MARIADB: MariaSQL, SQLITE: SQLite, PROJECT: PostgreSQL };

const FUNCTIONS: Record<SqlDialectId, string[]> = {
  POSTGRESQL: ["date_trunc", "date_part", "extract", "now", "current_date", "to_char", "to_timestamp", "generate_series", "string_agg", "array_agg", "percentile_cont", "nullif"],
  MYSQL: ["date_format", "from_unixtime", "unix_timestamp", "now", "curdate", "timestampdiff", "group_concat", "ifnull", "nullif"],
  MARIADB: ["date_format", "from_unixtime", "unix_timestamp", "now", "curdate", "timestampdiff", "group_concat", "ifnull", "nullif"],
  SQLITE: ["strftime", "datetime", "date", "julianday", "ifnull", "nullif", "group_concat", "printf"],
  PROJECT: ["date_trunc", "date_part", "strftime", "strptime", "make_date", "epoch", "string_agg", "list", "median", "quantile_cont", "regexp_matches", "nullif", "try_cast"],
};
const COMMON = ["count", "sum", "avg", "min", "max", "coalesce", "round", "abs", "lower", "upper", "length", "substring", "cast", "replace", "trim"];

const isWordChar = (c: string) => /^\w$/.test(c);

function functionSource(d: SqlDialectId): CompletionSource {
  const spec = DIALECTS[d].spec;
  const words = new Set(`${spec.keywords ?? ""} ${spec.builtin ?? ""} ${spec.types ?? ""}`.toLowerCase().split(/\s+/));
  const options = [...COMMON, ...FUNCTIONS[d]].filter((f) => !words.has(f)).map((label) => ({ label, type: "function", apply: `${label}(`, detail: "función" }));
  return (ctx) => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    let from = ctx.pos;
    while (from > line.from && isWordChar(line.text.charAt(from - line.from - 1))) from -= 1;
    if (from === ctx.pos && !ctx.explicit) return null;
    const before = ctx.state.sliceDoc(Math.max(0, from - 1), from);
    if (before === "." || before === '"' || before === "`") return null;
    return { from, options, validFor: /^\w*$/ };
  };
}

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], class: "sql-kw" },
  { tag: [tags.typeName, tags.standard(tags.name)], class: "sql-type" },
  { tag: [tags.string, tags.special(tags.string)], class: "sql-str" },
  { tag: [tags.number, tags.bool, tags.null], class: "sql-num" },
  { tag: [tags.lineComment, tags.blockComment], class: "sql-comment" },
  { tag: tags.special(tags.name), class: "sql-quoted" },
  { tag: [tags.operator, tags.punctuation, tags.paren, tags.separator], class: "sql-punct" },
]);

const theme = EditorView.theme({
  "&": { fontSize: "11.5px", color: "var(--ink)", backgroundColor: "var(--canvas)", borderRadius: "7px", boxShadow: "inset 0 0 0 1px var(--lineStrong)" },
  "&.cm-focused": { outline: "0", boxShadow: "inset 0 0 0 1px var(--lineStrong), 0 0 0 3px var(--accentRing)" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.5", minHeight: "96px", maxHeight: "260px", overflow: "auto" },
  ".cm-content": { padding: "5px 0", caretColor: "var(--ink)" },
  ".cm-line": { padding: "0 8px" },
  ".cm-cursor": { borderLeftColor: "var(--ink)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--accentRing) !important" },
  ".cm-placeholder": { color: "var(--faint)" },
  ".cm-matchingBracket": { backgroundColor: "var(--active)", outline: "1px solid var(--lineStrong)" },
  ".sql-error": { textDecoration: "underline wavy var(--danger)", textUnderlineOffset: "3px", backgroundColor: "color-mix(in srgb, var(--danger) 12%, transparent)" },
  ".cm-tooltip": { border: "0", borderRadius: "9px", backgroundColor: "var(--card)", color: "var(--ink)", boxShadow: "0 0 0 1px var(--line), 0 8px 24px var(--shadow)", overflow: "hidden" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "12px", maxHeight: "220px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "3px 10px 3px 6px", lineHeight: "1.4" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--active)", color: "var(--ink)" },
  ".cm-completionDetail": { marginLeft: "10px", fontStyle: "normal", color: "var(--muted)" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "700", color: "var(--accentText)" },
  ".cm-completionIcon": { opacity: "0.6", width: "1.2em" },
});

const setError = StateEffect.define<{ from: number; to: number } | null>();
const errorMark = Decoration.mark({ class: "sql-error" });

/** The place the database pointed at; cleared by the next edit. */
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    let next = tr.docChanged ? Decoration.none : marks;
    for (const e of tr.effects) {
      if (!e.is(setError)) continue;
      next = e.value ? Decoration.set([errorMark.range(e.value.from, e.value.to)]) : Decoration.none;
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** From the offset to the end of the word there, or one character. */
function errorRange(doc: string, at: number): { from: number; to: number } {
  const from = Math.min(Math.max(0, at), Math.max(0, doc.length - 1));
  const word = /^[\w"`$.]+/.exec(doc.slice(from));
  return { from, to: Math.min(doc.length, from + Math.max(1, word?.[0].length ?? 1)) };
}

function language(dialect: SqlDialectId | null, schema: SQLNamespace | undefined, defaultSchema: string | undefined): Extension {
  if (!dialect) return [];
  const support = sql({ dialect: DIALECTS[dialect], schema, defaultSchema });
  return [support, support.language.data.of({ autocomplete: functionSource(dialect) })];
}

export interface SqlEditorProps {
  value: string;
  onChange: (text: string) => void;
  onRun: () => void;
  /** Null: plain code, as a Python program. */
  dialect: SqlDialectId | null;
  schema?: SQLNamespace;
  defaultSchema?: string;
  /** UTF-16 offset the database pointed at; a new object marks it again. */
  errorAt: { offset: number } | null;
  placeholder: string;
  label: string;
}

/** CodeMirror for a query node's SQL. Loaded on demand; the board's undo stays out of it. */
export default function SqlCodeEditor({ value, onChange, onRun, dialect, schema, defaultSchema, errorAt, placeholder, label }: Readonly<SqlEditorProps>) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const lang = useRef(new Compartment());
  const handlers = useRef({ onChange, onRun });
  handlers.current = { onChange, onRun };
  const runNow = () => {
    handlers.current.onRun();
    return true;
  };

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          indentUnit.of("  "),
          EditorState.tabSize.of(2),
          closeBrackets(),
          bracketMatching(),
          autocompletion({ icons: true, activateOnTyping: true }),
          tooltips({ parent: document.body, position: "fixed" }),
          keymap.of([
            { key: "Mod-Enter", run: runNow, preventDefault: true },
            ...closeBracketsKeymap,
            ...completionKeymap,
            indentWithTab,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          lang.current.of(language(dialect, schema, defaultSchema)),
          syntaxHighlighting(highlight),
          theme,
          errorField,
          placeholderText(placeholder),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "false", autocapitalize: "off", "data-query-text": "" }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) handlers.current.onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    v.scrollDOM.dataset.scroll = "";
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // The editor is created once; value, language and error follow through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const v = view.current;
    if (!v || v.state.doc.toString() === value) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: lang.current.reconfigure(language(dialect, schema, defaultSchema)) });
  }, [dialect, schema, defaultSchema]);

  useEffect(() => {
    const v = view.current;
    if (!v) return;
    const range = errorAt === null || v.state.doc.length === 0 ? null : errorRange(v.state.doc.toString(), errorAt.offset);
    v.dispatch({ effects: setError.of(range), ...(range ? { selection: { anchor: range.from }, scrollIntoView: true } : {}) });
  }, [errorAt]);

  return <div ref={host} className="qn-code" />;
}
