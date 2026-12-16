/**
 * Self-contained binary Live2D Character Pack (`.l2d.pak` v1) parser,
 * bridge decoder, and built-in Mika default pack.
 *
 * Binary layout (little-endian):
 *   Header (64 bytes):
 *     0..4   magic ("L2DP" = 0x5044324C)
 *     4..6   version (u16 = 1)
 *     6..8   flags (u16; bit 0 = @2x scale)
 *     8..12  totalSize (u32)
 *     12..16 crc32 (u32 of bytes [16..totalSize])
 *     16..40 id (24-byte null-padded ASCII slug)
 *     40..64 name (24-byte null-padded UTF-8 display name)
 *
 *   Rig Block (96 bytes = 24 x f32 at offset 64):
 *     [0..4]   headCx, headCy, headRx, headRy, neckY
 *     [5..7]   eyeCenterY, irisCenterY, mouthCenterY
 *     [8..12]  accSplitL, accSplitR, accEarSeamY, accAhogeSeamY, accStyle
 *     [13..15] hairBackSway, hairSideSway, bangsSway
 *     [16..17] defaultTheme (0=midnight,1=sakura,2=ocean), defaultPhysics (0=soft,1=balanced,2=bouncy)
 *     [18..19] eyeSpanX, eyeSpanY
 *     [20..21] layerMask, exprMask
 *     [22]     accDz (depth relief relative to head center; 0 = infer from accStyle)
 *     [23]     reserved
 *
 *   Section Counts (4 bytes at offset 160):
 *     meshCount (u16, 12), texCount (u16, <= 17)
 *
 *   Mesh Descriptors (meshCount entries, 4-byte aligned):
 *     u8 layerIdx, u8 texSlot (0..16 or 255), u16 vertexCount,
 *     u16 indexCount, u16 fullIndexCount,
 *     f32[4] box, f32[vc*6] restVerts, u16[ic] indices, u16[fullIc] fullIndices
 *
 *   Texture Table (texCount entries, 4-byte aligned):
 *     u8 texSlot, u8 psm (2=PSM_4444, 3=PSM_8888, 5=PSM_T8), u16 width, u16 height, u16 flags,
 *     u32 byteLength, u32 reserved, u8[byteLength] rawPixels (for PSM_T8: 1024B ABGR CLUT + w*h indices)
 */

import { MIKA_ART_MESHES, MIKA_MESH_ORDER, type ArtMeshSpec, type MikaMeshKey } from "./mika_meshes";

export const L2D_PAK_MAGIC = 0x5044324c; // 'L2DP' LE
export const L2D_PAK_VERSION = 1;
export const L2D_PAK_HEADER_SIZE = 64;
export const L2D_PAK_RIG_FLOATS = 24;
export const L2D_PAK_RIG_BYTES = L2D_PAK_RIG_FLOATS * 4;
export const L2D_LAYER_COUNT = 12;
export const L2D_TEX_SLOT_COUNT = 17;

export const LIVE2D_LAYER_KEYS: readonly MikaMeshKey[] = MIKA_MESH_ORDER;

/** Canonical texture slot indices inside a `.l2d.pak` (0..16). */
export const TEX_SLOT_EYES_HAPPY = 12;
export const TEX_SLOT_EYES_BLINK = 13;
export const TEX_SLOT_MOUTH_HAPPY = 14;
export const TEX_SLOT_MOUTH_SURPRISED = 15;
export const TEX_SLOT_MOUTH_SHY = 16;

export const ACC_STYLE_NONE = 0;
export const ACC_STYLE_CAT_EARS_AHOGE = 1;
export const ACC_STYLE_EARS_ONLY = 2;
export const ACC_STYLE_HAT_RIGID = 3;
export const ACC_STYLE_GLASSES = 4;
export const ACC_STYLE_HAIRPIN = 5;

