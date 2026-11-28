import type { Provider } from "../types";
import { countModels, field } from "./shared";

export const gemini: Provider = {
  id: "gemini",
  name: "Gemini",
  kinds: ["api"],
  subscription: {
    mode: "none",
    reason: "Google no documenta un acceso para apps de terceros a los planes de Google AI; solo claves de la API de Gemini.",
  },
  keyHint: "AIza…",
  validateKey: (key, signal) =>
    countModels(
      "https://generativelanguage.googleapis.com/v1beta/models",
      { "x-goog-api-key": key },
      field("models"),
      signal,
    ),
};
