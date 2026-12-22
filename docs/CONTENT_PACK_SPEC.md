# Pocket-Chara Content Pack & Sync Protocol Specification (v2)

Pocket-Chara separates the **device runtime** (ESP32-S3 / ESP32-P4 firmware + pure PocketJS `ui.*` + data-driven Live2D rig + Motion Scheduler) from **hot-swappable content packs** stored in `/spiflash/` and delivered via **Pull-on-Demand Sync**:

| Pack Type | Extension | Magic | Directory on Device | Typical Size | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Character | `.l2d.pak` (alias `.char.pak`) | `L2DP` (v2 / v1) | `/spiflash/chars/` | 140–180 KiB (`@1x PSM_T8`) | Data-driven multi-layer character pack (up to 16 layers, 24 adaptive-aspect textures, 6 deform primitives) |
| Scene | `.scene.pak` | `SCNP` | `/spiflash/scenes/` | 60–512 KiB | Background (`PSM_5650`/`PSM_T8`) + optional foreground overlay (`PSM_T8`, e.g. desk, window frame, snow) |
| Motion | `.mot.pak` | `MOTP` | `/spiflash/motions/` | 1.5–6 KiB (`OXBC v5`) | Modern TypeScript reactive animation / mini-behavior compiled to QuickJS-Oxide bytecode |

---

## 0. Character Pack (`.l2d.pak` v2, Magic `L2DP`)

`.l2d.pak` v2 replaces hardcoded 12-layer / `accStyle` assumptions with a **data-driven per-layer table** (up to **16 layers** and **24 textures**, 100% backward-compatible with v1 packs via a lossless load-time adapter). Every multi-byte field is little-endian.

### Header (`0..64`, 64 bytes — shared with v1)
| Offset | Size | Type | Field |
| :--- | :--- | :--- | :--- |
| `0` | 4 | `u32` | Magic `"L2DP"` (`0x5044324C`) |
| `4` | 2 | `u16` | Format version (`2`; v1 = `1` still accepted) |
| `6` | 2 | `u16` | Flags (bit 0 = `@2x` Tab5 scale; `0` = `@1x` StopWatch scale) |
| `8` | 4 | `u32` | `totalSize` (bytes) |
| `12` | 4 | `u32` | `crc32` (IEEE CRC-32 of bytes `[16..totalSize]`) |
| `16` | 24 | `char[24]` | Null-padded ASCII slug `id` |
| `40` | 24 | `char[24]` | Null-padded UTF-8 display `name` |

### Global Rig Block (`64..160`, 96 bytes = `24 × f32`)
- `[0..4]` `headCx, headCy, headRx, headRy, neckY` (3×3 head warp lattice ellipsoid + neck pivot)
- `[5..7]` `eyeCenterY, irisCenterY, mouthCenterY`
- `[8..12]` `accSplitL, accSplitR, accEarSeamY, accAhogeSeamY, accStyle` (legacy inspection metadata)
- `[13..15]` `hairBackSway, hairSideSway, bangsSway`
- `[16..17]` `defaultTheme (0..2)`, `defaultPhysics (0..2)`
- `[18..19]` `eyeSpanX, eyeSpanY`
- `[20..21]` `layerMask, exprMask`
- `[22]` `accDz` (legacy summary)
- `[23]` **`bodyPivotY`** (`0` defaults to `1.0` bottom-flush bust; `< 1.0` supports chibi full-body / floating sprites)

### Section Counts (`160..164`, 4 bytes)
- `u16 layerCount` (`1..16`), `u16 texCount` (`1..24`)

### Layer Entries (`layerCount` entries in draw order, each 4-byte aligned)
Each v2 layer entry begins with a **64-byte `LayerDesc` header**, immediately followed by `restVerts (f32[vc*6])`, `indices (u16[ic])`, `fullIndices (u16[fullIc])`, and 4-byte alignment padding:

