import type { Provider } from "../types";
import { countModels, field } from "./shared";

export interface ClaudeApps {
  code: {
    version?: string;
    loggedIn: boolean;
    authMethod?: string;
    email?: string;
    orgName?: string;
    subscription?: string;
  } | null;
  desktop: boolean;
}

export async function detectClaudeApps(): Promise<ClaudeApps> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ClaudeApps>("claude_detect");
}

export const claude: Provider = {
  id: "claude",
  name: "Claude",
  kinds: ["subscription", "api"],
  subscription: { mode: "local-app" },
  keyHint: "sk-ant-…",
  validateKey: (key, signal) =>
    countModels(
      "https://api.anthropic.com/v1/models",
      { "x-api-key": key, "anthropic-version": "2023-06-01" },
      field("data"),
      signal,
    ),
};
