// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../../dashboard/server";
import { ADMINS_ONLY, dockerCommand, IslandError, islandMessage, type Island, type IslandsApi, type PlanVersion, type Run } from "../../platform/islands";
import type { Sealer } from "../../platform/seal";
import type { CatalogRecipe } from "../../recipes/types";
import { ShareError } from "../../sharing/api";
import type { CreatedRunner } from "../../sharing/contract";
import { REFRESH_MS } from "./IslandPage";
import { Islands } from "./Islands";
import { choices } from "./PlanRecipes";

const listConnections = vi.hoisted(() =>
  vi.fn(async () => [
    { id: "c_ventas", name: "Ventas", type: "POSTGRESQL", target: "db.ejemplo.com:5432/ventas", credential: null },
    { id: "c_mapa", name: "Mapa", type: "MAPBOX", target: "", credential: null },
  ]),
);

vi.mock("../../dashboard/server", async (original) => ({
  ...(await original<typeof import("../../dashboard/server")>()),
  localServer: () => ({ listConnections: listConnections as unknown as () => Promise<Connection[]> }),
}));

const PLATFORM = "https://plataforma.example.com";
const KEY = "k".repeat(43);
const KEY_ID = "a1a1a1a1a1a1a1a1";
const NEW_KEY = "n".repeat(43);
const NEW_KEY_ID = "b2b2b2b2b2b2b2b2";
const RUNNER = "R".repeat(22);
const NEW_RUNNER = "N".repeat(22);

const RECIPE: CatalogRecipe = {
  id: "ventas-cobro",
  version: "1.0.0",
  title: "Ventas a cobro",
  summary: "",
  questions: [],
  systems: [
    { role: "erp", type: "POSTGRESQL", label: "ERP", requires: [] },
    { role: "extracto", type: "FILE", label: "Extracto bancario", requires: [] },
  ],
  parameters: [{ name: "desde", type: "date", title: "Desde", default: "2026-01-01" }],
  tables: [],
  boards: [],
  controls: [],
  readme: "",
};

const STOCK: CatalogRecipe = { ...RECIPE, id: "stock", title: "Stock", systems: [], parameters: [] };

const island = (over: Partial<Island> = {}): Island => ({
  id: "i1",
  name: "Bodega",
  placement: "CUSTOMER_NETWORK",
  status: "ENROLLED",
  online: true,
  transport: null,
  lastSeenAt: "2026-12-24T11:59:30Z",
  enrolledAt: "2026-12-20T10:00:00Z",
  createdAt: "2026-12-20T09:00:00Z",
  version: "0.1.0",
  encryptionKey: KEY,
  encryptionKeyId: KEY_ID,
  plan: null,
  health: null,
  connections: [],
  boardServer: { runnerId: RUNNER, encryptionKeyId: KEY_ID, updatedAt: null },
  effective: { plan: null, connections: [{ name: "erp-local", type: "POSTGRESQL", source: "install", host: "db.local", usable: true }], tables: [], boardServer: "connected" },
  lastRun: null,
  ...over,
});

const failedRun: Run = {
  id: "r1",
  recipe: "ventas-cobro",
  requestId: null,
  startedAt: "2026-12-24T11:50:00Z",
  finishedAt: "2026-12-24T11:51:00Z",
  status: "error",
  seconds: 60,
  rowsRead: null,
  tables: [],
  findingsOpen: null,
  error: { code: "file_missing", stage: "source", message: null },
};

