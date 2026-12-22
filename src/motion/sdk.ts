/**
 * `@pocket-chara/motion` — Modern TypeScript Motion & Reactive Behavior SDK.
 *
 * Designed for QuickJS-Oxide (OXBC v4) on ESP32-S3 / ESP32-P4 and 1:1 browser WASM:
 *   - Write expressive motions using `defineMotion` + `function*` coroutines
 *     (`yield* tween / spring / parallel / wait / waitUntil`) or continuous `onTick(ctx, dt)`.
 *   - Full read access to every StopWatch / Tab5 hardware sensor & state (`ctx.env`):
 *     6-axis IMU, touch zones/velocity/taps, buttons, battery/charging, RTC clock,
 *     audio spectrum/envelope, Tab5 camera face tracking, and active character/scene.
 *   - Zero Promise/microtask allocations in steady frames; safe error isolation so a
 *     broken third-party `.mot.pak` is cleanly unloaded without crashing the host.
 */

export type Live2DMoodId =
  | "calm"
  | "happy"
  | "wink"
  | "shy"
  | "surprised"
  | "sleepy"
  | "shock"
  | "smug"
  | "playful";
export type TouchZone = "none" | "head" | "cheek_l" | "cheek_r" | "face" | "body" | "edge";
export type DeviceOrientation = "upright" | "left" | "right" | "upside_down" | "face_up" | "face_down";
export type DayPeriod = "morning" | "afternoon" | "evening" | "night";
export type ParticleKind = "heart" | "star" | "sparkle" | "sweat" | "shock";

/** Complete read-only snapshot of StopWatch / Tab5 sensors, inputs & system state. */
export interface DeviceEnv {
  readonly imu: {
    readonly ready: boolean;
    readonly ax: number; // g
    readonly ay: number; // g
    readonly az: number; // g
    readonly gx: number; // deg/s
    readonly gy: number; // deg/s
    readonly gz: number; // deg/s
    readonly tiltX: number; // smoothed [-1..1]
    readonly tiltY: number; // smoothed [-1..1]
    readonly shakeEnergy: number; // accumulated shake impulse
    readonly accelMag: number; // |a| in g (~1.0 at rest)
    readonly freefall: boolean; // |a| < 0.35g
    readonly orientation: DeviceOrientation;
  };
  readonly touch: {
    readonly down: boolean;
    readonly x: number; // stage-local px
    readonly y: number; // stage-local px
    readonly normX: number; // [-1..1] relative to head center
    readonly normY: number; // [-1..1] relative to head center
    readonly vx: number; // stage px/s
    readonly vy: number; // stage px/s
    readonly holdSec: number; // continuous hold duration
    readonly taps: number; // rapid tap streak counter
    readonly zone: TouchZone;
  };
  readonly buttons: {
    readonly mask: number;
    readonly a: boolean;
    readonly b: boolean;
    readonly chord: boolean;
    readonly justA: boolean;
    readonly justB: boolean;
    readonly justChord: boolean;
  };
  readonly power: {
    readonly batteryPct: number; // 0..100
    readonly charging: boolean;
    readonly lowBattery: boolean; // <= 15% and not charging
  };
  readonly time: {
    readonly hour: number; // 0..23
    readonly minute: number; // 0..59
    readonly second: number; // 0..59
    readonly elapsedSec: number; // monotonic runtime seconds
    readonly period: DayPeriod;
  };
  readonly audio: {
    readonly peakHz: number;
    readonly voiceLevel: number; // 0..1 normalized envelope
    readonly bands: readonly number[]; // optional FFT bands from services.c
  };
  readonly face: {
    readonly ready: boolean;
    readonly detected: boolean;
    readonly x: number; // [-1..1]
    readonly y: number; // [-1..1]
    readonly size: number; // [0..1]
  };
  readonly device: {
    readonly kind: "stopwatch" | "tab5";
    readonly stagePx: number;
    readonly characterId: string;
    readonly sceneId: string;
  };
}

