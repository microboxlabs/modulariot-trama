import { useEffect, useMemo, useRef, useState } from "react";
import { notesUpTo } from "../releases/notes";
import { renderAnswer } from "../session/markdown";
import { openExternal } from "./external";
import { Modal } from "./Modal";

/** Markdown from the app's own notes or the update feed, with links opened in the browser. */
export function NotesBody({ markdown }: Readonly<{ markdown: string }>) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderAnswer(markdown), [markdown]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const follow = (e: MouseEvent) => {
      const link = (e.target as HTMLElement).closest("a[href]");
      if (!link) return;
      e.preventDefault();
      openExternal(link.getAttribute("href") ?? "");
    };
    el.addEventListener("click", follow);
    return () => el.removeEventListener("click", follow);
  }, []);
  return <div ref={ref} className="release-notes-body" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function ReleaseNotes({ installed, onClose }: Readonly<{ installed: string; onClose: () => void }>) {
  const notes = useMemo(() => notesUpTo(installed), [installed]);
  const [version, setVersion] = useState(notes[0]?.version ?? installed);
  const note = notes.find((n) => n.version === version);
  return (
    <Modal label="Novedades de Trama" className="sheet release-notes" onClose={onClose}>
      <h2>Novedades de Trama</h2>
      {notes.length > 1 && (
        <div className="release-versions" role="tablist" aria-label="Versiones">
          {notes.map((n) => (
            <button key={n.version} role="tab" aria-selected={n.version === version}
              className={n.version === version ? "on" : ""} onClick={() => setVersion(n.version)}>
              {n.version === installed ? `${n.version} · instalada` : n.version}
            </button>
          ))}
        </div>
      )}
      {note ? (
        <>
          {note.date && <p className="release-date">Versión {note.version} · {note.date}</p>}
          <NotesBody key={note.version} markdown={note.body} />
        </>
      ) : (
        <p className="release-date">No hay notas para la versión {installed}.</p>
      )}
    </Modal>
  );
}
