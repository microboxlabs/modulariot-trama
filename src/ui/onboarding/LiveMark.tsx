import { forwardRef, useEffect, useId, useImperativeHandle, useRef } from "react";
import { LYNX_BEAK_LINE, LYNX_EYE_X, LYNX_IRIS_R, LYNX_PUPIL_R, LYNX_SOLID } from "../../brand";
import { MESH_LEAVES, MESH_NECKS } from "../Logo";
import { MOTION } from "./motion";

const PHI = (1 + Math.sqrt(5)) / 2;
const A = LYNX_EYE_X;
const RING = A / PHI;
// design/icon/gen3.py GAZE: (iris, pupil) offsets along the gaze, in owl units.
const GAZE_PHI = [A / PHI ** 4, A / PHI ** 3] as const;
const GAZE_TANGENT = [A / PHI ** 3, A / PHI ** 2] as const;
const OWL_TILT = (45 * Math.PI) / 180;

export interface LiveMarkHandle {
  /** Look toward a point in page coordinates; null returns to the rest gaze along the owl's axis. */
  lookAt(point: { x: number; y: number } | null): void;
  blink(): void;
  /** Quick tilt and hop, for when an app connects. */
  bounce(): void;
}

interface Spring {
  p: number;
  v: number;
}

/** Trama's mark with eyes that follow, blink and react. */
export const LiveMark = forwardRef<LiveMarkHandle, { size: number; reduced: boolean }>(function LiveMark({ size, reduced }, ref) {
  const clip = useId();
  const lids = useId();
  const svg = useRef<SVGSVGElement>(null);
  const iris = useRef<(SVGCircleElement | null)[]>([]);
  const pupil = useRef<(SVGCircleElement | null)[]>([]);
  const lid = useRef<(SVGEllipseElement | null)[]>([]);
  const state = useRef({
    // gaze in owl units: iris x/y and pupil x/y, plus lid closure 0..1
    s: { ix: { p: 0, v: 0 }, iy: { p: -GAZE_PHI[0], v: 0 }, px: { p: 0, v: 0 }, py: { p: -GAZE_PHI[1], v: 0 }, lid: { p: 0, v: 0 } } as Record<string, Spring>,
    t: { ix: 0, iy: -GAZE_PHI[0], px: 0, py: -GAZE_PHI[1], lid: 0 } as Record<string, number>,
    raf: 0,
    last: 0,
  });

  const paint = () => {
    const { s } = state.current;
    for (const i of [0, 1]) {
      const ex = i === 0 ? -A : A;
      iris.current[i]?.setAttribute("cx", String(ex + s.ix.p));
      iris.current[i]?.setAttribute("cy", String(s.iy.p));
      pupil.current[i]?.setAttribute("cx", String(ex + s.px.p));
      pupil.current[i]?.setAttribute("cy", String(s.py.p));
      const closed = Math.min(1, Math.max(0, s.lid.p));
      lid.current[i]?.setAttribute("ry", String(RING * closed));
      lid.current[i]?.setAttribute("cy", String(-RING + RING * closed));
    }
  };

  const tick = (ts: number) => {
    const st = state.current;
    st.raf = 0;
    const dt = Math.min(0.05, st.last ? (ts - st.last) / 1000 : 1 / 60);
    st.last = ts;
    const k = MOTION.gazeStiffness;
    const c = 2 * Math.sqrt(k) * MOTION.gazeDamping;
    let moving = false;
    for (const key of Object.keys(st.s)) {
      const sp = st.s[key];
      const to = st.t[key];
      const kk = key === "lid" ? k * 3 : k;
      const cc = key === "lid" ? 2 * Math.sqrt(kk) : c;
      for (let left = dt; left > 0; left -= 1 / 240) {
        const h = Math.min(1 / 240, left);
        sp.v += ((to - sp.p) * kk - sp.v * cc) * h;
        sp.p += sp.v * h;
      }
      if (Math.abs(to - sp.p) < 0.01 && Math.abs(sp.v) < 0.05) Object.assign(sp, { p: to, v: 0 });
      else moving = true;
    }
    paint();
    if (moving) st.raf = requestAnimationFrame(tick);
    else st.last = 0;
  };

  const kick = () => {
    const st = state.current;
    if (reduced) {
      for (const key of Object.keys(st.s)) st.s[key] = { p: st.t[key], v: 0 };
      paint();
      return;
    }
    if (!st.raf) st.raf = requestAnimationFrame(tick);
  };

  useImperativeHandle(
    ref,
    () => ({
      lookAt(point) {
        const t = state.current.t;
        if (!point || !svg.current) {
          Object.assign(t, { ix: 0, iy: -GAZE_PHI[0], px: 0, py: -GAZE_PHI[1] });
        } else {
          const r = svg.current.getBoundingClientRect();
          const dx = point.x - (r.left + r.width / 2);
          const dy = point.y - (r.top + r.height / 2);
          const len = Math.hypot(dx, dy) || 1;
          // screen direction into the owl's frame, which is rotated 45° clockwise
          const ox = (dx / len) * Math.cos(-OWL_TILT) - (dy / len) * Math.sin(-OWL_TILT);
          const oy = (dx / len) * Math.sin(-OWL_TILT) + (dy / len) * Math.cos(-OWL_TILT);
          Object.assign(t, { ix: ox * GAZE_TANGENT[0], iy: oy * GAZE_TANGENT[0], px: ox * GAZE_TANGENT[1], py: oy * GAZE_TANGENT[1] });
        }
        kick();
      },
      blink() {
        if (reduced) return;
        state.current.t.lid = 1;
        kick();
        window.setTimeout(() => {
          state.current.t.lid = 0;
          kick();
        }, MOTION.blinkMs);
      },
      bounce() {
        if (reduced) return;
        svg.current?.animate(
          [
            { transform: "rotate(0deg) translateY(0)" },
            { transform: "rotate(-10deg) translateY(-3px)", offset: 0.35 },
            { transform: "rotate(5deg) translateY(0)", offset: 0.7 },
            { transform: "rotate(0deg) translateY(0)" },
          ],
          { duration: MOTION.springMs + 60, easing: MOTION.out },
        );
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reduced],
  );

  useEffect(() => {
    if (reduced) return;
    let timer = 0;
    const schedule = () => {
      const [lo, hi] = MOTION.blinkEvery;
      timer = window.setTimeout(() => {
        state.current.t.lid = 1;
        kick();
        window.setTimeout(() => {
          state.current.t.lid = 0;
          kick();
        }, MOTION.blinkMs);
        schedule();
      }, lo + Math.random() * (hi - lo));
    };
    schedule();
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(state.current.raf);
      state.current.raf = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced]);

  return (
    <svg ref={svg} className="trama-mark ob-mark" width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <clipPath id={clip}>
          <rect width="512" height="512" rx="115.2" />
        </clipPath>
        <clipPath id={lids}>
          <circle cx={-A} cy={0} r={RING} />
          <circle cx={A} cy={0} r={RING} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width="512" height="512" fill="var(--markTile)" />
        <g fill="var(--markInk)" opacity="0.17">
          {MESH_NECKS.map((d) => (
            <path key={d} d={d} />
          ))}
          <circle cx="384" cy="128" r="21.37" />
          {MESH_LEAVES.map(([cx, cy]) => (
            <circle key={cx} cx={cx} cy={cy} r="13.21" />
          ))}
        </g>
        <circle className="ob-mark-core" cx="384" cy="128" r="21.37" fill="var(--accent)" />
        <g transform="translate(160.3 351.7) rotate(45) scale(1.88562)">
          <path d={LYNX_SOLID} fill="var(--markInk)" />
          {[0, 1].map((i) => (
            <g key={i}>
              <circle ref={(el) => void (iris.current[i] = el)} cx={(i ? A : -A) + 0} cy={-GAZE_PHI[0]} r={LYNX_IRIS_R} fill="var(--accent)" />
              <circle ref={(el) => void (pupil.current[i] = el)} cx={(i ? A : -A) + 0} cy={-GAZE_PHI[1]} r={LYNX_PUPIL_R} fill="var(--markInk)" />
            </g>
          ))}
          <g clipPath={`url(#${lids})`}>
            {[0, 1].map((i) => (
              <ellipse key={i} ref={(el) => void (lid.current[i] = el)} cx={i ? A : -A} cy={-RING} rx={RING + 1} ry={0} fill="var(--markInk)" />
            ))}
          </g>
          <path d={LYNX_BEAK_LINE} fill="var(--markInk)" />
        </g>
      </g>
    </svg>
  );
});
