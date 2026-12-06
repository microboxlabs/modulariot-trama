// What a story document embeds: its two typefaces and the board's views drawn as SVG.
import serif from "@fontsource-variable/alegreya/files/alegreya-latin-wght-normal.woff2?url";
import serifItalic from "@fontsource-variable/alegreya/files/alegreya-latin-wght-italic.woff2?url";
import serifExt from "@fontsource-variable/alegreya/files/alegreya-latin-ext-wght-normal.woff2?url";
import sans from "@fontsource/alegreya-sans/files/alegreya-sans-latin-400-normal.woff2?url";
import sansItalic from "@fontsource/alegreya-sans/files/alegreya-sans-latin-400-italic.woff2?url";
import sansMedium from "@fontsource/alegreya-sans/files/alegreya-sans-latin-500-normal.woff2?url";
import sansBold from "@fontsource/alegreya-sans/files/alegreya-sans-latin-700-normal.woff2?url";
import sansExt from "@fontsource/alegreya-sans/files/alegreya-sans-latin-ext-400-normal.woff2?url";
import { woff2DataUrl } from "../export/fonts";
import { pictureFontCss, pictureSvgPart, renderBoard, type BoardSource } from "../export/render";
import { inOrder } from "../export/sequence";
import type { Figure, Story } from "./story";

/** The site's faces (Alegreya and Alegreya Sans, SIL Open Font License) under names of their own. */
export const SERIF = "Trama Story Serif";
export const SANS = "Trama Story Sans";

const LATIN = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const LATIN_EXT = "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+1E00-1E9F,U+20A0-20AB,U+20AD-20C0,U+2C60-2C7F,U+A720-A7FF";

const FACES: { family: string; url: string; weight: string; italic?: boolean; ext?: boolean }[] = [
  { family: SERIF, url: serif, weight: "400 900" },
  { family: SERIF, url: serifItalic, weight: "400 900", italic: true },
  { family: SERIF, url: serifExt, weight: "400 900", ext: true },
  { family: SANS, url: sans, weight: "400" },
  { family: SANS, url: sansItalic, weight: "400", italic: true },
  { family: SANS, url: sansMedium, weight: "500" },
  { family: SANS, url: sansBold, weight: "700" },
  { family: SANS, url: sansExt, weight: "400", ext: true },
];

const needsExt = (text: string) => [...text].some((c) => {
  const cp = c.codePointAt(0)!;
  return cp > 0xff && !(cp >= 0x2000 && cp <= 0x206f) && cp !== 0x20ac;
});

/** `@font-face` rules with the files inlined; the extended Latin files only when `text` needs them. */
export async function storyFontCss(text: string): Promise<string> {
  const ext = needsExt(text);
  const rules = await Promise.all(
    FACES.filter((f) => !f.ext || ext).map(
      async (f) => `@font-face{font-family:"${f.family}";font-style:${f.italic ? "italic" : "normal"};font-weight:${f.weight};font-display:block;unicode-range:${f.ext ? LATIN_EXT : LATIN};src:url(${await woff2DataUrl(f.url)}) format("woff2")}`,
    ),
  );
  return rules.join("");
}

export interface StoryPicture {
  svg: string;
  width: number;
  height: number;
}

/** The figures of a story drawn, the faces their text uses, and what could not be drawn. */
export interface StoryAssets {
  pictures: Map<string, StoryPicture>;
  /** `@font-face` rules for the story text and the figures. */
  fontCss: string;
  problems: string[];
}

export const figureKey = (f: Figure) => JSON.stringify(f.nodes);

const storyText = (s: Story) => JSON.stringify(s);

/** Draws every figure of `story` from `src` in the day palette, and gathers the fonts the document needs. */
export async function storyAssets(story: Story, src: BoardSource): Promise<StoryAssets> {
  const pictures = new Map<string, StoryPicture>();
  const problems = new Set<string>();
  const fonts = new Map<string, Set<string>>();
  const figures = story.sections.flatMap((s) => s.figures ?? []);
  let n = 0;
  await inOrder(figures, async (f) => {
    const key = figureKey(f);
    if (pictures.has(key)) return;
    const ids = f.nodes.filter((id) => src.doc.nodes[id]);
    if (!ids.length) {
      problems.add("Una figura nombra nodos que la pizarra no tiene; quedó fuera.");
      return;
    }
    try {
      const picture = await renderBoard(src, { nodes: ids, margin: 14, day: true, transparent: true });
      picture.problems.forEach((p) => problems.add(p));
      const part = await pictureSvgPart(picture, `f${++n}-`);
      for (const [font, chars] of part.fonts) {
        const all = fonts.get(font) ?? new Set<string>();
        chars.forEach((c) => all.add(c));
        fonts.set(font, all);
      }
      pictures.set(key, { svg: part.svg, width: picture.width, height: picture.height });
    } catch (e) {
      problems.add(e instanceof Error ? e.message : String(e));
    }
  });
  const [own, drawn] = await Promise.all([storyFontCss(storyText(story)), pictureFontCss(fonts)]);
  return { pictures, fontCss: own + drawn, problems: [...problems] };
}
