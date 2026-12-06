import type { BoardDoc } from "./document";
import { ASSET_SCHEME, noteAssets } from "./note/markdown";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Longest side, in pixels, a stored raster image keeps. */
export const MAX_IMAGE_SIDE = 2400;
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };

/** Stored image files of the boards of one project, by board id and asset name. */
export interface AssetFiles {
  put(board: string, bytes: Uint8Array): Promise<string>;
  read(board: string, name: string): Promise<Blob>;
  prune(board: string, keep: string[]): Promise<void>;
  removeAll(board: string): Promise<void>;
}

/** The asset names the notes of a board point at. */
export function boardAssets(doc: BoardDoc): string[] {
  const out = new Set<string>();
  for (const n of Object.values(doc.nodes)) {
    if (n.kind === "note" && typeof n.spec.text === "string" && n.spec.text.includes(ASSET_SCHEME)) noteAssets(n.spec.text).forEach((a) => out.add(a));
  }
  return [...out];
}

/** The stored extension for these bytes, or null when they are not an image notes show. */
export function sniff(bytes: Uint8Array): string | null {
  const at = (i: number, s: string) => [...s].every((c, j) => bytes[i + j] === c.codePointAt(0));
  if (at(0, "\x89PNG\r\n\x1a\n")) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  const head = new TextDecoder().decode(bytes.subarray(0, 4096)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (head.startsWith("<") && head.includes("<svg")) return "svg";
  return null;
}

const invoke = async <T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }) =>
  (await import("@tauri-apps/api/core")).invoke<T>(cmd, args as Record<string, unknown>, options);

class ProjectAssets implements AssetFiles {
  constructor(private readonly project: string) {}
  put(board: string, bytes: Uint8Array) {
    return invoke<string>("board_asset_put", bytes, { headers: { project: this.project, board } });
  }
  async read(board: string, name: string) {
    const buf = await invoke<ArrayBuffer>("board_asset_read", { project: this.project, board, name });
    return new Blob([buf], { type: TYPES[name.split(".")[1]] ?? "" });
  }
  async prune(board: string, keep: string[]) {
    await invoke<number>("board_assets_prune", { project: this.project, board, keep });
  }
  async removeAll() {
    // board_delete removes the folder with the board
  }
}

const DB = "trama-assets";
const STORE = "files";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req ? req.result : (undefined as T));
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      }),
  );
}

async function hashName(bytes: Uint8Array, ext: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return `${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}.${ext}`;
}

/** The browser build keeps images in IndexedDB, keyed `<board>/<name>`. */
class BrowserAssets implements AssetFiles {
  async put(board: string, bytes: Uint8Array) {
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error("La imagen pesa más de 10 MB.");
    const ext = sniff(bytes);
    if (!ext) throw new Error("El archivo no es una imagen PNG, JPEG, WebP, GIF o SVG.");
    const name = await hashName(bytes, ext);
    await run("readwrite", (s) => s.put(new Blob([bytes as BlobPart], { type: TYPES[ext] }), `${board}/${name}`));
    return name;
  }
  async read(board: string, name: string) {
    const blob = await run<Blob | undefined>("readonly", (s) => s.get(`${board}/${name}`));
    if (!blob) throw new Error(`No existe la imagen ${name}`);
    return blob;
  }
  async prune(board: string, keep: string[]) {
    const keys = await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys(IDBKeyRange.bound(`${board}/`, `${board}/￿`)));
    const drop = keys.filter((k): k is string => typeof k === "string" && !keep.includes(k.slice(board.length + 1)));
    if (!drop.length) return;
    await run("readwrite", (s) => {
      for (const k of drop) s.delete(k);
    });
  }
  async removeAll(board: string) {
    await this.prune(board, []);
  }
}

type Entry = { state: "loading" | "ok" | "error"; img?: HTMLImageElement; url?: string; done?: Promise<void> };

/** Images of the open project: stored files plus the decoded images the board draws. */
export class Assets {
  private readonly cache = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  /** Changes whenever an image finished loading, so layouts that depend on image sizes are redone. */
  version = 0;

  constructor(readonly files: AssetFiles) {}

  onLoad(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The decoded image, or null while it loads or when it cannot be read. */
  image(board: string, name: string): HTMLImageElement | null {
    const e = this.load(board, name);
    return e.state === "ok" ? e.img! : null;
  }

  size(board: string, name: string): { w: number; h: number } | null {
    const img = this.image(board, name);
    return img ? { w: img.naturalWidth || 300, h: img.naturalHeight || 150 } : null;
  }

  /** An object URL for an `<img>` in the editor, once loaded. */
  url(board: string, name: string): string | null {
    const e = this.load(board, name);
    return e.state === "ok" ? e.url! : null;
  }

  /** The decoded image once it loaded, or null when it cannot be read. */
  async decoded(board: string, name: string): Promise<HTMLImageElement | null> {
    await this.load(board, name).done;
    return this.image(board, name);
  }

  failed(board: string, name: string): boolean {
    return this.cache.get(`${board}/${name}`)?.state === "error";
  }

  private load(board: string, name: string): Entry {
    const key = `${board}/${name}`;
    let e = this.cache.get(key);
    if (e) return e;
    e = { state: "loading" };
    this.cache.set(key, e);
    const entry = e;
    e.done = this.files
      .read(board, name)
      .then(async (blob) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        await img.decode();
        Object.assign(entry, { state: "ok", img, url });
      })
      .catch(() => {
        entry.state = "error";
      })
      .finally(() => {
        this.version++;
        this.listeners.forEach((fn) => fn());
      });
    return e;
  }

  /** Scales very large raster images down, checks the type and size, and stores the file. */
  async add(board: string, blob: Blob): Promise<string> {
    if (blob.size > MAX_IMAGE_BYTES) throw new Error("La imagen pesa más de 10 MB.");
    const bytes = await shrink(new Uint8Array(await blob.arrayBuffer()));
    return this.files.put(board, bytes);
  }
}

async function shrink(bytes: Uint8Array): Promise<Uint8Array> {
  const ext = sniff(bytes);
  if (!ext) throw new Error("El archivo no es una imagen PNG, JPEG, WebP, GIF o SVG.");
  if (ext === "svg" || ext === "gif" || typeof createImageBitmap !== "function") return bytes;
  const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
  const side = Math.max(bmp.width, bmp.height);
  if (side <= MAX_IMAGE_SIDE) {
    bmp.close();
    return bytes;
  }
  const k = MAX_IMAGE_SIDE / side;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * k);
  canvas.height = Math.round(bmp.height * k);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const type = ext === "jpg" ? "image/jpeg" : "image/png";
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
  return out ? new Uint8Array(await out.arrayBuffer()) : bytes;
}

export function createAssets(project: string, desktop: boolean): Assets {
  return new Assets(desktop ? new ProjectAssets(project) : new BrowserAssets());
}