export interface CharacterRigConfig {
  readonly headCx: number;
  readonly headCy: number;
  readonly headRx: number;
  readonly headRy: number;
  readonly neckY: number;
  readonly eyeCenterY: number;
  readonly irisCenterY: number;
  readonly mouthCenterY: number;
  readonly accSplitL: number;
  readonly accSplitR: number;
  readonly accEarSeamY: number;
  readonly accAhogeSeamY: number;
  readonly accStyle: number;
  readonly hairBackSway: number;
  readonly hairSideSway: number;
  readonly bangsSway: number;
  readonly defaultTheme: number;
  readonly defaultPhysics: number;
  readonly eyeSpanX: number;
  readonly eyeSpanY: number;
  readonly layerMask: number;
  readonly exprMask: number;
  readonly accDz: number;
}

export function defaultAccDzForStyle(accStyle: number): number {
  if (accStyle === ACC_STYLE_HAIRPIN) return 0.085;
  if (accStyle === ACC_STYLE_GLASSES) return 0.055;
  if (accStyle === ACC_STYLE_HAT_RIGID) return 0.02;
  if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) return -0.04;
  return 0.0;
}

export interface CharacterMeshLayer {
  readonly key: MikaMeshKey;
  readonly texture: string;
  readonly texSlot: number;
  readonly box: readonly [number, number, number, number];
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly restVerts: readonly number[];
  readonly indices: readonly number[];
  readonly fullIndices?: readonly number[];
}

export interface CharacterPackSpec {
  readonly id: string;
  readonly name: string;
  readonly scale2x: boolean;
  readonly rig: CharacterRigConfig;
  readonly meshes: readonly CharacterMeshLayer[];
  /** Optional fallback texture filenames indexed by canonical texSlot 0..16. */
  readonly textureNames: readonly string[];
}

export interface L2dPakTextureEntry {
  readonly texSlot: number;
  readonly psm: number;
  readonly width: number;
  readonly height: number;
  readonly flags: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly pixels: Uint8Array;
}

export interface ParsedL2dPak {
  readonly pack: CharacterPackSpec;
  readonly textures: readonly L2dPakTextureEntry[];
  readonly rawBytes: Uint8Array;
}

export const DEFAULT_MIKA_RIG: CharacterRigConfig = {
  headCx: 0.5,
  headCy: 0.46,
  headRx: 0.22,
  headRy: 0.25,
  neckY: 0.7,
  eyeCenterY: 0.498,
  irisCenterY: 0.495,
  mouthCenterY: 0.625,
  accSplitL: 0.37,
  accSplitR: 0.66,
  accEarSeamY: 0.36,
  accAhogeSeamY: 0.15,
  accStyle: ACC_STYLE_CAT_EARS_AHOGE,
  hairBackSway: 1.0,
  hairSideSway: 1.0,
  bangsSway: 1.0,
  defaultTheme: 0,
  defaultPhysics: 1,
  eyeSpanX: 1.28,
  eyeSpanY: 0.53,
  layerMask: 0x0fff,
  exprMask: 0x001f,
  accDz: -0.04,
};

export function createMikaDefaultPack(): CharacterPackSpec {
  const meshes: CharacterMeshLayer[] = [];
  const textureNames: string[] = new Array(L2D_TEX_SLOT_COUNT);
  for (let i = 0; i < L2D_LAYER_COUNT; i++) {
    const key = MIKA_MESH_ORDER[i]!;
    const spec: ArtMeshSpec = MIKA_ART_MESHES[key];
    meshes.push({
      key,
      texture: spec.texture,
      texSlot: i,
      box: spec.box,
      vertexCount: spec.vertexCount,
      indexCount: spec.indexCount,
      restVerts: spec.restVerts,
      indices: spec.indices,
      fullIndices: spec.fullIndices,
    });
    textureNames[i] = spec.texture;
  }
  textureNames[TEX_SLOT_EYES_HAPPY] = "mika_eyes_happy.png";
  textureNames[TEX_SLOT_EYES_BLINK] = "mika_eyes_blink.png";
  textureNames[TEX_SLOT_MOUTH_HAPPY] = "mika_mouth_happy.png";
  textureNames[TEX_SLOT_MOUTH_SURPRISED] = "mika_mouth_surprised.png";
  textureNames[TEX_SLOT_MOUTH_SHY] = "mika_mouth_shy.png";

  return {
    id: "mika",
    name: "Mika",
    scale2x: false,
    rig: DEFAULT_MIKA_RIG,
    meshes,
    textureNames,
  };
}

