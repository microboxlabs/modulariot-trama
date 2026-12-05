import { describe, expect, it } from "vitest";
import { accountUrl } from "./accountUrl";

describe("accountUrl", () => {
  it("names the organization on the site's account page", () => {
    expect(accountUrl("https://trama.example.com", "planta-norte")).toBe("https://trama.example.com/account.html?org=planta-norte");
  });

  it("refuses a slug that is not one", () => {
    for (const slug of ["", "a", "A-B", "a/b", "x?y=z", "-ab"]) expect(() => accountUrl("https://trama.example.com", slug)).toThrow();
  });

  it("requires HTTPS outside local development", () => {
    expect(() => accountUrl("http://trama.example.com", "planta-norte")).toThrow("HTTPS");
    expect(accountUrl("http://127.0.0.1:8787/", "planta-norte")).toBe("http://127.0.0.1:8787/account.html?org=planta-norte");
  });
});
