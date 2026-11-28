import type { AppId } from "../ai/apps";

export interface SavedAttachment {
  /** Path relative to the project root, forward slashes. */
  path: string;
  image: boolean;
}

/** Whether an app can receive attachments, and why not. */
export function attachSupport(app: AppId | null): { ok: true } | { ok: false; reason: string } {
  if (app === "claude-desktop") return { ok: false, reason: "Claude Desktop recibe el mensaje por un enlace, sin archivos." };
  if (app === "cursor") return { ok: false, reason: "A Cursor le paso el mensaje copiado; adjunta los archivos allí." };
  return { ok: true };
}

const quoteRel = (p: string) => (/\s/.test(p) ? p.replace(/ /g, "\\ ") : p);

/**
 * The prompt with attachments referenced the way each CLI documents: `@path` mentions for files,
 * and for Claude Code images by path in the text. Codex and Copilot also take images on their
 * initial-prompt flag, returned in `startImages`.
 */
export function withAttachments(app: AppId, prompt: string, files: SavedAttachment[], starting: boolean): { prompt: string; startImages: string[] } {
  if (!files.length) return { prompt, startImages: [] };
  const lines: string[] = [];
  const startImages: string[] = [];
  for (const f of files) {
    const rel = `./${f.path}`;
    if (f.image && starting && (app === "codex" || app === "copilot")) {
      startImages.push(f.path);
      lines.push(`- imagen adjunta: ${rel}`);
    } else if (f.image) {
      lines.push(`- imagen: ${rel}`);
    } else {
      lines.push(`- archivo: @${quoteRel(f.path)}`);
    }
  }
  return {
    prompt: `${prompt}\n\nAdjuntos (en la carpeta del proyecto):\n${lines.join("\n")}`,
    startImages,
  };
}
