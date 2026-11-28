import { siClaude, siCursor, siGithubcopilot, siGooglegemini } from "simple-icons";
import { useEffect, useState } from "react";
import type { AppId } from "../ai/apps";
import { isDesktop } from "../storage/storage";

type Mark = { path: string; hex: string; title: string };

// simple-icons has no OpenAI mark: Codex CLI uses the installed ChatGPT app's icon, else a monogram.
const SET: Partial<Record<AppId, Mark>> = {
  "claude-desktop": siClaude,
  "claude-code": siClaude,
  gemini: siGooglegemini,
  cursor: siCursor,
  copilot: siGithubcopilot,
};

// Fallbacks for apps with no mark in simple-icons and no related app bundle installed.
const MONOGRAMS: Partial<Record<AppId, string>> = { codex: "Cx", grok: "Gk", antigravity: "Ag" };

const BUNDLED: AppId[] = ["claude-desktop", "cursor", "codex", "antigravity"];
const icons = new Map<AppId, Promise<string | null>>();

/** The installed app's own icon, read from its bundle by the shell; null when there is none. */
function bundleIcon(id: AppId): Promise<string | null> {
  if (!isDesktop() || !BUNDLED.includes(id)) return Promise.resolve(null);
  let p = icons.get(id);
  if (!p) {
    p = import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string | null>("ai_app_icon", { id }))
      .catch(() => null)
      .then((src) => {
        if (!src) icons.delete(id);
        return src;
      });
    icons.set(id, p);
  }
  return p;
}

interface Props {
  id: AppId;
  size?: number;
  /** Not installed: shown dimmed. */
  dim?: boolean;
}

/** An AI app's logo in a neutral rounded tile. */
export function AppMark({ id, size = 34, dim = false }: Props) {
  const [icon, setIcon] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    bundleIcon(id).then((src) => live && setIcon(src));
    return () => {
      live = false;
    };
  }, [id, dim]);

  const mark = SET[id];
  const inner = Math.round(size * (icon ? 0.86 : 0.54));
  return (
    <span className={dim ? "app-mark dim" : "app-mark"} aria-hidden="true" style={{ width: size, height: size, borderRadius: size * 0.28 }}>
      {icon ? (
        <img src={icon} width={inner} height={inner} alt="" draggable={false} />
      ) : mark ? (
        <svg width={inner} height={inner} viewBox="0 0 24 24" role="img">
          <path d={mark.path} fill={`#${mark.hex}`} />
        </svg>
      ) : (
        <span className="app-monogram" style={{ fontSize: size * 0.36 }}>
          {MONOGRAMS[id] ?? "·"}
        </span>
      )}
    </span>
  );
}
