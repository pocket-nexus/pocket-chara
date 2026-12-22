#!/usr/bin/env python3
"""
Bake Nano Banana 3 decomposed Live2D character layers into PocketJS-ready
power-of-two RGBA8888 PNG textures + verification composite previews.

Outputs:
  - assets/characters/<name>/images/*.png        (1x textures for StopWatch 466x466)
  - assets/characters/<name>/images_2x/*@2x.png  (2x textures for Tab5 640x360 @2x = 1280x720)
  - assets/characters/<name>/images.json         (PocketJS RGBA8888 + linear sampling manifest)
  - assets/characters/<name>/rig.json            (Measured eye/mouth/blush anchor rects)
  - assets/characters/<name>/preview_composite.png
  - assets/characters/<name>/preview_layers_grid.png
"""

import argparse
from collections import deque
import json
import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

STAGE_PX = 352  # Shared logical stage size for both StopWatch & Tab5


def detect_chroma_key(img_rgb: Image.Image) -> tuple[tuple[int, int, int], str]:
    """Sample image border corners to auto-detect chromakey background (green, magenta, cyan, or custom)."""
    rgb = img_rgb.convert("RGB")
    w, h = rgb.size
    px = rgb.load()
    samples = []
    for y in (0, 2, h - 3, h - 1):
        for x in (0, 2, w // 4, (3 * w) // 4, w - 3, w - 1):
            cx = max(0, min(w - 1, x))
            cy = max(0, min(h - 1, y))
            samples.append(px[cx, cy])
    rs = sorted(c[0] for c in samples)
    gs = sorted(c[1] for c in samples)
    bs = sorted(c[2] for c in samples)
    mid = len(samples) // 2
    kr, kg, kb = rs[mid], gs[mid], bs[mid]
    if kg - max(kr, kb) > 70:
        return (kr, kg, kb), "green"
    if min(kr, kb) - kg > 70:
        return (kr, kg, kb), "magenta"
    if min(kg, kb) - kr > 70:
        return (kr, kg, kb), "cyan"
    return (kr, kg, kb), "custom"


def _chroma_excess(r: int, g: int, b: int, key_rgb: tuple[int, int, int], mode: str) -> float:
    if mode == "green":
        return float(g - (r if r >= b else b))
    if mode == "magenta":
        return float((r if r <= b else b) - g)
    if mode == "cyan":
        return float((g if g <= b else b) - r)
    kr, kg, kb = key_rgb
    dist = math.sqrt((r - kr) ** 2 + (g - kg) ** 2 + (b - kb) ** 2)
    return max(0.0, 140.0 - dist)


def chromakey_despill_adaptive(img_rgb: Image.Image, chroma: str = "auto") -> Image.Image:
    """
    Border-connected chromakey removal & adaptive despill.

    Because background pixels must be reachable from the image border, interior
    character pixels matching the key hue (e.g., green hair/eyes on a green screen
    or pink hair on a magenta screen) are NEVER punched through.
    """
    rgb = img_rgb.convert("RGB")
    w, h = rgb.size
    src = rgb.load()

    if chroma == "green":
        key_rgb, mode = (0, 255, 0), "green"
    elif chroma == "magenta":
        key_rgb, mode = (255, 0, 255), "magenta"
    elif chroma == "cyan":
        key_rgb, mode = (0, 255, 255), "cyan"
    else:
        key_rgb, mode = detect_chroma_key(rgb)

    # 1. Flood-fill exterior background from the 4 borders PLUS ultra-pure synthetic
    # chromakey pockets trapped between hair strands (e.g. enclosed #00FF00 gaps).
    bg = bytearray(w * h)
    q: deque[tuple[int, int]] = deque()
    seed_thresh = 54.0 if mode != "custom" else 92.0
    grow_thresh = 36.0 if mode != "custom" else 82.0
    kr, kg, kb = key_rgb

    def try_seed(x: int, y: int):
        idx = y * w + x
        if bg[idx]:
            return
        r, g, b = src[x, y]
        if _chroma_excess(r, g, b, key_rgb, mode) >= seed_thresh:
            bg[idx] = 1
            q.append((x, y))

    for x in range(w):
        try_seed(x, 0)
        try_seed(x, h - 1)
    for y in range(h):
        try_seed(0, y)
        try_seed(w - 1, y)

    # Also seed enclosed pure synthetic chromakey holes (hair gaps, collar cutouts).
    # Real green hair / pink hair has shading and never sits within 48 RGB units of pure #00FF00/#FF00FF.
    if mode != "custom":
        for y in range(1, h - 1, 2):
            row = y * w
            for x in range(1, w - 1, 2):
                idx = row + x
                if bg[idx]:
                    continue
                r, g, b = src[x, y]
                if _chroma_excess(r, g, b, key_rgb, mode) >= 125.0:
                    d2 = (r - kr) ** 2 + (g - kg) ** 2 + (b - kb) ** 2
                    if d2 <= 58 * 58:
                        bg[idx] = 1
                        q.append((x, y))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                idx = ny * w + nx
                if not bg[idx]:
                    r, g, b = src[nx, ny]
                    if _chroma_excess(r, g, b, key_rgb, mode) >= grow_thresh:
                        bg[idx] = 1
                        q.append((nx, ny))

    # 2. Mark a 3-pixel fringe ring adjacent to exterior background for smooth AA & despill
    fringe = bytearray(w * h)
    for y in range(h):
        row = y * w
        for x in range(w):
            if bg[row + x]:
                continue
            near_bg = False
            for dy in range(-2, 3):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                nrow = ny * w
                for dx in range(-2, 3):
                    nx = x + dx
                    if 0 <= nx < w and bg[nrow + nx]:
                        near_bg = True
                        break
                if near_bg:
                    break
            if near_bg:
                fringe[row + x] = 1

    # 3. Compose clean RGBA with smooth anti-aliased fringe & hue-specific despill
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dst = out.load()
    hi_cut = 82.0 if mode != "custom" else 108.0
    lo_cut = 14.0 if mode != "custom" else 52.0

    for y in range(h):
        row = y * w
        for x in range(w):
            idx = row + x
            if bg[idx]:
                continue
            r, g, b = src[x, y]
            if not fringe[idx]:
                dst[x, y] = (r, g, b, 255)
                continue
            ex = _chroma_excess(r, g, b, key_rgb, mode)
            if ex >= hi_cut:
                dst[x, y] = (0, 0, 0, 0)
            elif ex <= lo_cut:
                dst[x, y] = (r, g, b, 255)
            else:
                t = (hi_cut - ex) / max(1.0, hi_cut - lo_cut)
                alpha = int(max(0.0, min(1.0, t * t * (3.0 - 2.0 * t))) * 255.0)
                nr, ng, nb = r, g, b
                if mode == "green":
                    ng = min(g, max(r, b))
                elif mode == "magenta":
                    lim = g
                    nr = min(r, lim + 12)
                    nb = min(b, lim + 12)
                elif mode == "cyan":
                    lim = r
                    ng = min(g, lim + 12)
                    nb = min(b, lim + 12)
                if 0 < alpha < 245:
                    darken = 0.86 + 0.14 * (alpha / 255.0)
                    nr = int(nr * darken)
                    ng = int(ng * darken)
                    nb = int(nb * darken)
                dst[x, y] = (nr, ng, nb, alpha)
    return out


def chromakey_despill(img_rgb: Image.Image) -> Image.Image:
    """Backwards-compatible entry point (now border-connected & adaptive across chroma hues)."""
    return chromakey_despill_adaptive(img_rgb, chroma="auto")


def build_hair_exclusion_mask(
    size: tuple[int, int],
    layers: list[Image.Image | None],
    dilate: int = 5,
) -> Image.Image:
    """
    Build a combined grayscale alpha mask of foreground hair/accessory layers
    (dilated slightly to cover anti-aliased fringes) so front bangs and side
    locks never leak into extracted eye or expression layers.
    """
    w, h = size
    mask = Image.new("L", (w, h), 0)
    mp = mask.load()
    for im in layers:
        if im is None:
            continue
        if im.size != (w, h):
            im = im.resize((w, h), Image.Resampling.LANCZOS)
        ap = im.getchannel("A").load()
        for y in range(h):
            for x in range(w):
                a = ap[x, y]
                if a > mp[x, y]:
                    mp[x, y] = a
    if dilate >= 3:
        mask = mask.filter(ImageFilter.MaxFilter(dilate | 1))
    return mask


def estimate_skin_rgb(
    base_crop: Image.Image,
    b_key_rgb: tuple[int, int, int],
    b_key_mode: str,
) -> tuple[int, int, int]:
    """Sample median warm face skin RGB from the unoccluded face area of head_base."""
    cw, ch = base_crop.size
    bp = base_crop.load()
    rs: list[int] = []
    gs: list[int] = []
    bs: list[int] = []
    for y in range(int(ch * 0.25), int(ch * 0.92), 2):
        for x in range(int(cw * 0.18), int(cw * 0.82), 2):
            r, g, b = bp[x, y]
            if b_key_mode != "custom" and _chroma_excess(r, g, b, b_key_rgb, b_key_mode) > 35:
                continue
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            if lum > 175 and r >= g - 5 and r >= b:
                rs.append(r)
                gs.append(g)
                bs.append(b)
    if len(rs) < 10:
        return (248, 224, 210)
    rs.sort()
    gs.sort()
    bs.sort()
    mid = len(rs) // 2
    return (rs[mid], gs[mid], bs[mid])


def extract_diff_layer(
    expr_img: Image.Image,
    base_img: Image.Image,
    box_frac: tuple[float, float, float, float],
    threshold_lo: float = 14.0,
    threshold_hi: float = 42.0,
    mask_fn=None,
    exclude_mask: Image.Image | None = None,
    skin_filter: bool = False,
) -> Image.Image:
    """Extract pixels inside `box_frac` that differ from `base_img` (skin-inpainted head base)."""
    w, h = expr_img.size
    x0 = int(round(box_frac[0] * w))
    y0 = int(round(box_frac[1] * h))
    x1 = int(round(box_frac[2] * w))
    y1 = int(round(box_frac[3] * h))
    cw, ch = max(2, x1 - x0), max(2, y1 - y0)

    e_crop = expr_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    ex_crop = exclude_mask.crop((x0, y0, x1, y1)) if exclude_mask is not None else None
    ep = e_crop.load()
    bp = b_crop.load()
    exp = ex_crop.load() if ex_crop is not None else None

    out = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    op = out.load()

    key_rgb, key_mode = detect_chroma_key(expr_img)
    base_key_rgb, base_key_mode = detect_chroma_key(base_img)
    sr, sg, sb = estimate_skin_rgb(b_crop, base_key_rgb, base_key_mode) if skin_filter else (0, 0, 0)

    # Soft elliptical edge feather so outer boundary never shows a hard rectangle cut
    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            hair_fade = 1.0
            if exp is not None:
                ha = exp[x, y]
                if ha >= 110:
                    continue
                if ha > 20:
                    hair_fade = max(0.0, (110.0 - ha) / 90.0)
            r, g, b = ep[x, y]
            br, bg_c, bb = bp[x, y]
            # Ignore any chroma background pixels
            if key_mode != "custom" and _chroma_excess(r, g, b, key_rgb, key_mode) > 40:
                continue
            if base_key_mode != "custom" and _chroma_excess(br, bg_c, bb, base_key_rgb, base_key_mode) > 40:
                continue
            diff = math.sqrt((r - br) ** 2 + (g - bg_c) ** 2 + (b - bb) ** 2)
            if skin_filter:
                d_skin = math.sqrt((r - sr) ** 2 + (g - sg) ** 2 + (b - sb) ** 2)
                diff = min(diff, d_skin)
            if diff <= threshold_lo:
                continue
            a = min(1.0, (diff - threshold_lo) / max(1.0, threshold_hi - threshold_lo)) * hair_fade
            # Soft feather in the outer 8% margin
            edge_x = 1.0 - max(0.0, (abs(nx) - 0.88) / 0.12)
            edge_y = 1.0 - max(0.0, (abs(ny) - 0.88) / 0.12)
            a *= max(0.0, min(1.0, edge_x)) * max(0.0, min(1.0, edge_y))
            if mask_fn is not None:
                a *= mask_fn(r, g, b, br, bg_c, bb, x, y, cw, ch)
            alpha = int(max(0.0, min(1.0, a)) * 255.0)
            if alpha > 2:
                op[x, y] = (r, g, b, alpha)
    return out


def _compute_eye_metrics_summary(
    measured_eyes: list[dict[str, float]],
    eye_box: tuple[float, float, float, float],
) -> dict:
    """Compute stage-normalized eye/iris centers and safe sclera-bounded gaze spans."""
    sw = max(1e-4, eye_box[2] - eye_box[0])
    sh = max(1e-4, eye_box[3] - eye_box[1])
    n = max(1, len(measured_eyes))
    avg_cy = sum(e["cy"] for e in measured_eyes) / n
    avg_ball_cy = sum(e["ballCy"] for e in measured_eyes) / n
    stage_eye_y = eye_box[1] + avg_ball_cy * sh
    stage_iris_y = eye_box[1] + avg_cy * sh

    # Safe gaze room inside the white sclera so the iris never escapes onto cheek skin.
    # Engine base gaze shift is 0.015 * eyeSpanX horizontally and 0.012 * eyeSpanY vertically.
    dx_rooms: list[float] = []
    dy_rooms: list[float] = []
    for e in measured_eyes:
        sclera_rx = e.get("ballRx", e["rx"] * 1.35) * sw
        sclera_ry = e.get("ballRy", e["ry"] * 1.15) * sh
        iris_rx = e["rx"] * sw
        iris_ry = e["ry"] * sh
        # Allow iris edge to reach sclera corner + subtle 14% tuck behind lash rim
        safe_dx = max(0.0045, (sclera_rx - iris_rx) * 0.90 + iris_rx * 0.14)
        safe_dy = max(0.0035, (sclera_ry - iris_ry) * 0.85 + iris_ry * 0.14)
        dx_rooms.append(safe_dx)
        dy_rooms.append(safe_dy)

    span_x = max(0.35, min(1.55, (min(dx_rooms) if dx_rooms else 0.015) / 0.015))
    span_y = max(0.35, min(1.55, (min(dy_rooms) if dy_rooms else 0.012) / 0.012))
    return {
        "eyes": measured_eyes,
        "eyeCenterY": round(stage_eye_y, 4),
        "irisCenterY": round(stage_iris_y, 4),
        "eyeSpanX": round(span_x, 4),
        "eyeSpanY": round(span_y, 4),
    }


def _make_sclera_iris_lash_semantic(
    master_img: Image.Image,
    no_iris_img: Image.Image,
    base_img: Image.Image,
    eye_box: tuple[float, float, float, float],
    hair_mask: Image.Image | None = None,
    return_metrics: bool = False,
):
    """
    Semantic Nano Banana eye decomposition using `eyes_no_iris` (in-place edit of
    `master` with irises erased to pure white sclera):
      1. `eyes_no_iris - head_base` -> clean white sclera oval + crisp dark eyelashes
         (zero colored iris confusion!).
      2. `master - eyes_no_iris` inside each sclera oval (plus interior hole-fill so
         pure-white catchlights stay solid!) -> 100% lash-free, hue-agnostic `eyeIris`.
    """
    w, h = master_img.size
    if no_iris_img.size != (w, h):
        no_iris_img = no_iris_img.resize((w, h), Image.Resampling.LANCZOS)
    if base_img.size != (w, h):
        base_img = base_img.resize((w, h), Image.Resampling.LANCZOS)

    x0 = int(round(eye_box[0] * w))
    y0 = int(round(eye_box[1] * h))
    x1 = int(round(eye_box[2] * w))
    y1 = int(round(eye_box[3] * h))
    cw, ch = max(2, x1 - x0), max(2, y1 - y0)

    m_crop = master_img.crop((x0, y0, x1, y1)).convert("RGB")
    n_crop = no_iris_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    hm_crop = hair_mask.crop((x0, y0, x1, y1)) if hair_mask is not None else Image.new("L", (cw, ch), 0)
    mp = m_crop.load()
    np_ = n_crop.load()
    bp = b_crop.load()
    hmp = hm_crop.load()

    m_key_rgb, m_key_mode = detect_chroma_key(master_img)
    b_key_rgb, b_key_mode = detect_chroma_key(base_img)
    sr, sg, sb = estimate_skin_rgb(b_crop, b_key_rgb, b_key_mode)

    sclera = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    iris = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    lash = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    sp = sclera.load()
    ip = iris.load()
    lp = lash.load()

    diff_nb = [[0.0] * cw for _ in range(ch)]
    diff_mn = [[0.0] * cw for _ in range(ch)]
    lum_n = [[0.0] * cw for _ in range(ch)]
    sat_n = [[0.0] * cw for _ in range(ch)]
    alpha_nb = [[0] * cw for _ in range(ch)]

    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        edge_y = max(0.0, min(1.0, 1.0 - max(0.0, (abs(ny) - 0.90) / 0.10)))
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            if abs(nx) < 0.08:
                continue
            ha = hmp[x, y]
            if ha >= 115:
                continue
            mr, mg, mb = mp[x, y]
            nr, ng, nb = np_[x, y]
            br, bg_c, bb = bp[x, y]
            if m_key_mode != "custom" and _chroma_excess(nr, ng, nb, m_key_rgb, m_key_mode) > 40:
                continue
            if b_key_mode != "custom" and _chroma_excess(br, bg_c, bb, b_key_rgb, b_key_mode) > 40:
                continue

            d_base = math.sqrt((nr - br) ** 2 + (ng - bg_c) ** 2 + (nb - bb) ** 2)
            d_skin = math.sqrt((nr - sr) ** 2 + (ng - sg) ** 2 + (nb - sb) ** 2)
            d_nb = min(d_base, d_skin)
            d_mn = math.sqrt((mr - nr) ** 2 + (mg - ng) ** 2 + (mb - nb) ** 2)

            ln = 0.299 * nr + 0.587 * ng + 0.114 * nb
            mx = max(nr, ng, nb)
            mn = min(nr, ng, nb)
            sn = (mx - mn) / max(1.0, float(mx))

            diff_nb[y][x] = d_nb
            diff_mn[y][x] = d_mn
            lum_n[y][x] = ln
            sat_n[y][x] = sn

            if d_nb > 13.0:
                edge_x = max(0.0, min(1.0, 1.0 - max(0.0, (abs(nx) - 0.92) / 0.08)))
                hair_fade = 1.0 if ha <= 20 else max(0.0, (115.0 - ha) / 95.0)
                a = min(1.0, (d_nb - 13.0) / 22.0) * edge_x * edge_y * hair_fade
                alpha_nb[y][x] = int(a * 255.0)

    measured_eyes: list[dict[str, float]] = []

    for side in (0, 1):
        sx0 = 0 if side == 0 else int(cw * 0.51)
        sx1 = int(cw * 0.49) if side == 0 else cw

        # 1. Largest solid white sclera blob on `eyes_no_iris` (pure white oval, zero iris!)
        sc_vis = [[False] * cw for _ in range(ch)]
        sc_comps: list[tuple[int, int, int, int, int, list[tuple[int, int]]]] = []
        for y in range(ch):
            for x in range(sx0, sx1):
                if sc_vis[y][x] or alpha_nb[y][x] <= 18:
                    continue
                nr, ng, nb = np_[x, y]
                if not (lum_n[y][x] >= 166.0 and sat_n[y][x] <= 0.24 and (nr - nb) <= 22 and nb >= sb + 2):
                    continue
                q: deque[tuple[int, int]] = deque([(x, y)])
                sc_vis[y][x] = True
                pts: list[tuple[int, int]] = []
                minx = maxx = x
                miny = maxy = y
                while q:
                    cx, cy = q.popleft()
                    pts.append((cx, cy))
                    if cx < minx:
                        minx = cx
                    if cx > maxx:
                        maxx = cx
                    if cy < miny:
                        miny = cy
                    if cy > maxy:
                        maxy = cy
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx2, ny2 = cx + dx, cy + dy
                        if sx0 <= nx2 < sx1 and 0 <= ny2 < ch and not sc_vis[ny2][nx2] and alpha_nb[ny2][nx2] > 10:
                            r2, g2, b2 = np_[nx2, ny2]
                            # Include subtle soft lavender/grey shadow directly under upper lash
                            if lum_n[ny2][nx2] >= 150.0 and sat_n[ny2][nx2] <= 0.26 and (r2 - b2) <= 22:
                                sc_vis[ny2][nx2] = True
                                q.append((nx2, ny2))
                if len(pts) >= 24:
                    sc_comps.append((len(pts), minx, miny, maxx, maxy, pts))

        if not sc_comps:
            measured_eyes.append(
                {
                    "cx": 0.24 if side == 0 else 0.76,
                    "cy": 0.54,
                    "rx": 0.11,
                    "ry": 0.26,
                    "ballRx": 0.15,
                    "ballRy": 0.28,
                    "ballCy": 0.54,
                }
            )
            continue

        sc_comps.sort(key=lambda c: c[0], reverse=True)
        _, ball_x0, ball_y0, ball_x1, ball_y1, sclera_pts = sc_comps[0]
        ball_cx = (ball_x0 + ball_x1) * 0.5
        ball_cy = (ball_y0 + ball_y1) * 0.5
        ball_w = max(8.0, float(ball_x1 - ball_x0))
        ball_h = max(8.0, float(ball_y1 - ball_y0))

        sclera_mask = [[False] * cw for _ in range(ch)]
        for px, py in sclera_pts:
            sclera_mask[py][px] = True

        # Socket bounds tightly around the true sclera oval (drops eyebrows automatically!)
        sock_x0 = max(sx0, int(ball_x0 - ball_w * 0.36))
        sock_x1 = min(sx1 - 1, int(ball_x1 + ball_w * 0.36))
        sock_y0 = max(0, int(ball_y0 - ball_h * 0.58))
        sock_y1 = min(ch - 1, int(ball_y1 + ball_h * 0.28))

        # 2. Emit solid white sclera (plus 1px under-lash bleed so upper lash never shows a skin seam)
        sclera_dil = [[False] * cw for _ in range(ch)]
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if sclera_mask[y][x]:
                    sclera_dil[y][x] = True
                    nr, ng, nb = np_[x, y]
                    # Keep clean bright white eyeball fill (very soft top shadow preserved)
                    sp[x, y] = (nr, ng, nb, 255)
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx2, ny2 = x + dx, y + dy
                        if sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1:
                            sclera_dil[ny2][nx2] = True

        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if sclera_dil[y][x] and not sclera_mask[y][x] and alpha_nb[y][x] > 24:
                    # 1px feather under eyelash edge (clean anti-aliased white)
                    sp[x, y] = (248, 248, 253, min(220, alpha_nb[y][x]))

        # 3. Extract `eyeIris` purely from `master - eyes_no_iris` inside the sclera!
        iris_seed = [[False] * cw for _ in range(ch)]
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if not sclera_dil[y][x]:
                    continue
                # Must differ from `eyes_no_iris`, sit on white sclera (not dark upper eyelash),
                # and NOT be pale low-saturation upper-lid sclera shadow on the outer flanks!
                if diff_mn[y][x] >= 18.0 and lum_n[y][x] >= 128.0:
                    mr, mg, mb = mp[x, y]
                    lm = 0.299 * mr + 0.587 * mg + 0.114 * mb
                    mxm = max(mr, mg, mb)
                    mnm = min(mr, mg, mb)
                    sm = (mxm - mnm) / max(1.0, float(mxm))
                    if lm > 158.0 and sm < 0.18:
                        continue
                    iris_seed[y][x] = True

        # Pick largest connected iris component (removes any JPEG compression speck outside iris)
        ir_vis = [[False] * cw for _ in range(ch)]
        ir_comps: list[tuple[int, list[tuple[int, int]]]] = []
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if not iris_seed[y][x] or ir_vis[y][x]:
                    continue
                q = deque([(x, y)])
                ir_vis[y][x] = True
                pts = []
                while q:
                    cx, cy = q.popleft()
                    pts.append((cx, cy))
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)):
                        nx2, ny2 = cx + dx, cy + dy
                        if sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1:
                            if iris_seed[ny2][nx2] and not ir_vis[ny2][nx2]:
                                ir_vis[ny2][nx2] = True
                                q.append((nx2, ny2))
                if len(pts) >= 16:
                    ir_comps.append((len(pts), pts))

        iris_mask = [[False] * cw for _ in range(ch)]
        if ir_comps:
            ir_comps.sort(key=lambda c: c[0], reverse=True)
            for px, py in ir_comps[0][1]:
                iris_mask[py][px] = True

            # Morphological hole-fill inside iris_mask so bright white star catchlights
            # (where master and eyes_no_iris are both white!) remain 100% opaque inside eyeIris!
            ext = [[False] * cw for _ in range(ch)]
            eq: deque[tuple[int, int]] = deque()
            for x in range(sock_x0, sock_x1 + 1):
                for y in (sock_y0, sock_y1):
                    if not iris_mask[y][x] and not ext[y][x]:
                        ext[y][x] = True
                        eq.append((x, y))
            for y in range(sock_y0, sock_y1 + 1):
                for x in (sock_x0, sock_x1):
                    if not iris_mask[y][x] and not ext[y][x]:
                        ext[y][x] = True
                        eq.append((x, y))
            while eq:
                cx, cy = eq.popleft()
                for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    nx2, ny2 = cx + dx, cy + dy
                    if sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1:
                        if not ext[ny2][nx2] and not iris_mask[ny2][nx2]:
                            ext[ny2][nx2] = True
                            eq.append((nx2, ny2))
            for y in range(sock_y0, sock_y1 + 1):
                for x in range(sock_x0, sock_x1 + 1):
                    if not ext[y][x]:
                        iris_mask[y][x] = True

        iris_xs: list[int] = []
        iris_ys: list[int] = []
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if iris_mask[y][x]:
                    mr, mg, mb = mp[x, y]
                    # Solid interior + smooth anti-aliased rim
                    has_outer_nb = False
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx2, ny2 = x + dx, y + dy
                        if not (sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1) or not iris_mask[ny2][nx2]:
                            has_outer_nb = True
                            break
                    ia = 255 if not has_outer_nb else int(min(255.0, max(120.0, (diff_mn[y][x] - 10.0) / 26.0 * 255.0)))
                    ip[x, y] = (mr, mg, mb, ia)
                    iris_xs.append(x)
                    iris_ys.append(y)

        if len(iris_xs) >= 16:
            iris_xs.sort()
            iris_ys.sort()
            ix_lo, ix_hi = iris_xs[int(len(iris_xs) * 0.02)], iris_xs[int(len(iris_xs) * 0.98)]
            iy_lo, iy_hi = iris_ys[int(len(iris_ys) * 0.02)], iris_ys[int(len(iris_ys) * 0.98)]
            icx = (ix_lo + ix_hi) * 0.5
            icy = (iy_lo + iy_hi) * 0.5
            irx = max(5.0, (ix_hi - ix_lo) * 0.5)
            iry = max(6.0, (iy_hi - iy_lo) * 0.5)
        else:
            icx, icy = ball_cx, ball_cy
            irx, iry = ball_w * 0.30, ball_h * 0.44

        measured_eyes.append(
            {
                "cx": icx / cw,
                "cy": icy / ch,
                "rx": irx / cw,
                "ry": iry / ch,
                "ballRx": (ball_w * 0.5) / cw,
                "ballRy": (ball_h * 0.5) / ch,
                "ballCy": ball_cy / ch,
            }
        )

        # 4. Extract `eyeLash` purely from `eyes_no_iris - head_base` outside sclera!
        # Connect to the socket (touching dilated sclera) so detached eyebrows are excluded cleanly.
        lash_cand = [[False] * cw for _ in range(ch)]
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if sclera_mask[y][x] or alpha_nb[y][x] <= 10:
                    continue
                if lum_n[y][x] < 175.0:
                    lash_cand[y][x] = True

        # Keep lash components connected within 3px of sclera (keeps upper/outer lash & lid crease,
        # cleanly drops eyebrows or stray skin shading).
        lash_keep = [[False] * cw for _ in range(ch)]
        lq: deque[tuple[int, int]] = deque()
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if not lash_cand[y][x] or lash_keep[y][x]:
                    continue
                near_sc = False
                for dy in range(-3, 4):
                    ny2 = y + dy
                    if not (sock_y0 <= ny2 <= sock_y1):
                        continue
                    for dx in range(-3, 4):
                        nx2 = x + dx
                        if sock_x0 <= nx2 <= sock_x1 and sclera_mask[ny2][nx2]:
                            near_sc = True
                            break
                    if near_sc:
                        break
                if near_sc:
                    lash_keep[y][x] = True
                    lq.append((x, y))
        while lq:
            cx, cy = lq.popleft()
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)):
                nx2, ny2 = cx + dx, cy + dy
                if sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1:
                    if lash_cand[ny2][nx2] and not lash_keep[ny2][nx2]:
                        lash_keep[ny2][nx2] = True
                        lq.append((nx2, ny2))

        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if lash_keep[y][x]:
                    nr, ng, nb = np_[x, y]
                    lp[x, y] = (nr, ng, nb, alpha_nb[y][x])

    if return_metrics:
        return sclera, iris, lash, _compute_eye_metrics_summary(measured_eyes, eye_box)
    return sclera, iris, lash


