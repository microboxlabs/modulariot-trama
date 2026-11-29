import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { collect } from "./updates.mjs";

function bundle(signed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "trama-bundle-"));
  mkdirSync(join(dir, "dmg"));
  mkdirSync(join(dir, "macos"));
  writeFileSync(join(dir, "dmg/ModularIoT Trama_0.2.0_universal.dmg"), "dmg");
  if (signed) {
    writeFileSync(join(dir, "macos/ModularIoT Trama.app.tar.gz"), "archive");
    writeFileSync(join(dir, "macos/ModularIoT Trama.app.tar.gz.sig"), "c2lnbmF0dXJl\n");
  }
  return dir;
}

describe("update folder", () => {
  it("writes latest.json with every macOS key pointing at the universal archive", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    const result = collect({ version: "0.2.0", bundle: bundle(true), baseUrl: "https://trama.modulariot.com/downloads/", out, notes: "## Novedades", now: new Date("2026-12-01T10:00:00.123Z") });
    expect(result).toEqual({ updater: true, files: ["Trama_0.2.0_universal.dmg", "Trama_0.2.0_universal.app.tar.gz", "Trama_0.2.0_universal.app.tar.gz.sig", "latest.json", "SHA256SUMS.txt"] });
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(manifest.pub_date).toBe("2026-12-01T10:00:00Z");
    expect(Object.keys(manifest.platforms)).toEqual(["darwin-aarch64", "darwin-x86_64", "darwin-universal"]);
    expect(manifest.platforms["darwin-aarch64"]).toEqual({ signature: "c2lnbmF0dXJl", url: "https://trama.modulariot.com/downloads/Trama_0.2.0_universal.app.tar.gz" });
    expect(readFileSync(join(out, "SHA256SUMS.txt"), "utf8").split("\n")).toHaveLength(5);
  });

  it("puts the version into a per-release base URL", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    collect({ version: "0.2.0", bundle: bundle(true), baseUrl: "https://github.com/o/r/releases/download/desktop-v{version}", out, notes: "" });
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(manifest.platforms["darwin-x86_64"].url).toBe("https://github.com/o/r/releases/download/desktop-v0.2.0/Trama_0.2.0_universal.app.tar.gz");
  });

  it("collects an unsigned build without latest.json", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    const result = collect({ version: "0.2.0", bundle: bundle(false), baseUrl: "https://example.test", out, notes: "" });
    expect(result).toEqual({ updater: false, files: ["Trama_0.2.0_universal.dmg", "SHA256SUMS.txt"] });
  });

  it("refuses a plain http download base", () => {
    expect(() => collect({ version: "0.2.0", bundle: bundle(true), baseUrl: "http://x", out: "/tmp/x", notes: "" })).toThrow(/https/);
  });
});
