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
import json
import math
import os
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

STAGE_PX = 352  # Shared logical stage size for both StopWatch & Tab5


def chromakey_despill(img_rgb: Image.Image) -> Image.Image:
    """Remove #00FF00 chromakey green with smooth anti-aliased alpha & full green despill."""
    rgba = img_rgb.convert("RGBA")
    w, h = rgba.size
    src = rgba.load()
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dst = out.load()

    # Character has zero intentional green, so aggressive despill yields razor-clean edges.
    for y in range(h):
        for x in range(w):
            r, g, b, _ = src[x, y]
            mx = r if r >= b else b
            ge = g - mx
            if ge >= 82:
                dst[x, y] = (0, 0, 0, 0)
            elif ge <= 14:
                # Fully opaque character pixel — gently cap any tiny JPEG green bleed
                ng = g if g <= mx + 4 else mx + 4
                dst[x, y] = (r, ng, b, 255)
            else:
                # Smooth edge alpha ramp + full green despill
                t = (82.0 - ge) / (82.0 - 14.0)
                # Slight gamma tighten to remove bright green halo fringes
                alpha = int(max(0.0, min(1.0, t * t * (3.0 - 2.0 * t))) * 255.0)
                ng = mx
                # Un-premultiply slight green lift on dark outlines
                if alpha > 0 and alpha < 245:
                    darken = 0.85 + 0.15 * (alpha / 255.0)
                    nr = int(r * darken)
                    ng2 = int(ng * darken)
                    nb = int(b * darken)
                    dst[x, y] = (nr, ng2, nb, alpha)
                else:
                    dst[x, y] = (r, ng, b, alpha)
    return out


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

    # Soft elliptical edge feather so outer boundary never shows a hard rectangle cut
    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            r, g, b = ep[x, y]
            br, bg, bb = bp[x, y]
            # Ignore any green background pixels
            if g - max(r, b) > 35:
                continue
            if bg - max(br, bb) > 35:
                continue
            diff = math.sqrt((r - br) ** 2 + (g - bg) ** 2 + (b - bb) ** 2)
            if diff <= threshold_lo:
                continue
            a = min(1.0, (diff - threshold_lo) / max(1.0, threshold_hi - threshold_lo))
            # Soft feather in the outer 8% margin
            edge_x = 1.0 - max(0.0, (abs(nx) - 0.88) / 0.12)
            edge_y = 1.0 - max(0.0, (abs(ny) - 0.88) / 0.12)
            a *= max(0.0, min(1.0, edge_x)) * max(0.0, min(1.0, edge_y))
            if mask_fn is not None:
                a *= mask_fn(r, g, b, br, bg, bb, x, y, cw, ch)
            alpha = int(max(0.0, min(1.0, a)) * 255.0)
            if alpha > 2:
                ng = min(g, max(r, b) + 4)
                op[x, y] = (r, ng, b, alpha)
    return out


