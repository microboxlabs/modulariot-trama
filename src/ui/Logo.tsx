import { useId } from "react";
import {
  LYNX_BEAK_LINE,
  LYNX_EYE_X,
  LYNX_IRIS_R,
  LYNX_PUPIL_R,
  LYNX_SOLID,
  WORDMARK_IOT,
  WORDMARK_MODULAR,
  WORDMARK_VIEWBOX,
} from "../brand";

// Depth-1 rendering of design/icon/trama-icon.svg (design/icon/trama-mark-d1.svg):
// the full mesh turns to noise below ~32 px.
export const MESH_NECKS = [
  "M362.73 125.93 A34.57 34.57 0 0 1 339.99 155.12 L356.88 172.01 A34.57 34.57 0 0 1 386.07 149.27 Z",
  "M396.43 110.62 A34.57 34.57 0 0 1 382.52 76.32 L359.45 82.51 A34.57 34.57 0 0 1 364.55 119.16 Z",
  "M392.84 147.45 A34.57 34.57 0 0 1 429.49 152.55 L435.68 129.48 A34.57 34.57 0 0 1 401.38 115.57 Z",
];
export const MESH_LEAVES: [number, number][] = [
  [344.45, 167.55],
  [369.52, 73.97],
  [438.03, 142.48],
];
const LYNX_GAZE = { iris: -7, pupil: -11.33 };

export function TramaMark({ size = 24 }: { size?: number }) {
  const clip = useId();
  return (
    <svg className="trama-mark" width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <rect width="512" height="512" rx="115.2" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width="512" height="512" fill="var(--markTile)" />
        <g fill="var(--markInk)" opacity="0.17">
          {MESH_NECKS.map((d) => (
            <path key={d} d={d} />
          ))}
          <circle cx="384" cy="128" r="21.37" />
          {MESH_LEAVES.map(([cx, cy]) => (
            <circle key={cx} cx={cx} cy={cy} r="13.21" />
          ))}
        </g>
        <circle cx="384" cy="128" r="21.37" fill="var(--accent)" />
        <g transform="translate(160.3 351.7) rotate(45) scale(1.88562)">
          <path d={LYNX_SOLID} fill="var(--markInk)" />
          {[-LYNX_EYE_X, LYNX_EYE_X].map((cx) => (
            <g key={cx}>
              <circle cx={cx} cy={LYNX_GAZE.iris} r={LYNX_IRIS_R} fill="var(--accent)" />
              <circle cx={cx} cy={LYNX_GAZE.pupil} r={LYNX_PUPIL_R} fill="var(--markInk)" />
            </g>
          ))}
          <path d={LYNX_BEAK_LINE} fill="var(--markInk)" />
        </g>
      </g>
    </svg>
  );
}

export function LynxWordmark({ height = 14 }: { height?: number }) {
  return (
    <svg height={height} viewBox={WORDMARK_VIEWBOX} role="img" aria-label="ModularIoT">
      <path d={WORDMARK_MODULAR} fill="var(--markInk)" />
      <path d={WORDMARK_IOT} fill="var(--accent)" />
    </svg>
  );
}
