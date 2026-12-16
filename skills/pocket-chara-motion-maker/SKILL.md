---
name: pocket-chara-motion-maker
description: Author, test, compile, and deploy Modern TS reactive Live2D motions (`.mot.pak`) and custom scene backgrounds (`.scene.pak`) for M5Stack StopWatch & Tab5 using the Pocket-Chara Motion SDK (`defineMotion`, `tween`, `spring`, `parallel`, `waitUntil`), full `DeviceEnv` hardware sensors (IMU, touch zones, buttons, battery, clock, audio, face tracking), and Pull-on-Demand Sync. Use when the user wants to create a new character animation/gimmick, make a character react to device sensors or real-world environment, pack a custom background scene, or push content packs to the watch.
---

# Pocket-Chara Reactive Motion & Scene Maker (`.mot.pak` / `.scene.pak`)

Create rich, sensor-reactive animations in **Modern TypeScript** (coroutines, `tween`, `spring`, `parallel`, `wait`, `waitUntil`, hardware haptics/tones/particles) and custom scene packs, compile them into self-contained `.mot.pak` (`MOTP` v1 + QuickJS-Oxide `OXBC` v5) or `.scene.pak` (`SCNP` v1 + `PSM_T8` textures), verify zero per-frame allocations, and push them straight to M5Stack StopWatch or Tab5 via Pull-on-Demand Sync.

> For full binary schemas and host API details, see [`docs/CONTENT_PACK_SPEC.md`](../../docs/CONTENT_PACK_SPEC.md).

---

## 1. Authoring a Modern TS Motion (`assets/motions/<id>.ts`)

Motions use the declarative SDK in `src/motion/sdk.ts` (`defineMotion`). Every motion receives a rich read-only **`env: DeviceEnv`** exposing all StopWatch/Tab5 sensors:

- **IMU (`env.imu`)**: `ready`, `ax/ay/az` (g), `gx/gy/gz` (deg/s), `tiltX/tiltY`, `shakeEnergy`, `accelMag`, `freefall`, `orientation` (`upright | left | right | upside_down | face_up | face_down`)
- **Touch (`env.touch`)**: `down`, `x/y`, `normX/normY`, `vx/vy`, `holdSec`, `taps`, `zone` (`none | head | face | cheek_l | cheek_r | body | edge`)
- **Buttons (`env.buttons`)**: `mask`, `a`, `b`, `chord`, `justA`, `justB`, `justChord`
- **Power (`env.power`)**: `batteryPct` (0–100), `charging`, `lowBattery` (`<= 15%`)
- **Clock (`env.time`)**: `hour`, `minute`, `second`, `elapsedSec`, `period` (`morning | afternoon | evening | night`)
- **Audio (`env.audio`)**: `peakHz`, `voiceLevel`, `bands`
- **Face Tracking (`env.face`)**: `ready`, `detected`, `x`, `y`, `size` (Tab5)
- **Device (`env.device`)**: `kind` (`stopwatch | tab5`), `stagePx`, `characterId`, `sceneId`

### Example Motion (`assets/motions/sleepy-yawn.ts`)

