// Board exports from the share dialog: the board file and a picture drawn without map tiles.
import type { BoardDoc } from "../board/document";
import type { BoardView } from "../board/view";
import { isDesktop } from "../storage/storage";
import { drawBoard } from "./thumbnail";

export const exportName = (title: string, ext: "trama" | "png") => `${title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "Pizarra"}.${ext}`;

export const boardFile = (doc: BoardDoc) => new Blob([JSON.stringify(doc)], { type: "application/json" });

export function boardPng(view: BoardView, doc: BoardDoc): Promise<Blob> {
  const canvas = document.createElement("canvas");
  drawBoard(view, doc, canvas, 2);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("No se pudo dibujar la imagen."))), "image/png"));
}

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCodePoint(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Asks where to save and writes `blob`; false when the person cancels. */
export async function saveExport(blob: Blob, name: string, filter: { name: string; ext: "trama" | "png" }): Promise<boolean> {
  if (isDesktop()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const destination = await save({ title: "Exportar pizarra", defaultPath: name, filters: [{ name: filter.name, extensions: [filter.ext] }] });
    if (!destination) return false;
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("board_export_write", { destination, data: await base64(blob) });
    return true;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
