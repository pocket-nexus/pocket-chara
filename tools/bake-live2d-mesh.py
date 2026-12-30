#!/usr/bin/env python3
"""
Bake decomposed Live2D character layers into:
  1. Tight-cropped, power-of-two PocketJS textures (1x StopWatch + @2x Tab5)
     using fast ESP32-S3 formats (PSM_4444 / PSM_8888, linear: false).
  2. Pruned, non-transparent-only 2D triangulated ArtMeshes (`src/live2d/mika_meshes.ts`)
     for real Live2D deformation via PocketJS `OP.setMesh` (`TEX_TRI`).
  3. Visual verification previews (composite + ArtMesh wireframe overlay).
"""

import argparse
import importlib.util
import json
import math
import os
import struct
import zlib
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

_spec = importlib.util.spec_from_file_location("bake_character", Path(__file__).parent / "bake-character.py")
_bc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bc)
build_hair_exclusion_mask = _bc.build_hair_exclusion_mask
chromakey_despill = _bc.chromakey_despill
chromakey_despill_adaptive = _bc.chromakey_despill_adaptive
clean_eye_expression_layer = _bc.clean_eye_expression_layer
detect_chroma_key = _bc.detect_chroma_key
draw_blink_eyes = _bc.draw_blink_eyes
draw_blush = _bc.draw_blush
draw_mouth_shy = _bc.draw_mouth_shy
draw_mouth_surprised = _bc.draw_mouth_surprised
draw_particle_heart = _bc.draw_particle_heart
draw_particle_star = _bc.draw_particle_star
estimate_skin_rgb = _bc.estimate_skin_rgb
extract_diff_layer = _bc.extract_diff_layer
make_sclera_iris_lash = _bc.make_sclera_iris_lash
sample_lineart_color = _bc.sample_lineart_color

L2D_PAK_MAGIC = 0x5044324C  # 'L2DP' LE
L2D_PAK_VERSION = 1
L2D_PAK_VERSION_V2 = 2
L2D_MAX_LAYERS = 16
L2D_MAX_TEX_SLOTS = 24

PARENT_HEAD_CAGE = 0
PARENT_BODY = 1
PARENT_STAGE = 2

DEFORM_RIGID = 0
DEFORM_BODY_TORSO = 1
DEFORM_PENDULUM_CHAIN = 2
DEFORM_BEND_TIP = 3
DEFORM_EYE_SCLERA = 4
DEFORM_EYE_IRIS = 5
DEFORM_EYE_LASH = 6
DEFORM_MOUTH = 7
DEFORM_CHEEK_PUFF = 8
DEFORM_EYEBROW = 9
DEFORM_FX_OVERLAY = 10
DEFORM_FLIPBOOK = 11

SPRING_BACK = 0
SPRING_LEFT = 1
SPRING_RIGHT = 2
SPRING_BANGS = 3

BEND_EAR_L = 0
BEND_EAR_R = 1
BEND_AHOGE = 2

EYE_SIDE_BOTH = 0
EYE_SIDE_LEFT = 1
EYE_SIDE_RIGHT = 2

OPACITY_NONE = 0
OPACITY_BLUSH = 1
OPACITY_HIDE_EYES_CLOSED = 2
OPACITY_FX = 3

LAYER_FLAG_STEP_THROTTLE = 1 << 0
LAYER_FLAG_WINK_OVERLAY = 1 << 1

CANONICAL_LAYERS = [
    "hairBack",
    "body",
    "headBase",
    "blush",
    "eyeSclera",
    "eyeIris",
    "eyeLash",
    "mouth",
    "hairLeft",
    "hairRight",
    "hairFront",
    "accessory",
]

ACC_STYLE_MAP = {
    "none": 0,
    "cat_ears_ahoge": 1,
    "ears_only": 2,
    "hat_rigid": 3,
    "glasses": 4,
    "hairpin": 5,
}

THEME_MAP = {"midnight": 0, "sakura": 1, "ocean": 2}
PHYSICS_MAP = {"soft": 0, "balanced": 1, "bouncy": 2}


def tight_bbox(im: Image.Image, alpha_thresh: int = 8, pad: int = 6) -> tuple[int, int, int, int]:
    """Return padded non-transparent bounding box (x0, y0, x1, y1) of an RGBA image."""
    w, h = im.size
    alpha = im.getchannel("A")
    mask = alpha.point(lambda a: 255 if a > alpha_thresh else 0)
    bbox = mask.getbbox()
    if bbox is None:
        return (0, 0, w, h)
    x0 = max(0, bbox[0] - pad)
    y0 = max(0, bbox[1] - pad)
    x1 = min(w, bbox[2] + pad)
    y1 = min(h, bbox[3] + pad)
    return (x0, y0, x1, y1)


