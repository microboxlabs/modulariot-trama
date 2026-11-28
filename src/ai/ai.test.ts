import * as oauth from "oauth4webapi";
import { describe, expect, it, vi } from "vitest";
import { AiConnections, type ActiveRef, type Prefs } from "./connections";
import { SIWC, buildSiwcRequest, grantsPlanUsage, issuedClientId } from "./providers/openai-siwc";
import { redact, errorText } from "./redact";
import { PROVIDERS, provider } from "./registry";
import { MemorySecrets } from "./secrets";
import type { Provider } from "./types";

vi.mock("../storage/storage", () => ({ isDesktop: () => false }));

function memPrefs(): Prefs & { value: ActiveRef | null } {
  return {
    value: null,
    get() {
      return this.value;
    },
    set(ref) {
      this.value = ref;
    },
  };
}

function fakeProvider(over: Partial<Provider> = {}): Provider {
  return {
    id: "openai",
    name: "Fake",
    kinds: ["subscription", "api"],
    subscription: { mode: "oauth", configured: true, requirement: "" },
    signIn: async (_s, progress) => {
      progress({ userCode: "ABCD-1234", verificationUri: "https://example.test/device" });
      return { account: "ana@example.test", plan: "Plus", secret: "tok_secret_value" };
    },
    validateKey: async (key) => {
      if (key !== "sk-good-key-1234567890") throw new Error(`invalid key ${key}`);
      return { models: 3 };
    },
    ...over,
  };
}

describe("registry", () => {
  it("lists the five providers once each", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["claude", "openai", "gemini", "xai", "copilot"]);
    expect(provider("xai").name).toBe("xAI (Grok)");
  });

  it("offers subscription sign-in only where a documented third-party path exists", () => {
    expect(provider("claude").subscription.mode).toBe("local-app");
    expect(provider("openai").subscription.mode).toBe("oauth");
    expect(provider("copilot").subscription.mode).toBe("oauth");
    expect(provider("gemini").subscription.mode).toBe("none");
    expect(provider("xai").subscription.mode).toBe("none");
    expect(provider("copilot").kinds).toEqual(["subscription"]);
    for (const p of PROVIDERS) if (p.kinds.includes("api")) expect(p.validateKey).toBeTypeOf("function");
  });

  it("enables OpenAI plan usage and Copilot only through build configuration", () => {
    const sub = (id: "openai" | "copilot") => provider(id).subscription as { configured: boolean };
    expect(sub("openai").configured).toBe(import.meta.env.TRAMA_OPENAI_PLAN_USAGE === "enabled");
    expect(sub("copilot").configured).toBe(!!import.meta.env.TRAMA_GITHUB_CLIENT_ID);
  });
});

describe("AiConnections", () => {
  it("goes connecting → connected on subscription sign-in and stores the secret", async () => {
    const secrets = new MemorySecrets();
    const prefs = memPrefs();
    const c = new AiConnections([fakeProvider()], secrets, prefs);
    const seen: string[] = [];
    c.subscribe(() => seen.push(c.state("openai", "subscription").status));
    await c.connectSubscription("openai");
    expect(seen).toEqual(["connecting", "connecting", "connected", "connected"]);
    expect(c.state("openai", "subscription")).toEqual({ status: "connected", account: "ana@example.test", plan: "Plus" });
    expect(JSON.parse((await secrets.read("openai", "subscription"))!).secret).toBe("tok_secret_value");
    expect(prefs.value).toEqual({ provider: "openai", kind: "subscription" });
    expect(c.activeLabel()).toBe("Fake · Plus");
  });

  it("ends in error with the secret removed from the message", async () => {
    const c = new AiConnections(
      [fakeProvider({ signIn: async () => { throw new Error("denied for Bearer abcdefghijkl123"); } })],
      new MemorySecrets(),
      memPrefs(),
    );
    await c.connectSubscription("openai");
    expect(c.state("openai", "subscription")).toEqual({ status: "error", message: "denied for Bearer [oculto]" });
  });

  it("returns to disconnected when the sign-in is cancelled", async () => {
    const c = new AiConnections(
      [
        fakeProvider({
          signIn: (signal) =>
            new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
        }),
      ],
      new MemorySecrets(),
      memPrefs(),
    );
    const run = c.connectSubscription("openai");
    expect(c.state("openai", "subscription").status).toBe("connecting");
    c.cancel("openai", "subscription");
    await run;
    expect(c.state("openai", "subscription").status).toBe("disconnected");
  });

  it("validates a key without storing it, then stores it on save", async () => {
    const secrets = new MemorySecrets();
    const c = new AiConnections([fakeProvider()], secrets, memPrefs());
    await expect(c.validateKey("openai", " sk-good-key-1234567890 ")).resolves.toEqual({ models: 3 });
    expect(await secrets.read("openai", "api")).toBeNull();
    await c.saveKey("openai", "sk-good-key-1234567890");
    expect(c.state("openai", "api")).toEqual({ status: "connected", account: undefined, plan: "API" });
    expect(c.activeLabel()).toBe("Fake · API");
  });

  it("never echoes a rejected key", async () => {
    const c = new AiConnections([fakeProvider()], new MemorySecrets(), memPrefs());
    await expect(c.validateKey("openai", "my-wrong-key-value")).rejects.toThrow("invalid key [oculto]");
  });

  it("disconnect removes the secret and clears the active choice", async () => {
    const secrets = new MemorySecrets();
    const prefs = memPrefs();
    const c = new AiConnections([fakeProvider()], secrets, prefs);
    await c.saveKey("openai", "sk-good-key-1234567890");
    await c.disconnect("openai", "api");
    expect(await secrets.read("openai", "api")).toBeNull();
    expect(c.state("openai", "api").status).toBe("disconnected");
    expect(prefs.value).toBeNull();
    expect(c.activeLabel()).toBeNull();
  });

  it("restores connections from the secret store and drops a stale active choice", async () => {
    const secrets = new MemorySecrets();
    await secrets.write("openai", "api", JSON.stringify({ v: 1, secret: "{}", plan: "API" }));
    const prefs = memPrefs();
    prefs.value = { provider: "openai", kind: "subscription" };
    const c = new AiConnections([fakeProvider()], secrets, prefs);
    await c.load();
    expect(c.state("openai", "api").status).toBe("connected");
    expect(c.getSnapshot().active).toBeNull();
    c.setActive({ provider: "openai", kind: "subscription" });
    expect(c.getSnapshot().active).toBeNull();
    c.setActive({ provider: "openai", kind: "api" });
    expect(c.activeLabel()).toBe("Fake · API");
  });
});

