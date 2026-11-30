/** Warns once when the board kept redrawing for `limitS` seconds in a row, naming what asked for frames. */
export class RestGuard {
  private since = -1;
  private warned = false;

  constructor(
    private readonly limitS = 10,
    private readonly warn: (message: string) => void = (m) => console.warn(m),
  ) {}

  /** One frame at `t` seconds; `busy` asked for the next one because of `why`. */
  frame(busy: boolean, why: readonly string[], t: number) {
    if (!busy) {
      this.since = -1;
      this.warned = false;
      return;
    }
    if (this.since < 0) this.since = t;
    else if (!this.warned && t - this.since >= this.limitS) {
      this.warned = true;
      this.warn(`The board redrew for ${this.limitS} s without rest: ${why.join(", ") || "unknown"}`);
    }
  }
}
