export class RecipeError extends Error {
  constructor(readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const textOf = (v: unknown) => (typeof v === "string" ? v : "");

/** The code and message of a failure: a RecipeError, a tool error reply, a coded command error or anything else. */
export function codedError(e: unknown): { code: string; message: string } {
  if (e instanceof RecipeError) return { code: e.code, message: e.message };
  const reply = isObj(e) && isObj(e.reply) && isObj(e.reply.error) ? e.reply.error : null;
  if (reply && typeof reply.code === "string") return { code: reply.code, message: textOf(reply.message) };
  if (isObj(e) && typeof e.code === "string") return { code: e.code, message: textOf(e.message) };
  return { code: "internal", message: e instanceof Error ? e.message : String(e) };
}
