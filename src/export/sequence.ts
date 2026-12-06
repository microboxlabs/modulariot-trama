/** Calls `fn` on each item in order; each call starts once the previous one has finished. */
export function inOrder<T>(items: T[], fn: (item: T, index: number) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>((previous, item, i) => previous.then(() => fn(item, i)), Promise.resolve());
}
