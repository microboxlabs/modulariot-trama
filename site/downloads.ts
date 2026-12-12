// Which installer of a published version each system gets, from the file names in its SHA256SUMS.txt.

export type System = "macos" | "windows" | "linux";
export type Platform = System | "other";

export interface Kind {
  system: System;
  suffix: string;
  label: string;
  /** Server path that redirects to this kind of file of the current version. */
  alias: string;
}

export const KINDS: Kind[] = [
  { system: "macos", suffix: ".dmg", label: "macOS (.dmg)", alias: "/downloads/Trama-latest.dmg" },
  { system: "windows", suffix: "-setup.exe", label: "Windows (.exe)", alias: "/downloads/Trama-latest-setup.exe" },
  { system: "windows", suffix: ".msi", label: "Windows (.msi, para equipos administrados)", alias: "/downloads/Trama-latest.msi" },
  { system: "linux", suffix: ".AppImage", label: "Linux (AppImage)", alias: "/downloads/Trama-latest.AppImage" },
  { system: "linux", suffix: ".deb", label: "Linux (.deb, Ubuntu y Debian)", alias: "/downloads/Trama-latest.deb" },
  { system: "linux", suffix: ".rpm", label: "Linux (.rpm, Fedora y openSUSE)", alias: "/downloads/Trama-latest.rpm" },
];

/** The alias of each system's main installer, in the order of KINDS. */
export const MAIN_ALIASES = KINDS.filter((kind, i) => KINDS.findIndex((k) => k.system === kind.system) === i).map((kind) => kind.alias);

export const SYSTEM_NAME: Record<System, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };

export interface Installer extends Kind {
  name: string;
}

/** The installers among a version's files, in the order of KINDS. */
export function installersOf(names: string[]): Installer[] {
  return KINDS.flatMap((kind) => {
    const name = names.find((n) => n.endsWith(kind.suffix));
    return name ? [{ ...kind, name }] : [];
  });
}

export function platformOf(agent: string): Platform {
  if (/Android|iPhone|iPad/.test(agent)) return "other";
  if (agent.includes("Mac")) return "macos";
  if (agent.includes("Win")) return "windows";
  return /Linux|X11/.test(agent) ? "linux" : "other";
}

export interface Offer {
  /** The installers of the visitor's system, the first one as the main button. */
  mine: Installer[];
  others: Installer[];
}

/** The visitor's installers first; a system without installers in this version gets none. */
export function offerFor(platform: Platform, installers: Installer[]): Offer {
  const mine = installers.filter((i) => i.system === platform);
  return { mine, others: installers.filter((i) => i.system !== platform) };
}

/** The command that prints a file's SHA-256 on each system. */
export function checkCommand(platform: Platform, name: string): string {
  if (platform === "windows") return `certutil -hashfile %USERPROFILE%\\Downloads\\${name} SHA256`;
  if (platform === "linux") return `sha256sum ~/Downloads/${name}`;
  return `shasum -a 256 ~/Downloads/${name}`;
}

/** Release notes for the download page: without the date line, which the page shows, and without the issue list. */
export function publicNotes(markdown: string): string {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n").filter((l) => !l.startsWith("### Fecha:"));
  const from = lines.findIndex((l) => l.trim() === "## Referencias");
  if (from < 0) return lines.join("\n").trim();
  const next = lines.findIndex((l, i) => i > from && l.startsWith("## "));
  return [...lines.slice(0, from), ...(next < 0 ? [] : lines.slice(next))].join("\n").trim();
}
