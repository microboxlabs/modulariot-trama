import type { AppId } from "../ai/apps";
import { LOGOS } from "../ai/logos";

interface Props {
  id: AppId;
  size?: number;
  /** Not installed: shown dimmed. */
  dim?: boolean;
}

/** An AI app's single-colour mark in a neutral tile; both follow the theme. */
export function AppMark({ id, size = 34, dim = false }: Props) {
  const logo = LOGOS[id];
  const inner = Math.round(size * 0.56);
  return (
    <span className={dim ? "app-mark dim" : "app-mark"} aria-hidden="true" style={{ width: size, height: size, borderRadius: size * 0.28 }}>
      <svg width={inner} height={inner} viewBox={logo.viewBox}>
        <path d={logo.path} fill="currentColor" fillRule="evenodd" />
      </svg>
    </span>
  );
}
