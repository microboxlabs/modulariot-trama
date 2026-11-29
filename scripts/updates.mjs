#!/usr/bin/env node
// Collects a macOS build into a folder ready to serve: the DMG, the updater archive and
// its signature, latest.json and SHA256SUMS.txt.
//   node scripts/updates.mjs --version X.Y.Z --bundle <target>/release/bundle --base-url https://host/path --out updates
// `{version}` in the base URL becomes the version.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { body } from "./release-notes.mjs";

export const PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "darwin-universal"];

const find = (dir, suffix) => {
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir).find((f) => f.endsWith(suffix));
  return name ? join(dir, name) : null;
};

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function collect({ version, bundle, baseUrl, out, notes, now = new Date() }) {
  if (!(baseUrl ?? "").startsWith("https://")) throw new Error(`Download base URL must be https: ${baseUrl}`);
  const dmg = find(join(bundle, "dmg"), ".dmg");
  if (!dmg) throw new Error(`No .dmg under ${bundle}/dmg`);
  const archive = find(join(bundle, "macos"), ".app.tar.gz");
  const signature = archive && existsSync(`${archive}.sig`) ? `${archive}.sig` : null;
  mkdirSync(out, { recursive: true });
  const files = { [`Trama_${version}_universal.dmg`]: dmg };
  if (archive && signature) {
    files[`Trama_${version}_universal.app.tar.gz`] = archive;
    files[`Trama_${version}_universal.app.tar.gz.sig`] = signature;
  }
  for (const [name, source] of Object.entries(files)) copyFileSync(source, join(out, name));
  const names = Object.keys(files);
  if (signature) {
    const base = baseUrl.replaceAll("{version}", version).replace(/\/$/, "");
    const url = `${base}/Trama_${version}_universal.app.tar.gz`;
    const entry = { signature: readFileSync(signature, "utf8").trim(), url };
    const manifest = {
      version,
      notes,
      pub_date: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
      platforms: Object.fromEntries(PLATFORMS.map((p) => [p, entry])),
    };
    writeFileSync(join(out, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    names.push("latest.json");
  }
  const sums = names.map((name) => `${sha256(join(out, name))}  ${name}`).join("\n");
  writeFileSync(join(out, "SHA256SUMS.txt"), `${sums}\n`);
  return { files: [...names, "SHA256SUMS.txt"], updater: !!signature };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
  try {
    const result = collect({
      version: args.version,
      bundle: args.bundle,
      baseUrl: args["base-url"],
      out: args.out,
      notes: body(root, args.version),
    });
    console.log(result.files.join("\n"));
    if (!result.updater) console.error("No signed updater archive found: latest.json was not written.");
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
