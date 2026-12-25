// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { typeOf } from "../../connections/registry";
import { ConnectionForm } from "./ConnectionForm";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the Odoo connection form", () => {
  it("asks for the URL, the database, the API and a login with an API key", () => {
    act(() => root.render(<ConnectionForm type={typeOf("ODOO")} credentials={[]} onDone={() => {}} />));
    const labels = [...host.querySelectorAll(".conn-field > span")].map((s) => s.textContent);
    expect(labels).toEqual(expect.arrayContaining(["URL de Odoo", "Base de datos", "API", "Usuario", "Contraseña"]));
    const api = host.querySelector<HTMLSelectElement>(".f-api select")!;
    expect([...api.options].map((o) => o.value)).toEqual(["json2", "jsonrpc"]);
    expect(api.value).toBe("json2");
    expect(host.textContent).toContain("Para Odoo 14 a 18 elige jsonrpc.");
    expect(host.textContent).toContain("Contraseña: una clave de API");
  });
});
