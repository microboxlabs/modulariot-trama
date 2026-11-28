import { MOTION } from "./motion";

const PHI = (1 + Math.sqrt(5)) / 2;

interface Blot {
  x: number;
  y: number;
  r: number;
  gen: number;
  from: [number, number];
}

/** The icon's golden tree, two generations: each blot has three bridges 120° apart, each child 1/φ of its parent. */
function tree(r0: number, step: number): Blot[] {
  const out: Blot[] = [{ x: 0, y: 0, r: r0, gen: 0, from: [0, 0] }];
  for (let k = 0; k < 3; k++) {
    const a = (-90 + k * 120) * (Math.PI / 180);
    const c = { x: Math.cos(a) * step, y: Math.sin(a) * step };
    out.push({ ...c, r: r0 / PHI, gen: 1, from: [0, 0] });
    for (const turn of [-60, 60]) {
      const b = a + (turn * Math.PI) / 180;
      out.push({ x: c.x + Math.cos(b) * (step / PHI), y: c.y + Math.sin(b) * (step / PHI), r: r0 / PHI ** 2, gen: 2, from: [c.x, c.y] });
    }
  }
  return out;
}

const BLOTS = tree(8, 27);

/** A one-shot burst of the brand's ink blots, amber at the centre, that unfolds and settles. */
export function InkBurst() {
  const span = 2 * (27 + 27 / PHI + 8);
  return (
    <svg className="ob-burst" width={span} height={span} viewBox={`${-span / 2} ${-span / 2} ${span} ${span}`} aria-hidden="true">
      {BLOTS.filter((b) => b.gen > 0).map((b, i) => (
        <line
          key={`l${i}`}
          className="ob-burst-neck"
          x1={b.from[0]}
          y1={b.from[1]}
          x2={b.x}
          y2={b.y}
          style={{ animationDelay: `${b.gen * MOTION.stagger}ms` }}
        />
      ))}
      {BLOTS.map((b, i) => (
        <circle
          key={i}
          className={b.gen === 0 ? "ob-blot core" : "ob-blot"}
          cx={b.x}
          cy={b.y}
          r={b.r}
          style={{ animationDelay: `${b.gen * MOTION.stagger}ms` }}
        />
      ))}
    </svg>
  );
}
