// Builds src-tauri/binaries/miot-dashboard-server-<target triple>: the published
// dashboard server bundled into a Node single executable application.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(here, ".cache");
const NODE = "v26.13.1";
// From https://nodejs.org/dist/v26.13.1/SHASUMS256.txt
const NODE_SHA256 = {
  "darwin-arm64": "af6202f5370a3a5209e85dc543758dfd9f44c8726626a236730cd603a67a8559",
  "darwin-x64": "2693310b2820f9350d29524f21344e1c623875bab773457d55b2aceb9670716f",
};
const PLATFORMS = { "aarch64-apple-darwin": "darwin-arm64", "x86_64-apple-darwin": "darwin-x64" };

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });

const triple =
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))[1];
const platform = PLATFORMS[triple];
if (!platform) throw new Error(`No dashboard server build for ${triple}`);
const out = join(here, "..", "src-tauri", "binaries", `miot-dashboard-server-${triple}`);

if (!existsSync(join(here, "node_modules", "@microboxlabs", "miot-dashboard-server"))) {
  run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: here });
}
const server = JSON.parse(
  readFileSync(join(here, "node_modules", "@microboxlabs", "miot-dashboard-server", "package.json"), "utf8"),
).version;
const stamp = join(cache, `stamp-${triple}`);
const want = createHash("sha256")
  .update([NODE, server, readFileSync(join(here, "build.mjs")), readFileSync(join(here, "package-lock.json"))].join("\n"))
  .digest("hex");
if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, "utf8") === want) process.exit(0);

mkdirSync(cache, { recursive: true });
const base = `node-${NODE}-${platform}`;
const node = join(cache, base, "bin", "node");
if (!existsSync(node)) {
  const archive = join(cache, `${base}.tar.xz`);
  const response = await fetch(`https://nodejs.org/dist/${NODE}/${base}.tar.xz`);
  if (!response.ok) throw new Error(`Node download failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== NODE_SHA256[platform]) {
    throw new Error(`Checksum mismatch for ${base}.tar.xz`);
  }
  writeFileSync(archive, bytes);
  run("tar", ["-xf", archive, "-C", cache]);
}

const { build } = await import("esbuild");
const bundle = join(cache, "server.mjs");
await build({
  entryPoints: [join(here, "node_modules", "@microboxlabs", "miot-dashboard-server", "dist", "bin.js")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  external: ["pg", "swagger-ui-dist", "@aws-sdk/client-s3", "@google-cloud/storage"],
  logLevel: "warning",
});

mkdirSync(dirname(out), { recursive: true });
const config = join(cache, "sea.json");
writeFileSync(
  config,
  JSON.stringify({ main: bundle, mainFormat: "module", output: out, executable: node, disableExperimentalSEAWarning: true }),
);
run(node, ["--build-sea", config]);
if (process.platform === "darwin") run("codesign", ["--sign", "-", "--force", out]);
writeFileSync(stamp, want);
