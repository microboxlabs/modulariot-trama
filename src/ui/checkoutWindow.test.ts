import { describe, expect, it } from "vitest";
import { CHECKOUT_LABEL, checkoutUrl } from "./checkoutWindow";

it("keeps the checkout window out of the Tauri capabilities", () => {
  const capabilities = import.meta.glob<{ windows?: string[]; webviews?: string[] }>("../../src-tauri/capabilities/*.json", { eager: true, import: "default" });
  const labels = Object.values(capabilities).flatMap(({ windows, webviews }) => [...(windows ?? []), ...(webviews ?? [])]);
  expect(labels).not.toContain(CHECKOUT_LABEL);
  expect(labels).toEqual(["main"]);
});

describe("checkoutUrl", () => {
  it("puts the session id in the fragment of the site's payment page", () => {
    expect(checkoutUrl("https://trama.example.com", "cs_4f9a8b7c6d")).toBe("https://trama.example.com/pagar.html#s=cs_4f9a8b7c6d");
  });

  it("refuses an id that is not a plain token", () => {
    for (const id of ["", "short", "a/b/c/d/e/f", "abc?d=e&f", "x".repeat(129)]) expect(() => checkoutUrl("https://trama.example.com", id)).toThrow();
  });

  it("requires HTTPS outside local development", () => {
    expect(() => checkoutUrl("http://trama.example.com", "cs_4f9a8b7c6d")).toThrow("HTTPS");
    expect(checkoutUrl("http://127.0.0.1:8787/", "cs_4f9a8b7c6d")).toBe("http://127.0.0.1:8787/pagar.html#s=cs_4f9a8b7c6d");
  });
});
