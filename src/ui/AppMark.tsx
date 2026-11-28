import type { AppId } from "../ai/apps";

const MARKS: Record<AppId, { letter: string; bg: string; fg: string }> = {
  "claude-desktop": { letter: "C", bg: "#f3e7dc", fg: "#b85c38" },
  "claude-code": { letter: ">_", bg: "#f3e7dc", fg: "#b85c38" },
  codex: { letter: "Cx", bg: "#e9ecef", fg: "#1f2328" },
  gemini: { letter: "G", bg: "#e6eefb", fg: "#3367d6" },
  cursor: { letter: "Cu", bg: "#ececec", fg: "#222" },
};

/** Neutral monogram for an AI app; Trama does not ship other products' logos. */
export function AppMark({ id, size = 34 }: { id: AppId; size?: number }) {
  const m = MARKS[id];
  return (
    <span
      className="app-mark"
      aria-hidden="true"
      style={{ width: size, height: size, background: m.bg, color: m.fg, fontSize: size * (m.letter.length > 1 ? 0.36 : 0.46) }}
    >
      {m.letter}
    </span>
  );
}
