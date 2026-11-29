// What the share dialog shows, as plain functions of its inputs.
import type { BoardDoc } from "../board/document";
import type { GeneralAccess, ShareDetail } from "./contract";
import { uploadChanged, type PublishPlan } from "./plan";
import type { SharingState } from "./session";

export const ACCESS_OPTIONS: { value: GeneralAccess; label: string; hint: string }[] = [
  { value: "solo_yo", label: "Solo tú", hint: "Tú y las personas que invites" },
  { value: "organizacion", label: "Tu organización", hint: "Quien inicie sesión en tu organización" },
  { value: "enlace", label: "Cualquiera con el enlace", hint: "Sin iniciar sesión" },
];

export const LINK_WARNING = "Cualquier persona que tenga el enlace verá la pizarra y sus datos, sin iniciar sesión.";

export function whoCanOpen(access: GeneralAccess, invites: number): string {
  if (access === "enlace") return "Cualquiera con el enlace puede abrirla.";
  const invited = invites === 1 ? "la persona invitada" : "las personas invitadas";
  if (access === "organizacion") return invites ? `Tu organización y ${invited} pueden abrir el enlace.` : "Tu organización puede abrir el enlace.";
  return invites ? `Solo tú y ${invited} pueden abrir el enlace.` : "Solo tú puedes abrir el enlace.";
}

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;.]+$/;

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

const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

export function ago(iso: string, now = Date.now()): string {
  const s = (Date.parse(iso) - now) / 1000;
  if (Math.abs(s) < 60) return "hace un momento";
  if (Math.abs(s) < 3600) return relative.format(Math.round(s / 60), "minute");
  if (Math.abs(s) < 86400) return relative.format(Math.round(s / 3600), "hour");
  return relative.format(Math.round(s / 86400), "day");
}

export const statusLine = (share: Pick<ShareDetail, "version" | "updatedAt">, now = Date.now()) => `Publicado · versión ${share.version} · ${ago(share.updatedAt, now)}`;

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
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
  | { kind: "published"; share: ShareDetail; changed: boolean };

/** `share`: undefined while it loads, null when the board is not shared. `published`: the document of the current version. */
export function screenOf(state: SharingState, share: ShareDetail | null | undefined, local: BoardDoc, published: BoardDoc | null | undefined, devBuild: boolean): Screen {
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
  if (share === undefined) return { kind: "loading" };
  if (share === null) return { kind: "unpublished" };
  return { kind: "published", share, changed: !!published && boardDigest(published) !== boardDigest(local) };
}

/** A republish asks again only when it would send other connections or credentials. */
export const republishNeedsConfirm = (plan: PublishPlan, share: Pick<ShareDetail, "connections">) => uploadChanged(plan, share);
