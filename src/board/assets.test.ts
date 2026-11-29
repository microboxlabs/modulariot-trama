import { describe, expect, it } from "vitest";
import { boardAssets, sniff } from "./assets";
import { emptyBoard, noteNode } from "./document";

const bytes = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));

describe("board images", () => {
  it("sniffs the types notes show and nothing else", () => {
    expect(sniff(bytes("\x89PNG\r\n\x1a\n...."))).toBe("png");
    expect(sniff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpg");
    expect(sniff(bytes("GIF89a.."))).toBe("gif");
    expect(sniff(bytes("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(sniff(bytes('  <?xml version="1.0"?><svg/>'))).toBe("svg");
    expect(sniff(bytes("<html><script>"))).toBeNull();
  });

  it("lists the images the board's notes point at", () => {
    const doc = emptyBoard();
    const a = { ...noteNode(0, 0, 1), id: "n_a", spec: { text: "![x](asset:0123456789abcdef0123456789abcdef.png)" } };
    const b = { ...noteNode(0, 0, 2), id: "n_b", spec: { text: "![y](https://example.com/y.png) sin imagen local" } };
    doc.nodes = { n_a: a, n_b: b };
    expect(boardAssets(doc)).toEqual(["0123456789abcdef0123456789abcdef.png"]);
  });
});
