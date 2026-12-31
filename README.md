# Pocket Chara

Multi-character layered Live2D interactive anime companion & creator toolkit with [GPT Image, Gemini and local adapters](docs/IMAGE_PROVIDERS.md) for **M5Stack StopWatch (ESP32-S3, 466×466 AMOLED)**, **Sugarat (ESP32-S3, 360×360 round LCD)**, and **M5Stack Tab5 (ESP32-P4)**, built directly on:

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

## Create & Deploy a New Anime Character

Choose a provider for `bun run decompose`. Set its key in the environment when needed. The image provider handles optional `--detect-rig` requests by default. Use `--vision-provider` to choose a different one.

| Provider | Key | Image model | Vision model |
| --- | --- | --- | --- |
| `--provider gemini` (default) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-nano-banana-3` | `gemini-3.5-flash-lite` |
| `--provider openai` | `OPENAI_API_KEY` | [`gpt-image-2.6-sunburst`](https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst) | `gpt-5-mini` |
| `--provider ./adapter.mjs` | Adapter-defined | Adapter-defined | Optional |

Override the defaults with `--model` and `--vision-model`. Use `--print-prompts` for keyless manual generation or `--usage-log dist/usage.jsonl` to record provider-reported tokens. See [the adapter contract and cost example](docs/IMAGE_PROVIDERS.md) for supported formats, mixing models and estimating the cost of retries. The previous `tools/nano-banana-decompose.mjs` entry point still works.

### Try a 12-layer grid offline

This example cuts a [real GPT Image result](docs/pocketjs-atlas.png) and reuses the original PocketJS rig. Activate a Python 3.10+ environment with Pillow. No credentials or network access are needed.

```sh
bun run decompose -- --name pocketjs-sheet --chroma green \
  --master assets/raw/pocketjs/pocketjs_master.jpg --from-atlas docs/pocketjs-atlas.png \
  --out dist/pocketjs-sheet/raw
bun run bake:character -- --name pocketjs-sheet --display-name "PocketJS Sheet" \
  --raw-dir dist/pocketjs-sheet/raw --rig assets/raw/pocketjs/pocketjs_rig.json \
  --out-dir dist/pocketjs-sheet/baked --chroma green
```

Open `dist/pocketjs-sheet/baked/preview_composite.png`. To generate a new sheet in a fresh directory, use `--atlas` with an image editor. The [grid workflow and cost comparison](docs/IMAGE_PROVIDERS.md#one-edit-for-12-layers) cover the resolution trade-off and individual repairs. Separate layer edits remain the default.

### Try GPT Image on one layer

The [PocketJS expression comparison](docs/pocketjs-gpt-image.png) shows the bundled Nano Banana layers on the left of each pair and GPT Image on the right. Both use the same portrait and rig. We made 12 layers with the built-in GPT Image tool and retried three of them to fix neck overlap, closed eyelids and the shocked expression. Both device packs passed CRC checks and browser preview. The CLI's OpenAI requests were tested with simulated responses.

This uses the bundled PocketJS portrait and a separate output directory. Add `--print-prompts` to print JSON without an API key, network calls or file writes.

```sh
bun run decompose -- --provider openai --quality medium --name pocketjs-gpt \
  --master assets/raw/pocketjs/pocketjs_master.jpg --chroma green \
  --only eyes_no_iris --out dist/pocketjs-gpt/raw
```

The first edit should preserve the full portrait and erase just the irises. Each of the 12 layers uses a separate edit of the same master. The next command uses `--skip-existing` to finish the pack without paying for that first layer twice. Reuse the original rig **only** when the portrait is unchanged.

```sh
bun run decompose -- --provider openai --quality medium --name pocketjs-gpt \
  --chroma green --out dist/pocketjs-gpt/raw --skip-existing

bun run bake:character -- --raw-dir dist/pocketjs-gpt/raw --name pocketjs-gpt \
  --display-name "PocketJS GPT" --rig assets/raw/pocketjs/pocketjs_rig.json \
  --out-dir dist/pocketjs-gpt/baked --chroma green
bun run push:char -- --inspect dist/pocketjs-gpt/baked/pocketjs-gpt-stopwatch.l2d.pak
```

Inspect `preview_composite.png` and the eye and mouth textures before deploying. If a turn exposes a gap below the jaw, re-roll `--only body` with more neck overlap. Keep shocked eyes and the open mouth inside the original rig boxes. See the [character maker guide](skills/live2d-character-maker/SKILL.md) for visual checks and manual generation.

### Generate a new character

Use a fresh slug or output directory. The CLI reuses an existing master. Add `--master-only` to inspect a newly generated portrait before paying for all layers.

```sh
# 1. Generate (or normalize --master img.png) and decompose in parallel
bun run decompose -- \
  --name nova \
  --prompt "Cyberpunk anime girl with twin-tail indigo hair, amber eyes, white tech jacket" \
  --chroma auto \
  --detect-rig

# 2. Bake ArtMeshes + QA previews + StopWatch (@1x) & Tab5 (@2x) .l2d.pak files
bun run bake:character -- \
  --raw-dir assets/raw/nova \
  --name nova \
  --display-name "Nova" \
  --out-dir assets/characters/nova

# 3. Inspect .l2d.pak integrity & metrics
bun run push:char -- --inspect assets/characters/nova/nova-stopwatch.l2d.pak
```

For Sugarat and StopWatch, add the character to `ROSTER_CHARACTERS` in [tools/generate-roster.ts](tools/generate-roster.ts). Register any new backgrounds in `ROSTER_SCENES`. Follow [Quick Start](#quick-start) to regenerate the manifests, build and flash the firmware. Both round-screen apps bundle these assets at build time.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
