// What the share dialog shows, as plain functions of its inputs.
import type { BoardDoc } from "../board/document";
import { ShareError } from "./api";
import { ERRORS, type DirectoryEntry, type GeneralAccess, type Invite, type Invitees, type ShareDetail } from "./contract";
import type { SharingState } from "./session";

export interface AccessOption {
  value: GeneralAccess;
  label: string;
  hint: string;
}

export function accessOptions(org: string | null): AccessOption[] {
  return [
    { value: "solo_yo", label: "Solo personas invitadas", hint: "Solo tú y las personas o equipos que invites pueden verla." },
    { value: "organizacion", label: org ?? "Tu organización", hint: `Quien inicie sesión en ${org ?? "tu organización"} puede verla, pero no editarla.` },
    { value: "enlace", label: "Cualquier persona con el enlace", hint: "Las personas con el enlace pueden ver, pero no editar." },
  ];
}

/** The footer sentence: who can open the link right now. */
export function whoCanOpen(access: GeneralAccess, invited: number, org: string | null = null): string {
  if (access === "enlace") return "Cualquier persona con el enlace puede abrirlo.";
  if (access === "organizacion") return `Quienes inicien sesión en ${org ?? "tu organización"} pueden abrir este enlace.`;
  return invited ? "Solo tú y quienes invitaste pueden abrir este enlace." : "Solo tú puedes abrir este enlace.";
}

export const COPY_LABEL: Record<GeneralAccess, string> = {
  solo_yo: "Copiar enlace privado",
  organizacion: "Copiar enlace de la organización",
  enlace: "Copiar enlace público",
};

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;.]+$/;

export const isEmail = (text: string) => EMAIL.test(text.trim());

/** Emails typed or pasted, separated by spaces, commas or semicolons; lower case, without repeats. */
export function parseEmails(text: string): { emails: string[]; invalid: string[] } {
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const e = raw.trim().toLowerCase();
    if (!e) continue;
    if (!EMAIL.test(e)) invalid.push(raw.trim());
    else if (!emails.includes(e)) emails.push(e);
  }
  return { emails, invalid };
}

/** Someone with access or about to get it. */
export type Principal =
  | { type: "email"; email: string; name: string | null }
  | { type: "team"; team: string; name: string | null; members: number | null };

export const principalKey = (p: Principal | Invite) => (p.type === "email" ? `e:${p.email}` : `t:${p.team}`);

export function fromInvite(i: Invite): Principal {
  return i.type === "email" ? { type: "email", email: i.email, name: null } : { type: "team", team: i.team, name: i.name, members: null };
}

export function fromEntry(e: DirectoryEntry): Principal {
  return e.type === "person" ? { type: "email", email: e.email, name: e.name && e.name !== e.email ? e.name : null } : { type: "team", team: e.id, name: e.name, members: e.members };
}

export function invitees(list: readonly Principal[]): Invitees {
  return { emails: list.flatMap((p) => (p.type === "email" ? [p.email] : [])), teams: list.flatMap((p) => (p.type === "team" ? [p.team] : [])) };
}

export function membersLabel(n: number | null): string {
  if (n === null) return "Equipo";
  return `Equipo · ${n} ${n === 1 ? "persona" : "personas"}`;
}

export interface Suggestion {
  principal: Principal;
  title: string;
  detail: string;
  /** Typed by hand: invite by email. */
  typed: boolean;
}

/** The rows of the invite dropdown for the text typed and the directory's matches, without anyone who already has access. */
export function suggestions(typed: string, found: readonly DirectoryEntry[], taken: ReadonlySet<string>): Suggestion[] {
  const out: Suggestion[] = [];
  const text = typed.trim().toLowerCase();
  const seen = new Set(taken);
  for (const e of found) {
    const p = fromEntry(e);
    const key = principalKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p.type === "email"
      ? { principal: p, title: p.name ?? p.email, detail: p.name ? p.email : "Por correo electrónico", typed: false }
      : { principal: p, title: p.name ?? p.team, detail: membersLabel(p.members), typed: false });
  }
  if (isEmail(text) && !seen.has(`e:${text}`)) out.unshift({ principal: { type: "email", email: text, name: null }, title: `Invitar a ${text}`, detail: "Por correo electrónico", typed: true });
  return out;
}

