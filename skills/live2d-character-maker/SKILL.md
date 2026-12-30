---
name: live2d-character-maker
description: Create, visually QA, bake, preview, and deploy custom anime humanoid Live2D characters (`.l2d.pak`) and matched backgrounds (`.scene.pak`) to M5Stack StopWatch & Tab5 using a pluggable image editor, Alpha-sorted PSM_T8 textures, and the PocketJS `OP.setMeshCage` ArtMesh rig. Use when the user wants to generate a new anime character from a prompt, replicate or convert an existing anime portrait/OC into a Live2D character, fix a broken character layer/hairpin/rig anchor, or deploy `.l2d.pak` + `.scene.pak` packs to hardware.
---

# Live2D Character Maker (M5Stack StopWatch & Tab5)

Turn any anime humanoid concept (text prompt **or** an existing anime portrait/OC/reference) into a self-contained **`.l2d.pak` v2** (**~250–315 KiB @1x** Alpha-sorted `PSM_T8` with HD `256×256` body/back-hair, self-describing per-layer `LayerDesc`, independent eyebrows, and shock/smug expression swaps for StopWatch at **17–24 FPS** with `OP.setMeshCage` + QuickJS-Oxide, **~930–1185 KiB @2x** for Tab5 with live face tracking), visually verify every layer & turn pose, and deploy directly to M5Stack hardware via Pull-on-Demand Sync, Wi-Fi SoftAP, or USB storage flash.

> **Scope**: Anime humanoid bust-up portraits (girls, boys, chibi, front or 3/4 glancing-back poses, short/long hair, optional headwear/ears/glasses/hairpins/earrings).
> For custom reactive animations (`.mot.pak`) and custom backgrounds (`.scene.pak`), see [`skills/pocket-chara-motion-maker/SKILL.md`](../pocket-chara-motion-maker/SKILL.md) and [`docs/CONTENT_PACK_SPEC.md`](../../docs/CONTENT_PACK_SPEC.md).

---

## Prerequisites Check

Before starting, verify:
1. Choose a provider for `tools/decompose.mjs`. Nano Banana uses `--provider gemini` (default) with `GEMINI_API_KEY` or `GOOGLE_API_KEY`. GPT Image uses `--provider openai` with `OPENAI_API_KEY`. Other models use `--provider ./adapter.mjs`. See [the provider contract](../../docs/IMAGE_PROVIDERS.md). A layer editor needs `edit`, and a text-only generator can prepare just the master. Set `--vision-provider` with `--detect-rig` if the editor has no vision support.
2. Python 3.10+ with `Pillow` (`python3 -c "import PIL"`) is installed.
3. Choose a short lowercase ASCII slug `<slug>` (e.g. `deepseek`, `marin`, `rei`, `pocketjs`, max 23 chars) and a display name `<Display Name>`.

When using a built-in image tool, add `--print-prompts` to the corresponding CLI command. This prints the prompts as JSON offline. Save the approved square master as `assets/raw/<slug>/<slug>_master.png` or `.jpg`. For each `layers[]` entry, edit that **same master** using its `prompt` and save `<slug>_<id>.png` in the same folder. Keep the specified flat background for the baker. Measure the rig manually or let the baker estimate it. Use separate folders for provider comparisons.