describe("Sign in with ChatGPT request", () => {
  it("builds the documented registration URL with PKCE S256", async () => {
    const req = await buildSiwcRequest({ port: 51234, hostId: "trama-host-1", appName: "ModularIoT Trama" });
    const url = new URL(req.url);
    expect(url.origin + url.pathname).toBe(SIWC.authorize);
    const p = Object.fromEntries(url.searchParams);
    expect(p).toMatchObject({
      client_id: "dynamic_agent_client",
      ext_agent_host_id: "trama-host-1",
      agent_name_hint: "ModularIoT Trama",
      response_type: "code",
      redirect_uri: "http://127.0.0.1:51234/auth/callback",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1",
      code_challenge_method: "S256",
      state: req.state,
      nonce: req.nonce,
    });
    expect(p.code_challenge).toBe(await oauth.calculatePKCECodeChallenge(req.verifier));
    expect(p.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("reuses a saved client id and omits the name hint on reauthorization", async () => {
    const req = await buildSiwcRequest({ port: 1, hostId: "h", appName: "T", savedClientId: "oaiapp_saved" });
    const p = new URL(req.url).searchParams;
    expect(p.get("client_id")).toBe("oaiapp_saved");
    expect(p.has("agent_name_hint")).toBe(false);
  });

  it("takes the issued client id from the registration callback and rejects a mismatch", async () => {
    const first = await buildSiwcRequest({ port: 1, hostId: "h", appName: "T" });
    expect(issuedClientId(new URL("http://127.0.0.1:1/auth/callback?code=c&client_id=oaiapp_new"), first)).toBe("oaiapp_new");
    expect(() => issuedClientId(new URL("http://127.0.0.1:1/auth/callback?code=c"), first)).toThrow();
    const again = await buildSiwcRequest({ port: 1, hostId: "h", appName: "T", savedClientId: "oaiapp_a" });
    expect(issuedClientId(new URL("http://127.0.0.1:1/auth/callback?code=c"), again)).toBe("oaiapp_a");
    expect(() => issuedClientId(new URL("http://127.0.0.1:1/auth/callback?client_id=oaiapp_b"), again)).toThrow();
  });

  it("requires the plan-usage scope in the grant", () => {
    expect(grantsPlanUsage("openid email chatgpt.tokens.use.direct")).toBe(true);
    expect(grantsPlanUsage("openid email")).toBe(false);
    expect(grantsPlanUsage(undefined)).toBe(false);
  });
});

describe("redact", () => {
  it("hides known secrets and key-shaped strings", () => {
    const text =
      "sk-proj-abcdefghij xai-ABCDEFGHIJKL AIzaSyA1234567890abcdefghijk gho_ABCDEFGHIJKLMNOPQRST " +
      "github_pat_ABCDEFGHIJKLMNOPQRSTUV eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig Authorization: Bearer abc.def.ghi-123";
    const out = redact(text);
    expect(out).not.toMatch(/abcdefghij|ABCDEFGHIJKL|AIzaSy|gho_A|github_pat_A|eyJ|abc\.def/);
    expect(out).toContain("Bearer [oculto]");
  });

  it("hides an explicit secret wherever it appears and keeps the rest", () => {
    expect(redact("key plain-secret-1 rejected", ["plain-secret-1"])).toBe("key [oculto] rejected");
    expect(errorText(new Error("x".repeat(500))).length).toBe(300);
  });
});