def make_sclera_iris_lash(
    master_img: Image.Image,
    base_img: Image.Image,
    eye_box: tuple[float, float, float, float],
    hair_mask: Image.Image | None = None,
    return_metrics: bool = False,
    no_iris_img: Image.Image | None = None,
):
    """
    Live2D eye decomposition into (sclera, iris, lash).
    - Primary path (when `no_iris_img` from Nano Banana is provided): pure semantic
      diff (`master - eyes_no_iris` for iris, `eyes_no_iris - head_base` for sclera/lash).
    - Fallback path: anatomy-aware color-agnostic split for legacy raw packs without
      `eyes_no_iris`.
    """
    if no_iris_img is not None:
        return _make_sclera_iris_lash_semantic(
            master_img,
            no_iris_img,
            base_img,
            eye_box,
            hair_mask=hair_mask,
            return_metrics=return_metrics,
        )
    w, h = master_img.size
    x0 = int(round(eye_box[0] * w))
    y0 = int(round(eye_box[1] * h))
    x1 = int(round(eye_box[2] * w))
    y1 = int(round(eye_box[3] * h))
    cw, ch = max(2, x1 - x0), max(2, y1 - y0)

    m_crop = master_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    hm_crop = hair_mask.crop((x0, y0, x1, y1)) if hair_mask is not None else Image.new("L", (cw, ch), 0)
    mp = m_crop.load()
    bp = b_crop.load()
    hmp = hm_crop.load()
    m_key_rgb, m_key_mode = detect_chroma_key(master_img)
    b_key_rgb, b_key_mode = detect_chroma_key(base_img)
    sr, sg, sb = estimate_skin_rgb(b_crop, b_key_rgb, b_key_mode)

    sclera = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    iris = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    lash = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    sp = sclera.load()
    ip = iris.load()
    lp = lash.load()

    diff_map = [[0.0] * cw for _ in range(ch)]
    lum_map = [[0.0] * cw for _ in range(ch)]
    sat_map = [[0.0] * cw for _ in range(ch)]
    alpha_map = [[0] * cw for _ in range(ch)]

    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        edge_y = max(0.0, min(1.0, 1.0 - max(0.0, (abs(ny) - 0.90) / 0.10)))
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            if abs(nx) < 0.10:
                continue
            ha = hmp[x, y]
            if ha >= 110:
                continue
            r, g, b = mp[x, y]
            br, bg_c, bb = bp[x, y]
            if m_key_mode != "custom" and _chroma_excess(r, g, b, m_key_rgb, m_key_mode) > 40:
                continue
            if b_key_mode != "custom" and _chroma_excess(br, bg_c, bb, b_key_rgb, b_key_mode) > 40:
                continue
            d_base = math.sqrt((r - br) ** 2 + (g - bg_c) ** 2 + (b - bb) ** 2)
            d_skin = math.sqrt((r - sr) ** 2 + (g - sg) ** 2 + (b - sb) ** 2)
            # Pixel must differ from BOTH head_base AND canonical face skin so painted eyebrows
            # on head_base or subtle bang shadows on skin never contaminate eye layers!
            d = min(d_base, d_skin)
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            mx = max(r, g, b)
            mn = min(r, g, b)
            sat = (mx - mn) / max(1.0, float(mx))
            diff_map[y][x] = d
            lum_map[y][x] = lum
            sat_map[y][x] = sat
            if d > 13.0:
                edge_x = max(0.0, min(1.0, 1.0 - max(0.0, (abs(nx) - 0.92) / 0.08)))
                hair_fade = 1.0 if ha <= 20 else max(0.0, (110.0 - ha) / 90.0)
                a = min(1.0, (d - 13.0) / 22.0) * edge_x * edge_y * hair_fade
                alpha_map[y][x] = int(a * 255.0)

    measured_eyes: list[dict[str, float]] = []

    for side in (0, 1):
        sx0 = 0 if side == 0 else int(cw * 0.52)
        sx1 = int(cw * 0.48) if side == 0 else cw

        # 1. Connected components of non-skin eye features (drops stray specks & detached eyebrows)
        visited = [[False] * cw for _ in range(ch)]
        comps: list[tuple[int, int, int, int, int, list[tuple[int, int]]]] = []
        for y in range(ch):
            for x in range(sx0, sx1):
                if visited[y][x] or diff_map[y][x] < 26.0 or alpha_map[y][x] <= 12:
                    continue
                q: deque[tuple[int, int]] = deque([(x, y)])
                visited[y][x] = True
                pts: list[tuple[int, int]] = []
                minx = maxx = x
                miny = maxy = y
                while q:
                    cx, cy = q.popleft()
                    pts.append((cx, cy))
                    if cx < minx:
                        minx = cx
                    if cx > maxx:
                        maxx = cx
                    if cy < miny:
                        miny = cy
                    if cy > maxy:
                        maxy = cy
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)):
                        nx2, ny2 = cx + dx, cy + dy
                        if sx0 <= nx2 < sx1 and 0 <= ny2 < ch and not visited[ny2][nx2]:
                            if diff_map[ny2][nx2] >= 18.0 and alpha_map[ny2][nx2] > 6:
                                visited[ny2][nx2] = True
                                q.append((nx2, ny2))
                if len(pts) >= 16:
                    comps.append((len(pts), minx, miny, maxx, maxy, pts))

        if not comps:
            measured_eyes.append(
                {
                    "cx": 0.24 if side == 0 else 0.76,
                    "cy": 0.54,
                    "rx": 0.11,
                    "ry": 0.26,
                    "ballRx": 0.14,
                    "ballCy": 0.54,
                }
            )
            continue

        # Main eye component = largest area * height (never a flat eyebrow bar!)
        comps.sort(key=lambda c: c[0] * (c[4] - c[2] + 1), reverse=True)
        _, ex0, ey0, ex1, ey1, main_pts = comps[0]
        eye_mask = [[False] * cw for _ in range(ch)]
        for px, py in main_pts:
            eye_mask[py][px] = True
        ew = max(1, ex1 - ex0)
        eh = max(1, ey1 - ey0)

        for _, c0, r0, c1, r1, pts in comps[1:]:
            if r1 < ey0 - int(eh * 0.08):
                continue
            if r1 <= ey0 + int(eh * 0.05) and (c1 - c0) > (r1 - r0) * 3.0:
                continue
            if r0 > ey1 + int(eh * 0.16):
                continue
            if c1 < ex0 - int(ew * 0.12) or c0 > ex1 + int(ew * 0.12):
                continue
            for px, py in pts:
                eye_mask[py][px] = True

        # 2. Detect true white sclera (bright neutral/cool white, never warm peach skin)
        sclera_cand = [[False] * cw for _ in range(ch)]
        sclera_pts: list[tuple[int, int]] = []
        for y in range(ey0, ey1 + 1):
            for x in range(ex0, ex1 + 1):
                if not eye_mask[y][x]:
                    continue
                r, g, b = mp[x, y]
                if lum_map[y][x] >= 182 and sat_map[y][x] <= 0.20 and (r - b) <= 18 and b >= sb + 4:
                    sclera_cand[y][x] = True
                    sclera_pts.append((x, y))

        if len(sclera_pts) >= 20:
            sc_xs = sorted(p[0] for p in sclera_pts)
            sc_ys = sorted(p[1] for p in sclera_pts)
            ball_x0 = sc_xs[int(len(sc_xs) * 0.02)]
            ball_x1 = sc_xs[int(len(sc_xs) * 0.98)]
            ball_y0 = sc_ys[int(len(sc_ys) * 0.03)]
            ball_y1 = sc_ys[int(len(sc_ys) * 0.97)]
            ball_cx = (ball_x0 + ball_x1) * 0.5
            ball_cy = (ball_y0 + ball_y1) * 0.5
        else:
            ball_x0, ball_x1 = ex0 + int(ew * 0.15), ex1 - int(ew * 0.15)
            ball_y0, ball_y1 = ey0 + int(eh * 0.22), ey1 - int(eh * 0.08)
            ball_cx, ball_cy = (ball_x0 + ball_x1) * 0.5, (ball_y0 + ball_y1) * 0.5
        ball_w = max(8.0, float(ball_x1 - ball_x0))
        ball_h = max(8.0, float(ball_y1 - ball_y0))

        # Clip eye_mask ceiling strictly to the anatomical socket above the eyeball
        sock_y0 = max(ey0, int(ball_y0 - ball_h * 0.62))
        sock_y1 = min(ey1, int(ball_y1 + ball_h * 0.35))
        sock_x0 = max(ex0, int(ball_x0 - ball_w * 0.36))
        sock_x1 = min(ex1, int(ball_x1 + ball_w * 0.36))
        for y in range(ch):
            for x in range(sx0, sx1):
                if eye_mask[y][x] and (y < sock_y0 or y > sock_y1 or x < sock_x0 or x > sock_x1):
                    eye_mask[y][x] = False

        # 3. Sample TRUE eyelash RGB directly above the white sclera flanks (zero iris/bangs bias!)
        lash_samples: list[tuple[float, tuple[int, int, int]]] = []
        y_l0 = max(sock_y0, int(ball_y0 - ball_h * 0.48))
        y_l1 = min(sock_y1, int(ball_y0 + ball_h * 0.12))
        for y in range(y_l0, y_l1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if not eye_mask[y][x] or sclera_cand[y][x]:
                    continue
                if abs(x - ball_cx) < ball_w * 0.18:
                    continue
                if lum_map[y][x] < 95:
                    lash_samples.append((lum_map[y][x], mp[x, y]))
        if len(lash_samples) < 12:
            for y in range(y_l0, y_l1 + 1):
                for x in range(sock_x0, sock_x1 + 1):
                    if eye_mask[y][x] and not sclera_cand[y][x] and lum_map[y][x] < 105:
                        lash_samples.append((lum_map[y][x], mp[x, y]))
        if lash_samples:
            lash_samples.sort(key=lambda t: t[0])
            top_dark = lash_samples[: max(10, len(lash_samples) // 2)]
            lr = sorted(p[1][0] for p in top_dark)[len(top_dark) // 2]
            lg = sorted(p[1][1] for p in top_dark)[len(top_dark) // 2]
            lb = sorted(p[1][2] for p in top_dark)[len(top_dark) // 2]
            lash_rgb = (lr, lg, lb)
        else:
            lash_rgb = (56, 34, 38)

        # 4. Flood-fill upper eyelash arch & outer lash wings without invading the iris!
        # Use symmetric `ball_y0` for the arch reference so partial bang overlap on one side
        # never tilts the arch cutoff between left and right eyes.
        lash_mask = [[False] * cw for _ in range(ch)]
        lq: deque[tuple[int, int]] = deque()
        arch_apex_y = float(ball_y0) - ball_h * 0.22
        flank_top_y = float(ball_y0) + ball_h * 0.04

        def arch_cut_y(x: int) -> float:
            t = (x - ball_cx) / max(1.0, ball_w * 0.5)
            return arch_apex_y + (flank_top_y - arch_apex_y) * min(1.3, t * t)

        def lash_dist(x: int, y: int) -> float:
            r, g, b = mp[x, y]
            return math.sqrt((r - lash_rgb[0]) ** 2 + (g - lash_rgb[1]) ** 2 + (b - lash_rgb[2]) ** 2)

        for x in range(sock_x0, sock_x1 + 1):
            in_center = abs(x - ball_cx) < ball_w * 0.34
            max_y = int(arch_cut_y(x) + (ball_h * 0.06 if in_center else ball_h * 0.24))
            for y in range(sock_y0, min(sock_y1 + 1, max_y)):
                if not eye_mask[y][x]:
                    continue
                if sclera_cand[y][x]:
                    break
                dl = lash_dist(x, y)
                lum = lum_map[y][x]
                if in_center:
                    if (lum < 88 and dl < 44.0) or (y < arch_apex_y - 2 and lum < 150 and dl < 88.0):
                        if not lash_mask[y][x]:
                            lash_mask[y][x] = True
                            lq.append((x, y))
                    else:
                        break
                else:
                    if (lum < 128 and dl < 64.0) or (y < flank_top_y and lum < 165):
                        if not lash_mask[y][x]:
                            lash_mask[y][x] = True
                            lq.append((x, y))
                    else:
                        break

        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if eye_mask[y][x] and (x < ball_x0 + ball_w * 0.03 or x > ball_x1 - ball_w * 0.03):
                    if not sclera_cand[y][x] and lum_map[y][x] < 170:
                        if not lash_mask[y][x]:
                            lash_mask[y][x] = True
                            lq.append((x, y))

        while lq:
            cx, cy = lq.popleft()
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nx2, ny2 = cx + dx, cy + dy
                if sock_x0 <= nx2 <= sock_x1 and sock_y0 <= ny2 <= sock_y1 and eye_mask[ny2][nx2] and not lash_mask[ny2][nx2]:
                    if sclera_cand[ny2][nx2]:
                        continue
                    in_center = abs(nx2 - ball_cx) < ball_w * 0.34
                    cut_y = arch_cut_y(nx2)
                    dl = lash_dist(nx2, ny2)
                    lum = lum_map[ny2][nx2]
                    if in_center:
                        if ny2 <= cut_y + ball_h * 0.06 and lum < 86 and dl < 42.0:
                            lash_mask[ny2][nx2] = True
                            lq.append((nx2, ny2))
                        elif ny2 < cut_y - 2 and lum < 155 and dl < 92.0:
                            lash_mask[ny2][nx2] = True
                            lq.append((nx2, ny2))
                    else:
                        if ny2 <= ball_cy + ball_h * 0.18 and lum < 125 and dl < 62.0:
                            lash_mask[ny2][nx2] = True
                            lq.append((nx2, ny2))
                        elif ny2 <= flank_top_y and lum < 170 and dl < 100.0:
                            lash_mask[ny2][nx2] = True
                            lq.append((nx2, ny2))

        # 5. Fit clean iris ellipse from non-sclera, non-lash interior pixels
        iris_xs: list[int] = []
        iris_ys: list[int] = []
        for y in range(max(sock_y0, int(arch_apex_y - 2)), min(sock_y1 + 1, int(ball_y1 + ball_h * 0.14))):
            for x in range(max(sock_x0, int(ball_x0 + ball_w * 0.10)), min(sock_x1 + 1, int(ball_x1 - ball_w * 0.10))):
                if eye_mask[y][x] and not lash_mask[y][x] and not sclera_cand[y][x]:
                    if y > ball_y1 + ball_h * 0.06 and lash_dist(x, y) < 55 and lum_map[y][x] < 115:
                        continue
                    iris_xs.append(x)
                    iris_ys.append(y)

        if len(iris_xs) >= 20:
            iris_xs.sort()
            iris_ys.sort()
            ix_lo = iris_xs[int(len(iris_xs) * 0.02)]
            ix_hi = iris_xs[int(len(iris_xs) * 0.98)]
            iy_lo = iris_ys[int(len(iris_ys) * 0.02)]
            iy_hi = iris_ys[int(len(iris_ys) * 0.98)]
            icx = (ix_lo + ix_hi) * 0.5
            icy = (iy_lo + iy_hi) * 0.5
            irx = max(6.0, (ix_hi - ix_lo) * 0.52)
            iry = max(8.0, (iy_hi - iy_lo) * 0.52)
        else:
            icx, icy = ball_cx, ball_cy
            irx, iry = ball_w * 0.30, ball_h * 0.45

        measured_eyes.append(
            {
                "cx": icx / cw,
                "cy": icy / ch,
                "rx": irx / cw,
                "ry": iry / ch,
                "ballRx": (ball_w * 0.5) / cw,
                "ballRy": (ball_h * 0.5) / ch,
                "ballCy": ball_cy / ch,
            }
        )

        # 6. Per-column upper lash floor so sclera never pokes above upper lash
        col_lash_bot: dict[int, int] = {}
        for x in range(sock_x0, sock_x1 + 1):
            top_l = -1
            for y in range(sock_y0, int(ball_cy) + 1):
                if lash_mask[y][x]:
                    top_l = y
                elif top_l >= 0:
                    break
            col_lash_bot[x] = top_l

        # 7. Final 3-way pixel assignment (lash / iris / sclera)
        for y in range(sock_y0, sock_y1 + 1):
            for x in range(sock_x0, sock_x1 + 1):
                if not eye_mask[y][x]:
                    continue
                alpha = alpha_map[y][x]
                if alpha <= 2:
                    continue
                r, g, b = mp[x, y]
                dx = (x - icx) / max(1.0, irx)
                dy = (y - icy) / max(1.0, iry)
                d_iris = math.hypot(dx, dy)

                if lash_mask[y][x]:
                    lp[x, y] = (r, g, b, alpha)
                elif d_iris <= 1.04:
                    is_catchlight = lum_map[y][x] > 215 and d_iris < 0.88
                    if sclera_cand[y][x] and not is_catchlight and d_iris > 0.78:
                        sp[x, y] = (r, g, b, alpha)
                    else:
                        ip[x, y] = (r, g, b, alpha)
                        if y >= col_lash_bot.get(x, -1):
                            sp[x, y] = (248, 248, 253, alpha)
                elif sclera_cand[y][x]:
                    if y >= col_lash_bot.get(x, -1):
                        sp[x, y] = (r, g, b, alpha)
                else:
                    if lum_map[y][x] < 180:
                        lp[x, y] = (r, g, b, alpha)

        # 8. Solid clean sclera backfill behind the iris inside eyeball opening
        y_sc_min = max(sock_y0, int(min(ball_y0, icy - iry * 0.96)))
        y_sc_max = min(sock_y1, int(max(ball_y1, icy + iry * 0.96)))
        for y in range(y_sc_min, y_sc_max + 1):
            row_xs = [x for x in range(sock_x0, sock_x1 + 1) if sp[x, y][3] > 80]
            if len(row_xs) >= 2:
                rx_lo, rx_hi = row_xs[0], row_xs[-1]
                for x in range(rx_lo, rx_hi + 1):
                    if not lash_mask[y][x] and y >= col_lash_bot.get(x, -1) and sp[x, y][3] < 235:
                        sp[x, y] = (248, 248, 253, 255)

    if return_metrics:
        return sclera, iris, lash, _compute_eye_metrics_summary(measured_eyes, eye_box)
    return sclera, iris, lash


def clean_eye_expression_layer(
    expr_img: Image.Image,
    eye_metrics: dict | None = None,
    keep_open_eye: bool = False,
) -> Image.Image:
    """
    Strip stray bang-edge halos, outer-cheek fringes, and eyebrow bars from
    `eyes_blink` / `eyes_happy` / `eyes_shock` / `eyes_smug` diff layers by
    keeping only pixels inside each measured eye's anatomical socket window.
    When `keep_open_eye=True` (used for shock/smug open-eye swaps), retains full
    white sclera, shrunk pupils, and irises inside each socket ellipse instead
    of collapsing to a single dark eyelash curve.
    """
    rgba = expr_img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    eyes = (eye_metrics or {}).get("eyes") or []

    # Build left/right socket boxes from measured open eyes
    boxes: list[tuple[int, int, int, int]] = []
    for side in (0, 1):
        if side < len(eyes):
            e = eyes[side]
            cx = e["cx"] * w
            cy = e.get("ballCy", e["cy"]) * h
            rx = max(w * 0.11, e.get("ballRx", e["rx"] * 1.35) * w)
            ry = max(h * 0.22, e.get("ballRy", e["ry"] * 1.15) * h)
            x0 = max(0 if side == 0 else int(w * 0.52), int(cx - rx * 1.55))
            x1 = min(int(w * 0.48) if side == 0 else w - 1, int(cx + rx * 1.55))
            y0 = max(0, int(cy - ry * (1.28 if keep_open_eye else 1.15)))
            y1 = min(h - 1, int(cy + ry * (1.28 if keep_open_eye else 1.20)))
        else:
            x0 = int(w * (0.06 if side == 0 else 0.56))
            x1 = int(w * (0.44 if side == 0 else 0.94))
            y0 = int(h * (0.14 if keep_open_eye else 0.22))
            y1 = int(h * (0.94 if keep_open_eye else 0.88))
        boxes.append((x0, y0, x1, y1))

    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    op = out.load()

    if keep_open_eye:
        for x0, y0, x1, y1 in boxes:
            cx_box = (x0 + x1) * 0.5
            cy_box = (y0 + y1) * 0.5
            rx_box = max(1.0, (x1 - x0) * 0.5)
            ry_box = max(1.0, (y1 - y0) * 0.5)
            for y in range(y0, y1 + 1):
                ny = (y - cy_box) / ry_box
                for x in range(x0, x1 + 1):
                    nx = (x - cx_box) / rx_box
                    # Soft superellipse socket mask keeps wide shocked eyes + pupils
                    # while trimming stray eyebrow corners or outer hair specks
                    if (nx * nx) * 0.92 + (ny * ny) * 0.96 > 1.18:
                        continue
                    if px[x, y][3] > 12:
                        op[x, y] = px[x, y]
        return out

    for x0, y0, x1, y1 in boxes:
        # Step A: find true dark closed/happy eyelash core pixels (lum < 145)
        # Step B: keep only pixels within 3px of that dark lash core (plus eyelid crease
        # directly above the lash arch) — completely eliminates vertical side-hair shadows
        # and stray bang tips!
        cx_box = (x0 + x1) * 0.5
        rx_box = max(1.0, (x1 - x0) * 0.5)
        dark_core = [[False] * w for _ in range(h)]
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                r, g, b, a = px[x, y]
                if a <= 35:
                    continue
                lum = 0.299 * r + 0.587 * g + 0.114 * b
                # Ignore hair-edge slivers at the extreme top-inner or outer borders
                if y < y0 + int((y1 - y0) * 0.16) and abs(x - cx_box) > rx_box * 0.65:
                    continue
                if lum < 142.0:
                    dark_core[y][x] = True

        # Keep largest horizontal lash component (+ immediate eyelid crease above it)
        vis = [[False] * w for _ in range(h)]
        comps: list[tuple[int, int, int, int, int, list[tuple[int, int]]]] = []
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                if vis[y][x] or not dark_core[y][x]:
                    continue
                q: deque[tuple[int, int]] = deque([(x, y)])
                vis[y][x] = True
                pts: list[tuple[int, int]] = []
                mnx = mxx = x
                mny = mxy = y
                while q:
                    cx, cy = q.popleft()
                    pts.append((cx, cy))
                    if cx < mnx:
                        mnx = cx
                    if cx > mxx:
                        mxx = cx
                    if cy < mny:
                        mny = cy
                    if cy > mxy:
                        mxy = cy
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)):
                        nx2, ny2 = cx + dx, cy + dy
                        if x0 <= nx2 <= x1 and y0 <= ny2 <= y1 and not vis[ny2][nx2] and dark_core[ny2][nx2]:
                            vis[ny2][nx2] = True
                            q.append((nx2, ny2))
                if len(pts) >= 12:
                    comps.append((len(pts), mnx, mny, mxx, mxy, pts))
        if not comps:
            continue
        # Score by area * horizontal width (always selects the main closed/happy eyelash arc!)
        comps.sort(key=lambda c: c[0] * (c[3] - c[1] + 1), reverse=True)
        _, lx0, ly0, lx1, ly1, main_pts = comps[0]
        keep = [[False] * w for _ in range(h)]
        for px2, py2 in main_pts:
            keep[py2][px2] = True

        # Include subtle eyelid crease directly centered above the main lash arc (not stray bang tips)
        lw = max(1, lx1 - lx0)
        lh = max(1, ly1 - ly0)
        for y in range(max(y0, ly0 - int(lh * 1.15)), min(y1 + 1, ly1 + int(lh * 0.35))):
            for x in range(max(x0, lx0 + int(lw * 0.08)), min(x1 + 1, lx1 - int(lw * 0.08))):
                r, g, b, a = px[x, y]
                if a > 30 and (0.299 * r + 0.587 * g + 0.114 * b) < 175.0:
                    # Only horizontal crease pixels well inside the arch width
                    if y < ly0 - 2 and y >= ly0 - int(lh * 0.95):
                        keep[y][x] = True

        # Dilate kept lash core by 3px to preserve smooth anti-aliased edges around eyelashes
        for y in range(max(y0, ly0 - int(lh * 1.15)), min(y1 + 1, ly1 + int(lh * 0.55))):
            for x in range(max(x0, lx0 - 4), min(x1 + 1, lx1 + 5)):
                if px[x, y][3] <= 12:
                    continue
                near = False
                for dy in range(-3, 4):
                    ny2 = y + dy
                    if 0 <= ny2 < h:
                        for dx in range(-3, 4):
                            nx2 = x + dx
                            if 0 <= nx2 < w and keep[ny2][nx2]:
                                near = True
                                break
                    if near:
                        break
                if near:
                    op[x, y] = px[x, y]
    return out


def sample_lineart_color(lash_img: Image.Image, fallback: tuple[int, int, int] = (72, 48, 68)) -> tuple[int, int, int]:
    """Sample median dark lineart color from extracted eyelashes so procedural expressions match any art style."""
    rgba = lash_img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    rs: list[int] = []
    gs: list[int] = []
    bs: list[int] = []
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a > 160:
                lum = 0.299 * r + 0.587 * g + 0.114 * b
                if lum < 125:
                    rs.append(r)
                    gs.append(g)
                    bs.append(b)
    if len(rs) < 12:
        return fallback
    rs.sort()
    gs.sort()
    bs.sort()
    mid = len(rs) // 2
    return (rs[mid], gs[mid], bs[mid])


def draw_blink_eyes(
    size: tuple[int, int] = (128, 64),
    line_rgb: tuple[int, int, int] = (72, 48, 68),
    eye_metrics: dict | None = None,
) -> Image.Image:
    """
    Supersampled crisp closed/sleepy anime eyelashes matching the character's lineart palette
    and aligned to the exact measured left & right eyeball centers inside `eye_box`.
    """
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    lr, lg, lb = line_rgb
    col = (lr, lg, lb, 255)
    soft = (min(255, lr + 42), min(255, lg + 36), min(255, lb + 38), 175)

    eyes = (eye_metrics or {}).get("eyes")
    for idx, sign in enumerate((-1, 1)):
        if eyes and len(eyes) == 2:
            em = eyes[idx]
            cx = int(w * em["cx"])
            cy = int(h * min(0.82, max(0.24, em["cy"] + 0.04)))
            rx = int(w * max(0.10, min(0.18, em.get("ballRx", 0.13) * 1.15)))
            ry = int(h * max(0.08, min(0.15, em.get("ry", 0.22) * 0.48)))
        else:
            cx = int(w * (0.5 + sign * 0.27))
            cy = int(h * 0.58)
            rx = int(w * 0.14)
            ry = int(h * 0.12)
        # Gentle downward closed-eyelash curve
        pts = []
        for i in range(25):
            t = -1.0 + 2.0 * (i / 24.0)
            px = cx + t * rx
            py = cy + (1.0 - t * t) * ry * 0.75
            pts.append((px, py))
        d.line(pts, fill=col, width=int(5.2 * s), joint="curve")
        # Outer lash flick
        ox = cx + sign * rx
        oy = cy + 2 * s
        d.line([(ox, oy), (ox + sign * 7 * s, oy - 5 * s)], fill=col, width=int(4.0 * s))
        # Subtle eyelid crease above
        cpts = [(p[0], p[1] - 10 * s) for p in pts[4:-4]]
        d.line(cpts, fill=soft, width=int(2.0 * s), joint="curve")

    return img.resize(size, Image.Resampling.LANCZOS)


def draw_mouth_surprised(
    size: tuple[int, int] = (64, 64),
    line_rgb: tuple[int, int, int] = (88, 56, 74),
) -> Image.Image:
    """Cute small anime surprised 'o' mouth."""
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx, cy = w // 2, int(h * 0.50)
    rx, ry = int(w * 0.13), int(h * 0.17)
    d.ellipse(
        [cx - rx, cy - ry, cx + rx, cy + ry],
        fill=(228, 134, 152, 245),
        outline=(line_rgb[0], line_rgb[1], line_rgb[2], 255),
        width=int(2.2 * s),
    )
    # Soft inner pink highlight
    d.ellipse([cx - rx * 0.55, cy + ry * 0.05, cx + rx * 0.55, cy + ry * 0.72], fill=(248, 178, 190, 230))
    return img.resize(size, Image.Resampling.LANCZOS)


def draw_mouth_shy(
    size: tuple[int, int] = (64, 64),
    line_rgb: tuple[int, int, int] = (92, 58, 76),
) -> Image.Image:
    """Cute wavy anime cat-pout ':3' / shy squiggle mouth."""
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx, cy = w // 2, int(h * 0.50)
    pts = []
    for i in range(33):
        t = -1.0 + 2.0 * (i / 32.0)
        px = cx + t * (w * 0.19)
        py = cy + math.sin(t * math.pi * 1.5) * (h * 0.055) + (t * t) * (h * 0.03)
        pts.append((px, py))
    d.line(pts, fill=(line_rgb[0], line_rgb[1], line_rgb[2], 255), width=int(2.6 * s), joint="curve")
    return img.resize(size, Image.Resampling.LANCZOS)


def draw_blush(size=(128, 64)) -> Image.Image:
    """Soft glowing anime cheek blush (alpha-only blur to avoid dark RGB halos)."""
    s = 2
    w, h = size[0] * s, size[1] * s
    mask = Image.new("L", (w, h), 0)
    md = ImageDraw.Draw(mask)

    for sign in (-1, 1):
        cx = int(w * (0.5 + sign * 0.30))
        cy = int(h * 0.52)
        rx = int(w * 0.16)
        ry = int(h * 0.23)
        md.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=150)
    mask = mask.filter(ImageFilter.GaussianBlur(radius=10 * s))

    # Pure rose-pink RGB with blurred alpha -> zero grey/black halo!
    img = Image.new("RGBA", (w, h), (255, 134, 158, 0))
    img.putalpha(mask)

    # Crisp subtle anime blush hatch lines on top
    lines = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ld = ImageDraw.Draw(lines)
    for sign in (-1, 1):
        cx = int(w * (0.5 + sign * 0.30))
        cy = int(h * 0.52)
        for k in (-1, 0, 1):
            lx = cx + k * 7 * s
            ld.line([(lx - 2 * s, cy + 4 * s), (lx + 2 * s, cy - 4 * s)], fill=(242, 114, 142, 155), width=2 * s)
    img.alpha_composite(lines)

    return img.resize(size, Image.Resampling.LANCZOS)


def draw_particle_heart(size=(32, 32)) -> Image.Image:
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pts = []
    for i in range(60):
        t = (i / 60.0) * math.tau
        hx = 16 * (math.sin(t) ** 3)
        hy = -(13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t))
        pts.append((w * 0.5 + hx * (w * 0.025), h * 0.52 + hy * (h * 0.025)))
    d.polygon(pts, fill=(255, 118, 158, 255), outline=(255, 226, 236, 255))
    # Tiny specular shine dot
    d.ellipse([w * 0.28, h * 0.28, w * 0.40, h * 0.40], fill=(255, 240, 246, 220))
    return img.resize(size, Image.Resampling.LANCZOS)


def draw_particle_star(size=(32, 32)) -> Image.Image:
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pts = []
    for i in range(8):
        ang = (i / 8.0) * math.tau - math.pi * 0.5
        rad = (w * 0.44) if (i % 2 == 0) else (w * 0.14)
        pts.append((w * 0.5 + math.cos(ang) * rad, h * 0.5 + math.sin(ang) * rad))
    d.polygon(pts, fill=(255, 228, 128, 255), outline=(255, 250, 220, 255))
    return img.resize(size, Image.Resampling.LANCZOS)


def save_dual_density(img: Image.Image, size_1x: tuple[int, int], out_1x: Path, out_2x: Path, name: str):
    """Save power-of-two 1x PNG (StopWatch) and optional @2x PNG (Tab5)."""
    p1 = img.resize(size_1x, Image.Resampling.LANCZOS)
    p1.save(out_1x / name, "PNG")
    # 2x capped at 512x512 (PocketJS TEX_MAX_DIM = 512)
    w2 = min(512, size_1x[0] * 2)
    h2 = min(512, size_1x[1] * 2)
    if w2 == size_1x[0] * 2 and h2 == size_1x[1] * 2:
        p2 = img.resize((w2, h2), Image.Resampling.LANCZOS)
        stem, ext = os.path.splitext(name)
        p2.save(out_2x / f"{stem}@2x{ext}", "PNG")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-dir", default="assets/raw")
    ap.add_argument("--name", default="mika")
    ap.add_argument("--out-dir", default="assets/characters/mika")
    args = ap.parse_args()

    raw_dir = Path(args.raw_dir)
    out_dir = Path(args.out_dir)
    out_1x = out_dir / "images"
    out_2x = out_dir / "images_2x"
    out_1x.mkdir(parents=True, exist_ok=True)
    out_2x.mkdir(parents=True, exist_ok=True)

    def load_raw(stem: str) -> Image.Image:
        for ext in (".png", ".jpg", ".jpeg"):
            p = raw_dir / f"{args.name}_{stem}{ext}"
            if p.exists():
                return Image.open(p).convert("RGB")
        raise FileNotFoundError(f"Missing raw layer {args.name}_{stem}.(png|jpg) in {raw_dir}")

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
    print(f"   Master resolution: {W}x{H}")

    print("2. Chroma-keying & despilling full structural layers...")
    rgba_hair_back = chromakey_despill(raw_hair_back)
    rgba_body = chromakey_despill(raw_body)
    rgba_head = chromakey_despill(raw_head)
    rgba_sides = chromakey_despill(raw_sides)
    rgba_front = chromakey_despill(raw_front)
    rgba_acc_full = chromakey_despill(raw_acc)

    # Split symmetrical cheek side locks cleanly at x = W // 2
    rgba_hair_left = rgba_sides.crop((0, 0, W // 2, H))
    rgba_hair_right = rgba_sides.crop((W // 2, 0, W, H))
    # Accessory sits cleanly in the top half (y: 0..H//2)
    rgba_acc_top = rgba_acc_full.crop((0, 0, W, H // 2))

    # Exact fractional boxes matching Live2DStage.tsx (on 352x352 stage):
    #   Eyes:  left=106, top=146, w=140, h=54  -> x: 0.3011..0.6989, y: 0.4148..0.5682
    #   Mouth: left=148, top=200, w=56,  h=40  -> x: 0.4205..0.5795, y: 0.5682..0.6818
    eye_box = (106 / STAGE_PX, 146 / STAGE_PX, (106 + 140) / STAGE_PX, (146 + 54) / STAGE_PX)
    mouth_box = (148 / STAGE_PX, 200 / STAGE_PX, (148 + 56) / STAGE_PX, (200 + 40) / STAGE_PX)

    print("3. Extracting pixel-aligned eyes & expressions from master + happy reference...")
    eye_sclera, eye_iris, eye_lash = make_sclera_iris_lash(raw_master, raw_head, eye_box)
    eyes_happy = extract_diff_layer(raw_happy, raw_head, eye_box, threshold_lo=16.0, threshold_hi=45.0)
    eyes_blink = draw_blink_eyes((128, 64))

    mouth_calm = extract_diff_layer(raw_master, raw_head, mouth_box, threshold_lo=14.0, threshold_hi=36.0)
    mouth_happy = extract_diff_layer(raw_happy, raw_head, mouth_box, threshold_lo=14.0, threshold_hi=38.0)
    mouth_surprised = draw_mouth_surprised((64, 64))
    mouth_shy = draw_mouth_shy((64, 64))
    blush = draw_blush((128, 64))
    p_heart = draw_particle_heart((32, 32))
    p_star = draw_particle_star((32, 32))

    print("4. Baking power-of-two RGBA8888 PNGs (1x StopWatch + @2x Tab5)...")
    exports = [
        ("mika_hair_back.png", rgba_hair_back, (256, 256)),
        ("mika_body.png", rgba_body, (256, 256)),
        ("mika_head_base.png", rgba_head, (256, 256)),
        ("mika_hair_left.png", rgba_hair_left, (128, 256)),
        ("mika_hair_right.png", rgba_hair_right, (128, 256)),
        ("mika_hair_front.png", rgba_front, (256, 256)),
        ("mika_accessory.png", rgba_acc_top, (256, 128)),
        ("mika_eye_sclera.png", eye_sclera, (128, 64)),
        ("mika_eye_iris.png", eye_iris, (128, 64)),
        ("mika_eye_lash.png", eye_lash, (128, 64)),
        ("mika_eyes_happy.png", eyes_happy, (128, 64)),
        ("mika_eyes_blink.png", eyes_blink, (128, 64)),
        ("mika_mouth_calm.png", mouth_calm, (64, 64)),
        ("mika_mouth_happy.png", mouth_happy, (64, 64)),
        ("mika_mouth_surprised.png", mouth_surprised, (64, 64)),
        ("mika_mouth_shy.png", mouth_shy, (64, 64)),
        ("mika_blush.png", blush, (128, 64)),
        ("particle_heart.png", p_heart, (32, 32)),
        ("particle_star.png", p_star, (32, 32)),
    ]

    images_manifest = {}
    total_psram_1x = 0
    for fname, im, sz in exports:
        save_dual_density(im, sz, out_1x, out_2x, fname)
        images_manifest[f"images/{fname}"] = {"psm": 3, "linear": True}
        total_psram_1x += sz[0] * sz[1] * 4

    (out_dir / "images.json").write_text(json.dumps(images_manifest, indent=2) + "\n")

    rig_meta = {
        "name": args.name,
        "stageSize": STAGE_PX,
        "psramBytes1x": total_psram_1x,
        "layers": [fname for fname, _, _ in exports],
        "anchors": {
            "eyes": {"left": 106, "top": 146, "width": 140, "height": 54},
            "mouth": {"left": 148, "top": 200, "width": 56, "height": 40},
            "blush": {"left": 112, "top": 176, "width": 128, "height": 44},
            "accessory": {"left": 0, "top": 0, "width": 352, "height": 176},
        },
    }
    (out_dir / "rig.json").write_text(json.dumps(rig_meta, indent=2) + "\n")

    # 5. Render verification composite (re-stacking the baked 1x layers exactly as Live2DStage.tsx does!)
    print("5. Rendering verification composite & layer grid...")
    comp_calm = Image.new("RGBA", (STAGE_PX, STAGE_PX), (18, 20, 38, 255))
    comp_happy = Image.new("RGBA", (STAGE_PX, STAGE_PX), (28, 18, 38, 255))

    def paste_scaled(canvas: Image.Image, fname: str, box: tuple[int, int, int, int]):
        im = Image.open(out_1x / fname).convert("RGBA").resize((box[2], box[3]), Image.Resampling.LANCZOS)
        canvas.alpha_composite(im, (box[0], box[1]))

    for canvas, is_happy in ((comp_calm, False), (comp_happy, True)):
        paste_scaled(canvas, "mika_hair_back.png", (0, 0, STAGE_PX, STAGE_PX))
        paste_scaled(canvas, "mika_body.png", (0, 0, STAGE_PX, STAGE_PX))
        paste_scaled(canvas, "mika_head_base.png", (0, 0, STAGE_PX, STAGE_PX))
        if is_happy:
            paste_scaled(canvas, "mika_blush.png", (112, 176, 128, 44))
            paste_scaled(canvas, "mika_eyes_happy.png", (106, 146, 140, 54))
            paste_scaled(canvas, "mika_mouth_happy.png", (148, 200, 56, 40))
        else:
            paste_scaled(canvas, "mika_eye_sclera.png", (106, 146, 140, 54))
            paste_scaled(canvas, "mika_eye_iris.png", (106, 146, 140, 54))
            paste_scaled(canvas, "mika_eye_lash.png", (106, 146, 140, 54))
            paste_scaled(canvas, "mika_mouth_calm.png", (148, 200, 56, 40))
        paste_scaled(canvas, "mika_hair_left.png", (0, 0, STAGE_PX // 2, STAGE_PX))
        paste_scaled(canvas, "mika_hair_right.png", (STAGE_PX // 2, 0, STAGE_PX // 2, STAGE_PX))
        paste_scaled(canvas, "mika_hair_front.png", (0, 0, STAGE_PX, STAGE_PX))
        paste_scaled(canvas, "mika_accessory.png", (0, 0, STAGE_PX, STAGE_PX // 2))

    # Side-by-side calm + happy composite verification image
    preview = Image.new("RGBA", (STAGE_PX * 2 + 24, STAGE_PX + 16), (10, 12, 22, 255))
    preview.alpha_composite(comp_calm, (8, 8))
    preview.alpha_composite(comp_happy, (STAGE_PX + 16, 8))
    preview.save(out_dir / "preview_composite.png", "PNG")

    # 4x2 grid of separated structural layers on dark checkerboard
    grid_layers = [
        ("hair_back", "mika_hair_back.png"),
        ("body", "mika_body.png"),
        ("head_base", "mika_head_base.png"),
        ("eye_iris", "mika_eye_iris.png"),
        ("hair_left", "mika_hair_left.png"),
        ("hair_right", "mika_hair_right.png"),
        ("hair_front", "mika_hair_front.png"),
        ("accessory", "mika_accessory.png"),
    ]
    cell = 180
    grid = Image.new("RGBA", (cell * 4, cell * 2), (16, 18, 30, 255))
    for idx, (label, fname) in enumerate(grid_layers):
        gx = (idx % 4) * cell
        gy = (idx // 4) * cell
        im = Image.open(out_1x / fname).convert("RGBA")
        im.thumbnail((cell - 16, cell - 16), Image.Resampling.LANCZOS)
        ox = gx + (cell - im.width) // 2
        oy = gy + (cell - im.height) // 2
        grid.alpha_composite(im, (ox, oy))
    grid.save(out_dir / "preview_layers_grid.png", "PNG")

    print(
        f"Done! Baked {len(exports)} power-of-two RGBA8888 layers "
        f"(total 1x PSRAM = {total_psram_1x / (1024 * 1024):.2f} MiB)."
    )


if __name__ == "__main__":
    main()
