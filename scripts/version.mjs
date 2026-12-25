#!/usr/bin/env node
// Keeps the app version in package.json and the Rust crates in step.
// tauri.conf.json reads its version from package.json.
//   node scripts/version.mjs check [--tag vX.Y.Z]
//   node scripts/version.mjs set X.Y.Z
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SEMVER = /^\d+\.\d+\.\d+$/;
export const TAG_PREFIX = "v";

const crates = [
  { manifest: "src-tauri/Cargo.toml", name: "trama" },
  { manifest: "src-tauri/crates/dashboard-core/Cargo.toml", name: "dashboard-core" },
  { manifest: "src-tauri/crates/trama-island/Cargo.toml", name: "trama-island" },
];

const read = (root, path) => readFileSync(join(root, path), "utf8");

function packageVersion(toml) {
  const section = toml.match(/^\[package\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m);
  return section?.[1].match(/^version = "([^"]+)"$/m)?.[1];
}

function lockVersion(lock, name) {
  const escaped = name.replaceAll("-", String.raw`\-`);
  return new RegExp(String.raw`\[\[package\]\]\nname = "${escaped}"\nversion = "([^"]+)"`).exec(lock)?.[1];
}

/** Every place that holds the version, and what it holds now. */
export function versions(root) {
  const lock = read(root, "src-tauri/Cargo.lock");
  const conf = JSON.parse(read(root, "src-tauri/tauri.conf.json"));
  return {
    "package.json": JSON.parse(read(root, "package.json")).version,
    "src-tauri/tauri.conf.json": conf.version === "../package.json" ? "(package.json)" : conf.version,
    ...Object.fromEntries(crates.flatMap(({ manifest, name }) => [
      [manifest, packageVersion(read(root, manifest))],
      [`src-tauri/Cargo.lock (${name})`, lockVersion(lock, name)],
    ])),
  };
}

/** Problems that keep the version from being one value; empty when in step. */
export function check(root, tag) {
  const found = versions(root);
  const expected = found["package.json"];
  const problems = [];
  if (!SEMVER.test(expected ?? "")) problems.push(`package.json version "${expected}" is not X.Y.Z`);
  if (found["src-tauri/tauri.conf.json"] !== "(package.json)") {
    problems.push(`src-tauri/tauri.conf.json must set "version": "../package.json", found "${found["src-tauri/tauri.conf.json"]}"`);
  }
  for (const [where, value] of Object.entries(found)) {
    if (where !== "src-tauri/tauri.conf.json" && value !== expected) problems.push(`${where} has ${value}, package.json has ${expected}`);
  }
  if (tag !== undefined && tag !== `${TAG_PREFIX}${expected}`) problems.push(`tag ${tag} does not match version ${expected} (expected ${TAG_PREFIX}${expected})`);
  return problems;
}

export function set(root, version) {
  if (!SEMVER.test(version)) throw new Error(`"${version}" is not X.Y.Z`);
  const pkgPath = join(root, "package.json");
  const pkg = read(root, "package.json");
  writeFileSync(pkgPath, pkg.replace(/^([\t\v\f \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*"version":\s*")[^"]+(")/m, `$1${version}$2`));
  for (const { manifest } of crates) {
    const toml = read(root, manifest);
    const next = toml.replace(/^(\[package\]\n[\s\S]*?^version = ")[^"]+(")/m, `$1${version}$2`);
    writeFileSync(join(root, manifest), next);
  }
  let lock = read(root, "src-tauri/Cargo.lock");
  for (const { name } of crates) {
    lock = lock.replace(new RegExp(String.raw`(\[\[package\]\]\nname = "${name}"\nversion = ")[^"]+(")`), `$1${version}$2`);
  }
  writeFileSync(join(root, "src-tauri/Cargo.lock"), lock);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const [command, arg, value] = process.argv.slice(2);
  if (command === "set" && arg) {
    set(root, arg);
    const problems = check(root);
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
    console.log(`Version set to ${arg}`);
  } else if (command === "check") {
    const problems = check(root, arg === "--tag" ? value : undefined);
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exit(1);
    }
    console.log(versions(root)["package.json"]);
  } else {
    console.error("Usage: node scripts/version.mjs check [--tag vX.Y.Z] | set X.Y.Z");
    process.exit(2);
  }
}
