#!/usr/bin/env node
// Collects a build into a folder ready to serve: the installers, the signed updater files,
// latest.json and SHA256SUMS.txt. Without updater signatures latest.json has no platforms. `merge` joins the folders of several systems into one.
//   node scripts/updates.mjs --os macos|windows|linux --version X.Y.Z --bundle <target>/release/bundle --base-url https://host/path --out updates
//   node scripts/updates.mjs merge --out updates <folder>…
// `{version}` in the base URL becomes the version.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { body } from "./release-notes.mjs";

export const PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "darwin-universal"];

/**
 * Bundle files per system. `keys` are the latest.json platforms the file updates when its
 * `.sig` exists; `signedOnly` files are left out of an unsigned build.
 */
export const LAYOUT = {
  macos: [
    { dir: "dmg", suffix: ".dmg", name: (v) => `Trama_${v}_universal.dmg`, required: true },
    { dir: "macos", suffix: ".app.tar.gz", name: (v) => `Trama_${v}_universal.app.tar.gz`, keys: PLATFORMS, signedOnly: true },
  ],
  windows: [
    { dir: "nsis", suffix: "-setup.exe", name: (v) => `Trama_${v}_x64-setup.exe`, required: true, keys: ["windows-x86_64", "windows-x86_64-nsis"] },
    { dir: "msi", suffix: ".msi", name: (v) => `Trama_${v}_x64_en-US.msi`, keys: ["windows-x86_64-msi"] },
  ],
  linux: [
    { dir: "appimage", suffix: ".AppImage", name: (v) => `Trama_${v}_amd64.AppImage`, required: true, keys: ["linux-x86_64", "linux-x86_64-appimage"] },
    { dir: "deb", suffix: ".deb", name: (v) => `Trama_${v}_amd64.deb`, required: true, keys: ["linux-x86_64-deb"] },
    { dir: "rpm", suffix: ".rpm", name: (v) => `Trama_${v}_x86_64.rpm`, keys: ["linux-x86_64-rpm"] },
  ],
};

const find = (dir, suffix) => {
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir).find((f) => f.endsWith(suffix));
  return name ? join(dir, name) : null;
};

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const pubDate = (now) => now.toISOString().replace(/\.\d{3}Z$/, "Z");

function writeSums(out, names) {
  const sums = names.map((name) => `${sha256(join(out, name))}  ${name}`).join("\n");
  writeFileSync(join(out, "SHA256SUMS.txt"), `${sums}\n`);
}

/** The bundle file of `item` and its signature, or null when the build has none. */
function pick(item, bundle, version) {
  const source = find(join(bundle, item.dir), item.suffix);
  if (!source) {
    if (item.required) throw new Error(`No ${item.suffix} under ${bundle}/${item.dir}`);
    return null;
  }
  const signature = item.keys && existsSync(`${source}.sig`) ? `${source}.sig` : null;
  if (item.signedOnly && !signature) return null;
  return { name: item.name(version), source, signature, keys: item.keys ?? [] };
}

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

export function collect({ os = "macos", version, bundle, baseUrl, out, notes, now = new Date() }) {
  const layout = LAYOUT[os];
  if (!layout) throw new Error(`Unknown system: ${os}`);
  if (!(baseUrl ?? "").startsWith("https://")) throw new Error(`Download base URL must be https: ${baseUrl}`);
  const base = baseUrl.replaceAll("{version}", version).replace(/\/$/, "");
  const picked = layout.map((item) => pick(item, bundle, version)).filter(Boolean);
  const files = {};
  const platforms = {};
  for (const { name, source, signature, keys } of picked) {
    files[name] = source;
    if (!signature) continue;
    files[`${name}.sig`] = signature;
    const entry = { signature: readFileSync(signature, "utf8").trim(), url: `${base}/${name}` };
    for (const key of keys) platforms[key] = entry;
  }
  mkdirSync(out, { recursive: true });
  for (const [name, source] of Object.entries(files)) copyFileSync(source, join(out, name));
  writeJson(join(out, "latest.json"), { version, notes, pub_date: pubDate(now), platforms });
  const names = [...Object.keys(files), "latest.json"];
  writeSums(out, names);
  return { files: [...names, "SHA256SUMS.txt"], updater: Object.keys(platforms).length > 0 };
}

function joinManifest(manifest, dir) {
  const part = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  if (!manifest) return part;
  if (part.version !== manifest.version) throw new Error(`${dir}/latest.json is ${part.version}, not ${manifest.version}`);
  return { ...manifest, platforms: { ...manifest.platforms, ...part.platforms } };
}

/** Copies the folders of several systems into `out` with one latest.json and one SHA256SUMS.txt. */
export function merge({ dirs, out }) {
  if (dirs.length === 0) throw new Error("No folders to merge");
  mkdirSync(out, { recursive: true });
  const names = [];
  let manifest = null;
  for (const dir of dirs) {
    const own = readdirSync(dir).sort().filter((n) => !n.startsWith(".") && n !== "SHA256SUMS.txt");
    if (own.includes("latest.json")) manifest = joinManifest(manifest, dir);
    for (const name of own.filter((n) => n !== "latest.json")) {
      if (names.includes(name)) throw new Error(`${name} is in more than one folder`);
      copyFileSync(join(dir, name), join(out, name));
      names.push(name);
    }
  }
  if (manifest) {
    writeJson(join(out, "latest.json"), manifest);
    names.push("latest.json");
  }
  writeSums(out, names);
  return { files: [...names, "SHA256SUMS.txt"], platforms: manifest ? Object.keys(manifest.platforms) : [] };
}

function parse(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) options[argv[i].slice(2)] = argv[++i];
    else positional.push(argv[i]);
  }
  return { options, positional };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { options, positional } = parse(process.argv.slice(2));
  try {
    if (positional[0] === "merge") {
      const result = merge({ dirs: positional.slice(1), out: options.out });
      console.log(result.files.join("\n"));
      console.log(`latest.json platforms: ${result.platforms.join(", ") || "none"}`);
    } else {
      const result = collect({
        os: options.os,
        version: options.version,
        bundle: options.bundle,
        baseUrl: options["base-url"],
        out: options.out,
        notes: body(root, options.version),
      });
      console.log(result.files.join("\n"));
      if (!result.updater) console.error("No signed updater file found: latest.json has no platforms.");
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
