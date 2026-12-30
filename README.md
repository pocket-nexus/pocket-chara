# Pocket Chara

Multi-character Live2D anime companion & creator toolkit with pluggable image generation and editing for **M5Stack StopWatch (ESP32-S3)** and **M5Stack Tab5 (ESP32-P4)**, built on:

- **Perceus-UI v1 / QuickJS-Oxide** (`Eric-Song-Nop/quickjs-oxide` @ `feat/pocket-chara`, based on `pocket-nexus/quickjs-oxide` PR #212 + `OP.setMesh`)
- **PocketJS** (`Eric-Song-Nop/pocketjs` @ `feat/pocket-chara`, with `OP.setMesh`, dual-core ESP32-S3 `pocket_render_lanes`, fixed-point `TEX_TRI`, and batched ESP32-P4 `render-ppa`)
- **M5Stack Firmware** (`Eric-Song-Nop/m5stack-firmware` @ `feat/pocket-chara`)

## Highlights

- **Bundled Characters (`assets/characters/` & `assets/raw/`)**:
  - Ships with 3 complete multi-layer characters — **Mika** (built-in default), **Sora**, and **PocketJS** — including source artwork, QA contact sheets, and baked `.l2d.pak` v1 binaries.
- **Self-Contained `.l2d.pak` v1 Character Packs (`src/live2d/character_pack.plain.ts`)**:
  - Single binary file per character (**~279 KiB @1x** for StopWatch, **~1.1 MiB @2x** for Tab5) with CRC-32 integrity verification, 24-float rig anchors, streamlined pruned 2D ArtMeshes (~91 verts / ~62 tris), and pre-encoded PocketJS `PSM_4444` SWAR textures (parser remains compatible with `PSM_8888`).
  - StopWatch's 3.94 MB `/spiflash` FAT `storage` partition holds **up to 12 characters** alongside built-in **Mika**; Tab5 loads external characters from the same `/spiflash/chars/` layout.
  - Supports arbitrary anime proportions, color-agnostic eye extraction (`eyeSclera` / `eyeIris` / `eyeLash`), adaptive green/magenta/cyan chromakeying, optional omitted layers, and 6 accessory physics styles (`none`, `cat_ears_ahoge`, `ears_only`, `hat_rigid`, `glasses`, `hairpin`).
- **60 Hz Generic Live2D Physics, Gaze & Expression Rig (`src/live2d/engine.plain.ts`)**:
  - Dynamic Cubism-style 3×3 Master Head Warp Deformer lattice (9 control points, dense JS array tables for fast QuickJS-Oxide indexing) pinned to the neck joint, 3-segment arc-length-preserving hair pendulums, independent L/R eyelid winking with closed-eye lash rendering, BMI270 6-axis IMU tilt/gravity sway, 6 sticky expressions (`Normal`, `Happy`, `Wink`, `Shy`, `Surprised`, `Sleepy`), and 4 motion presets (`Nod`, `Head Tilt`, `Breeze`, `Bounce`).
  - Zero Live2D-specific code in PocketJS or Perceus-UI: renders through generic `OP.setMesh` over standard `<View>` host nodes.
- **M5Stack StopWatch (ESP32-S3 — 466×466) & Tab5 (ESP32-P4 — 1280×720)**:
  - **StopWatch (`programs/stopwatch/`)**: dual-core `pocket_render_lanes` 100% bit-exact `1×1` SWAR `RGBA4444` software rasterization + 466px circular bezel chord clipping (**22.6–27.9 FPS** steady-state, `slow=0`), bottom-flush `376×376` round-bezel stage (zero bottom black bar), zero-slop raw touch follow, BMI270 IMU, haptics, and an **on-demand Wi-Fi SoftAP** (`M5StopWatch-L2D-XXXX` -> `http://192.168.4.1`) for phone/desktop `.l2d.pak` uploads without burning Wi-Fi SRAM during normal rendering.
  - **Tab5 (`programs/tab5/`)**: `640×360` dual-lane PPA rendering with ESP32-P4 hardware **PPA SRM 2× bilinear-filtered upscaling + 90° rotation** to the full `1280×720` MIPI-DSI panel, collapsible right-side Studio menu with centered full-screen stage, and **real-time front-camera face tracking** (`SC202CS` MIPI-CSI + hardware 24 MHz Clock Router XCLK + LUT grey-world WB + `espressif/human_face_detect` `ESPDET_PICO_224_224_FACE`, **~16–19.4 FPS** with live AI face tracking).
- **Character Creation CLI + Agent Skill**:
  - [`tools/decompose.mjs`](tools/decompose.mjs) generates portraits, edits individual layers or [cuts 12 layers from one edited grid](docs/IMAGE_PROVIDERS.md#one-edit-for-12-layers). Use Gemini, GPT Image or [a local adapter](docs/IMAGE_PROVIDERS.md) with the same baker.
  - [`tools/bake-live2d-mesh.py`](tools/bake-live2d-mesh.py): adaptive chromakeying, semantic eye/mouth extraction, pruned ArtMesh baking, QA contact sheets, and `.l2d.pak` packing.
  - [`skills/live2d-character-maker/SKILL.md`](skills/live2d-character-maker/SKILL.md) covers generation, decomposition, QA, simulation, and hardware upload.
- **Dual-Device, Dual-Engine Web Simulator (`tools/sim/`)**:
  - Switch between **StopWatch (466×466)** and **Tab5 (640×360)**, **QuickJS-Oxide WASM (`.oxc`)** and **Browser JS**, auto-discover local `.l2d.pak` packs, or drag-and-drop any `.l2d.pak` file to hot-load live.

## Quick Start

```sh
# 0. Fetch vendored fork toolchains (quickjs-oxide, pocketjs, m5stack-firmware) & build qjsc
bun run setup:vendor

# 1. Strict Perceus-UI type & ownership checks (0 diagnostics)
bun run check

# 2. Run headless physics, bridge, and .l2d.pak binary tests
bun run test

# 3. Compile strict .oxc + PocketJS .pak + hardware .oxide.pkb bundles
bun run build:bundles

# 4. Launch the interactive Dual-Device Simulator (supports .l2d.pak drag-and-drop)
bun run sim
# Open http://127.0.0.1:4680/
```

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

# 4a. Push over on-demand Wi-Fi SoftAP (tap Upload on StopWatch first)
bun run push:char -- --pak assets/characters/nova/nova-stopwatch.l2d.pak --url http://192.168.4.1

# 4b. Or pack & flash directly to the StopWatch / Tab5 `storage` partition over USB
bun run push:char -- --usb --port /dev/cu.usbmodem101 \
  --paks assets/characters/pocketjs/pocketjs-stopwatch.l2d.pak assets/characters/nova/nova-stopwatch.l2d.pak
```

## Building & Flashing Firmware (ESP-IDF v6.2+)

### M5Stack StopWatch (ESP32-S3)

```sh
cd programs/stopwatch
idf.py -B build-oxide \
  -DM5_POCKET_APP_MODE=OXIDE \
  set-target esp32s3 build flash monitor
```

### M5Stack Tab5 (ESP32-P4)

```sh
cd programs/tab5
idf.py -B build-oxide \
  -DM5_POCKET_APP_MODE=OXIDE \
  set-target esp32p4 build flash monitor
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
