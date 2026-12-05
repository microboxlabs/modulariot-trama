import { describe, expect, it } from "vitest";
import { checkoutUrl } from "./checkoutWindow";

describe("checkoutUrl", () => {
  it("puts the session id in the fragment of the site's payment page", () => {
    expect(checkoutUrl("https://trama.example.com", "cs_4f9a8b7c6d")).toBe("https://trama.example.com/pagar.html#s=cs_4f9a8b7c6d");
  });

  it("refuses an id that is not a plain token", () => {
    for (const id of ["", "short", "a/b/c/d/e/f", "abc?d=e&f", "x".repeat(129)]) expect(() => checkoutUrl("https://trama.example.com", id)).toThrow();
  });
});
