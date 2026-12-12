# Pocket Live2D for M5Stack StopWatch & Tab5

Multi-character, **Nano Banana 3** layered anime Live2D player & creator toolkit for **M5Stack StopWatch (C152)** and **M5Stack Tab5**, built on:

- **Perceus-UI v1** (`pocket-nexus/quickjs-oxide` @ `feat/perceus-ui-v1`)
- **PocketJS** (`Eric-Song-Nop/pocketjs` @ `feat/guest-oxide-perceus`)
- **M5Stack Firmware** (`Eric-Song-Nop/m5stack-firmware` @ `feat/oxide-perceus-ui`)

## What's Inside

- **Self-Contained `.l2d.pak` v1 Character Packs (`src/live2d/character_pack.plain.ts`)**:
  - Single binary file per character (**~250–300 KiB @1x** for StopWatch, **~1.0–1.2 MiB @2x** for Tab5) with CRC-32 integrity check, 24-float rig anchors, pruned 2D ArtMeshes, and pre-encoded PocketJS `PSM_4444` / `PSM_8888` textures.
  - StopWatch's existing 3.94 MB `/spiflash` FAT `storage` partition holds **up to 12 characters** simultaneously alongside built-in default **Mika**.
  - Supports arbitrary anime humanoid proportions, any iris color (color-agnostic eye extraction), green/magenta/cyan adaptive border-connected chromakeying, optional omitted layers (short hair without `hairBack`, accessory-free characters), and 6 accessory physics styles (`none`, `cat_ears_ahoge`, `ears_only`, `hat_rigid`, `glasses`, `hairpin`).
- **Character Creation CLI + Agent Skill**:
  - [`tools/nano-banana-decompose.mjs`](tools/nano-banana-decompose.mjs): text-to-character (`--prompt`) or existing portrait (`--master` + `--normalize-master`), parallel decomposition (`--concurrency 4`), single-layer re-roll (`--only`), auto-chroma selection (`--chroma auto`), and optional Vision auto-rigging (`--detect-rig`).
  - [`tools/bake-live2d-mesh.py`](tools/bake-live2d-mesh.py): adaptive chromakeying, color-agnostic `eyeSclera` / `eyeIris` / `eyeLash` splitting, sampled lineart expressions, pruned ArtMesh baking, QA contact sheets (`preview_layers_grid.png`, `preview_mesh_wireframe.png`), and `.l2d.pak` packing.
  - [`skills/live2d-character-maker/SKILL.md`](skills/live2d-character-maker/SKILL.md): ready-to-use Agent Skill guiding any Coding Agent through portrait generation/normalization, parallel decomposition, visual QA, targeted layer/anchor fixes, simulator testing, and hardware upload (using the user's own `GEMINI_API_KEY`).
- **60 Hz Generic Live2D Physics & Touch Rig (`src/live2d/engine.plain.ts`)**:
  - Dynamic Cubism-style 5×5 Master Head Warp Deformer lattice initialized per character, 3-segment hair pendulums, independent L/R eyelid winking, BMI270 IMU tilt gravity sway, 6 sticky expressions, 4 motion presets, and 2.5D Exploded Layer view.
- **On-Demand Hardware Character Manager (`programs/stopwatch/main/live2d_chars.c`) & CLI Pusher (`tools/push-char.mjs`)**:
  - **Method A (Wi-Fi SoftAP)**: tap **Upload** in the StopWatch drawer to launch a temporary `M5StopWatch-L2D-XXXX` hotspot (`http://192.168.4.1`) with a phone/desktop upload page; closing the AP frees all Wi-Fi SRAM during Live2D rendering.
  - **Method B (USB Storage Flash)**: pack multiple `.l2d.pak` files into a wear-levelled FATFS `storage` partition image and flash over USB without recompiling firmware.
- **Dual-Device, Dual-Engine Web Simulator (`tools/sim/`)**:
  - Switch between **StopWatch (466×466)** and **Tab5 (640×360 @2x)**, **QuickJS-Oxide WASM (`.oxc`)** and **Browser JS**, auto-discover local `.l2d.pak` packs, or drag-and-drop any `.l2d.pak` file to hot-load it live.

## Quick Start

```sh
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

Bring your own `GEMINI_API_KEY` (or install [`skills/live2d-character-maker/SKILL.md`](skills/live2d-character-maker/SKILL.md) in your Coding Agent):

```sh
# 1. Generate (or normalize --master img.png) and decompose in parallel
GEMINI_API_KEY=your_key bun run decompose -- \
  --name sora \
  --prompt "Cyberpunk anime girl with twin-tail indigo hair, amber eyes, white tech jacket" \
  --chroma auto \
  --detect-rig

# 2. Bake ArtMeshes + QA previews + StopWatch (@1x) & Tab5 (@2x) .l2d.pak files
bun run bake:character -- \
  --raw-dir assets/raw/sora \
  --name sora \
  --display-name "Sora" \
  --out-dir assets/characters/sora

# 3. Inspect .l2d.pak integrity & metrics
bun run push:char -- --inspect assets/characters/sora/sora-stopwatch.l2d.pak

# 4a. Push over on-demand Wi-Fi SoftAP (tap Upload on StopWatch first)
bun run push:char -- --pak assets/characters/sora/sora-stopwatch.l2d.pak --url http://192.168.4.1

# 4b. Or pack & flash directly to the StopWatch `storage` partition over USB
bun run push:char -- --usb --port /dev/cu.usbmodem1101 \
  --paks assets/characters/sora/sora-stopwatch.l2d.pak
```

## Flashing Base Player Firmware (`programs/stopwatch` / `programs/tab5`)

Flash the base player firmware once; thereafter swap characters anytime via `.l2d.pak`:

```sh
# StopWatch (ESP32-S3) — includes /spiflash/chars/*.l2d.pak loader + on-demand SoftAP
cd programs/stopwatch
idf.py -B build-oxide \
  -DSDKCONFIG=build-oxide/sdkconfig \
  -DSDKCONFIG_DEFAULTS="sdkconfig.oxide" \
  -Doxide_qjs=$PWD/../../vendor/quickjs-oxide/target/release/qjs \
  -Doxide_qjsc=$PWD/../../vendor/quickjs-oxide/target/release/qjsc \
  set-target esp32s3 build flash monitor
```