def make_sclera_iris_lash(
    master_img: Image.Image,
    base_img: Image.Image,
    eye_box: tuple[float, float, float, float],
) -> tuple[Image.Image, Image.Image, Image.Image]:
    """
    Split Mika's real Nano Banana open eyes into three Live2D layers:
      1. sclera (clean white eyeball backdrop)
      2. iris (sparkling sapphire-violet iris + star highlights -> tracks finger!)
      3. lash (crisp dark-plum upper/lower eyelashes -> stays fixed over moving iris!)
    """
    w, h = master_img.size
    x0 = int(round(eye_box[0] * w))
    y0 = int(round(eye_box[1] * h))
    x1 = int(round(eye_box[2] * w))
    y1 = int(round(eye_box[3] * h))
    cw, ch = x1 - x0, y1 - y0

    m_crop = master_img.crop((x0, y0, x1, y1)).convert("RGB")
    b_crop = base_img.crop((x0, y0, x1, y1)).convert("RGB")
    mp = m_crop.load()
    bp = b_crop.load()

    sclera = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    iris = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    lash = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    sp = sclera.load()
    ip = iris.load()
    lp = lash.load()

    # Classify each differing pixel inside the eye band
    for y in range(ch):
        ny = (y / max(1, ch - 1)) * 2.0 - 1.0
        for x in range(cw):
            nx = (x / max(1, cw - 1)) * 2.0 - 1.0
            # Exclude hair bangs in the very center between the two eyes
            if abs(nx) < 0.16:
                continue
            r, g, b = mp[x, y]
            br, bg, bb = bp[x, y]
            if g - max(r, b) > 35 or bg - max(br, bb) > 35:
                continue
            diff = math.sqrt((r - br) ** 2 + (g - bg) ** 2 + (b - bb) ** 2)
            if diff < 12.0:
                continue

            lum = 0.299 * r + 0.587 * g + 0.114 * b
            blueness = b - r
            a = min(1.0, (diff - 12.0) / 26.0)
            edge_y = 1.0 - max(0.0, (abs(ny) - 0.86) / 0.14)
            edge_x = 1.0 - max(0.0, (abs(nx) - 0.90) / 0.10)
            a *= max(0.0, min(1.0, edge_x)) * max(0.0, min(1.0, edge_y))
            alpha = int(a * 255.0)
            if alpha <= 2:
                continue

            # Exclude silver bangs overlapping upper eye corners (bright & near-neutral grey/lavender above ny < -0.45)
            # Determine if pixel is iris (blue/violet OR bright star highlight surrounded by iris),
            # sclera (bright clean white inside eye socket), or eyelash (dark warm plum/brown outline).
            eye_local_x = abs(nx)  # left/right eye center is around |nx| ~ 0.54
            dist_from_iris_center = math.hypot((eye_local_x - 0.53) / 0.24, (ny - 0.08) / 0.58)

            is_blue_iris = blueness > 14 and dist_from_iris_center < 1.05
            is_dark_pupil = lum < 115 and blueness > 4 and dist_from_iris_center < 0.80
            is_star_highlight = lum > 225 and dist_from_iris_center < 0.42 and ny > -0.25 and ny < 0.42

            if is_blue_iris or is_dark_pupil or is_star_highlight:
                ip[x, y] = (r, min(g, max(r, b) + 4), b, alpha)
                # Fill smooth white sclera behind the iris so moving the iris never reveals skin!
                sp[x, y] = (249, 248, 255, alpha)
            elif lum > 192 and ny > -0.35 and dist_from_iris_center < 1.38:
                # Sclera white
                sp[x, y] = (r, g, b, alpha)
            elif lum < 155 and ny < 0.65:
                # Eyelash / eye crease lineart (dark plum/brown)
                # Avoid picking up outer hair strands past |nx| > 0.88
                lp[x, y] = (r, min(g, max(r, b) + 4), b, alpha)

    return sclera, iris, lash


def draw_blink_eyes(size=(128, 64)) -> Image.Image:
    """Supersampled crisp closed/sleepy anime eyelashes matching Mika's dark-plum lineart."""
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    col = (72, 48, 68, 255)
    soft = (118, 86, 108, 175)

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


def draw_mouth_surprised(size=(64, 64)) -> Image.Image:
    """Cute small anime surprised 'o' mouth."""
    s = 4
    w, h = size[0] * s, size[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx, cy = w // 2, int(h * 0.50)
    rx, ry = int(w * 0.13), int(h * 0.17)
    d.ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=(228, 134, 152, 245), outline=(88, 56, 74, 255), width=int(2.2 * s))
    # Soft inner pink highlight
    d.ellipse([cx - rx * 0.55, cy + ry * 0.05, cx + rx * 0.55, cy + ry * 0.72], fill=(248, 178, 190, 230))
    return img.resize(size, Image.Resampling.LANCZOS)


def draw_mouth_shy(size=(64, 64)) -> Image.Image:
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
    d.line(pts, fill=(92, 58, 76, 255), width=int(2.6 * s), joint="curve")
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
