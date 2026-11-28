import { isDesktop } from "../storage/storage";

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
  if (!isDesktop()) return { code: null, desktop: false };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ClaudeApps>("claude_detect");
}
