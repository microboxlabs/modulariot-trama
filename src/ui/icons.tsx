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

export const SearchIcon = () => (
  <svg {...line}>
    <circle cx="6.8" cy="6.8" r="4.6" />
    <path d="m10.3 10.3 3.5 3.5" />
  </svg>
);

export const HomeIcon = () => (
  <svg {...line} width={18} height={18}>
    <path d="m1.5 7 6.5-5.5L14.5 7M3.2 5.6V14h3.2V9.5h3.2V14h3.2V5.6" />
  </svg>
);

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

export const NewsIcon = () => (
  <svg {...line}>
    <rect x="2.5" y="2" width="11" height="12" rx="1.6" />
    <path d="M5 5.2h6M5 8h6M5 10.8h3.6" />
  </svg>
);

export const DownloadIcon = () => (
  <svg {...line}>
    <path d="M8 2.2v8M4.8 7.2 8 10.4l3.2-3.2M2.8 13.6h10.4" />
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

export const GaugeIcon = () => (
  <svg {...line}>
    <path d="M2.6 11.5a5.6 5.6 0 1 1 10.8 0" />
    <path d="m8 9.6 2.6-3" />
  </svg>
);

export const ServerIcon = () => (
  <svg {...line}>
    <rect x="2.3" y="2.5" width="11.4" height="4.6" rx="1.3" />
    <rect x="2.3" y="8.9" width="11.4" height="4.6" rx="1.3" />
    <path d="M4.9 4.8h.01M4.9 11.2h.01" />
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

export const PlusIcon = () => (
  <svg {...line} width={18} height={18} strokeWidth={1.6}>
    <path d="M8 3v10M3 8h10" />
  </svg>
);

export const MoreIcon = () => (
  <svg {...line}>
    <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth={2.2} />
  </svg>
);

export const PinIcon = ({ filled = false }: { filled?: boolean }) => (
  <svg {...line}>
    <path d="m9.8 2 4.2 4.2-2.6 1.1-1.7 1.8-.2 2.4-1.2 1.2-5-5 1.2-1.2 2.4-.2 1.8-1.7L9.8 2ZM5.8 10.2 2 14" fill={filled ? "currentColor" : "none"} />
  </svg>
);

export const ListIcon = () => (
  <svg {...line}>
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
  </svg>
);

export const LeftIcon = () => (
  <svg {...line}>
    <path d="M13 8H3m4-4L3 8l4 4" />
  </svg>
);

export const ExportIcon = () => (
  <svg {...line}>
    <path d="M4 8H2.8v5h10.4V8H12M8 10V2m-3 3 3-3 3 3" />
  </svg>
);

export const TerminalIcon = () => (
  <svg {...line}>
    <rect x="1.7" y="2.6" width="12.6" height="10.8" rx="1.7" />
    <path d="m4.2 5.8 2 2.2-2 2.2M8.3 10h3.2" />
  </svg>
);

export const HistoryIcon = () => (
  <svg {...line}>
    <path d="M2 7a6 6 0 1 1 1.3 4.8M2 3.5V7h3.4M8 4.7V8l2.4 1.5" />
  </svg>
);

export const NoteIcon = () => (
  <svg {...line}>
    <path d="M11 2.2H3.5v11.6h9V4.7L11 2.2ZM6 6.2h3.8m-3.8 3h3.8" />
  </svg>
);

export const AttachmentIcon = () => (
  <svg {...line}>
    <path d="m6.2 8.8 4.1-4.2a1.7 1.7 0 0 1 2.4 2.4l-5.2 5.3a3 3 0 0 1-4.3-4.3l5.2-5.3" />
  </svg>
);

export const StarIcon = ({ filled = false }: { filled?: boolean }) => (
  <svg {...line} fill={filled ? "currentColor" : "none"}>
    <path d="m8 1.8 1.9 3.9 4.3.6-3.1 3  .7 4.2L8 11.5l-3.8 2 .7-4.2-3.1-3 4.3-.6L8 1.8Z" />
  </svg>
);

export const ArchiveIcon = () => (
  <svg {...line}>
    <rect x="1.6" y="2.4" width="12.8" height="3.3" rx=".8" />
    <path d="M3 5.7v6.5c0 .8.5 1.4 1.3 1.4h7.4c.8 0 1.3-.6 1.3-1.4V5.7M6.2 8.6h3.6" />
  </svg>
);

export const RestoreIcon = () => (
  <svg {...line}>
    <path d="M3 6a5.2 5.2 0 1 1 0 4M2.2 2.5v4.2h4.2" />
  </svg>
);

export const MicIcon = () => (
  <svg {...line} width={18} height={18} strokeWidth={1.5}>
    <rect x="5.6" y="1.8" width="4.8" height="8" rx="2.4" />
    <path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v2" />
  </svg>
);

export const ArrowUpIcon = () => (
  <svg {...line} width={18} height={18} strokeWidth={1.9}>
    <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
  </svg>
);

export const StopIcon = () => (
  <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true">
    <rect x="2.5" y="2.5" width="9" height="9" rx="2" fill="currentColor" />
  </svg>
);

export const FolderIcon = ({ open = false }: { open?: boolean }) => (
  <svg {...line} width={14} height={14}>
    {open ? (
      <path d="M2 12V4.7c0-.8.6-1.4 1.4-1.4h2.7l1.4 1.5h4.6c.8 0 1.4.6 1.4 1.4v.5M2.2 11.7l1.4-4c.2-.6.7-1 1.3-1h8.6c.6 0 1 .5.8 1.1l-1.4 4.1c-.2.6-.7 1-1.3 1H3c-.6 0-1-.6-.8-1.2Z" />
    ) : (
      <path d="M2 4.6c0-.8.6-1.4 1.4-1.4h2.7l1.4 1.5h5.1c.8 0 1.4.6 1.4 1.4v5.5c0 .8-.6 1.4-1.4 1.4H3.4c-.8 0-1.4-.6-1.4-1.4z" />
    )}
  </svg>
);

export const CaretIcon = () => (
  <svg {...line} width={10} height={10} strokeWidth={1.6}>
    <path d="m4 6 4 4 4-4" />
  </svg>
);

export const EyeIcon = () => (
  <svg {...line}>
    <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
    <circle cx="8" cy="8" r="2" />
  </svg>
);

export const PencilIcon = () => (
  <svg {...line}>
    <path d="m10.5 2.8 2.7 2.7L6 12.7l-3.4.7.7-3.4z" />
  </svg>
);

export const ExpandIcon = () => (
  <svg {...line}>
    <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
  </svg>
);

export const ShrinkIcon = () => (
  <svg {...line}>
    <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" />
  </svg>
);

export const PaletteIcon = () => (
  <svg {...line}>
    <path d="M8 2.5a5.5 5.5 0 1 0 0 11c.9 0 1.3-.6 1.3-1.2 0-.9-.7-1.1-.7-1.9 0-.6.5-1.1 1.2-1.1h1.4a2.3 2.3 0 0 0 2.3-2.3C13.5 4.5 11 2.5 8 2.5Z" />
    <path d="M5.3 7.8h.01M7 5.3h.01M9.800 5.500h.01" />
  </svg>
);

export const ShareIcon = () => (
  <svg {...line}>
    <path d="M8 10V2.5M5 5.2 8 2.3l3 2.9M3.5 8.5v4.5h9V8.5" />
  </svg>
);

export const LinkIcon = () => (
  <svg {...line}>
    <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.8-.8" />
  </svg>
);

export const LockIcon = () => (
  <svg {...line}>
    <path d="M4.5 7V5.2a3.5 3.5 0 0 1 7 0V7M3.5 7h9v6.5h-9z" />
  </svg>
);

export const BuildingIcon = () => (
  <svg {...line}>
    <path d="M3 13.5V3h6.5v10.5M9.5 6.5h3.5v7M1.8 13.5h12.4M5.2 5.5h2M5.2 8h2M5.2 10.5h2" />
  </svg>
);

export const GlobeIcon = () => (
  <svg {...line}>
    <circle cx="8" cy="8" r="5.8" />
    <path d="M2.2 8h11.6M8 2.2c1.7 1.7 2.4 3.7 2.4 5.8S9.7 12.1 8 13.8M8 2.2C6.3 3.9 5.6 5.9 5.6 8s.7 4.1 2.4 5.8" />
  </svg>
);

export const CopyLinkIcon = () => (
  <svg {...line}>
    <path d="M5.5 5.5h7v7h-7zM3.5 10.5v-7h7" />
  </svg>
);

export const TeamIcon = () => (
  <svg {...line}>
    <circle cx="6" cy="5.5" r="2.2" />
    <path d="M1.8 13c.4-2.3 2.1-3.6 4.2-3.6s3.8 1.3 4.2 3.6" />
    <circle cx="11.2" cy="6.2" r="1.7" />
    <path d="M11 9.6c1.7.1 2.9 1.2 3.2 3" />
  </svg>
);

export const FileIcon = () => (
  <svg {...line}>
    <path d="M4 1.8h5.2L12.5 5v9.2H4zM9 1.8V5h3.5" />
  </svg>
);

export const ImageIcon = () => (
  <svg {...line}>
    <path d="M2.2 3h11.6v10H2.2z" />
    <circle cx="5.6" cy="6.2" r="1.2" />
    <path d="m2.5 11.5 3.3-3 2.4 2.2 2-1.7 3.4 2.8" />
  </svg>
);
