import { defineMotion, ease, parallel, spring, tween, wait } from "@pocket-chara/motion";

/**
 * Sample hot-loadable Modern TS Motion Pack (`.mot.pak`).
 *
 * Triggered automatically when the user double-taps in the morning,
 * or manually from the Web Sync Studio / Watch menu.
 */
export default defineMotion({
  id: "coffee-stretch",
  name: "Morning Stretch",
  priority: 45,
  cooldownSec: 8,
  trigger: (env) => env.time.period === "morning" && env.touch.tapStreak >= 2,
  *play(ctx) {
    ctx.fx.expr("happy");
    yield* parallel(
      tween(ctx.rig, { dropY: -0.05, angleY: 0.35, blush: 0.35 }, { dur: 0.45, ease: ease.outBack }),
      spring(ctx.rig, { angleZ: -0.18 }, { stiffness: 160, damping: 14 }),
    );
    ctx.fx.haptic(12, 38);
    ctx.fx.particle("star", 4);
    yield* wait(0.35);
    yield* tween(
      ctx.rig,
      { dropY: 0, angleY: 0, angleZ: 0, blush: 0 },
      { dur: 0.35, ease: ease.outCubic },
    );
    ctx.fx.expr(null);
  },
});
