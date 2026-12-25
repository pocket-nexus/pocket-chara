/**
 * Self-contained binary Live2D Character Pack (`.l2d.pak` v1 & v2) parser,
 * v1 -> v2 lossless adapter, bridge decoder, and built-in Mika default pack.
 *
 * `.l2d.pak` v2 replaces hardcoded 12-layer / `accStyle` assumptions with a
 * self-describing `LayerDesc` table (up to 16 layers, 24 adaptive-aspect textures,
 * 9 generic mathematical deform primitives) while remaining 100% compatible with v1.
 */

import { MIKA_ART_MESHES, MIKA_MESH_ORDER, type ArtMeshSpec, type MikaMeshKey } from "./mika_meshes";

export const L2D_PAK_MAGIC = 0x5044324c; // 'L2DP' LE
export const L2D_PAK_VERSION = 1;
export const L2D_PAK_VERSION_V2 = 2;
export const L2D_PAK_HEADER_SIZE = 64;
export const L2D_PAK_RIG_FLOATS = 24;
export const L2D_PAK_RIG_BYTES = L2D_PAK_RIG_FLOATS * 4;
export const L2D_LAYER_DESC_BYTES = 64;
export const L2D_BRIDGE_DESC_FLOATS = 16;

/** Legacy v1 fixed layer/texture counts (preserved for v1 compatibility). */
export const L2D_LAYER_COUNT = 12;
export const L2D_TEX_SLOT_COUNT = 17;

/** v2 maximum dynamic layer & texture counts. */
export const L2D_MAX_LAYERS = 16;
export const L2D_MAX_TEX_SLOTS = 24;

export const LIVE2D_LAYER_KEYS: readonly MikaMeshKey[] = MIKA_MESH_ORDER;

/** Canonical v1 texture slot indices (0..16). */
export const TEX_SLOT_EYES_HAPPY = 12;
export const TEX_SLOT_EYES_BLINK = 13;
export const TEX_SLOT_MOUTH_HAPPY = 14;
export const TEX_SLOT_MOUTH_SURPRISED = 15;
export const TEX_SLOT_MOUTH_SHY = 16;

/** Legacy v1 accessory styles (translated into LayerDesc at load time). */
export const ACC_STYLE_NONE = 0;
export const ACC_STYLE_CAT_EARS_AHOGE = 1;
export const ACC_STYLE_EARS_ONLY = 2;
export const ACC_STYLE_HAT_RIGID = 3;
export const ACC_STYLE_GLASSES = 4;
export const ACC_STYLE_HAIRPIN = 5;

/** v2 Layer parent coordinate frames. */
export const PARENT_HEAD_CAGE = 0;
export const PARENT_BODY = 1;
export const PARENT_STAGE = 2;

/** v2 Generic mathematical deform primitives (no art-specific enums in runtime!). */
export const DEFORM_RIGID = 0;
export const DEFORM_BODY_TORSO = 1;
export const DEFORM_PENDULUM_CHAIN = 2;
export const DEFORM_BEND_TIP = 3;
export const DEFORM_EYE_SCLERA = 4;
export const DEFORM_EYE_IRIS = 5;
export const DEFORM_EYE_LASH = 6;
export const DEFORM_MOUTH = 7;
export const DEFORM_CHEEK_PUFF = 8;
export const DEFORM_EYEBROW = 9;
export const DEFORM_FX_OVERLAY = 10;
export const DEFORM_FLIPBOOK = 11;

/** v2 springGroup indices for PENDULUM_CHAIN. */
export const SPRING_BACK = 0;
export const SPRING_LEFT = 1;
export const SPRING_RIGHT = 2;
export const SPRING_BANGS = 3;

/** v2 springGroup / drive indices for BEND_TIP. */
export const BEND_EAR_L = 0;
export const BEND_EAR_R = 1;
export const BEND_AHOGE = 2;
export const BEND_LEGACY_CAT_EARS_AHOGE = 3;
export const BEND_LEGACY_EARS_ONLY = 4;

/** v2 springGroup side selectors for EYE_* and EYEBROW. */
export const EYE_SIDE_BOTH = 0;
export const EYE_SIDE_LEFT = 1;
export const EYE_SIDE_RIGHT = 2;

/** v2 opacity / visibility channels. */
export const OPACITY_NONE = 0;
export const OPACITY_BLUSH = 1;
export const OPACITY_HIDE_EYES_CLOSED = 2;
export const OPACITY_FX = 3;