function fake(start: Island[], plan: PlanVersion | null = null) {
  const state = { islands: start, plan };
  const find = (id: string) => {
    const found = state.islands.find((i) => i.id === id);
    if (!found) throw new IslandError(404, "not_found", islandMessage(404, "not_found"));
    return found;
  };
  const api = {
    list: vi.fn(async () => structuredClone(state.islands)),
    create: vi.fn(async (name: string, placement: Island["placement"]) => {
      const created = island({ id: `i${state.islands.length + 1}`, name, placement, status: "PENDING", online: false, encryptionKey: null, encryptionKeyId: null, boardServer: null, effective: null });
      state.islands = [created, ...state.islands];
      return { island: created, enrollment: placement === "CUSTOMER_NETWORK" ? { token: "alta.token-de-prueba", expiresAt: null } : null };
    }),
    get: vi.fn(async (id: string) => structuredClone(find(id))),
    remove: vi.fn(async (id: string) => {
      state.islands = state.islands.filter((i) => i.id !== id);
    }),
    enroll: vi.fn(async () => ({ token: "alta.otra", expiresAt: null })),
    plan: vi.fn(async () => structuredClone(state.plan)),
    savePlan: vi.fn(async (_id: string, document: PlanVersion["document"]) => {
      const number = (state.plan?.number ?? 0) + 1;
      state.plan = { number, hash: `h${number}`, document, createdAt: null, createdBy: null };
      return { number, hash: `h${number}` };
    }),
    runNow: vi.fn(async () => ({ requestId: "q1", number: 9 })),
    putConnection: vi.fn(async (id: string, name: string, value: { type: string; sealed: string; encryptionKeyId: string }) => {
      const target = find(id);
      if (value.encryptionKeyId !== target.encryptionKeyId) throw new IslandError(409, "stale_key", islandMessage(409, "stale_key"));
      target.connections = [...target.connections.filter((c) => c.name !== name), { name, type: value.type, encryptionKeyId: value.encryptionKeyId, updatedAt: null }];
    }),
    removeConnection: vi.fn(async () => {}),
    putBoardServer: vi.fn(async (id: string, value: { runnerId: string; encryptionKeyId: string }) => {
      find(id).boardServer = { runnerId: value.runnerId, encryptionKeyId: value.encryptionKeyId, updatedAt: null };
    }),
    removeBoardServer: vi.fn(async () => {}),
    runs: vi.fn(async () => [failedRun]),
    restart: vi.fn(async () => {}),
  } satisfies IslandsApi;
  return { api, state };
}

const sealer = {
  connection: vi.fn(async (connectionId: string, publicKey: string) => ({ type: "POSTGRESQL", sealed: `sellado-${connectionId}-${publicKey[0]}` })),
  boardServer: vi.fn(async () => ({ sealed: "sellado-pizarras" })),
} satisfies Sealer;

