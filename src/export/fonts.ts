// The typefaces exports draw and embed, so a PNG or SVG reads the same on any computer.
import { FAMILY } from "../board/note/style";
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import interLatinExt from "@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url";
import interLatinItalic from "@fontsource-variable/inter/files/inter-latin-wght-italic.woff2?url";
import interLatinExtItalic from "@fontsource-variable/inter/files/inter-latin-ext-wght-italic.woff2?url";
import serifLatin from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-wght-normal.woff2?url";
import serifLatinExt from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-ext-wght-normal.woff2?url";
import serifLatinItalic from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-wght-italic.woff2?url";
import serifLatinExtItalic from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-ext-wght-italic.woff2?url";
import monoLatin from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url";
import monoLatinExt from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-ext-wght-normal.woff2?url";
import monoLatinItalic from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-italic.woff2?url";
import monoLatinExtItalic from "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-ext-wght-italic.woff2?url";

export type Face = "sans" | "serif" | "mono";
type Subset = "latin" | "latin-ext";

export const EXPORT_FAMILY: Record<Face, string> = { sans: "Trama Export Sans", serif: "Trama Export Serif", mono: "Trama Export Mono" };
const GENERIC: Record<Face, string> = { sans: "sans-serif", serif: "serif", mono: "monospace" };

const RANGE: Record<Subset, string> = {
  latin: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext": "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
};

interface File {
  face: Face;
  italic: boolean;
  subset: Subset;
  url: string;
}

const FILES: File[] = [
  { face: "sans", italic: false, subset: "latin", url: interLatin },
  { face: "sans", italic: false, subset: "latin-ext", url: interLatinExt },
  { face: "sans", italic: true, subset: "latin", url: interLatinItalic },
  { face: "sans", italic: true, subset: "latin-ext", url: interLatinExtItalic },
  { face: "serif", italic: false, subset: "latin", url: serifLatin },
  { face: "serif", italic: false, subset: "latin-ext", url: serifLatinExt },
  { face: "serif", italic: true, subset: "latin", url: serifLatinItalic },
  { face: "serif", italic: true, subset: "latin-ext", url: serifLatinExtItalic },
  { face: "mono", italic: false, subset: "latin", url: monoLatin },
  { face: "mono", italic: false, subset: "latin-ext", url: monoLatinExt },
  { face: "mono", italic: true, subset: "latin", url: monoLatinItalic },
  { face: "mono", italic: true, subset: "latin-ext", url: monoLatinExtItalic },
];

/** The export face for a family list the drawing code set: the note's serif and mono lists, else sans. */
export function faceOf(family: string): Face {
  const f = family.trim();
  if (f === FAMILY.mono || /\bmonospace\b/.test(f)) return "mono";
  if (f === FAMILY.serif || /(^|,)\s*serif\s*$/.test(f)) return "serif";
  return "sans";
}

/** The family list SVG text and canvas text name for `family`. */
export const exportFamily = (family: string) => {
  const face = faceOf(family);
  return `"${EXPORT_FAMILY[face]}", ${GENERIC[face]}`;
};

/** `font` with its family list replaced by the export face. */
export function exportFont(font: string): string {
  const size = /\d(?:\.\d+)?px(?:\/\S+)?\s+/.exec(font);
  if (!size) return font;
  const end = size.index + size[0].length;
  return end < font.length ? font.slice(0, end) + exportFamily(font.slice(end)) : font;
}

let loaded: Promise<void> | null = null;

/** Adds the export faces to the document under their own names, so the app's own text does not change. */
export function loadExportFonts(): Promise<void> {
  loaded ??= Promise.all(
    FILES.map(async (f) => {
      const face = new FontFace(EXPORT_FAMILY[f.face], `url(${f.url})`, { weight: "100 900", style: f.italic ? "italic" : "normal", unicodeRange: RANGE[f.subset] });
      document.fonts.add(await face.load());
    }),
  ).then(
    () => {},
    (e: unknown) => {
      loaded = null;
      throw e;
    },
  );
  return loaded;
}

const isLatin = (cp: number) => cp <= 0xff || (cp >= 0x2000 && cp <= 0x206f);

/** A WOFF2 file as a data URL. */
export async function woff2DataUrl(url: string): Promise<string> {
  const blob = await (await fetch(url)).blob();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve((r.result as string).replace(/^data:[^;,]*/, "data:font/woff2"));
    r.onerror = () => reject(r.error ?? new Error("No se pudo leer la fuente."));
    r.readAsDataURL(blob);
  });
}

/** `@font-face` rules with the font files inlined, for the faces and characters `used` (font string → characters). */
export async function embeddedFontCss(used: Map<string, Set<string>>, parse: (font: string) => { family: string; style: string }): Promise<string> {
  const want = new Set<File>();
  for (const [font, chars] of used) {
    const { family, style } = parse(font);
    const face = faceOf(family);
    const italic = style === "italic";
    const ext = [...chars].some((c) => !isLatin(c.codePointAt(0) ?? 0));
    for (const f of FILES) if (f.face === face && f.italic === italic && (f.subset === "latin" || ext)) want.add(f);
  }
  const rules = await Promise.all(
    [...want].map(
      async (f) =>
        `@font-face{font-family:"${EXPORT_FAMILY[f.face]}";font-style:${f.italic ? "italic" : "normal"};font-weight:100 900;unicode-range:${RANGE[f.subset]};src:url(${await woff2DataUrl(f.url)}) format("woff2")}`,
    ),
  );
  return rules.join("");
}