/** v2 per-layer behavioral flags. */
export const LAYER_FLAG_STEP_THROTTLE = 1 << 0;
export const LAYER_FLAG_WINK_OVERLAY = 1 << 1;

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
  readonly bodyPivotY: number;
}

/**
 * Self-describing per-layer transform, depth, deform primitive, expression swap,
 * and throttling descriptor (`.l2d.pak` v2 native, synthesized for v1 packs).
 */
export interface LayerDesc {
  readonly layerId: number;
  readonly texSlot: number;
  readonly parent: number;
  readonly deformMode: number;
  readonly springGroup: number;
  readonly opacityParam: number;
  readonly flags: number;
  readonly altTex: readonly [number, number, number, number];
  readonly crownDz: number;
  readonly tipDz: number;
  readonly rootY: number;
  readonly param0: number;
  readonly param1: number;
  readonly param2: number;
  readonly param3: number;
}

export function defaultAccDzForStyle(accStyle: number): number {
  if (accStyle === ACC_STYLE_HAIRPIN) return 0.065;
  if (accStyle === ACC_STYLE_GLASSES) return 0.055;
  if (accStyle === ACC_STYLE_HAT_RIGID) return 0.02;
  if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) return -0.04;
  return 0.0;
}

export function createEmptyLayerDesc(layerId: number): LayerDesc {
  return {
    layerId,
    texSlot: 255,
    parent: PARENT_HEAD_CAGE,
    deformMode: DEFORM_RIGID,
    springGroup: 0,
    opacityParam: OPACITY_NONE,
    flags: 0,
    altTex: [255, 255, 255, 255],
    crownDz: 0,
    tipDz: 0,
    rootY: 0,
    param0: 0,
    param1: 0,
    param2: 0,
    param3: 0,
  };
}

/**
 * Losslessly synthesize a v2 `LayerDesc` from a legacy v1 slot index (0..11) + rig.
 */
