import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { autoUpdate, flip, FloatingPortal, hide, offset, shift, useFloating } from "@floating-ui/react";
import type { Project } from "../projects/projects";
import { CloseIcon, ExportIcon, FolderIcon, ImageIcon, ListIcon, MoreIcon, PaletteIcon, PinIcon, PlusIcon } from "./icons";
import { RecipeIcon } from "./recipes/RecipeIcon";
import { Menu, type MenuEntry } from "./Menu";
import { Modal } from "./Modal";
import { NameDialog } from "./NameDialog";

interface Section {
  id: string;
  name: string;
}

interface Layout {
  pinned: string[];
  sections: Section[];
  sectionByFolder: Record<string, string>;
}

const LAYOUT_KEY = "trama:project-folders";
const EMPTY_LAYOUT: Layout = { pinned: [], sections: [], sectionByFolder: {} };
const folderActionId = (id: string) => `folder-actions-${id}`;

function readLayout(): Layout {
  try {
    const layout = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
    if (Array.isArray(layout?.pinned) && Array.isArray(layout.sections)
      && layout.sections.every((section: Section) => typeof section?.id === "string" && typeof section.name === "string")
      && layout.sectionByFolder && typeof layout.sectionByFolder === "object") return layout;
  } catch {
    return EMPTY_LAYOUT;
  }
  return EMPTY_LAYOUT;
}

interface Props {
  projects: Project[];
  desktop: boolean;
  visible?: boolean;
  collapsedFolders: ReadonlySet<string>;
  setFolderExpanded: (id: string, expanded: boolean) => void;
  renderBoards: (project: Project) => ReactNode;
  onCreateBoard?: (project: Project) => void;
  onReveal: (project: Project) => void;
  onExport: (project: Project) => void;
  onExportImages?: (project: Project) => void;
  onColors?: (project: Project) => void;
  /** Recipes install in the open project only: its id, and what opens the catalog. */
  recipesFor?: string;
  onRecipes?: () => void;
  onRemove: (project: Project) => Promise<boolean>;
}

