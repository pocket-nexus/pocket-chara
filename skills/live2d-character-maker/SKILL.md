---
name: live2d-character-maker
description: Create, visually QA, bake, preview, and deploy custom anime humanoid Live2D characters (`.l2d.pak`) to M5Stack StopWatch & Tab5 using Nano Banana 3 decomposition, Alpha-sorted PSM_T8 textures, and the PocketJS `OP.setMeshCage` ArtMesh rig. Use when the user wants to generate a new anime character from a prompt, turn an existing anime portrait/OC into a Live2D character, fix a broken character layer/hairpin/rig anchor, or deploy `.l2d.pak` packs to hardware.
---

# Live2D Character Maker (M5Stack StopWatch & Tab5)

Turn any anime humanoid concept (text prompt **or** an existing anime portrait/OC/sticker sheet) into a self-contained **`.l2d.pak` v2** (**~159 KiB @1x** Alpha-sorted `PSM_T8` with self-describing per-layer `LayerDesc` and adaptive texture aspect ratios for StopWatch at **26–33 FPS** with `OP.setMeshCage` + pure PocketJS `ui.*`, **~573 KiB @2x** for Tab5 with live face tracking), visually verify every layer & turn pose, preview it in the QuickJS-Oxide WASM simulator, and deploy it directly to M5Stack hardware via Pull-on-Demand Sync, Wi-Fi SoftAP, or USB storage flash.

> **Scope**: Anime humanoid bust-up portraits (girls, boys, chibi, short/long hair, optional headwear/ears/glasses/hairpins). Users supply their own `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) for Nano Banana 3 layer generation/decomposition.
> For custom reactive animations (`.mot.pak`) and custom backgrounds (`.scene.pak`), see [`skills/pocket-chara-motion-maker/SKILL.md`](../pocket-chara-motion-maker/SKILL.md) and [`docs/CONTENT_PACK_SPEC.md`](../../docs/CONTENT_PACK_SPEC.md).

---

## Prerequisites Check

Before starting, verify:
1. `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) is set in the user's environment (unless the user already provides decomposed raw layer images).
2. Python 3 with `Pillow` (`python3 -c "import PIL"`) is installed.
3. Choose a short lowercase ASCII slug `<slug>` (e.g. `sora`, `pocketjs`, `ren`, max 23 chars) and a display name `<Display Name>` (e.g. `Sora`).

---

## Step 1 — Generate or Normalize the Master Portrait

Ask the user (or infer from their request) the character's hair style/color, eye color, outfit, accessories, and default mood/theme (`midnight`, `sakura`, `ocean`).

### Option A: Text-to-Character (`--prompt`)
Generate the master portrait first (`--master-only`) so the user can approve the design before spending calls on layer decomposition:

```sh
GEMINI_API_KEY="$GEMINI_API_KEY" bun run decompose -- \
  --name <slug> \
  --prompt "<detailed anime bust-up description>" \
  --chroma auto \
  --master-only
```

- `--chroma auto` automatically picks `#FF00FF` magenta when the prompt mentions green/emerald/mint/teal/miku hues so green hair/eyes never collide with green screen.

### Option B: Existing Anime Portrait / OC (`--master`)
If the user provides an image path (or extracts a hero image from a sticker/expression zip):
- If it is NOT a centered 1:1 front-facing bust on a flat solid chromakey background (e.g. full-body, off-center pose, angled torso, or patterned background), pass `--normalize-master`:

```sh
GEMINI_API_KEY="$GEMINI_API_KEY" bun run decompose -- \
  --name <slug> \
  --master /path/to/portrait.png \
  --normalize-master \
  --chroma auto \
  --master-only
```

**Checkpoint**: Open/inspect `assets/raw/<slug>/<slug>_master.png` and confirm with the user that the portrait looks great:
- Front-facing, symmetrical head & shoulders centered with clean left/right/top margins (no cropped chin/forehead/ears).
- Torso (`body`) and back hair (`hair_back`) extend cleanly all the way to the **bottom edge (`y = 1.0`)** so the StopWatch `376×376` bottom-flush round stage has zero black bar at the bottom. Re-run if needed.

