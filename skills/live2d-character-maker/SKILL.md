---
name: live2d-character-maker
description: Create, visually QA, bake, preview, and push custom anime humanoid Live2D characters (`.l2d.pak`) to M5Stack StopWatch & Tab5 using Nano Banana 3 decomposition and the PocketJS ArtMesh rig. Use when the user wants to generate a new anime character from a prompt, turn an existing anime portrait/OC into a Live2D character, fix a broken character layer or rig anchor, or deploy a `.l2d.pak` to hardware.
---

# Live2D Character Maker (M5Stack StopWatch & Tab5)

Turn any anime humanoid concept (text prompt **or** an existing anime portrait/OC/sticker sheet) into a self-contained `.l2d.pak` (**~279 KiB @1x** all-`PSM_4444` for StopWatch at **22.6–27.9 FPS** sharp 1×1, **~1.1 MiB @2x** for Tab5 at **16–19.4 FPS** with live face tracking), visually verify every layer, preview it in the QuickJS-Oxide WASM simulator, and push it directly to M5Stack hardware.

> **Scope**: Anime humanoid bust-up portraits (girls, boys, chibi, short/long hair, optional headwear/ears/glasses/hairpins). Users supply their own `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) for Nano Banana 3 layer generation/decomposition.

---

## Prerequisites Check

Before starting, verify:
1. `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) is set in the user's environment (unless the user already provides decomposed raw layer images).
2. Python 3 with `Pillow` (`python3 -c "import PIL"`) is installed.
3. Choose a short lowercase ASCII slug `<slug>` (e.g. `sora`, `ren`, `hana`, max 23 chars) and a display name `<Display Name>` (e.g. `Sora`).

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

## Step 3 — Bake ArtMeshes & Pack `.l2d.pak`

Run the baker to chromakey, extract color-agnostic eyes (`eyeSclera` / `eyeIris` / `eyeLash`) and expressions, prune invisible/occluded triangles (~91 verts / ~62 tris), encode all-`PSM_4444` SWAR textures, and emit both StopWatch (`@1x`) and Tab5 (`@2x`) `.l2d.pak` binaries plus QA previews:

```sh
bun run bake:character -- \
  --raw-dir assets/raw/<slug> \
  --name <slug> \
  --display-name "<Display Name>" \
  --out-dir assets/characters/<slug> \
  --acc-style <none|cat_ears_ahoge|ears_only|hat_rigid|glasses|hairpin> \
  --theme <midnight|sakura|ocean>
```

Outputs in `assets/characters/<slug>/`:
- `<slug>-stopwatch.l2d.pak` (~279 KiB @1x)
- `<slug>-tab5.l2d.pak` (~1.1 MiB @2x)
- `character.json` (rig anchors + vertex/triangle/fillrate metrics)
- `preview_layers_grid.png` (4×3 checkerboard contact sheet of all 12 layers)
- `preview_mesh_wireframe.png` (left: composite, right: ArtMesh triangles + green head ellipse + yellow neck pivot line)

---

## Step 4 — Mandatory Agent Visual QA & Targeted Fix Loop

**Always inspect BOTH `preview_layers_grid.png` and `preview_mesh_wireframe.png` using your image-reading tool before delivering the character!**

Check every item and apply the targeted fix when needed:

| Symptom in Preview | Cause | Fix |
| :--- | :--- | :--- |
| Residual eyes or mouth visible on `headBase` | Model did not fully inpaint skin on `head_base` | Re-roll ONLY that layer: `node tools/nano-banana-decompose.mjs --name <slug> --only head_base` then re-bake |
| Colored background fringe or trapped color pocket | Chroma mismatch or soft shadow bleed | Re-bake with explicit `--chroma green\|magenta\|cyan` or re-roll that specific layer with `--only <layer_id>` |
| `eyeIris` missing half the iris or grabbing eyebrows | `eyeBox` slightly shifted or too tall | Adjust `eyeBox: [x0, y0, x1, y1]` in `assets/raw/<slug>/<slug>_rig.json` and re-bake (no API calls needed!) |
| Green head ellipse or yellow neck line misaligned in `preview_mesh_wireframe.png` | Auto-estimated `headCx/headCy/headRx/headRy/neckY` off for chibi/tall proportions | Edit `assets/raw/<slug>/<slug>_rig.json` and re-bake (instant, <2s) |
| Rigid hat/glasses bending like cat ears | Wrong `accStyle` | Re-bake with `--acc-style hat_rigid` or `--acc-style glasses` or `--acc-style hairpin` |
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
  "accStyle": "cat_ears_ahoge",
  "hairBackSway": 1.0,
  "hairSideSway": 1.0,
  "bangsSway": 1.0,
  "defaultTheme": "midnight",
  "defaultPhysics": "balanced"
}
```

---

## Step 5 — Preview Live in Dual-Device WASM Simulator

Launch the local simulator (it automatically scans `assets/characters/*/*.l2d.pak` AND accepts drag-and-drop `.l2d.pak` files!):

```sh
bun run sim
# Open http://127.0.0.1:4680/
```

Verify:
1. Eyes track cursor cleanly across all four corners without exposing skin behind the iris, and head/neck stay locked without seam gaps.
2. All 6 expressions (`Normal`, `Happy`, `Wink`, `Shy`, `Surprised`, `Sleepy`) look crisp, including independent single-eye `Wink` closed-lash rendering and natural blinking.
3. On the StopWatch 466×466 circular preview, the bottom hem sits flush against the round bezel with zero bottom black strip and top hair/ears clear the time pill.

---

## Step 6 — Push `.l2d.pak` to M5Stack StopWatch or Tab5

### Method A — On-Demand Wi-Fi SoftAP Upload (Zero Cable, Phone or PC)
1. On StopWatch (tap top pill → **Upload**) or Tab5 (tap **Load**), start the temporary Wi-Fi AP (`M5StopWatch-...`).
2. Connect your computer/phone to that Wi-Fi and either open `http://192.168.4.1` in a browser **or** push via CLI:

```sh
bun run push:char -- --pak assets/characters/<slug>/<slug>-stopwatch.l2d.pak --url http://192.168.4.1
```

### Method B — USB Storage Partition Pack & Flash (No Wi-Fi Needed)
Bundle one or more `.l2d.pak` files into a FATFS `storage` partition image and flash directly to the `storage` partition over USB:

```sh
bun run push:char -- --usb --port /dev/cu.usbmodem* --paks assets/characters/<slug>/<slug>-stopwatch.l2d.pak
```

*(For Tab5 microSD, copy `<slug>-tab5.l2d.pak` directly into `/sdcard/chars/` or upload via Method A.)*