export function ProjectFolders({
  projects, desktop, visible = true, collapsedFolders, setFolderExpanded, renderBoards,
  onCreateBoard, onReveal, onExport, onExportImages, onColors, recipesFor, onRecipes, onRemove,
}: Readonly<Props>) {
  const [layout, setLayout] = useState(readLayout);
  const [menu, setMenu] = useState<{ project: Project; anchor: HTMLButtonElement } | null>(null);
  const [newSectionFor, setNewSectionFor] = useState<Project | null>(null);
  const [removeProject, setRemoveProject] = useState<Project | null>(null);
  const focusAfterMove = useRef<string | null>(null);

  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* local preference */ }
  }, [layout]);
  useEffect(() => {
    if (!visible) setMenu(null);
  }, [visible]);
  useLayoutEffect(() => {
    const id = focusAfterMove.current;
    if (!id) return;
    focusAfterMove.current = null;
    document.getElementById(folderActionId(id))?.focus();
  }, [layout]);

  const closeMenu = (refocus: boolean) => {
    if (refocus) menu?.anchor.focus();
    setMenu(null);
  };
  const move = (project: Project, section: string) => {
    focusAfterMove.current = project.id;
    setLayout((previous) => ({
      ...previous,
      pinned: previous.pinned.filter((id) => id !== project.id),
      sectionByFolder: { ...previous.sectionByFolder, [project.id]: section },
    }));
    setFolderExpanded(section, true);
  };
  const createSection = (project: Project, name: string) => {
    if (layout.sections.some((section) => section.name.localeCompare(name, "es", { sensitivity: "accent" }) === 0)
      || name.toLocaleLowerCase("es") === "fijados") throw new Error("Ya existe una sección con ese nombre.");
    const section = { id: `section-${crypto.randomUUID()}`, name };
    focusAfterMove.current = project.id;
    setLayout((previous) => ({
      ...previous,
      pinned: previous.pinned.filter((id) => id !== project.id),
      sections: [...previous.sections, section],
      sectionByFolder: { ...previous.sectionByFolder, [project.id]: section.id },
    }));
  };
  const pin = (project: Project) => {
    const pinned = layout.pinned.includes(project.id);
    focusAfterMove.current = project.id;
    setLayout((previous) => ({
      ...previous,
      pinned: pinned ? previous.pinned.filter((id) => id !== project.id) : [project.id, ...previous.pinned],
    }));
    const section = pinned ? layout.sectionByFolder[project.id] : "pinned-folders";
    if (section) setFolderExpanded(section, true);
  };

  const folderRow = (project: Project) => {
    const expanded = !collapsedFolders.has(project.id);
    const boardsId = `folder-boards-${project.id}`;
    const menuOpen = visible && menu?.project.id === project.id;
    return (
      <section key={project.id} className="board-folder" aria-label={project.name}>
        <div className="folder-heading" data-menu-open={menuOpen}>
          <h4>
            <button type="button" className="folder-toggle" title={project.path}
              aria-expanded={expanded} aria-controls={boardsId}
              onClick={() => setFolderExpanded(project.id, !expanded)}>
              <FolderIcon open={expanded} />
              <span>{project.name}</span>
            </button>
          </h4>
          <button id={folderActionId(project.id)} type="button" className="icon folder-action" title="Acciones de carpeta"
            aria-label={`Acciones de ${project.name}`} aria-haspopup="menu" aria-expanded={menuOpen}
            onClick={(event) => setMenu(menuOpen ? null : { project, anchor: event.currentTarget })}>
            <MoreIcon />
          </button>
          {onCreateBoard && <button type="button" className="icon folder-action" title="Crear pizarra"
            aria-label={`Crear pizarra en ${project.name}`} onClick={() => onCreateBoard(project)}>
            <PlusIcon />
          </button>}
        </div>
        <div id={boardsId} className="folder-boards" hidden={!expanded}>{renderBoards(project)}</div>
      </section>
    );
  };

  const folderGroup = ({ id, name }: Section, folders: Project[]) => {
    const expanded = !collapsedFolders.has(id);
    return (
      <section key={id} className="folder-group" aria-label={name}>
        <div className="folder-heading">
          <h3 className="sidebar-section-title">
            <button type="button" className="folder-toggle" aria-expanded={expanded} aria-controls={id}
              onClick={() => setFolderExpanded(id, !expanded)}>
              <span>{name}</span>
            </button>
          </h3>
        </div>
        <div id={id} hidden={!expanded}>
          {folders.length ? folders.map(folderRow) : <div className="none">Sin carpetas</div>}
        </div>
      </section>
    );
  };

  const pinned = layout.pinned.flatMap((id) => projects.find((project) => project.id === id) ?? []);
  const unpinned = projects.filter((project) => !layout.pinned.includes(project.id));

  return (
    <>
      {pinned.length > 0 && folderGroup({ id: "pinned-folders", name: "Fijados" }, pinned)}
      {layout.sections.map((section) => folderGroup(section, unpinned.filter((project) => layout.sectionByFolder[project.id] === section.id)))}
      {unpinned.filter((project) => !layout.sections.some((section) => section.id === layout.sectionByFolder[project.id])).map(folderRow)}
      {visible && menu && <FolderMenu key={menu.project.id} anchor={menu.anchor} name={menu.project.name}
        desktop={desktop} pinned={layout.pinned.includes(menu.project.id)} sections={layout.sections}
        section={layout.sectionByFolder[menu.project.id] || ""} onClose={closeMenu}
        onPin={() => pin(menu.project)} onMove={(id) => move(menu.project, id)}
        onNewSection={() => setNewSectionFor(menu.project)} onReveal={() => onReveal(menu.project)}
        onExport={() => onExport(menu.project)} onExportImages={onExportImages && (() => onExportImages(menu.project))}
        onColors={onColors && (() => onColors(menu.project))}
        onRecipes={menu.project.id === recipesFor ? onRecipes : undefined} onRemove={() => setRemoveProject(menu.project)} />}
      {newSectionFor && <NameDialog kind="sección" onSubmit={(name) => createSection(newSectionFor, name)}
        onClose={() => setNewSectionFor(null)} />}
      {removeProject && <RemoveFolder name={removeProject.name} onRemove={() => onRemove(removeProject)}
        onClose={() => setRemoveProject(null)} />}
    </>
  );
}

const placement = [offset(6), flip(), shift({ padding: 8 }), hide()];

