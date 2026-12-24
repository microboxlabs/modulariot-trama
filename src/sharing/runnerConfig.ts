// The config file of `trama-island serve` for a runner. It holds no secret: the runner reads each
// secret field from an environment variable that the person adds.
import { kindOf, typeOf } from "../connections/registry";
import type { Connection } from "../dashboard/server";

export const RUNNER_TOKEN_ENV = "TRAMA_RUNNER_TOKEN";

/** A connection whose board queries a runner can run: created by the person, with queries that run live. */
export function servable(c: Connection): boolean {
  const t = typeOf(c.type);
  return t.available && !t.builtin && !!t.operation && !t.preparationOnly;
}

/** The TOML config of a runner of the sharing server at `server` that serves `connections`. */
export function runnerConfig(server: string, connections: readonly Connection[]): string {
  const lines = [
    "# Nodo de Trama: trama-island serve --config nodo.toml",
    `# La clave del nodo va en la variable de entorno ${RUNNER_TOKEN_ENV}.`,
    `project = ${str("~/trama-nodo")}  # datos/isla/consultas.jsonl registra cada consulta`,
    "",
    "[server]",
    `url = ${str(server)}`,
    `token_env = ${str(RUNNER_TOKEN_ENV)}`,
  ];
  for (const c of connections) lines.push("", ...block(c));
  return `${lines.join("\n")}\n`;
}

function block(c: Connection): string[] {
  const type = typeOf(c.type);
  const out = [`# ${comment(c.name)} · ${type.label}`, `[connections.${str(c.id)}]`, `type = ${str(c.type)}`];
  if (type.fields.some((f) => f.key === "target")) out.push(`target = ${str(c.target)}`);
  const keys = new Set(type.fields.map((f) => f.key).filter((k) => k !== "target"));
  const settings = Object.entries(c.settings ?? {}).filter(([k]) => keys.has(k));
  if (settings.length) out.push(`settings = ${inline(settings)}`);
  if (!c.credential) return out;
  const kind = kindOf(c.credential.kind);
  const plain = new Set(kind.fields.filter((f) => !f.secret).map((f) => f.key));
  const fields = Object.entries(c.credential.fields ?? {}).filter(([k]) => plain.has(k));
  out.push(`credential = ${inline([["kind", c.credential.kind], ...fields])}`);
  for (const f of kind.fields.filter((f) => f.secret)) {
    out.push(`# ${f.label}${f.optional ? " (opcional)" : ""}: agrega ${f.key}_env = "VARIABLE" a credential y guarda el valor en esa variable de entorno.`);
  }
  return out;
}

/** Keys come from the registry tables, so they are bare keys. */
function inline(entries: [string, string | number][]): string {
  return `{ ${entries.map(([k, v]) => `${k} = ${typeof v === "number" && Number.isFinite(v) ? String(v) : str(String(v))}`).join(", ")} }`;
}

const ESCAPES: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

/** A TOML basic string. */
function str(s: string): string {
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