export function createEmptyMeshLayer(layerIdx: number): CharacterMeshLayer {
  const key = LIVE2D_LAYER_KEYS[layerIdx] ?? "accessory";
  return {
    key,
    texture: "",
    texSlot: 255,
    box: [0, 0, 0, 0],
    vertexCount: 0,
    indexCount: 0,
    restVerts: [],
    indices: [],
  };
}

export function rigConfigFromFloats(arr: ArrayLike<number>): CharacterRigConfig {
  const f = (idx: number, def: number): number => {
    const v = arr[idx];
    return typeof v === "number" && Number.isFinite(v) ? v : def;
  };
  const headRx = Math.max(0.08, Math.min(0.45, f(2, 0.22)));
  const headRy = Math.max(0.08, Math.min(0.45, f(3, 0.25)));
  const accStyle = Math.round(f(12, ACC_STYLE_CAT_EARS_AHOGE));
  const rawAccDz = f(22, 0.0);
  const accDz =
    Math.abs(rawAccDz) > 1e-4
      ? Math.max(-0.25, Math.min(0.25, rawAccDz))
      : defaultAccDzForStyle(accStyle);
  return {
    headCx: Math.max(0.2, Math.min(0.8, f(0, 0.5))),
    headCy: Math.max(0.15, Math.min(0.75, f(1, 0.46))),
    headRx,
    headRy,
    neckY: Math.max(0.4, Math.min(0.95, f(4, 0.7))),
    eyeCenterY: Math.max(0.2, Math.min(0.8, f(5, 0.498))),
    irisCenterY: Math.max(0.2, Math.min(0.8, f(6, 0.495))),
    mouthCenterY: Math.max(0.3, Math.min(0.9, f(7, 0.625))),
    accSplitL: Math.max(0.05, Math.min(0.48, f(8, 0.37))),
    accSplitR: Math.max(0.52, Math.min(0.95, f(9, 0.66))),
    accEarSeamY: Math.max(0.05, Math.min(0.6, f(10, 0.36))),
    accAhogeSeamY: Math.max(0.02, Math.min(0.4, f(11, 0.15))),
    accStyle,
    hairBackSway: Math.max(0.0, Math.min(2.0, f(13, 1.0))),
    hairSideSway: Math.max(0.0, Math.min(2.0, f(14, 1.0))),
    bangsSway: Math.max(0.0, Math.min(2.0, f(15, 1.0))),
    defaultTheme: Math.max(0, Math.min(2, Math.round(f(16, 0)))),
    defaultPhysics: Math.max(0, Math.min(2, Math.round(f(17, 1)))),
    eyeSpanX: Math.max(0.2, Math.min(2.0, f(18, 1.0))),
    eyeSpanY: Math.max(0.2, Math.min(2.0, f(19, 1.0))),
    layerMask: Math.round(f(20, 0x0fff)) & 0x0fff,
    exprMask: Math.round(f(21, 0x001f)) & 0x001f,
    accDz,
  };
}

/**
 * Decode a firmware bridge mesh array (`charMesh0`..`charMesh11`):
 * Layout: [vc, ic, fullIc, texSlot, bx0, by0, bx1, by1, ...restVerts(vc*6), ...indices(ic), ...fullIndices(fullIc)]
 */
