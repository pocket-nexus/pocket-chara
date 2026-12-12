#!/usr/bin/env python3
"""
Bake Nano Banana 3 decomposed Live2D character layers into:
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
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

_spec = importlib.util.spec_from_file_location("bake_character", Path(__file__).parent / "bake-character.py")
_bc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bc)
chromakey_despill = _bc.chromakey_despill
draw_blink_eyes = _bc.draw_blink_eyes
draw_blush = _bc.draw_blush
draw_mouth_shy = _bc.draw_mouth_shy
draw_mouth_surprised = _bc.draw_mouth_surprised
draw_particle_heart = _bc.draw_particle_heart
draw_particle_star = _bc.draw_particle_star
extract_diff_layer = _bc.extract_diff_layer
make_sclera_iris_lash = _bc.make_sclera_iris_lash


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
    per-triangle foreground occlusion pruning (emitting `fullIndices` for Layer
    Explode mode while keeping normal-mode `indices` hollow behind the face/body).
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

    # Compact unused vertices (based on full_tris so normal & explode share vertex table)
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-dir", default="assets/raw")
    ap.add_argument("--name", default="mika")
    ap.add_argument("--out-dir", default="assets/characters/mika")
    ap.add_argument("--ts-out", default="src/live2d/mika_meshes.ts")
    args = ap.parse_args()

    raw_dir = Path(args.raw_dir)
    out_dir = Path(args.out_dir)
    out_1x = out_dir / "images"
    out_2x = out_dir / "images_2x"
    out_dual = out_dir / "images_dual"
    for d in (out_1x, out_2x, out_dual):
        d.mkdir(parents=True, exist_ok=True)

    def load_raw(stem: str) -> Image.Image:
        for ext in (".png", ".jpg", ".jpeg"):
            p = raw_dir / f"{args.name}_{stem}{ext}"
            if p.exists():
                return Image.open(p).convert("RGB")
        raise FileNotFoundError(f"Missing raw layer {args.name}_{stem}")

    print("1. Loading Nano Banana 3 raw layers...")
    raw_master = load_raw("master")
    raw_happy = load_raw("expr_happy")
    raw_hair_back = load_raw("hair_back")
    raw_body = load_raw("body")
    raw_head = load_raw("head_base")
    raw_sides = load_raw("hair_sides")
    raw_front = load_raw("hair_front")
    raw_acc = load_raw("accessory")
    W, H = raw_master.size

    print("2. Chroma-keying & despilling full structural layers...")
    rgba_hair_back = chromakey_despill(raw_hair_back)
    rgba_body = chromakey_despill(raw_body)
    rgba_head = chromakey_despill(raw_head)
    rgba_sides = chromakey_despill(raw_sides)
    rgba_front = chromakey_despill(raw_front)
    rgba_acc = chromakey_despill(raw_acc)

    # Split side hair cleanly left / right
    rgba_hair_left_full = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    rgba_hair_left_full.paste(rgba_sides.crop((0, 0, W // 2, H)), (0, 0))
    rgba_hair_right_full = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    rgba_hair_right_full.paste(rgba_sides.crop((W // 2, 0, W, H)), (W // 2, 0))

    # Extract pixel-aligned eyes & expressions in normalized coordinates
    STAGE_REF = 352.0
    eye_box = (106 / STAGE_REF, 146 / STAGE_REF, (106 + 140) / STAGE_REF, (146 + 54) / STAGE_REF)
    mouth_box = (148 / STAGE_REF, 200 / STAGE_REF, (148 + 56) / STAGE_REF, (200 + 40) / STAGE_REF)
    blush_box = (112 / STAGE_REF, 176 / STAGE_REF, (112 + 128) / STAGE_REF, (176 + 44) / STAGE_REF)

    print("3. Extracting pixel-aligned eyes, mouths, blush & particles...")
    eye_sclera, eye_iris, eye_lash = make_sclera_iris_lash(raw_master, raw_head, eye_box)
    eyes_happy = extract_diff_layer(raw_happy, raw_head, eye_box, threshold_lo=16.0, threshold_hi=45.0)
    eyes_blink = draw_blink_eyes((128, 64))
    mouth_calm = extract_diff_layer(raw_master, raw_head, mouth_box, threshold_lo=14.0, threshold_hi=36.0)
    mouth_happy = extract_diff_layer(raw_happy, raw_head, mouth_box, threshold_lo=14.0, threshold_hi=38.0)
    mouth_surprised = draw_mouth_surprised((64, 64))
    mouth_shy = draw_mouth_shy((64, 64))
    blush = draw_blush((64, 32))
    p_heart = draw_particle_heart((32, 32))
    p_star = draw_particle_star((32, 32))

    # Tight-crop structural layers to eliminate empty transparent bounding-box waste!
    def crop_structural(im: Image.Image) -> tuple[Image.Image, tuple[float, float, float, float]]:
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

    # Build eroded opaque foreground occlusion mask (headBase U body U hairFront) in full W x H space
    # so `hairBack` never wastes rasterizer cycles shading pixels solidly hidden behind the
    # face, bangs, and torso during normal interaction (while keeping `fullIndices` for Explode mode).
    fg_occ = Image.new("L", (W, H), 0)
    ha = rgba_head.getchannel("A").load()
    ba = rgba_body.getchannel("A").load()
    hfa = rgba_front.getchannel("A").load()
    fa = fg_occ.load()
    for y in range(H):
        for x in range(W):
            if ha[x, y] >= 240 or ba[x, y] >= 240 or hfa[x, y] >= 240:
                fa[x, y] = 255
    # Erode generously (~3.5% of stage width = ~15 px safety margin on 428px screen)
    # to absorb max +/-30 deg head turn + bounce + breath with zero seam bleed.
    k = max(3, int(round(W * 0.035 / 2)) | 1)
    fg_occ = fg_occ.filter(ImageFilter.MinFilter(k)).filter(ImageFilter.MinFilter(k))

    # Layer export specs: (key, filename, image, size_1x, psm, builder_fn)
    mesh_specs = [
        (
            "hairBack",
            "mika_hair_back.png",
            c_hair_back,
            (128, 128),
            2,
            lambda im: build_occluded_pruned_grid_mesh(
                im,
                box_hair_back,
                3,
                4,
                fg_occ,
                pad_frac=0.03,
                x_splits=[0.0, 0.31, 0.69, 1.0],
                y_splits=[0.0, 0.15, 0.44, 0.78, 1.0],
            ),
        ),
        (
            "body",
            "mika_body.png",
            c_body,
            (128, 64),
            2,
            lambda im: build_occluded_pruned_grid_mesh(im, box_body, 2, 2, None, pad_frac=0.035),
        ),
        (
            "headBase",
            "mika_head_base.png",
            c_head,
            (128, 128),
            2,
            lambda im: build_occluded_pruned_grid_mesh(im, box_head, 2, 3, None, pad_frac=0.035),
        ),
        (
            "blush",
            "mika_blush.png",
            blush,
            (64, 32),
            3,
            lambda im: build_split_subquads_mesh(im, blush_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=14, pad=2),
        ),
        (
            "eyeSclera",
            "mika_eye_sclera.png",
            eye_sclera,
            (128, 64),
            2,
            lambda im: build_split_subquads_mesh(im, eye_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=16, pad=2),
        ),
        (
            "eyeIris",
            "mika_eye_iris.png",
            eye_iris,
            (128, 64),
            3,
            lambda im: build_split_subquads_mesh(im, eye_box, [(0.0, 0.5), (0.5, 1.0)], alpha_thresh=16, pad=2),
        ),
        (
            "eyeLash",
            "mika_eye_lash.png",
            eye_lash,
            (128, 64),
            2,
            lambda im: build_split_subquads_mesh(
                im,
                eye_box,
                [(0.0, 0.45), (0.55, 1.0)],
                mask_images=[eye_lash, eyes_happy, eyes_blink],
                alpha_thresh=24,
                pad=2,
            ),
        ),
        (
            "mouth",
            "mika_mouth_calm.png",
            mouth_calm,
            (64, 64),
            2,
            lambda im: build_split_subquads_mesh(
                im,
                mouth_box,
                [(0.0, 1.0)],
                mask_images=[mouth_calm, mouth_happy, mouth_surprised, mouth_shy],
                alpha_thresh=20,
                pad=2,
                sub_cols=2,
            ),
        ),
        (
            "hairLeft",
            "mika_hair_left.png",
            c_hair_left,
            (64, 128),
            2,
            lambda im: build_silhouette_strip_mesh(im, box_hair_left, 1, 3, pad_frac=0.04),
        ),
        (
            "hairRight",
            "mika_hair_right.png",
            c_hair_right,
            (64, 128),
            2,
            lambda im: build_silhouette_strip_mesh(im, box_hair_right, 1, 3, pad_frac=0.04),
        ),
        (
            "hairFront",
            "mika_hair_front.png",
            c_hair_front,
            (128, 128),
            2,
            lambda im: build_occluded_pruned_grid_mesh(im, box_hair_front, 2, 2, None, pad_frac=0.035),
        ),
        (
            "accessory",
            "mika_accessory.png",
            c_acc,
            (128, 64),
            2,
            lambda im: build_split_subquads_mesh(
                im,
                box_acc,
                [(0.0, 0.37), (0.37, 0.66), (0.66, 1.0)],
                alpha_thresh=16,
                pad=3,
            ),
        ),
    ]

    extra_textures = [
        ("mika_eyes_happy.png", eyes_happy, (128, 64), 2),
        ("mika_eyes_blink.png", eyes_blink, (128, 64), 2),
        ("mika_mouth_happy.png", mouth_happy, (64, 64), 2),
        ("mika_mouth_surprised.png", mouth_surprised, (64, 64), 2),
        ("mika_mouth_shy.png", mouth_shy, (64, 64), 2),
        ("particle_heart.png", p_heart, (32, 32), 2),
        ("particle_star.png", p_star, (32, 32), 2),
    ]

    images_manifest: dict[str, dict] = {}
    meshes: dict[str, dict] = {}
    total_psram_1x = 0
    total_tris = 0
    total_verts = 0
    total_area_frac = 0.0

    for key, fname, im, sz, psm, builder in mesh_specs:
        save_dual(im, sz, out_1x, out_2x, out_dual, fname)
        images_manifest[f"images/{fname}"] = {"psm": psm, "linear": False}
        bpp = 4 if psm == 3 else 2
        total_psram_1x += sz[0] * sz[1] * bpp
        mesh = builder(im)
        mesh["texture"] = fname
        meshes[key] = mesh
        total_tris += len(mesh["indices"]) // 3
        total_verts += len(mesh["verts"])
        total_area_frac += mesh["screenAreaFrac"]
        extra_note = ""
        if mesh.get("fullIndices"):
            extra_note = f" (full={len(mesh['fullIndices'])//3} tris)"
        print(
            f"   {key:10s}: crop={im.size[0]:3d}x{im.size[1]:3d} -> tex={sz[0]:3d}x{sz[1]:3d} "
            f"(psm={psm}) | cells={mesh['cellsKept']:2d}/{mesh['cellsTotal']:2d} "
            f"| verts={len(mesh['verts']):2d} tris={len(mesh['indices'])//3:2d}{extra_note} "
            f"| area={mesh['screenAreaFrac']*100:4.1f}%"
        )

    for fname, im, sz, psm in extra_textures:
        save_dual(im, sz, out_1x, out_2x, out_dual, fname)
        images_manifest[f"images/{fname}"] = {"psm": psm, "linear": False}
        bpp = 4 if psm == 3 else 2
        total_psram_1x += sz[0] * sz[1] * bpp

    (out_dir / "images.json").write_text(json.dumps(images_manifest, indent=2) + "\n")

    # Emit TypeScript mesh definitions (`src/live2d/mika_meshes.ts`)
    ts_path = Path(args.ts_out)
    ts_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "// GENERATED by tools/bake-live2d-mesh.py — pruned 2D Live2D ArtMeshes for Mika.",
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

    # Render composite + ArtMesh wireframe verification image
    STAGE = 420
    comp = Image.new("RGBA", (STAGE, STAGE), (16, 18, 34, 255))
    wire = Image.new("RGBA", (STAGE, STAGE), (16, 18, 34, 255))
    for k, m in meshes.items():
        if k == "blush":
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
        "accessory": (255, 230, 110, 220),
        "eyeLash": (255, 100, 130, 200),
    }
    for k, col in palette.items():
        m = meshes[k]
        vs = m["verts"]
        idxs = m["indices"]
        for t in range(0, len(idxs), 3):
            p0 = (vs[idxs[t]][0] * STAGE, vs[idxs[t]][1] * STAGE)
            p1 = (vs[idxs[t + 1]][0] * STAGE, vs[idxs[t + 1]][1] * STAGE)
            p2 = (vs[idxs[t + 2]][0] * STAGE, vs[idxs[t + 2]][1] * STAGE)
            wd.line([p0, p1, p2, p0], fill=col, width=1)

    preview = Image.new("RGBA", (STAGE * 2 + 24, STAGE + 16), (10, 12, 22, 255))
    preview.alpha_composite(comp, (8, 8))
    preview.alpha_composite(wire, (STAGE + 16, 8))
    preview.save(out_dir / "preview_mesh_wireframe.png", "PNG")

    print(
        f"\nDone! Baked {len(meshes)} ArtMeshes: {total_verts} vertices, {total_tris} triangles total.\n"
        f"Total active mesh screen area = {total_area_frac*100:.1f}% of 1 stage (vs ~1200% before -> {12.0/max(0.1, total_area_frac):.1f}x less fillrate!).\n"
        f"Total 1x PSRAM = {total_psram_1x / 1024:.1f} KiB ({total_psram_1x / (1024 * 1024):.2f} MiB)."
    )


if __name__ == "__main__":
    main()
