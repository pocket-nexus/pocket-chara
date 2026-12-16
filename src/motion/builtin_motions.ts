/**
 * Built-in Modern TS motions authored with `@pocket-chara/motion`.
 *
 * These serve both as default companion behaviors and as reference templates
 * for custom `.mot.pak` modules compiled with `qjsc` and hot-loaded via Sync.
 */

import {
  defineMotion,
  ease,
  parallel,
  spring,
  tween,
  wait,
  waitUntil,
  type MotionDefinition,
} from "./sdk";

/**
 * Sharp sideways tilt -> character slides toward the round bezel and squishes
 * her cheek against the glass while peeking back at you.
 */
export const glassSquishMotion: MotionDefinition = defineMotion({
  id: "glass-squish",
  name: "Glass Squish",
  priority: 8,
  cooldownSec: 0.6,
  trigger: (env) =>
    env.imu.ready &&
    !env.touch.down &&
    env.imu.shakeEnergy < 0.7 &&
    Math.abs(env.imu.ax) > 0.78 &&
    Math.abs(env.imu.az) < 0.55 &&
    Math.abs(env.imu.tiltX) > 0.74,

  onTick(ctx, dt) {
    const tilt = ctx.env.imu.tiltX;
    const absTilt = Math.abs(tilt);
    if (ctx.env.touch.down || ctx.env.imu.shakeEnergy > 1.2 || absTilt < 0.48) {
      // Smoothly settle back before finishing
      ctx.rig.fallX = ctx.damp(ctx.rig.fallX ?? 0, 0, 12, dt);
      ctx.rig.pout = ctx.damp(ctx.rig.pout ?? 0, 0, 12, dt);
      ctx.rig.angleZ = ctx.damp(ctx.rig.angleZ ?? 0, 0, 12, dt);
      if (Math.abs(ctx.rig.fallX) < 0.004 && (ctx.rig.pout ?? 0) < 0.02) {
        ctx.finish();
      }
      return;
    }
    const squish = ctx.clamp((absTilt - 0.58) * 2.4, 0, 1);
    ctx.rig.fallX = ctx.damp(ctx.rig.fallX ?? 0, tilt * 0.14, 10, dt);
    ctx.rig.angleZ = ctx.damp(ctx.rig.angleZ ?? 0, tilt * 0.28, 9, dt);
    ctx.rig.pout = ctx.damp(ctx.rig.pout ?? 0, squish * 0.85, 11, dt);
    ctx.rig.blush = ctx.damp(ctx.rig.blush ?? 0, squish * 0.45, 8, dt);
    ctx.rig.eyeBallX = ctx.damp(ctx.rig.eyeBallX ?? 0, -tilt * 0.9, 14, dt);
    ctx.rig.hairWind = tilt * 0.55;
  },
});

/**
 * Low battery (< 15% & unplugged) -> sleepy droopy eyelids + gentle nodding off.
 */
export const lowBatterySleepyMotion: MotionDefinition = defineMotion({
  id: "low-battery-sleepy",
  name: "Low Battery",
  priority: 2,
  cooldownSec: 45,
  trigger: (env) => env.power.lowBattery && !env.touch.down && env.imu.shakeEnergy < 0.3,

  *play(ctx) {
    ctx.fx.expr("sleepy");
    yield* tween(
      ctx.rig,
      { angleY: -0.32, angleZ: 0.14, leftEyeOpen: 0.22, rightEyeOpen: 0.22, mouthOpenY: 0.45 },
      { dur: 0.9, ease: ease.inOutSine },
    );
    // Sleepy yawn + head droop unless user taps or plugs in charger
    yield* waitUntil(() => ctx.env.touch.down || ctx.env.power.charging, { timeout: 2.8 });
    yield* tween(
      ctx.rig,
      { angleY: 0, angleZ: 0, leftEyeOpen: 1, rightEyeOpen: 1, mouthOpenY: 0 },
      { dur: 0.6, ease: ease.outCubic },
    );
  },
});

/**
 * Gentle breeze across hair, ears, and ahoge with soft happy squint.
 */
export const breezeMotion: MotionDefinition = defineMotion({
  id: "breeze",
  name: "Breeze",
  priority: 12,
  cooldownSec: 0.3,

  *play(ctx) {
    ctx.fx.haptic(10, 28);
    yield* parallel([
      tween(ctx.rig, { hairWind: 1.45, angleZ: 0.14, eyeSmile: 0.55, blush: 0.35 }, { dur: 0.55, ease: ease.outQuad }),
      tween(ctx.rig, { ahoge: 0.9, earTwitch: 0.7 }, { dur: 0.45, ease: ease.outBack }),
    ]);
    yield* tween(ctx.rig, { hairWind: -0.45, angleZ: -0.06 }, { dur: 0.7, ease: ease.inOutSine });
    yield* tween(ctx.rig, { hairWind: 0, angleZ: 0, eyeSmile: 0, blush: 0.1, ahoge: 0, earTwitch: 0 }, {
      dur: 0.55,
      ease: ease.outCubic,
    });
  },
});

/**
 * Cheerful double-nod response.
 */
export const nodMotion: MotionDefinition = defineMotion({
  id: "nod",
  name: "Nod",
  priority: 12,
  cooldownSec: 0.2,

  *play(ctx) {
    ctx.fx.haptic(10, 32);
    yield* tween(ctx.rig, { angleY: -0.45, bounceY: 0.03, eyeSmile: 0.6 }, { dur: 0.16, ease: ease.outQuad });
    yield* tween(ctx.rig, { angleY: 0.16, bounceY: -0.015 }, { dur: 0.15, ease: ease.inOutQuad });
    yield* tween(ctx.rig, { angleY: -0.32, bounceY: 0.02 }, { dur: 0.14, ease: ease.outQuad });
    yield* spring(ctx.rig, { angleY: 0, bounceY: 0, eyeSmile: 0 }, { stiffness: 160, damping: 16 });
  },
});

/**
 * Head-pat joy: tapping or gently stroking the `"head"` touch zone makes her
 * happily squint, blush, bounce, and fold ears gently.
 */
export const headPatMotion: MotionDefinition = defineMotion({
  id: "head-pat-joy",
  name: "Head Pat",
  priority: 14,
  cooldownSec: 1.5,
  trigger: (env) => env.touch.down && env.touch.zone === "head" && env.touch.holdSec > 0.45,

  *play(ctx) {
    ctx.fx.expr("happy");
    ctx.fx.particle("heart", 2);
    ctx.fx.haptic(12, 34);
    yield* tween(
      ctx.rig,
      { angleY: 0.22, angleZ: 0.16, blush: 0.78, eyeSmile: 0.9, earFold: 0.42, bounceY: -0.018 },
      { dur: 0.32, ease: ease.outBack },
    );
    yield* waitUntil(() => !ctx.env.touch.down, { timeout: 1.8 });
    yield* tween(
      ctx.rig,
      { angleY: 0, angleZ: 0, blush: 0.15, eyeSmile: 0, earFold: 0, bounceY: 0 },
      { dur: 0.45, ease: ease.outCubic },
    );
  },
});

export const BUILTIN_MOTIONS: readonly MotionDefinition[] = [
  glassSquishMotion,
  lowBatterySleepyMotion,
  breezeMotion,
  nodMotion,
  headPatMotion,
];