export interface Problem {
  text: string;
  /** The platform page where the person can act on it. */
  link: string | null;
}

/** Server codes whose message can be parser or internal text. */
const RAW_CODES = new Set(["invalid_request", "invalid_board", "invalid_thumbnail", "internal"]);
/** Codes this app sets itself, with messages in Spanish. */
const APP_CODES = ["unreachable", "unsupported", "invalid_server", "connection_missing", "connection_type_not_publishable", "credential_missing"];
const READABLE_CODES = new Set([...Object.keys(ERRORS).filter((code) => !RAW_CODES.has(code)), ...APP_CODES]);

export const SHARE_FAILED = "No se pudo publicar. Inténtalo de nuevo.";

/** What the dialog says about a failed request. An invitee outside the organisation is invited from ModularIoT; a rejection with an unknown code gets a generic line and goes to the console. */
export function problemOf(e: unknown, org: string | null): Problem {
  if (e instanceof ShareError && e.code === "invitee_not_member") {
    const name = e.details?.organization ?? org ?? "la organización";
    return { text: `No es miembro de ${name}. Invítale a la organización desde ModularIoT.`, link: e.details?.teamUrl ?? null };
  }
  if (e instanceof ShareError && !READABLE_CODES.has(e.code)) {
    console.error(`Sharing request failed (${e.status} ${e.code}): ${e.message}`);
    return { text: SHARE_FAILED, link: null };
  }
  return { text: e instanceof Error ? e.message : String(e), link: null };
}

export function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

export function ago(iso: string, now = Date.now()): string {
  const s = (Date.parse(iso) - now) / 1000;
  if (Math.abs(s) < 60) return "hace un momento";
  if (Math.abs(s) < 3600) return relative.format(Math.round(s / 60), "minute");
  if (Math.abs(s) < 86400) return relative.format(Math.round(s / 3600), "hour");
  return relative.format(Math.round(s / 86400), "day");
}

export const statusLine = (share: Pick<ShareDetail, "updatedAt">, now = Date.now()) => `Publicado · ${ago(share.updatedAt, now)}`;

function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort(byCodeUnit).map((k) => [k, stable((v as Record<string, unknown>)[k])]));
  return v;
}

/** The board's content without its times, so a save without changes compares equal. */
export function boardDigest(doc: BoardDoc): string {
  const { updatedAt: _u, createdAt: _c, archivedAt: _a, ...rest } = doc;
  return JSON.stringify(stable(rest));
}

export type Screen =
  | { kind: "unconfigured" }
  | { kind: "loading" }
  | { kind: "unreachable"; message: string }
  | { kind: "signedOut"; dev: boolean; note?: string }
  | { kind: "unpublished" }
  | { kind: "published"; share: ShareDetail; changed: boolean }
  | { kind: "elsewhere"; organization: Elsewhere };

/** The board is published in another organisation than the active one. `member`: it is among the person's organisations. */
export interface Elsewhere {
  slug: string;
  name: string;
  member: boolean;
}

/** Where the owner's share of this board lives, when not in the active organisation. */
export function elsewhereOf(item: { organization?: string | null } | null, active: string | null, list: readonly { slug: string; name: string }[]): Elsewhere | null {
  const slug = item?.organization;
  if (!slug || !active || slug === active) return null;
  const found = list.find((o) => o.slug === slug);
  return { slug, name: found?.name ?? slug, member: !!found };
}

/** `share`: undefined while it loads, null when the board is not shared. `published`: the document of the current version. */
export function screenOf(state: SharingState, share: ShareDetail | null | undefined, local: BoardDoc, published: BoardDoc | null | undefined, devBuild: boolean, elsewhere: Elsewhere | null = null): Screen {
  switch (state.status) {
    case "unconfigured":
      return { kind: "unconfigured" };
    case "loading":
      return { kind: "loading" };
    case "unreachable":
      return { kind: "unreachable", message: state.message };
    case "signedOut":
      return { kind: "signedOut", dev: devBuild && state.info.devAuth, ...(state.note ? { note: state.note } : {}) };
  }
  if (elsewhere) return { kind: "elsewhere", organization: elsewhere };
  if (share === undefined) return { kind: "loading" };
  if (share === null) return { kind: "unpublished" };
  return { kind: "published", share, changed: !!published && boardDigest(published) !== boardDigest(local) };
}
