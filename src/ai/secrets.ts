import { isDesktop } from "../storage/storage";
import type { Kind, ProviderId } from "./types";

export interface SecretStore {
  read(provider: ProviderId, kind: Kind): Promise<string | null>;
  write(provider: ProviderId, kind: Kind, value: string): Promise<void>;
  remove(provider: ProviderId, kind: Kind): Promise<void>;
}

const name = (provider: ProviderId, kind: Kind) => `ai.${provider}.${kind}`;

class KeychainSecrets implements SecretStore {
  private invoke = () => import("@tauri-apps/api/core").then((m) => m.invoke);
  async read(provider: ProviderId, kind: Kind) {
    return (await this.invoke())<string | null>("secret_read", { name: name(provider, kind) });
  }
  async write(provider: ProviderId, kind: Kind, value: string) {
    await (await this.invoke())("secret_write", { name: name(provider, kind), value });
  }
  async remove(provider: ProviderId, kind: Kind) {
    await (await this.invoke())("secret_delete", { name: name(provider, kind) });
  }
}

/** Browser dev build: secrets last until the page reloads. */
export class MemorySecrets implements SecretStore {
  private map = new Map<string, string>();
  async read(provider: ProviderId, kind: Kind) {
    return this.map.get(name(provider, kind)) ?? null;
  }
  async write(provider: ProviderId, kind: Kind, value: string) {
    this.map.set(name(provider, kind), value);
  }
  async remove(provider: ProviderId, kind: Kind) {
    this.map.delete(name(provider, kind));
  }
}

export const createSecretStore = (): SecretStore => (isDesktop() ? new KeychainSecrets() : new MemorySecrets());