const runners = {
  createRunner: vi.fn(async (name: string): Promise<CreatedRunner> => ({ id: NEW_RUNNER, name, createdAt: "2026-12-24T12:00:00Z", lastSeenAt: null, online: false, connections: [], token: `${NEW_RUNNER}.secreto` })),
  deleteRunner: vi.fn(async () => {}),
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

async function mount(api: IslandsApi, boards = true, catalog: () => Promise<CatalogRecipe[]> = async () => [RECIPE]) {
  await act(async () =>
    root.render(<Islands api={api} organization="acme" platform={PLATFORM} boards={boards ? { api: runners, server: "https://trama.example.com" } : null} catalog={catalog} sealer={sealer} />),
  );
  await settle();
}

const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
const labelled = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const rows = () => [...host.querySelectorAll(".island-row")].map((r) => r.getAttribute("aria-label"));

function field<T extends HTMLElement>(label: string): T {
  const found = [...host.querySelectorAll("label")].find((l) => l.textContent === label)!;
  return (found.htmlFor ? document.getElementById(found.htmlFor) : found.querySelector("input, select")) as T;
}

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function choose(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

async function click(target: HTMLElement | null | undefined) {
  await act(async () => target!.click());
  await settle();
}

async function openIsland(name: string) {
  await click(host.querySelector<HTMLButtonElement>(`.island-row[aria-label^="${name},"]`));
}

describe("Islas", () => {
  it("lists the islands and asks again every 10 s", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const plan = { number: 3, hash: "b", appliedHash: "b", applyStatus: "APPLIED" as const, applyError: null };
      const { api } = fake([
        island({ plan, lastRun: failedRun }),
        island({ id: "i2", name: "Planta", status: "PENDING", online: false, encryptionKey: null, encryptionKeyId: null, boardServer: null }),
        island({ id: "i3", name: "Nube", placement: "MICROBOXLABS_CLOUD", status: "PENDING", online: false, encryptionKey: null, encryptionKeyId: null, boardServer: null }),
      ]);
      await mount(api);
      expect(rows()).toEqual(["Bodega, Conectada", "Planta, Esperando el alta", "Nube, Microboxlabs la está instalando"]);
      expect(host.textContent).toContain("En tu red · versión 0.1.0 · Plan aplicado · Última ejecución");
      expect(host.textContent).toContain("En la nube de Microboxlabs");
      expect(api.list).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(REFRESH_MS));
      expect(api.list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a member who is not an admin that only admins manage islands", async () => {
    const { api } = fake([]);
    api.list.mockRejectedValue(new IslandError(403, "forbidden", ADMINS_ONLY));
    await mount(api);
    expect(host.textContent).toContain(ADMINS_ONLY);
    expect(button("Agregar isla")).toBeUndefined();
    expect(button("Reintentar")).toBeUndefined();
  });

  it("adds an island in the customer's network and shows its token and docker command once", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { api } = fake([]);
    await mount(api);
    await click(button("Agregar isla"));
    act(() => type(field<HTMLInputElement>("Nombre de la isla"), "  Planta  "));
    await click(button("Crear isla"));
    expect(api.create).toHaveBeenCalledWith("Planta", "CUSTOMER_NETWORK");
    const command = dockerCommand(PLATFORM, "alta.token-de-prueba");
    expect(host.querySelector(".island-command")?.textContent).toBe(command);
    expect(host.querySelector(".island-token")?.textContent).toBe("alta.token-de-prueba");
    await click(button("Copiar comando"));
    expect(writeText).toHaveBeenCalledWith(command);
    expect(button("Comando copiado")).toBeDefined();
    await click(button("Listo"));
    expect(host.textContent).not.toContain("alta.token-de-prueba");
    expect(rows()).toEqual(["Planta, Esperando el alta"]);
  });

  it("adds an island that Microboxlabs installs", async () => {
    const { api } = fake([]);
    await mount(api);
    await click(button("Agregar isla"));
    act(() => type(field<HTMLInputElement>("Nombre de la isla"), "Nube"));
    await click(host.querySelector<HTMLInputElement>('input[value="MICROBOXLABS_CLOUD"]'));
    await click(button("Crear isla"));
    expect(api.create).toHaveBeenCalledWith("Nube", "MICROBOXLABS_CLOUD");
    expect(host.textContent).toContain("Microboxlabs instala la isla. Aparece aquí cuando se conecte.");
    expect(host.querySelector(".island-command")).toBeNull();
  });

  it("gives an enrolled island a runner on the sharing server", async () => {
    const { api } = fake([island({ boardServer: null })]);
    await mount(api);
    expect(runners.createRunner).toHaveBeenCalledWith("Bodega");
    expect(sealer.boardServer).toHaveBeenCalledWith("https://trama.example.com", `${NEW_RUNNER}.secreto`, KEY);
    expect(api.putBoardServer).toHaveBeenCalledWith("i1", { runnerId: NEW_RUNNER, sealed: "sellado-pizarras", encryptionKeyId: KEY_ID });
  });

  it("seals a local connection with the island's key and sends it", async () => {
    const { api } = fake([island()]);
    await mount(api);
    await openIsland("Bodega");
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Conexión de este computador"]')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Elige una conexión de este computador", "Ventas · PostgreSQL"]);
    act(() => choose(select, "c_ventas"));
    await click(button("Enviar a la isla"));
    expect(sealer.connection).toHaveBeenCalledWith("c_ventas", KEY);
    expect(api.putConnection).toHaveBeenCalledWith("i1", "c_ventas", { type: "POSTGRESQL", sealed: "sellado-c_ventas-k", encryptionKeyId: KEY_ID });
    const list = host.querySelector('ul[aria-label="Conexiones de la isla"]')!;
    expect(list.textContent).toContain("Ventas");
    expect(list.textContent).toContain("erp-localPostgreSQL · instalada en la isla · db.local");
    expect(host.textContent).toContain("Falta un archivo (etapa: lectura)");
  });

  it("seals again a connection whose key changed, and once more when the key changes while sending", async () => {
    const { api, state } = fake([island({ encryptionKey: NEW_KEY, encryptionKeyId: NEW_KEY_ID, connections: [{ name: "c_ventas", type: "POSTGRESQL", encryptionKeyId: KEY_ID, updatedAt: null }] })]);
    await mount(api);
    await openIsland("Bodega");
    expect(host.textContent).toContain("Hay que volver a cifrarla");
    await click(button("Volver a cifrar"));
    expect(sealer.connection).toHaveBeenCalledWith("c_ventas", NEW_KEY);
    expect(api.putConnection).toHaveBeenLastCalledWith("i1", "c_ventas", { type: "POSTGRESQL", sealed: "sellado-c_ventas-n", encryptionKeyId: NEW_KEY_ID });
    expect(host.textContent).not.toContain("Hay que volver a cifrarla");

    state.islands[0].encryptionKey = KEY;
    state.islands[0].encryptionKeyId = KEY_ID;
    sealer.connection.mockClear();
    act(() => choose(host.querySelector<HTMLSelectElement>('select[aria-label="Conexión de este computador"]')!, "c_ventas"));
    await click(button("Enviar a la isla"));
    expect(sealer.connection.mock.calls).toEqual([
      ["c_ventas", NEW_KEY],
      ["c_ventas", KEY],
    ]);
    expect(api.putConnection).toHaveBeenLastCalledWith("i1", "c_ventas", { type: "POSTGRESQL", sealed: "sellado-c_ventas-k", encryptionKeyId: KEY_ID });
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("adds a recipe to the plan with its connection, file, parameter and fixed times", async () => {
    const before: PlanVersion = {
      number: 4,
      hash: "h4",
      document: { format: 1, recipes: [], requests: [{ id: "q0", recipe: "otra", at: "2026-12-24T11:00:00Z" }], limits: { concurrentRuns: 2 }, serveTables: false },
      createdAt: null,
      createdBy: null,
    };
    const { api } = fake([island({ connections: [{ name: "c_ventas", type: "POSTGRESQL", encryptionKeyId: KEY_ID, updatedAt: null }] })], before);
    await mount(api);
    await openIsland("Bodega");
    await click(button("Agregar receta"));
    act(() => choose(field<HTMLSelectElement>("Receta"), "ventas-cobro"));
    const erp = field<HTMLSelectElement>("ERP");
    expect([...erp.options].map((o) => o.value)).toEqual(["", "c_ventas", "erp-local"]);
    expect([...erp.options].map((o) => o.textContent)).toEqual(["Elige una conexión", "Ventas", "erp-local · instalada en la isla"]);
    act(() => choose(erp, "c_ventas"));
    act(() => type(field<HTMLInputElement>("Extracto bancario"), "datos/extracto.xlsx"));
    await click(button("Guardar receta"));
    expect(host.textContent).toContain("Escribe la ruta completa, desde la raíz.");
    expect(api.savePlan).not.toHaveBeenCalled();

    act(() => type(field<HTMLInputElement>("Extracto bancario"), "/datos/entrada/extracto.xlsx"));
    await click(button("A horas fijas"));
    act(() => type(field<HTMLInputElement>("Horas"), "18:00, 6:00"));
    act(() => choose(field<HTMLSelectElement>("Zona horaria"), "America/Santiago"));
    await click(button("Guardar receta"));
    expect(api.savePlan).toHaveBeenCalledWith("i1", {
      format: 1,
      recipes: [
        {
          recipe: "ventas-cobro",
          connections: { erp: "c_ventas" },
          parameters: { desde: "2026-01-01" },
          files: { extracto: "/datos/entrada/extracto.xlsx" },
          schedule: { at: ["06:00", "18:00"], timeZone: "America/Santiago" },
        },
      ],
      requests: [{ id: "q0", recipe: "otra", at: "2026-12-24T11:00:00Z" }],
      limits: { concurrentRuns: 2 },
      serveTables: false,
    });
    const list = host.querySelector('ul[aria-label="Recetas de la isla"]')!;
    expect(list.textContent).toContain("Ventas a cobro");
    expect(list.textContent).toContain("Todos los días: 06:00 y 18:00 (America/Santiago)");
  });

  it("asks the island to run a recipe now", async () => {
    const entry = { recipe: "ventas-cobro", connections: { erp: "erp-local" }, parameters: {}, files: {}, schedule: { every: "6h" } };
    const plan: PlanVersion = { number: 2, hash: "h2", document: { format: 1, recipes: [entry], requests: [], limits: {}, serveTables: false }, createdAt: null, createdBy: null };
    const { api } = fake([island()], plan);
    await mount(api);
    await openIsland("Bodega");
    expect(host.textContent).toContain("Cada 6 horas");
    await click(labelled("Correr Ventas a cobro ahora"));
    expect(api.runNow).toHaveBeenCalledWith("i1", "ventas-cobro");
    expect(host.textContent).toContain("Se pidió correr «Ventas a cobro».");
  });

  it("removes an island after the confirmation and deletes its runner", async () => {
    const { api } = fake([island(), island({ id: "i2", name: "Planta", status: "PENDING", online: false, encryptionKey: null, encryptionKeyId: null, boardServer: null })]);
    await mount(api);
    await openIsland("Bodega");
    await click(button("Quitar isla"));
    const confirm = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm.getAttribute("aria-label")).toBe("Quitar Bodega");
    expect(api.remove).not.toHaveBeenCalled();
    await click(confirm.querySelector<HTMLButtonElement>("button.danger"));
    expect(api.remove).toHaveBeenCalledWith("i1");
    expect(runners.deleteRunner).toHaveBeenCalledWith(RUNNER);
    expect(rows()).toEqual(["Planta, Esperando el alta"]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps asking to delete the runner of a removed island until it is gone", async () => {
    const { api } = fake([island()]);
    runners.deleteRunner.mockRejectedValueOnce(new Error("No se pudo contactar al servidor."));
    await mount(api);
    await openIsland("Bodega");
    await click(button("Quitar isla"));
    await click(host.querySelector<HTMLButtonElement>('[role="alertdialog"] button.danger'));
    expect(api.remove).toHaveBeenCalledWith("i1");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Se quitó «Bodega», pero no se pudo cerrar su acceso a las pizarras compartidas. No se pudo contactar al servidor. Reintentar");
    await click(button("Reintentar"));
    expect(runners.deleteRunner).toHaveBeenLastCalledWith(RUNNER);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("does not report the runner of a removed island as deleted when the sharing server does not find it", async () => {
    const { api } = fake([island()]);
    runners.deleteRunner.mockRejectedValueOnce(new ShareError(404, "not_found", "No existe."));
    await mount(api);
    await openIsland("Bodega");
    await click(button("Quitar isla"));
    await click(host.querySelector<HTMLButtonElement>('[role="alertdialog"] button.danger'));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Se quitó «Bodega», pero no se pudo cerrar su acceso a las pizarras compartidas. El servidor de pizarras compartidas no lo encuentra en tu cuenta: puede ser de otra persona. Reintentar",
    );
  });

  it("shows a list that arrives after the next refresh started, and never an older one after a newer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { api } = fake([]);
      const answers: ((list: Island[]) => void)[] = [];
      api.list.mockImplementation(() => new Promise<Island[]>((resolve) => answers.push(resolve)));
      await mount(api);
      await act(async () => vi.advanceTimersByTime(REFRESH_MS));
      await act(async () => answers[0]([island()]));
      expect(rows()).toEqual(["Bodega, Conectada"]);
      await act(async () => vi.advanceTimersByTime(REFRESH_MS));
      await act(async () => answers[2]([island({ name: "Planta" })]));
      await act(async () => answers[1]([island({ name: "Vieja" })]));
      expect(rows()).toEqual(["Planta, Conectada"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when this computer's connections or the recipe catalog do not load, and loads them again", async () => {
    const entry = { recipe: "ventas-cobro", connections: { erp: "erp-local" }, parameters: {}, files: {}, schedule: { every: "6h" } };
    const plan: PlanVersion = { number: 2, hash: "h2", document: { format: 1, recipes: [entry], requests: [], limits: {}, serveTables: false }, createdAt: null, createdBy: null };
    const { api } = fake([island()], plan);
    listConnections.mockRejectedValueOnce(new Error("Sin respuesta."));
    const catalog = vi.fn<() => Promise<CatalogRecipe[]>>().mockRejectedValueOnce(new Error("Sin catálogo.")).mockResolvedValue([RECIPE]);
    await mount(api, true, catalog);
    await openIsland("Bodega");
    expect(host.textContent).toContain("No se pudieron leer las conexiones de este computador: Sin respuesta.");
    expect(host.textContent).toContain("No se pudo leer el catálogo de recetas: Sin catálogo.");
    expect(labelled("Editar Ventas a cobro")).toBeNull();
    await click(button("Reintentar"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(labelled("Editar Ventas a cobro")).not.toBeNull();
    expect(host.querySelector('select[aria-label="Conexión de este computador"]')?.textContent).toContain("Ventas · PostgreSQL");
  });

  it("does not offer an install connection that a sealed connection of the same name replaces", () => {
    const sealedCrm = island({ connections: [{ name: "erp-local", type: "SALESFORCE", encryptionKeyId: KEY_ID, updatedAt: null }] });
    expect(choices(sealedCrm, [], "POSTGRESQL")).toEqual([]);
    expect(choices(sealedCrm, [], "SALESFORCE").map((c) => c.name)).toEqual(["erp-local"]);
    expect(choices(island(), [], "POSTGRESQL").map((c) => c.name)).toEqual(["erp-local"]);
  });

  it("says when the plan does not load again after a change, and loads it on Reintentar", async () => {
    const entry = { recipe: "ventas-cobro", connections: { erp: "erp-local" }, parameters: {}, files: {}, schedule: { every: "6h" } };
    const plan: PlanVersion = { number: 2, hash: "h2", document: { format: 1, recipes: [entry], requests: [], limits: {}, serveTables: false }, createdAt: null, createdBy: null };
    const { api, state } = fake([island()], plan);
    await mount(api);
    await openIsland("Bodega");
    api.plan.mockImplementationOnce(async () => structuredClone(state.plan)).mockRejectedValueOnce(new Error("No se pudo contactar a la plataforma."));
    await click(labelled("Quitar Ventas a cobro"));
    expect(api.savePlan).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("No se pudo contactar a la plataforma. Reintentar");
    expect(host.querySelector('ul[aria-label="Recetas de la isla"]')?.textContent).toContain("Ventas a cobro");
    await click(button("Reintentar"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Sin recetas en el plan.");
  });

  it("opens the recipe whose Editar was pressed while another one is open", async () => {
    const ventas = { recipe: "ventas-cobro", connections: { erp: "erp-local" }, parameters: { desde: "2026-01-01" }, files: { extracto: "/datos/a.xlsx" }, schedule: { every: "6h" } };
    const stock = { recipe: "stock", connections: {}, parameters: {}, files: {}, schedule: { every: "2h" } };
    const plan: PlanVersion = { number: 2, hash: "h2", document: { format: 1, recipes: [ventas, stock], requests: [], limits: {}, serveTables: false }, createdAt: null, createdBy: null };
    const { api } = fake([island()], plan);
    await mount(api, true, async () => [RECIPE, STOCK]);
    await openIsland("Bodega");
    await click(labelled("Editar Ventas a cobro"));
    expect(host.querySelector('section[aria-label="Editar Ventas a cobro"]')).not.toBeNull();
    await click(labelled("Editar Stock"));
    expect(host.querySelector('section[aria-label="Editar Ventas a cobro"]')).toBeNull();
    expect(host.querySelector('section[aria-label="Editar Stock"]')).not.toBeNull();
    await click(button("Guardar receta"));
    expect(api.savePlan).toHaveBeenCalledWith("i1", expect.objectContaining({ recipes: [ventas, stock] }));
  });
});
