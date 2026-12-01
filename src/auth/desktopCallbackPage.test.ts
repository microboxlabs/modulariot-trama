import { describe, expect, it } from "vitest";
// The script of the sharing server's `GET /desktop/callback` page; outside a browser it only defines the function.
import source from "../../src-tauri/crates/trama-server/src/desktop_callback.js?raw";

const desktopReturn = new Function("document", `${source}\nreturn desktopReturn;`)(undefined) as (search: string, target: string) => string | null;

const TARGET = "com.microboxlabs.trama://callback";
const forward = (search: string) => {
  const link = desktopReturn(search, TARGET);
  return link === null ? null : { base: link.split("?")[0], params: [...new URL(link).searchParams] };
};

describe("the sharing server's desktop return page", () => {
  it("forwards only code, state, error and error_description to the app's scheme", () => {
    expect(forward("?code=c-1&state=s-1&iss=https%3A%2F%2Fid.example&scope=openid&redirect=https://evil.example")).toEqual({
      base: TARGET,
      params: [["code", "c-1"], ["state", "s-1"]],
    });
    expect(forward("?error=access_denied&error_description=Sin%20permiso&state=s-1")?.params).toEqual([
      ["state", "s-1"],
      ["error", "access_denied"],
      ["error_description", "Sin permiso"],
    ]);
  });

  it("encodes the values again", () => {
    const link = desktopReturn("?code=a%26state%3Dother%23x&state=s%201", TARGET);
    expect(link).toBe(`${TARGET}?code=a%26state%3Dother%23x&state=s+1`);
  });

  it("drops values longer than 2048 characters", () => {
    expect(forward(`?code=${"c".repeat(2049)}&state=s-1`)).toBeNull();
    expect(forward(`?code=c-1&state=s-1&error_description=${"d".repeat(2049)}`)?.params).toEqual([["code", "c-1"], ["state", "s-1"]]);
  });

  it("does not navigate without a state and a code or an error", () => {
    for (const search of ["", "?", "?state=s-1", "?code=c-1", "?error=x", "?code=&state=s-1", "?foo=bar"]) expect(forward(search), search).toBeNull();
  });
});
