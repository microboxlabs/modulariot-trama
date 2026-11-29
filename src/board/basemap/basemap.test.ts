import { describe, expect, it } from "vitest";
import { mapboxTokenProblem } from "../../connections/mapbox";
import { LINGER_FAR_S, LINGER_OFF_SCREEN_S, MAX_LIVE, nextExpiry, plan, type Seen } from "./budget";
import { styleUrl } from "./styles";
import { scrub, tokenKey } from "./token";

const wanted = (t: number): Seen => ({ wanted: true, wantedAt: t });
const away = (wantedAt: number, why: Seen["away"]): Seen => ({ wanted: false, wantedAt, away: why });

describe("basemap budget", () => {
  it("caps live maps and keeps the ones already alive", () => {
    const seen = new Map(Array.from({ length: 9 }, (_, i) => [`n${i}`, wanted(10)] as const));
    const alive = new Set(["n8", "n7"]);
    const keep = plan(alive, seen, 10);
    expect(keep.size).toBe(MAX_LIVE);
    expect(keep.has("n8") && keep.has("n7")).toBe(true);
    expect([...keep]).toEqual(["n7", "n8", "n0", "n1", "n2", "n3"]);
  });

  it("lets maps linger off screen, less in far view, and drops schematic ones at once", () => {
    const alive = new Set(["off", "far", "flat"]);
    const seen = new Map([["off", away(0, "off_screen")], ["far", away(0, "far")], ["flat", away(0, "schematic")]]);
    expect(plan(alive, seen, 1)).toEqual(new Set(["off", "far"]));
    expect(plan(alive, seen, LINGER_FAR_S + 0.1)).toEqual(new Set(["off"]));
    expect(plan(alive, seen, LINGER_OFF_SCREEN_S + 0.1)).toEqual(new Set());
    expect(nextExpiry(alive, seen, 1)).toBeCloseTo(LINGER_FAR_S - 1);
    expect(nextExpiry(new Set(), seen, 1)).toBeNull();
  });

  it("prefers the most recently visible lingering maps when wanted ones fill the rest", () => {
    const seen = new Map<string, Seen>([["a", wanted(20)], ["old", away(5, "off_screen")], ["recent", away(12, "off_screen")]]);
    expect(plan(new Set(["old", "recent"]), seen, 13, 2)).toEqual(new Set(["a", "recent"]));
  });
});

describe("basemap styles and token", () => {
  it("maps base layers to classic Mapbox styles", () => {
    expect(styleUrl("esquematico", false)).toBeNull();
    expect(styleUrl("satelite_calles", false)).toBe("mapbox://styles/mapbox/satellite-streets-v12");
    expect(styleUrl("segun_tema", true)).toBe("mapbox://styles/mapbox/dark-v11");
    expect(styleUrl("segun_tema", false)).toBe("mapbox://styles/mapbox/light-v11");
  });

  it("refuses secret tokens and anything that is not a public one", () => {
    expect(mapboxTokenProblem("pk.abc.def")).toBeNull();
    expect(mapboxTokenProblem(" sk.abc.def ")).toMatch(/secreto/);
    expect(mapboxTokenProblem("abc")).toMatch(/pk\./);
  });

  it("changes its key only when a Mapbox connection changes", () => {
    const pg = { id: "p", type: "POSTGRESQL", updatedAt: "1" };
    const mb = { id: "m", type: "MAPBOX", isActive: true, updatedAt: "1", credential: { updatedAt: "1" } };
    expect(tokenKey([pg])).toBe("");
    expect(tokenKey([pg, mb])).toBe(tokenKey([{ ...pg, updatedAt: "2" }, mb]));
    expect(tokenKey([mb])).not.toBe(tokenKey([{ ...mb, credential: { updatedAt: "2" } }]));
  });

  it("scrubs tokens out of error text", () => {
    const text = scrub("GET https://api.mapbox.com/styles/v1/x?access_token=pk.eyJabc.def123 failed, token sk.eyJ0123456789");
    expect(text).not.toMatch(/pk\.eyJ|sk\.eyJ/);
    expect(text).toContain("access_token=…");
  });
});
