/**
 * Tiny zero-dependency QR Code (Version 1–4, Byte Mode, EC Level L) renderer
 * outputting a crisp `64x64` `PSM_5650` texture for PocketJS `ui.uploadTexture`.
 *
 * Supports payloads up to 78 UTF-8 bytes — ideal for:
 *   - Wi-Fi provisioning QR: `WIFI:T:WPA;S:StopWatch-XXXX;P:12345678;;`
 *   - Pairing / Web Queue URL: `http://192.168.x.x:4690/p/ABCD12`
 */

import { getHostUi } from "../shared/pak_bridge.plain";

// QR Version 1..4 capacities (Byte mode, EC Level L)
const VER_INFO = [
  // [version, size, totalCodewords, ecCodewords, maxDataBytes]
  [1, 21, 26, 7, 17],
  [2, 25, 44, 10, 32],
  [3, 29, 70, 15, 53],
  [4, 33, 100, 20, 78],
] as const;

const ALIGN_POS: readonly (readonly number[])[] = [[], [6, 18], [6, 22], [6, 26]];

// GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!;
      next[j + 1] ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1]!;
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] ^= gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

export interface QrMatrix {
  readonly size: number;
  readonly modules: Uint8Array; // 1 = dark, 0 = light
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }

  let vIdx = 0;
  while (vIdx < VER_INFO.length - 1 && bytes.length > VER_INFO[vIdx]![4]) vIdx++;
  const [, size, totalCw, ecCw, maxBytes] = VER_INFO[vIdx]!;
  const dataCw = totalCw - ecCw;
  const payloadLen = Math.min(bytes.length, maxBytes);

  // Build bit stream: Byte mode (0100) + 8-bit length + bytes + terminator + pad
  const bits: number[] = [];
  const pushBits = (val: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payloadLen, 8);
  for (let i = 0; i < payloadLen; i++) pushBits(bytes[i]!, 8);
  const maxBits = dataCw * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = new Uint8Array(dataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k]!;
    data[byteIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; byteIdx < dataCw; p++) data[byteIdx++] = padBytes[p & 1]!;

  const ec = rsEncode(data, ecCw);
  const codewords = new Uint8Array(totalCw);
  codewords.set(data, 0);
  codewords.set(ec, dataCw);

  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFunc = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y * size + x] = dark ? 1 : 0;
    isFunc[y * size + x] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = d !== 2 && d !== 4;
        setFunc(cx + dx, cy + dy, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(i, 6, (i & 1) === 0);
    setFunc(6, i, (i & 1) === 0);
  }

  // Alignment pattern (version >= 2)
  const aligns = ALIGN_POS[vIdx]!;
  if (aligns.length >= 2) {
    const cx = aligns[1]!;
    const cy = aligns[1]!;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  // Reserve format info strips + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, false);
  for (let i = 0; i < 7; i++) setFunc(8, size - 1 - i, false);
  setFunc(8, size - 8, true);

  // Place data bits in zigzag columns with Mask 0 ((x + y) % 2 == 0)
  let bitCursor = 0;
  const totalBits = totalCw * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let colOff = 0; colOff < 2; colOff++) {
        const x = right - colOff;
        if (isFunc[y * size + x]) continue;
        let bit = 0;
        if (bitCursor < totalBits) {
          bit = (codewords[bitCursor >> 3]! >> (7 - (bitCursor & 7))) & 1;
          bitCursor++;
        }
        const masked = bit ^ (((x + y) & 1) === 0 ? 1 : 0);
        modules[y * size + x] = masked;
      }
    }
  }

  // Format bits for EC Level L (01) + Mask 0 (000) -> 01000 -> BCH = 0x77C4
  const fmt = 0x77c4;
  for (let i = 0; i < 6; i++) setFunc(8, i, ((fmt >> i) & 1) === 1);
  setFunc(8, 7, ((fmt >> 6) & 1) === 1);
  setFunc(8, 8, ((fmt >> 7) & 1) === 1);
  setFunc(7, 8, ((fmt >> 8) & 1) === 1);
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((fmt >> i) & 1) === 1);
  for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, ((fmt >> i) & 1) === 1);
  for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, ((fmt >> i) & 1) === 1);

  return { size, modules };
}

/**
 * Render `text` into a crisp 64x64 opaque `PSM_5650` texture (8 KiB) with quiet
 * zone, ready to display on a single PocketJS `NODE_TYPE.image` node.
 */
export function uploadQrTexture(text: string): number {
  const ui = getHostUi();
  if (!ui || typeof ui.uploadTexture !== "function") return -1;
  const qr = encodeQrMatrix(text);
  const texSize = 64;
  const buf = new Uint8Array(texSize * texSize * 2);
  // Fill pure white (0xFFFF)
  buf.fill(0xff);

  const quiet = 2;
  const totalMods = qr.size + quiet * 2;
  const scale = Math.max(1, Math.floor(texSize / totalMods));
  const used = totalMods * scale;
  const off = Math.floor((texSize - used) / 2);

  for (let my = 0; my < qr.size; my++) {
    for (let mx = 0; mx < qr.size; mx++) {
      if (!qr.modules[my * qr.size + mx]) continue;
      const x0 = off + (mx + quiet) * scale;
      const y0 = off + (my + quiet) * scale;
      for (let dy = 0; dy < scale; dy++) {
        const row = (y0 + dy) * texSize;
        for (let dx = 0; dx < scale; dx++) {
          const p = (row + x0 + dx) * 2;
          buf[p] = 0x00;
          buf[p + 1] = 0x00;
        }
      }
    }
  }
  return ui.uploadTexture(buf, texSize, texSize, 0 /* PSM_5650 */);
}
