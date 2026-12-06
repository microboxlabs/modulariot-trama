import { describe, expect, it } from "vitest";
import { PALETTES, tokensOf } from "./theme";

describe("palettes from tokens.css", () => {
  it("fill every colour of both palettes", () => {
    for (const palette of Object.values(PALETTES)) {
      for (const value of Object.values(palette)) expect(value).toMatch(/\S/);
    }
  });

  it("take the action colour of the landing for the main buttons", () => {
    expect(PALETTES.day.inverse).toBe("#13273d");
    expect(PALETTES.night.inverse).toBe("#e8eff7");
  });

  it("read one rule's properties without the prefix", () => {
    expect(tokensOf(':root {\n  --trama-text: #111;\n}\n[data-theme="night"] {\n  --trama-text: #eee;\n}', '[data-theme="night"]')).toEqual({ text: "#eee" });
  });
});
