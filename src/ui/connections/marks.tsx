import type { ConnectionStatus, CredentialKind, Origin } from "../../dashboard/server";
import { KIND_LOGO, LOGOS, type Logo } from "../../connections/logos";
import type { TypeId } from "../../connections/registry";

// The SVG strings are bundled files cleaned by design/logos/sanitize.py, never fetched.
const art = (svg: string, className: string) => <span className={className} dangerouslySetInnerHTML={{ __html: svg }} />;

function Mark({ logo, size, dim }: { logo: Logo; size: number; dim?: boolean }) {
  const inner = Math.round(size * 0.86 * logo.scale);
  return (
    <span className={dim ? "svc-mark dim" : "svc-mark"} aria-hidden="true" style={{ width: size, height: size, ["--logo" as string]: `${inner}px` }}>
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

export function ServiceMark({ type, size = 28, dim }: { type: TypeId; size?: number; dim?: boolean }) {
  return <Mark logo={LOGOS[type]} size={size} dim={dim} />;
}

const line = (d: string) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);

const KIND_ICON: Partial<Record<CredentialKind, () => React.JSX.Element>> = {
  NONE: () => line("M4 4l8 8M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z"),
  USERNAME_PASSWORD: () => line("M6 7.2a2.4 2.4 0 1 0 0-4.8a2.4 2.4 0 0 0 0 4.8zM1.8 13.6c.5-2.4 2.2-3.8 4.2-3.8c1 0 1.9.3 2.6.9M10.5 10.6h3.7M12.3 10.6v2.4M13.6 10.6v1.6M9.8 9.2a1.4 1.4 0 1 1 0 2.8"),
  BEARER: () => line("M2.5 5.5h11v5h-11zM5 8h.01M8 8h3"),
  CUSTOM_HEADER: () => line("M5.5 3.5L3 8l2.5 4.5M10.5 3.5L13 8l-2.5 4.5M7 10.5l2-5"),
  API_KEY_HEADER: () => line("M5.5 10.5a3 3 0 1 1 2.6-4.5H14v2.2h-1.6v1.6h-1.8V8.2H8.1a3 3 0 0 1-2.6 2.3zM4.6 7.5h.01"),
  API_KEY_QUERY: () => line("M2.5 8h3M10.5 8h3M7 5.5l-1.5 5M10 5.5l-1.5 5M2.5 4.5v7"),
  BASIC: () => line("M4 7V5.2a4 4 0 0 1 8 0V7M3 7h10v6.5H3zM8 9.6v1.6"),
  SSH_KEY: () => line("M2 3h12v10H2zM4.5 6.5L6.5 8.2L4.5 9.9M8 10h3"),
};

export function KindMark({ kind, size = 22 }: { kind: CredentialKind; size?: number }) {
  const logo = KIND_LOGO[kind];
  if (logo) return <Mark logo={logo} size={size} />;
  const Icon = KIND_ICON[kind] ?? KIND_ICON.BEARER!;
  return (
    <span className="kind-icon" aria-hidden="true" style={{ width: size, height: size }}>
      <Icon />
    </span>
  );
}

export type StatusTone = ConnectionStatus | "testing";

/** A dot that pulses while testing, draws a check on success and shakes on failure. */
export function StatusIcon({ status, label, flash }: { status: StatusTone; label?: string; flash?: "ok" | "bad" | null }) {
  const cls = `status-icon s-${status}${flash ? ` flash-${flash}` : ""}`;
  return (
    <span className={cls} role="img" aria-label={label}>
      {status === "active" || flash === "ok" ? (
        <svg viewBox="0 0 12 12" aria-hidden>
          <path d="M3 6.3l2 2l4-4.4" pathLength={1} />
        </svg>
      ) : status === "failing" || flash === "bad" ? (
        <svg viewBox="0 0 12 12" aria-hidden>
          <path d="M4 4l4 4M8 4l-4 4" pathLength={1} />
        </svg>
      ) : status === "missing_credential" ? (
        <svg viewBox="0 0 12 12" aria-hidden>
          <path d="M6 3.2v3.4M6 8.6h.01" pathLength={1} />
        </svg>
      ) : null}
    </span>
  );
}

export function OriginBadge({ origin }: { origin: Origin }) {
  const local = origin === "local";
  return (
    <span className={`origin-badge ${origin}`} title={local ? "Guardada en este equipo" : "Guardada en un servidor remoto"}>
      {local
        ? line("M3 4h10v6.5H3zM1.5 12.5h13")
        : line("M4.5 12.5h7a2.8 2.8 0 0 0 .4-5.6a3.8 3.8 0 0 0-7.3-.8A2.9 2.9 0 0 0 4.5 12.5z")}
      {local ? "Local" : "Remota"}
    </span>
  );
}

export const PlugIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 1.8v3M10 1.8v3M4.2 4.8h7.6v2.6a3.8 3.8 0 0 1-7.6 0zM8 11.2v3" />
  </svg>
);

export const SearchIcon = () => line("M7 12a5 5 0 1 0 0-10a5 5 0 0 0 0 10zM14 14l-3.4-3.4");
export const BackIcon = () => line("M10 3.5L5.5 8L10 12.5");
export const CopyIcon = () => line("M5.5 5.5h7v7h-7zM3.5 10.5v-7h7");
