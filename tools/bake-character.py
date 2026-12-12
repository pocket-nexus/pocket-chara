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


def extract_diff_layer(
    expr_img: Image.Image,
    base_img: Image.Image,
    box_frac: tuple[float, float, float, float],
    threshold_lo: float = 14.0,
    threshold_hi: float = 42.0,
    mask_fn=None,
) -> Image.Image:
    """Extract pixels inside `box_frac` that differ from `base_img` (skin-inpainted head base)."""
    w, h = expr_img.size
    x0 = int(round(box_frac[0] * w))
    y0 = int(round(box_frac[1] * h))
    x1 = int(round(box_frac[2] * w))
    y1 = int(round(box_frac[3] * h))
    cw, ch = x1 - x0, y1 - y0

    e_crop = expr_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    ep = e_crop.load()
    bp = b_crop.load()

    out = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    op = out.load()

    key_rgb, key_mode = detect_chroma_key(expr_img)
    base_key_rgb, base_key_mode = detect_chroma_key(base_img)

    # Soft elliptical edge feather so outer boundary never shows a hard rectangle cut
    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            r, g, b = ep[x, y]
            br, bg_c, bb = bp[x, y]
            # Ignore any chroma background pixels
            if key_mode != "custom" and _chroma_excess(r, g, b, key_rgb, key_mode) > 40:
                continue
            if base_key_mode != "custom" and _chroma_excess(br, bg_c, bb, base_key_rgb, base_key_mode) > 40:
                continue
            diff = math.sqrt((r - br) ** 2 + (g - bg_c) ** 2 + (b - bb) ** 2)
            if diff <= threshold_lo:
                continue
            a = min(1.0, (diff - threshold_lo) / max(1.0, threshold_hi - threshold_lo))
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