/**
 * Writable normalized Live2D channels driven by motions.
 * Only fields written by a motion (or targeted by `tween`/`spring`) override the
 * idle procedural rig; untouched channels continue natural breathing/gaze/hair physics.
 */
export interface MotionRigPatch {
  angleX?: number; // [-1..1] yaw
  angleY?: number; // [-1..1] pitch
  angleZ?: number; // [-1..1] roll
  bodyX?: number; // [-1..1]
  bodyY?: number; // [-1..1]
  bodyZ?: number; // [-1..1]
  eyeBallX?: number; // [-1..1]
  eyeBallY?: number; // [-1..1]
  leftEyeOpen?: number; // [0..1.15]
  rightEyeOpen?: number; // [0..1.15]
  eyeSmile?: number; // [0..1]
  mouthOpenY?: number; // [0..1]
  mouthForm?: number; // [-1..1]
  blush?: number; // [0..1]
  pout?: number; // [0..1]
  dropY?: number; // [0..1.4] vertical stage drop (1.25 = offscreen below bezel)
  fallX?: number; // [-0.5..0.5] horizontal stage slide
  fallRoll?: number; // radians stage roll
  bounceY?: number; // vertical bounce offset
  hairWind?: number; // [-2..2] horizontal wind force on hair chains
  earFold?: number; // [0..1]
  earTwitch?: number; // [-1..1]
  ahoge?: number; // [-1.5..1.5]
  squishX?: number; // [-0.35..0.35] horizontal squash/stretch
  squishY?: number; // [-0.35..0.35] vertical squash/stretch
  tremor?: number; // [0..1] high-frequency comic shock/excited tremor
  irisScale?: number; // [0.35..1.35] pupil dilation/contraction (1 = rest)
  browLY?: number; // [-1..1] left eyebrow vertical offset
  browRY?: number; // [-1..1] right eyebrow vertical offset
  browAngle?: number; // [-1..1] eyebrow slant (+ smug/angry V, - worried /\)
  fxSlot?: number; // 0 = off, 1..4 = comic 2D FX overlay slot
  fxOpacity?: number; // [0..1] comic overlay opacity
  clip?: number; // 0..4 flipbook clip index (for DEFORM_FLIPBOOK)
  clipSpeed?: number; // [0.1..4] flipbook playback speed multiplier
}

export type RigChannelKey = keyof MotionRigPatch;

export interface MotionHostFx {
  haptic(ms: number, strength?: number): void;
  tone(hz: number, sec?: number): void;
  expr(mood: Live2DMoodId | "pout" | null): void;
  particle(kind: ParticleKind, count?: number): void;
  setScene(sceneId: string): void;
}

export interface MotionContext {
  readonly env: DeviceEnv;
  readonly rig: MotionRigPatch;
  readonly fx: MotionHostFx;
  readonly storage: Record<string, number | string | boolean>;
  /** Frame-rate independent exponential damping helper. */
  damp(current: number, target: number, rate: number, dt: number): number;
  clamp(v: number, lo: number, hi: number): number;
  /** End an `onTick` continuous motion gracefully. */
  finish(): void;
  /** Current frame delta seconds (available inside `play` generators too). */
  dt: number;
  /** Elapsed seconds since this motion started. */
  elapsed: number;
  /** Arbitrary trigger payload (e.g., shake direction `+1` or `-1`). */
  payload: number;
}

export type MotionStepGen = Generator<void, void, number>;

export interface MotionDefinition {
  readonly id: string;
  readonly name: string;
  /** Higher priority preempts lower priority motions (default 10). */
  readonly priority?: number;
  /** Minimum cooldown seconds between auto-triggers (default 0.5). */
  readonly cooldownSec?: number;
  /** Optional auto-trigger predicate evaluated every frame against `env`. */
  readonly trigger?: (env: DeviceEnv) => boolean | number;
  /** Coroutine sequence motion (`yield* tween / spring / wait / parallel`). */
  readonly play?: (ctx: MotionContext) => MotionStepGen;
  /** Continuous frame-by-frame reactive motion (call `ctx.finish()` to stop). */
  readonly onTick?: (ctx: MotionContext, dt: number) => void;
}