export function decodeBridgeMeshArray(layerIdx: number, packed: ArrayLike<number>): CharacterMeshLayer {
  const key = LIVE2D_LAYER_KEYS[layerIdx] ?? "accessory";
  if (!packed || packed.length < 8) {
    return createEmptyMeshLayer(layerIdx);
  }
  const vc = Math.max(0, Math.round(packed[0] ?? 0));
  const ic = Math.max(0, Math.round(packed[1] ?? 0));
  const fullIc = Math.max(0, Math.round(packed[2] ?? 0));
  const texSlot = Math.round(packed[3] ?? 255);
  if (vc === 0 || ic === 0) {
    return createEmptyMeshLayer(layerIdx);
  }
  const expected = 8 + vc * 6 + ic + fullIc;
  if (packed.length < expected) {
    return createEmptyMeshLayer(layerIdx);
  }
  const box: [number, number, number, number] = [
    packed[4] ?? 0,
    packed[5] ?? 0,
    packed[6] ?? 1,
    packed[7] ?? 1,
  ];
  const restVerts: number[] = new Array(vc * 6);
  let p = 8;
  for (let i = 0; i < vc * 6; i++) {
    restVerts[i] = packed[p++] ?? 0;
  }
  const indices: number[] = new Array(ic);
  for (let i = 0; i < ic; i++) {
    indices[i] = Math.round(packed[p++] ?? 0);
  }
  let fullIndices: number[] | undefined;
  if (fullIc > 0) {
    fullIndices = new Array(fullIc);
    for (let i = 0; i < fullIc; i++) {
      fullIndices[i] = Math.round(packed[p++] ?? 0);
    }
  }
  return {
    key,
    texture: `slot_${texSlot}`,
    texSlot,
    box,
    vertexCount: vc,
    indexCount: ic,
    restVerts,
    indices,
    fullIndices,
  };
}

let crcTable: Uint32Array | null = null;