def make_sclera_iris_lash(
    master_img: Image.Image,
    base_img: Image.Image,
    eye_box: tuple[float, float, float, float],
) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    Color-agnostic Live2D eye decomposition (works for ANY anime eye color:
    blue, red, emerald, gold, amber, brown, violet, black, or heterochromia!).

    Splits open eyes into three Live2D layers:
      1. sclera (clean white eyeball backdrop)
      2. iris (colored iris + pupil + specular catchlights -> tracks finger!)
      3. lash (dark upper/lower eyelashes & crease -> stays fixed over moving iris!)
    """
    w, h = master_img.size
    x0 = int(round(eye_box[0] * w))
    y0 = int(round(eye_box[1] * h))
    x1 = int(round(eye_box[2] * w))
    y1 = int(round(eye_box[3] * h))
    cw, ch = max(2, x1 - x0), max(2, y1 - y0)

    m_crop = master_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    mp = m_crop.load()
    bp = b_crop.load()
    m_key_rgb, m_key_mode = detect_chroma_key(master_img)
    b_key_rgb, b_key_mode = detect_chroma_key(base_img)

    sclera = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    iris = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    lash = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    sp = sclera.load()
    ip = iris.load()
    lp = lash.load()

    # Pass 1: find true left & right eye diff centroids inside each half so
    # characters with wider/narrower inter-pupillary distance align automatically!
    eye_centers: list[tuple[float, float, float, float]] = []
    for side in (0, 1):
        sx0 = 0 if side == 0 else int(cw * 0.54)
        sx1 = int(cw * 0.46) if side == 0 else cw
        sum_x = 0.0
        sum_y = 0.0
        sum_w = 0.0
        xs_hit: list[int] = []
        ys_hit: list[int] = []
        for y in range(int(ch * 0.14), int(ch * 0.90)):
            for x in range(sx0, sx1):
                r, g, b = mp[x, y]
                br, bg_c, bb = bp[x, y]
                if m_key_mode != "custom" and _chroma_excess(r, g, b, m_key_rgb, m_key_mode) > 40:
                    continue
                diff = math.sqrt((r - br) ** 2 + (g - bg_c) ** 2 + (b - bb) ** 2)
                if diff > 26.0:
                    mx = max(r, g, b)
                    mn = min(r, g, b)
                    sat = (mx - mn) / max(1.0, float(mx))
                    lum = 0.299 * r + 0.587 * g + 0.114 * b
                    # Weight colored/dark iris pixels higher than white sclera
                    wt = diff * (1.5 + sat * 2.5 if lum < 215 else 0.4)
                    sum_x += x * wt
                    sum_y += y * wt
                    sum_w += wt
                    xs_hit.append(x)
                    ys_hit.append(y)
        if sum_w > 1.0 and xs_hit:
            cx = sum_x / sum_w
            cy = sum_y / sum_w
            # Anime iris is narrower than the full eye socket width (which includes outer lash wings)
            rx = max(cw * 0.075, min(cw * 0.135, (max(xs_hit) - min(xs_hit)) * 0.25))
            ry = max(ch * 0.20, min(ch * 0.34, (max(ys_hit) - min(ys_hit)) * 0.34))
        else:
            cx = cw * (0.24 if side == 0 else 0.76)
            cy = ch * 0.54
            rx = cw * 0.11
            ry = ch * 0.28
        eye_centers.append((cx, cy, rx, ry))

    # Pass 2: classify each differing pixel inside each eye socket (hue-agnostic!)
    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            if abs(nx) < 0.14:
                continue
            r, g, b = mp[x, y]
            br, bg_c, bb = bp[x, y]
            if m_key_mode != "custom" and _chroma_excess(r, g, b, m_key_rgb, m_key_mode) > 40:
                continue
            if b_key_mode != "custom" and _chroma_excess(br, bg_c, bb, b_key_rgb, b_key_mode) > 40:
                continue
            diff = math.sqrt((r - br) ** 2 + (g - bg_c) ** 2 + (b - bb) ** 2)
            if diff < 12.0:
                continue

            lum = 0.299 * r + 0.587 * g + 0.114 * b
            mx = max(r, g, b)
            mn = min(r, g, b)
            sat = (mx - mn) / max(1.0, float(mx))

            a = min(1.0, (diff - 12.0) / 26.0)
            edge_y = 1.0 - max(0.0, (abs(ny) - 0.86) / 0.14)
            edge_x = 1.0 - max(0.0, (abs(nx) - 0.90) / 0.10)
            a *= max(0.0, min(1.0, edge_x)) * max(0.0, min(1.0, edge_y))
            alpha = int(a * 255.0)
            if alpha <= 2:
                continue

            ecx, ecy, erx, ery = eye_centers[0 if x < cw * 0.5 else 1]
            dx = (x - ecx) / max(1.0, erx)
            dy = (y - ecy) / max(1.0, ery)
            dist_iris = math.hypot(dx, dy)

            # Upper-arc & outer-wing dark low-saturation pixels belong to the fixed eyelash,
            # while saturated colored pixels inside the iris ellipse stay on `eyeIris`!
            is_upper_lash = (lum < 115 and sat < 0.36 and dy < -0.35) or (lum < 125 and dy < -0.78)
            is_outer_lash = lum < 145 and (dist_iris >= 1.04 or abs(dx) > 0.96) and ny < 0.68
            is_warm_dark_lash = lum < 100 and sat < 0.34 and (dist_iris > 0.72 or dy < -0.42)
            # Clean bright low-saturation white inside socket = sclera (unless inner catchlight)
            is_catchlight = lum > 224 and dist_iris < 0.68 and dy > -0.48 and dy < 0.58
            is_sclera_white = (
                lum > 188
                and sat < 0.22
                and not is_catchlight
                and dist_iris < 1.50
                and dy > -0.58
                and abs(dx) < 1.48
            )
            # Saturated iris body (any hue!) or dark central pupil inside iris ellipse
            is_colored_iris = (
                sat >= 0.16
                and dist_iris < 1.02
                and not is_upper_lash
                and not is_warm_dark_lash
                and dy > -0.75
            )
            is_dark_pupil = lum < 120 and dist_iris < 0.72 and not is_upper_lash

            if is_colored_iris or is_dark_pupil or is_catchlight:
                ip[x, y] = (r, g, b, alpha)
                # Backfill clean white sclera behind iris so iris gaze travel never exposes skin
                sp[x, y] = (249, 248, 254, alpha)
            elif is_sclera_white:
                sp[x, y] = (r, g, b, alpha)
            elif is_upper_lash or is_outer_lash or is_warm_dark_lash or (lum < 155 and ny < 0.65):
                lp[x, y] = (r, g, b, alpha)

    return sclera, iris, lash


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
                if lum < 135:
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
) -> Image.Image:
    """Supersampled crisp closed/sleepy anime eyelashes matching the character's lineart palette."""
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    lr, lg, lb = line_rgb
    col = (lr, lg, lb, 255)
    soft = (min(255, lr + 42), min(255, lg + 36), min(255, lb + 38), 175)

    for sign in (-1, 1):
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
        d.line(pts, fill=col, width=int(5.5 * s), joint="curve")
        # Outer lash flick
        ox = cx + sign * rx
        oy = cy + 2 * s
        d.line([(ox, oy), (ox + sign * 8 * s, oy - 6 * s)], fill=col, width=int(4.2 * s))
        # Subtle eyelid crease above
        cpts = [(p[0], p[1] - 11 * s) for p in pts[4:-4]]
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
