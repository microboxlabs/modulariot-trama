const line = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export const SparkIcon = () => (
  <svg {...line}>
    <path d="M8 2.5 9.3 6.7 13.5 8l-4.2 1.3L8 13.5 6.7 9.3 2.5 8l4.2-1.3z" />
  </svg>
);

export const GearIcon = () => (
  <svg {...line}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6" />
  </svg>
);

export const KeyboardIcon = () => (
  <svg {...line}>
    <rect x="1.8" y="4" width="12.4" height="8" rx="1.8" />
    <path d="M4.5 6.6h.01M7 6.6h.01M9.5 6.6h.01M12 6.6h.01M5 9.4h6" />
  </svg>
);

export const SignOutIcon = () => (
  <svg {...line}>
    <path d="M6.5 13.5H3.8a1.3 1.3 0 0 1-1.3-1.3V3.8a1.3 1.3 0 0 1 1.3-1.3h2.7M10.5 11 13.5 8l-3-3M13.5 8H6" />
  </svg>
);

export const UserIcon = () => (
  <svg {...line}>
    <circle cx="8" cy="5.6" r="2.6" />
    <path d="M3 13.6c.7-2.4 2.6-3.6 5-3.6s4.3 1.2 5 3.6" />
  </svg>
);

export const InfoIcon = () => (
  <svg {...line}>
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.3v3.6M8 5h.01" />
  </svg>
);

export const ChevronIcon = () => (
  <svg {...line} width={12} height={12}>
    <path d="m5 10 3-3 3 3" />
  </svg>
);

export const CloseIcon = () => (
  <svg {...line}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
);

export const ContrastIcon = () => (
  <svg {...line}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M8 2.2v11.6a5.8 5.8 0 0 0 0-11.6z" fill="currentColor" stroke="none" />
  </svg>
);
