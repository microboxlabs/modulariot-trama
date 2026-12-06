// A story: what an analyst found on a board, as ordered sections. Slides, a web page and a PDF report render it.
import { z } from "zod";

export const SECTION_KINDS = ["question", "finding", "figure", "text", "decisions", "limits", "next", "closing"] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

/** Board nodes drawn as one picture. */
export interface Figure {
  /** Ids of nodes on the story's board, usually one view. */
  nodes: string[];
  /** One line under the picture. */
  caption?: string;
}

/** Text fields take the Markdown that notes take. */
export interface Section {
  kind: SectionKind;
  heading: string;
  body?: string;
  figures?: Figure[];
  /** `finding` only: what supports it. */
  evidence?: string;
  /** `finding` only: what it does not allow to conclude. */
  limits?: string;
}

export interface Story {
  title: string;
  subtitle?: string;
  /** `YYYY-MM-DD`. */
  date?: string;
  author?: string;
  /** The question the analysis answers, one sentence. */
  question?: string;
  sections: Section[];
}

function isCalendarDay(iso: string): boolean {
  const [y, m, d] = iso.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
}

const figure = z.object({ nodes: z.array(z.string().min(1)).min(1), caption: z.string().optional() }).strict();
const section = z.object({
  kind: z.enum(SECTION_KINDS),
  heading: z.string(),
  body: z.string().optional(),
  figures: z.array(figure).optional(),
  evidence: z.string().optional(),
  limits: z.string().optional(),
}).strict();
export const storySchema = z.object({
  title: z.string().min(1),
  subtitle: z.string().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDay, "not a calendar date").optional(),
  author: z.string().optional(),
  question: z.string().optional(),
  sections: z.array(section),
}).strict();

/** A story from untrusted JSON, or the reason it is not one. */
export function parseStory(value: unknown): { story: Story } | { error: string } {
  const r = storySchema.safeParse(value);
  if (r.success) return { story: r.data };
  return { error: r.error.issues.map((i) => `${i.path.join(".") || "story"}: ${i.message}`).join("; ") };
}

/** The nodes every figure of `story` draws. */
export const storyNodes = (story: Story): string[] => [...new Set(story.sections.flatMap((s) => s.figures ?? []).flatMap((f) => f.nodes))];
