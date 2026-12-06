#!/usr/bin/env node
// Uploads a release folder to a Trama sharing server's release API, publishes it, and checks
// the public files. See RELEASING.md, Update hosting.
//   TRAMA_RELEASE_TOKEN=… node scripts/publish-server.mjs --server https://host --version X.Y.Z --dir updates
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const INSTALLER = /(\.dmg|-setup\.exe|\.msi|\.AppImage|\.deb|\.rpm)$/;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries network errors, 429 and 5xx. Other answers return at once. */
export async function withRetry(call, { attempts = 5, delay = 2000, sleep = wait } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await call();
      if (res.status !== 429 && res.status < 500) return res;
      if (i >= attempts) return res;
    } catch (e) {
      if (i >= attempts) throw e;
    }
    await sleep(delay * 2 ** (i - 1)); // NOSONAR: retries are sequential by design
  }
}

async function failure(res, what) {
  const text = await res.text().catch(() => "");
  return new Error(`${what}: HTTP ${res.status} ${text.slice(0, 500)}`);
}

export async function publishToServer({ server, token, version, dir, fetch = globalThis.fetch, sleep = wait, log = console.log }) {
  if (!server.startsWith("https://") && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(server)) throw new Error(`Server must be https: ${server}`);
  if (!token) throw new Error("TRAMA_RELEASE_TOKEN is empty");
  const base = server.replace(/\/$/, "");
  const names = readdirSync(dir).filter((n) => !n.startsWith(".")).sort((a, b) => (a === "latest.json") - (b === "latest.json") || a.localeCompare(b));
  if (!names.includes("latest.json")) throw new Error(`No latest.json in ${dir}`);
  const installers = names.filter((n) => INSTALLER.test(n));
  if (installers.length === 0) throw new Error(`No installer in ${dir}`);
  const auth = { authorization: `Bearer ${token}` };
  const files = {};
  const retry = { sleep };

  for (const name of names) {
    const bytes = readFileSync(join(dir, name));
    files[name] = sha256(bytes);
    const res = await withRetry(() => fetch(`${base}/api/admin/downloads/${version}/${name}`, { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream" }, body: bytes }), retry);
    if (res.status === 409) {
      log(`${version} is already published; checking it`);
      return verify({ base, version, dir, installers, fetch, sleep });
    }
    if (res.status !== 201) throw await failure(res, `upload ${name}`); // NOSONAR: uploads run in order, latest.json last
    log(`uploaded ${name} (${bytes.length} bytes)`);
  }

  const res = await withRetry(() => fetch(`${base}/api/admin/downloads/${version}/publish`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ files }) }), retry);
  if (res.status === 409) log(`${version} was already published; checking it`);
  else if (res.status !== 200) throw await failure(res, "publish");
  else log(`published ${version}: ${Object.keys(files).length} files`);
  return verify({ base, version, dir, installers, fetch, sleep });
}

/** Reads latest.json and the first KiB of each installer anonymously. */
export async function verify({ base, version, dir, installers, fetch = globalThis.fetch, sleep = wait }) {
  const latest = await withRetry(() => fetch(`${base}/downloads/latest.json`, { headers: { "cache-control": "no-cache" } }), { sleep });
  if (latest.status !== 200) throw await failure(latest, "GET /downloads/latest.json");
  const current = (await latest.json()).version;
  if (current !== version) throw new Error(`/downloads/latest.json is ${current}, not ${version}`);
  const firstKiB = async (name) => {
    const part = await withRetry(() => fetch(`${base}/downloads/${version}/${name}`, { headers: { range: "bytes=0-1023" } }), { sleep });
    if (part.status !== 206) throw await failure(part, `range request for ${name}`);
    const got = Buffer.from(await part.arrayBuffer());
    if (!got.equals(readFileSync(join(dir, name)).subarray(0, 1024))) throw new Error(`The first KiB of ${name} differs from the release file`);
  };
  await Promise.all(installers.map(firstKiB));
  return { version, installers };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
  try {
    const r = await publishToServer({ server: args.server, token: process.env.TRAMA_RELEASE_TOKEN, version: args.version, dir: args.dir });
    console.log(`ok: ${args.server}/downloads/latest.json is ${r.version}; ${r.installers.join(", ")} answer range requests`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