| Rel Offset | Size | Type | Field | Meaning |
| :--- | :--- | :--- | :--- | :--- |
| `0` | 1 | `u8` | `layerId` | Draw slot index (`0..15`) |
| `1` | 1 | `u8` | `texSlot` | Primary texture slot (`0..23`, or `255` empty) |
| `2` | 1 | `u8` | `parent` | `0 = HEAD_CAGE`, `1 = BODY`, `2 = STAGE` |
| `3` | 1 | `u8` | `deformMode` | `0=RIGID`, `1=BODY_TORSO`, `2=PENDULUM_CHAIN`, `3=BEND_TIP`, `4=EYE_SCLERA`, `5=EYE_IRIS`, `6=EYE_LASH`, `7=MOUTH`, `8=CHEEK_PUFF`, `9=EYEBROW`, `10=FX_OVERLAY`, `11=FLIPBOOK` |
| `4` | 1 | `u8` | `springGroup` | `PENDULUM_CHAIN`: `0=back,1=left,2=right,3=bangs`; `BEND_TIP`: `0=earL,1=earR,2=ahoge`; `EYE_*/EYEBROW`: `0=both(gx<0.5),1=leftOnly,2=rightOnly`; `FLIPBOOK`: flags (`bit0=pingpong, bit1=playOnce`) |
| `5` | 1 | `u8` | `opacityParam` | `0 = opaque(1.0)`, `1 = blush (<0.12 hides)`, `2 = hideWhenEyesClosed`, `3 = comicFx (fxSlot/fxOpacity)` |
| `6` | 2 | `u16` | `flags` | Bit 0 (`0x01`) = `STEP_THROTTLE_HALF_PX`; Bit 1 (`0x02`) = `WINK_OVERLAY_SOURCE` |
| `8` | 4 | `u8[4]` | `altTex` | Alternate texture slots (`255` = none): `EYE_LASH` `[happy, blink, shock, smug]`; `MOUTH` `[happy, surprised, shy, playful]`; `FX_OVERLAY` `[fx1, fx2, fx3, fx4]`; `FLIPBOOK` `[clip1, clip2, clip3, clip4]` |
| `12` | 2 | `u16` | `vertexCount` | Vertex count `vc` |
| `14` | 2 | `u16` | `indexCount` | Index count `ic` |
| `16` | 2 | `u16` | `fullIndexCount` | Optional un-hollowed index count `fullIc` |
| `18` | 2 | `u16` | `reserved` | `0` |
| `20` | 16 | `f32[4]` | `box` | Normalized stage bbox `[x0, y0, x1, y1]` |
| `36` | 4 | `f32` | `crownDz` | 3D depth at `gy = 0` (top/root) |
| `40` | 4 | `f32` | `tipDz` | 3D depth at `gy = 1` (bottom/tip) |
| `44` | 4 | `f32` | `rootY` | Weld/seam/pivot Y (`PENDULUM_CHAIN` root `gy`, `BEND_TIP` stage `seamY`, `BODY_TORSO` `pivotY`, `EYE/MOUTH/EYEBROW` `centerY`) |
| `48` | 4 | `f32` | `param0` | Mode param 0 (`PENDULUM`: `swayScale`; `BEND_TIP`: `dirX`; `EYE`: `spanX`; `MOUTH`: `cornerLift`; `CHEEK_PUFF`: `yLo`; `EYEBROW`: `liftScale`; `FLIPBOOK`: `cols`) |
| `52` | 4 | `f32` | `param1` | Mode param 1 (`PENDULUM`: `foreshortenDir -1/0/+1`; `BEND_TIP`: `dirY`; `EYE`: `spanY`; `CHEEK_PUFF`: `yHi`; `EYEBROW`: `angleScale`; `FLIPBOOK`: `rows`) |
| `56` | 4 | `f32` | `param2` | Mode param 2 (`PENDULUM`: `refLen`, negative enables spread; `BEND_TIP`: `tipSpan`; `RIGID`: `>0` bangsCoupling / `<0` bounceCoupling; `CHEEK_PUFF`: `restYaw`; `FLIPBOOK`: `frameCount`) |
| `60` | 4 | `f32` | `param3` | Mode param 3 (`CHEEK_PUFF`: `restRoll` rad; `FLIPBOOK`: `fps`; `0.0` default) |