export type EaseFn = (t: number) => number;

export const ease = {
  linear: (t: number) => t,
  inQuad: (t: number) => t * t,
  outQuad: (t: number) => 1 - (1 - t) * (1 - t),
  inOutQuad: (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
  outCubic: (t: number) => 1 - Math.pow(1 - t, 3),
  inOutCubic: (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  outBack: (t: number) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    const u = t - 1;
    return 1 + c3 * u * u * u + c1 * u * u;
  },
  inBack: (t: number) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return c3 * t * t * t - c1 * t * t;
  },
  outElastic: (t: number) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    const c4 = (2 * Math.PI) / 3;
    return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1;
  },
  inOutSine: (t: number) => -(Math.cos(Math.PI * t) - 1) * 0.5,
} as const;

export function defineMotion(def: MotionDefinition): MotionDefinition {
  return def;
}

export function* wait(seconds: number): MotionStepGen {
  let rem = seconds;
  while (rem > 0) {
    const dt = yield;
    rem -= dt > 0 ? dt : 0.01667;
  }
}

export function* waitUntil(
  predicate: () => boolean,
  opts?: { timeout?: number },
): Generator<void, boolean, number> {
  let elapsed = 0;
  const limit = opts?.timeout ?? Infinity;
  while (elapsed < limit) {
    if (predicate()) return true;
    const dt = yield;
    elapsed += dt > 0 ? dt : 0.01667;
  }
  return predicate();
}

export function* tween(
  rig: MotionRigPatch,
  targets: MotionRigPatch,
  opts: { dur: number; ease?: EaseFn; from?: MotionRigPatch },
): MotionStepGen {
  const keys = Object.keys(targets) as RigChannelKey[];
  const starts: number[] = new Array(keys.length);
  const ends: number[] = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const initVal = opts.from?.[k] ?? rig[k] ?? 0;
    starts[i] = initVal;
    ends[i] = targets[k]!;
    rig[k] = initVal;
  }
  const dur = Math.max(0.001, opts.dur);
  const easeFn = opts.ease ?? ease.outCubic;
  let elapsed = 0;
  while (elapsed < dur) {
    const dt = yield;
    elapsed += dt > 0 ? dt : 0.01667;
    const u = elapsed >= dur ? 1 : elapsed / dur;
    const e = easeFn(u);
    for (let i = 0; i < keys.length; i++) {
      rig[keys[i]!] = starts[i]! + (ends[i]! - starts[i]!) * e;
    }
  }
}

export function* spring(
  rig: MotionRigPatch,
  targets: MotionRigPatch,
  opts?: { stiffness?: number; damping?: number; epsilon?: number; maxSec?: number },
): MotionStepGen {
  const k = opts?.stiffness ?? 140;
  const d = opts?.damping ?? 15;
  const eps = opts?.epsilon ?? 0.004;
  const maxSec = opts?.maxSec ?? 2.5;
  const keys = Object.keys(targets) as RigChannelKey[];
  const vals: number[] = new Array(keys.length);
  const vels: number[] = new Array(keys.length).fill(0);
  const ends: number[] = new Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    vals[i] = rig[key] ?? 0;
    ends[i] = targets[key]!;
  }
  let elapsed = 0;
  while (elapsed < maxSec) {
    const dt = Math.min(0.04, (yield) || 0.01667);
    elapsed += dt;
    let settled = true;
    for (let i = 0; i < keys.length; i++) {
      const disp = ends[i]! - vals[i]!;
      const acc = disp * k - vels[i]! * d;
      vels[i] = vels[i]! + acc * dt;
      vals[i] = vals[i]! + vels[i]! * dt;
      rig[keys[i]!] = vals[i]!;
      if (Math.abs(disp) > eps || Math.abs(vels[i]!) > eps * 4) {
        settled = false;
      }
    }
    if (settled) break;
  }
  for (let i = 0; i < keys.length; i++) {
    rig[keys[i]!] = ends[i]!;
  }
}

