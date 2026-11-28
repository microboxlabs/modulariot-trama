import { aiFetch, readError } from "../http";

/** Lists models with the given headers; the cheapest documented read-only call for each provider. */
export async function countModels(
  url: string,
  headers: Record<string, string>,
  pick: (body: unknown) => unknown[] | undefined,
  signal?: AbortSignal,
): Promise<{ models: number }> {
  const res = await aiFetch(url, { headers, signal });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error("La clave no es válida o no tiene permisos.");
    throw new Error(await readError(res));
  }
  return { models: pick(await res.json())?.length ?? 0 };
}

export const field = (key: string) => (body: unknown) => {
  const v = (body as Record<string, unknown> | null)?.[key];
  return Array.isArray(v) ? v : undefined;
};
