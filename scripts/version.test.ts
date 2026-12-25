import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { check, set, versions } from "./version.mjs";

const repo = join(__dirname, "..");
const files = ["package.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/crates/dashboard-core/Cargo.toml", "src-tauri/crates/trama-island/Cargo.toml"];

function copy() {
  const root = mkdtempSync(join(tmpdir(), "trama-version-"));
  for (const f of files) cpSync(join(repo, f), join(root, f), { recursive: true });
  return root;
}

describe("app version", () => {
  it("is one value across package.json, tauri.conf.json and the crates", () => {
    expect(check(repo)).toEqual([]);
  });

  it("sets every place and matches the release tag", () => {
    const root = copy();
    set(root, "0.4.2");
    expect(new Set(Object.values(versions(root)))).toEqual(new Set(["0.4.2", "(package.json)"]));
    expect(check(root, "v0.4.2")).toEqual([]);
    expect(check(root, "v0.4.3")).toEqual([expect.stringMatching(/does not match/)]);
    expect(readFileSync(join(root, "src-tauri/Cargo.lock"), "utf8")).toContain('name = "trama"\nversion = "0.4.2"');
  });

  it("reports a crate left behind", () => {
    const root = copy();
    const toml = join(root, "src-tauri/Cargo.toml");
    writeFileSync(toml, readFileSync(toml, "utf8").replace(/^version = "[^"]+"/m, 'version = "9.9.9"'));
    expect(check(root)).toEqual([expect.stringMatching(/src-tauri\/Cargo.toml has 9.9.9/)]);
  });
});