def build_pruned_grid_mesh(
    im_rgba: Image.Image,
    stage_box: tuple[float, float, float, float],
    cols: int,
    rows: int,
    alpha_thresh: int = 6,
) -> dict:
    """
    Generate a pruned 2D triangulated ArtMesh over the tight-cropped layer image.
    Cells with zero non-transparent pixels are dropped so the rasterizer never wastes
    cycles shading empty transparent bounding-box corners.
    """
    w, h = im_rgba.size
    alpha = im_rgba.getchannel("A")
    ap = alpha.load()

    sx0, sy0, sx1, sy1 = stage_box
    sw = sx1 - sx0
    sh = sy1 - sy0

    # Determine which grid cells contain visible artwork (with 2-px margin).
    kept_cells: list[tuple[int, int]] = []
    for r in range(rows):
        py0 = max(0, int(math.floor((r / rows) * h)) - 2)
        py1 = min(h, int(math.ceil(((r + 1) / rows) * h)) + 2)
        for c in range(cols):
            px0 = max(0, int(math.floor((c / cols) * w)) - 2)
            px1 = min(w, int(math.ceil(((c + 1) / cols) * w)) + 2)
            ink_hits = 0
            for y in range(py0, py1, 2):
                for x in range(px0, px1, 2):
                    if ap[x, y] > 18:
                        ink_hits += 1
                        if ink_hits >= 4:
                            break
                if ink_hits >= 4:
                    break
            if ink_hits >= 4:
                kept_cells.append((c, r))

    if not kept_cells:
        kept_cells = [(c, r) for r in range(rows) for c in range(cols)]

    # Compact vertex index map
    vert_map: dict[tuple[int, int], int] = {}
    verts: list[tuple[float, float, float, float, float, float]] = []
    indices: list[int] = []

    def get_vert(gc: int, gr: int) -> int:
        key = (gc, gr)
        idx = vert_map.get(key)
        if idx is not None:
            return idx
        gx = gc / cols
        gy = gr / rows
        nx = sx0 + gx * sw
        ny = sy0 + gy * sh
        # Slight UV inset keeps nearest/linear sampling inside texture bounds.
        u = 0.002 + gx * 0.996
        v = 0.002 + gy * 0.996
        idx = len(verts)
        vert_map[key] = idx
        verts.append((round(nx, 5), round(ny, 5), round(u, 5), round(v, 5), round(gx, 4), round(gy, 4)))
        return idx

    for c, r in kept_cells:
        v00 = get_vert(c, r)
        v10 = get_vert(c + 1, r)
        v11 = get_vert(c + 1, r + 1)
        v01 = get_vert(c, r + 1)
        # Alternate diagonal orientation across center for symmetric deformation
        if (c < cols // 2) ^ ((c + r) % 2 == 0):
            indices.extend([v00, v10, v11, v00, v11, v01])
        else:
            indices.extend([v00, v10, v01, v10, v11, v01])

    cell_area_frac = (len(kept_cells) / (cols * rows)) * (sw * sh)
    return {
        "cols": cols,
        "rows": rows,
        "box": [round(sx0, 5), round(sy0, 5), round(sx1, 5), round(sy1, 5)],
        "verts": verts,  # [nx, ny, u, v, gx, gy]
        "indices": indices,
        "cellsKept": len(kept_cells),
        "cellsTotal": cols * rows,
        "screenAreaFrac": round(cell_area_frac, 4),
    }


def _tri_area_frac(verts: list[tuple[float, ...]], indices: list[int]) -> float:
    total = 0.0
    for i in range(0, len(indices), 3):
        a = verts[indices[i]]
        b = verts[indices[i + 1]]
        c = verts[indices[i + 2]]
        total += abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5
    return total


def build_split_subquads_mesh(
    im_rgba: Image.Image,
    stage_box: tuple[float, float, float, float],
    x_ranges: list[tuple[float, float]],
    mask_images: list[Image.Image] | None = None,
    alpha_thresh: int = 12,
    pad: int = 3,
    sub_cols: int = 1,
) -> dict:
    """
    Build tight disconnected quads for multi-part layers (left/right eyes,
    left/right blush, left ear / ahoge / right ear) so zero triangles span
    empty transparent gaps like the nose bridge or air between ears.
    """
    w, h = im_rgba.size
    union_alpha = Image.new("L", (w, h), 0)
    src_list = mask_images if mask_images else [im_rgba]
    ua = union_alpha.load()
    for src in src_list:
        sa = src.resize((w, h), Image.Resampling.BILINEAR).getchannel("A").load()
        for y in range(h):
            for x in range(w):
                if sa[x, y] > ua[x, y]:
                    ua[x, y] = sa[x, y]

    sx0, sy0, sx1, sy1 = stage_box
    sw = sx1 - sx0
    sh = sy1 - sy0

    verts: list[tuple[float, float, float, float, float, float]] = []
    indices: list[int] = []
    kept = 0

    for rx0, rx1 in x_ranges:
        ix0 = max(0, int(math.floor(rx0 * w)))
        ix1 = min(w, int(math.ceil(rx1 * w)))
        if ix1 <= ix0:
            continue
        sub = union_alpha.crop((ix0, 0, ix1, h)).point(lambda a: 255 if a > alpha_thresh else 0)
        bb = sub.getbbox()
        if bb is None:
            continue
        bx0 = max(ix0, ix0 + bb[0] - pad)
        by0 = max(0, bb[1] - pad)
        bx1 = min(ix1, ix0 + bb[2] + pad)
        by1 = min(h, bb[3] + pad)
        if bx1 - bx0 < 2 or by1 - by0 < 2:
            continue

        kept += 1
        base_v = len(verts)
        for c in range(sub_cols + 1):
            t = c / sub_cols
            gx = (bx0 + t * (bx1 - bx0)) / w
            for gy_px in (by0, by1):
                gy = gy_px / h
                nx = sx0 + gx * sw
                ny = sy0 + gy * sh
                u = 0.002 + gx * 0.996
                v = 0.002 + gy * 0.996
                verts.append((round(nx, 5), round(ny, 5), round(u, 5), round(v, 5), round(gx, 4), round(gy, 4)))
        for c in range(sub_cols):
            v00 = base_v + c * 2
            v01 = base_v + c * 2 + 1
            v10 = base_v + (c + 1) * 2
            v11 = base_v + (c + 1) * 2 + 1
            indices.extend([v00, v10, v11, v00, v11, v01])

    if not indices:
        return build_pruned_grid_mesh(im_rgba, stage_box, 1, 1)

    return {
        "cols": len(x_ranges),
        "rows": 1,
        "box": [round(sx0, 5), round(sy0, 5), round(sx1, 5), round(sy1, 5)],
        "verts": verts,
        "indices": indices,
        "cellsKept": kept,
        "cellsTotal": len(x_ranges),
        "screenAreaFrac": round(_tri_area_frac(verts, indices), 4),
    }


def build_silhouette_strip_mesh(
    im_rgba: Image.Image,
    stage_box: tuple[float, float, float, float],
    cols: int,
    rows: int,
    alpha_thresh: int = 12,
    pad_frac: float = 0.035,
    x_splits: list[float] | None = None,
    y_splits: list[float] | None = None,
) -> dict:
    """
    Row-hugged silhouette grid: same compact vertex/triangle count as a regular
    (cols x rows) grid, but each horizontal vertex row snaps its left/right
    extent to the actual visible artwork span of adjacent bands, eliminating
    empty side corners with zero extra JS deformer cost.
    """
    w, h = im_rgba.size
    ap = im_rgba.getchannel("A").load()
    sx0, sy0, sx1, sy1 = stage_box
    sw = sx1 - sx0
    sh = sy1 - sy0

    ys = y_splits if y_splits is not None else [r / rows for r in range(rows + 1)]
    xs = x_splits if x_splits is not None else [c / cols for c in range(cols + 1)]
    rows = len(ys) - 1
    cols = len(xs) - 1

    # Measure per-band [x_min, x_max]
    band_spans: list[tuple[float, float]] = []
    for r in range(rows):
        py0 = max(0, int(math.floor(ys[r] * h)) - 2)
        py1 = min(h, int(math.ceil(ys[r + 1] * h)) + 2)
        min_x = w
        max_x = -1
        for y in range(py0, py1, 2):
            for x in range(0, w, 2):
                if ap[x, y] > alpha_thresh:
                    if x < min_x:
                        min_x = x
                    if x > max_x:
                        max_x = x
        if max_x < min_x:
            band_spans.append((0.0, 1.0))
        else:
            lx = max(0.0, (min_x / w) - pad_frac)
            rx = min(1.0, ((max_x + 2) / w) + pad_frac)
            band_spans.append((lx, max(lx + 0.08, rx)))

    # Each vertex row r is shared by bands r-1 and r, so take their union span
    # to guarantee zero silhouette clipping along slanted edges.
    row_spans: list[tuple[float, float]] = []
    for r in range(rows + 1):
        if r == 0:
            row_spans.append(band_spans[0])
        elif r == rows:
            row_spans.append(band_spans[rows - 1])
        else:
            lx = min(band_spans[r - 1][0], band_spans[r][0])
            rx = max(band_spans[r - 1][1], band_spans[r][1])
            row_spans.append((lx, rx))

    verts: list[tuple[float, float, float, float, float, float]] = []
    for r in range(rows + 1):
        gy = ys[r]
        lx, rx = row_spans[r]
        for c in range(cols + 1):
            gx = lx + xs[c] * (rx - lx)
            nx = sx0 + gx * sw
            ny = sy0 + gy * sh
            u = 0.002 + gx * 0.996
            v = 0.002 + gy * 0.996
            verts.append((round(nx, 5), round(ny, 5), round(u, 5), round(v, 5), round(gx, 4), round(gy, 4)))

    indices: list[int] = []
    stride = cols + 1
    for r in range(rows):
        for c in range(cols):
            v00 = r * stride + c
            v10 = v00 + 1
            v01 = v00 + stride
            v11 = v01 + 1
            if (c < cols // 2) ^ ((c + r) % 2 == 0):
                indices.extend([v00, v10, v11, v00, v11, v01])
            else:
                indices.extend([v00, v10, v01, v10, v11, v01])

    return {
        "cols": cols,
        "rows": rows,
        "box": [round(sx0, 5), round(sy0, 5), round(sx1, 5), round(sy1, 5)],
        "verts": verts,
        "indices": indices,
        "cellsKept": cols * rows,
        "cellsTotal": cols * rows,
        "screenAreaFrac": round(_tri_area_frac(verts, indices), 4),
    }


def _sample_tri_visible_and_occluded(
    v0: tuple[float, ...],
    v1: tuple[float, ...],
    v2: tuple[float, ...],
    im_alpha,
    w: int,
    h: int,
    occ_alpha=None,
    ow: int = 0,
    oh: int = 0,
    alpha_thresh: int = 18,
) -> tuple[bool, bool]:
    """Return (has_visible_artwork, fully_occluded) by sampling a 7x7 barycentric grid inside the triangle."""
    visible_hits = 0
    fully_occluded = occ_alpha is not None
    N = 6
    for i in range(N + 1):
        for j in range(N + 1 - i):
            k = N - i - j
            a, b, c = i / N, j / N, k / N
            u = a * v0[2] + b * v1[2] + c * v2[2]
            v = a * v0[3] + b * v1[3] + c * v2[3]
            tx = min(w - 1, max(0, int(u * w)))
            ty = min(h - 1, max(0, int(v * h)))
            if im_alpha[tx, ty] > alpha_thresh:
                visible_hits += 1
            if fully_occluded:
                nx = a * v0[0] + b * v1[0] + c * v2[0]
                ny = a * v0[1] + b * v1[1] + c * v2[1]
                ox = min(ow - 1, max(0, int(nx * ow)))
                oy = min(oh - 1, max(0, int(ny * oh)))
                if occ_alpha[ox, oy] < 250:
                    fully_occluded = False
    return (visible_hits >= 1, fully_occluded)


def build_occluded_pruned_grid_mesh(
    im_rgba: Image.Image,
    stage_box: tuple[float, float, float, float],
    cols: int,
    rows: int,
    occluder_mask_full: Image.Image | None,
    pad_frac: float = 0.035,
    x_splits: list[float] | None = None,
    y_splits: list[float] | None = None,
) -> dict:
    """
    Row-hugged silhouette grid with per-triangle empty-air pruning and optional
    per-triangle foreground occlusion pruning (retaining optional `fullIndices`
    for `.l2d.pak` v1 backward compatibility while normal rendering uses `indices`).
    """
    base = build_silhouette_strip_mesh(
        im_rgba, stage_box, cols, rows, pad_frac=pad_frac, x_splits=x_splits, y_splits=y_splits
    )
    w, h = im_rgba.size
    ap = im_rgba.getchannel("A").load()
    occ_ap = occluder_mask_full.load() if occluder_mask_full is not None else None
    ow, oh = occluder_mask_full.size if occluder_mask_full is not None else (0, 0)

    verts = base["verts"]
    raw_idx = base["indices"]
    full_tris: list[int] = []
    vis_tris: list[int] = []

    for t in range(0, len(raw_idx), 3):
        i0, i1, i2 = raw_idx[t], raw_idx[t + 1], raw_idx[t + 2]
        has_vis, is_occ = _sample_tri_visible_and_occluded(
            verts[i0], verts[i1], verts[i2], ap, w, h, occ_ap, ow, oh
        )
        if not has_vis:
            continue
        full_tris.extend([i0, i1, i2])
        if not is_occ:
            vis_tris.extend([i0, i1, i2])

    if not full_tris:
        full_tris = list(raw_idx)
    if not vis_tris:
        vis_tris = list(full_tris)

    # Compact unused vertices (preserving shared vertex table when optional fullIndices is kept)
    used = sorted(set(full_tris))
    remap = {old: new for new, old in enumerate(used)}
    compact_verts = [verts[i] for i in used]
    compact_vis = [remap[i] for i in vis_tris]
    compact_full = [remap[i] for i in full_tris]

    return {
        "cols": cols,
        "rows": rows,
        "box": base["box"],
        "verts": compact_verts,
        "indices": compact_vis,
        "fullIndices": compact_full if len(compact_full) != len(compact_vis) else None,
        "cellsKept": len(compact_vis) // 3,
        "cellsTotal": len(raw_idx) // 3,
        "screenAreaFrac": round(_tri_area_frac(compact_verts, compact_vis), 4),
    }


def save_dual(
    im: Image.Image,
    size_1x: tuple[int, int],
    out_1x: Path,
    out_2x: Path,
    out_dual: Path,
    fname: str,
):
    p1 = im.resize(size_1x, Image.Resampling.LANCZOS)
    p1.save(out_1x / fname, "PNG")
    p1.save(out_dual / fname, "PNG")
    w2 = min(512, size_1x[0] * 2)
    h2 = min(512, size_1x[1] * 2)
    if w2 == size_1x[0] * 2 and h2 == size_1x[1] * 2:
        p2 = im.resize((w2, h2), Image.Resampling.LANCZOS)
        stem, ext = os.path.splitext(fname)
        p2.save(out_2x / f"{stem}@2x{ext}", "PNG")
        p2.save(out_dual / f"{stem}@2x{ext}", "PNG")


def has_visible_pixels(im: Image.Image | None, alpha_thresh: int = 16, min_pixels: int = 24) -> bool:
    if im is None:
        return False
    a = im.getchannel("A")
    hist = a.histogram()
    return sum(hist[alpha_thresh + 1 :]) >= min_pixels


def recover_thin_brows(raw: Image.Image, size: tuple[int, int], ink: tuple[int, int, int]) -> Image.Image | None:
    """Recover dark subpixel strokes when an atlas tile keys out entirely."""
    # A narrow eyebrow may be blended with the key in every source pixel.
    # Bright green, cyan and magenta all have high HSV value. Suppress small
    # background variations, then use the eyelash ink to avoid a green fringe.
    if detect_chroma_key(raw)[1] == "custom":
        return None
    mask = raw.convert("HSV").getchannel("V").point(lambda v: max(0, min(255, (224 - v) * 2)))
    brows = Image.new("RGBA", size, ink)
    brows.putalpha(mask.resize(size, Image.Resampling.LANCZOS))
    return brows if has_visible_pixels(brows) else None


def _quantize_color_bins(
    bins: list[tuple[int, int, int, int, int]],
    budget: int,
) -> list[tuple[int, int, int, int]]:
    """Weighted 4D Median-Cut + 2-pass K-Means color quantizer on (r, g, b, a, count) bins."""
    if not bins or budget <= 0:
        return []
    if len(bins) <= budget:
        return [(r, g, b, a) for r, g, b, a, _ in bins]

    WR, WG, WB, WA = 1.0, 1.25, 0.85, 1.8

    def make_box(items: list[tuple[int, int, int, int, int]]):
        min_r = min_g = min_b = min_a = 255
        max_r = max_g = max_b = max_a = 0
        total = 0
        for r, g, b, a, cnt in items:
            total += cnt
            if r < min_r: min_r = r
            if r > max_r: max_r = r
            if g < min_g: min_g = g
            if g > max_g: max_g = g
            if b < min_b: min_b = b
            if b > max_b: max_b = b
            if a < min_a: min_a = a
            if a > max_a: max_a = a
        spans = (
            (max_r - min_r) * WR,
            (max_g - min_g) * WG,
            (max_b - min_b) * WB,
            (max_a - min_a) * WA,
        )
        axis = 0
        best = spans[0]
        for ax in (1, 2, 3):
            if spans[ax] > best:
                best = spans[ax]
                axis = ax
        return [items, total, best * math.sqrt(total), axis]

    boxes = [make_box(list(bins))]
    while len(boxes) < budget:
        best_idx = -1
        best_score = -1.0
        for idx, bx in enumerate(boxes):
            if len(bx[0]) > 1 and bx[2] > best_score:
                best_score = bx[2]
                best_idx = idx
        if best_idx < 0:
            break
        bx = boxes[best_idx]
        items = bx[0]
        axis = bx[3]
        items.sort(key=lambda c: c[axis])
        half = bx[1] * 0.5
        acc = 0
        split = 1
        for i in range(len(items) - 1):
            acc += items[i][4]
            if acc >= half:
                split = i + 1
                break
        boxes[best_idx] = make_box(items[:split])
        boxes.append(make_box(items[split:]))

    # Initial weighted centroids
    centroids: list[list[float]] = []
    for bx in boxes:
        sr = sg = sb = sa = st = 0.0
        for r, g, b, a, cnt in bx[0]:
            sr += r * cnt
            sg += g * cnt
            sb += b * cnt
            sa += a * cnt
            st += cnt
        centroids.append([sr / st, sg / st, sb / st, sa / st])

    # 2-pass weighted K-Means refinement
    k = len(centroids)
    for _ in range(2):
        sums = [[0.0, 0.0, 0.0, 0.0, 0.0] for _ in range(k)]
        for r, g, b, a, cnt in bins:
            best_j = 0
            best_d = 1e30
            for j in range(k):
                cj = centroids[j]
                dr = (r - cj[0]) * WR
                dg = (g - cj[1]) * WG
                db = (b - cj[2]) * WB
                da = (a - cj[3]) * WA
                d = dr * dr + dg * dg + db * db + da * da
                if d < best_d:
                    best_d = d
                    best_j = j
            s = sums[best_j]
            s[0] += r * cnt
            s[1] += g * cnt
            s[2] += b * cnt
            s[3] += a * cnt
            s[4] += cnt
        for j in range(k):
            sw = sums[j][4]
            if sw > 0.0:
                centroids[j][0] = sums[j][0] / sw
                centroids[j][1] = sums[j][1] / sw
                centroids[j][2] = sums[j][2] / sw
                centroids[j][3] = sums[j][3] / sw

    return [
        (
            max(0, min(255, int(round(c[0])))),
            max(0, min(255, int(round(c[1])))),
            max(0, min(255, int(round(c[2])))),
            max(0, min(255, int(round(c[3])))),
        )
        for c in centroids
    ]


def quantize_rgba_to_sorted_t8(im: Image.Image) -> bytes:
    """
    Quantize an RGBA image into Alpha-sorted PocketJS PSM_T8 (1024-byte ABGR8888
    CLUT + w*h index bytes):
      - index 0              : transparent (a == 0)
      - 1 .. opaque_end      : opaque (a == 255)
      - opaque_end+1 .. 255  : semi-transparent anti-aliased edges (1..254)
    """
    rgba = im.convert("RGBA")
    raw = rgba.tobytes()
    n = len(raw) // 4
    opaque_counts: dict[tuple[int, int, int, int], int] = {}
    semi_counts: dict[tuple[int, int, int, int], int] = {}
    opaque_px = 0
    semi_px = 0

    for i in range(0, len(raw), 4):
        a = raw[i + 3]
        if a == 0:
            continue
        key = (raw[i], raw[i + 1], raw[i + 2], a)
        if a == 255:
            opaque_px += 1
            opaque_counts[key] = opaque_counts.get(key, 0) + 1
        else:
            semi_px += 1
            semi_counts[key] = semi_counts.get(key, 0) + 1

    opaque_bins = [(r, g, b, a, cnt) for (r, g, b, a), cnt in opaque_counts.items()]
    semi_bins = [(r, g, b, a, cnt) for (r, g, b, a), cnt in semi_counts.items()]
    total_slots = 255  # slot 0 reserved for transparent
    if not opaque_bins:
        opaque_budget = 0
        semi_budget = total_slots
    elif not semi_bins:
        opaque_budget = total_slots
        semi_budget = 0
    else:
        semi_share = max(min(len(semi_bins), 48), round((semi_px / (opaque_px + semi_px)) * total_slots))
        semi_budget = min(len(semi_bins), min(total_slots - 1, semi_share))
        opaque_budget = min(len(opaque_bins), total_slots - semi_budget)
        leftover = total_slots - opaque_budget - semi_budget
        if leftover > 0:
            if len(opaque_bins) > opaque_budget:
                opaque_budget = min(len(opaque_bins), opaque_budget + leftover)
            else:
                semi_budget = min(len(semi_bins), semi_budget + leftover)

    opaque_colors = [(r, g, b, 255) for r, g, b, _ in _quantize_color_bins(opaque_bins, opaque_budget)]
    semi_colors = [
        (r, g, b, max(1, min(254, a)))
        for r, g, b, a in _quantize_color_bins(semi_bins, semi_budget)
    ]

    out = bytearray(1024 + n)
    opaque_start = 1
    semi_start = opaque_start + len(opaque_colors)
    for idx_off, (r, g, b, a) in enumerate(opaque_colors):
        po = (opaque_start + idx_off) * 4
        out[po] = r
        out[po + 1] = g
        out[po + 2] = b
        out[po + 3] = 255
    for idx_off, (r, g, b, a) in enumerate(semi_colors):
        po = (semi_start + idx_off) * 4
        out[po] = r
        out[po + 1] = g
        out[po + 2] = b
        out[po + 3] = a

    WR, WG, WB, WA = 1.0, 1.25, 0.85, 1.8
    idx_cache: dict[tuple[int, int, int, int], int] = {}
    for px_i in range(n):
        o = px_i * 4
        a = raw[o + 3]
        if a == 0:
            out[1024 + px_i] = 0
            continue
        key = (raw[o], raw[o + 1], raw[o + 2], a)
        cached = idx_cache.get(key)
        if cached is not None:
            out[1024 + px_i] = cached
            continue
        r, g, b = key[0], key[1], key[2]
        if a == 255:
            pal_list = opaque_colors
            base_idx = opaque_start
        else:
            pal_list = semi_colors
            base_idx = semi_start
        best_idx = base_idx
        best_d = 1e30
        for j, (pr, pg, pb, pa) in enumerate(pal_list):
            dr = (r - pr) * WR
            dg = (g - pg) * WG
            db = (b - pb) * WB
            da = (a - pa) * WA
            d = dr * dr + dg * dg + db * db + da * da
            if d < best_d:
                best_d = d
                best_idx = base_idx + j
        idx_cache[key] = best_idx
        out[1024 + px_i] = best_idx

    return bytes(out)


def encode_pocket_pixels(im: Image.Image, psm: int) -> bytes:
    """Encode an RGBA image into exact PocketJS texture bytes (PSM_4444=2, PSM_8888=3, PSM_T8=5)."""
    rgba = im.convert("RGBA")
    raw = rgba.tobytes()
    if psm == 5:
        return quantize_rgba_to_sorted_t8(rgba)
    if psm == 3:
        return raw
    if psm == 2:
        # PocketJS PSM_4444 LE u16: [R:0..3, G:4..7, B:8..11, A:12..15]
        out = bytearray((len(raw) // 4) * 2)
        j = 0
        for i in range(0, len(raw), 4):
            r4 = raw[i] >> 4
            g4 = raw[i + 1] >> 4
            b4 = raw[i + 2] >> 4
            a4 = raw[i + 3] >> 4
            out[j] = r4 | (g4 << 4)
            out[j + 1] = b4 | (a4 << 4)
            j += 2
        return bytes(out)
    raise ValueError(f"Unsupported PSM {psm}")


def write_l2d_pak(
    out_path: Path,
    slug: str,
    display_name: str,
    scale2x: bool,
    rig_floats: list[float],
    meshes: dict[str, dict],
    tex_entries: list[tuple[int, int, Image.Image]],
) -> int:
    """
    Write a self-contained `.l2d.pak` v1 binary matching `src/live2d/character_pack.plain.ts`
    and `programs/stopwatch/main/live2d_chars.c`.
    """
    assert len(rig_floats) == 24
    body = bytearray()

    # 16..40: id (24B null-padded ASCII)
    id_bytes = slug.encode("ascii", errors="ignore")[:23]
    body.extend(id_bytes + b"\x00" * (24 - len(id_bytes)))
    # 40..64: display name (24B null-padded UTF-8)
    name_bytes = display_name.encode("utf-8")[:23]
    body.extend(name_bytes + b"\x00" * (24 - len(name_bytes)))

    # 64..160: 24 x f32 rig block
    for f in rig_floats:
        body.extend(struct.pack("<f", float(f)))

    # 160..164: meshCount, texCount
    body.extend(struct.pack("<HH", len(CANONICAL_LAYERS), len(tex_entries)))

    # Mesh descriptors (4-byte aligned)
    for layer_idx, key in enumerate(CANONICAL_LAYERS):
        m = meshes.get(key)
        if not m or len(m.get("verts", [])) == 0:
            body.extend(struct.pack("<BBHHH4f", layer_idx, 255, 0, 0, 0, 0.0, 0.0, 0.0, 0.0))
            continue
        verts = m["verts"]
        indices = m["indices"]
        full_indices = m.get("fullIndices") or []
        bx = m["box"]
        body.extend(
            struct.pack(
                "<BBHHH4f",
                layer_idx,
                int(m.get("texSlot", layer_idx)),
                len(verts),
                len(indices),
                len(full_indices),
                float(bx[0]),
                float(bx[1]),
                float(bx[2]),
                float(bx[3]),
            )
        )
        for v in verts:
            body.extend(struct.pack("<6f", *(float(x) for x in v)))
        for idx in indices:
            body.extend(struct.pack("<H", int(idx)))
        for idx in full_indices:
            body.extend(struct.pack("<H", int(idx)))
        while (16 + len(body)) % 4 != 0:
            body.append(0)

    # Texture table (each header + pixels aligned to 4 bytes)
    for tex_slot, psm, im in tex_entries:
        while (16 + len(body)) % 4 != 0:
            body.append(0)
        pixels = encode_pocket_pixels(im, psm)
        w, h = im.size
        body.extend(struct.pack("<BBHHHII", tex_slot, psm, w, h, 0, len(pixels), 0))
        body.extend(pixels)

    total_size = 16 + len(body)
    crc = zlib.crc32(body) & 0xFFFFFFFF
    flags = 1 if scale2x else 0
    prefix = struct.pack("<IHHII", L2D_PAK_MAGIC, L2D_PAK_VERSION, flags, total_size, crc)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(prefix + bytes(body))
    return total_size


def choose_adaptive_tex_size(
    crop_w: int,
    crop_h: int,
    max_pixels: int,
    min_dim: int = 32,
    max_dim: int = 128,
) -> tuple[int, int]:
    """
    Pick a power-of-two texture size (tw, th) within `max_pixels` whose aspect
    ratio closely matches `(crop_w, crop_h)` so tall ribbons/hairpins get `64x128`
    and wide detailed torsos/back-hair get `256x256` / `256x128` without blur.
    """
    aspect = max(0.15, min(6.0, float(max(1, crop_w)) / float(max(1, crop_h))))
    dims = [d for d in (32, 64, 128, 256) if min_dim <= d <= max_dim]
    best = (min_dim, min_dim)
    best_score = 1e9
    for tw in dims:
        for th in dims:
            area = tw * th
            if area > max_pixels:
                continue
            tex_aspect = float(tw) / float(th)
            aspect_err = abs(math.log(tex_aspect / aspect))
            # Prefer using available pixel budget while matching crop aspect ratio
            area_bonus = 0.28 * math.log2(float(area))
            score = aspect_err - area_bonus
            if score < best_score:
                best_score = score
                best = (tw, th)
    return best


def extract_alpha_components(
    rgba: Image.Image,
    alpha_thresh: int = 20,
    grid: int = 128,
    dilate_px: int = 1,
    min_frac: float = 0.001,
) -> list[dict]:
    """
    Discover 4-connected foreground components in an RGBA layer on a fast `grid x grid`
    mask and return isolated full-resolution RGBA images + normalized stage bboxes.
    """
    W, H = rgba.size
    a_small = rgba.getchannel("A").resize((grid, grid), Image.Resampling.BILINEAR)
    mask_small = a_small.point(lambda a: 255 if a >= alpha_thresh else 0)
    if dilate_px > 0:
        mask_small = mask_small.filter(ImageFilter.MaxFilter(dilate_px * 2 + 1))

    px = mask_small.load()
    visited = [[False] * grid for _ in range(grid)]
    comps: list[dict] = []
    min_cells = max(4, int(round(grid * grid * min_frac)))

    for sy in range(grid):
        for sx in range(grid):
            if visited[sy][sx] or px[sx, sy] == 0:
                continue
            stack = [(sx, sy)]
            visited[sy][sx] = True
            cells: list[tuple[int, int]] = []
            x0, y0, x1, y1 = sx, sy, sx, sy
            sum_x = 0.0
            sum_y = 0.0
            while stack:
                cx, cy = stack.pop()
                cells.append((cx, cy))
                sum_x += cx + 0.5
                sum_y += cy + 0.5
                if cx < x0:
                    x0 = cx
                if cx > x1:
                    x1 = cx
                if cy < y0:
                    y0 = cy
                if cy > y1:
                    y1 = cy
                for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                    if 0 <= nx < grid and 0 <= ny < grid and not visited[ny][nx] and px[nx, ny] != 0:
                        visited[ny][nx] = True
                        stack.append((nx, ny))
            if len(cells) < min_cells:
                continue
            cmask = Image.new("L", (grid, grid), 0)
            cpx = cmask.load()
            for cx, cy in cells:
                cpx[cx, cy] = 255
            # Smoothly expand back to full-res to preserve anti-aliased fringes
            full_mask = cmask.resize((W, H), Image.Resampling.NEAREST).filter(ImageFilter.MaxFilter(5))
            comp_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            comp_img.paste(rgba, (0, 0), full_mask)
            if not has_visible_pixels(comp_img):
                continue
            bx0, by0, bx1, by1 = tight_bbox(comp_img, alpha_thresh=12, pad=0)
            comps.append(
                {
                    "image": comp_img,
                    "area": len(cells),
                    "cx": (sum_x / len(cells)) / float(grid),
                    "cy": (sum_y / len(cells)) / float(grid),
                    "box": (bx0 / W, by0 / H, bx1 / W, by1 / H),
                }
            )
    comps.sort(key=lambda c: c["cx"])
    return comps


def split_hair_sides_by_cc(
    rgba_sides: Image.Image, head_cx: float = 0.5
) -> tuple[Image.Image | None, Image.Image | None]:
    """
    Split `hair_sides` into left and right locks using connected components instead
    of blindly slicing down `W // 2`. If a single component bridges across `head_cx`,
    split ONLY that bridging component at its minimum-alpha vertical valley near `head_cx`.
    """
    W, H = rgba_sides.size
    comps = extract_alpha_components(rgba_sides, alpha_thresh=18, grid=128, dilate_px=1, min_frac=0.001)
    left_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    right_img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    has_l = False
    has_r = False

    for c in comps:
        bx0, _, bx1, _ = c["box"]
        im = c["image"]
        if bx1 <= head_cx + 0.04:
            left_img = Image.alpha_composite(left_img, im)
            has_l = True
        elif bx0 >= head_cx - 0.04:
            right_img = Image.alpha_composite(right_img, im)
            has_r = True
        elif abs(c["cx"] - head_cx) > 0.12 and (bx1 - bx0) < 0.45:
            # Asymmetric lock slightly crossing center — keep intact on its dominant side!
            if c["cx"] < head_cx:
                left_img = Image.alpha_composite(left_img, im)
                has_l = True
            else:
                right_img = Image.alpha_composite(right_img, im)
                has_r = True
        else:
            # Genuine bridging component (touches across top crown): find min-alpha vertical valley
            a = im.getchannel("A")
            apx = a.load()
            sx0 = max(1, int(round((head_cx - 0.14) * W)))
            sx1 = min(W - 2, int(round((head_cx + 0.14) * W)))
            best_x = int(round(head_cx * W))
            best_col = 1e18
            for x in range(sx0, sx1 + 1):
                col_sum = 0
                for y in range(0, H, 2):
                    col_sum += apx[x, y]
                if col_sum < best_col:
                    best_col = col_sum
                    best_x = x
            left_img.paste(im.crop((0, 0, best_x, H)), (0, 0), im.crop((0, 0, best_x, H)))
            right_img.paste(im.crop((best_x, 0, W, H)), (best_x, 0), im.crop((best_x, 0, W, H)))
            has_l = True
            has_r = True

    return (left_img if has_l and has_visible_pixels(left_img) else None, right_img if has_r and has_visible_pixels(right_img) else None)


def compute_adaptive_hair_back_splits(
    box_hb: tuple[float, float, float, float],
    fg_occ: Image.Image,
) -> tuple[list[float], list[float]]:
    """
    Derive `hairBack` interior grid splits from the actual eroded foreground occlusion
    bbox instead of hardcoded Mika proportions.
    """
    W, H = fg_occ.size
    bbox = fg_occ.getbbox()
    if bbox is None or box_hb[2] <= box_hb[0] or box_hb[3] <= box_hb[1]:
        return [0.0, 0.34, 0.66, 1.0], [0.0, 0.16, 0.45, 0.77, 1.0]
    fx0, fy0, fx1, fy1 = bbox[0] / W, bbox[1] / H, bbox[2] / W, bbox[3] / H
    bw = max(1e-4, box_hb[2] - box_hb[0])
    bh = max(1e-4, box_hb[3] - box_hb[1])
    lx0 = max(0.18, min(0.44, (fx0 - box_hb[0]) / bw))
    lx1 = max(lx0 + 0.14, min(0.82, (fx1 - box_hb[0]) / bw))
    ly0 = max(0.10, min(0.28, (fy0 - box_hb[1]) / bh))
    ly2 = max(0.62, min(0.88, (fy1 - box_hb[1]) / bh))
    ly1 = max(ly0 + 0.14, min(ly2 - 0.14, (ly0 + ly2) * 0.5))
    return [0.0, round(lx0, 4), round(lx1, 4), 1.0], [0.0, round(ly0, 4), round(ly1, 4), round(ly2, 4), 1.0]


def split_accessory_components(
    rgba_acc: Image.Image | None,
    cfg: dict,
    explicit_acc_style: str | None,
    bangs_sway: float,
) -> list[dict]:
    """
    Split `accessory` into independent connected components and emit per-component
    v2 `LayerDesc` definitions (e.g. separate Left Ear, Ahoge, Right Ear `BEND_TIP`
    layers OR a single welded `RIGID` hairpin/hat/glasses layer — even mixed!).
    """
    if not has_visible_pixels(rgba_acc):
        return []
    assert rgba_acc is not None
    if explicit_acc_style == "none":
        return []

    head_cx = float(cfg.get("headCx", 0.5))
    head_cy = float(cfg.get("headCy", 0.44))
    head_rx = float(cfg.get("headRx", 0.22))
    head_ry = float(cfg.get("headRy", 0.24))
    eye_box = cfg.get("eyeBox", [0.3, 0.42, 0.7, 0.56])
    eye_cy = (float(eye_box[1]) + float(eye_box[3])) * 0.5

    comps = extract_alpha_components(rgba_acc, alpha_thresh=18, grid=128, dilate_px=2, min_frac=0.0008)
    if not comps:
        return []

    # Cap to at most 4 accessory components (keep total layers <= 15) by merging smallest into nearest
    while len(comps) > 4:
        comps.sort(key=lambda c: c["area"])
        small = comps.pop(0)
        nearest = min(
            comps,
            key=lambda c: (c["cx"] - small["cx"]) ** 2 + (c["cy"] - small["cy"]) ** 2,
        )
        nearest["image"] = Image.alpha_composite(nearest["image"], small["image"])
        nearest["area"] += small["area"]
        W, H = rgba_acc.size
        bx0, by0, bx1, by1 = tight_bbox(nearest["image"], alpha_thresh=12, pad=0)
        nearest["box"] = (bx0 / W, by0 / H, bx1 / W, by1 / H)
        nearest["cx"] = (nearest["box"][0] + nearest["box"][2]) * 0.5
        nearest["cy"] = (nearest["box"][1] + nearest["box"][3]) * 0.5
    comps.sort(key=lambda c: c["cx"])

    # Detect whether top-of-head components form a symmetric left+right ear pair
    top_left = [c for c in comps if c["box"][2] < head_cx + 0.05 and c["cy"] < head_cy]
    top_right = [c for c in comps if c["box"][0] > head_cx - 0.05 and c["cy"] < head_cy]
    cfg_acc_style = str(cfg.get("accStyle", "none"))
    has_ear_pair = (
        explicit_acc_style in ("cat_ears_ahoge", "ears_only")
        or (explicit_acc_style is None and len(top_left) >= 1 and len(top_right) >= 1)
    )

    # Single connected headband carrying cat ears (+ optional ahoge): keep welded so headband never tears,
    # while preserving full ear fold + ahoge physics via BEND_LEGACY_CAT_EARS_AHOGE / BEND_LEGACY_EARS_ONLY!
    if len(comps) == 1 and (
        explicit_acc_style in ("cat_ears_ahoge", "ears_only")
        or (explicit_acc_style is None and cfg_acc_style in ("cat_ears_ahoge", "ears_only"))
    ):
        c = comps[0]
        bx0, by0, bx1, by1 = c["box"]
        is_ahoge = (explicit_acc_style or cfg_acc_style) == "cat_ears_ahoge"
        ear_seam = float(cfg.get("accEarSeamY", by1))
        ahoge_seam = float(cfg.get("accAhogeSeamY", (by0 + by1) * 0.45))
        return [
            {
                "key": "accessory",
                "kind": "cat_ears_ahoge" if is_ahoge else "ears_only",
                "image": c["image"],
                "desc": {
                    "parent": PARENT_HEAD_CAGE,
                    "deformMode": DEFORM_BEND_TIP,
                    "springGroup": 3 if is_ahoge else 4,  # BEND_LEGACY_CAT_EARS_AHOGE / EARS_ONLY
                    "opacityParam": OPACITY_NONE,
                    "flags": 0,
                    "altTex": [255, 255, 255, 255],
                    "crownDz": float(cfg.get("accDz", -0.04)),
                    "tipDz": float(cfg.get("accDz", -0.04)),
                    "rootY": ear_seam,
                    "param0": 0.028,
                    "param1": 0.036,
                    "param2": max(0.08, ear_seam - by0),
                    "param3": ahoge_seam,
                },
                "grid": (3, 2),
            }
        ]

    out: list[dict] = []
    for idx, c in enumerate(comps):
        bx0, by0, bx1, by1 = c["box"]
        bw = bx1 - bx0
        bh = by1 - by0
        cx = (bx0 + bx1) * 0.5
        cy = (by0 + by1) * 0.5

        if explicit_acc_style == "hairpin":
            kind = "hairpin"
        elif explicit_acc_style == "glasses":
            kind = "glasses"
        elif explicit_acc_style == "hat_rigid":
            kind = "hat"
        elif has_ear_pair and cy < head_cy and bx1 < head_cx + 0.04:
            kind = "ear_l"
        elif has_ear_pair and cy < head_cy and bx0 > head_cx - 0.04:
            kind = "ear_r"
        elif by0 < head_cy - head_ry * 0.70 and cy < head_cy - head_ry * 0.42 and abs(cx - head_cx) < head_rx * 0.65 and bw < head_rx * 1.15:
            kind = "ahoge"
        elif cy > eye_cy + 0.03 and bw < head_rx * 0.55 and bh < head_ry * 0.85:
            kind = "earring"
        elif abs(cy - eye_cy) < head_ry * 0.32 and by0 > head_cy - head_ry * 0.55 and bw >= head_rx * 1.1:
            kind = "glasses"
        elif bx0 > head_cx - 0.04 or bx1 < head_cx + 0.04 or abs(cx - head_cx) > 0.08 or bw < head_rx * 1.25:
            kind = "hairpin"
        else:
            kind = "hat"

        if kind == "ear_l":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_BEND_TIP,
                "springGroup": BEND_EAR_L,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": -0.04,
                "tipDz": -0.04,
                "rootY": by1,
                "param0": -0.028,
                "param1": 0.036,
                "param2": max(0.06, bh),
                "param3": 0.0,
            }
            grid_rc = (1, 2)
        elif kind == "ear_r":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_BEND_TIP,
                "springGroup": BEND_EAR_R,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": -0.04,
                "tipDz": -0.04,
                "rootY": by1,
                "param0": 0.028,
                "param1": 0.036,
                "param2": max(0.06, bh),
                "param3": 0.0,
            }
            grid_rc = (1, 2)
        elif kind == "ahoge":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_BEND_TIP,
                "springGroup": BEND_AHOGE,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": -0.02,
                "tipDz": -0.02,
                "rootY": by1,
                "param0": 0.052,
                "param1": -0.010,
                "param2": max(0.05, bh),
                "param3": 0.0,
            }
            grid_rc = (1, 2)
        elif kind == "earring":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_PENDULUM_CHAIN,
                "springGroup": SPRING_LEFT if cx < head_cx else SPRING_RIGHT,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.01,
                "tipDz": 0.025,
                "rootY": 0.08,
                "param0": 1.45,
                "param1": 0.0,
                "param2": 0.28,
                "param3": 0.0,
            }
            grid_rc = (1, 2)
        elif kind == "glasses":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_RIGID,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": float(cfg.get("accDz", 0.055)),
                "tipDz": float(cfg.get("accDz", 0.055)),
                "rootY": 0.0,
                "param0": 0.0,
                "param1": 0.0,
                "param2": 0.0,
                "param3": 0.0,
            }
            grid_rc = (2, 1)
        elif kind == "hat":
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_RIGID,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": float(cfg.get("accDz", 0.02)),
                "tipDz": float(cfg.get("accDz", 0.02)),
                "rootY": 0.0,
                "param0": 0.0,
                "param1": 0.0,
                "param2": -0.032,
                "param3": 0.0,
            }
            grid_rc = (2, 1)
        else:  # hairpin / side ribbon
            dz = float(cfg.get("accDz", 0.065))
            desc = {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_RIGID,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": dz,
                "tipDz": dz,
                "rootY": 0.0,
                "param0": 0.0,
                "param1": 0.0,
                "param2": 0.004 * bangs_sway,
                "param3": 0.0,
            }
            grid_rc = (2, 2)

        out.append(
            {
                "key": "accessory" if len(comps) == 1 else f"acc_{kind}_{idx}",
                "kind": kind,
                "image": c["image"],
                "desc": desc,
                "grid": grid_rc,
            }
        )
    return out


