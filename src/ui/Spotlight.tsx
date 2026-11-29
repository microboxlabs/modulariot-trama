import { useEffect, useMemo, useRef, useState } from "react";
import { isActiveBoard, type BoardDoc } from "../board/document";
import type { Project } from "../projects/projects";
import { createStorage } from "../storage/storage";
import { FolderIcon, SearchIcon } from "./icons";
import { Modal } from "./Modal";

type Hit = { project: Project; board?: BoardDoc; note?: string; detail: string; score: number };

const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase().trim();

interface Props {
  projects: Project[];
  currentProject: string;
  currentBoard: BoardDoc | null;
  onOpen: (project: string, board?: string, note?: string) => void;
  onClose: () => void;
}

function noteExcerpt(text: string, terms: string[]) {
  const index = terms.map((term) => fold(text).indexOf(term)).filter((i) => i >= 0);
  const start = Math.max(0, Math.min(...index) - 30);
  return (start ? "…" : "") + text.slice(start, start + 150).replace(/\s+/g, " ");
}

export function Spotlight({ projects, currentProject, currentBoard, onOpen, onClose }: Props) {
  const [groups, setGroups] = useState<{ project: Project; docs: BoardDoc[] | null }[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    void Promise.all(projects.map(async (project) => ({
      project, docs: await createStorage(project.id).documents().catch(() => null),
    }))).then((loaded) => { if (active) setGroups(loaded); });
    return () => { active = false; };
  }, [projects]);

  const index = useMemo(() => groups.map(({ project, docs }) => ({
    project,
    folder: fold(project.name),
    boards: (docs ?? []).filter(isActiveBoard).map((saved) => {
      const board = currentProject === project.id && currentBoard?.id === saved.id ? currentBoard : saved;
      const notes = Object.values(board.nodes).flatMap((node) => typeof node.spec?.text === "string"
        ? [{ id: node.id, text: node.spec.text, key: fold(node.spec.text) }] : []);
      return { board, title: fold(board.title), notes };
    }),
  })), [groups, currentProject, currentBoard]);

  const hits = useMemo(() => {
    const phrase = fold(query);
    const terms = phrase.split(/\s+/).filter(Boolean);
    const found: Hit[] = [];
    for (const { project, folder, boards } of index) {
      if (terms.length && terms.every((t) => folder.includes(t))) {
        found.push({ project, detail: "Carpeta", score: folder === phrase ? 10 : 4 });
      }
      for (const { board, title, notes } of boards) {
        const remaining = terms.filter((t) => !title.includes(t) && !folder.includes(t));
        if (!remaining.every((t) => notes.some((n) => n.key.includes(t)))) continue;
        const match = remaining.length ? notes.find((n) => remaining.every((t) => n.key.includes(t)))
          ?? notes.find((n) => remaining.some((t) => n.key.includes(t))) : undefined;
        const score = !terms.length ? 0 : title === phrase ? 12 : title.includes(phrase) ? 8 : remaining.length ? 1 : 3;
        const detail = match ? project.name + " · " + noteExcerpt(match.text, remaining) : project.name;
        found.push({ project, board, note: match?.id, detail, score });
      }
    }
    return found.sort((a, b) => b.score - a.score || (b.board?.updatedAt ?? "").localeCompare(a.board?.updatedAt ?? ""));
  }, [query, index]);
  const active = Math.min(selected, hits.length - 1);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, hits]);
  const choose = (hit: Hit) => onOpen(hit.project.id, hit.board?.id, hit.note);
  return (
    <Modal label="Buscar en Trama" className="spotlight" onClose={onClose}>
      <div className="spotlight-field">
        <SearchIcon />
        <input data-autofocus="" role="combobox" aria-label="Buscar en Trama" aria-autocomplete="list"
          aria-expanded="true" aria-controls="search-results" aria-activedescendant={active >= 0 ? `hit-${active}` : undefined}
          placeholder="Buscar en carpetas, pizarras y notas…" value={query}
          onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !hits.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setSelected((active + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(hits[active]);
            }
          }} />
      </div>
      <div id="search-results" ref={list} role="listbox" aria-label="Resultados" className="spotlight-results">
        {hits.map((hit, i) => (
          <button type="button" tabIndex={-1} key={JSON.stringify([hit.project.id, hit.board?.id])} id={`hit-${i}`} role="option" aria-selected={active === i}
            className="spotlight-result" onMouseDown={(e) => e.preventDefault()} onClick={() => choose(hit)}>
            <span>{hit.board?.title ?? hit.project.name}</span>
            <small>{!hit.board && <FolderIcon />}{hit.detail}</small>
          </button>
        ))}
      </div>
      {!hits.length && <p role="status">{groups.length ? "Sin resultados" : "Buscando…"}</p>}
      {groups.some((g) => !g.docs) && <p role="status">Algunas carpetas no se pudieron leer.</p>}
      <footer><kbd>↑</kbd><kbd>↓</kbd> Recorrer <kbd>↵</kbd> Abrir <kbd>Esc</kbd> Cerrar</footer>
    </Modal>
  );
}
