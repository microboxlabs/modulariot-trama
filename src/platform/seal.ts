// Seals a connection or the board-server key for an island with the native commands; only sealed bytes reach the webview.
import { isDesktop } from "../storage/storage";

export interface Sealer {
  /** The connection with its credential, sealed with the island's key. */
  connection(connectionId: string, publicKey: string): Promise<{ type: string; sealed: string }>;
  /** `{url, token}` of the island's runner on the sharing server, sealed with the island's key. */
  boardServer(url: string, token: string, publicKey: string): Promise<{ sealed: string }>;
}

export class SealError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(command: string, args: Record<string, string>): Promise<T> {
  if (!isDesktop()) throw new SealError("unsupported", "Cifrar para una isla necesita la app de escritorio.");
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    const failure = e as { code?: unknown; message?: unknown } | null;
    const code = typeof failure?.code === "string" ? failure.code : "internal";
    throw new SealError(code, typeof failure?.message === "string" ? failure.message : String(e));
  }
}

export const nativeSealer: Sealer = {
  connection: (connectionId, publicKey) => call("island_seal_connection", { connectionId, publicKey }),
  boardServer: (url, token, publicKey) => call("island_seal_board_server", { url, token, publicKey }),
};