---

## Step 2 — Parallel Layer Decomposition + Auto-Rig Detection

Run parallel decomposition (4 concurrent requests, ~20–30s total) with `--detect-rig` to generate structural layers (`hair_back`, `body`, `head_base`, `hair_front`, `hair_sides`, `accessory`), Nano Banana semantic eye layers (`eyes_no_iris`, `eyes_closed` — no brittle manual pixel eye splitting needed), `expr_happy`, and normalized anchors into `assets/raw/<slug>/<slug>_rig.json`:

```sh
GEMINI_API_KEY="$GEMINI_API_KEY" bun run decompose -- \
  --name <slug> \
  --chroma auto \
  --detect-rig \
  --concurrency 4
```

Optional flags for non-default anime silhouettes:
- `--no-hair-back`: short-haired characters without flowing back hair behind the shoulders.
- `--no-accessory`: characters without headwear, animal ears, glasses, hairpins, or ahoge.

---

## Step 3 — Bake ArtMeshes & Pack `.l2d.pak` v2 (Self-Describing `LayerDesc` + Adaptive `PSM_T8`)

Run the baker to chromakey, extract color-agnostic eyes (`eyeSclera` / `eyeIris` / `eyeLash`) and expressions, build foreground-occluded hollow `hairBack` (adaptive hollowing splits) & pruned 2D ArtMeshes (~101 verts / ~73 tris), split independent connected components for `hair_sides` and multi-piece `accessory` layers into up to **16 self-describing v2 `LayerDesc` entries** (zero hardcoded `cat_ears_ahoge` assumptions in runtime!), auto-select **adaptive power-of-two texture aspect ratios** (e.g. `64×128` portrait for tall ribbons/hairpins vs `128×64` landscape for wide ears/glasses at identical PSRAM), encode Alpha-sorted `PSM_T8` textures (1 B/px + 256-entry ABGR CLUT — full RGB565 color + 32-level Alpha5 at half the PSRAM bandwidth of `PSM_4444`), and emit both StopWatch (`@1x`) and Tab5 (`@2x`) `.l2d.pak` v2 binaries plus QA previews:

```sh
bun run bake:character -- \
  --raw-dir assets/raw/<slug> \
  --name <slug> \
  --display-name "<Display Name>" \
  --out-dir assets/characters/<slug> \
  --theme <midnight|sakura|ocean>
```

> **v2 Layer Topology & Accessory Auto-Classification (`--acc-style`)**:
> `bake-live2d-mesh.py` uses connected-component analysis (`split_accessory_components`) + bounding-box analysis (`auto_detect_acc_style`) to emit explicit per-layer `LayerDesc` entries (`DEFORM_RIGID`, `DEFORM_PENDULUM_CHAIN`, `DEFORM_BEND_TIP`, etc.):
> - **Single-component `hairpin` / ribbon** (off-center or compact): welded `2×2` `DEFORM_RIGID` mesh (`basisCount = 0`), positive front depth `crownDz = tipDz = +0.065`, and adaptive portrait/landscape texture (`64×128` or `128×64`).
> - **Single-component `glasses` / `hat_rigid`**: welded `2×1` `DEFORM_RIGID` mesh with appropriate front depth (`+0.055` / `+0.02`).
> - **Connected headband + cat ears (`cat_ears_ahoge` / `ears_only`)**: single welded `3×2` `DEFORM_BEND_TIP` mesh so headbands never split across seams.
> - **Separate multi-piece accessories** (e.g. disconnected left ear + right ear + ahoge, or dual ribbons): automatically split into independent v2 layers (up to `16` total layers / `24` texture slots) with per-piece `DEFORM_BEND_TIP` or `DEFORM_RIGID` descriptors!
> - Pass `--acc-style <none|cat_ears_ahoge|ears_only|hat_rigid|glasses|hairpin>` explicitly whenever you want to override auto-detection, or `--pak-version 1` only if targeting legacy v1 firmware.

