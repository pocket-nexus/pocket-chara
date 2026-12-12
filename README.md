# Mika Live2D for M5Stack StopWatch & Tab5

Interactive **Nano Banana 3** layered anime Live2D companion built for **M5Stack StopWatch (C152)** and **M5Stack Tab5** using:

- **Perceus-UI v1** (`pocket-nexus/quickjs-oxide` @ `feat/perceus-ui-v1`)
- **PocketJS** (`Eric-Song-Nop/pocketjs` @ `feat/guest-oxide-perceus`)
- **M5Stack Firmware** (`Eric-Song-Nop/m5stack-firmware` @ `feat/oxide-perceus-ui`)

## What's Inside

- **Nano Banana 3 Layered Character Asset Pack (`assets/characters/mika/`)**:
  - 8 structural RGBA8888 layers (`hair_back`, `body`, `head_base`, `hair_left`, `hair_right`, `hair_front`, `accessory`, plus split `eye_sclera` / `eye_iris` / `eye_lash`, `eyes_happy`, `eyes_blink`, 4 expression mouths, reactive cheek blush, and heart/star particles).
  - All 19 textures baked to power-of-two RGBA8888 (`PSM_8888`, bilinear `linear: true`) — **1.63 MiB @1x** for StopWatch (ESP32-S3, 8 MB PSRAM) and **@2x up to 512×512** for Tab5 (ESP32-P4, 32 MB PSRAM).
  - Includes [`tools/nano-banana-decompose.mjs`](tools/nano-banana-decompose.mjs) (`gemini-nano-banana-3:generateContent`) and [`tools/bake-character.py`](tools/bake-character.py) to generate & bake new layered characters.
- **60 Hz Live2D Physics & Touch Rig (`src/shared/`)**:
  - Real-time spring-damper physics for back hair, left/right side locks, front bangs, cat-ear headband/ahoge bounce, organic breathing, auto-blink, and headpat squash-and-stretch.
  - Multi-zone touch interaction:
    - **Rub crown / cat ears**: headpatting (`^_^` happy closed eyes, rosy blush, heart particles, affinity growth, haptic vibration on StopWatch).
    - **Drag anywhere on stage**: real-time sapphire iris tracking + 2.5D head/hair parallax following your finger.
    - **Pinch or tap cheeks**: shy blush & `:3` pout with spring snap-back.
    - **Tap nose / sailor bow**: playful surprised reactions & hair impulse.
    - **Swipe left / right**: cycle expressions (`Calm`, `Happy`, `Shy`, `Surprised`, `Sleepy`).
    - **2.5D Exploded Layer View**: smoothly fans all 8 Nano Banana 3 layers apart in real time.
- **Device-Tailored Perceus-UI Views**:
  - **M5Stack StopWatch (`src/stopwatch/app.tsx`)**: `466×466` round AMOLED circular-safe layout, BMI270 IMU tilt gravity sway, physical `KEY A` / `KEY B` / `A+B` shortcuts, and circular touch control drawer.
  - **M5Stack Tab5 (`src/tab5/app.tsx`)**: `640×360 @2x` (`1280×720` physical) landscape Live2D Touch Studio with **Interact**, **Layers** (individual layer toggles + 2.5D Explode), and **Physics** tabs.
- **Dual-Device, Dual-Engine Web Simulator (`tools/sim/`)**:
  - Switch live between **StopWatch (466×466)** and **Tab5 (640×360 @2x)**, and between **QuickJS-Oxide WASM (`.oxc` AOT bytecode)** and **Pure Browser JS**, with live IMU sliders and VM telemetry.

## Quick Start

```sh
# 1. Strict Perceus-UI type & ownership checks (0 errors, 0 findings)
bun run check

# 2. Run headless physics, touch, and mountTest suite
bun run test

# 3. Compile strict .oxc + PocketJS ui:styles + DCPK .pak + hardware .oxide.pkb bundles
bun run build:bundles
# Outputs:
#   dist/bundles/stopwatch-live2d.oxide.pkb (1.90 MiB, @1x)
#   dist/bundles/tab5-live2d.oxide.pkb      (6.83 MiB, @2x)

# 4. Launch the interactive Dual-Device / Dual-Engine Simulator
bun run sim
# Open http://127.0.0.1:4680/
```

## Generate a New Character with Nano Banana 3

```sh
GEMINI_API_KEY=your_key bun run decompose -- \
  --name sora \
  --prompt "Cyberpunk anime girl with twin-tail indigo hair, amber eyes, white tech jacket"

python3 tools/bake-character.py --raw-dir assets/raw/sora --name sora --out-dir assets/characters/sora
```

## Flashing to M5Stack Hardware (`m5stack-firmware`)

Both apps follow the exact `CONFIG_M5_POCKET_APP_MODE_OXIDE` contract of `Eric-Song-Nop/m5stack-firmware` (`feat/oxide-perceus-ui`):

```sh
# StopWatch (ESP32-S3)
cd vendor/m5stack-firmware/programs/stopwatch
idf.py -B build-oxide \
  -DSDKCONFIG=build-oxide/sdkconfig \
  -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.oxide" \
  -Doxide_qjs=$PWD/../../../quickjs-oxide/target/release/qjs \
  -Doxide_qjsc=$PWD/../../../quickjs-oxide/target/release/qjsc \
  -DM5_POCKET_OXIDE_UI_ENTRY=$PWD/../../../../src/stopwatch/app.tsx \
  set-target esp32s3 build flash monitor

# Tab5 (ESP32-P4)
cd vendor/m5stack-firmware/programs/tab5
idf.py -B build-oxide \
  -DSDKCONFIG=build-oxide/sdkconfig \
  -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.oxide" \
  -Doxide_qjs=$PWD/../../../quickjs-oxide/target/release/qjs \
  -Doxide_qjsc=$PWD/../../../quickjs-oxide/target/release/qjsc \
  -DM5_POCKET_OXIDE_UI_ENTRY=$PWD/../../../../src/tab5/app.tsx \
  set-target esp32p4 build flash monitor
```
