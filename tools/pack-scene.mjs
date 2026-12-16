#!/usr/bin/env bun
/**
 * Pack a background image (and optional transparent foreground overlay) into
 * a `.scene.pak` (SCNP v1) binary ready for StopWatch / Tab5 Pull-on-Demand Sync.
 *
 * Uses Python + Pillow (already present in the repo environment) to resize to
 * power-of-two dimensions (default 512x512 RGB565 for StopWatch, 512x256 for Tab5)
 * and quantize optional foreground layers to alpha-sorted PSM_T8 (256-entry CLUT).
 *
 * Usage:
 *   bun tools/pack-scene.mjs --bg path/to/bg.png [--fg path/to/fg.png] \
 *       --name "Night Desk" [--size 512x512] [-o dist/scenes/night-desk.scene.pak]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PYTHON_PACKER = `
import struct, sys, zlib
from PIL import Image

bg_path, fg_path, name, bw, bh, fw, fh, out_path = sys.argv[1:9]
bw, bh, fw, fh = int(bw), int(bh), int(fw), int(fh)

def to_rgb565(img_path, w, h):
    im = Image.open(img_path).convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
    px = im.tobytes()
    out = bytearray(w * h * 2)
    j = 0
    for i in range(0, len(px), 3):
        r, g, b = px[i], px[i+1], px[i+2]
        # PocketJS PSM_5650 is B5:G6:R5 little-endian (R in bits 0..4, G in 5..10, B in 11..15)
        v = ((b >> 3) << 11) | ((g >> 2) << 5) | (r >> 3)
        out[j] = v & 0xff
        out[j+1] = (v >> 8) & 0xff
        j += 2
    return bytes(out)

def to_psm_t8(img_path, w, h):
    im = Image.open(img_path).convert("RGBA").resize((w, h), Image.Resampling.LANCZOS)
    q = im.quantize(colors=255, method=Image.Quantize.FASTOCTREE)
    raw_pal = q.getpalette("RGBA")
    # Build 256-entry palette: index 0 = transparent (0,0,0,0), 1..255 sorted by alpha
    entries = []
    for idx in range(255):
        r, g, b, a = raw_pal[idx*4:(idx+1)*4]
        entries.append((a, r, g, b, idx))
    # Sort ascending by alpha so rasterizer alpha-tier split stays valid
    entries.sort(key=lambda e: e[0])
    remap = [0] * 256
    pal_bytes = bytearray(1024)
    # Entry 0 stays transparent
    for new_i, (a, r, g, b, old_i) in enumerate(entries, start=1):
        remap[old_i] = new_i
        struct.pack_into("<I", pal_bytes, new_i * 4, (a << 24) | (b << 16) | (g << 8) | r)
    src_alpha = im.getchannel("A").tobytes()
    src_idx = q.tobytes()
    idx_bytes = bytearray(w * h)
    for i in range(w * h):
        if src_alpha[i] < 8:
            idx_bytes[i] = 0
        else:
            idx_bytes[i] = remap[src_idx[i]]
    return bytes(pal_bytes) + bytes(idx_bytes)

bg_bytes = to_rgb565(bg_path, bw, bh)
fg_bytes = to_psm_t8(fg_path, fw, fh) if fg_path else b""
flags = 1 if fg_bytes else 0
payload = bg_bytes + fg_bytes
crc = zlib.crc32(payload) & 0xffffffff

hdr = bytearray(64)
struct.pack_into(
    "<4sHHHHHHIHHHHI",
    hdr, 0,
    b"SCNP", 1, flags,
    bw, bh, 0, 0, len(bg_bytes),
    fw if fg_bytes else 0, fh if fg_bytes else 0, 5 if fg_bytes else 0, 0, len(fg_bytes),
)
struct.pack_into("<I", hdr, 32, crc)
name_b = name.encode("utf-8")[:23]
hdr[36:36+len(name_b)] = name_b
with open(out_path, "wb") as f:
    f.write(hdr)
    f.write(payload)
print(f"Packed scene '{name}': bg={bw}x{bh}({len(bg_bytes)}B) fg={fw if fg_bytes else 0}x{fh if fg_bytes else 0}({len(fg_bytes)}B) -> {out_path} ({64+len(payload)}B, crc32=0x{crc:08x})")
`;

export function packScene({ bg, fg = "", name, size = "512x512", fgSize = "256x256", out }) {
  if (!bg || !existsSync(bg)) throw new Error(`Background image not found: ${bg}`);
  if (fg && !existsSync(fg)) throw new Error(`Foreground image not found: ${fg}`);
  const [bw, bh] = size.split("x").map((n) => parseInt(n, 10));
  const [fw, fh] = fgSize.split("x").map((n) => parseInt(n, 10));
  const slug = (name || path.basename(bg, path.extname(bg)))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 23);
  const absOut = path.resolve(out || path.join(ROOT, "dist/scenes", `${slug}.scene.pak`));
  mkdirSync(path.dirname(absOut), { recursive: true });
  execFileSync(
    "python3",
    [
      "-c",
      PYTHON_PACKER,
      path.resolve(bg),
      fg ? path.resolve(fg) : "",
      name || slug,
      String(bw),
      String(bh),
      String(fw),
      String(fh),
      absOut,
    ],
    { stdio: "inherit" },
  );
  return absOut;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let bg = "";
  let fg = "";
  let name = "";
  let size = "512x512";
  let fgSize = "256x256";
  let out = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--bg") bg = args[++i] || "";
    else if (a === "--fg") fg = args[++i] || "";
    else if (a === "--name") name = args[++i] || "";
    else if (a === "--size") size = args[++i] || "512x512";
    else if (a === "--fg-size") fgSize = args[++i] || "256x256";
    else if (a === "-o" || a === "--out") out = args[++i] || "";
  }
  if (!bg) {
    console.error("Usage: bun tools/pack-scene.mjs --bg bg.png [--fg fg.png] --name 'Night Desk' [-o out.scene.pak]");
    process.exit(1);
  }
  packScene({ bg, fg, name, size, fgSize, out });
}
