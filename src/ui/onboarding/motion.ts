/** Onboarding timing, in milliseconds. CSS reads the same values through `motionVars`. */
export const MOTION = {
  /** Overshooting spring used for entrances, lifts and snaps. */
  spring: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  /** Fast deceleration without overshoot. */
  out: "cubic-bezier(0.16, 1, 0.3, 1)",
  springMs: 380,
  stagger: 55,
  /** Pen stroke that draws each link from Trama to its card. */
  penMs: 280,
  /** Logo pop when an app is confirmed installed, after its card lands. */
  popDelay: 140,
  popMs: 360,
  /** Travelling highlight: time on each card, longer on the recommended one. */
  dwell: 620,
  dwellPrimary: 1500,
  glintMs: 420,
  /** Connect choreography. */
  sparkMs: 340,
  snapMs: 300,
  checkMs: 220,
  burstMs: 520,
  glanceMs: 900,
  /** Lynx eyes: spring and blinks. */
  gazeStiffness: 380,
  gazeDamping: 0.78,
  blinkMs: 140,
  blinkEvery: [2200, 4800] as const,
  /** Listening: energy along the link and the live pulse on the Trama card. */
  flowMs: 700,
  pulseMs: 620,
  /** Exit toward the Trama card when the agent's first call arrives. */
  foldMs: 280,
};

export function motionVars(): Record<string, string> {
  return {
    "--ob-spring": MOTION.spring,
    "--ob-out": MOTION.out,
    "--ob-spring-ms": `${MOTION.springMs}ms`,
    "--ob-pen-ms": `${MOTION.penMs}ms`,
    "--ob-pop-ms": `${MOTION.popMs}ms`,
    "--ob-glint-ms": `${MOTION.glintMs}ms`,
    "--ob-snap-ms": `${MOTION.snapMs}ms`,
    "--ob-check-ms": `${MOTION.checkMs}ms`,
    "--ob-burst-ms": `${MOTION.burstMs}ms`,
    "--ob-flow-ms": `${MOTION.flowMs}ms`,
    "--ob-pulse-ms": `${MOTION.pulseMs}ms`,
    "--ob-fold-ms": `${MOTION.foldMs}ms`,
  };
}
