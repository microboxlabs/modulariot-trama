import type { AppId } from "../ai/apps";
import { LOGOS } from "../ai/logos";

interface Props {
  id: AppId;
  size?: number;
  /** Not installed: shown dimmed. */
  dim?: boolean;
}

// The SVG strings are bundled files cleaned by design/logos/sanitize.py, never fetched.
const art = (svg: string, className: string) => <span className={className} dangerouslySetInnerHTML={{ __html: svg }} />;

/** An AI app's mark drawn on the surface it sits on, in a shared centred box. */
export function AppMark({ id, size = 34, dim = false }: Props) {
  const logo = LOGOS[id];
  const inner = Math.round(size * 0.78 * logo.scale);
  return (
    <span className={dim ? "app-mark dim" : "app-mark"} aria-hidden="true" style={{ width: size, height: size, ["--logo" as string]: `${inner}px` }}>
      {logo.day === logo.night ? (
        art(logo.day, "logo-art")
      ) : (
        <>
          {art(logo.day, "logo-art logo-day")}
          {art(logo.night, "logo-art logo-night")}
        </>
      )}
    </span>
  );
}