def write_l2d_pak_v2(
    out_path: Path,
    slug: str,
    display_name: str,
    scale2x: bool,
    rig_floats: list[float],
    v2_layers: list[dict],
    tex_entries: list[tuple[int, int, Image.Image]],
) -> int:
    """
    Write a self-contained `.l2d.pak` v2 binary with 64-byte per-layer `LayerDesc`
    headers matching `docs/CONTENT_PACK_SPEC.md`, `src/live2d/character_pack.plain.ts`,
    and `programs/stopwatch/main/live2d_chars.c`.
    """
    assert len(rig_floats) == 24
    assert len(v2_layers) <= L2D_MAX_LAYERS
    body = bytearray()

    # 16..40: id (24B)
    id_bytes = slug.encode("ascii", errors="ignore")[:23]
    body.extend(id_bytes + b"\x00" * (24 - len(id_bytes)))
    # 40..64: display name (24B)
    name_bytes = display_name.encode("utf-8")[:23]
    body.extend(name_bytes + b"\x00" * (24 - len(name_bytes)))

    # 64..160: 24 x f32 rig block
    for f in rig_floats:
        body.extend(struct.pack("<f", float(f)))

    # 160..164: layerCount, texCount
    body.extend(struct.pack("<HH", len(v2_layers), len(tex_entries)))

    # Layer entries: 64-byte LayerDesc + restVerts + indices + fullIndices + align4
    for layer_id, item in enumerate(v2_layers):
        m = item["mesh"]
        d = item["desc"]
        verts = m.get("verts", [])
        indices = m.get("indices", [])
        full_indices = m.get("fullIndices") or []
        bx = m.get("box", [0.0, 0.0, 0.0, 0.0])
        alt = d.get("altTex", [255, 255, 255, 255])
        tex_slot = int(m.get("texSlot", 255)) if len(verts) > 0 else 255
        # 64-byte LayerDesc:
        #   <BBBBBBH 4B HHHH 4f 7f  = 8 + 4 + 8 + 16 + 28 = 64 bytes!
        body.extend(
            struct.pack(
                "<BBBBBBH4BHHHH4f7f",
                layer_id,
                tex_slot,
                int(d.get("parent", PARENT_HEAD_CAGE)),
                int(d.get("deformMode", DEFORM_RIGID)),
                int(d.get("springGroup", 0)),
                int(d.get("opacityParam", OPACITY_NONE)),
                int(d.get("flags", 0)),
                int(alt[0]),
                int(alt[1]),
                int(alt[2]),
                int(alt[3]),
                len(verts),
                len(indices),
                len(full_indices),
                0,
                float(bx[0]),
                float(bx[1]),
                float(bx[2]),
                float(bx[3]),
                float(d.get("crownDz", 0.0)),
                float(d.get("tipDz", 0.0)),
                float(d.get("rootY", 0.0)),
                float(d.get("param0", 0.0)),
                float(d.get("param1", 0.0)),
                float(d.get("param2", 0.0)),
                float(d.get("param3", 0.0)),
            )
        )
        for v in verts:
            body.extend(struct.pack("<6f", *(float(x) for x in v)))
        for idx in indices:
            body.extend(struct.pack("<H", int(idx)))
        for idx in full_indices:
            body.extend(struct.pack("<H", int(idx)))
        while (16 + len(body)) % 4 != 0:
            body.append(0)

    # Texture table (4-byte aligned, identical layout to v1)
    for tex_slot, psm, im in tex_entries:
        while (16 + len(body)) % 4 != 0:
            body.append(0)
        pixels = encode_pocket_pixels(im, psm)
        w, h = im.size
        body.extend(struct.pack("<BBHHHII", tex_slot, psm, w, h, 0, len(pixels), 0))
        body.extend(pixels)

    total_size = 16 + len(body)
    crc = zlib.crc32(body) & 0xFFFFFFFF
    flags = 1 if scale2x else 0
    prefix = struct.pack("<IHHII", L2D_PAK_MAGIC, L2D_PAK_VERSION_V2, flags, total_size, crc)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(prefix + bytes(body))
    return total_size


