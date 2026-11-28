const PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bxai-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bgh[opusr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\boaiapp_[A-Za-z0-9_-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
];
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

/** Removes known secrets and anything that looks like a key or token from text shown to the person. */
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("[oculto]");
  out = out.replace(BEARER, "$1 [oculto]");
  for (const p of PATTERNS) out = out.replace(p, "[oculto]");
  return out;
}

export function errorText(e: unknown, secrets: string[] = []): string {
  const raw = e instanceof Error ? e.message : String(e);
  return redact(raw, secrets).slice(0, 300);
}
