---
name: pocket-chara-motion-maker
description: Author, test, compile, and deploy Modern TS reactive Live2D motions (`.mot.pak`) and custom scene backgrounds (`.scene.pak`) for M5Stack StopWatch & Tab5 using the Pocket-Chara Motion SDK (`defineMotion`, `tween`, `spring`, `parallel`, `waitUntil`), full `DeviceEnv` hardware sensors (IMU, touch zones, buttons, battery, clock, audio, face tracking), and Pull-on-Demand Sync or USB storage packing. Use when the user wants to create a new character animation/gimmick, make a character react to device sensors or real-world environment, pack a custom background scene, or push content packs to the watch.
---

# Pocket-Chara Reactive Motion & Scene Maker (`.mot.pak` / `.scene.pak`)

Create rich, sensor-reactive animations in **Modern TypeScript** (coroutines, `tween`, `spring`, `parallel`, `wait`, `waitUntil`, hardware haptics/tones/particles, expression overrides, and full `MotionRigPatch` squash/stretch/tremor/eyebrow/pupil/FX/flipbook channels) and custom scene packs, compile them into self-contained `.mot.pak` (`MOTP` v1 + QuickJS-Oxide `OXBC` v5) or `.scene.pak` (`SCNP` v1 `PSM_5650` bg + optional `PSM_T8` fg), verify zero per-frame allocations, and push them straight to M5Stack StopWatch or Tab5.

> For full binary schemas and host API details, see [`docs/CONTENT_PACK_SPEC.md`](../../docs/CONTENT_PACK_SPEC.md).

---

## 1. Authoring a Modern TS Motion (`assets/motions/<id>.ts`)

Motions use the declarative SDK in [`src/motion/sdk.ts`](../../src/motion/sdk.ts) (`defineMotion`, `*play(ctx)`). Every motion receives a read-only **`env: DeviceEnv`** exposing all StopWatch/Tab5 sensors:

- **IMU (`env.imu`)**: `ready`, `ax/ay/az` (g), `gx/gy/gz` (deg/s), `tiltX/tiltY`, `shakeEnergy`, `accelMag`, `freefall`, `orientation` (`upright | left | right | upside_down | face_up | face_down`)
- **Touch (`env.touch`)**: `down`, `x/y`, `normX/normY`, `vx/vy`, `holdSec`, `taps`, `zone` (`none | head | face | cheek_l | cheek_r | body | edge`) — note `head`/`cheek_l`/`cheek_r`/`face` are bounded to her head silhouette so sweeping along the bezel stays `"edge"`.
- **Buttons (`env.buttons`)**: `mask`, `a`, `b`, `chord`, `justA`, `justB`, `justChord`
- **Power (`env.power`)**: `batteryPct` (0–100), `charging`, `lowBattery` (`<= 15%`)
- **Clock (`env.time`)**: `hour`, `minute`, `second`, `elapsedSec`, `period` (`morning | afternoon | evening | night`)
- **Audio (`env.audio`)**: `peakHz`, `voiceLevel`, `bands`
- **Face Tracking (`env.face`)**: `ready`, `detected`, `x`, `y`, `size` (Tab5)
- **Device (`env.device`)**: `kind` (`stopwatch | tab5`), `stagePx`, `characterId`, `sceneId`

### Available `ctx.rig` (`MotionRigPatch`) & `ctx.fx` Channels
- **Head & Body**: `angleX/Y/Z`, `bodyAngleX/Z`, `bodyY`, `bounceY`, `squishX/Y`, `dropY`, `fallX`, `fallRoll`
- **Eyes & Brows**: `eyeBallX/Y`, `leftEyeOpen`, `rightEyeOpen`, `eyeSmile`, `irisScale` (`0.35..1.35`), `browLY`, `browRY`, `browAngle` (`-1..1`)
- **Mouth, Cheeks & Hair**: `mouthOpenY`, `mouthForm`, `blush`, `pout`, `earFold`, `ahoge`, `hairImpulseX`
- **Comic FX & Flipbooks**: `tremor` (`0..1`), `fxSlot` (`0..4`), `fxOpacity` (`0..1`), `clip` (`0..4`), `clipSpeed`
- **One-Shot Effects (`ctx.fx`)**:
  - `ctx.fx.expr("calm" | "happy" | "wink" | "shy" | "surprised" | "sleepy" | "shock" | "smug" | "playful" | "pout" | null)`
  - `ctx.fx.haptic(ms, strength)`, `ctx.fx.tone(hz, sec)`, `ctx.fx.particle("heart" | "star", count)`, `ctx.fx.setScene(id)`

### Example Motion (`assets/motions/sleepy-yawn.ts`)