function FolderMenu({
  anchor, name, desktop, pinned, sections, section, onClose, onPin, onMove, onNewSection, onReveal, onExport, onExportImages, onColors, onRecipes, onRemove,
}: Readonly<{
  anchor: HTMLElement;
  name: string;
  desktop: boolean;
  pinned: boolean;
  sections: Section[];
  section: string;
  onClose: (refocus: boolean) => void;
  onPin: () => void;
  onMove: (id: string) => void;
  onNewSection: () => void;
  onReveal: () => void;
  onExport: () => void;
  onExportImages?: () => void;
  onColors?: () => void;
  onRecipes?: () => void;
  onRemove: () => void;
}>) {
  const [sectionAnchor, setSectionAnchor] = useState<HTMLButtonElement | null>(null);
  const closeSection = () => {
    sectionAnchor?.focus();
    setSectionAnchor(null);
  };
  const { refs, floatingStyles, isPositioned, middlewareData } = useFloating({
    open: true, strategy: "fixed", placement: "right-start", elements: { reference: anchor },
    middleware: placement, whileElementsMounted: autoUpdate, transform: false,
  });
  const submenu = useFloating({
    open: !!sectionAnchor, strategy: "fixed", placement: "right-start", elements: { reference: sectionAnchor },
    middleware: placement, whileElementsMounted: autoUpdate,
  });
  useEffect(() => {
    if (middlewareData.hide?.referenceHidden) onClose(false);
  }, [middlewareData.hide?.referenceHidden, onClose]);

  const sectionItems: MenuEntry[] = [
    ...sections.map((item) => ({
      label: item.name, icon: <ListIcon />, checked: item.id === section, run: () => onMove(item.id),
    })),
    ...(sections.length ? ["sep" as const] : []),
    { label: "Nueva sección…", icon: <PlusIcon />, run: onNewSection },
  ];
  const items: MenuEntry[] = [
    { label: pinned ? "Desfijar" : "Fijar", icon: <PinIcon filled={pinned} />, shortcut: "P", run: onPin },
    { label: "Sección", icon: <ListIcon />, expanded: !!sectionAnchor,
      run: (button) => sectionAnchor ? closeSection() : setSectionAnchor(button), stay: true },
    ...(onColors ? [{ label: "Colores…", icon: <PaletteIcon />, shortcut: "C", run: onColors }] : []),
    ...(onRecipes ? [{ label: "Recetas…", icon: <RecipeIcon />, shortcut: "R", run: onRecipes }] : []),
    ...(desktop ? [
      "sep" as const,
      { label: "Mostrar en Finder", icon: <FolderIcon open />, shortcut: "O", run: onReveal },
      { label: "Exportar…", icon: <ExportIcon />, shortcut: "E", run: onExport },
    ] : []),
    ...(onExportImages ? [...(desktop ? [] : ["sep" as const]), { label: "Exportar imágenes…", icon: <ImageIcon />, shortcut: "I", run: onExportImages }] : []),
    ...(desktop ? [
      "sep" as const,
      { label: "Quitar…", icon: <CloseIcon />, shortcut: "Q", run: onRemove },
    ] : []),
  ];
  return (
    <FloatingPortal>
      <div ref={refs.setFloating} className="folder-popover"
        style={{ ...floatingStyles, opacity: isPositioned ? undefined : 0 }}>
        <Menu label={`Acciones de ${name}`} items={items} onClose={onClose}
          className="folder-menu" anchor={anchor} focusOnOpen={!sectionAnchor} />
        {sectionAnchor && (
          <div ref={submenu.refs.setFloating} className="folder-popover"
            style={{ ...submenu.floatingStyles, opacity: submenu.isPositioned ? undefined : 0 }}>
            <Menu label="Sección de la carpeta" items={sectionItems} className="folder-menu section-menu"
              onClose={onClose} onEscape={closeSection} dismissOutside={false} />
          </div>
        )}
      </div>
    </FloatingPortal>
  );
}

function RemoveFolder({ name, onRemove, onClose }: Readonly<{
  name: string;
  onRemove: () => Promise<boolean>;
  onClose: () => void;
}>) {
  return (
    <Modal label={`Quitar «${name}»`} onClose={onClose}
      description="Tus archivos seguirán en su carpeta. Puedes abrirla de nuevo desde Trama."
      action={{ label: "Quitar", run: async () => {
        if (!await onRemove()) throw new Error("Guarda los cambios de la pizarra antes de quitar la carpeta.");
      } }} />
  );
}