```ts
import { defineMotion, ease, parallel, spring, tween, wait, waitUntil } from "../../src/motion/sdk";

export default defineMotion({
  id: "sleepy-yawn",
  name: "Sleepy Yawn",
  version: "1.0.0",
  priority: 40,
  cooldownSec: 45,
  channels: ["head", "eyes", "mouth", "blush", "hair", "body"],

  // Optional automatic sensor trigger (omit for manual/menu-only motions)
  trigger(env) {
    return env.time.period === "night" || (env.power.lowBattery && !env.power.charging);
  },

  *run(ctx) {
    ctx.haptic(12, 35);
    ctx.setMood("sleepy");

    // Tilt back & open mouth smoothly into a yawn
    yield* parallel(
      tween(ctx, "angleY", -0.55, 0.45, ease.outCubic),
      tween(ctx, "angleZ", 0.28, 0.45, ease.outCubic),
      tween(ctx, "mouthOpenY", 0.92, 0.40, ease.inOutQuad),
      tween(ctx, "leftEyeOpen", 0.12, 0.35, ease.outCubic),
      tween(ctx, "rightEyeOpen", 0.12, 0.35, ease.outCubic),
    );

    ctx.impulseHair(0.8, 0.3);
    yield* wait(0.65);

    // Settle back with spring physics and a tiny blush
    yield* parallel(
      spring(ctx, "angleY", 0, 120, 14),
      spring(ctx, "angleZ", 0, 120, 14),
      tween(ctx, "mouthOpenY", 0.0, 0.35, ease.outCubic),
      tween(ctx, "leftEyeOpen", 1.0, 0.35, ease.outCubic),
      tween(ctx, "rightEyeOpen", 1.0, 0.35, ease.outCubic),
      tween(ctx, "blush", 0.45, 0.30, ease.outCubic),
    );

    // Optional reactive hold until user pets her head or 2s elapse
    yield* waitUntil((env, elapsed) => env.touch.zone === "head" || elapsed > 2.0);
    ctx.spawnParticle("heart", 2);
  },
});
```

### QuickJS-Oxide Performance & Safety Rules
1. **Keep `trigger(env)` allocation-free**: `trigger(env)` is polled periodically on the hot 60 Hz path; only read primitive fields on `env` (never allocate arrays/objects/strings inside `trigger`).
2. **Keep hot functions under 255 locals**: QuickJS-Oxide emits `NewSpill` when a single function exceeds 255 locals; keep motion generators concise and factor helpers if large.
3. **Fault isolation**: Motion exceptions are caught by `MotionScheduler` and disable only the offending motion without crashing the watch runtime.

---

## 2. Packing a Motion into `.mot.pak` (`MOTP` v1 + `OXBC` v5)

Compile TypeScript via Bun + QuickJS-Oxide `qjsc` into a verified `.mot.pak`:

```sh
bun run pack:motion -- assets/motions/sleepy-yawn.ts --out dist/motions/sleepy-yawn.mot.pak
```

Verify the pack compiles cleanly and passes tests:

```sh
bun test ./tests/live2d.test.ts
```

*(Watch hot-loads `/spiflash/motions/*.mot.pak` at boot or right after Sync via `m5_pocket_app_eval_oxbc`, calling `globalThis.__pocketMotionRegister(def)`.)*

---

## 3. Packing a Custom Scene Background (`.scene.pak`)

Convert any PNG/JPG image into an Alpha-sorted `PSM_T8` `.scene.pak` (`SCNP` v1, ~217 KiB for 466×466 StopWatch):

```sh
bun run pack:scene -- \
  --id sakura-cafe \
  --name "Sakura Cafe" \
  --bg path/to/background.png \
  --target stopwatch \
  --out dist/scenes/sakura-cafe.scene.pak
```

- Use `--target stopwatch` (`466×466`, `PSM_T8`) for StopWatch so it stays cleanly inside the `768 KiB` JS texture budget (old scenes are evicted automatically on switch).
- Use `--target tab5` (`640×360`) for Tab5.

---

## 4. Deploying via Pull-on-Demand Sync (Web Queue + 1-Tap Watch Pull)

1. Start the Sync Server on your Mac/LAN/cloud host:
   ```sh
   bun run sync:server
   # Opens http://localhost:4690 (bind 0.0.0.0:4690 for LAN watch access)
   ```
2. Queue `.l2d.pak`, `.mot.pak`, or `.scene.pak` files in the web UI (or drop them into `dist/{chars,motions,scenes}/` and queue via `POST /api/queue`).
3. On StopWatch, open the circular menu → tap **Sync**:
   - Watch connects Wi-Fi on demand → calls `GET /api/manifest?token=<device-token>` → downloads each queued pack with CRC-32 verification into `/spiflash/{chars,motions,scenes}/` → hot-loads new motions/characters/scenes immediately → powers Wi-Fi completely off.