```ts
import { defineMotion, ease, spring, tween, wait, waitUntil } from "../../src/motion/sdk";

export default defineMotion({
  id: "sleepy-yawn",
  name: "Sleepy Yawn",
  priority: 12,
  cooldownSec: 45,

  // Optional automatic sensor trigger (omit for manual/menu-only motions)
  trigger: (env) => env.time.period === "night" || (env.power.lowBattery && !env.power.charging),

  *play(ctx) {
    ctx.fx.haptic(12, 35);
    ctx.fx.expr("sleepy");

    // Tilt back, stretch slightly, and open mouth smoothly into a yawn
    yield* tween(
      ctx.rig,
      {
        angleY: -0.45,
        angleZ: 0.24,
        squishY: 0.06,
        squishX: -0.04,
        mouthOpenY: 0.9,
        leftEyeOpen: 0.12,
        rightEyeOpen: 0.12,
        browLY: 0.25,
        browRY: 0.25,
      },
      { dur: 0.42, ease: ease.outCubic },
    );

    yield* wait(0.65);

    // Settle back with spring physics and a tiny blush
    yield* spring(
      ctx.rig,
      {
        angleY: 0,
        angleZ: 0,
        squishX: 0,
        squishY: 0,
        mouthOpenY: 0,
        leftEyeOpen: 1,
        rightEyeOpen: 1,
        browLY: 0,
        browRY: 0,
        blush: 0.42,
      },
      { stiffness: 140, damping: 15 },
    );

    // Optional reactive hold until user pets her head or 2s elapse
    yield* waitUntil(() => ctx.env.touch.zone === "head", { timeout: 2.0 });
    ctx.fx.expr(null);
    ctx.fx.particle("heart", 2);
  },
});
```

### QuickJS-Oxide Performance & Safety Rules
1. **Keep `trigger(env)` allocation-free**: `trigger(env)` runs on the 60 Hz loop; only read primitive fields on `env` (never allocate arrays/objects/strings inside `trigger`).
2. **Keep hot functions under 255 locals**: QuickJS-Oxide emits `NewSpill` when a single function exceeds 255 locals; keep motion generators concise and factor helpers if large.
3. **Fault isolation**: Motion exceptions are caught by `MotionScheduler` and disable only the offending motion without crashing the watch runtime.

---

## 2. Packing a Motion into `.mot.pak` (`MOTP` v1 + `OXBC` v5)

Compile TypeScript via Bun + QuickJS-Oxide `qjs` into a verified `.mot.pak`:

```sh
bun run pack:motion -- assets/motions/sleepy-yawn.ts --out dist/motions/sleepy-yawn.mot.pak
```

*(If `vendor/quickjs-oxide/target/release/qjs` is missing after a cache clean, rebuild it with `(cd vendor/quickjs-oxide && cargo build --release --bin qjs)`.)*

Verify the pack compiles cleanly and passes tests:

```sh
bun run test
```

*(Watch hot-loads `/spiflash/motions/*.mot.pak` at boot or right after Sync via `m5_pocket_app_eval_oxbc`, calling `globalThis.__pocketMotionRegister(def)`.)*

---

## 3. Packing a Custom Scene Background (`.scene.pak`)

Convert any PNG/JPG background (and optional transparent foreground overlay) into a verified `.scene.pak` (`SCNP` v1: opaque `PSM_5650` RGB565 background + optional Alpha-sorted `PSM_T8` foreground):

```sh
# StopWatch (512x512 gives clean overscan for head-tracked parallax on the 466x466 round screen, ~512 KiB)
bun run pack:scene -- \
  --bg assets/backgrounds/bg_deepseek_room_master.jpg \
  --name "Whale Room" \
  --size 512x512 \
  -o dist/scenes/deepseek-room-stopwatch.scene.pak

# Tab5 (512x256 wide landscape, ~256 KiB)
bun run pack:scene -- \
  --bg assets/backgrounds/bg_deepseek_room_master.jpg \
  --name "Whale Room" \
  --size 512x256 \
  -o dist/scenes/deepseek-room-tab5.scene.pak
```

- **Auto-match character-to-scene pairing**: Name the staged scene `<charId>-<slug>.scene.pak` (e.g. `deepseek-room.scene.pak`, `marin-studio.scene.pak`, `rei-grid.scene.pak`). `tools/push-char.mjs --scenes` strips `-stopwatch` automatically when staging into `/spiflash/scenes/`, and `live2d_chars.c` automatically switches to the matching scene whenever the user switches characters!
- Users can still press **`B`** (or tap Scene in the circular menu) to cycle freely across all external `.scene.pak` scenes and built-in scenes.
- Optional foreground framing overlay: pass `--fg path/to/fg_transparent.png --fg-size 256x256` (drawn in front of the character with subtle depth parallax).

---

## 4. Deploying via Pull-on-Demand Sync or USB Storage

### Option A — Pull-on-Demand Sync (Web Queue + 1-Tap Watch Pull)
1. Start the Sync Server on your Mac/LAN/cloud host:
   ```sh
   bun run sync:server
   # Opens http://localhost:4690 (bind 0.0.0.0:4690 for LAN watch access)
   ```
2. Queue `.l2d.pak`, `.mot.pak`, or `.scene.pak` files in the web UI (or via `POST /api/queue`).
3. On StopWatch, open the circular menu → tap **Sync**:
   - Watch connects Wi-Fi on demand → calls `GET /api/manifest?token=<device-token>` → downloads each queued pack with CRC-32 verification into `/spiflash/{chars,motions,scenes}/` → hot-loads new motions/characters/scenes immediately → powers Wi-Fi completely off.

### Option B — USB Storage Flash (`0xC10000`)
Bundle characters + scenes directly into `stopwatch-storage.bin` (3.94 MB FATFS, ~9s USB flash):
```sh
bun run push:char -- --usb --port /dev/cu.usbmodem* --active deepseek \
  --paks assets/characters/deepseek/deepseek-stopwatch.l2d.pak \
  --scenes dist/scenes/deepseek-room-stopwatch.scene.pak
```
