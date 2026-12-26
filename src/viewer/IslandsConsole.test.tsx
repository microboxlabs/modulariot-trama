// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMINS_ONLY } from "../platform/islands";
import { forgetToken, keepToken } from "./auth";
import { IslandsConsole, pickOrganization } from "./IslandsConsole";

const PLATFORM = "https://plataforma.example.com";
const ISLANDS = "/api/v1/orgs/planta-norte/trama/islands";

const raw = (over: Record<string, unknown> = {}) => ({
  id: "i1",
  name: "Bodega Sur",
  placement: "CUSTOMER_NETWORK",
  status: "ENROLLED",
  online: true,
  transport: "http",
  version: "0.2.4",
  lastSeenAt: new Date().toISOString(),
  connections: [],
  ...over,
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function fakePlatform({ islands = [raw()], listStatus = 200, scopesStatus = 200 }: { islands?: unknown[]; listStatus?: number; scopesStatus?: number } = {}) {
  const calls: Call[] = [];
  let items = islands;
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const fetcher = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const path = url.replace(PLATFORM, "");
    calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path === "/api/v1/me/scopes") return scopesStatus === 200 ? json(200, [{ slug: "planta-norte", displayName: "Planta Norte", role: "ADMIN" }]) : json(scopesStatus, {});
    if (path === ISLANDS && method === "GET") return listStatus === 200 ? json(200, { items }) : json(listStatus, { error: "forbidden" });
    if (path === ISLANDS && method === "POST") {
      const created = raw({ id: "i2", name: "Nube Norte", status: "PENDING", online: false, transport: null, version: null });
      items = [created, ...items];
      return json(201, { island: created, enrollment: { token: "mti_clave-de-prueba", expiresAt: "2027-01-02T15:00:00Z" } });
    }
    if (path === `${ISLANDS}/i1/restart`) return new Response(null, { status: 204 });
    if (path === `${ISLANDS}/i1` && method === "DELETE") {
      items = items.filter((i) => (i as { id: string }).id !== "i1");
      return new Response(null, { status: 204 });
    }
    return json(404, {});
  });
  return { calls, fetcher };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  keepToken("token-de-prueba", Date.now() + 3_600_000);
  localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  forgetToken();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

async function mount(fetcher: ReturnType<typeof fakePlatform>["fetcher"], onExpired = vi.fn()) {
  vi.stubGlobal("fetch", fetcher);
  await act(async () => root.render(<IslandsConsole platform={PLATFORM} onExpired={onExpired} actions={null} />));
  await settle();
  await settle();
  return onExpired;
}

const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);

async function click(target: HTMLElement | null | undefined) {
  await act(async () => target!.click());
  await settle();
  await settle();
}

describe("the islands console", () => {
  it("lists the organisation's islands with how each one connects", async () => {
    const { fetcher } = fakePlatform();
    await mount(fetcher);
    expect(host.querySelector(".console-org")?.textContent).toBe("Planta Norte");
    const item = host.querySelector(".island-item")!.textContent;
    expect(item).toContain("Bodega Sur");
    expect(item).toContain("Conectada");
    expect(item).toContain("Versión 0.2.4");
    expect(item).toContain("Por HTTP: consulta a la plataforma cada 30 s");
  });

  it("creates an island and shows its install command once", async () => {
    const { fetcher, calls } = fakePlatform();
    await mount(fetcher);
    const input = host.querySelector<HTMLInputElement>(".console-new input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Nube Norte");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Crear isla"));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ name: "Nube Norte", placement: "CUSTOMER_NETWORK" });
    const command = host.querySelector(".island-command")!.textContent!;
    expect(command).toContain("docker run -d --name trama-island --restart unless-stopped -v trama-island:/data");
    expect(command).toContain(`TRAMA_PLATFORM_URL=${PLATFORM}`);
    expect(command).toContain("TRAMA_ISLAND_ENROLLMENT=mti_clave-de-prueba");
    await click(button("Listo"));
    expect(host.querySelector(".island-command")).toBeNull();
    expect(host.textContent).toContain("Esperando el alta");
    expect(button("Nueva clave de alta")).toBeDefined();
  });

  it("restarts and removes an island", async () => {
    const { fetcher, calls } = fakePlatform();
    await mount(fetcher);
    await click(button("Reiniciar"));
    expect(calls.some((c) => c.method === "POST" && c.path === `${ISLANDS}/i1/restart`)).toBe(true);
    expect(host.querySelector("output")?.textContent).toBe("Reinicio pedido: la isla lo recibe en su próxima consulta, dentro de 30 s.");
    await click(button("Quitar"));
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("no se puede deshacer");
    await click(button("Quitar isla"));
    expect(calls.some((c) => c.method === "DELETE" && c.path === `${ISLANDS}/i1`)).toBe(true);
    expect(host.querySelector(".island-item")).toBeNull();
  });

  it("offers a new enrollment key only for islands the customer installs", async () => {
    const { fetcher } = fakePlatform({ islands: [raw({ status: "PENDING", online: false, placement: "MICROBOXLABS_CLOUD" })] });
    await mount(fetcher);
    expect(host.textContent).toContain("Bodega Sur");
    expect(button("Nueva clave de alta")).toBeUndefined();
  });

  it("asks to sign in again when the session ran out", async () => {
    const { fetcher } = fakePlatform();
    const onExpired = await mount(fetcher);
    forgetToken();
    await click(button("Reiniciar"));
    expect(onExpired).toHaveBeenCalled();
  });

  it("tells a member who is not an administrator why the list is closed", async () => {
    const { fetcher } = fakePlatform({ listStatus: 403 });
    await mount(fetcher);
    expect(host.textContent).toContain(ADMINS_ONLY);
    expect(host.querySelector(".console-new")).toBeNull();
  });

  it("asks to sign in again when the platform refuses the session", async () => {
    const { fetcher } = fakePlatform({ scopesStatus: 401 });
    const expired = await mount(fetcher);
    expect(expired).toHaveBeenCalled();
  });
});

describe("pickOrganization", () => {
  const orgs = [
    { slug: "planta-norte", name: "Planta Norte" },
    { slug: "planta-sur", name: "Planta Sur" },
  ];
  it("keeps the remembered organisation while the person still belongs to it", () => {
    expect(pickOrganization(orgs, "planta-sur")).toBe("planta-sur");
    expect(pickOrganization(orgs, "otra")).toBe("planta-norte");
    expect(pickOrganization(orgs, null)).toBe("planta-norte");
    expect(pickOrganization([], "planta-sur")).toBeNull();
  });
});