For an economical first pass with an existing square portrait, [atlas mode](../../docs/IMAGE_PROVIDERS.md#one-edit-for-12-layers) requests all 12 layers in one grid. For manual generation use `python3 tools/decompose/atlas.py template <master> > grid.png`, edit that **grid** with `atlas.prompt` from `--atlas --print-prompts`, then import the result with `--master <master> --from-atlas <sheet>`. Inspect the jaw, blank face, eyebrows, accessories and expression alignment. Re-run individual failures with `--only <id>` on the original master in the same directory. Grid cells have less detail than separate full-size edits.

---

## Step 1 — Generate or Normalize the Master Portrait

Ask the user (or infer from their request) the character's hair style/color, eye color, outfit, accessories, pose angle, and default mood/theme (`midnight`, `sakura`, `ocean`).

### Option A: Text-to-Character (`--prompt` + `--archetype`)
Generate the master portrait first (`--master-only`) so the user can approve the design before decomposing layers.
**Avoid stiff symmetrical passport busts**: prefer `--archetype three_quarter_charm` (default: 15–20° 3/4 shoulders, natural head tilt, asymmetrical hair & dangling accessories), `--archetype window_peek`, or `--archetype chibi_fullbody`:

```sh
bun run decompose -- --provider <provider> \
  --name <slug> \
  --archetype three_quarter_charm \
  --prompt "<detailed anime description with expressive asymmetrical silhouette & accessories>" \
  --chroma auto \
  --master-only
```

- `--chroma auto` picks `#FF00FF` magenta when the prompt mentions green/emerald/mint/teal hues so hair/eyes never collide with green screen.
- `--spec <chara.spec.json>` supplies `{ name, archetype, prompt, chroma, expressive }`. Explicit CLI options override these fields. Use a new `--name` to try a different provider on the same spec.
- `--expressive` (default) also decomposes **independent `eyebrows`** (`DEFORM_EYEBROW`), **`expr_shock`** (wide comic shock eyes + open mouth), and **`expr_smug`** (half-lidded eyes + cheeky grin/smirk) within `.l2d.pak` v2's 16-layer / 24-texture budget.

### Option B: Existing Anime Portrait / Reference (`--master`)
If the user provides an image path or reference post:
- If it is not a 1:1 bust-up on a flat solid chromakey background, pass `--normalize-master` (or generate a clean `#00FF00` bust-up master from the reference):

```sh
bun run decompose -- --provider <provider> \
  --name <slug> \
  --master /path/to/portrait.png \
  --normalize-master \
  --chroma auto \
  --master-only
```

**Checkpoint**: Inspect the saved `<slug>_master` portrait before decomposing:
- Head & shoulders framed with clean top/left/right margins (~5–12% top headroom, zero cropped ears/ahoge/headband). Front or 3/4 glancing-back poses are both supported (3/4 poses set `restYaw` & `restRoll` in `<slug>_rig.json`).
- Torso (`body`) and back hair (`hair_back`) extend cleanly flush to the **bottom edge (`y = 1.0`)** so the StopWatch `466×466` round stage has zero black gap at the bottom.
- Pure flat chromakey background (`#00FF00` or `#FF00FF`) with zero soft white glow halo around shoulders/hair.

---

## Step 2 — Parallel Layer Decomposition + Coordinate-Grid Anchor Measurement

Decompose all 12 raw layers (`hair_back`, `body`, `head_base`, `hair_front`, `hair_sides`, `accessory`, `eyebrows`, `eyes_no_iris`, `eyes_closed`, `expr_happy`, `expr_shock`, `expr_smug`) with exact 1:1 pixel alignment:

```sh
bun run decompose -- --provider <provider> \
  --name <slug> \
  --chroma <green|magenta|cyan> \
  --detect-rig \
  --concurrency 4
```

Optional flags:
- `--skip-existing` resumes a partial run. Keep the master, name, directory and chroma unchanged. To switch models, select another `--provider` or `--model` before resuming.
- `--usage-log dist/usage.jsonl` appends one usage record per successful response. A single layer uses one edit.
- `--only body,eyes_closed,expr_shock` re-runs selected edits. Check that the neck extends under the chin, that resting eyelids curve down, and that the shocked eyes and mouth fit the original sockets. Keep the master's chroma color on every run.
- `--no-hair-back`: very short-haired characters without flowing back hair.
- `--no-accessory`: characters without headwear, animal ears, glasses, hairpins, earrings, or ahoge.

> **Best Practice for 3/4-Angle or Non-Passport Characters**:
> Auto-estimated `eyeBox` / `mouthBox` center on `headCx`, which can clip off-center mouths/eyes or catch a jawline edge on 3/4 portraits (e.g. Marin). Always draw a quick 5% coordinate grid over `<slug>_master.jpg` and write exact `headCx/headCy/headRx/headRy/neckY`, `restYaw`, `restRoll`, `eyeBox`, `mouthBox`, and `blushBox` into `assets/raw/<slug>/<slug>_rig.json`.

---

## Step 3 — Bake ArtMeshes & Pack `.l2d.pak` v2 (HD Body/Hair + Self-Describing `LayerDesc`)

Run the baker to chromakey, extract eyes (`eyeSclera` / `eyeIris` / `eyeLash` + `eyes_happy` / `eyes_blink` / `eyes_shock` / `eyes_smug` using open-eye socket retention for `shock`/`smug`), build foreground-occluded hollow `hairBack` & pruned 2D ArtMeshes (~105–125 verts / ~75–90 tris), split independent connected components for `hair_sides` and multi-piece `accessory` layers into up to **16 self-describing v2 `LayerDesc` entries**, and encode Alpha-sorted `PSM_T8` textures:

```sh
bun run bake:character -- \
  --raw-dir assets/raw/<slug> \
  --name <slug> \
  --display-name "<Display Name>" \
  --out-dir assets/characters/<slug> \
  --chroma green \
  --theme <midnight|sakura|ocean> \
  --physics <soft|balanced|bouncy>
```

> **HD Adaptive Texture Budgets (`TEX_MAX_DIM = 512`)**:
> - `body` and `hairBack` adapt up to **`256×256` @1x** (`512×512` @2x Tab5) so outfit details (buttons, knit cables, plugsuit emblems) and flowing back hair match the face's sharpness instead of blurring at `64×64`.
> - Large single accessories (`>= 400px` crop, e.g. wide maid headband + ears) adapt up to **`256×128` @1x**; compact pins/earrings stay `64×64` / `64×128`.
> - `headBase` & `hairFront`: `128×128` @1x; eyes (`sclera`/`iris`/`lash`/swaps): `128×64` @1x; `eyebrows`: `128×32` @1x; `mouth` swaps: `64×64` @1x.

> **v2 Accessory Classification (`--acc-style`)**:
> - **Single-component `hairpin` / ribbon**: welded `2×2` `DEFORM_RIGID`, `crownDz = tipDz = +0.065`.
> - **Symmetric rigid dual clips** (e.g. futuristic A10 neural clips on Rei): pass **`--acc-style hairpin`** explicitly so both clips stay `DEFORM_RIGID` instead of auto-classifying as soft bending animal ears (`DEFORM_BEND_TIP`)!
> - **Dangling earrings below `eyeCy`**: auto-classified as `DEFORM_PENDULUM_CHAIN` (swings naturally with head movement).
> - **Standalone top `ahoge` above crown**: auto-classified as `DEFORM_BEND_TIP` (carve a clean 3–4px chroma gap at the waist if it touches a headband by 1px).
> - **Connected headband + animal ears**: pass `--acc-style cat_ears_ahoge` or `ears_only` for welded ear fold without tearing.

Outputs in `assets/characters/<slug>/`:
- `<slug>-stopwatch.l2d.pak` (**~250–315 KiB @1x** `PSM_T8` — **REQUIRED for ESP32-S3 StopWatch**)
- `<slug>-tab5.l2d.pak` (**~930–1185 KiB @2x** `PSM_T8` — **ONLY for ESP32-P4 Tab5 / Simulator**)
- `character.json`, `preview_composite.png`, `preview_layers_grid.png`, `preview_mesh_wireframe.png`

---

## Step 4 — Mandatory Visual QA & Deformation Verification Loop

**Always inspect ALL FOUR before delivering a character:**
1. `preview_composite.png` (check chest/outfit sharpness, hair seams, zero halo/scalp sliver)
2. `preview_layers_grid.png` (check clean isolation on every layer, zero green pockets)
3. `preview_mesh_wireframe.png` (check head ellipse, neck line, welded accessory boxes)
4. **Extracted face-part PNGs** (`images/<slug>_eye*.png`, `images/<slug>_mouth*.png`, `images/<slug>_eyebrows.png`) — confirm `eyes_shock` retains full white sclera + shrunk pupils, `mouth_*` has zero chin/jawline ticks, and `eyebrows` has zero green chroma spill!

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| **Chest/outfit visibly blurrier than face** | Old `8192` pixel cap on `body` (`64×64` / `128×64`) | Re-bake with current `bake-live2d-mesh.py` (`body` & `hairBack` up to `256×256`) |
| **Cyan/green tint on thin `eyebrows` or silver `earring`** | JPEG green-chroma bleed on thin strokes over `#00FF00` | Pure-Pillow green despill on `raw/<slug>_eyebrows.jpg` / `_accessory.jpg` before baking |
| **Tiny `#00FF00` dots inside lower `hairBack` curls** | Border-connected chromakey cannot reach enclosed hair loops | Fill interior enclosed chroma-green pockets in `raw/<slug>_hair_back.jpg` with matching dark hair shadow |
| **Symmetric rigid clips (e.g. A10 clips) bending like cat ears** | Auto-classifier treats paired top components as `ear_l`/`ear_r` (`DEFORM_BEND_TIP`) | Re-bake with `--acc-style hairpin` so both components stay `DEFORM_RIGID` |
| **Vertical seam / tear through hairpin or opposite drift** | Wrong `accStyle` or negative `accDz` | Verify `accStyle` is `"hairpin"` / `"hat_rigid"` / `"glasses"` and `accDz > 0` (`+0.055..+0.075`) |
| **Residual eyes/eyebrows/mouth on `headBase`, or pale scalp sliver above bangs** | Incomplete skin inpainting or `headBase` wider than bangs at crown | Re-roll `head_base`, or trim stray upper scalp pixels outside `hair_front \| hair_sides` |
| **Clipped off-center mouth or jawline tick in `mouth_*.png`** | Auto-centered `mouthBox` on 3/4 pose | Measure exact `mouthBox` on 5% grid in `<slug>_rig.json` and re-bake (<2s) |
| **Unnatural eye/hair deformation during gaze follow** | Iris exceeding sclera, over-large `hairBack` parallax, or uncalibrated `restYaw` | Render multi-pose `setMeshCage` contact sheet (`center`, `look_left/right/up/down`, corners) and verify visually! |

### `rig.json` Reference Schema (`assets/raw/<slug>/<slug>_rig.json`)

```json
{
  "headCx": 0.48,
  "headCy": 0.285,
  "headRx": 0.165,
  "headRy": 0.195,
  "neckY": 0.49,
  "restYaw": -0.26,
  "restRoll": 0.08,
  "eyeBox": [0.34, 0.282, 0.56, 0.388],
  "mouthBox": [0.394, 0.398, 0.472, 0.444],
  "blushBox": [0.352, 0.348, 0.542, 0.408]
}
```

---

## Step 5 — Verify Pack Integrity, Tests & Multi-Pose Deformation

1. Inspect every baked `.l2d.pak` (verifies header, CRC-32, active layer count `<= 16`, texture slots `<= 24`, and StopWatch size):
   ```sh
   bun run push:char -- --inspect assets/characters/<slug>/<slug>-stopwatch.l2d.pak
   bun run push:char -- --inspect assets/characters/<slug>/<slug>-tab5.l2d.pak
   ```
2. Run unit tests and bundle checks:
   ```sh
   bun run test && bun run check
   ```
3. Visually verify **all 8 moods** (`Normal`, `Happy`, `Wink`, `Shy`, `Surprised`, `Sleepy`, `Smug`, `Shock`) and **extreme gaze poses** (`look_left`, `look_right`, `look_up`, `look_down`, corners) — ensuring irises stay round inside sclera, `hairBack` stays rooted behind ears, and 3/4 characters turn cleanly. *(Note: `shakeFallEnabled` defaults to `false`; shaking triggers a cute bounce + hair whip without tumbling off screen.)*

---

## Step 6 — Deploy `.l2d.pak` & Matched `.scene.pak` to M5Stack StopWatch or Tab5

> **CRITICAL HARDWARE RULES (ESP32-S3 StopWatch)**:
> 1. **ALWAYS deploy `<slug>-stopwatch.l2d.pak` (`@1x`, ~250–315 KiB) to StopWatch — NEVER `<slug>-tab5.l2d.pak` (`@2x`)!**
> 2. **Character-to-Scene Auto-Matching**: Stage matching scene files as `scenes/<charId>-<scene>.scene.pak` (e.g. `deepseek-room.scene.pak`, `marin-studio.scene.pak`, `rei-grid.scene.pak`). Switching characters (`SELECT` / menu) automatically activates the matching scene; pressing `B` / Scene cycles through all `.scene.pak` + built-in scenes.
> 3. **Firmware Rebuilds MUST Use `build-oxide`**: Never build/flash default `programs/stopwatch/build/` (QuickJS + `64` bridge slots overflows with multi-layer v2 characters + scenes!). Always build with:
>    ```sh
>    export PATH="/Users/evan/.rustup/toolchains/esp/bin:$PATH"
>    source /Users/evan/esp/esp-idf-v6.2/export.sh
>    (cd programs/stopwatch && idf.py -B build-oxide -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.oxide" build)
>    ```
>    (`sdkconfig.oxide` enables QuickJS-Oxide, `CONFIG_M5_POCKET_BRIDGE_SLOTS=96`, and `CONFIG_M5_POCKET_APP_PROFILE=y`.)

### Method A — Pull-on-Demand Sync (Zero Cable, Supports `.l2d.pak` + `.mot.pak` + `.scene.pak`)
1. Run `bun run sync:server` and queue `<slug>-stopwatch.l2d.pak` (and matching `<slug>-*.scene.pak`).
2. On StopWatch, tap the top bar → **Sync** (downloads to `/spiflash/{chars,motions,scenes}/` and powers Wi-Fi off cleanly).

### Method B — On-Demand Wi-Fi SoftAP Upload
```sh
bun run push:char -- --pak assets/characters/<slug>/<slug>-stopwatch.l2d.pak --url http://192.168.4.1
```

### Method C — USB Storage Partition Pack & Flash (`0xC10000`, Characters + Scenes Together)
Pack up to ~3.7 MiB of **`*-stopwatch.l2d.pak` (`@1x`)** + **`*-stopwatch.scene.pak` (`512×512`)** into the 3.94 MB wear-levelled FATFS `storage` partition (`0xC10000` — only ~9s to flash when firmware at `0x10000` is unchanged!):

```sh
bun run push:char -- --usb --image-only dist/flash-stopwatch/stopwatch-storage.bin \
  --active deepseek \
  --paks \
    assets/characters/deepseek/deepseek-stopwatch.l2d.pak \
    assets/characters/marin/marin-stopwatch.l2d.pak \
    assets/characters/rei/rei-stopwatch.l2d.pak \
    assets/characters/pocketjs/pocketjs-stopwatch.l2d.pak \
  --scenes \
    dist/scenes/deepseek-room-stopwatch.scene.pak \
    dist/scenes/marin-studio-stopwatch.scene.pak \
    dist/scenes/rei-grid-stopwatch.scene.pak
```

*(Pass `--port /dev/cu.usbmodem*` instead of `--image-only` to flash `0xC10000` directly over USB. For Tab5, use `<slug>-tab5.l2d.pak` `@2x` and `512×256` `.scene.pak`.)*
