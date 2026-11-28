import { useEffect, useRef, useState } from "react";
import type { Project } from "../projects/projects";
import { ChevronIcon } from "./icons";

interface Props {
  current: Project;
  projects: Project[];
  desktop: boolean;
  onOpen: (id: string) => void;
  onCreate: (name: string) => void;
  onAddFolder: () => void;
  onReveal: () => void;
}

const home = (path: string) => path.replace(/^\/Users\/[^/]+/, "~");

/** The project shown in the window, and a menu to reveal, create, open or switch projects. */
export function ProjectSwitcher({ current, projects, desktop, onOpen, onCreate, onAddFolder, onReveal }: Props) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"], input')?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, naming]);

  const close = (refocus: boolean) => {
    setOpen(false);
    setNaming(false);
    setName("");
    if (refocus) trigger.current?.focus();
  };

  const act = (fn: () => void) => () => {
    close(true);
    fn();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const others = projects.filter((p) => p.id !== current.id).slice(0, 6);

  return (
    <div className="project" ref={root} onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        className={open ? "project-trigger open" : "project-trigger"}
        aria-haspopup="menu"
        aria-expanded={open}
        title={current.path}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <span className="project-name">{current.name}</span>
        <span className="project-path">{desktop ? home(current.path) : "Versión de navegador"}</span>
        <ChevronIcon />
      </button>
      {open && (
        <div className="menu project-menu" role="menu" aria-label="Proyectos">
          {desktop && (
            <button role="menuitem" className="menu-row" onClick={act(onReveal)}>
              <span className="menu-label">Abrir en Finder</span>
            </button>
          )}
          {others.length > 0 && <div className="menu-sep" role="separator" />}
          {others.map((p) => (
            <button key={p.id} role="menuitem" className="menu-row" title={p.path} onClick={act(() => onOpen(p.id))}>
              <span className="menu-label">{p.name}</span>
              <span className="menu-aside">{home(p.path).split("/").slice(-2, -1)[0] ?? ""}</span>
            </button>
          ))}
          {desktop && <div className="menu-sep" role="separator" />}
          {desktop &&
            (naming ? (
              <form
                className="project-new"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!name.trim()) return;
                  const n = name;
                  close(true);
                  onCreate(n);
                }}
              >
                <input
                  aria-label="Nombre del proyecto nuevo"
                  placeholder="Nombre del proyecto"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <span className="project-hint">Se crea en ~/Trama/{name.trim() || "…"}</span>
              </form>
            ) : (
              <button role="menuitem" className="menu-row" onClick={() => setNaming(true)}>
                <span className="menu-label">Nuevo proyecto</span>
              </button>
            ))}
          {desktop && (
            <button role="menuitem" className="menu-row" onClick={act(onAddFolder)}>
              <span className="menu-label">Abrir carpeta existente…</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
