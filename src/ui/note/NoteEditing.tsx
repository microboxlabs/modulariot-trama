import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Assets } from "../../board/assets";
import type { BoardStore } from "../../board/store";
import type { BoardView, NoteEdit } from "../../board/view";
import { openExternal } from "../external";
import "./note.css";

const load = () => import("./RichNoteEditor");
const RichNoteEditor = lazy(load);

/** Markdown source in a plain field while the rich editor loads. */
function PlainNote({ text, onText, onDone }: Readonly<{ text: string; onText: (t: string) => void; onDone: () => void }>) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <textarea ref={field} className="ne-plain" data-scroll="" defaultValue={text} aria-label="Texto de la nota" placeholder="Escribe una nota"
      onChange={(e) => onText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          onDone();
        }
      }} />
  );
}

/** Mounts the note editor in the view's editor element while a note is edited. */
export function NoteEditing({ view, store, assets, onToast }: Readonly<{ view: BoardView; store: BoardStore; assets: Assets; onToast: (m: string) => void }>) {
  const [edit, setEdit] = useState<NoteEdit | null>(null);
  const read = useRef<() => string>(() => "");

  useEffect(() => {
    view.onNoteEdit = (e) => {
      read.current = () => e?.text ?? "";
      setEdit(e);
    };
    view.noteDraft = () => read.current();
    view.onOpenLink = openExternal;
    const preload = setTimeout(() => void load(), 3000);
    return () => {
      clearTimeout(preload);
      view.onNoteEdit = null;
      view.noteDraft = null;
      view.onOpenLink = null;
    };
  }, [view]);

  if (!edit) return null;
  const plain = (
    <PlainNote text={read.current()} onText={(t) => (read.current = () => t)} onDone={() => view.endEdit()} />
  );
  return createPortal(
    <Suspense fallback={plain}>
      <RichNoteEditor key={edit.id} view={view} store={store} assets={assets} nodeId={edit.id} initial={read.current()} setDraft={(fn) => (read.current = fn)} onToast={onToast} />
    </Suspense>,
    edit.host,
  );
}
