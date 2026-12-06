import { describe, expect, it } from "vitest";
import { checkCommand, installersOf, offerFor, platformOf } from "./downloads";

const ALL = [
  "SHA256SUMS.txt",
  "Trama_0.1.0_amd64.AppImage",
  "Trama_0.1.0_amd64.deb",
  "Trama_0.1.0_universal.dmg",
  "Trama_0.1.0_x64-setup.exe",
  "Trama_0.1.0_x64-setup.exe.sig",
  "Trama_0.1.0_x64_en-US.msi",
  "Trama_0.1.0_x86_64.rpm",
  "latest.json",
];

describe("downloads page", () => {
  it("finds one installer per kind and leaves signatures and indexes out", () => {
    expect(installersOf(ALL).map((i) => i.name)).toEqual([
      "Trama_0.1.0_universal.dmg",
      "Trama_0.1.0_x64-setup.exe",
      "Trama_0.1.0_x64_en-US.msi",
      "Trama_0.1.0_amd64.AppImage",
      "Trama_0.1.0_amd64.deb",
      "Trama_0.1.0_x86_64.rpm",
    ]);
  });

  it("detects the visitor's system", () => {
    expect(platformOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15")).toBe("macos");
    expect(platformOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(platformOf("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
    expect(platformOf("Mozilla/5.0 (Linux; Android 14)")).toBe("other");
    expect(platformOf("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")).toBe("other");
  });

  it("offers a Linux visitor the AppImage first, then .deb and .rpm, and the other systems apart", () => {
    const offer = offerFor("linux", installersOf(ALL));
    expect(offer.mine.map((i) => i.suffix)).toEqual([".AppImage", ".deb", ".rpm"]);
    expect(offer.others.map((i) => i.system)).toEqual(["macos", "windows", "windows"]);
  });

  it("offers nothing as the visitor's own when the version has no installer for that system", () => {
    const offer = offerFor("windows", installersOf(["Trama_0.1.0_universal.dmg"]));
    expect(offer.mine).toEqual([]);
    expect(offer.others.map((i) => i.alias)).toEqual(["/downloads/Trama-latest.dmg"]);
  });

  it("prints the checksum command of each system", () => {
    expect(checkCommand("macos", "a.dmg")).toBe("shasum -a 256 ~/Downloads/a.dmg");
    expect(checkCommand("windows", "a.exe")).toBe("certutil -hashfile %USERPROFILE%\\Downloads\\a.exe SHA256");
    expect(checkCommand("linux", "a.deb")).toBe("sha256sum ~/Downloads/a.deb");
  });
});
