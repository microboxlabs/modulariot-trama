import { describe, expect, it } from "vitest";
import { Updater, type UpdateBackend } from "./updater";

const NO_INSTALLER = 'None of the fallback platforms `["darwin-aarch64-app", "darwin-aarch64"]` were found in the response `platforms` object';
const failing = (text: string): UpdateBackend => ({ check: () => Promise.reject(text), relaunch: () => Promise.resolve() });

describe("Updater.check", () => {
  it("offers the download when a newer version has no file for this system", async () => {
    for (const manual of [false, true]) {
      const updater = new Updater(failing(NO_INSTALLER));
      await updater.check(manual);
      expect(updater.get()).toEqual({ status: "download" });
    }
    const older = new Updater(failing("the platform `linux-x86_64` was not found in the response `platforms` object"));
    await older.check(false);
    expect(older.get()).toEqual({ status: "download" });
  });

  it("reports another failure only to a manual check", async () => {
    const updater = new Updater(failing("error sending request"));
    await updater.check(false);
    expect(updater.get()).toEqual({ status: "idle" });
    await updater.check(true);
    expect(updater.get()).toEqual({ status: "error", manual: true, message: "error sending request" });
  });

  it("shows an update the backend can install", async () => {
    const update = { version: "9.9.9", notes: "", date: null, install: () => Promise.resolve() };
    const updater = new Updater({ check: () => Promise.resolve(update), relaunch: () => Promise.resolve() });
    await updater.check(false);
    expect(updater.get()).toEqual({ status: "available", update });
  });
});
