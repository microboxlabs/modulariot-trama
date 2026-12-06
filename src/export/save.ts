// Where exports go: a save dialog for one file, a chosen folder for many; downloads in the browser build.
import { isDesktop } from "../storage/storage";

export type FileKind = "trama" | "png" | "svg" | "html";

const FILTERS: Record<FileKind, string> = { trama: "Pizarra de Trama", png: "Imagen PNG", svg: "Imagen SVG", html: "Página HTML" };
const MAX_NAME = 120;

/** A file name from a title: no path separators or characters Windows and macOS refuse, never empty. */
export function fileName(title: string, ext: FileKind): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").replace(/^[.\s]+|(?<![.\s])[.\s]+$/g, "").slice(0, MAX_NAME).trim();
  return `${base || "Pizarra"}.${ext}`;
}

/** `name` with " (2)", " (3)"… before the extension. */
export function numbered(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf(".");
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCodePoint(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

function download(bytes: Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const TYPES: Record<FileKind, string> = { trama: "application/json", png: "image/png", svg: "image/svg+xml", html: "text/html" };

/** Asks where to save `bytes` and writes them; the path written, the name in the browser, or null when cancelled. */
export async function saveFile(bytes: Uint8Array, name: string, kind: FileKind): Promise<string | null> {
  if (!isDesktop()) {
    download(bytes, name, TYPES[kind]);
    return name;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const destination = await save({ title: "Exportar", defaultPath: name, filters: [{ name: FILTERS[kind], extensions: [kind] }] });
  if (!destination) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("board_export_write", { destination, data: base64(bytes) });
  return destination;
}

/** A folder the person picks for many files; null when cancelled. The browser build downloads each file instead. */
export async function chooseFolder(): Promise<string | null> {
  if (!isDesktop()) return "";
  const { open } = await import("@tauri-apps/plugin-dialog");
  const folder = await open({ title: "Elegir carpeta para las imágenes", directory: true, multiple: false });
  return typeof folder === "string" ? folder : null;
}

/** Writes `bytes` into `folder` as `name`, numbering the name instead of replacing a file there; returns the path or name used. */
export async function saveInFolder(folder: string, bytes: Uint8Array, name: string, kind: FileKind): Promise<string> {
  if (!isDesktop()) {
    download(bytes, name, TYPES[kind]);
    return name;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const { join } = await import("@tauri-apps/api/path");
  const data = base64(bytes);
  for (let n = 1; n < 1000; n++) {
    const destination = await join(folder, numbered(name, n));
    if (await invoke<boolean>("board_export_write", { destination, data, fresh: true })) return destination;
  }
  throw new Error(`Ya hay demasiados archivos llamados «${name}» en la carpeta.`);
}

/** Shows a saved file in Finder or the file manager. */
export async function revealFile(path: string) {
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

/** Writes `bytes` as `name` in the project's exports folder, numbering the name instead of replacing a file; returns the absolute path. */
export async function saveInProject(project: string, bytes: Uint8Array, name: string): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("project_export_save", { project, name, data: base64(bytes) });
}
