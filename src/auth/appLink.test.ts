import { describe, expect, it, vi } from "vitest";
import { callbackChannel, type ListenLinks, type Loopback } from "./appLink";
import { awaitCallback } from "./login";
import { authorizationUrl, newPending, redeemCallback, type Fetcher } from "./oidc";

vi.stubGlobal("window", globalThis);

const LINK = "com.microboxlabs.trama://callback";
const config = { issuer: "https://id.example.com/", clientId: "trama-desktop" };
const as = { issuer: config.issuer, authorization_endpoint: "https://id.example.com/authorize", token_endpoint: "https://id.example.com/oauth/token" };
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const now = () => Math.floor(Date.now() / 1000);

/** The deep-link plugin's event, emitted by the test. */
function links() {
  const handlers = new Set<(urls: string[]) => void>();
  const listen: ListenLinks = async (h) => {
    handlers.add(h);
    return () => handlers.delete(h);
  };
  return { listen, emit: (...urls: string[]) => handlers.forEach((h) => h(urls)), listeners: () => handlers.size };
}

const noLoopback = vi.fn(async (): Promise<Loopback> => {
  throw new Error("loopback");
});

describe("sign-in return on the app's scheme, in builds without a sharing server", () => {
  it("completes with the link carrying the flow's state and redeems its code", async () => {
    const bus = links();
    const channel = await callbackChannel(LINK, null, noLoopback, async () => bus.listen);
    const pending = await newPending(channel.redirectUri);
    const url = await awaitCallback(channel.onUrl(pending.state), async () => bus.emit(`${LINK}?code=c-1&state=${pending.state}`), new AbortController().signal);
    expect(noLoopback).not.toHaveBeenCalled();
    expect(bus.listeners()).toBe(0);

    const idToken = `${b64({ alg: "RS256" })}.${b64({ iss: config.issuer, aud: config.clientId, sub: "u-1", iat: now(), exp: now() + 600, nonce: pending.nonce })}.c2ln`;
    const bodies: URLSearchParams[] = [];
    const fetcher = (async (_: unknown, init?: RequestInit) => {
      bodies.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ access_token: "a", token_type: "Bearer", id_token: idToken }), { headers: { "content-type": "application/json" } });
    }) as unknown as Fetcher;
    expect((await redeemCallback(as, config, url, pending, fetcher)).idToken).toBe(idToken);
    expect(bodies[0].get("code")).toBe("c-1");
    expect(bodies[0].get("redirect_uri")).toBe(LINK);
  });

  it("ignores a link with another state or another path, and any repeat", async () => {
    const bus = links();
    const channel = await callbackChannel(LINK, null, noLoopback, async () => bus.listen);
    const handler = vi.fn();
    const off = await channel.onUrl("st-1")(handler);
    bus.emit(`${LINK}?code=x&state=st-2`, `${LINK}?code=x`, `${LINK}/other?code=x&state=st-1`, `com.evil://callback?code=x&state=st-1`);
    expect(handler).not.toHaveBeenCalled();
    bus.emit(`${LINK}?code=ok&state=st-1`, `${LINK}?code=again&state=st-1`);
    bus.emit(`${LINK}?code=again&state=st-1`);
    expect(handler.mock.calls).toEqual([[`${LINK}?code=ok&state=st-1`]]);
    off();
  });

  it("drops links that arrive with no sign-in in progress", async () => {
    const bus = links();
    const channel = await callbackChannel(LINK, null, noLoopback, async () => bus.listen);
    bus.emit(`${LINK}?code=x&state=st-1`);
    expect(bus.listeners()).toBe(0);
    const ctl = new AbortController();
    const waiting = awaitCallback(channel.onUrl("st-1"), async () => ctl.abort(), ctl.signal);
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(bus.listeners()).toBe(0);
  });

  it("rejects the code when the state does not match the flow", async () => {
    const pending = await newPending(LINK);
    const fetcher = vi.fn() as unknown as Fetcher;
    await expect(redeemCallback(as, config, `${LINK}?code=x&state=other`, pending, fetcher)).rejects.toThrow("no corresponde");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

const SHARE = "https://share.example";
const PAGE = `${SHARE}/desktop/callback`;

/** The token endpoint, answering with an ID token for `nonce`; it keeps each request body. */
function tokenEndpoint(nonce: string) {
  const bodies: URLSearchParams[] = [];
  const idToken = `${b64({ alg: "RS256" })}.${b64({ iss: config.issuer, aud: config.clientId, sub: "u-1", iat: now(), exp: now() + 600, nonce })}.c2ln`;
  const fetcher = (async (_: unknown, init?: RequestInit) => {
    bodies.push(new URLSearchParams(String(init?.body)));
    return new Response(JSON.stringify({ access_token: "a", token_type: "Bearer", id_token: idToken }), { headers: { "content-type": "application/json" } });
  }) as unknown as Fetcher;
  return { fetcher, bodies, idToken };
}

describe("release builds with a sharing server", () => {
  it("send the provider back to the server's page and redeem the code from the scheme link with that same https redirect_uri", async () => {
    const bus = links();
    const channel = await callbackChannel(LINK, SHARE, noLoopback, async () => bus.listen);
    expect(channel.redirectUri).toBe(PAGE);
    const pending = await newPending(channel.redirectUri);
    expect(authorizationUrl(as, config, pending).searchParams.get("redirect_uri")).toBe(PAGE);

    const handler = vi.fn();
    const off = await channel.onUrl(pending.state)(handler);
    bus.emit(`${PAGE}?code=x&state=${pending.state}`);
    expect(handler).not.toHaveBeenCalled();
    off();

    const url = await awaitCallback(channel.onUrl(pending.state), async () => bus.emit(`${LINK}?code=c-1&state=${pending.state}`), new AbortController().signal);
    const token = tokenEndpoint(pending.nonce);
    expect((await redeemCallback(as, config, url, pending, token.fetcher)).idToken).toBe(token.idToken);
    expect(token.bodies[0].get("code")).toBe("c-1");
    expect(token.bodies[0].get("redirect_uri")).toBe(PAGE);
  });

  it("show the provider's refusal forwarded by the page", async () => {
    const pending = await newPending(PAGE);
    const fetcher = vi.fn() as unknown as Fetcher;
    await expect(redeemCallback(as, config, `${LINK}?error=access_denied&error_description=Sin%20permiso&state=${pending.state}`, pending, fetcher)).rejects.toThrow("Sin permiso");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("debug builds", () => {
  it("keep the loopback server when the app reports no scheme", async () => {
    const cancel = vi.fn(async () => {});
    const listen = vi.fn();
    const channel = await callbackChannel(null, "https://share.example", async () => ({ open: async () => ({ port: 47631, redirectUri: "http://127.0.0.1:47631/callback" }), onUrl: vi.fn(), cancel }), listen);
    expect(channel.redirectUri).toBe("http://127.0.0.1:47631/callback");
    expect(listen).not.toHaveBeenCalled();
    channel.close();
    expect(cancel).toHaveBeenCalledWith(47631);
  });
});
