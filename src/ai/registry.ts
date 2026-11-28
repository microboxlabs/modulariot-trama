import { claude } from "./providers/claude";
import { copilot } from "./providers/copilot";
import { gemini } from "./providers/gemini";
import { openai } from "./providers/openai";
import { xai } from "./providers/xai";
import type { Provider, ProviderId } from "./types";

export const PROVIDERS: Provider[] = [claude, openai, gemini, xai, copilot];

export function provider(id: ProviderId): Provider {
  const p = PROVIDERS.find((x) => x.id === id);
  if (!p) throw new Error(`Proveedor desconocido: ${id}`);
  return p;
}