export function* parallel(
  first: MotionStepGen | MotionStepGen[],
  ...rest: MotionStepGen[]
): MotionStepGen {
  const tracks = Array.isArray(first) ? first : [first, ...rest];
  const done: boolean[] = new Array(tracks.length).fill(false);
  let remaining = tracks.length;
  // Prime each sub-generator up to its first yield
  for (let i = 0; i < tracks.length; i++) {
    const res = tracks[i]!.next(0);
    if (res.done) {
      done[i] = true;
      remaining--;
    }
  }
  while (remaining > 0) {
    const dt = yield;
    for (let i = 0; i < tracks.length; i++) {
      if (done[i]) continue;
      const res = tracks[i]!.next(dt);
      if (res.done) {
        done[i] = true;
        remaining--;
      }
    }
  }
}

/**
 * Runtime scheduler that owns registered motions (built-in + hot-loaded `.mot.pak`),
 * evaluates auto-triggers, runs the active motion with error isolation, and blends
 * its `MotionRigPatch` cleanly onto the Live2D rig.
 */
export class MotionScheduler {
  private readonly registry = new Map<string, MotionDefinition>();
  private readonly order: string[] = [];
  private readonly cooldowns = new Map<string, number>();
  private readonly perMotionStorage = new Map<string, Record<string, number | string | boolean>>();

  private activeDef: MotionDefinition | null = null;
  private activeGen: MotionStepGen | null = null;
  private activeCtx: MotionContext | null = null;
  private activeExprOverride: Live2DMoodId | "pout" | null = null;
  private finishRequested = false;

  public readonly patch: MotionRigPatch = {};

  register(def: MotionDefinition): void {
    if (!def || typeof def.id !== "string" || !def.id) return;
    if (!this.registry.has(def.id)) {
      this.order.push(def.id);
    }
    this.registry.set(def.id, def);
  }

  unregister(id: string): void {
    if (this.activeDef?.id === id) {
      this.stop();
    }
    this.registry.delete(id);
    const idx = this.order.indexOf(id);
    if (idx >= 0) this.order.splice(idx, 1);
  }

  list(): readonly MotionDefinition[] {
    const out: MotionDefinition[] = [];
    for (let i = 0; i < this.order.length; i++) {
      const d = this.registry.get(this.order[i]!);
      if (d) out.push(d);
    }
    return out;
  }

  activeId(): string | null {
    return this.activeDef ? this.activeDef.id : null;
  }

  exprOverride(): Live2DMoodId | "pout" | null {
    return this.activeExprOverride;
  }

  stop(): void {
    this.activeDef = null;
    this.activeGen = null;
    this.activeCtx = null;
    this.activeExprOverride = null;
    this.finishRequested = false;
    this.clearPatch();
  }

  private clearPatch(): void {
    for (const k of Object.keys(this.patch) as RigChannelKey[]) {
      delete this.patch[k];
    }
  }

  triggerById(
    id: string,
    env: DeviceEnv,
    fxHost: Omit<MotionHostFx, "expr">,
    payload = 1,
    initialRig?: MotionRigPatch,
  ): boolean {
    const def = this.registry.get(id);
    if (!def) return false;
    return this.startMotion(def, env, fxHost, payload, initialRig);
  }

