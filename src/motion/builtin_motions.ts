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
  // Require longer intentional head-pat hold (or gentle stroking on head) so brief
  // upward gaze-following never accidentally hijacks the face into closed-eye happy!
  trigger: (env) =>
    env.touch.down &&
    env.touch.zone === "head" &&
    (env.touch.holdSec > 1.1 || (env.touch.holdSec > 0.45 && Math.abs(env.touch.vx) > 25)),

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

/**
 * Exaggerated 2D cartoon shock -> blink snap -> smug playful recovery!
 * Inspired by expressive 2D break-the-frame animation choreography:
 *   1. Anticipation squeeze (eyes tight shut, squashed vertical bounce)
 *   2. Explosive shock pop (stretched upward, tiny trembling pupils, wide jaw, comic FX)
 *   3. Crisp blink transition into asymmetric smug eyebrow + playful grin
 */
export const comicShockMotion: MotionDefinition = defineMotion({
  id: "comic-shock",
  name: "Comic Shock",
  priority: 16,
  cooldownSec: 1.5,
  trigger: (env) => env.touch.taps >= 3 && env.touch.zone === "face",

  *play(ctx) {
    // 1. Tight anticipation squeeze
    ctx.fx.haptic(10, 35);
    yield* tween(
      ctx.rig,
      {
        squishX: 0.14,
        squishY: -0.14,
        bounceY: 0.04,
        leftEyeOpen: 0.04,
        rightEyeOpen: 0.04,
        mouthOpenY: 0.02,
        mouthForm: -0.55,
        browLY: -0.45,
        browRY: -0.45,
        browAngle: 0.55,
      },
      { dur: 0.18, ease: ease.inBack },
    );

    // 2. Explosive shock pop! (shrunk trembling pupils + upward stretch + comic FX)
    ctx.fx.expr("shock");
    ctx.fx.tone(860, 0.04);
    ctx.fx.haptic(22, 68);
    ctx.fx.particle("star", 3);
    yield* parallel([
      tween(
        ctx.rig,
        {
          squishX: -0.10,
          squishY: 0.16,
          bounceY: -0.06,
          angleY: -0.22,
          leftEyeOpen: 1.15,
          rightEyeOpen: 1.15,
          irisScale: 0.44,
          tremor: 0.92,
          mouthOpenY: 1.0,
          mouthForm: -0.35,
          browLY: 1.0,
          browRY: 1.0,
          browAngle: -0.32,
          earFold: -0.35,
          ahoge: 1.2,
          fxSlot: 1,
          fxOpacity: 1.0,
          clip: 2,
        },
        { dur: 0.14, ease: ease.outBack },
      ),
    ]);

    // Hold shock tremor while pupils jitter
    yield* tween(
      ctx.rig,
      { squishX: 0.02, squishY: 0.04, bounceY: -0.01, tremor: 0.72 },
      { dur: 0.65, ease: ease.outCubic },
    );

    // 3. Crisp blink snap -> asymmetric smug/playful smirk!
    ctx.fx.expr("smug");
    yield* tween(
      ctx.rig,
      {
        leftEyeOpen: 0.04,
        rightEyeOpen: 0.04,
        tremor: 0,
        irisScale: 1.04,
        fxOpacity: 0,
        squishX: 0.05,
        squishY: -0.04,
      },
      { dur: 0.10, ease: ease.outQuad },
    );
    ctx.fx.haptic(10, 32);
    ctx.fx.particle("heart", 2);
    yield* tween(
      ctx.rig,
      {
        leftEyeOpen: 0.78,
        rightEyeOpen: 0.86,
        angleX: 0.34,
        angleZ: -0.24,
        angleY: 0.06,
        squishX: 0,
        squishY: 0,
        bounceY: 0,
        mouthOpenY: 0.32,
        mouthForm: 0.92,
        eyeSmile: 0.42,
        blush: 0.42,
        browLY: 0.68,
        browRY: -0.26,
        browAngle: 0.38,
        fxSlot: 0,
        clip: 1,
      },
      { dur: 0.28, ease: ease.outBack },
    );
    yield* wait(0.65);

    // 4. Smooth spring settle back to calm
    ctx.fx.expr(null);
    yield* spring(
      ctx.rig,
      {
        angleX: 0,
        angleY: 0,
        angleZ: 0,
        leftEyeOpen: 1,
        rightEyeOpen: 1,
        irisScale: 1,
        mouthOpenY: 0.05,
        mouthForm: 0.18,
        eyeSmile: 0,
        blush: 0,
        browLY: 0,
        browRY: 0,
        browAngle: 0,
        earFold: 0,
        ahoge: 0,
        clip: 0,
      },
      { stiffness: 150, damping: 16 },
    );
  },
});

/**
 * Cheek poke: poking left or right cheek triggers a cute puffed-cheek shy blush & glance!
 */
export const cheekPokeMotion: MotionDefinition = defineMotion({
  id: "cheek-poke",
  name: "Cheek Poke",
  priority: 13,
  cooldownSec: 1.2,
  trigger: (env) =>
    env.touch.down &&
    (env.touch.zone === "cheek_l" || env.touch.zone === "cheek_r") &&
    env.touch.holdSec > 0.35
      ? env.touch.zone === "cheek_l"
        ? -1
        : 1
      : false,

  *play(ctx) {
    const dir = ctx.payload < 0 ? -1 : 1;
    ctx.fx.expr("pout");
    ctx.fx.haptic(12, 36);
    ctx.fx.particle("heart", 2);
    yield* tween(
      ctx.rig,
      {
        pout: 0.95,
        blush: 0.85,
        angleX: -dir * 0.28,
        angleZ: dir * 0.22,
        squishX: -0.06,
        squishY: 0.05,
        browLY: -0.35,
        browRY: -0.35,
        browAngle: 0.55,
        earFold: 0.38,
        eyeBallX: dir * 0.65,
      },
      { dur: 0.24, ease: ease.outBack },
    );
    yield* waitUntil(() => !ctx.env.touch.down, { timeout: 1.6 });
    ctx.fx.expr(null);
    yield* spring(
      ctx.rig,
      {
        pout: 0,
        blush: 0.12,
        angleX: 0,
        angleZ: 0,
        squishX: 0,
        squishY: 0,
        browLY: 0,
        browRY: 0,
        browAngle: 0,
        earFold: 0,
        eyeBallX: 0,
      },
      { stiffness: 155, damping: 16 },
    );
  },
});

export const BUILTIN_MOTIONS: readonly MotionDefinition[] = [
  glassSquishMotion,
  lowBatterySleepyMotion,
  breezeMotion,
  nodMotion,
  headPatMotion,
  comicShockMotion,
  cheekPokeMotion,
];