Outputs in `assets/characters/<slug>/`:
- `<slug>-stopwatch.l2d.pak` (**~159 KiB @1x** `PSM_T8` — **REQUIRED for ESP32-S3 StopWatch**)
- `<slug>-tab5.l2d.pak` (**~573 KiB @2x** `PSM_T8` — **ONLY for ESP32-P4 Tab5 / Simulator**)
- `character.json` (rig anchors + `accStyle` / `accDz` + vertex/triangle/fillrate metrics)
- `preview_layers_grid.png` (4×3 checkerboard contact sheet of all 12 layers)
- `preview_mesh_wireframe.png` (left: composite, right: ArtMesh triangles + green head ellipse + yellow neck pivot line)

---

## Step 4 — Mandatory Agent Visual QA & Targeted Fix Loop

**Always inspect BOTH `preview_layers_grid.png` and `preview_mesh_wireframe.png` (AND verify `accStyle` / `accDz` in `character.json`) using your image-reading tool before delivering the character!**

Check every item and apply the targeted fix when needed:

| Symptom in Preview / Turn Pose | Cause | Fix |
| :--- | :--- | :--- |
| **Vertical line / longitudinal tear through a hairpin, ribbon, or hat when turning head** | `accessory` wrongly classified as `cat_ears_ahoge` (sliced into 3 unwelded vertical yellow rectangles in `preview_mesh_wireframe.png` + negative `accDz = -0.04`) | Verify `accStyle` in `character.json` is `"hairpin"` (or `"hat_rigid"` / `"glasses"`), `accDz > 0`, and yellow wireframe in `preview_mesh_wireframe.png` is a **single welded grid** — never 3 separate vertical boxes! Re-bake with `--acc-style hairpin` if needed |
| Hairpin / glasses detaching or drifting opposite to bangs on head yaw | `accDz` sign wrong (negative puts it behind the face plane) | Ensure `accDz` is positive (`+0.055`..`+0.075`) matching `hairFront` depth; override `"accDz"` in `<slug>_rig.json` if needed |
| Residual eyes or mouth visible on `headBase` | Model did not fully inpaint skin on `head_base` | Re-roll ONLY that layer: `node tools/nano-banana-decompose.mjs --name <slug> --only head_base` then re-bake |
| Colored background fringe or trapped color pocket | Chroma mismatch or soft shadow bleed | Re-bake with explicit `--chroma green\|magenta\|cyan` or re-roll that specific layer with `--only <layer_id>` |
| `eyeIris` missing half the iris or grabbing eyebrows | `eyeBox` slightly shifted or too tall | Adjust `eyeBox: [x0, y0, x1, y1]` in `assets/raw/<slug>/<slug>_rig.json` and re-bake (no API calls needed!) |
| Green head ellipse or yellow neck line misaligned in `preview_mesh_wireframe.png` | Auto-estimated `headCx/headCy/headRx/headRy/neckY` off for chibi/tall proportions | Edit `assets/raw/<slug>/<slug>_rig.json` and re-bake (instant, <2s) |
| Bottom torso cut off above `y = 1.0` | Master portrait framed too high, causing a bottom black strip on StopWatch | Re-run `--normalize-master` ensuring shoulders/chest extend flush to the bottom edge (`y = 1.0`) |
| Active screen area > 220% in `character.json` | Overly wide hair/accessory bounding box | Check `preview_layers_grid.png` for stray floating dust pixels on a layer and re-roll or crop |

### `rig.json` Reference Schema (`assets/raw/<slug>/<slug>_rig.json`)

```json
{
  "headCx": 0.50,
  "headCy": 0.46,
  "headRx": 0.22,
  "headRy": 0.25,
  "neckY": 0.70,
  "eyeBox": [0.301, 0.415, 0.699, 0.568],
  "mouthBox": [0.420, 0.568, 0.580, 0.682],
  "blushBox": [0.318, 0.500, 0.682, 0.625],
  "accStyle": "hairpin",
  "accDz": 0.065,
  "hairBackSway": 1.0,
  "hairSideSway": 1.0,
  "bangsSway": 1.0,
  "defaultTheme": "midnight",
  "defaultPhysics": "balanced"
}
```

