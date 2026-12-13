import { describe, expect, it } from "vitest";
import { categorical, diverging, KeyColors, paletteOf, PALETTES, sequential, setProjectPalette, withPalette } from "./color";

const mar = PALETTES.find((p) => p.id === "mar")!;

describe("palettes", () => {
  it("takes the most specific level that names one: view, board, project, app", () => {
    expect(paletteOf(null, undefined).id).toBe("trama");
    setProjectPalette("bosque");
    expect(paletteOf(null, undefined).id).toBe("bosque");
    expect(paletteOf(undefined, "mar").id).toBe("mar");
    expect(paletteOf("viva", "mar").id).toBe("viva");
    expect(paletteOf("no-existe", "mar").id).toBe("mar");
    setProjectPalette(null);
  });

  it("gives its colours to series and scales only while it runs", () => {
    const [series, low, strong] = withPalette(mar, () => [categorical(1), diverging(-1), sequential(1)]);
    expect(series).toBe(mar.day[1]);
    expect(low).toBe("rgb(70, 131, 197)");
    expect(strong).not.toBe(sequential(1));
    expect(categorical(1)).toBe(PALETTES[0].day[1]);
  });

  it("restores the palette when the drawing throws", () => {
    expect(() => withPalette(mar, () => { throw new Error("x"); })).toThrow();
    expect(categorical(0)).toBe(PALETTES[0].day[0]);
  });

  it("has five series colours per theme and two different ends", () => {
    for (const p of PALETTES) {
      expect([p.day.length, p.night.length]).toEqual([5, 5]);
      expect(new Set(p.day).size).toBe(5);
      expect(p.ends[0]).not.toBe(p.ends[1]);
    }
  });

  it("colours ordinal keys from the cool end to the warm one, grey in the middle", () => {
    const c = new KeyColors();
    c.keep(["muy mal", "mal", "neutro", "bien", "muy bien"], true);
    expect(c.color("muy mal")).toBe(diverging(-1));
    expect(c.color("neutro")).toBe(diverging(0));
    expect(c.color("muy bien")).toBe(diverging(1));
    c.keep(["a", "b"]);
    expect(c.color("a")).toBe(categorical(0));
  });
});