def auto_estimate_face_boxes(
    rgba_head: Image.Image,
    rgba_body: Image.Image,
    raw_master: Image.Image,
    raw_head: Image.Image,
    hair_mask: Image.Image | None = None,
) -> dict:
    """
    Estimate anime humanoid head/neck/eye/mouth/blush normalized coordinates from
    the head & body alpha masks + hair-masked, skin-filtered facial feature diff.
    """
    w, h = rgba_head.size
    hx0, hy0, hx1, hy1 = tight_bbox(rgba_head, alpha_thresh=16, pad=0)
    bx0, by0, bx1, by1 = tight_bbox(rgba_body, alpha_thresh=16, pad=0)

    head_cx = ((hx0 + hx1) * 0.5) / w
    head_cy = ((hy0 + hy1) * 0.5) / h
    head_rx = max(0.14, min(0.32, ((hx1 - hx0) * 0.52) / w))
    head_ry = max(0.16, min(0.34, ((hy1 - hy0) * 0.46) / h))
    neck_y = max(0.55, min(0.85, (hy1 / h) * 0.65 + (by0 / h) * 0.35 + 0.04))

    b_key_rgb, b_key_mode = detect_chroma_key(raw_head)
    sr, sg, sb = estimate_skin_rgb(raw_head.crop((hx0, hy0, hx1, hy1)), b_key_rgb, b_key_mode)

    # Measure facial feature band by diffing master vs skin-inpainted head_base inside face,
    # masking out front bangs & side locks so hair never pulls eyeBox upward!
    fx0 = int(hx0 + (hx1 - hx0) * 0.14)
    fx1 = int(hx1 - (hx1 - hx0) * 0.14)
    fy0 = int(hy0 + (hy1 - hy0) * 0.28)
    fy1 = int(hy0 + (hy1 - hy0) * 0.84)
    cx_px = int((hx0 + hx1) * 0.5)
    mid_gap = int((hx1 - hx0) * 0.08)
    mp = raw_master.convert("RGB").load()
    hp = raw_head.convert("RGB").load()
    hap = hair_mask.load() if hair_mask is not None else None
    row_energy = [0.0] * max(1, fy1 - fy0)
    for y in range(fy0, fy1):
        e = 0.0
        for x in range(fx0, fx1, 2):
            if abs(x - cx_px) < mid_gap:
                continue
            if hap is not None and hap[x, y] >= 64:
                continue
            r, g, b = mp[x, y]
            hr, hg, hb = hp[x, y]
            d_base = abs(r - hr) + abs(g - hg) + abs(b - hb)
            d_skin = abs(r - sr) + abs(g - sg) + abs(b - sb)
            d = min(d_base, d_skin)
            if d > 55:
                lum = 0.299 * r + 0.587 * g + 0.114 * b
                wt = 1.8 if (lum > 185 and (r - b) <= 18) else 1.0
                e += d * wt
        row_energy[y - fy0] = e

    # Smooth row energy and locate the contiguous eyeball band
    n = len(row_energy)
    sm = [sum(row_energy[max(0, i - 10) : min(n, i + 11)]) for i in range(n)]
    peak_i = max(range(n), key=lambda i: sm[i]) if n > 0 else 0
    peak_val = sm[peak_i] if n > 0 else 0.0
    lo_i = peak_i
    while lo_i > 0 and sm[lo_i - 1] >= peak_val * 0.22:
        lo_i -= 1
    hi_i = peak_i
    while hi_i < n - 1 and sm[hi_i + 1] >= peak_val * 0.22:
        hi_i += 1
    eye_cy = (fy0 + (lo_i + hi_i) * 0.5) / h
    eye_band_h = max((hi_i - lo_i) / h, 0.06)

    face_w = (hx1 - hx0) / w
    face_h = (hy1 - hy0) / h
    eye_half_w = max(0.15, min(0.24, face_w * 0.47))
    eye_half_h = max(0.065, min(0.105, max(face_h * 0.15, eye_band_h * 0.90)))

    eye_box = [
        round(max(0.05, head_cx - eye_half_w), 4),
        round(max(0.15, eye_cy - eye_half_h), 4),
        round(min(0.95, head_cx + eye_half_w), 4),
        round(min(0.82, eye_cy + eye_half_h), 4),
    ]

    # Mouth sits below eyes (~56% between eye_cy and chin hy1/h)
    chin_y = hy1 / h
    mouth_cy = eye_cy + (chin_y - eye_cy) * 0.56
    mouth_half_w = max(0.065, min(0.11, face_w * 0.19))
    mouth_half_h = max(0.045, min(0.075, face_h * 0.105))
    mouth_box = [
        round(max(0.20, head_cx - mouth_half_w), 4),
        round(max(eye_box[3] - 0.015, mouth_cy - mouth_half_h), 4),
        round(min(0.80, head_cx + mouth_half_w), 4),
        round(min(0.92, mouth_cy + mouth_half_h), 4),
    ]

    blush_cy = eye_box[3] + (mouth_box[1] - eye_box[3]) * 0.30
    blush_half_w = max(0.14, min(0.22, face_w * 0.43))
    blush_half_h = max(0.045, min(0.08, face_h * 0.115))
    blush_box = [
        round(max(0.10, head_cx - blush_half_w), 4),
        round(max(0.20, blush_cy - blush_half_h), 4),
        round(min(0.90, head_cx + blush_half_w), 4),
        round(min(0.88, blush_cy + blush_half_h), 4),
    ]

    return {
        "headCx": round(head_cx, 4),
        "headCy": round(head_cy, 4),
        "headRx": round(head_rx, 4),
        "headRy": round(head_ry, 4),
        "neckY": round(neck_y, 4),
        "eyeBox": eye_box,
        "mouthBox": mouth_box,
        "blushBox": blush_box,
    }


