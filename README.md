# Pocket Chara

Multi-character, **Nano Banana 3** layered Live2D interactive anime companion & creator toolkit for **M5Stack StopWatch (ESP32-S3, 466×466 AMOLED)**, **Sugarat (ESP32-S3, 360×360 round LCD)**, and **M5Stack Tab5 (ESP32-P4)**, built directly on:

- **Upstream PocketJS (`pocket-nexus/pocketjs` @ `main` + `setMesh`/`setMeshCage` PR #849)** — standard **QuickJS-ng** runtime (no QuickJS-Oxide fork required), zero-copy Flash XIP `rgba4` ArtMesh textures (`tex_tri_nearest_rgba4444_rgb565_fixed16`), and native `rgb565` `512×512` parallax backgrounds.
- **Board Targets (`pocket-nexus/pocket-targets`)** — composable ESP-IDF BSPs & hosts (`@pocketjs/targets/m5stack-stopwatch`, `@pocketjs/targets/sugarat`) and PR #11 standard driver interfaces.

## Built-In Roster (8 Characters / 9 Scenes)

Generated deterministically from baked `.l2d.pak` v2 assets by [`tools/generate-roster.ts`](tools/generate-roster.ts) into [`src/generated/builtin_roster.ts`](src/generated/builtin_roster.ts):

| # | Character | Layers | Textures | Default Scene |
| :-: | --- | :-: | :-: | --- |
| 1 | **Kazusa** (冬马和纱) | 12 | 17 | `Xmas Snow` |
| 2 | **Setsuna** (小木曾雪菜) | 15 (incl. 3 swaying ribbons/hairclip) | 20 | `Xmas Tree` |
| 3 | **Mika** | 12 | 17 | `Tech` |
| 4 | **DeepSeek** | 13 | 21 | `Whale` |
| 5 | **Marin** | 13 | 21 | `Studio` |
| 6 | **Rei** | 14 | 22 | `Grid` |
| 7 | **Sora** | 12 | 17 | `Class` |
| 8 | **PocketJS** | 15 | 23 | `Sakura` |

Plus `Black` (`#000000`) for 9 selectable scenes in total.

## Architecture

- **`src/live2d/`**: Pure TypeScript 60 Hz Live2D ArtMesh deformer, 3×3 head warp cage, 3-segment hair pendulum physics, gaze tracking, expressions, and `.l2d.pak` v1/v2 binary parser (`character_pack.plain.ts`, `engine.plain.ts`).
- **`src/shared/`**:
  - `driver_bridge.ts`: Framework-agnostic bridge adapting both PR #11 `std.*` driver wire channels (`sugarat`) and direct `pocket_bridge` fields (`m5stack-stopwatch`) to `pak_bridge.plain.ts` with zero SolidJS runtime dependency.
  - `round_app.ts`: Single parameterized pure PocketJS `ui.*` round-screen Live2D application shared by **M5Stack StopWatch (`466×466`)** and **Sugarat (`360×360`)**.
- **`apps/stopwatch/`**: Upstream `@pocketjs/targets/m5stack-stopwatch` host config (`mode: "js"`), 20-line `main.tsx`, and lightweight strict-warnings-clean `native/stopwatch_chara` C module (Core-0 BMI270 50 Hz IMU + PM1 battery task, RX8130 RTC clock, IOE1 haptic motor, CO5300 brightness, KEYA/KEYB hardware buttons).
- **`apps/sugarat/`**: Upstream `@pocketjs/targets/sugarat` host config (`mode: "js"`, pure PR #11 standard drivers — zero app-local C code) and 20-line `main.tsx`.
- **`tools/generate-roster.ts`**: Verifies every character PNG dimension against its `.l2d.pak` binary, bakes `512×512` background PNGs, writes `src/generated/builtin_roster.ts`, and populates `apps/{stopwatch,sugarat}/images/` + `images.json`.

## Quick Start

```sh
# 1. Regenerate built-in roster & verified image manifests
bun run roster:gen

# 2. Bundle checks (StopWatch, Sugarat, Tab5) and unit tests
bun run check
bun run test

# 3. Build firmware on upstream pocketjs (ESP-IDF >= 6.0)
POCKETJS_ROOT=/path/to/pocketjs bun run build:stopwatch
POCKETJS_ROOT=/path/to/pocketjs bun run build:sugarat
```

### Flashing

- **M5Stack StopWatch (`466×466` AMOLED)**:
  ```sh
  esptool --chip esp32s3 -p /dev/cu.usbmodem101 -b 921600 \
    --before default-reset --after hard-reset write-flash \
    --flash-mode qio --flash-freq 80m --flash-size 16MB \
    0x0 .pocket-build/stopwatch/stopwatch-chara.bin
  ```
- **Sugarat (`360×360` round LCD)**:
  ```sh
  esptool --chip esp32s3 -p /dev/cu.usbmodem1101 -b 921600 \
    --before default-reset --after hard-reset write-flash \
    --flash-mode dio --flash-freq 80m --flash-size 16MB \
    0x0 .pocket-build/sugarat/sugarat-chara.bin
  ```

## Controls

| Input | StopWatch (`466×466`) | Sugarat (`360×360`) |
| --- | --- | --- |
| Touch drag / tap | Gaze follow, head pat / tap reactions & particles | Gaze follow, head pat / tap reactions & particles |
| Top status pill | Opens circular menu (shows Character, RTC `HH:MM`, Battery) | Opens circular menu (shows Character, Battery) |
| Physical key A / Side key | Short tap cycles mood (+ haptic) | Short click switches next character + matched scene (+ tone) |
| Physical key B | Short tap cycles scene (+ haptic) | — |
| Physical keys A + B chord | Switch next character + matched scene (+ haptic) | — |

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
