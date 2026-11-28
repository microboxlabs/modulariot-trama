import {
  LYNX_BEAK_LINE,
  LYNX_EYE_X,
  LYNX_IRIS_R,
  LYNX_PUPIL_R,
  LYNX_SOLID,
  LYNX_VIEWBOX,
  WORDMARK_IOT,
  WORDMARK_MODULAR,
  WORDMARK_VIEWBOX,
} from "../brand";

export function LynxMark({ size = 22 }: { size?: number }) {
  return (
    <svg className="lynx" width={size} height={size} viewBox={LYNX_VIEWBOX} aria-hidden="true">
      <path d={LYNX_SOLID} fill="var(--brandInk)" fillRule="nonzero" />
      <circle cx={-LYNX_EYE_X} cy={0} r={LYNX_IRIS_R} fill="var(--accent)" />
      <circle cx={LYNX_EYE_X} cy={0} r={LYNX_IRIS_R} fill="var(--accent)" />
      <circle cx={-LYNX_EYE_X} cy={0} r={LYNX_PUPIL_R} fill="var(--brandInk)" />
      <circle cx={LYNX_EYE_X} cy={0} r={LYNX_PUPIL_R} fill="var(--brandInk)" />
      <path d={LYNX_BEAK_LINE} fill="var(--brandInk)" />
    </svg>
  );
}

export function LynxWordmark({ height = 14 }: { height?: number }) {
  return (
    <svg height={height} viewBox={WORDMARK_VIEWBOX} role="img" aria-label="ModularIoT">
      <path d={WORDMARK_MODULAR} fill="var(--brandInk)" />
      <path d={WORDMARK_IOT} fill="var(--accent)" />
    </svg>
  );
}