def auto_detect_acc_style(rgba_acc: Image.Image | None, auto_rig: dict) -> str:
    """
    Classify the accessory layer from its spatial footprint relative to the head rig
    so single-side hairpins/ribbons, hats, and glasses are NEVER sliced into
    3 unwelded cat-ear/ahoge sub-quads.
    """
    if not has_visible_pixels(rgba_acc):
        return "none"
    assert rgba_acc is not None
    w_img, h_img = rgba_acc.size
    x0, y0, x1, y1 = tight_bbox(rgba_acc, alpha_thresh=16, pad=0)
    nx0, ny0, nx1, ny1 = x0 / w_img, y0 / h_img, x1 / w_img, y1 / h_img
    nw = nx1 - nx0
    cx = (nx0 + nx1) * 0.5
    cy = (ny0 + ny1) * 0.5

    head_cx = float(auto_rig.get("headCx", 0.5))
    head_cy = float(auto_rig.get("headCy", 0.44))
    head_rx = float(auto_rig.get("headRx", 0.22))
    head_ry = float(auto_rig.get("headRy", 0.24))
    eye_box = auto_rig.get("eyeBox", [0.3, 0.42, 0.7, 0.56])
    eye_cy = (float(eye_box[1]) + float(eye_box[3])) * 0.5

    # Single-side or compact asymmetric accessory (hairpin, clip, side ribbon)
    if nx0 > head_cx - 0.04 or nx1 < head_cx + 0.04 or abs(cx - head_cx) > 0.08 or nw < head_rx * 1.25:
        return "hairpin"

    # Centered eyewear across the eye band
    if abs(cy - eye_cy) < head_ry * 0.32 and ny0 > head_cy - head_ry * 0.55:
        return "glasses"

    # Symmetric top-of-head accessory: distinguish separated left/right ears from a solid hat/beret
    crop_a = rgba_acc.crop((x0, y0, x1, y1)).getchannel("A")
    cw, ch = crop_a.size
    px = crop_a.load()
    xl = max(1, int(round(cw * 0.37)))
    xr = min(cw - 1, int(round(cw * 0.66)))

    def band_density(bx0: int, bx1: int) -> float:
        if bx1 <= bx0 or ch <= 0:
            return 0.0
        cnt = 0
        for yy in range(ch):
            for xx in range(bx0, bx1):
                if px[xx, yy] >= 24:
                    cnt += 1
        return cnt / float((bx1 - bx0) * ch)

    left_d = band_density(0, xl)
    mid_d = band_density(xl, xr)
    right_d = band_density(xr, cw)
    if left_d > 0.05 and right_d > 0.05 and mid_d < 0.55 * min(left_d, right_d):
        return "cat_ears_ahoge" if mid_d > 0.008 else "ears_only"
    return "hat_rigid"


