import type { Provider } from "../types";
import { countModels, field } from "./shared";

export const xai: Provider = {
  id: "xai",
  name: "xAI (Grok)",
  kinds: ["api"],
  subscription: {
    mode: "none",
    reason: "La documentación de xAI no ofrece un inicio de sesión de SuperGrok para apps de terceros; solo claves de API.",
  },
  keyHint: "xai-…",
  validateKey: (key, signal) =>
    countModels("https://api.x.ai/v1/models", { Authorization: `Bearer ${key}` }, field("data"), signal),
};