### Texture Table (`texCount` entries, 4-byte aligned — shared with v1)
- `u8 texSlot (0..23)`, `u8 psm (2=PSM_4444, 3=PSM_8888, 5=PSM_T8)`, `u16 width`, `u16 height`, `u16 flags`, `u32 byteLength`, `u32 reserved`, `u8[byteLength] rawPixels`.
- Dimensions adapt per layer crop aspect ratio within the StopWatch `@1x` pixel budget (e.g. `128×64`, `96×96`, `64×128`, `128×128`, `64×64`, `64×32`).

---

## 1. Modern TS Motion Pack (`.mot.pak`, Magic `MOTP`)

### Authoring Experience
Creators write standard TypeScript using `@pocket-chara/motion` (provided at zero runtime cost by the host app via `globalThis.__motionSdk` and `globalThis.__registerMotion`):

```ts
import { defineMotion, ease, parallel, spring, tween, wait, waitUntil } from "@pocket-chara/motion";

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
    ctx.fx.expr(null);
  },
});
```

Compile with:
```bash
bun run pack:motion assets/motions/coffee-stretch.ts -o dist/motions/coffee-stretch.mot.pak
```

### Exposed StopWatch Hardware & Environment API (`DeviceEnv`)

Every motion receives a live `env: DeviceEnv` on `trigger(env)` and every frame inside `ctx.env`:

| Domain | Fields | Notes |
| :--- | :--- | :--- |
| `env.imu` | `ax, ay, az, gx, gy, gz, accelMag, shake, tiltX, tiltY, orientation, available` | `orientation`: `"upright" \| "left" \| "right" \| "upside_down" \| "face_up" \| "face_down"` |
| `env.touch` | `active, x, y, nx, ny, vx, vy, holdMs, zone, tapStreak, justTapped, justReleased` | `zone`: `"head" \| "face" \| "cheek_l" \| "cheek_r" \| "chest" \| "edge" \| "none"` |
| `env.buttons` | `mask, left, right, up, down, a, b, pressedMask` | Hardware button state + rising edge mask |
| `env.power` | `batteryPct, charging, lowBattery` | Enables sleepy low-battery reactions & charging glow |
| `env.time` | `hour, minute, second, period, uptimeMs` | `period`: `"morning" \| "day" \| "evening" \| "night"` |
| `env.audio` | `level, peakHz, bands, speaking` | Microphone spectrum / ambient sound reactivity |
| `env.face` | `detected, x, y` | Tab5 camera face-tracking (inactive on StopWatch) |
| `env.device` | `target, width, height, character, mood, scene` | Current device & presentation state |

### Motion Outputs (`ctx.rig`, `ctx.fx`, `ctx.storage`)
- **`ctx.rig`**: additive deltas (`headYaw, headPitch, headRoll, bodyX, bodyY, bodyScale, gazeX, gazeY, squishX, squishY, blush, hairWindX, hairWindY, opacity`) and soft overrides (`eyeOpen, eyesHappy, mouth, mood`).
- **`ctx.fx`**: `haptic("tap" | "soft" | "double")`, `tone(freqHz, durationMs)`, `particle("heart" | "star", count)`, `toast(msg)`, `setScene(name)`.
- **`ctx.storage`**: per-motion persistent key-value store (`get`, `set`) for streaks/affection/cooldowns.

### Binary Format (`.mot.pak` v1)
64-byte little-endian header + `OXBC v5` bytecode payload:

| Offset | Size | Type | Field |
| :--- | :--- | :--- | :--- |
| `0` | 4 | `char[4]` | Magic `"MOTP"` (`0x50544F4D`) |
| `4` | 2 | `u16` | Format version (`1`) |
| `6` | 2 | `u16` | Flags (`0`) |
| `8` | 4 | `u32` | `payload_len` (OXBC bytecode bytes) |
| `12` | 4 | `u32` | `payload_crc32` (IEEE CRC32 of payload) |
| `16` | 32 | `char[32]` | Null-terminated motion `id` |
| `48` | 8 | `u8[8]` | First 8 bytes of OXBC engine ABI fingerprint |
| `56` | 8 | `u8[8]` | Reserved (`0`) |
| `64` | `payload_len` | `u8[]` | `OXBC v5` bytecode (invokes `globalThis.__registerMotion(...)`) |

---

## 2. Scene Pack (`.scene.pak`, Magic `SCNP`)

64-byte little-endian header + background texture bytes + optional foreground overlay texture bytes:

| Offset | Size | Type | Field |
| :--- | :--- | :--- | :--- |
| `0` | 4 | `char[4]` | Magic `"SCNP"` (`0x504E4353`) |
| `4` | 2 | `u16` | Format version (`1`) |
| `6` | 2 | `u16` | Flags (bit 0 = has foreground texture) |
| `8` | 2 | `u16` | `bg_w` (power-of-two, `<= 512`) |
| `10` | 2 | `u16` | `bg_h` (power-of-two, `<= 512`) |
| `12` | 2 | `u16` | `bg_psm` (`0 = PSM_5650`, `5 = PSM_T8`) |
| `14` | 2 | `u16` | Reserved (`0`) |
| `16` | 4 | `u32` | `bg_len` |
| `20` | 2 | `u16` | `fg_w` (`0` if absent) |
| `22` | 2 | `u16` | `fg_h` (`0` if absent) |
| `24` | 2 | `u16` | `fg_psm` (`5 = PSM_T8` recommended for transparent foreground props) |
| `26` | 2 | `u16` | Reserved (`0`) |
| `28` | 4 | `u32` | `fg_len` (`0` if absent) |
| `32` | 4 | `u32` | `payload_crc32` (IEEE CRC32 of `bg_bytes + fg_bytes`) |
| `36` | 24 | `char[24]` | Null-terminated display name |
| `60` | 4 | `u32` | Optional theme accent ABGR (`0` = default) |
| `64` | `bg_len + fg_len` | `u8[]` | Background pixels/palette+indices, then foreground pixels/palette+indices |

---

## 3. Pull-on-Demand Sync Protocol (`manifest.json`)

Designed for ultra-low-power ESP32-S3 wearables without BLE or a native phone app:
1. **First-time Wi-Fi + Server setup**: Tap `Sync` -> `Wi-Fi QR` on StopWatch -> scan QR with phone camera -> fill Wi-Fi SSID/password & Sync Server URL -> StopWatch saves to NVS and turns SoftAP off.
2. **Everyday updates**: Queue characters, scenes, or Modern TS motions in the Web Sync Portal (`bun run sync:server`).
3. **One-tap or USB-C auto-sync**: Tap `Sync` on StopWatch (or plug in USB-C charger) -> StopWatch wakes Wi-Fi STA for ~2–5 seconds -> fetches `GET <sync_url>/api/device/<token>/manifest.json` -> downloads only changed/new packs -> verifies magic & CRC32 -> atomically writes to `/spiflash/{chars,scenes,motions}/` -> **immediately calls `esp_wifi_stop()`** -> hot-reloads in-place.

### `manifest.json` Schema
```json
{
  "version": 1,
  "updatedAt": 1765890000,
  "active": {
    "character": "Mika",
    "scene": "Night Desk"
  },
  "packs": [
    {
      "kind": "motion",
      "id": "coffee-stretch",
      "file": "coffee-stretch.mot.pak",
      "sha256": "a1b2c3...",
      "size": 2140,
      "url": "/packs/motions/coffee-stretch.mot.pak"
    }
  ]
}
```