---

## Step 5 — Verify Pack Integrity & Preview in Dual-Device WASM Simulator

1. Run the test suite (verifies `.l2d.pak` CRC-32, `PSM_T8` decoding, `OP.setMeshCage` payloads, and welded hairpin topology):
   ```sh
   bun test ./tests/live2d.test.ts
   ```
2. Launch the local simulator (auto-scans `assets/characters/*/*.l2d.pak` and accepts drag-and-drop `.l2d.pak`):
   ```sh
   bun run sim
   # Open http://127.0.0.1:4680/
   ```
3. Visually verify **extreme head turns** (drag cursor far left `ax ≈ -1` and far right `ax ≈ +1`):
   - Hairpin / glasses / hat stay welded to the bangs with zero vertical seams, tearing, or opposite-direction drift.
   - Hair crown stays welded to `headBase` (zero hairline gap) while hanging tips swing smoothly with depth parallax.
   - All 6 expressions (`Normal`, `Happy`, `Wink`, `Shy`, `Surprised`, `Sleepy`) and ita-bag gimmicks (`Peek`, shake-fall + climb-up pout) look clean.
   - Bottom hem sits flush against the StopWatch 466×466 circular bezel with zero bottom black strip.

---

## Step 6 — Deploy `.l2d.pak` to M5Stack StopWatch or Tab5

> **CRITICAL PSRAM BUDGET RULE (ESP32-S3 StopWatch)**:
> StopWatch has 8 MB Octal PSRAM (4 MB mapped to SPIRAM I-Cache + display buffers + QuickJS-Oxide heap + `768 KiB` texture budget).
> **ALWAYS deploy `<slug>-stopwatch.l2d.pak` (`@1x`, ~159 KiB) to StopWatch — NEVER `<slug>-tab5.l2d.pak` (`@2x`, ~573 KiB)!**
> Loading a `@2x` Tab5 pak onto StopWatch exhausts PSRAM and triggers a runtime OOM panic.

### Method A — Pull-on-Demand Sync (Recommended, Zero Cable, Supports `.l2d.pak` + `.mot.pak` + `.scene.pak`)
1. Start the local/LAN Sync Server (`bun run sync:server`) and drop `<slug>-stopwatch.l2d.pak` into the queue in the web UI (or via `POST /api/queue`).
2. On StopWatch, tap the top pill to open the circular menu → tap **Sync**:
   - First time: StopWatch launches a temporary Wi-Fi QR Captive Portal (`Scan QR -> configure Wi-Fi & Sync Server URL`, saved to NVS).
   - Subsequent times: 1 tap connects Wi-Fi → downloads all queued characters/motions/scenes to `/spiflash/{chars,motions,scenes}/` → disconnects Wi-Fi cleanly (0 KB idle Wi-Fi RAM overhead).

### Method B — On-Demand Wi-Fi SoftAP Upload (Direct Point-to-Point)
1. On StopWatch or Tab5, start the temporary Wi-Fi AP (`M5StopWatch-...`).
2. Connect your computer/phone to that Wi-Fi and open `http://192.168.4.1`, or push via CLI:
   ```sh
   bun run push:char -- --pak assets/characters/<slug>/<slug>-stopwatch.l2d.pak --url http://192.168.4.1
   ```

### Method C — USB Storage Partition Pack & Flash (No Wi-Fi Needed)
Bundle one or more **`*-stopwatch.l2d.pak` (`@1x`)** files into the 3.94 MB FATFS `storage` partition (`0xC10000`) and flash directly over USB:

```sh
bun run push:char -- --usb --port /dev/cu.usbmodem* \
  --paks assets/characters/pocketjs/pocketjs-stopwatch.l2d.pak assets/characters/sora/sora-stopwatch.l2d.pak
```

*(For Tab5 microSD / storage, use `<slug>-tab5.l2d.pak` `@2x`.)*