  private startMotion(
    def: MotionDefinition,
    env: DeviceEnv,
    fxHost: Omit<MotionHostFx, "expr">,
    payload: number,
    initialRig?: MotionRigPatch,
  ): boolean {
    this.clearPatch();
    if (initialRig) {
      for (const k of Object.keys(initialRig) as RigChannelKey[]) {
        const v = initialRig[k];
        if (typeof v === "number") this.patch[k] = v;
      }
    }
    this.activeDef = def;
    this.activeExprOverride = null;
    this.finishRequested = false;

    let store = this.perMotionStorage.get(def.id);
    if (!store) {
      store = {};
      this.perMotionStorage.set(def.id, store);
    }

    const self = this;
    const fx: MotionHostFx = {
      haptic: fxHost.haptic,
      tone: fxHost.tone,
      particle: fxHost.particle,
      setScene: fxHost.setScene,
      expr(mood) {
        self.activeExprOverride = mood;
      },
    };

    const ctx: MotionContext = {
      env,
      rig: this.patch,
      fx,
      storage: store,
      damp(cur, target, rate, dt) {
        return cur + (target - cur) * (1.0 - Math.exp(-dt * rate));
      },
      clamp(v, lo, hi) {
        return v < lo ? lo : v > hi ? hi : v;
      },
      finish() {
        self.finishRequested = true;
      },
      dt: 0.01667,
      elapsed: 0,
      payload,
    };
    this.activeCtx = ctx;

    if (typeof def.play === "function") {
      try {
        const gen = def.play(ctx);
        const first = gen.next(0);
        if (first.done) {
          this.stop();
          return true;
        }
        this.activeGen = gen;
      } catch {
        // Isolate faulty dynamic motion packs
        this.unregister(def.id);
        return false;
      }
    } else {
      this.activeGen = null;
    }
    return true;
  }

  step(
    dt: number,
    env: DeviceEnv,
    fxHost: Omit<MotionHostFx, "expr">,
    initialRig?: MotionRigPatch,
  ): void {
    // Tick cooldowns (zero allocation when no cooldowns active)
    if (this.cooldowns.size > 0) {
      for (const [id, rem] of this.cooldowns) {
        const next = rem - dt;
        if (next <= 0) this.cooldowns.delete(id);
        else this.cooldowns.set(id, next);
      }
    }

    // Evaluate auto-triggers by descending priority
    const activePrio = this.activeDef ? (this.activeDef.priority ?? 10) : -1e9;
    let bestDef: MotionDefinition | null = null;
    let bestPrio = activePrio;
    let bestPayload = 1;

    for (let i = 0; i < this.order.length; i++) {
      const def = this.registry.get(this.order[i]!);
      if (!def || typeof def.trigger !== "function") continue;
      if (this.activeDef?.id === def.id) continue;
      if (this.cooldowns.has(def.id)) continue;
      const prio = def.priority ?? 10;
      if (prio <= bestPrio) continue;
      try {
        const fired = def.trigger(env);
        if (fired) {
          bestDef = def;
          bestPrio = prio;
          bestPayload = typeof fired === "number" ? fired : 1;
        }
      } catch {
        this.unregister(def.id);
      }
    }

    if (bestDef) {
      this.startMotion(bestDef, env, fxHost, bestPayload, initialRig);
    }

    if (!this.activeDef || !this.activeCtx) return;

    this.activeCtx.dt = dt;
    this.activeCtx.elapsed += dt;
    // Update live env reference on context
    (this.activeCtx as { env: DeviceEnv }).env = env;

    try {
      if (this.activeGen) {
        const res = this.activeGen.next(dt);
        if (res.done || this.finishRequested) {
          const cd = this.activeDef.cooldownSec ?? 0.5;
          if (cd > 0) this.cooldowns.set(this.activeDef.id, cd);
          this.stop();
        }
      } else if (typeof this.activeDef.onTick === "function") {
        this.activeDef.onTick(this.activeCtx, dt);
        if (this.finishRequested) {
          const cd = this.activeDef.cooldownSec ?? 0.5;
          if (cd > 0) this.cooldowns.set(this.activeDef.id, cd);
          this.stop();
        }
      } else {
        this.stop();
      }
    } catch {
      this.unregister(this.activeDef.id);
    }
  }
}

/** Global registration hook called by dynamically hot-loaded `.mot.pak` OXBC modules. */
export function installGlobalMotionRegistry(scheduler: MotionScheduler): void {
  (globalThis as { __registerMotion?: (def: MotionDefinition) => void; __motionSdk?: unknown }).__registerMotion = (
    def: MotionDefinition,
  ) => scheduler.register(def);
  (globalThis as { __motionSdk?: unknown }).__motionSdk = {
    defineMotion,
    ease,
    tween,
    spring,
    parallel,
    wait,
    waitUntil,
  };
}