export function computeCrc32(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readNullTerminatedUtf8(bytes: Uint8Array, off: number, maxLen: number): string {
  let len = 0;
  while (len < maxLen && bytes[off + len] !== 0) {
    len++;
  }
  // Basic UTF-8 decoder (works in QuickJS-Oxide without TextDecoder)
  let out = "";
  let i = 0;
  while (i < len) {
    const b0 = bytes[off + i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < len) {
      const b1 = bytes[off + i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < len) {
      const b1 = bytes[off + i++]!;
      const b2 = bytes[off + i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else {
      out += "?";
    }
  }
  return out;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function parseL2dPak(input: Uint8Array | ArrayBuffer): ParsedL2dPak {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4) {
    throw new Error("Invalid .l2d.pak: file too small");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== L2D_PAK_MAGIC) {
    throw new Error(`Invalid .l2d.pak magic: 0x${magic.toString(16)}`);
  }
  const version = dv.getUint16(4, true);
  if (version !== L2D_PAK_VERSION) {
    throw new Error(`Unsupported .l2d.pak version: ${version}`);
  }
  const flags = dv.getUint16(6, true);
  const totalSize = dv.getUint32(8, true);
  const expectedCrc = dv.getUint32(12, true);
  if (totalSize > bytes.byteLength || totalSize < L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES + 4) {
    throw new Error(`Invalid .l2d.pak totalSize: ${totalSize} vs ${bytes.byteLength}`);
  }
  const actualCrc = computeCrc32(bytes, 16, totalSize);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `Corrupted .l2d.pak CRC32 mismatch (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
    );
  }

  const id = readNullTerminatedUtf8(bytes, 16, 24) || "custom";
  const name = readNullTerminatedUtf8(bytes, 40, 24) || id;

  const rigFloats: number[] = new Array(L2D_PAK_RIG_FLOATS);
  for (let i = 0; i < L2D_PAK_RIG_FLOATS; i++) {
    rigFloats[i] = dv.getFloat32(L2D_PAK_HEADER_SIZE + i * 4, true);
  }
  const rig = rigConfigFromFloats(rigFloats);

  let off = L2D_PAK_HEADER_SIZE + L2D_PAK_RIG_BYTES;
  const meshCount = dv.getUint16(off, true);
  const texCount = dv.getUint16(off + 2, true);
  off += 4;

  const meshes: CharacterMeshLayer[] = new Array(L2D_LAYER_COUNT);
  for (let i = 0; i < L2D_LAYER_COUNT; i++) {
    meshes[i] = createEmptyMeshLayer(i);
  }

  for (let m = 0; m < meshCount; m++) {
    if (off + 24 > totalSize) {
      throw new Error("Truncated .l2d.pak mesh descriptor");
    }
    const layerIdx = dv.getUint8(off);
    const texSlot = dv.getUint8(off + 1);
    const vc = dv.getUint16(off + 2, true);
    const ic = dv.getUint16(off + 4, true);
    const fullIc = dv.getUint16(off + 6, true);
    const bx0 = dv.getFloat32(off + 8, true);
    const by0 = dv.getFloat32(off + 12, true);
    const bx1 = dv.getFloat32(off + 16, true);
    const by1 = dv.getFloat32(off + 20, true);
    off += 24;

    const restVerts: number[] = new Array(vc * 6);
    for (let i = 0; i < vc * 6; i++) {
      restVerts[i] = dv.getFloat32(off, true);
      off += 4;
    }
    const indices: number[] = new Array(ic);
    for (let i = 0; i < ic; i++) {
      indices[i] = dv.getUint16(off, true);
      off += 2;
    }
    let fullIndices: number[] | undefined;
    if (fullIc > 0) {
      fullIndices = new Array(fullIc);
      for (let i = 0; i < fullIc; i++) {
        fullIndices[i] = dv.getUint16(off, true);
        off += 2;
      }
    }
    off = align4(off);

    if (layerIdx < L2D_LAYER_COUNT) {
      meshes[layerIdx] = {
        key: LIVE2D_LAYER_KEYS[layerIdx]!,
        texture: `${id}_slot_${texSlot}`,
        texSlot,
        box: [bx0, by0, bx1, by1],
        vertexCount: vc,
        indexCount: ic,
        restVerts,
        indices,
        fullIndices,
      };
    }
  }

  const textures: L2dPakTextureEntry[] = [];
  const textureNames: string[] = new Array(L2D_TEX_SLOT_COUNT).fill("");

  for (let t = 0; t < texCount; t++) {
    off = align4(off);
    if (off + 16 > totalSize) {
      throw new Error("Truncated .l2d.pak texture header");
    }
    const texSlot = dv.getUint8(off);
    const psm = dv.getUint8(off + 1);
    const width = dv.getUint16(off + 2, true);
    const height = dv.getUint16(off + 4, true);
    const tFlags = dv.getUint16(off + 6, true);
    const byteLength = dv.getUint32(off + 8, true);
    off += 16;
    if (off + byteLength > totalSize) {
      throw new Error("Truncated .l2d.pak texture pixels");
    }
    const pixels = bytes.subarray(off, off + byteLength);
    textures.push({
      texSlot,
      psm,
      width,
      height,
      flags: tFlags,
      byteOffset: off,
      byteLength,
      pixels,
    });
    if (texSlot < L2D_TEX_SLOT_COUNT) {
      textureNames[texSlot] = `${id}_slot_${texSlot}`;
    }
    off += byteLength;
  }

  return {
    pack: {
      id,
      name,
      scale2x: (flags & 1) !== 0,
      rig,
      meshes,
      textureNames,
    },
    textures,
    rawBytes: bytes,
  };
}

/**
 * Convert a `.l2d.pak` texture entry (`PSM_4444`, `PSM_8888`, or `PSM_T8`) into
 * standard RGBA8888 bytes for browser Canvas/ImageData rendering and tests.
 */
export function decodePakTextureToRgba(tex: L2dPakTextureEntry): Uint8Array {
  const count = tex.width * tex.height;
  if (tex.psm === 3) {
    return new Uint8Array(tex.pixels);
  }
  const rgba = new Uint8Array(count * 4);
  if (tex.psm === 5) {
    // PSM_T8: 1024-byte palette (256 x ABGR u32 LE == [R, G, B, A]), then w*h indices.
    const src = tex.pixels;
    if (src.length >= 1024 + count) {
      for (let i = 0; i < count; i++) {
        const palOff = src[1024 + i]! * 4;
        const o = i * 4;
        rgba[o] = src[palOff]!;
        rgba[o + 1] = src[palOff + 1]!;
        rgba[o + 2] = src[palOff + 2]!;
        rgba[o + 3] = src[palOff + 3]!;
      }
    }
    return rgba;
  }
  if (tex.psm === 2) {
    const src = tex.pixels;
    for (let i = 0; i < count; i++) {
      const b0 = src[i * 2]!;
      const b1 = src[i * 2 + 1]!;
      const o = i * 4;
      rgba[o] = (b0 & 0x0f) * 17;
      rgba[o + 1] = ((b0 >> 4) & 0x0f) * 17;
      rgba[o + 2] = (b1 & 0x0f) * 17;
      rgba[o + 3] = ((b1 >> 4) & 0x0f) * 17;
    }
  }
  return rgba;
}