export function defaultLayerDescForLegacySlot(
  slotIdx: number,
  rig: CharacterRigConfig,
  box: readonly [number, number, number, number],
  texSlot: number,
): LayerDesc {
  if (slotIdx === 0) {
    // hairBack
    return {
      layerId: 0,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_PENDULUM_CHAIN,
      springGroup: SPRING_BACK,
      opacityParam: OPACITY_NONE,
      flags: LAYER_FLAG_STEP_THROTTLE,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: -0.38,
      rootY: 0.14,
      param0: rig.hairBackSway,
      param1: 0.0,
      param2: -0.88, // negative refLen => enable back-hair spread
      param3: 0.0,
    };
  }
  if (slotIdx === 1) {
    // body
    return {
      layerId: 1,
      texSlot,
      parent: PARENT_BODY,
      deformMode: DEFORM_BODY_TORSO,
      springGroup: 0,
      opacityParam: OPACITY_NONE,
      flags: LAYER_FLAG_STEP_THROTTLE,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.0,
      rootY: rig.bodyPivotY > 0.05 ? rig.bodyPivotY : 1.0,
      param0: 0.0,
      param1: 0.0,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 2) {
    // headBase
    return {
      layerId: 2,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_CHEEK_PUFF,
      springGroup: 0,
      opacityParam: OPACITY_NONE,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.0,
      rootY: 0.0,
      param0: rig.eyeCenterY + 0.01,
      param1: rig.mouthCenterY + 0.10,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 3) {
    // blush
    return {
      layerId: 3,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_RIGID,
      springGroup: 0,
      opacityParam: OPACITY_BLUSH,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.0,
      rootY: 0.0,
      param0: 0.0,
      param1: 0.0,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 4) {
    // eyeSclera
    return {
      layerId: 4,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_EYE_SCLERA,
      springGroup: EYE_SIDE_BOTH,
      opacityParam: OPACITY_HIDE_EYES_CLOSED,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.0,
      rootY: rig.eyeCenterY,
      param0: rig.eyeSpanX,
      param1: rig.eyeSpanY,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 5) {
    // eyeIris
    return {
      layerId: 5,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_EYE_IRIS,
      springGroup: EYE_SIDE_BOTH,
      opacityParam: OPACITY_HIDE_EYES_CLOSED,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.0,
      rootY: rig.irisCenterY,
      param0: rig.eyeSpanX,
      param1: rig.eyeSpanY,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 6) {
    // eyeLash
    return {
      layerId: 6,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_EYE_LASH,
      springGroup: EYE_SIDE_BOTH,
      opacityParam: OPACITY_NONE,
      flags: LAYER_FLAG_WINK_OVERLAY,
      altTex: [TEX_SLOT_EYES_HAPPY, TEX_SLOT_EYES_BLINK, 255, 255],
      crownDz: 0.015,
      tipDz: 0.015,
      rootY: rig.eyeCenterY,
      param0: rig.eyeSpanX,
      param1: rig.eyeSpanY,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 7) {
    // mouth
    return {
      layerId: 7,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_MOUTH,
      springGroup: 0,
      opacityParam: OPACITY_NONE,
      flags: 0,
      altTex: [TEX_SLOT_MOUTH_HAPPY, TEX_SLOT_MOUTH_SURPRISED, TEX_SLOT_MOUTH_SHY, 255],
      crownDz: 0.025,
      tipDz: 0.025,
      rootY: rig.mouthCenterY,
      param0: 0.013,
      param1: 0.0,
      param2: 0.0,
      param3: 0.0,
    };
  }
  if (slotIdx === 8 || slotIdx === 9) {
    // hairLeft / hairRight
    const isLeft = slotIdx === 8;
    return {
      layerId: slotIdx,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_PENDULUM_CHAIN,
      springGroup: isLeft ? SPRING_LEFT : SPRING_RIGHT,
      opacityParam: OPACITY_NONE,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.035,
      rootY: 0.14,
      param0: rig.hairSideSway,
      param1: isLeft ? -1.0 : 1.0,
      param2: 0.60,
      param3: 0.0,
    };
  }
  if (slotIdx === 10) {
    // hairFront
    return {
      layerId: 10,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_PENDULUM_CHAIN,
      springGroup: SPRING_BANGS,
      opacityParam: OPACITY_NONE,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: 0.0,
      tipDz: 0.075,
      rootY: 0.14,
      param0: rig.bangsSway,
      param1: 0.0,
      param2: 0.46,
      param3: 0.0,
    };
  }
  // slotIdx === 11 (legacy accessory)
  if (rig.accStyle === ACC_STYLE_CAT_EARS_AHOGE || rig.accStyle === ACC_STYLE_EARS_ONLY) {
    return {
      layerId: slotIdx,
      texSlot,
      parent: PARENT_HEAD_CAGE,
      deformMode: DEFORM_BEND_TIP,
      springGroup:
        rig.accStyle === ACC_STYLE_CAT_EARS_AHOGE
          ? BEND_LEGACY_CAT_EARS_AHOGE
          : BEND_LEGACY_EARS_ONLY,
      opacityParam: OPACITY_NONE,
      flags: 0,
      altTex: [255, 255, 255, 255],
      crownDz: rig.accDz,
      tipDz: rig.accDz,
      rootY: rig.accEarSeamY,
      param0: 0.028,
      param1: 0.036,
      param2: Math.max(0.08, rig.accEarSeamY - (box[1] ?? 0.05)),
      param3: rig.accAhogeSeamY,
    };
  }
  const rigidCoupling =
    rig.accStyle === ACC_STYLE_HAT_RIGID
      ? -0.032
      : rig.accStyle === ACC_STYLE_HAIRPIN
        ? 0.004 * rig.bangsSway
        : 0.0;
  return {
    layerId: slotIdx,
    texSlot,
    parent: PARENT_HEAD_CAGE,
    deformMode: DEFORM_RIGID,
    springGroup: 0,
    opacityParam: OPACITY_NONE,
    flags: 0,
    altTex: [255, 255, 255, 255],
    crownDz: rig.accDz,
    tipDz: rig.accDz,
    rootY: 0.0,
    param0: 0.0,
    param1: 0.0,
    param2: rigidCoupling,
    param3: 0.0,
  };
}

export function packLayerDescToFloats(d: LayerDesc, out: number[], offset: number): void {
  const altPacked =
    (d.altTex[0] & 0xff) | ((d.altTex[1] & 0xff) << 8) | ((d.altTex[2] & 0xff) << 16);
  out[offset] = d.layerId;
  out[offset + 1] = d.texSlot;
  out[offset + 2] = d.parent;
  out[offset + 3] = d.deformMode;
  out[offset + 4] = d.springGroup;
  out[offset + 5] = d.opacityParam;
  out[offset + 6] = d.flags;
  out[offset + 7] = altPacked;
  out[offset + 8] = d.altTex[3] & 0xff;
  out[offset + 9] = d.crownDz;
  out[offset + 10] = d.tipDz;
  out[offset + 11] = d.rootY;
  out[offset + 12] = d.param0;
  out[offset + 13] = d.param1;
  out[offset + 14] = d.param2;
  out[offset + 15] = d.param3;
}

export function decodeBridgeLayerDesc(packed: ArrayLike<number>, layerIdx: number): LayerDesc {
  const o = layerIdx * L2D_BRIDGE_DESC_FLOATS;
  if (!packed || packed.length < o + L2D_BRIDGE_DESC_FLOATS) {
    return createEmptyLayerDesc(layerIdx);
  }
  const altPacked = Math.round(packed[o + 7] ?? 0xffffff) >>> 0;
  return {
    layerId: Math.round(packed[o] ?? layerIdx),
    texSlot: Math.round(packed[o + 1] ?? 255),
    parent: Math.round(packed[o + 2] ?? PARENT_HEAD_CAGE),
    deformMode: Math.round(packed[o + 3] ?? DEFORM_RIGID),
    springGroup: Math.round(packed[o + 4] ?? 0),
    opacityParam: Math.round(packed[o + 5] ?? OPACITY_NONE),
    flags: Math.round(packed[o + 6] ?? 0),
    altTex: [
      altPacked & 0xff,
      (altPacked >>> 8) & 0xff,
      (altPacked >>> 16) & 0xff,
      Math.round(packed[o + 8] ?? 255) & 0xff,
    ],
    crownDz: packed[o + 9] ?? 0,
    tipDz: packed[o + 10] ?? 0,
    rootY: packed[o + 11] ?? 0,
    param0: packed[o + 12] ?? 0,
    param1: packed[o + 13] ?? 0,
    param2: packed[o + 14] ?? 0,
    param3: packed[o + 15] ?? 0,
  };
}

export interface CharacterMeshLayer {
  readonly key: string;
  readonly texture: string;
  readonly texSlot: number;
  readonly box: readonly [number, number, number, number];
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly restVerts: readonly number[];
  readonly indices: readonly number[];
  readonly fullIndices?: readonly number[];
  readonly desc: LayerDesc;
}

export interface CharacterPackSpec {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly scale2x: boolean;
  readonly rig: CharacterRigConfig;
  readonly meshes: readonly CharacterMeshLayer[];
  /** Optional fallback texture filenames indexed by texSlot 0..23. */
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
  bodyPivotY: 1.0,
};

export function createMikaDefaultPack(): CharacterPackSpec {
  const meshes: CharacterMeshLayer[] = [];
  const textureNames: string[] = new Array(L2D_MAX_TEX_SLOTS).fill("");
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
      desc: defaultLayerDescForLegacySlot(i, DEFAULT_MIKA_RIG, spec.box, i),
    });
    textureNames[i] = spec.texture;
  }
  textureNames[TEX_SLOT_EYES_HAPPY] = "images/mika_eyes_happy.png";
  textureNames[TEX_SLOT_EYES_BLINK] = "images/mika_eyes_blink.png";
  textureNames[TEX_SLOT_MOUTH_HAPPY] = "images/mika_mouth_happy.png";
  textureNames[TEX_SLOT_MOUTH_SURPRISED] = "images/mika_mouth_surprised.png";
  textureNames[TEX_SLOT_MOUTH_SHY] = "images/mika_mouth_shy.png";

  return {
    id: "mika",
    name: "Mika",
    version: L2D_PAK_VERSION,
    scale2x: false,
    rig: DEFAULT_MIKA_RIG,
    meshes,
    textureNames,
  };
}

export function createEmptyMeshLayer(layerIdx: number): CharacterMeshLayer {
  const key = LIVE2D_LAYER_KEYS[layerIdx] ?? `layer_${layerIdx}`;
  return {
    key,
    texture: "",
    texSlot: 255,
    box: [0, 0, 0, 0],
    vertexCount: 0,
    indexCount: 0,
    restVerts: [],
    indices: [],
    desc: createEmptyLayerDesc(layerIdx),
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
  const rawBodyPivot = f(23, 0.0);
  const bodyPivotY =
    rawBodyPivot > 0.25 && rawBodyPivot <= 1.25 ? rawBodyPivot : 1.0;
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
    layerMask: Math.round(f(20, 0x0fff)) & 0xffff,
    exprMask: Math.round(f(21, 0x001f)) & 0xffff,
    accDz,
    bodyPivotY,
  };
}

/**
 * Decode a firmware bridge mesh array (`charMesh0`..`charMesh15`):
 * Layout: [vc, ic, fullIc, texSlot, bx0, by0, bx1, by1, ...restVerts(vc*6), ...indices(ic), ...fullIndices(fullIc)]
 */
export function decodeBridgeMeshArray(
  layerIdx: number,
  packed: ArrayLike<number>,
  descOverride?: LayerDesc,
  legacyRig?: CharacterRigConfig,
): CharacterMeshLayer {
  const key = LIVE2D_LAYER_KEYS[layerIdx] ?? `layer_${layerIdx}`;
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
  const desc =
    descOverride ??
    defaultLayerDescForLegacySlot(layerIdx, legacyRig ?? DEFAULT_MIKA_RIG, box, texSlot);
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
    desc,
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
  if (version !== L2D_PAK_VERSION && version !== L2D_PAK_VERSION_V2) {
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
  const layerCount = dv.getUint16(off, true);
  const texCount = dv.getUint16(off + 2, true);
  off += 4;

  const meshes: CharacterMeshLayer[] = [];

  if (version === L2D_PAK_VERSION) {
    for (let i = 0; i < L2D_LAYER_COUNT; i++) {
      meshes.push(createEmptyMeshLayer(i));
    }
    for (let m = 0; m < layerCount; m++) {
      if (off + 24 > totalSize) {
        throw new Error("Truncated .l2d.pak v1 mesh descriptor");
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
        const box: [number, number, number, number] = [bx0, by0, bx1, by1];
        meshes[layerIdx] = {
          key: LIVE2D_LAYER_KEYS[layerIdx]!,
          texture: `${id}_slot_${texSlot}`,
          texSlot,
          box,
          vertexCount: vc,
          indexCount: ic,
          restVerts,
          indices,
          fullIndices,
          desc: defaultLayerDescForLegacySlot(layerIdx, rig, box, texSlot),
        };
      }
    }
  } else {
    // `.l2d.pak` v2: 64-byte self-describing LayerDesc per layer (1..L2D_MAX_LAYERS)
    for (let m = 0; m < layerCount; m++) {
      if (off + L2D_LAYER_DESC_BYTES > totalSize) {
        throw new Error("Truncated .l2d.pak v2 LayerDesc");
      }
      const layerId = dv.getUint8(off);
      const texSlot = dv.getUint8(off + 1);
      const parent = dv.getUint8(off + 2);
      const deformMode = dv.getUint8(off + 3);
      const springGroup = dv.getUint8(off + 4);
      const opacityParam = dv.getUint8(off + 5);
      const layerFlags = dv.getUint16(off + 6, true);
      const alt0 = dv.getUint8(off + 8);
      const alt1 = dv.getUint8(off + 9);
      const alt2 = dv.getUint8(off + 10);
      const alt3 = dv.getUint8(off + 11);
      const vc = dv.getUint16(off + 12, true);
      const ic = dv.getUint16(off + 14, true);
      const fullIc = dv.getUint16(off + 16, true);
      // off+18..20 reserved
      const bx0 = dv.getFloat32(off + 20, true);
      const by0 = dv.getFloat32(off + 24, true);
      const bx1 = dv.getFloat32(off + 28, true);
      const by1 = dv.getFloat32(off + 32, true);
      const crownDz = dv.getFloat32(off + 36, true);
      const tipDz = dv.getFloat32(off + 40, true);
      const rootY = dv.getFloat32(off + 44, true);
      const param0 = dv.getFloat32(off + 48, true);
      const param1 = dv.getFloat32(off + 52, true);
      const param2 = dv.getFloat32(off + 56, true);
      const param3 = dv.getFloat32(off + 60, true);
      off += L2D_LAYER_DESC_BYTES;

      if (off + vc * 24 + (ic + fullIc) * 2 > totalSize) {
        throw new Error("Truncated .l2d.pak v2 mesh vertices/indices");
      }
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

      if (meshes.length < L2D_MAX_LAYERS) {
        const desc: LayerDesc = {
          layerId,
          texSlot,
          parent,
          deformMode,
          springGroup,
          opacityParam,
          flags: layerFlags,
          altTex: [alt0, alt1, alt2, alt3],
          crownDz,
          tipDz,
          rootY,
          param0,
          param1,
          param2,
          param3,
        };
        meshes.push({
          key: `layer_${layerId}`,
          texture: `${id}_slot_${texSlot}`,
          texSlot,
          box: [bx0, by0, bx1, by1],
          vertexCount: vc,
          indexCount: ic,
          restVerts,
          indices,
          fullIndices,
          desc,
        });
      }
    }
  }

  const textures: L2dPakTextureEntry[] = [];
  const textureNames: string[] = new Array(L2D_MAX_TEX_SLOTS).fill("");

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
    if (texSlot < L2D_MAX_TEX_SLOTS) {
      textureNames[texSlot] = `${id}_slot_${texSlot}`;
    }
    off += byteLength;
  }

  return {
    pack: {
      id,
      name,
      version,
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