def main():
    ap = argparse.ArgumentParser(
        description="Bake decomposed anime humanoid layers into ArtMeshes, dual-density PNGs, and .l2d.pak files."
    )
    ap.add_argument("--raw-dir", default="assets/raw")
    ap.add_argument("--name", default="mika", help="Character slug (ASCII, e.g. mika, sora)")
    ap.add_argument("--display-name", default=None, help="Display name shown on device UI")
    ap.add_argument("--out-dir", default=None, help="Output directory (default: assets/characters/<name>)")
    ap.add_argument("--rig", default=None, help="Optional JSON file overriding anchors/physics/accStyle")
    ap.add_argument("--chroma", default="auto", choices=["auto", "green", "magenta", "cyan"])
    ap.add_argument("--acc-style", default=None, choices=list(ACC_STYLE_MAP.keys()))
    ap.add_argument("--theme", default=None, choices=list(THEME_MAP.keys()))
    ap.add_argument("--physics", default=None, choices=list(PHYSICS_MAP.keys()))
    ap.add_argument("--ts-out", default=None, help="Optional TypeScript mesh output (used for built-in Mika)")
    ap.add_argument("--pak-out", default=None, help="Directory to write <name>-stopwatch.l2d.pak and <name>-tab5.l2d.pak")
    ap.add_argument("--pak-version", type=int, default=2, choices=[1, 2], help="Output .l2d.pak format version (default: 2)")
    args = ap.parse_args()

    slug = args.name.strip().lower()
    display_name = args.display_name or slug.replace("_", " ").replace("-", " ").title()
    raw_dir = Path(args.raw_dir)
    out_dir = Path(args.out_dir) if args.out_dir else Path("assets/characters") / slug
    pak_out_dir = Path(args.pak_out) if args.pak_out else out_dir
    out_1x = out_dir / "images"
    out_2x = out_dir / "images_2x"
    out_dual = out_dir / "images_dual"
    for d in (out_1x, out_2x, out_dual):
        d.mkdir(parents=True, exist_ok=True)

    # Load optional rig overrides (from --rig or <raw-dir>/rig_overrides.json or <out-dir>/rig_overrides.json)
    rig_overrides: dict = {}
    candidate_rigs = [Path(args.rig)] if args.rig else [
        raw_dir / f"{slug}_rig.json",
        raw_dir / "rig_overrides.json",
        out_dir / "rig_overrides.json",
    ]
    for rp in candidate_rigs:
        if rp.exists():
            rig_overrides = json.loads(rp.read_text())
            print(f"   Loaded rig overrides from {rp}")
            break

    def load_raw_opt(stem: str) -> Image.Image | None:
        for cand in (f"{slug}_{stem}", stem):
            for ext in (".png", ".jpg", ".jpeg", ".webp"):
                p = raw_dir / f"{cand}{ext}"
                if p.exists():
                    return Image.open(p).convert("RGB")
        return None

    def load_raw(stem: str) -> Image.Image:
        im = load_raw_opt(stem)
        if im is None:
            raise FileNotFoundError(f"Missing required raw layer: {raw_dir}/{slug}_{stem}.(png|jpg)")
        return im

    print(f"1. Loading decomposed raw layers for '{display_name}' ({slug}) from {raw_dir}...")
    raw_master = load_raw("master")
    raw_no_iris = load_raw_opt("eyes_no_iris")
    raw_happy = load_raw_opt("expr_happy")
    raw_blink = load_raw_opt("eyes_closed") or load_raw_opt("expr_blink")
    raw_shock = load_raw_opt("expr_shock")
    raw_smug = load_raw_opt("expr_smug")
    raw_eyebrows = load_raw_opt("eyebrows")
    raw_hair_back = load_raw_opt("hair_back")
    raw_body = load_raw("body")
    raw_head = load_raw("head_base")
    raw_sides = load_raw_opt("hair_sides")
    raw_hair_left = load_raw_opt("hair_left")
    raw_hair_right = load_raw_opt("hair_right")
    raw_front = load_raw("hair_front")
    raw_acc = load_raw_opt("accessory")
    W, H = raw_master.size
    # Auto-rigging indexes both the unkeyed face and its mask in master pixels.
    raw_head_resized = raw_head.resize((W, H), Image.Resampling.LANCZOS) if raw_head.size != (W, H) else raw_head

    def key_layer(im: Image.Image | None) -> Image.Image | None:
        if im is None:
            return None
        if im.size != (W, H):
            im = im.resize((W, H), Image.Resampling.LANCZOS)
        return chromakey_despill_adaptive(im, chroma=args.chroma)

    print(f"2. Adaptive border-connected chromakeying (chroma={args.chroma})...")
    rgba_hair_back = key_layer(raw_hair_back)
    rgba_body = key_layer(raw_body)
    rgba_head = key_layer(raw_head_resized)
    rgba_front = key_layer(raw_front)
    rgba_acc = key_layer(raw_acc)
    rgba_eyebrows = key_layer(raw_eyebrows)

    rgba_sides_raw = None
    if raw_hair_left is not None and raw_hair_right is not None:
        rgba_hair_left_full = key_layer(raw_hair_left)
        rgba_hair_right_full = key_layer(raw_hair_right)
    elif raw_sides is not None:
        rgba_sides_raw = key_layer(raw_sides)
        rgba_hair_left_full = None
        rgba_hair_right_full = None
    else:
        rgba_hair_left_full = None
        rgba_hair_right_full = None

    # Build foreground hair/accessory exclusion mask so bangs & side locks never leak into eyes/expressions
    hair_mask = build_hair_exclusion_mask(
        (W, H), [rgba_front, rgba_sides_raw, rgba_hair_left_full, rgba_hair_right_full, rgba_acc], dilate=5
    )

    # Auto-detect face boxes & rig anchors, preserving exact Mika defaults when baking Mika without overrides
    if slug == "mika" and not rig_overrides:
        STAGE_REF = 352.0
        auto_rig = {
            "headCx": 0.50,
            "headCy": 0.46,
            "headRx": 0.22,
            "headRy": 0.25,
            "neckY": 0.70,
            "eyeBox": [106 / STAGE_REF, 146 / STAGE_REF, (106 + 140) / STAGE_REF, (146 + 54) / STAGE_REF],
            "mouthBox": [148 / STAGE_REF, 200 / STAGE_REF, (148 + 56) / STAGE_REF, (200 + 40) / STAGE_REF],
            "blushBox": [112 / STAGE_REF, 176 / STAGE_REF, (112 + 128) / STAGE_REF, (176 + 44) / STAGE_REF],
            "accStyle": "cat_ears_ahoge",
        }
    else:
        auto_rig = auto_estimate_face_boxes(rgba_head, rgba_body, raw_master, raw_head_resized, hair_mask=hair_mask)
        auto_rig["accStyle"] = auto_detect_acc_style(rgba_acc, auto_rig)

    cfg = {**auto_rig, **rig_overrides}
    if args.acc_style is not None:
        cfg["accStyle"] = args.acc_style
    if args.theme is not None:
        cfg["defaultTheme"] = args.theme
    if args.physics is not None:
        cfg["defaultPhysics"] = args.physics

    # Connected-component split of hair_sides relative to the actual headCx (never blind W // 2 slicing!)
    if rgba_sides_raw is not None:
        rgba_hair_left_full, rgba_hair_right_full = split_hair_sides_by_cc(
            rgba_sides_raw, head_cx=float(cfg["headCx"])
        )

    eye_box = tuple(float(x) for x in cfg["eyeBox"])
    mouth_box = tuple(float(x) for x in cfg["mouthBox"])
    blush_box = tuple(float(x) for x in cfg["blushBox"])

    eye_mode_label = "semantic (`eyes_no_iris`)" if raw_no_iris is not None else "fallback anatomy heuristic"
    print(f"3. Extracting eyes ({eye_mode_label}), mouths, blush & expressions...")
    eye_sclera, eye_iris, eye_lash, eye_metrics = make_sclera_iris_lash(
        raw_master,
        raw_head_resized,
        eye_box,
        hair_mask=hair_mask,
        return_metrics=True,
        no_iris_img=raw_no_iris,
    )

    # For auto-detected eye boxes, re-center vertically onto the measured iris center if off-center!
    if "eyeBox" not in rig_overrides and slug != "mika":
        avg_cy_local = sum(e["cy"] for e in eye_metrics["eyes"]) / max(1, len(eye_metrics["eyes"]))
        if abs(avg_cy_local - 0.53) > 0.05:
            true_cy = eye_metrics["irisCenterY"]
            half_h = (eye_box[3] - eye_box[1]) * 0.5
            eye_box = (
                eye_box[0],
                round(max(0.14, true_cy - half_h * 1.06), 4),
                eye_box[2],
                round(min(0.84, true_cy + half_h * 0.94), 4),
            )
            cfg["eyeBox"] = list(eye_box)
            eye_sclera, eye_iris, eye_lash, eye_metrics = make_sclera_iris_lash(
                raw_master,
                raw_head_resized,
                eye_box,
                hair_mask=hair_mask,
                return_metrics=True,
                no_iris_img=raw_no_iris,
            )

    line_rgb = sample_lineart_color(eye_lash)
    if raw_eyebrows is not None and raw_eyebrows.width < W and not has_visible_pixels(rgba_eyebrows):
        rgba_eyebrows = recover_thin_brows(raw_eyebrows, (W, H), line_rgb)

    if raw_happy is not None:
        raw_happy_r = raw_happy.resize((W, H), Image.Resampling.LANCZOS) if raw_happy.size != (W, H) else raw_happy
        eyes_happy = clean_eye_expression_layer(
            extract_diff_layer(
                raw_happy_r,
                raw_head_resized,
                eye_box,
                threshold_lo=16.0,
                threshold_hi=45.0,
                exclude_mask=hair_mask,
                skin_filter=True,
            ),
            eye_metrics=eye_metrics,
        )
        mouth_happy = extract_diff_layer(
            raw_happy_r, raw_head_resized, mouth_box, threshold_lo=14.0, threshold_hi=38.0, exclude_mask=hair_mask
        )
    else:
        # Procedural happy '^_^' eyes & smiling mouth matching sampled lineart color
        eyes_happy = draw_blink_eyes((128, 64), line_rgb=line_rgb, eye_metrics=eye_metrics).transpose(
            Image.Transpose.FLIP_TOP_BOTTOM
        )
        mouth_happy = draw_mouth_shy((64, 64), line_rgb=line_rgb)

    if raw_blink is not None:
        raw_blink_r = raw_blink.resize((W, H), Image.Resampling.LANCZOS) if raw_blink.size != (W, H) else raw_blink
        eyes_blink = clean_eye_expression_layer(
            extract_diff_layer(
                raw_blink_r,
                raw_head_resized,
                eye_box,
                threshold_lo=16.0,
                threshold_hi=45.0,
                exclude_mask=hair_mask,
                skin_filter=True,
            ),
            eye_metrics=eye_metrics,
        )
    else:
        eyes_blink = draw_blink_eyes((128, 64), line_rgb=line_rgb, eye_metrics=eye_metrics)

    mouth_calm = extract_diff_layer(
        raw_master, raw_head_resized, mouth_box, threshold_lo=14.0, threshold_hi=36.0, exclude_mask=hair_mask
    )

    eyes_shock = None
    mouth_shock = None
    if raw_shock is not None:
        raw_shock_r = raw_shock.resize((W, H), Image.Resampling.LANCZOS) if raw_shock.size != (W, H) else raw_shock
        eyes_shock = clean_eye_expression_layer(
            extract_diff_layer(
                raw_shock_r,
                raw_head_resized,
                eye_box,
                threshold_lo=12.0,
                threshold_hi=34.0,
                exclude_mask=hair_mask,
                skin_filter=True,
            ),
            eye_metrics=eye_metrics,
            keep_open_eye=True,
        )
        m_shk = extract_diff_layer(
            raw_shock_r, raw_head_resized, mouth_box, threshold_lo=14.0, threshold_hi=38.0, exclude_mask=hair_mask
        )
        if has_visible_pixels(m_shk, alpha_thresh=16, min_pixels=18):
            mouth_shock = m_shk

    eyes_smug = None
    mouth_playful = None
    if raw_smug is not None:
        raw_smug_r = raw_smug.resize((W, H), Image.Resampling.LANCZOS) if raw_smug.size != (W, H) else raw_smug
        eyes_smug = clean_eye_expression_layer(
            extract_diff_layer(
                raw_smug_r,
                raw_head_resized,
                eye_box,
                threshold_lo=13.0,
                threshold_hi=36.0,
                exclude_mask=hair_mask,
                skin_filter=True,
            ),
            eye_metrics=eye_metrics,
            keep_open_eye=True,
        )
        m_ply = extract_diff_layer(
            raw_smug_r, raw_head_resized, mouth_box, threshold_lo=14.0, threshold_hi=38.0, exclude_mask=hair_mask
        )
        if has_visible_pixels(m_ply, alpha_thresh=16, min_pixels=18):
            mouth_playful = m_ply

    mouth_surprised = mouth_shock if mouth_shock is not None else draw_mouth_surprised((64, 64), line_rgb=line_rgb)
    mouth_shy = draw_mouth_shy((64, 64), line_rgb=line_rgb)
    blush = draw_blush((64, 32))
    p_heart = draw_particle_heart((32, 32))
    p_star = draw_particle_star((32, 32))

    def crop_structural(im: Image.Image | None) -> tuple[Image.Image | None, tuple[float, float, float, float]]:
        if not has_visible_pixels(im):
            return None, (0.0, 0.0, 0.0, 0.0)
        x0, y0, x1, y1 = tight_bbox(im, alpha_thresh=8, pad=8)
        cropped = im.crop((x0, y0, x1, y1))
        return cropped, (x0 / W, y0 / H, x1 / W, y1 / H)

    print("4. Tight-cropping structural layers & building pruned 2D ArtMeshes...")
    c_hair_back, box_hair_back = crop_structural(rgba_hair_back)
    c_body, box_body = crop_structural(rgba_body)
    c_head, box_head = crop_structural(rgba_head)
    c_hair_left, box_hair_left = crop_structural(rgba_hair_left_full)
    c_hair_right, box_hair_right = crop_structural(rgba_hair_right_full)
    c_hair_front, box_hair_front = crop_structural(rgba_front)
    c_acc, box_acc = crop_structural(rgba_acc)
    c_eyebrows, box_eyebrows = crop_structural(rgba_eyebrows)

    # Foreground occlusion mask for back-hair overdraw pruning
    fg_occ = Image.new("L", (W, H), 0)
    ha = rgba_head.getchannel("A").load()
    ba = rgba_body.getchannel("A").load()
    hfa = rgba_front.getchannel("A").load()
    fa = fg_occ.load()
    for y in range(H):
        for x in range(W):
            if ha[x, y] >= 240 or ba[x, y] >= 240 or hfa[x, y] >= 240:
                fa[x, y] = 255
    # Safety erosion (~4.2% of stage width) keeps the hollowed `hairBack` core
    # completely behind headBase/body even at max ±21° head yaw/pitch & hair swing.
    k = max(5, int(round(W * 0.042 / 2)) | 1)
    fg_occ = fg_occ.filter(ImageFilter.MinFilter(k)).filter(ImageFilter.MinFilter(k))

    acc_style_str = str(cfg.get("accStyle", "none"))
    acc_style_code = ACC_STYLE_MAP.get(acc_style_str, 0)
    acc_split_l = float(cfg.get("accSplitL", 0.37))
    acc_split_r = float(cfg.get("accSplitR", 0.66))

    # Assemble rig parameters before building per-layer v2 LayerDesc entries
    eye_center_y = float(cfg.get("eyeCenterY", eye_metrics.get("eyeCenterY", (eye_box[1] + eye_box[3]) * 0.5)))
    iris_center_y = float(cfg.get("irisCenterY", eye_metrics.get("irisCenterY", eye_center_y - 0.003)))
    mouth_center_y = float(cfg.get("mouthCenterY", (mouth_box[1] + mouth_box[3]) * 0.5))
    acc_ear_seam_y = float(cfg.get("accEarSeamY", box_acc[3] if c_acc is not None else 0.36))
    acc_ahoge_seam_y = float(cfg.get("accAhogeSeamY", (box_acc[1] + box_acc[3]) * 0.45 if c_acc is not None else 0.15))
    if slug == "mika" and not rig_overrides:
        eye_center_y, iris_center_y, mouth_center_y = 0.498, 0.495, 0.625
        acc_ear_seam_y, acc_ahoge_seam_y = 0.36, 0.15

    hair_back_sway = float(cfg.get("hairBackSway", 1.0 if c_hair_back is not None else 0.0))
    hair_side_sway = float(cfg.get("hairSideSway", 1.0 if (c_hair_left is not None or c_hair_right is not None) else 0.0))
    bangs_sway = float(cfg.get("bangsSway", 1.0))
    default_theme_code = THEME_MAP.get(str(cfg.get("defaultTheme", "midnight")), 0)
    default_phys_code = PHYSICS_MAP.get(str(cfg.get("defaultPhysics", "balanced")), 1)
    eye_span_x = float(cfg.get("eyeSpanX", eye_metrics.get("eyeSpanX", 1.0)))
    eye_span_y = float(cfg.get("eyeSpanY", eye_metrics.get("eyeSpanY", 1.0)))
    body_pivot_y = float(cfg.get("bodyPivotY", 1.0))
    rest_yaw = float(cfg.get("restYaw", 0.0))
    rest_roll = float(cfg.get("restRoll", 0.0))
    default_acc_dz_map = {
        "none": 0.0,
        "cat_ears_ahoge": -0.04,
        "ears_only": -0.04,
        "hat_rigid": 0.02,
        "glasses": 0.055,
        "hairpin": 0.065,
    }
    acc_dz = float(cfg.get("accDz", default_acc_dz_map.get(acc_style_str, 0.0)))

    hb_xs, hb_ys = (
        compute_adaptive_hair_back_splits(box_hair_back, fg_occ)
        if c_hair_back is not None
        else ([0.0, 0.34, 0.66, 1.0], [0.0, 0.16, 0.45, 0.77, 1.0])
    )

    def adaptive_sz(
        im: Image.Image | None,
        budget: int,
        fallback: tuple[int, int],
        max_dim: int = 128,
    ) -> tuple[int, int]:
        if im is None:
            return fallback
        return choose_adaptive_tex_size(im.size[0], im.size[1], budget, max_dim=max_dim)

    # Connected-component accessory decomposition (v2): splits multi-piece ears/ahoge/hairpins
    # into independent per-piece layers while keeping single hairpins/ribbons welded!
    explicit_acc_override = args.acc_style if args.acc_style is not None else rig_overrides.get("accStyle")
    acc_components = (
        split_accessory_components(rgba_acc, cfg, explicit_acc_override, bangs_sway)
        if args.pak_version == 2
        else []
    )
    if args.pak_version == 2 and len(acc_components) == 0 and c_acc is not None and acc_style_code != 0:
        acc_components = split_accessory_components(rgba_acc, cfg, acc_style_str, bangs_sway)

    def build_acc_mesh(im: Image.Image) -> dict:
        if acc_style_code in (1, 2):
            ranges = [(0.0, acc_split_l), (acc_split_l, acc_split_r), (acc_split_r, 1.0)]
            return build_split_subquads_mesh(im, box_acc, ranges, alpha_thresh=16, pad=3)
        if acc_style_code == 5:
            return build_occluded_pruned_grid_mesh(im, box_acc, 2, 2, None, pad_frac=0.035)
        return build_occluded_pruned_grid_mesh(im, box_acc, 2, 1, None, pad_frac=0.035)

    # Core 11 structural layers (slots 0..10) with explicit v2 LayerDesc + adaptive texture aspect ratios!
    # All character layers use Alpha-sorted PSM_T8 (5): 1 B/px + 256-entry 8-bit ABGR CLUT.
    core_specs = [
        (
            0,
            "hairBack",
            f"{slug}_hair_back.png",
            c_hair_back,
            adaptive_sz(c_hair_back, 65536, (256, 256), max_dim=256),
            5,
            lambda im: build_occluded_pruned_grid_mesh(
                im,
                box_hair_back,
                3,
                4,
                fg_occ,
                pad_frac=0.03,
                x_splits=hb_xs,
                y_splits=hb_ys,
            ),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_PENDULUM_CHAIN,
                "springGroup": SPRING_BACK,
                "opacityParam": OPACITY_NONE,
                "flags": LAYER_FLAG_STEP_THROTTLE,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": float(cfg.get("hairBackDz", -0.38)),
                "rootY": float(cfg.get("hairRootY", 0.14)),
                "param0": hair_back_sway,
                "param1": 0.0,
                "param2": -0.88,
                "param3": 0.0,
            },
        ),
        (
            1,
            "body",
            f"{slug}_body.png",
            c_body,
            adaptive_sz(c_body, 65536, (256, 256), max_dim=256),
            5,
            lambda im: build_occluded_pruned_grid_mesh(im, box_body, 1, 2, None, pad_frac=0.035),
            {
                "parent": PARENT_BODY,
                "deformMode": DEFORM_BODY_TORSO,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": LAYER_FLAG_STEP_THROTTLE,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": 0.0,
                "rootY": body_pivot_y,
                "param0": 0.0,
                "param1": 0.0,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            2,
            "headBase",
            f"{slug}_head_base.png",
            c_head,
            adaptive_sz(c_head, 16384, (128, 128)),
            5,
            lambda im: build_occluded_pruned_grid_mesh(im, box_head, 2, 2, None, pad_frac=0.035),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_CHEEK_PUFF,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": 0.0,
                "rootY": 0.0,
                "param0": eye_center_y + 0.01,
                "param1": mouth_center_y + 0.10,
                "param2": rest_yaw,
                "param3": rest_roll,
            },
        ),
        (
            3,
            "blush",
            f"{slug}_blush.png",
            blush,
            (64, 32),
            5,
            lambda im: build_split_subquads_mesh(im, blush_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=14, pad=2),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_RIGID,
                "springGroup": 0,
                "opacityParam": OPACITY_BLUSH,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": 0.0,
                "rootY": 0.0,
                "param0": 0.0,
                "param1": 0.0,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            4,
            "eyeSclera",
            f"{slug}_eye_sclera.png",
            eye_sclera,
            (128, 64),
            5,
            lambda im: build_split_subquads_mesh(im, eye_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=16, pad=2),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_EYE_SCLERA,
                "springGroup": EYE_SIDE_BOTH,
                "opacityParam": OPACITY_HIDE_EYES_CLOSED,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": 0.0,
                "rootY": eye_center_y,
                "param0": eye_span_x,
                "param1": eye_span_y,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            5,
            "eyeIris",
            f"{slug}_eye_iris.png",
            eye_iris,
            (128, 64),
            5,
            lambda im: build_split_subquads_mesh(im, eye_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=16, pad=2),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_EYE_IRIS,
                "springGroup": EYE_SIDE_BOTH,
                "opacityParam": OPACITY_HIDE_EYES_CLOSED,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": 0.0,
                "rootY": iris_center_y,
                "param0": eye_span_x,
                "param1": eye_span_y,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            6,
            "eyeLash",
            f"{slug}_eye_lash.png",
            eye_lash,
            (128, 64),
            5,
            lambda im: build_split_subquads_mesh(
                im,
                eye_box,
                [(0.0, 0.45), (0.55, 1.0)],
                mask_images=[m for m in (eye_lash, eyes_happy, eyes_blink, eyes_shock, eyes_smug) if m is not None],
                alpha_thresh=24,
                pad=2,
                sub_cols=2,
            ),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_EYE_LASH,
                "springGroup": EYE_SIDE_BOTH,
                "opacityParam": OPACITY_NONE,
                "flags": LAYER_FLAG_WINK_OVERLAY,
                "altTex": [12, 13, 255, 255],
                "crownDz": 0.015,
                "tipDz": 0.015,
                "rootY": eye_center_y,
                "param0": eye_span_x,
                "param1": eye_span_y,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            7,
            "mouth",
            f"{slug}_mouth_calm.png",
            mouth_calm,
            (64, 64),
            5,
            lambda im: build_split_subquads_mesh(
                im,
                mouth_box,
                [(0.0, 1.0)],
                mask_images=[m for m in (mouth_calm, mouth_happy, mouth_surprised, mouth_shy, mouth_playful) if m is not None],
                alpha_thresh=20,
                pad=2,
                sub_cols=2,
            ),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_MOUTH,
                "springGroup": 0,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [14, 15, 16, 255],
                "crownDz": 0.025,
                "tipDz": 0.025,
                "rootY": mouth_center_y,
                "param0": 0.013,
                "param1": 0.0,
                "param2": 0.0,
                "param3": 0.0,
            },
        ),
        (
            8,
            "hairLeft",
            f"{slug}_hair_left.png",
            c_hair_left,
            adaptive_sz(c_hair_left, 8192, (64, 128)),
            5,
            lambda im: build_silhouette_strip_mesh(im, box_hair_left, 1, 2, pad_frac=0.04),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_PENDULUM_CHAIN,
                "springGroup": SPRING_LEFT,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": float(cfg.get("hairSideDz", 0.035)),
                "rootY": float(cfg.get("hairRootY", 0.14)),
                "param0": hair_side_sway,
                "param1": -1.0,
                "param2": 0.60,
                "param3": 0.0,
            },
        ),
        (
            9,
            "hairRight",
            f"{slug}_hair_right.png",
            c_hair_right,
            adaptive_sz(c_hair_right, 8192, (64, 128)),
            5,
            lambda im: build_silhouette_strip_mesh(im, box_hair_right, 1, 2, pad_frac=0.04),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_PENDULUM_CHAIN,
                "springGroup": SPRING_RIGHT,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": float(cfg.get("hairSideDz", 0.035)),
                "rootY": float(cfg.get("hairRootY", 0.14)),
                "param0": hair_side_sway,
                "param1": 1.0,
                "param2": 0.60,
                "param3": 0.0,
            },
        ),
        (
            10,
            "hairFront",
            f"{slug}_hair_front.png",
            c_hair_front,
            adaptive_sz(c_hair_front, 16384, (128, 128)),
            5,
            lambda im: build_occluded_pruned_grid_mesh(im, box_hair_front, 2, 1, None, pad_frac=0.03),
            {
                "parent": PARENT_HEAD_CAGE,
                "deformMode": DEFORM_PENDULUM_CHAIN,
                "springGroup": SPRING_BANGS,
                "opacityParam": OPACITY_NONE,
                "flags": 0,
                "altTex": [255, 255, 255, 255],
                "crownDz": 0.0,
                "tipDz": float(cfg.get("hairFrontDz", 0.075)),
                "rootY": float(cfg.get("hairRootY", 0.14)),
                "param0": bangs_sway,
                "param1": 0.0,
                "param2": 0.46,
                "param3": 0.0,
            },
        ),
    ]

    # Dynamically allocate optional v2 extra texture slots from [17..23] (zero slot collisions!)
    next_extra_slot = 17

    def alloc_extra_slot() -> int:
        nonlocal next_extra_slot
        if next_extra_slot >= L2D_MAX_TEX_SLOTS:
            return 255
        s = next_extra_slot
        next_extra_slot += 1
        return s

    # Append optional independent eyebrow layer (`DEFORM_EYEBROW`, drawn above bangs!)
    mesh_specs = list(core_specs)
    if args.pak_version == 2 and c_eyebrows is not None:
        brow_slot = alloc_extra_slot()
        if brow_slot < L2D_MAX_TEX_SLOTS:
            brow_cy = (box_eyebrows[1] + box_eyebrows[3]) * 0.5
            mesh_specs.append(
                (
                    brow_slot,
                    "eyebrows",
                    f"{slug}_eyebrows.png",
                    c_eyebrows,
                    (128, 32),
                    5,
                    lambda im, bx=box_eyebrows: build_split_subquads_mesh(
                        im, bx, [(0.0, 0.48), (0.52, 1.0)], alpha_thresh=16, pad=2
                    ),
                    {
                        "parent": PARENT_HEAD_CAGE,
                        "deformMode": DEFORM_EYEBROW,
                        "springGroup": EYE_SIDE_BOTH,
                        "opacityParam": OPACITY_NONE,
                        "flags": 0,
                        "altTex": [255, 255, 255, 255],
                        "crownDz": 0.028,
                        "tipDz": 0.028,
                        "rootY": brow_cy,
                        "param0": float(cfg.get("browLiftScale", 0.024)),
                        "param1": float(cfg.get("browAngleScale", 0.014)),
                        "param2": 0.0,
                        "param3": 0.0,
                    },
                )
            )

    # Append accessory layers:
    #   - v2: one independent welded layer per connected component (slot 11 + dynamic extra slots)
    #   - v1: single slot 11
    if args.pak_version == 2 and len(acc_components) > 0:
        per_comp_budget = 8192 if len(acc_components) == 1 else 4096
        for idx, comp in enumerate(acc_components):
            c_im, c_box = crop_structural(comp["image"])
            if c_im is None:
                continue
            t_slot = 11 if idx == 0 else alloc_extra_slot()
            if t_slot >= L2D_MAX_TEX_SLOTS:
                continue
            key = comp["key"]
            fname = f"{slug}_accessory.png" if len(acc_components) == 1 else f"{slug}_{key}.png"
            g_cols, g_rows = comp["grid"]
            is_large_acc = max(c_im.size[0], c_im.size[1]) >= 400
            comp_budget = 32768 if (len(acc_components) == 1 and is_large_acc) else per_comp_budget
            sz = adaptive_sz(c_im, comp_budget, (64, 64), max_dim=256 if is_large_acc else 128)
            mesh_specs.append(
                (
                    t_slot,
                    key,
                    fname,
                    c_im,
                    sz,
                    5,
                    lambda im, bx=c_box, gc=g_cols, gr=g_rows: build_occluded_pruned_grid_mesh(
                        im, bx, gc, gr, None, pad_frac=0.035
                    ),
                    comp["desc"],
                )
            )
    else:
        mesh_specs.append(
            (
                11,
                "accessory",
                f"{slug}_accessory.png",
                c_acc if acc_style_code != 0 else None,
                adaptive_sz(c_acc, 8192, (128, 64)),
                5,
                build_acc_mesh,
                {
                    "parent": PARENT_HEAD_CAGE,
                    "deformMode": DEFORM_RIGID,
                    "springGroup": 0,
                    "opacityParam": OPACITY_NONE,
                    "flags": 0,
                    "altTex": [255, 255, 255, 255],
                    "crownDz": acc_dz,
                    "tipDz": acc_dz,
                    "rootY": 0.0,
                    "param0": 0.0,
                    "param1": 0.0,
                    "param2": 0.004 * bangs_sway if acc_style_code == 5 else 0.0,
                    "param3": 0.0,
                },
            )
        )

    extra_textures = [
        (12, f"{slug}_eyes_happy.png", eyes_happy, (128, 64), 5),
        (13, f"{slug}_eyes_blink.png", eyes_blink, (128, 64), 5),
        (14, f"{slug}_mouth_happy.png", mouth_happy, (64, 64), 5),
        (15, f"{slug}_mouth_surprised.png", mouth_surprised, (64, 64), 5),
        (16, f"{slug}_mouth_shy.png", mouth_shy, (64, 64), 5),
    ]
    if args.pak_version == 2:
        # Wire optional exaggerated shock/smug eye & mouth swaps into eyeLash/mouth altTex
        if eyes_shock is not None and has_visible_pixels(eyes_shock, alpha_thresh=16, min_pixels=18):
            shk_slot = alloc_extra_slot()
            if shk_slot < L2D_MAX_TEX_SLOTS:
                extra_textures.append((shk_slot, f"{slug}_eyes_shock.png", eyes_shock, (128, 64), 5))
                mesh_specs[6][7]["altTex"][2] = shk_slot
        if eyes_smug is not None and has_visible_pixels(eyes_smug, alpha_thresh=16, min_pixels=18):
            smg_slot = alloc_extra_slot()
            if smg_slot < L2D_MAX_TEX_SLOTS:
                extra_textures.append((smg_slot, f"{slug}_eyes_smug.png", eyes_smug, (128, 64), 5))
                mesh_specs[6][7]["altTex"][3] = smg_slot
        if mouth_playful is not None and has_visible_pixels(mouth_playful, alpha_thresh=16, min_pixels=18):
            ply_slot = alloc_extra_slot()
            if ply_slot < L2D_MAX_TEX_SLOTS:
                extra_textures.append((ply_slot, f"{slug}_mouth_playful.png", mouth_playful, (64, 64), 5))
                mesh_specs[7][7]["altTex"][3] = ply_slot
    particle_textures = [
        ("particle_heart.png", p_heart, (32, 32), 5),
        ("particle_star.png", p_star, (32, 32), 5),
    ]

    images_manifest: dict[str, dict] = {}
    meshes: dict[str, dict] = {}
    v2_layers: list[dict] = []
    pak_tex_1x: list[tuple[int, int, Image.Image]] = []
    pak_tex_2x: list[tuple[int, int, Image.Image]] = []
    total_psram_1x = 0
    total_tris = 0
    total_verts = 0
    total_area_frac = 0.0
    layer_mask = 0
    expr_mask = 0

    for layer_idx, (tex_slot, key, fname, im, sz, psm, builder, desc) in enumerate(mesh_specs):
        if im is None:
            empty_mesh = {
                "texture": "",
                "texSlot": 255,
                "box": [0.0, 0.0, 0.0, 0.0],
                "verts": [],
                "indices": [],
                "cellsKept": 0,
                "cellsTotal": 0,
                "screenAreaFrac": 0.0,
            }
            meshes[key] = empty_mesh
            if args.pak_version == 1:
                v2_layers.append({"key": key, "mesh": empty_mesh, "desc": desc})
            print(f"   {key:12s}: (absent / optional layer omitted)")
            continue
        save_dual(im, sz, out_1x, out_2x, out_dual, fname)
        im_1x = im.resize(sz, Image.Resampling.LANCZOS)
        w2, h2 = min(512, sz[0] * 2), min(512, sz[1] * 2)
        im_2x = im.resize((w2, h2), Image.Resampling.LANCZOS)
        pak_tex_1x.append((tex_slot, psm, im_1x))
        pak_tex_2x.append((tex_slot, psm, im_2x))

        images_manifest[f"images/{fname}"] = {"psm": psm, "linear": False}
        total_psram_1x += (1024 + sz[0] * sz[1]) if psm == 5 else sz[0] * sz[1] * (4 if psm == 3 else 2)
        mesh = builder(im)
        mesh["texture"] = fname
        mesh["texSlot"] = tex_slot
        meshes[key] = mesh
        v2_layers.append({"key": key, "mesh": mesh, "desc": desc})
        if layer_idx < 16:
            layer_mask |= 1 << layer_idx
        total_tris += len(mesh["indices"]) // 3
        total_verts += len(mesh["verts"])
        total_area_frac += mesh["screenAreaFrac"]
        extra_note = ""
        if mesh.get("fullIndices"):
            extra_note = f" (full={len(mesh['fullIndices'])//3} tris)"
        print(
            f"   {key:12s}: crop={im.size[0]:3d}x{im.size[1]:3d} -> tex={sz[0]:3d}x{sz[1]:3d} "
            f"(psm={psm}, mode={desc['deformMode']}, dz={desc['crownDz']:+.2f}->{desc['tipDz']:+.2f}) "
            f"| verts={len(mesh['verts']):2d} tris={len(mesh['indices'])//3:2d}{extra_note} "
            f"| area={mesh['screenAreaFrac']*100:4.1f}%"
        )

    for tex_slot, fname, im, sz, psm in extra_textures:
        save_dual(im, sz, out_1x, out_2x, out_dual, fname)
        im_1x = im.resize(sz, Image.Resampling.LANCZOS)
        w2, h2 = min(512, sz[0] * 2), min(512, sz[1] * 2)
        im_2x = im.resize((w2, h2), Image.Resampling.LANCZOS)
        pak_tex_1x.append((tex_slot, psm, im_1x))
        pak_tex_2x.append((tex_slot, psm, im_2x))
        expr_mask |= 1 << (tex_slot - 12)
        images_manifest[f"images/{fname}"] = {"psm": psm, "linear": False}
        total_psram_1x += (1024 + sz[0] * sz[1]) if psm == 5 else sz[0] * sz[1] * (4 if psm == 3 else 2)

    for fname, im, sz, psm in particle_textures:
        save_dual(im, sz, out_1x, out_2x, out_dual, fname)
        images_manifest[f"images/{fname}"] = {"psm": psm, "linear": False}

    images_json_path = out_dir / "images.json"
    if images_json_path.exists():
        try:
            prev_manifest = json.loads(images_json_path.read_text())
            for k, v in prev_manifest.items():
                if k.startswith("images/bg_") and k not in images_manifest:
                    images_manifest[k] = v
        except Exception:
            pass
    images_json_path.write_text(json.dumps(images_manifest, indent=2) + "\n")

    rig_floats = [
        float(cfg["headCx"]),
        float(cfg["headCy"]),
        float(cfg["headRx"]),
        float(cfg["headRy"]),
        float(cfg["neckY"]),
        eye_center_y,
        iris_center_y,
        mouth_center_y,
        acc_split_l,
        acc_split_r,
        acc_ear_seam_y,
        acc_ahoge_seam_y,
        float(acc_style_code),
        hair_back_sway,
        hair_side_sway,
        bangs_sway,
        float(default_theme_code),
        float(default_phys_code),
        eye_span_x,
        eye_span_y,
        float(layer_mask),
        float(expr_mask),
        acc_dz,
        body_pivot_y,
    ]

    # Write self-contained `.l2d.pak` (v2 default, v1 optional) for StopWatch (@1x) and Tab5 (@2x)
    pak_sw = pak_out_dir / f"{slug}-stopwatch.l2d.pak"
    pak_t5 = pak_out_dir / f"{slug}-tab5.l2d.pak"
    if args.pak_version == 2:
        sz_sw = write_l2d_pak_v2(pak_sw, slug, display_name, False, rig_floats, v2_layers, pak_tex_1x)
        sz_t5 = write_l2d_pak_v2(pak_t5, slug, display_name, True, rig_floats, v2_layers, pak_tex_2x)
    else:
        sz_sw = write_l2d_pak(pak_sw, slug, display_name, False, rig_floats, meshes, pak_tex_1x)
        sz_t5 = write_l2d_pak(pak_t5, slug, display_name, True, rig_floats, meshes, pak_tex_2x)

    # Save complete character.json metadata for Agent QA & tooling
    char_meta = {
        "id": slug,
        "name": display_name,
        "pakVersion": args.pak_version,
        "layerCount": len(v2_layers),
        "rig": {
            "headCx": rig_floats[0],
            "headCy": rig_floats[1],
            "headRx": rig_floats[2],
            "headRy": rig_floats[3],
            "neckY": rig_floats[4],
            "bodyPivotY": body_pivot_y,
            "restYaw": rest_yaw,
            "restRoll": rest_roll,
            "eyeCenterY": eye_center_y,
            "irisCenterY": iris_center_y,
            "mouthCenterY": mouth_center_y,
            "accStyle": acc_style_str,
            "accDz": acc_dz,
            "accSplitL": acc_split_l,
            "accSplitR": acc_split_r,
            "eyeSpanX": eye_span_x,
            "eyeSpanY": eye_span_y,
            "hairBackSway": hair_back_sway,
            "hairSideSway": hair_side_sway,
            "bangsSway": bangs_sway,
            "eyeBox": list(eye_box),
            "mouthBox": list(mouth_box),
            "blushBox": list(blush_box),
        },
        "layers": [
            {
                "id": idx,
                "key": item["key"],
                "texSlot": item["mesh"]["texSlot"],
                "verts": len(item["mesh"]["verts"]),
                "tris": len(item["mesh"]["indices"]) // 3,
                "desc": item["desc"],
            }
            for idx, item in enumerate(v2_layers)
        ],
        "metrics": {
            "vertices": total_verts,
            "triangles": total_tris,
            "activeAreaPct": round(total_area_frac * 100.0, 1),
            "psramBytes1x": total_psram_1x,
            "pakBytesStopwatch": sz_sw,
            "pakBytesTab5": sz_t5,
            "lineartRgb": list(line_rgb),
        },
        "paks": {
            "stopwatch": str(pak_sw),
            "tab5": str(pak_t5),
        },
    }
    (out_dir / "character.json").write_text(json.dumps(char_meta, indent=2) + "\n")

    # Optional TypeScript mesh definitions (used for built-in default Mika)
    if args.ts_out:
        ts_path = Path(args.ts_out)
        ts_path.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            f"// GENERATED by tools/bake-live2d-mesh.py — pruned 2D Live2D ArtMeshes for {display_name}.",
            "// Each vertex stores [nx, ny, u, v, gx, gy]:",
            "//   (nx, ny): rest position in normalized [0..1] stage coordinates",
            "//   (u, v):   tight-cropped texture UV in [0..1]",
            "//   (gx, gy): local part grid coordinates in [0..1] for deformer weighting",
            "",
            "export type MikaMeshKey =",
            "  | " + "\n  | ".join(f'"{k}"' for k in meshes.keys()) + ";",
            "",
            "export interface ArtMeshSpec {",
            "  readonly key: MikaMeshKey;",
            "  readonly texture: string;",
            "  readonly box: readonly [number, number, number, number];",
            "  readonly vertexCount: number;",
            "  readonly indexCount: number;",
            "  /** Packed 6 floats per vertex: [nx, ny, u, v, gx, gy] */",
            "  readonly restVerts: readonly number[];",
            "  readonly indices: readonly number[];",
            "  readonly fullIndices?: readonly number[];",
            "}",
            "",
            "export const MIKA_MESH_ORDER: readonly MikaMeshKey[] = [",
            "  " + ", ".join(f'"{k}"' for k in meshes.keys()) + ",",
            "];",
            "",
            "export const MIKA_ART_MESHES: Record<MikaMeshKey, ArtMeshSpec> = {",
        ]
        for k, m in meshes.items():
            flat_verts: list[float] = []
            for v in m["verts"]:
                flat_verts.extend(v)
            lines.append(f"  {k}: {{")
            lines.append(f'    key: "{k}",')
            lines.append(f'    texture: "{m["texture"]}",')
            lines.append(f"    box: [{', '.join(str(x) for x in m['box'])}],")
            lines.append(f"    vertexCount: {len(m['verts'])},")
            lines.append(f"    indexCount: {len(m['indices'])},")
            lines.append(f"    restVerts: [{', '.join(str(x) for x in flat_verts)}],")
            lines.append(f"    indices: [{', '.join(str(x) for x in m['indices'])}],")
            if m.get("fullIndices"):
                lines.append(f"    fullIndices: [{', '.join(str(x) for x in m['fullIndices'])}],")
            lines.append("  },")
        lines.append("};")
        lines.append("")
        ts_path.write_text("\n".join(lines))

    # Render QA previews: 1) composite + ArtMesh wireframe + rig anchor overlay, 2) 4x3 layer inspection grid
    STAGE = 420
    comp = Image.new("RGBA", (STAGE, STAGE), (16, 18, 34, 255))
    wire = Image.new("RGBA", (STAGE, STAGE), (16, 18, 34, 255))
    for k, m in meshes.items():
        if k == "blush" or not m["texture"]:
            continue
        im = Image.open(out_1x / m["texture"]).convert("RGBA")
        x0 = int(round(m["box"][0] * STAGE))
        y0 = int(round(m["box"][1] * STAGE))
        x1 = int(round(m["box"][2] * STAGE))
        y1 = int(round(m["box"][3] * STAGE))
        scaled = im.resize((max(1, x1 - x0), max(1, y1 - y0)), Image.Resampling.LANCZOS)
        comp.alpha_composite(scaled, (x0, y0))
        wire.alpha_composite(scaled, (x0, y0))

    wd = ImageDraw.Draw(wire)
    palette = {
        "hairBack": (120, 140, 255, 160),
        "body": (140, 220, 180, 160),
        "headBase": (255, 190, 140, 200),
        "hairLeft": (255, 120, 200, 210),
        "hairRight": (255, 120, 200, 210),
        "hairFront": (120, 220, 255, 200),
        "eyebrows": (140, 255, 100, 220),
        "accessory": (255, 230, 110, 220),
        "eyeLash": (255, 100, 130, 200),
    }
    for k, m in meshes.items():
        col = palette.get(k)
        if col is None and k.startswith("acc_"):
            col = (255, 230, 110, 220)
        if col is None or not m["verts"]:
            continue
        vs = m["verts"]
        idxs = m["indices"]
        for t in range(0, len(idxs), 3):
            p0 = (vs[idxs[t]][0] * STAGE, vs[idxs[t]][1] * STAGE)
            p1 = (vs[idxs[t + 1]][0] * STAGE, vs[idxs[t + 1]][1] * STAGE)
            p2 = (vs[idxs[t + 2]][0] * STAGE, vs[idxs[t + 2]][1] * STAGE)
            wd.line([p0, p1, p2, p0], fill=col, width=1)

    # Draw head ellipse, neck line & eye/mouth anchor boxes for Agent visual QA
    hcx, hcy, hrx, hry, ny_ref = rig_floats[0], rig_floats[1], rig_floats[2], rig_floats[3], rig_floats[4]
    wd.ellipse(
        [(hcx - hrx) * STAGE, (hcy - hry) * STAGE, (hcx + hrx) * STAGE, (hcy + hry) * STAGE],
        outline=(80, 255, 180, 220),
        width=2,
    )
    wd.line([(0.25 * STAGE, ny_ref * STAGE), (0.75 * STAGE, ny_ref * STAGE)], fill=(255, 220, 80, 220), width=2)

    preview = Image.new("RGBA", (STAGE * 2 + 24, STAGE + 16), (10, 12, 22, 255))
    preview.alpha_composite(comp, (8, 8))
    preview.alpha_composite(wire, (STAGE + 16, 8))
    preview.save(out_dir / "preview_mesh_wireframe.png", "PNG")
    comp.save(out_dir / "preview_composite.png", "PNG")

    # Dynamic 4xN layer inspection contact sheet for Agent QA (supports up to 16 v2 layers)
    grid_keys = list(meshes.keys())
    grid_rows = max(3, (len(grid_keys) + 3) // 4)
    CELL = 160
    grid = Image.new("RGBA", (CELL * 4, CELL * grid_rows), (18, 22, 34, 255))
    gd = ImageDraw.Draw(grid)
    for idx, key in enumerate(grid_keys):
        gx = (idx % 4) * CELL
        gy = (idx // 4) * CELL
        # Checkerboard backing to spot chroma halo / leftover pixels immediately
        for cy in range(0, CELL, 16):
            for cx in range(0, CELL, 16):
                c = (32, 36, 52, 255) if ((cx // 16 + cy // 16) % 2 == 0) else (24, 28, 42, 255)
                gd.rectangle([gx + cx, gy + cy, gx + cx + 15, gy + cy + 15], fill=c)
        m = meshes[key]
        if m["texture"]:
            tile = Image.open(out_1x / m["texture"]).convert("RGBA")
            tile.thumbnail((CELL - 12, CELL - 24), Image.Resampling.LANCZOS)
            ox = gx + (CELL - tile.width) // 2
            oy = gy + 18 + (CELL - 24 - tile.height) // 2
            grid.alpha_composite(tile, (ox, oy))
        gd.rectangle([gx, gy, gx + CELL - 1, gy + CELL - 1], outline=(70, 82, 115, 255))
        gd.text((gx + 6, gy + 3), key, fill=(230, 236, 255, 255))
    grid.save(out_dir / "preview_layers_grid.png", "PNG")

    print(
        f"\nDone! Baked '{display_name}' ({len([m for m in meshes.values() if m['verts']])} active ArtMeshes): "
        f"{total_verts} verts, {total_tris} tris, {total_area_frac*100:.1f}% active screen area.\n"
        f"  StopWatch pak: {pak_sw} ({sz_sw / 1024:.1f} KiB @1x)\n"
        f"  Tab5 pak:      {pak_t5} ({sz_t5 / 1024:.1f} KiB @2x)\n"
        f"  QA previews:   {out_dir / 'preview_layers_grid.png'} & {out_dir / 'preview_mesh_wireframe.png'}"
    )


if __name__ == "__main__":
    main()
