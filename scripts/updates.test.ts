import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { collect, merge } from "./updates.mjs";

function bundle(signed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "trama-bundle-"));
  mkdirSync(join(dir, "dmg"));
  mkdirSync(join(dir, "macos"));
  writeFileSync(join(dir, "dmg/Trama_0.2.0_universal.dmg"), "dmg");
  if (signed) {
    writeFileSync(join(dir, "macos/Trama.app.tar.gz"), "archive");
    writeFileSync(join(dir, "macos/Trama.app.tar.gz.sig"), "c2lnbmF0dXJl\n");
  }
  return dir;
}

function windows(signed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "trama-bundle-"));
  mkdirSync(join(dir, "nsis"));
  mkdirSync(join(dir, "msi"));
  writeFileSync(join(dir, "nsis/Trama_0.2.0_x64-setup.exe"), "nsis");
  writeFileSync(join(dir, "msi/Trama_0.2.0_x64_en-US.msi"), "msi");
  if (signed) {
    writeFileSync(join(dir, "nsis/Trama_0.2.0_x64-setup.exe.sig"), "bnNpcw==\n");
    writeFileSync(join(dir, "msi/Trama_0.2.0_x64_en-US.msi.sig"), "bXNp\n");
  }
  return dir;
}

function linux(signed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "trama-bundle-"));
  for (const [sub, name] of [["appimage", "Trama_0.2.0_amd64.AppImage"], ["deb", "Trama_0.2.0_amd64.deb"], ["rpm", "Trama-0.2.0-1.x86_64.rpm"]]) {
    mkdirSync(join(dir, sub));
    writeFileSync(join(dir, sub, name), sub);
    if (signed) writeFileSync(join(dir, sub, `${name}.sig`), `${sub}-sig\n`);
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

  it("collects an unsigned build with a latest.json that has no platforms", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    const result = collect({ version: "0.2.0", bundle: bundle(false), baseUrl: "https://example.test", out, notes: "n" });
    expect(result).toEqual({ updater: false, files: ["Trama_0.2.0_universal.dmg", "latest.json", "SHA256SUMS.txt"] });
    expect(JSON.parse(readFileSync(join(out, "latest.json"), "utf8"))).toMatchObject({ version: "0.2.0", notes: "n", platforms: {} });
  });

  it("collects a Windows build: NSIS for the plain key, MSI under its own key", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    const result = collect({ os: "windows", version: "0.2.0", bundle: windows(true), baseUrl: "https://h/d/{version}", out, notes: "" });
    expect(result.files).toEqual(["Trama_0.2.0_x64-setup.exe", "Trama_0.2.0_x64-setup.exe.sig", "Trama_0.2.0_x64_en-US.msi", "Trama_0.2.0_x64_en-US.msi.sig", "latest.json", "SHA256SUMS.txt"]);
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(Object.keys(manifest.platforms)).toEqual(["windows-x86_64", "windows-x86_64-nsis", "windows-x86_64-msi"]);
    expect(manifest.platforms["windows-x86_64"]).toEqual({ signature: "bnNpcw==", url: "https://h/d/0.2.0/Trama_0.2.0_x64-setup.exe" });
    expect(manifest.platforms["windows-x86_64-msi"].url).toBe("https://h/d/0.2.0/Trama_0.2.0_x64_en-US.msi");
  });

  it("keeps unsigned Windows and Linux installers without latest.json", () => {
    const win = collect({ os: "windows", version: "0.2.0", bundle: windows(false), baseUrl: "https://h", out: mkdtempSync(join(tmpdir(), "trama-updates-")), notes: "" });
    expect(win).toEqual({ updater: false, files: ["Trama_0.2.0_x64-setup.exe", "Trama_0.2.0_x64_en-US.msi", "latest.json", "SHA256SUMS.txt"] });
    const lin = collect({ os: "linux", version: "0.2.0", bundle: linux(false), baseUrl: "https://h", out: mkdtempSync(join(tmpdir(), "trama-updates-")), notes: "" });
    expect(lin).toEqual({ updater: false, files: ["Trama_0.2.0_amd64.AppImage", "Trama_0.2.0_amd64.deb", "Trama_0.2.0_x86_64.rpm", "latest.json", "SHA256SUMS.txt"] });
  });

  it("collects a Linux build with an entry per package kind", () => {
    const out = mkdtempSync(join(tmpdir(), "trama-updates-"));
    collect({ os: "linux", version: "0.2.0", bundle: linux(true), baseUrl: "https://h", out, notes: "" });
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(Object.keys(manifest.platforms)).toEqual(["linux-x86_64", "linux-x86_64-appimage", "linux-x86_64-deb", "linux-x86_64-rpm"]);
    expect(manifest.platforms["linux-x86_64"].url).toBe("https://h/Trama_0.2.0_amd64.AppImage");
    expect(manifest.platforms["linux-x86_64-rpm"].url).toBe("https://h/Trama_0.2.0_x86_64.rpm");
  });

  it("refuses a Linux build without its AppImage", () => {
    const dir = linux(false);
    rmSync(join(dir, "appimage"), { recursive: true });
    expect(() => collect({ os: "linux", version: "0.2.0", bundle: dir, baseUrl: "https://h", out: mkdtempSync(join(tmpdir(), "x-")), notes: "" })).toThrow(/AppImage/);
  });

  it("merges the folders of the three systems into one latest.json and one checksum list", () => {
    const at = (os: string, dir: string) => {
      const out = mkdtempSync(join(tmpdir(), `trama-${os}-`));
      collect({ os, version: "0.2.0", bundle: dir, baseUrl: "https://h", out, notes: "n", now: new Date("2026-12-01T10:00:00Z") });
      return out;
    };
    const out = mkdtempSync(join(tmpdir(), "trama-all-"));
    const result = merge({ dirs: [at("macos", bundle(true)), at("windows", windows(true)), at("linux", linux(true))], out });
    expect(result.platforms).toHaveLength(3 + 3 + 4);
    const sums = readFileSync(join(out, "SHA256SUMS.txt"), "utf8").trim().split("\n");
    expect(sums).toHaveLength(result.files.length - 1);
    expect(sums.at(-1)).toMatch(/  latest\.json$/);
    const manifest = JSON.parse(readFileSync(join(out, "latest.json"), "utf8"));
    expect(manifest).toMatchObject({ version: "0.2.0", notes: "n", pub_date: "2026-12-01T10:00:00Z" });
  });

  it("merges unsigned folders into a latest.json without platforms", () => {
    const at = (os: string, dir: string) => {
      const out = mkdtempSync(join(tmpdir(), `trama-${os}-`));
      collect({ os, version: "0.2.0", bundle: dir, baseUrl: "https://h", out, notes: "n" });
      return out;
    };
    const out = mkdtempSync(join(tmpdir(), "trama-all-"));
    const result = merge({ dirs: [at("macos", bundle(false)), at("windows", windows(false)), at("linux", linux(false))], out });
    expect(result.platforms).toEqual([]);
    expect(result.files).toHaveLength(6 + 2);
    expect(JSON.parse(readFileSync(join(out, "latest.json"), "utf8")).platforms).toEqual({});
  });

  it("refuses to merge folders of different versions", () => {
    const a = mkdtempSync(join(tmpdir(), "trama-a-"));
    const b = mkdtempSync(join(tmpdir(), "trama-b-"));
    writeFileSync(join(a, "latest.json"), JSON.stringify({ version: "0.2.0", platforms: {} }));
    writeFileSync(join(b, "latest.json"), JSON.stringify({ version: "0.3.0", platforms: {} }));
    expect(() => merge({ dirs: [a, b], out: mkdtempSync(join(tmpdir(), "x-")) })).toThrow(/0\.3\.0/);
  });

  it("refuses a plain http download base", () => {
    expect(() => collect({ version: "0.2.0", bundle: bundle(true), baseUrl: "http://x", out: "/tmp/x", notes: "" })).toThrow(/https/);
  });
});
