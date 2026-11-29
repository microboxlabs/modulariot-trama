import type { Reading } from "./data";

type Seed = (key: string, reading: Omit<Reading, "at">) => void;

const seeds = new Set<Seed>();

/** The browser build's stand-in for the native seed: a run outside the poller hands its rows to the views of `key`. */
export function onSeed(fn: Seed): () => void {
  seeds.add(fn);
  return () => seeds.delete(fn);
}

export function seed(key: string, reading: Omit<Reading, "at">) {
  for (const fn of seeds) fn(key, reading);
}
