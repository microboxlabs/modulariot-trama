/** A 2D context for tests that accepts every call; measureText gives 6 units per character. */
export function fakeCtx(): CanvasRenderingContext2D {
  const target: Record<string, unknown> = {
    measureText: (t: string) => ({ width: t.length * 6 }),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
  };
  return new Proxy(target, {
    get: (o, k) => (k in o ? o[k as string] : () => undefined),
    set: (o, k, v) => {
      o[k as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}
