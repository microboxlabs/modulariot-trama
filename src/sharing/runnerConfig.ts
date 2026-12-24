// The config file of `trama-island serve` for a runner. It holds no secret: the runner reads each
// secret field from an environment variable that the file names.
import { kindOf, typeOf } from "../connections/registry";
import type { Connection } from "../dashboard/server";

export const RUNNER_TOKEN_ENV = "TRAMA_RUNNER_TOKEN";

/** A connection whose board queries a runner can run: created by the person, with queries that run live. */
export function servable(c: Connection): boolean {
  const t = typeOf(c.type);
  return t.available && !t.builtin && !!t.operation && !t.preparationOnly;
}

export function runnerConfig(server: string, connections: readonly Connection[]): string {
  const lines = [
    "# Nodo de Trama: trama-island serve --config nodo.toml",
    `# La clave del nodo va en la variable de entorno ${RUNNER_TOKEN_ENV}.`,
    `project = ${tomlString("~/trama-nodo")}  # datos/isla/consultas.jsonl registra cada consulta`,
    "",
    "[server]",
    `url = ${tomlString(server)}`,
    `token_env = ${tomlString(RUNNER_TOKEN_ENV)}`,
  ];
  const taken = new Set([RUNNER_TOKEN_ENV]);
  for (const c of connections) lines.push("", ...block(c, taken));
  return `${lines.join("\n")}\n`;
}

function block(c: Connection, taken: Set<string>): string[] {
  const type = typeOf(c.type);
  const out = [`# ${comment(c.name)} · ${type.label}`, `[connections.${tomlString(c.id)}]`, `type = ${tomlString(c.type)}`];
  if (type.fields.some((f) => f.key === "target")) out.push(`target = ${tomlString(c.target)}`);
  const keys = new Set(type.fields.map((f) => f.key).filter((k) => k !== "target"));
  const settings = Object.entries(c.settings ?? {}).filter(([k]) => keys.has(k));
  if (settings.length) out.push(`settings = ${inline(settings)}`);
  if (!c.credential) return out;
  const kind = kindOf(c.credential.kind);
  const plain = new Set(kind.fields.filter((f) => !f.secret).map((f) => f.key));
  const fields = Object.entries(c.credential.fields ?? {}).filter(([k]) => plain.has(k));
  const secrets = kind.fields.filter((f) => f.secret);
  const required = secrets.filter((f) => !f.optional).map((f) => ({ f, env: envName(c.name, f.key, taken) }));
  out.push(`credential = ${inline([["kind", c.credential.kind], ...fields, ...required.map(({ f, env }): [string, string] => [`${f.key}_env`, env])])}`);
  for (const { f, env } of required) out.push(`# ${f.label}: va en la variable de entorno ${env}.`);
  for (const f of secrets.filter((f) => f.optional)) {
    out.push(`# ${f.label} (opcional): agrega ${f.key}_env = "VARIABLE" a credential y guarda el valor en esa variable de entorno.`);
  }
  return out;
}

/** VENTAS_PASSWORD for the password of «Ventas»; a number is added when the name is taken in the file. */
function envName(name: string, key: string, taken: Set<string>): string {
  const base = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "CONEXION";
  const stem = `${/^\d/.test(base) ? `C_${base}` : base}_${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
  let env = stem;
  for (let n = 2; taken.has(env); n++) env = `${stem}_${n}`;
  taken.add(env);
  return env;
}

/** Keys come from the registry tables, so they are bare keys. */
function inline(entries: [string, string | number][]): string {
  return `{ ${entries.map(([k, v]) => `${k} = ${typeof v === "number" && Number.isFinite(v) ? String(v) : tomlString(String(v))}`).join(", ")} }`;
}

const ESCAPES: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

function tomlString(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (ESCAPES[ch]) out += ESCAPES[ch];
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `"${out}"`;
}

/** TOML comments end at a newline and take no other control character. */
function comment(s: string): string {
  return [...s].map((ch) => (ch.codePointAt(0)! < 0x20 || ch === "\u007f" ? " " : ch)).join("");
}
