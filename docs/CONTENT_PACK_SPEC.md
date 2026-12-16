# Pocket-Chara Content Pack & Sync Protocol Specification (v1)

Pocket-Chara separates the **device runtime** (ESP32-S3 / ESP32-P4 firmware + pure PocketJS `ui.*` + Live2D rig + Motion Scheduler) from **hot-swappable content packs** stored in `/spiflash/` and delivered via **Pull-on-Demand Sync**:

| Pack Type | Extension | Magic | Directory on Device | Typical Size | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Character | `.l2d.pak` (alias `.char.pak`) | `L2DP` | `/spiflash/chars/` | 140–220 KiB (`PSM_T8`) | Layered character textures + rig/mesh offsets |
| Scene | `.scene.pak` | `SCNP` | `/spiflash/scenes/` | 60–512 KiB | Background (`PSM_5650`/`PSM_T8`) + optional foreground overlay (`PSM_T8`, e.g. desk, window frame, snow) |
| Motion | `.mot.pak` | `MOTP` | `/spiflash/motions/` | 1.5–6 KiB (`OXBC v5`) | Modern TypeScript reactive animation / mini-behavior compiled to QuickJS-Oxide bytecode |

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
