import { isDesktop } from "../storage/storage";

export interface Project {
  /** Stable identity, independent of the folder's path. */
  id: string;
  name: string;
  path: string;
  lastOpened: number;
}

export interface ProjectsState {
  projects: Project[];
  current: Project;
}

export interface ProjectsApi {
  readonly desktop: boolean;
  state(): Promise<ProjectsState>;
  create(name: string): Promise<ProjectsState>;
  /** Asks the person for a folder; null when they cancel. */
  addFolder(): Promise<ProjectsState | null>;
  open(id: string): Promise<ProjectsState>;
  reveal(id: string, board?: string): Promise<void>;
}

const invoke = async <T>(cmd: string, args?: Record<string, unknown>) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);

class DesktopProjects implements ProjectsApi {
  readonly desktop = true;
  state = () => invoke<ProjectsState>("projects_state");
  create = (name: string) => invoke<ProjectsState>("project_create", { name });
  open = (id: string) => invoke<ProjectsState>("project_open", { id });
  reveal = (id: string, board?: string) => invoke<void>("project_reveal", { id, board });
  async addFolder() {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({ directory: true, multiple: false, title: "Abrir carpeta como proyecto de Trama" });
    return typeof path === "string" ? invoke<ProjectsState>("project_add_folder", { path }) : null;
  }
}

/** Browser dev build: a single pseudo-project whose boards live in localStorage. */
const BROWSER: Project = { id: "browser", name: "Pizarras del navegador", path: "localStorage", lastOpened: 0 };

class BrowserProjects implements ProjectsApi {
  readonly desktop = false;
  state = async () => ({ projects: [BROWSER], current: BROWSER });
  create = async () => this.state();
  addFolder = async () => null;
  open = async () => this.state();
  reveal = async () => {};
}

export const createProjects = (): ProjectsApi => (isDesktop() ? new DesktopProjects() : new BrowserProjects());

/** The project whose folder contains `dir`, if any. */
export function projectAt(projects: Project[], dir: string | undefined): Project | null {
  if (!dir) return null;
  const norm = (p: string) => p.replace(/\/+$/, "");
  const d = norm(dir);
  return projects.find((p) => d === norm(p.path) || d.startsWith(`${norm(p.path)}/`)) ?? null;
}
