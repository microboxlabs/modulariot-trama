import { isDesktop } from "../storage/storage";

export interface Project {
  /** Stable identity, independent of the folder's path. */
  id: string;
  name: string;
  path: string;
  lastOpened: number;
  /** Colour palette of its boards; absent for the app's. */
  palette?: string;
}

export interface ProjectsState {
  projects: Project[];
  current: Project | null;
}

export interface ProjectsApi {
  readonly desktop: boolean;
  state(): Promise<ProjectsState>;
  create(name: string): Promise<ProjectsState>;
  /** Asks the person for a folder; null when they cancel. */
  addFolder(): Promise<ProjectsState | null>;
  importBundle(source?: string): Promise<ProjectsState | null>;
  exportBundle(project: Project): Promise<boolean>;
  open(id: string): Promise<ProjectsState>;
  remove(id: string): Promise<ProjectsState>;
  setPalette(id: string, palette: string | null): Promise<ProjectsState>;
  reveal(id: string, board?: string): Promise<void>;
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

const bundleFilter = { name: "Proyecto de Trama", extensions: ["tramaz"] };

class DesktopProjects implements ProjectsApi {
  readonly desktop = true;
  state = () => invoke<ProjectsState>("projects_state");
  create = (name: string) => invoke<ProjectsState>("project_create", { name });
  open = (id: string) => invoke<ProjectsState>("project_open", { id });
  remove = (id: string) => invoke<ProjectsState>("project_remove", { id });
  setPalette = (id: string, palette: string | null) => invoke<ProjectsState>("project_set_palette", { id, palette });
  reveal = (id: string, board?: string) => invoke<void>("project_reveal", { id, board });
  async addFolder() {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({ directory: true, multiple: false, title: "Abrir carpeta como proyecto de Trama" });
    return typeof path === "string" ? invoke<ProjectsState>("project_add_folder", { path }) : null;
  }
  async importBundle(source?: string) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = source ?? await open({ title: "Importar proyecto", filters: [bundleFilter] });
    if (typeof path !== "string") return null;
    const parent = await open({ directory: true, title: "Dónde importar el proyecto" });
    return typeof parent === "string" ? invoke<ProjectsState>("project_import", { source: path, parent }) : null;
  }
  async exportBundle(project: Project) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const destination = await save({
      title: "Exportar proyecto",
      defaultPath: `${project.path.split(/[/\\]/).findLast(Boolean) ?? "Proyecto"}.tramaz`,
      filters: [bundleFilter],
    });
    if (!destination) return false;
    await invoke<void>("project_export", { id: project.id, destination });
    return true;
  }
}

/** Browser dev build: a single pseudo-project whose boards live in localStorage. */
const BROWSER: Project = { id: "browser", name: "Pizarras del navegador", path: "localStorage", lastOpened: 0 };

const BROWSER_PALETTE = "trama.palette";

class BrowserProjects implements ProjectsApi {
  readonly desktop = false;
  state = () => {
    const project = { ...BROWSER, palette: localStorage.getItem(BROWSER_PALETTE) ?? undefined };
    return Promise.resolve({ projects: [project], current: project });
  };
  setPalette = (_: string, palette: string | null) => {
    if (palette) localStorage.setItem(BROWSER_PALETTE, palette);
    else localStorage.removeItem(BROWSER_PALETTE);
    return this.state();
  };
  create = async () => this.state();
  addFolder = async () => null;
  importBundle = () => Promise.resolve(null);
  exportBundle = () => Promise.resolve(false);
  open = async () => this.state();
  remove = async () => this.state();
  reveal = async () => {};
}

export const createProjects = (): ProjectsApi => (isDesktop() ? new DesktopProjects() : new BrowserProjects());

export async function listenForProjectFiles(open: (source: string) => Promise<void>, onError: (error: unknown) => void) {
  const { listen } = await import("@tauri-apps/api/event");
  let queue = Promise.resolve();
  const drain = () => {
    queue = queue
      .then(() => invoke<string[]>("project_opened_files"))
      .then((sources) => sources.reduce(
        (previous, source) => previous.then(() => open(source)),
        Promise.resolve(),
      ))
      .catch(onError);
  };
  const unlisten = await listen("project-files-opened", drain);
  drain();
  return unlisten;
}

/** The project whose folder contains `dir`, if any. */
export function projectAt(projects: Project[], dir: string | undefined): Project | null {
  if (!dir) return null;
  const norm = (p: string) => p.replace(/\/+$/, "");
  const d = norm(dir);
  return projects.find((p) => d === norm(p.path) || d.startsWith(`${norm(p.path)}/`)) ?? null;
}
