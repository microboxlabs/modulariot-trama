export type ProviderId = "claude" | "openai" | "gemini" | "xai" | "copilot";
export type Kind = "subscription" | "api";

export type ConnState =
  | { status: "disconnected" }
  | { status: "connecting"; userCode?: string; verificationUri?: string }
  | { status: "connected"; account?: string; plan?: string }
  | { status: "error"; message: string };

/** What a provider offers for subscription sign-in in this build. */
export type SubscriptionSupport =
  | { mode: "oauth"; configured: boolean; requirement: string }
  | { mode: "local-app" }
  | { mode: "none"; reason: string };

export interface Connected {
  account?: string;
  plan?: string;
  /** Serialized credential for the keychain; never shown or logged. */
  secret: string;
}

export interface Progress {
  userCode?: string;
  verificationUri?: string;
}

export interface Provider {
  id: ProviderId;
  name: string;
  kinds: Kind[];
  subscription: SubscriptionSupport;
  /** Short placeholder for the key field, e.g. "sk-…". */
  keyHint?: string;
  apiNote?: string;
  signIn?(signal: AbortSignal, progress: (p: Progress) => void): Promise<Connected>;
  validateKey?(key: string, signal?: AbortSignal): Promise<{ models: number }>;
}
