import { flattenExtensions, getSchema } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import { describe, expect, it } from "vitest";
import { parseNote } from "../../board/note/markdown";
import { noteExtensions } from "./extensions";

const extensions = flattenExtensions(noteExtensions({ resolve: () => null, onLoad: () => () => {} }));
getSchema(extensions);
const manager = new MarkdownManager({ extensions, markedOptions: { gfm: true, breaks: true }, indentation: { style: "space", size: 2 } });
const roundTrip = (md: string) => manager.serialize(manager.parse(md));

describe("note editor markdown", () => {
  it.each([
    "# Título\n\nTexto con **negrita**, *cursiva*, ~~tachado~~ y `código`.",
    "- uno\n- dos\n\n1. primero\n2. segundo",
    "- [ ] pendiente\n- [x] hecha",
    "> una cita",
    "```\nselect 1\n```",
    "[sitio](https://example.com)",
    "Texto [rojo]{.red} y [marcado]{.bg-yellow} y [ambos]{.blue .bg-gray}",
    "![plano](asset:0123456789abcdef0123456789abcdef.png)",
    "| a | b |\n| --- | --- |\n| 1 | 2 |",
  ])("keeps %j through the editor", (md) => {
    const once = roundTrip(md);
    expect(roundTrip(once)).toBe(once);
    expect(JSON.stringify(parseNote(once))).toBe(JSON.stringify(parseNote(md)));
  });

  it("reads colour spans as one mark with both attributes", () => {
    const doc = manager.parse("[x]{.red .bg-yellow}");
    expect(JSON.stringify(doc)).toContain('"type":"noteColor","attrs":{"color":"red","bg":"yellow"}');
  });

  it("keeps a plain-text note's lines", () => {
    const md = roundTrip("Primera\nSegunda");
    expect(parseNote(md)).toEqual(parseNote("Primera\nSegunda"));
  });
});
