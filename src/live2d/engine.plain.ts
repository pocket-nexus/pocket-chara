/**
 * Pure TypeScript Live2D ArtMesh Deformer, Physics & Natural Gaze-Follow Engine.
 *
 * Inspired by smooth Live2D-style avatar viewers:
 *   - Touch / drag anywhere -> eyes, 2.5D head (yaw/pitch/roll), torso weight shift,
 *     and 3-segment spring hair smoothly follow your fingertip without dragging the sprite.
 *   - BMI270 IMU tilt -> low-pass filtered tilt naturally drives gaze, head/body lean,
 *     and gravity hair swing when hands-free.
 *   - 6 sticky expressions (Button A on StopWatch, selector on Tab5):
 *     normal, happy, wink (independent L/R eyelid!), shy, surprised, sleepy.
 *   - 4 live motion presets (nod, tilt, breeze, bounce).
 *
 * Architecture constraints preserved:
 *   - ZERO Live2D logic in PocketJS (uses only generic `ui.setMesh(id, tex, bytes)`).
 *   - ZERO `<Mesh>` component in Perceus-UI (mounts standard `<View debugName="mika-..." />`).
 *   - ZERO per-frame heap allocations & ZERO string comparisons in the vertex loop.
 */

import { __pui_findNodeByDebugName } from "perceus-ui";
import { type MikaMeshKey } from "./mika_meshes";
import {
  ACC_STYLE_CAT_EARS_AHOGE,
  ACC_STYLE_EARS_ONLY,
  ACC_STYLE_GLASSES,
  ACC_STYLE_HAIRPIN,
  ACC_STYLE_HAT_RIGID,
  L2D_LAYER_COUNT,
  L2D_TEX_SLOT_COUNT,
  LIVE2D_LAYER_KEYS,
  TEX_SLOT_EYES_BLINK,
  TEX_SLOT_EYES_HAPPY,
  TEX_SLOT_MOUTH_HAPPY,
  TEX_SLOT_MOUTH_SHY,
  TEX_SLOT_MOUTH_SURPRISED,
  createMikaDefaultPack,
  type CharacterMeshLayer,
  type CharacterPackSpec,
  type CharacterRigConfig,
} from "./character_pack.plain";
import {
  bootLive2DTextures,
  consumeBridgeCharacterUpdate,
  getHostUi,
  hwAccelX,
  hwAccelY,
  hwCharCount,
  hwCharIndex,
  hwFaceDetected,
  hwFaceRoll,
  hwFaceSize,
  hwFaceX,
  hwFaceY,
  hwGyroX,
  hwGyroY,
  hwHasPointerBridge,
  hwPointerActive,
  hwPointerX,
  hwPointerY,
  hwTone,
  hwVibrate,
  resolveTextureHandle,
  syncHardwareSensors,
} from "../shared/pak_bridge.plain";

export type Live2DMood = "calm" | "happy" | "wink" | "shy" | "surprised" | "sleepy";
export type Live2DMotion = "none" | "nod" | "tilt" | "breeze" | "bounce" | "fall" | "peek";
export type Live2DGimmick = "none" | "falling" | "fallen_wait" | "climbing_pout" | "peeking";
export type Live2DTrackingMode = "off" | "imu" | "face";

const MOOD_LIST: readonly Live2DMood[] = [
  "calm",
  "happy",
  "wink",
  "shy",
  "surprised",
  "sleepy",
];

const PROP_OPACITY = 69;
const EMPTY_BYTES = new Uint8Array(0);
const LAYER_COUNT = L2D_LAYER_COUNT;

const DEFAULT_MIKA_PACK: CharacterPackSpec = createMikaDefaultPack();
let activePack: CharacterPackSpec = DEFAULT_MIKA_PACK;
let activeRig: CharacterRigConfig = DEFAULT_MIKA_PACK.rig;
let activeExplicitTexHandles: readonly number[] | null = null;
let activeCharIndex = 0;
let activeCharCount = 1;
let lastSyncedCharGen = 0;
let localCharGen = 0;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Frame-rate-independent continuous exponential smoothing factor (never saturates to 1 at 20-30 FPS). */
function expRate(dt: number, k: number): number {
  return 1.0 - Math.exp(-dt * k);
}

// ---------------------------------------------------------------------------
// Cubism-Style 3x3 Master Head Warp Deformer Lattice (9 control points)
// ---------------------------------------------------------------------------
// Domain dynamically adapts to each character's head ellipse AND full head/hair
// bounding box so col=1 sits on `headCx`, row=1 sits on `headCy`, and no hair
// or accessory vertex ever extrapolates outside [0..2].
const LATTICE_N = 3;
let latticeX0 = 0.06;
let latticeStepX = 0.44;
let latticeInvX = 1.0 / latticeStepX;
let latticeY0 = 0.02;
let latticeStepY = 0.50;
let latticeInvY = 1.0 / latticeStepY;

// Dense JS Arrays are ~42% faster than TypedArrays for indexed reads in QuickJS-Oxide
const LATTICE_UX: number[] = new Array(9).fill(0);
const LATTICE_UY: number[] = new Array(9).fill(0);
const LATTICE_Z0: number[] = new Array(9).fill(0);
const warpGridX: number[] = new Array(9).fill(0);
const warpGridY: number[] = new Array(9).fill(0);

function rebuildLatticeForRig(cfg: CharacterRigConfig, _pack?: CharacterPackSpec): void {
  const hcx = cfg.headCx;
  const hcy = cfg.headCy;
  const hrx = cfg.headRx;
  const hry = cfg.headRy;

  // Tight head-focused 3x3 lattice (~1.48x head radii): keeps the face, eyes,
  // cheeks, and mouth spanning the rich central spherical curvature instead of
  // collapsing into a flat linear patch, while outer long-hair vertices
  // smoothly extrapolate from the outer lattice cells with zero folding.
  const halfSpanX = Math.max(0.24, hrx * 1.48);
  const halfSpanY = Math.max(0.26, hry * 1.48);
  latticeX0 = hcx - halfSpanX;
  latticeStepX = halfSpanX;
  latticeInvX = 1.0 / latticeStepX;
  latticeY0 = hcy - halfSpanY;
  latticeStepY = halfSpanY;
  latticeInvY = 1.0 / latticeStepY;

  for (let row = 0; row < LATTICE_N; row++) {
    const gy = latticeY0 + row * latticeStepY;
    const uy = (gy - hcy) / hry;
    for (let col = 0; col < LATTICE_N; col++) {
      const gx = latticeX0 + col * latticeStepX;
      const ux = (gx - hcx) / hrx;
      const idx = row * LATTICE_N + col;
      LATTICE_UX[idx] = ux;
      LATTICE_UY[idx] = uy;
      LATTICE_Z0[idx] = 1.0 / (1.0 + 0.62 * (ux * ux + uy * uy)) - 0.40;
    }
  }
}

rebuildLatticeForRig(activeRig, activePack);

interface MeshBufferSlot {
  readonly layerIdx: number;
  readonly key: MikaMeshKey;
  spec: CharacterMeshLayer;
  readonly debugName: string;
  rv: number[];
  cellIdx: number[];
  cellW: number[];
  buffer: ArrayBuffer;
  dv: DataView;
  bytes: Uint8Array;
  f32: Float32Array;
  cageSpecBytes: Uint8Array;
  cageBasisCount: number;
  hairLen: number;
  nodeId: number;
  texHandle: number;
  cleared: boolean;
}

// Pre-allocated dynamic parameter buffer for generic `OP.setMeshCage` (spec op 65):
//   gridXY[9*2] (18 f32) + offXY (2 f32) + basisXY[max 5*2] (10 f32) + clampMaxY (1 f32) = 31 f32 (124 B)
const CAGE_PARAMS_MAX_FLOATS = 31;
const cageParamsBuf = new ArrayBuffer(CAGE_PARAMS_MAX_FLOATS * 4);
const cageParamsF32 = new Float32Array(cageParamsBuf);
const cageParamsSlices: Uint8Array[] = [
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 0 + 1) * 4),
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 2 + 1) * 4),
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 4 + 1) * 4),
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 6 + 1) * 4),
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 8 + 1) * 4),
  new Uint8Array(cageParamsBuf, 0, (18 + 2 + 10 + 1) * 4),
];
let nextCageSpecId = 1;

// Single-eye wink overlay node (`mika-eyeBlink`) & pre-baked per-eye lash geometry
// Zero per-frame allocations: rebuilt only when character geometry loads!
let eyeBlinkNodeId = 0;
let eyeBlinkCleared = true;
let eyeBlinkBytes: Uint8Array = EMPTY_BYTES;
let eyeBlinkLeftBytes: Uint8Array = EMPTY_BYTES;
let eyeBlinkRightBytes: Uint8Array = EMPTY_BYTES;
let eyeBlinkDv: DataView = new DataView(new ArrayBuffer(0));
let eyeBlinkF32: Float32Array = new Float32Array(0);
let eyeLashLeftIdx: Uint16Array = new Uint16Array(0);
let eyeLashRightIdx: Uint16Array = new Uint16Array(0);
let eyeLashLeftBytes: Uint8Array = EMPTY_BYTES;
let eyeLashRightBytes: Uint8Array = EMPTY_BYTES;
let eyeLashArchW: number[] = [];
let eyeLashIsTop: number[] = [];
let eyeLashActiveMode = 0; // 0 = both eyes, 1 = left only, 2 = right only
let eyeBlinkActiveSide = 0; // 0 = none, 1 = left closed, 2 = right closed

// Pre-baked mouth geometry center (supports off-center mouths cleanly)
let mouthMidGx = 0.5;
let mouthHalfW = 0.5;
let mouthMidStageX = 0.5;

function buildEyeLashAux(spec: CharacterMeshLayer): void {
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  eyeLashActiveMode = 0;
  eyeBlinkActiveSide = 0;
  if (vc <= 0 || ic <= 0) {
    eyeBlinkBytes = EMPTY_BYTES;
    eyeBlinkDv = new DataView(new ArrayBuffer(0));
    eyeBlinkF32 = new Float32Array(0);
    eyeLashLeftIdx = new Uint16Array(0);
    eyeLashRightIdx = new Uint16Array(0);
    eyeLashArchW = [];
    eyeLashIsTop = [];
    return;
  }

  const rv = spec.restVerts;
  // Measure each eye's exact horizontal & vertical span from restVerts
  let lMinX = 1, lMaxX = 0, lMinY = 1, lMaxY = 0;
  let rMinX = 1, rMaxX = 0, rMinY = 1, rMaxY = 0;
  for (let i = 0; i < vc; i++) {
    const gx = rv[i * 6 + 4]!;
    const gy = rv[i * 6 + 5]!;
    if (gx < 0.5) {
      if (gx < lMinX) lMinX = gx;
      if (gx > lMaxX) lMaxX = gx;
      if (gy < lMinY) lMinY = gy;
      if (gy > lMaxY) lMaxY = gy;
    } else {
      if (gx < rMinX) rMinX = gx;
      if (gx > rMaxX) rMaxX = gx;
      if (gy < rMinY) rMinY = gy;
      if (gy > rMaxY) rMaxY = gy;
    }
  }
  const lMidX = (lMinX + lMaxX) * 0.5;
  const lHalfW = Math.max(1e-4, (lMaxX - lMinX) * 0.5);
  const lMidY = (lMinY + lMaxY) * 0.5;
  const rMidX = (rMinX + rMaxX) * 0.5;
  const rHalfW = Math.max(1e-4, (rMaxX - rMinX) * 0.5);
  const rMidY = (rMinY + rMaxY) * 0.5;

  const archW: number[] = new Array(vc).fill(0);
  const isTop: number[] = new Array(vc).fill(0);
  for (let i = 0; i < vc; i++) {
    const gx = rv[i * 6 + 4]!;
    const gy = rv[i * 6 + 5]!;
    if (gx < 0.5) {
      const u = clamp((gx - lMidX) / lHalfW, -1, 1);
      archW[i] = 1.0 - u * u;
      isTop[i] = gy < lMidY ? 1 : 0;
    } else {
      const u = clamp((gx - rMidX) / rHalfW, -1, 1);
      archW[i] = 1.0 - u * u;
      isTop[i] = gy < rMidY ? 1 : 0;
    }
  }
  eyeLashArchW = archW;
  eyeLashIsTop = isTop;

  // Partition triangles into left-eye and right-eye subsets for single-eye wink!
  const lTri: number[] = [];
  const rTri: number[] = [];
  for (let t = 0; t + 2 < ic; t += 3) {
    const i0 = spec.indices[t]!;
    const i1 = spec.indices[t + 1]!;
    const i2 = spec.indices[t + 2]!;
    const avgGx = (rv[i0 * 6 + 4]! + rv[i1 * 6 + 4]! + rv[i2 * 6 + 4]!) / 3.0;
    if (avgGx < 0.5) {
      lTri.push(i0, i1, i2);
    } else {
      rTri.push(i0, i1, i2);
    }
  }
  eyeLashLeftIdx = new Uint16Array(lTri);
  eyeLashRightIdx = new Uint16Array(rTri);

  // Allocate companion mesh buffer for `mika-eyeBlink` (holds at most max(left, right) tris)
  const sideIc = Math.max(lTri.length, rTri.length);
  if (sideIc > 0) {
    const byteLen = 8 + vc * 16 + sideIc * 2;
    const allocLen = (byteLen + 3) & ~3;
    const buf = new ArrayBuffer(allocLen);
    const dv = new DataView(buf);
    const f32 = new Float32Array(buf);
    dv.setUint16(0, vc, true);
    dv.setUint16(2, sideIc, true);
    dv.setUint32(4, 0, true);
    for (let i = 0; i < vc; i++) {
      const i6 = i * 6;
      const base = 2 + i * 4;
      f32[base] = rv[i6]!;
      f32[base + 1] = rv[i6 + 1]!;
      f32[base + 2] = rv[i6 + 2]!;
      f32[base + 3] = rv[i6 + 3]!;
    }
    eyeBlinkBytes = new Uint8Array(buf, 0, byteLen);
    eyeBlinkLeftBytes =
      lTri.length === sideIc ? eyeBlinkBytes : eyeBlinkBytes.subarray(0, 8 + vc * 16 + lTri.length * 2);
    eyeBlinkRightBytes =
      rTri.length === sideIc ? eyeBlinkBytes : eyeBlinkBytes.subarray(0, 8 + vc * 16 + rTri.length * 2);
    eyeBlinkDv = dv;
    eyeBlinkF32 = f32;
  } else {
    eyeBlinkBytes = EMPTY_BYTES;
    eyeBlinkLeftBytes = EMPTY_BYTES;
    eyeBlinkRightBytes = EMPTY_BYTES;
    eyeBlinkDv = new DataView(new ArrayBuffer(0));
    eyeBlinkF32 = new Float32Array(0);
  }
}

function buildMouthAux(spec: CharacterMeshLayer): void {
  const vc = spec.vertexCount;
  if (vc <= 0) {
    mouthMidGx = 0.5;
    mouthHalfW = 0.5;
    mouthMidStageX = activeRig.headCx;
    return;
  }
  const rv = spec.restVerts;
  let minGx = 1, maxGx = 0, minRx = 1, maxRx = 0;
  for (let i = 0; i < vc; i++) {
    const rx = rv[i * 6]!;
    const gx = rv[i * 6 + 4]!;
    if (gx < minGx) minGx = gx;
    if (gx > maxGx) maxGx = gx;
    if (rx < minRx) minRx = rx;
    if (rx > maxRx) maxRx = rx;
  }
  mouthMidGx = (minGx + maxGx) * 0.5;
  mouthHalfW = Math.max(1e-4, (maxGx - minGx) * 0.5);
  mouthMidStageX = (minRx + maxRx) * 0.5;
}

function buildSlotGeometry(slot: MeshBufferSlot, spec: CharacterMeshLayer): void {
  slot.spec = spec;
  slot.hairLen = Math.max(0.08, (spec.box[3] ?? 1) - (spec.box[1] ?? 0));
  if (slot.key === "eyeLash") buildEyeLashAux(spec);
  else if (slot.key === "mouth") buildMouthAux(spec);
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  if (vc <= 0 || ic <= 0) {
    slot.rv = [];
    slot.cellIdx = [];
    slot.cellW = [];
    slot.buffer = new ArrayBuffer(0);
    slot.dv = new DataView(slot.buffer);
    slot.bytes = EMPTY_BYTES;
    slot.f32 = new Float32Array(0);
    slot.cageSpecBytes = EMPTY_BYTES;
    slot.cageBasisCount = 0;
    return;
  }
  const byteLen = 8 + vc * 16 + ic * 2;
  const allocLen = (byteLen + 3) & ~3; // Float32Array requires 4-byte multiple even when ic is odd!
  const buffer = new ArrayBuffer(allocLen);
  const bytes = new Uint8Array(buffer, 0, byteLen);
  const dv = new DataView(buffer);
  const f32 = new Float32Array(buffer);

  // Static header: [u16 vcount, u16 icount, u32 flags = 0]
  dv.setUint16(0, vc, true);
  dv.setUint16(2, ic, true);
  dv.setUint32(4, 0, true);

  // Static rest verts + pre-baked 3x3 Warp Deformer bilinear cell weights (plain JS Arrays for fast QuickJS-Oxide indexing)
  const rv: number[] = new Array(spec.restVerts.length);
  for (let k = 0; k < spec.restVerts.length; k++) rv[k] = spec.restVerts[k]!;
  const cellIdx: number[] = new Array(vc).fill(0);
  const cellW: number[] = new Array(vc * 4).fill(0);
  for (let i = 0; i < vc; i++) {
    const i6 = i * 6;
    const rx = rv[i6]!;
    const ry = rv[i6 + 1]!;
    const base = 2 + i * 4;
    f32[base] = rx;
    f32[base + 1] = ry;
    f32[base + 2] = rv[i6 + 2]!;
    f32[base + 3] = rv[i6 + 3]!;

    const fx = (rx - latticeX0) * latticeInvX;
    const fy = (ry - latticeY0) * latticeInvY;
    const ix = fx < 0 ? 0 : fx >= 2 ? 1 : fx | 0;
    const iy = fy < 0 ? 0 : fy >= 2 ? 1 : fy | 0;
    // Allow smooth linear extrapolation outside [0..1] for long back-hair ends
    // while keeping weights summing identically to 1.0.
    const tx = clamp(fx - ix, -0.75, 1.75);
    const ty = clamp(fy - iy, -0.75, 1.75);
    const omx = 1.0 - tx;
    const omy = 1.0 - ty;
    cellIdx[i] = iy * LATTICE_N + ix;
    const wBase = i * 4;
    cellW[wBase] = omx * omy;
    cellW[wBase + 1] = tx * omy;
    cellW[wBase + 2] = omx * ty;
    cellW[wBase + 3] = tx * ty;
  }

  // Static u16 indices written once (normal mode)
  const idxBase = 8 + vc * 16;
  for (let i = 0; i < ic; i++) {
    dv.setUint16(idxBase + i * 2, spec.indices[i]!, true);
  }

  slot.rv = rv;
  slot.cellIdx = cellIdx;
  slot.cellW = cellW;
  slot.buffer = buffer;
  slot.dv = dv;
  slot.bytes = bytes;
  slot.f32 = f32;
  buildCageSpecForSlot(slot, spec, rv, cellIdx, cellW);
  if (slot.key === "eyeLash") {
    const lLen = 8 + vc * 16 + eyeLashLeftIdx.length * 2;
    const rLen = 8 + vc * 16 + eyeLashRightIdx.length * 2;
    eyeLashLeftBytes = lLen <= bytes.byteLength ? bytes.subarray(0, lLen) : bytes;
    eyeLashRightBytes = rLen <= bytes.byteLength ? bytes.subarray(0, rLen) : bytes;
  }
}

/**
 * Pre-bake static per-vertex cage weights and linear basis scalars for generic
 * `ui.setMeshCage` (spec op 65) once on character load so steady-state frames
 * execute zero per-vertex loops in JS.
 */
function buildCageSpecForSlot(
  slot: MeshBufferSlot,
  spec: CharacterMeshLayer,
  rv: number[],
  cellIdx: number[],
  cellW: number[],
): void {
  const sIdx = slot.layerIdx;
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  if (sIdx === 1 || vc <= 0 || ic <= 0) {
    slot.cageSpecBytes = EMPTY_BYTES;
    slot.cageBasisCount = 0;
    return;
  }

  let basisCount = 0;
  let cageFlags = 0;
  if (sIdx === 0) {
    basisCount = 4;
    cageFlags = 1;
  } else if (sIdx === 2) {
    basisCount = 2;
  } else if (sIdx === 3 || sIdx === 6) {
    basisCount = 0;
  } else if (sIdx === 4) {
    basisCount = 2;
  } else if (sIdx === 5) {
    basisCount = 4;
  } else if (sIdx === 7) {
    basisCount = 3;
  } else if (sIdx === 8 || sIdx === 9) {
    basisCount = 5;
    cageFlags = 1;
  } else if (sIdx === 10) {
    basisCount = 2;
    cageFlags = 1;
  } else if (sIdx === 11) {
    basisCount = 3;
  }

  const vertStride = 28 + basisCount * 4;
  const totalBytes = 16 + vc * vertStride + ic * 2;
  const buf = new ArrayBuffer(totalBytes);
  const dv = new DataView(buf);
  const specId = (nextCageSpecId = (nextCageSpecId + 1) >>> 0 || 1);

  dv.setUint16(0, vc, true);
  dv.setUint16(2, ic, true);
  dv.setUint8(4, LATTICE_N);
  dv.setUint8(5, LATTICE_N);
  dv.setUint8(6, basisCount);
  dv.setUint8(7, cageFlags);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, specId, true);

  const headCx = activeRig.headCx;
  const headRx = activeRig.headRx;
  const eyeCenterY = activeRig.eyeCenterY;
  const irisCenterY = activeRig.irisCenterY;
  const mouthCenterY = activeRig.mouthCenterY;
  const accStyle = activeRig.accStyle;
  const accSplitL = activeRig.accSplitL;
  const accSplitR = activeRig.accSplitR;
  const accEarSeamY = activeRig.accEarSeamY;
  const accAhogeSeamY = activeRig.accAhogeSeamY;
  const accEarSpan = Math.max(0.08, accEarSeamY - (spec.box[1] ?? 0.05));
  const invAccEarSpan = 1.0 / accEarSpan;
  const accAhogeSpan = Math.max(0.05, accAhogeSeamY - (spec.box[1] ?? 0.03));
  const invAccAhogeSpan = 1.0 / accAhogeSpan;
  const invMouthHalfW = 1.0 / mouthHalfW;
  const cheekYLo = eyeCenterY + 0.01;
  const cheekYHi = mouthCenterY + 0.10;
  const invCheekYSpan = 1.0 / Math.max(0.06, cheekYHi - cheekYLo);
  const invCheekXSpan = 1.0 / Math.max(0.08, headRx * 0.72);

  for (let i = 0; i < vc; i++) {
    const i6 = i * 6;
    const rx = rv[i6]!;
    const ry = rv[i6 + 1]!;
    const u = rv[i6 + 2]!;
    const v = rv[i6 + 3]!;
    const gx = rv[i6 + 4]!;
    const gy = rv[i6 + 5]!;
    const wBase = i << 2;
    const off = 16 + i * vertStride;

    dv.setFloat32(off, u, true);
    dv.setFloat32(off + 4, v, true);
    dv.setUint16(off + 8, cellIdx[i]!, true);
    dv.setUint16(off + 10, 0, true);
    dv.setFloat32(off + 12, cellW[wBase]!, true);
    dv.setFloat32(off + 16, cellW[wBase + 1]!, true);
    dv.setFloat32(off + 20, cellW[wBase + 2]!, true);
    dv.setFloat32(off + 24, cellW[wBase + 3]!, true);

    if (sIdx === 0) {
      if (gy <= 0.14) {
        dv.setFloat32(off + 28, 0, true);
        dv.setFloat32(off + 32, 0, true);
        dv.setFloat32(off + 36, 0, true);
        dv.setFloat32(off + 40, 0, true);
      } else {
        const t = (gy - 0.14) * 1.1627906976744187;
        const t2 = t * t;
        dv.setFloat32(off + 28, t, true);
        dv.setFloat32(off + 32, t2, true);
        dv.setFloat32(off + 36, t2 * t, true);
        dv.setFloat32(off + 40, (gx - 0.5) * t2, true);
      }
    } else if (sIdx === 2) {
      let b0 = 0;
      let b1 = 0;
      if (ry > cheekYLo && ry < cheekYHi) {
        const dxC = rx - headCx;
        const absDx = dxC < 0 ? -dxC : dxC;
        if (absDx > 0.03) {
          const yNorm = clamp((ry - cheekYLo) * invCheekYSpan, 0, 1);
          const cheekMask = Math.sin(yNorm * Math.PI);
          const cheekSide = clamp((absDx - 0.03) * invCheekXSpan, 0, 1);
          const puffW = cheekMask * cheekSide;
          b0 = puffW * (dxC >= 0 ? 1.0 : -1.0);
          b1 = puffW * 0.25;
        }
      }
      dv.setFloat32(off + 28, b0, true);
      dv.setFloat32(off + 32, b1, true);
    } else if (sIdx === 4) {
      const isLeft = gx < 0.5;
      const dyBase = eyeCenterY - ry;
      dv.setFloat32(off + 28, isLeft ? dyBase : 0, true);
      dv.setFloat32(off + 32, isLeft ? 0 : dyBase, true);
    } else if (sIdx === 5) {
      const isLeft = gx < 0.5;
      const dyBase = irisCenterY - ry;
      dv.setFloat32(off + 28, isLeft ? 1.0 : 0.0, true);
      dv.setFloat32(off + 32, isLeft ? 0.0 : 1.0, true);
      dv.setFloat32(off + 36, isLeft ? dyBase : 0.0, true);
      dv.setFloat32(off + 40, isLeft ? 0.0 : dyBase, true);
    } else if (sIdx === 7) {
      let uNorm = (gx - mouthMidGx) * invMouthHalfW;
      if (uNorm < -1.0) uNorm = -1.0;
      else if (uNorm > 1.0) uNorm = 1.0;
      dv.setFloat32(off + 28, rx - mouthMidStageX, true);
      dv.setFloat32(off + 32, ry - mouthCenterY, true);
      dv.setFloat32(off + 36, -(uNorm * uNorm), true);
    } else if (sIdx === 8 || sIdx === 9) {
      const isLeftLock = sIdx === 8;
      dv.setFloat32(off + 28, gy, true);
      if (gy <= 0.14) {
        dv.setFloat32(off + 32, 0, true);
        dv.setFloat32(off + 36, 0, true);
        dv.setFloat32(off + 40, 0, true);
        dv.setFloat32(off + 44, 0, true);
      } else {
        const t = (gy - 0.14) * 1.1627906976744187;
        const t2 = t * t;
        const outerEdge = isLeftLock ? 1.0 - gx : gx;
        const sideDir = isLeftLock ? -1.0 : 1.0;
        dv.setFloat32(off + 32, t, true);
        dv.setFloat32(off + 36, t2, true);
        dv.setFloat32(off + 40, t2 * t, true);
        dv.setFloat32(off + 44, sideDir * outerEdge * t, true);
      }
    } else if (sIdx === 10) {
      dv.setFloat32(off + 28, gy, true);
      if (gy <= 0.14) {
        dv.setFloat32(off + 32, 0, true);
      } else {
        const t = (gy - 0.14) * 1.1627906976744187;
        dv.setFloat32(off + 32, t * t, true);
      }
    } else if (sIdx === 11) {
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) {
        if (gx < accSplitL) {
          b0 = clamp((accEarSeamY - ry) * invAccEarSpan, 0, 1);
        } else if (gx > accSplitR) {
          b1 = clamp((accEarSeamY - ry) * invAccEarSpan, 0, 1);
        } else if (accStyle === ACC_STYLE_CAT_EARS_AHOGE) {
          b2 = clamp((accAhogeSeamY - ry) * invAccAhogeSpan, 0, 1);
        }
      }
      dv.setFloat32(off + 28, b0, true);
      dv.setFloat32(off + 32, b1, true);
      dv.setFloat32(off + 36, b2, true);
    }
  }

  const idxOff = 16 + vc * vertStride;
  for (let i = 0; i < ic; i++) {
    dv.setUint16(idxOff + i * 2, spec.indices[i]!, true);
  }
  slot.cageSpecBytes = new Uint8Array(buf);
  slot.cageBasisCount = basisCount;
}

function createMeshSlot(layerIdx: number): MeshBufferSlot {
  const key = LIVE2D_LAYER_KEYS[layerIdx]!;
  const spec = activePack.meshes[layerIdx]!;
  const slot: MeshBufferSlot = {
    layerIdx,
    key,
    spec,
    debugName: `mika-${key}`,
    rv: [],
    cellIdx: [],
    cellW: [],
    buffer: new ArrayBuffer(0),
    dv: new DataView(new ArrayBuffer(0)),
    bytes: EMPTY_BYTES,
    f32: new Float32Array(0),
    cageSpecBytes: EMPTY_BYTES,
    cageBasisCount: 0,
    hairLen: 0.5,
    nodeId: 0,
    texHandle: -1,
    cleared: false,
  };
  buildSlotGeometry(slot, spec);
  return slot;
}

const slots: MeshBufferSlot[] = [];
for (let i = 0; i < LAYER_COUNT; i++) {
  slots.push(createMeshSlot(i));
}

// Continuous Live2D parameters (Cubism-style continuous parameter rig)
const rig = {
  stagePx: 376,
  stageOffsetX: 49,
  stageOffsetY: 64,
  drawerOpen: false,
  tab5PanelOpen: true,
  time: 0,
  mood: "calm" as Live2DMood,
  imuEnabled: true,
  faceEnabled: false,
  autoGaze: true,
  physicsStrength: 1.0,

  // Active one-shot motion preset (nod / tilt / breeze / bounce)
  motion: "none" as Live2DMotion,
  motionTime: 0,
  motionDuration: 0,

  // Core head/body pose (smoothly follows fingertip / IMU / motion)
  angleX: 0,
  angleY: 0,
  angleZ: 0,
  targetAngleX: 0,
  targetAngleY: 0,
  targetAngleZ: 0,
  prevAngleX: 0,
  prevAngleY: 0,
  bodyAngleX: 0,
  bodyAngleZ: 0,
  breath: 0,

  // Eyes & independent L/R eyelids (enables true Wink + natural blink!)
  eyeBallX: 0,
  eyeBallY: 0,
  targetEyeX: 0,
  targetEyeY: 0,
  leftEyeOpen: 1,
  rightEyeOpen: 1,
  eyeSmile: 0,
  blinkTimer: 2.8,
  blinkPhase: 0,

  // Mouth & blush
  mouthOpenY: 0,
  mouthForm: 0.15,
  blush: 0.0,
  lastBlushOpacity: -1,

  // Smooth fingertip follow state (NO character dragging!)
  touchActive: false,
  touchHoldTimer: 0, // brief natural afterglow after lifting finger
  touchNormX: 0, // [-1..1] relative to face center
  touchNormY: 0,

  // Low-pass filtered IMU tilt + adaptive upright pitch baseline + shake detector
  imuSmoothX: 0,
  imuSmoothY: 0,
  imuBaseY: 0,
  imuPrevRawX: 0,
  imuPrevRawY: 0,
  imuRawInit: false,
  imuShakeEnergy: 0,
  imuShakeCooldown: 0,

  // Interactive ita-bag / companion gimmick state machine
  // (IMU shake-fall -> off-screen pause -> climb-up pout, plus hide-and-peek!)
  gimmick: "none" as Live2DGimmick,
  gimmickTime: 0,
  fallDir: 1,
  dropY: 0,      // normalized stage drop (0 = upright, ~0.46 = peek, ~1.18 = fallen off bottom)
  fallX: 0,      // normalized horizontal tumble shift
  fallRoll: 0,   // extra rigid roll (rad) during tumble/fall
  poutAmount: 0, // 0..1 grumpy puffed-cheek pout overlay after climbing back up
  offscreenCleared: false,

  // Quantized torso cache for stepped body throttling (skips redundant lower-screen damage)
  bodyCacheValid: false,
  bodyQx: 0,
  bodyQy: 0,
  bodyQz: 0,
  bodyQb: 0,
  bodyQDrop: 0,
  bodyQFallX: 0,
  bodyQFallR: 0,

  // Smooth front-camera face tracking (Tab5 SC2356/SC202CS + ESP-DL)
  faceSmoothX: 0,
  faceSmoothY: 0,
  faceSmoothRoll: 0,
  faceHoldTimer: 0,

  // Cat ears & ahoge dynamics
  earFold: 0,
  earTwitch: 0,
  earTwitchV: 0,

  // 3-segment chained hair spring pendulums (root -> mid -> tip S-curve!)
  hairL0: 0, hairL0V: 0,
  hairL1: 0, hairL1V: 0,
  hairL2: 0, hairL2V: 0,
  hairR0: 0, hairR0V: 0,
  hairR1: 0, hairR1V: 0,
  hairR2: 0, hairR2V: 0,
  hairB0: 0, hairB0V: 0,
  hairB1: 0, hairB1V: 0,
  hairB2: 0, hairB2V: 0,
  bangs: 0, bangsV: 0,
  ahoge: 0, ahogeV: 0,

  // Subtle vertical bounce spring (expression switch / tap nod / bounce motion)
  bounceY: 0,
  bounceYV: 0,

  // Organic idle gaze wander when hands-free
  idleGazeTimer: 1.8,
  idleTargetX: 0,
  idleTargetY: 0,
};

// Cached alternate expression texture handles
let texEyesHappy = -1;
let texEyesBlink = -1;
let texMouthHappy = -1;
let texMouthSurp = -1;
let texMouthShy = -1;
let texturesBound = false;
let nodesBound = false;
let prevHwPointerDown = false;
let hwPointerBlocked = false;

let lastSyncedMoodCode = 0;

function moodToCode(m: Live2DMood): number {
  if (m === "happy") return 1;
  if (m === "wink") return 2;
  if (m === "shy") return 3;
  if (m === "surprised") return 4;
  if (m === "sleepy") return 5;
  return 0;
}

export function getLive2DMoodCode(): number {
  return moodToCode(rig.mood);
}

export function consumeLive2DHudDirty(): boolean {
  const code = moodToCode(rig.mood);
  if (code !== lastSyncedMoodCode) {
    lastSyncedMoodCode = code;
    return true;
  }
  return false;
}

export function consumeLive2DCharacterDirty(): boolean {
  if (localCharGen !== lastSyncedCharGen) {
    lastSyncedCharGen = localCharGen;
    return true;
  }
  return false;
}

export function getActiveLive2DCharacterId(): string {
  return activePack.id;
}

export function getActiveLive2DCharacterName(): string {
  return activePack.name;
}

export function getActiveLive2DCharacterIndex(): number {
  return activeCharIndex;
}

export function getActiveLive2DCharacterCount(): number {
  return activeCharCount;
}

export function getActiveLive2DCharacterRig(): CharacterRigConfig {
  return activeRig;
}

/**
 * Hot-swap the active Live2D character pack (`.l2d.pak` or built-in default)
 * without tearing down Perceus-UI `<View>` host nodes.
 */
export function loadLive2DCharacterPack(
  pack: CharacterPackSpec,
  explicitTexHandles?: readonly number[] | null,
  rosterMeta?: { index?: number; count?: number },
): void {
  activePack = pack;
  activeRig = pack.rig;
  activeExplicitTexHandles =
    explicitTexHandles && explicitTexHandles.length >= L2D_LAYER_COUNT
      ? explicitTexHandles.slice(0, L2D_TEX_SLOT_COUNT)
      : null;

  if (rosterMeta) {
    if (typeof rosterMeta.index === "number") activeCharIndex = Math.max(0, rosterMeta.index | 0);
    if (typeof rosterMeta.count === "number") activeCharCount = Math.max(1, rosterMeta.count | 0);
  }

  rebuildLatticeForRig(activeRig, activePack);

  const ui = getHostUi();
  if (eyeBlinkNodeId > 0 && ui && typeof ui.setMesh === "function") {
    ui.setMesh(eyeBlinkNodeId, -1, EMPTY_BYTES);
    eyeBlinkCleared = true;
  }
  for (let i = 0; i < LAYER_COUNT; i++) {
    const slot = slots[i]!;
    const layerSpec = pack.meshes[i]!;
    buildSlotGeometry(slot, layerSpec);
    slot.texHandle = -1;
    slot.cleared = false;
    if (layerSpec.vertexCount === 0 && slot.nodeId > 0 && ui && typeof ui.setMesh === "function") {
      ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
      slot.cleared = true;
    }
  }

  texEyesHappy = -1;
  texEyesBlink = -1;
  texMouthHappy = -1;
  texMouthSurp = -1;
  texMouthShy = -1;
  texturesBound = false;
  rig.lastBlushOpacity = -1;
  rig.bodyCacheValid = false;
  rig.offscreenCleared = false;
  rig.bounceYV -= 0.24;
  localCharGen++;
}

export function restoreDefaultLive2DCharacter(rosterMeta?: { index?: number; count?: number }): void {
  loadLive2DCharacterPack(DEFAULT_MIKA_PACK, null, rosterMeta ?? { index: 0, count: activeCharCount });
}

export function configureLive2DStage(stagePx: number, offsetX = 45, offsetY = 90): void {
  rig.stagePx = stagePx > 0 ? stagePx : 376;
  rig.stageOffsetX = offsetX;
  rig.stageOffsetY = offsetY;
  rig.bodyCacheValid = false;
}

export function setLive2DDrawerOpen(open: boolean): void {
  rig.drawerOpen = open;
  if (open) {
    rig.touchActive = false;
    hwPointerBlocked = true;
  }
}

export function setLive2DTab5PanelOpen(open: boolean): void {
  rig.tab5PanelOpen = open;
  if (rig.stagePx === 360) {
    rig.stageOffsetX = open ? 0 : 140;
  }
  rig.bodyCacheValid = false;
  rig.touchActive = false;
  hwPointerBlocked = true;
}

export function resetLive2DEngine(): void {
  rig.time = 0;
  rig.mood = "calm";
  rig.motion = "none";
  rig.motionTime = 0;
  rig.motionDuration = 0;
  rig.angleX = 0;
  rig.angleY = 0;
  rig.angleZ = 0;
  rig.targetAngleX = 0;
  rig.targetAngleY = 0;
  rig.targetAngleZ = 0;
  rig.prevAngleX = 0;
  rig.prevAngleY = 0;
  rig.bodyAngleX = 0;
  rig.bodyAngleZ = 0;
  rig.eyeBallX = 0;
  rig.eyeBallY = 0;
  rig.targetEyeX = 0;
  rig.targetEyeY = 0;
  rig.leftEyeOpen = 1;
  rig.rightEyeOpen = 1;
  rig.eyeSmile = 0;
  rig.blinkTimer = 2.8;
  rig.blinkPhase = 0;
  rig.mouthOpenY = 0;
  rig.mouthForm = 0.15;
  rig.blush = 0;
  rig.lastBlushOpacity = -1;
  rig.touchActive = false;
  rig.touchHoldTimer = 0;
  rig.touchNormX = 0;
  rig.touchNormY = 0;
  rig.drawerOpen = false;
  rig.tab5PanelOpen = true;
  rig.imuSmoothX = 0;
  rig.imuSmoothY = 0;
  rig.imuBaseY = 0;
  rig.imuPrevRawX = 0;
  rig.imuPrevRawY = 0;
  rig.imuRawInit = false;
  rig.imuShakeEnergy = 0;
  rig.imuShakeCooldown = 0;
  rig.gimmick = "none";
  rig.gimmickTime = 0;
  rig.fallDir = 1;
  rig.dropY = 0;
  rig.fallX = 0;
  rig.fallRoll = 0;
  rig.poutAmount = 0;
  rig.offscreenCleared = false;
  rig.bodyCacheValid = false;
  rig.faceEnabled = false;
  rig.faceSmoothX = 0;
  rig.faceSmoothY = 0;
  rig.faceSmoothRoll = 0;
  rig.faceHoldTimer = 0;
  prevHwPointerDown = false;
  hwPointerBlocked = false;
  rig.earFold = 0;
  rig.earTwitch = 0;
  rig.earTwitchV = 0;
  rig.hairL0 = 0; rig.hairL0V = 0;
  rig.hairL1 = 0; rig.hairL1V = 0;
  rig.hairL2 = 0; rig.hairL2V = 0;
  rig.hairR0 = 0; rig.hairR0V = 0;
  rig.hairR1 = 0; rig.hairR1V = 0;
  rig.hairR2 = 0; rig.hairR2V = 0;
  rig.hairB0 = 0; rig.hairB0V = 0;
  rig.hairB1 = 0; rig.hairB1V = 0;
  rig.hairB2 = 0; rig.hairB2V = 0;
  rig.bangs = 0; rig.bangsV = 0;
  rig.ahoge = 0; rig.ahogeV = 0;
  rig.bounceY = 0; rig.bounceYV = 0;
  rig.idleTargetX = 0;
  rig.idleTargetY = 0;
  texturesBound = false;
  nodesBound = false;
  lastSyncedMoodCode = 0;
  activePack = DEFAULT_MIKA_PACK;
  activeRig = DEFAULT_MIKA_PACK.rig;
  activeExplicitTexHandles = null;
  activeCharIndex = 0;
  activeCharCount = 1;
  localCharGen = 0;
  lastSyncedCharGen = 0;
  rebuildLatticeForRig(activeRig, activePack);
  eyeBlinkNodeId = 0;
  eyeBlinkCleared = true;
  for (let i = 0; i < LAYER_COUNT; i++) {
    const slot = slots[i]!;
    buildSlotGeometry(slot, activePack.meshes[i]!);
    slot.nodeId = 0;
    slot.texHandle = -1;
    slot.cleared = false;
  }
}

export function setLive2DMood(mood: Live2DMood): void {
  rig.mood = mood;
  // Subtle physical reaction on expression switch
  if (mood === "surprised") {
    rig.bounceYV -= 0.42;
    rig.earTwitchV -= 5.2;
    rig.ahogeV += 7.0;
  } else if (mood === "happy" || mood === "wink") {
    rig.bounceYV -= 0.20;
    rig.earTwitchV += 3.2;
    rig.ahogeV += 4.2;
  } else if (mood === "shy") {
    rig.earTwitchV += 2.2;
  }
  hwVibrate(14, 38);
}

export function cycleLive2DMoodCode(dir: number): number {
  const cur = moodToCode(rig.mood);
  const n = MOOD_LIST.length;
  const next = (cur + (dir >= 0 ? 1 : n - 1)) % n;
  const nextMood = MOOD_LIST[next]!;
  setLive2DMood(nextMood);
  hwTone(next === 0 ? 520 : next === 1 ? 680 : next === 2 ? 740 : next === 3 ? 600 : next === 4 ? 820 : 440, 0.025);
  return next;
}

export function triggerLive2DFall(dir = 1): void {
  rig.gimmick = "falling";
  rig.gimmickTime = 0;
  rig.fallDir = dir < 0 ? -1 : 1;
  rig.imuShakeEnergy = 0;
  rig.imuShakeCooldown = 4.5;
  rig.motion = "none";
  rig.motionTime = 0;
  rig.motionDuration = 0;
  rig.poutAmount = 0;
  // Startled hair whip & upward jolt right before tumbling off the bottom edge
  rig.bounceYV -= 0.55;
  rig.earTwitchV -= 6.0;
  rig.ahogeV += rig.fallDir * 8.5;
  rig.hairL0V += rig.fallDir * 5.2;
  rig.hairR0V += rig.fallDir * 5.2;
  rig.hairB0V += rig.fallDir * 4.5;
  rig.bangsV += rig.fallDir * 4.8;
  hwVibrate(24, 65);
  hwTone(780, 0.045);
}

export function triggerLive2DPeek(): void {
  rig.gimmick = "peeking";
  rig.gimmickTime = 0;
  rig.motion = "none";
  rig.motionTime = 0;
  rig.motionDuration = 0;
  rig.poutAmount = 0;
  rig.bounceYV += 0.25;
  hwVibrate(12, 36);
}

export function triggerLive2DMotion(motion: Live2DMotion): void {
  if (motion === "fall") {
    triggerLive2DFall(rig.angleX < -0.05 ? -1 : 1);
    return;
  }
  if (motion === "peek") {
    triggerLive2DPeek();
    return;
  }
  rig.motion = motion;
  rig.motionTime = 0;
  if (motion === "nod") rig.motionDuration = 0.95;
  else if (motion === "tilt") rig.motionDuration = 1.45;
  else if (motion === "breeze") rig.motionDuration = 2.0;
  else if (motion === "bounce") rig.motionDuration = 0.85;
  else rig.motionDuration = 0;

  if (motion === "bounce") {
    rig.bounceYV -= 0.58;
    rig.ahogeV += 6.5;
  } else if (motion === "breeze") {
    rig.hairL0V += 3.2;
    rig.hairR0V += 3.2;
    rig.hairB0V += 2.8;
    rig.bangsV += 3.8;
    rig.ahogeV += 6.0;
  } else if (motion === "tilt") {
    rig.earTwitchV += 3.6;
  }
}

export function setLive2DOptions(opts: {
  trackingMode?: Live2DTrackingMode;
  imuEnabled?: boolean;
  faceEnabled?: boolean;
  autoGaze?: boolean;
  physicsStrength?: number;
}): void {
  if (opts.trackingMode !== undefined) {
    rig.imuEnabled = opts.trackingMode === "imu";
    rig.faceEnabled = opts.trackingMode === "face";
    if (!rig.faceEnabled) {
      rig.faceHoldTimer = 0;
    }
  } else {
    // Enforce strict mutual exclusion: IMU and Face tracking never coexist
    if (opts.faceEnabled !== undefined) {
      rig.faceEnabled = opts.faceEnabled;
      if (opts.faceEnabled) {
        rig.imuEnabled = false;
      } else {
        rig.faceHoldTimer = 0;
      }
    }
    if (opts.imuEnabled !== undefined) {
      rig.imuEnabled = opts.imuEnabled;
      if (opts.imuEnabled) {
        rig.faceEnabled = false;
        rig.faceHoldTimer = 0;
      }
    }
  }
  if (opts.autoGaze !== undefined) rig.autoGaze = opts.autoGaze;
  if (opts.physicsStrength !== undefined) rig.physicsStrength = clamp(opts.physicsStrength, 0.4, 1.8);
}

/**
 * Pure fingertip gaze/head/body follow (no dragging the character!).
 * Maps screen touch position relative to Mika's face center into smooth look targets.
 */
function updateTouchAim(localX: number, localY: number): void {
  const S = rig.stagePx > 0 ? rig.stagePx : 376;
  const nx = clamp(localX / S, 0, 1);
  const ny = clamp(localY / S, 0, 1);

  // Face/eye center sits around (headCx, eyeCenterY) in normalized stage coordinates.
  // Gentle non-linear soft-knee curve makes small movements expressive while keeping
  // extreme screen corners clean and distortion-free.
  const rawX = (nx - activeRig.headCx) * 2.15;
  const rawY = (ny - activeRig.eyeCenterY) * 2.15;
  const aimX = clamp(rawX / (1.0 + Math.abs(rawX) * 0.22), -1.0, 1.0);
  const aimY = clamp(rawY / (1.0 + Math.abs(rawY) * 0.22), -1.0, 1.0);

  rig.touchNormX = aimX;
  rig.touchNormY = aimY;
  rig.touchHoldTimer = 0.28;

  // Eyes lead strongly toward fingertip
  rig.targetEyeX = clamp(aimX * 1.15, -1.0, 1.0);
  rig.targetEyeY = clamp(aimY * 1.08, -1.0, 1.0);

  // Head turns naturally toward fingertip with coupled Z tilt (like Live2D cursor follow)
  rig.targetAngleX = aimX * 1.05;
  rig.targetAngleY = aimY * 0.92;
  rig.targetAngleZ = clamp(aimX * 0.36 - aimX * aimY * 0.16, -0.55, 0.55);
}

export function live2DTouchStart(localX: number, localY: number): void {
  rig.touchActive = true;
  updateTouchAim(localX, localY);
}

export function live2DTouchMove(localX: number, localY: number): void {
  if (!rig.touchActive) {
    live2DTouchStart(localX, localY);
    return;
  }
  updateTouchAim(localX, localY);
}

export function live2DTouchStartScreen(screenX: number, screenY: number): void {
  live2DTouchStart(screenX - rig.stageOffsetX, screenY - rig.stageOffsetY);
}

export function live2DTouchMoveScreen(screenX: number, screenY: number): void {
  live2DTouchMove(screenX - rig.stageOffsetX, screenY - rig.stageOffsetY);
}

export function live2DTouchEnd(): void {
  rig.touchActive = false;
  // Keep a short 0.28s natural afterglow before smoothly relaxing back to center / IMU
  rig.touchHoldTimer = 0.28;
}

/**
 * Quick tap without dragging: gentle blink + playful ear twitch + subtle nod
 * (does NOT hijack expression or yank the character).
 */
export function live2DQuickTap(): void {
  if (rig.mood !== "sleepy" && rig.mood !== "happy") {
    rig.blinkPhase = 0.001;
  }
  rig.earTwitchV += 4.2;
  rig.ahogeV += 5.0;
  rig.bounceYV -= 0.18;
  hwVibrate(12, 34);
}

// ---------------------------------------------------------------------------
// Zero-Alloc Deformer Submission
// ---------------------------------------------------------------------------

function resolvePackTextureSlot(slotIdx: number, fallbackName: string): number {
  if (activeExplicitTexHandles && slotIdx >= 0 && slotIdx < activeExplicitTexHandles.length) {
    const h = activeExplicitTexHandles[slotIdx];
    if (typeof h === "number" && h >= 0) return h;
  }
  if (fallbackName) {
    return resolveTextureHandle(fallbackName);
  }
  return -1;
}

function ensureHostBindings(): void {
  if (!texturesBound) {
    bootLive2DTextures();
    let expectedCount = 0;
    let boundCount = 0;
    for (let i = 0; i < LAYER_COUNT; i++) {
      const slot = slots[i]!;
      if (slot.spec.vertexCount === 0) {
        slot.texHandle = -1;
        continue;
      }
      expectedCount++;
      const texSlot = slot.spec.texSlot < L2D_TEX_SLOT_COUNT ? slot.spec.texSlot : i;
      const fallback = activePack.textureNames[texSlot] || slot.spec.texture;
      const h = resolvePackTextureSlot(texSlot, fallback);
      if (h >= 0) {
        slot.texHandle = h;
        boundCount++;
      }
    }
    texEyesHappy = resolvePackTextureSlot(
      TEX_SLOT_EYES_HAPPY,
      activePack.textureNames[TEX_SLOT_EYES_HAPPY] || "",
    );
    texEyesBlink = resolvePackTextureSlot(
      TEX_SLOT_EYES_BLINK,
      activePack.textureNames[TEX_SLOT_EYES_BLINK] || "",
    );
    texMouthHappy = resolvePackTextureSlot(
      TEX_SLOT_MOUTH_HAPPY,
      activePack.textureNames[TEX_SLOT_MOUTH_HAPPY] || "",
    );
    texMouthSurp = resolvePackTextureSlot(
      TEX_SLOT_MOUTH_SURPRISED,
      activePack.textureNames[TEX_SLOT_MOUTH_SURPRISED] || "",
    );
    texMouthShy = resolvePackTextureSlot(
      TEX_SLOT_MOUTH_SHY,
      activePack.textureNames[TEX_SLOT_MOUTH_SHY] || "",
    );
    if (boundCount >= expectedCount) {
      texturesBound = true;
    }
  }
  if (!nodesBound) {
    let found = 0;
    for (let i = 0; i < LAYER_COUNT; i++) {
      const slot = slots[i]!;
      if (slot.nodeId <= 0) {
        const nid = __pui_findNodeByDebugName(slot.debugName);
        if (nid > 0) slot.nodeId = nid;
      }
      if (slot.nodeId > 0) found++;
    }
    if (eyeBlinkNodeId <= 0) {
      const bnid = __pui_findNodeByDebugName("mika-eyeBlink");
      if (bnid > 0) eyeBlinkNodeId = bnid;
    }
    if (found === LAYER_COUNT) {
      nodesBound = true;
    }
  }
}

function submitMeshes(): void {
  const ui = getHostUi();
  if (!ui || typeof ui.setMesh !== "function") return;
  const hasMeshCage = typeof ui.setMeshCage === "function";
  ensureHostBindings();

  const S = rig.stagePx;
  const dropY = rig.dropY;
  const fallX = rig.fallX;
  const fallRoll = rig.fallRoll;
  const pout = rig.poutAmount;

  // When completely tumbled/hidden below the bottom edge, clear all meshes once
  // so zero triangles are rasterized during the off-screen pause.
  if (dropY >= 1.14) {
    if (!rig.offscreenCleared) {
      for (let i = 0; i < LAYER_COUNT; i++) {
        const slot = slots[i]!;
        if (slot.nodeId > 0 && !slot.cleared) {
          ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
          slot.cleared = true;
        }
      }
      if (eyeBlinkNodeId > 0 && !eyeBlinkCleared) {
        ui.setMesh(eyeBlinkNodeId, -1, EMPTY_BYTES);
        eyeBlinkCleared = true;
      }
      rig.offscreenCleared = true;
      rig.bodyCacheValid = false;
    }
    return;
  }
  rig.offscreenCleared = false;

  const isFalling = rig.gimmick === "falling";
  const isPouting = pout > 0.15;
  const isSleepy = !isFalling && !isPouting && rig.mood === "sleepy";
  const isHappy = !isFalling && !isPouting && rig.mood === "happy";
  const isWink = !isFalling && !isPouting && rig.mood === "wink";
  const bothClosed = isSleepy || (rig.leftEyeOpen < 0.16 && rig.rightEyeOpen < 0.16);
  const hideOpenEyeBalls = isHappy || bothClosed;

  const ax = rig.angleX;
  const ay = rig.angleY;
  const az = rig.angleZ * 0.24;
  const cosZ = Math.cos(az);
  const sinZ = Math.sin(az);
  const breathY = -rig.breath * 0.009;

  const hasStageTumble = dropY > 0.0005 || fallX > 0.0005 || fallX < -0.0005 || fallRoll > 0.0005 || fallRoll < -0.0005;
  const cosFR = hasStageTumble ? Math.cos(fallRoll) : 1.0;
  const sinFR = hasStageTumble ? Math.sin(fallRoll) : 0.0;
  const totalHairCosZ = hasStageTumble ? Math.cos(az + fallRoll) : cosZ;
  const totalHairSinZ = hasStageTumble ? Math.sin(az + fallRoll) : sinZ;
  const maxHairY = hasStageTumble ? (1.0 + dropY + 0.5) * S : S;

  const headCx = activeRig.headCx;
  const headCy = activeRig.headCy;
  const headRx = activeRig.headRx;
  const headRy = activeRig.headRy;
  const neckY = activeRig.neckY;
  const eyeCenterY = activeRig.eyeCenterY;
  const irisCenterY = activeRig.irisCenterY;
  const mouthCenterY = activeRig.mouthCenterY;
  const eyeSpanX = activeRig.eyeSpanX;
  const eyeSpanY = activeRig.eyeSpanY;
  const accStyle = activeRig.accStyle;
  const accSplitL = activeRig.accSplitL;
  const accSplitR = activeRig.accSplitR;
  const accEarSeamY = activeRig.accEarSeamY;
  const accAhogeSeamY = activeRig.accAhogeSeamY;

  // Parent BodyDeformer -> Child NeckPivot (exact unified body transform!)
  // The torso pivots around (headCx, 1.00); `neckAnchorW` is derived directly from
  // the active body mesh's vertical span so head & neck share one exact formula!
  const baz = rig.bodyAngleZ * 0.11;
  const cosBZ = Math.cos(baz);
  const sinBZ = Math.sin(baz);
  const bodyShiftX = rig.bodyAngleX * 0.036;
  const bodyYShift = breathY * 1.15 + rig.bounceY * 0.45 + ay * 0.008;
  const bodyBox = slots[1]!.spec.box;
  const bodyTopY = bodyBox[1] ?? 0.62;
  const bodyBotY = bodyBox[3] ?? 1.0;
  const neckAnchorW = clamp(
    1.0 - (neckY - bodyTopY) / Math.max(0.02, bodyBotY - bodyTopY),
    0.0,
    1.0,
  );
  const neckRelY = neckY - 1.0;
  const neckDx = -neckRelY * sinBZ + bodyShiftX * neckAnchorW;
  const neckDy =
    neckRelY * (cosBZ - 1.0) * neckAnchorW + bodyYShift * neckAnchorW + rig.bounceY * 0.55;

  // Cubism 3x3 Master Head Warp Deformer: project 9 control points once/frame,
  // pinned strictly to the neck joint under yaw, pitch, AND roll!
  const yaw = ax * 0.36;   // ~±21° horizontal head turn
  const pitch = ay * 0.26; // ~±15° vertical head tilt
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const baseHeadX = headCx + neckDx;
  const baseHeadY = neckY + neckDy;
  const rxCosZ = headRx * cosZ;
  const rxSinZ = headRx * sinZ;
  const ryCosZ = headRy * cosZ;
  const rySinZ = headRy * sinZ;

  // Exact neck-pivot projection so (headCx, neckY) stays fixed under any yaw/pitch
  const neckUy = (neckY - headCy) / headRy;
  const neckZ0 = 1.0 / (1.0 + 0.62 * neckUy * neckUy) - 0.40;
  const neckX1 = neckZ0 * sinY;
  const neckZ1 = neckZ0 * cosY;
  const neckY2 = neckUy * cosP + neckZ1 * sinP;
  const neckZ2 = -neckUy * sinP + neckZ1 * cosP;
  const neckPersp = 1.0 / (1.0 - 0.11 * neckZ2);
  const neckProjLx = neckX1 * headRx * neckPersp;
  const neckProjLy = neckY2 * headRy * neckPersp;

  const wgX = warpGridX;
  const wgY = warpGridY;
  const lUx = LATTICE_UX;
  const lUy = LATTICE_UY;
  const lZ0 = LATTICE_Z0;
  for (let c = 0; c < 9; c++) {
    const ux = lUx[c]!;
    const uy = lUy[c]!;
    const z0 = lZ0[c]!;
    const x1 = ux * cosY + z0 * sinY;
    const z1 = -ux * sinY + z0 * cosY;
    const y2 = uy * cosP + z1 * sinP;
    const z2 = -uy * sinP + z1 * cosP;
    const persp = 1.0 / (1.0 - 0.11 * z2);
    const lx = x1 * headRx * persp - neckProjLx;
    const ly = y2 * headRy * persp - neckProjLy;
    let gx = baseHeadX + (lx * cosZ - ly * sinZ);
    let gy = baseHeadY + (lx * sinZ + ly * cosZ);
    if (hasStageTumble) {
      const tx = gx - headCx;
      const ty = gy - 0.85;
      gx = headCx + (tx * cosFR - ty * sinFR) + fallX;
      gy = 0.85 + (tx * sinFR + ty * cosFR) + dropY;
    }
    wgX[c] = gx * S;
    wgY[c] = gy * S;
  }

  if (hasMeshCage) {
    for (let c = 0; c < 9; c++) {
      cageParamsF32[c * 2] = wgX[c]!;
      cageParamsF32[c * 2 + 1] = wgY[c]!;
    }
  }

  // Head-center 2x2 Jacobian at c=4 (col=1, row=1) in screen-px per stage-unit
  const inv2StepX = 0.5 * latticeInvX;
  const inv2StepY = 0.5 * latticeInvY;
  const jacXx = (wgX[5]! - wgX[3]!) * inv2StepX;
  const jacYx = (wgY[5]! - wgY[3]!) * inv2StepX;
  const jacXy = (wgX[7]! - wgX[1]!) * inv2StepY;
  const jacYy = (wgY[7]! - wgY[1]!) * inv2StepY;

  // Hoist per-frame layer relief derivative vectors (dz -> screen pixels)
  const rawDzX = (sinY * rxCosZ - cosY * sinP * rySinZ) * S;
  const rawDzY = (sinY * rxSinZ + cosY * sinP * ryCosZ) * S;
  const dzUnitX = hasStageTumble ? rawDzX * cosFR - rawDzY * sinFR : rawDzX;
  const dzUnitY = hasStageTumble ? rawDzX * sinFR + rawDzY * cosFR : rawDzY;

  // Hoist frequently accessed rig values into locals to avoid repeated property lookups
  const leftEO = rig.leftEyeOpen;
  const rightEO = rig.rightEyeOpen;
  const eyeBX = rig.eyeBallX;
  const eyeBY = rig.eyeBallY;
  const eyeSm = rig.eyeSmile;
  const mouthOpen = rig.mouthOpenY;
  const mouthF = rig.mouthForm;
  const earFoldC = rig.earFold + rig.earTwitch * 0.32;
  const ahogeVal = rig.ahoge;
  const absAhogeVal = ahogeVal < 0 ? -ahogeVal : ahogeVal;
  const mouthScaleY = 0.88 + mouthOpen * 0.34;
  const backSway = activeRig.hairBackSway;
  const sideSway = activeRig.hairSideSway;
  const bangsSway = activeRig.bangsSway;
  const hB0 = rig.hairB0 * (0.020 * S * backSway);
  const hB1 = rig.hairB1 * (0.036 * S * backSway);
  const hB2 = rig.hairB2 * (0.044 * S * backSway);
  const hB2Spread = (rig.hairB2 < 0 ? -rig.hairB2 : rig.hairB2) * (0.028 * S * backSway);
  const hL0 = rig.hairL0 * (0.018 * S * sideSway);
  const hL1 = rig.hairL1 * (0.032 * S * sideSway);
  const hL2 = rig.hairL2 * (0.040 * S * sideSway);
  const hR0 = rig.hairR0 * (0.018 * S * sideSway);
  const hR1 = rig.hairR1 * (0.032 * S * sideSway);
  const hR2 = rig.hairR2 * (0.040 * S * sideSway);
  const bangsPx = rig.bangs * (0.026 * S * bangsSway);

  // Detect independent single-eye wink when we have the companion `mika-eyeBlink` node
  // and real closed-eye art (`texEyesBlink`), so the closed eye renders true closed eyelashes!
  const leftClosedWink = !isHappy && !bothClosed && leftEO < 0.22;
  const rightClosedWink = !isHappy && !bothClosed && rightEO < 0.22;
  const singleEyeWink =
    leftClosedWink !== rightClosedWink &&
    eyeBlinkNodeId > 0 &&
    texEyesBlink >= 0 &&
    eyeLashLeftIdx.length > 0 &&
    eyeLashRightIdx.length > 0 &&
    eyeBlinkBytes.byteLength > 0;
  if (!singleEyeWink && eyeBlinkNodeId > 0 && !eyeBlinkCleared) {
    ui.setMesh(eyeBlinkNodeId, -1, EMPTY_BYTES);
    eyeBlinkCleared = true;
  }

  for (let sIdx = 0; sIdx < LAYER_COUNT; sIdx++) {
    const slot = slots[sIdx]!;
    if (slot.nodeId <= 0) continue;

    // Optional layer absent in this character pack (e.g. short hair or no accessory)
    if (slot.spec.vertexCount === 0) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }

    // Integer layer kind matches MIKA_MESH_ORDER:
    // 0:hairBack 1:body 2:headBase 3:blush 4:eyeSclera 5:eyeIris
    // 6:eyeLash 7:mouth 8:hairLeft 9:hairRight 10:hairFront 11:accessory
    if ((sIdx === 4 || sIdx === 5) && hideOpenEyeBalls) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }
    if (sIdx === 3 && rig.blush < 0.12) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }

    let tex = slot.texHandle;
    if (sIdx === 6) {
      if (isHappy && texEyesHappy >= 0) tex = texEyesHappy;
      else if (bothClosed && texEyesBlink >= 0) tex = texEyesBlink;
    } else if (sIdx === 7) {
      if ((isFalling || rig.mood === "surprised") && texMouthSurp >= 0) tex = texMouthSurp;
      else if ((isPouting || rig.mood === "shy") && texMouthShy >= 0) tex = texMouthShy;
      else if ((isHappy || isWink || mouthOpen > 0.35) && texMouthHappy >= 0) tex = texMouthHappy;
    }
    if (tex < 0) continue;

    const spec = slot.spec;
    const vc = spec.vertexCount;
    const rv = slot.rv;
    const f32 = slot.f32;

    // Parent BodyDeformer: torso weight shift + breathing + lean + stepped throttling
    // (quantized torso deltas skip redundant lower-screen redraws during head-only motion!).
    if (sIdx === 1) {
      const breathExpand = rig.breath * 0.020;
      const qx = Math.round(bodyShiftX * S * 0.75);
      const qy = Math.round(bodyYShift * S * 0.75);
      const qz = Math.round(baz * 100);
      const qb = Math.round(breathExpand * 100);
      const qDrop = Math.round(dropY * S * 1.5);
      const qFallX = Math.round(fallX * S * 1.5);
      const qFallR = Math.round(fallRoll * 180);
      if (
        rig.bodyCacheValid &&
        !slot.cleared &&
        qx === rig.bodyQx &&
        qy === rig.bodyQy &&
        qz === rig.bodyQz &&
        qb === rig.bodyQb &&
        qDrop === rig.bodyQDrop &&
        qFallX === rig.bodyQFallX &&
        qFallR === rig.bodyQFallR
      ) {
        continue;
      }
      rig.bodyCacheValid = true;
      rig.bodyQx = qx;
      rig.bodyQy = qy;
      rig.bodyQz = qz;
      rig.bodyQb = qb;
      rig.bodyQDrop = qDrop;
      rig.bodyQFallX = qFallX;
      rig.bodyQFallR = qFallR;

      const sBodyShiftX = qx / (S * 0.75);
      const sBodyYShift = qy / (S * 0.75);
      const sBaz = qz / 100;
      const sCosBZ = Math.cos(sBaz);
      const sSinBZ = Math.sin(sBaz);
      const sBreath = qb / 100;

      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        const rx = rv[i6]!;
        const ry = rv[i6 + 1]!;
        const anchor = 1.0 - rv[i6 + 5]!;
        const bx = (rx - headCx) * (1.0 + sBreath * anchor);
        const by = ry - 1.0;
        const rotX = bx * sCosBZ - by * sSinBZ;
        const rotY = (bx * sSinBZ + by * sCosBZ - by) * anchor;
        let nx = headCx + rotX + sBodyShiftX * anchor;
        let ny = !hasStageTumble && anchor <= 0.01 ? 1.0 : ry + rotY + sBodyYShift * anchor;
        if (hasStageTumble) {
          const tx = nx - headCx;
          const ty = ny - 0.85;
          nx = headCx + (tx * cosFR - ty * sinFR) + fallX;
          ny = 0.85 + (tx * sinFR + ty * cosFR) + dropY;
        }
        const base = 2 + i * 4;
        f32[base] = nx * S;
        f32[base + 1] = ny * S;
      }
      ui.setMesh(slot.nodeId, tex, slot.bytes);
      slot.cleared = false;
      continue;
    }

    // Subtle anatomical surface relief (dz) hoisted to a single screen-space vector per layer
    // (Hair layers use per-vertex crown_depth -> tip_depth gradients below so roots stay welded!)
    let dz = 0.0;
    if (sIdx === 6) dz = 0.015;
    else if (sIdx === 7) dz = 0.025;
    else if (sIdx === 11) dz = activeRig.accDz;

    const layerOffX = dz * dzUnitX;
    const layerOffY = dz * dzUnitY;

    // Fast Path A: Static-rest face layers (headBase when not pouting, blush),
    // plus wide-open eyeSclera / eyeLash (~92% of frames, zero local morph delta!)
    const eyesStaticOpen =
      !isHappy && !bothClosed && leftEO > 0.995 && rightEO > 0.995 && eyeSm < 0.01;

    // Native generic 2D Cage + Linear Basis Skinning path (`OP.setMeshCage`, spec op 65):
    // evaluates all per-vertex bilinear weights and linear basis offsets in Rust FPU
    // with zero JS vertex loops. Falls back to JS `ui.setMesh` for rare eyeLash blink/wink
    // index splits or mock hosts without `setMeshCage`.
    if (
      hasMeshCage &&
      slot.cageSpecBytes.byteLength > 0 &&
      (sIdx !== 6 || (eyesStaticOpen && !singleEyeWink && eyeLashActiveMode === 0))
    ) {
      const pf = cageParamsF32;
      pf[18] = layerOffX;
      pf[19] = layerOffY;
      const kCount = slot.cageBasisCount;
      if (sIdx === 0) {
        const rawLenScale = Math.max(0.28, Math.min(1.35, 1.0 - (1.0 - Math.abs(totalHairCosZ)) * 0.25));
        const s0 = hB0 * rawLenScale;
        const s1 = hB1 * rawLenScale;
        const s2 = hB2 * rawLenScale;
        const sSpread = hB2Spread * rawLenScale;
        pf[20] = -0.38 * dzUnitX + s0 * totalHairCosZ;
        pf[21] = -0.38 * dzUnitY + s0 * totalHairSinZ;
        pf[22] = s1 * totalHairCosZ;
        pf[23] = s1 * totalHairSinZ;
        pf[24] = s2 * totalHairCosZ;
        pf[25] = s2 * totalHairSinZ;
        pf[26] = sSpread * totalHairCosZ;
        pf[27] = sSpread * totalHairSinZ;
        pf[28] = maxHairY;
      } else if (sIdx === 2) {
        if (pout > 0.03) {
          const puffScale = pout * 0.020;
          pf[20] = puffScale * jacXx;
          pf[21] = puffScale * jacYx;
          pf[22] = puffScale * jacXy;
          pf[23] = puffScale * jacYy;
        } else {
          pf[20] = 0;
          pf[21] = 0;
          pf[22] = 0;
          pf[23] = 0;
        }
        pf[24] = maxHairY;
      } else if (sIdx === 3 || sIdx === 6) {
        pf[20] = maxHairY;
      } else if (sIdx === 4) {
        if (eyesStaticOpen) {
          pf[20] = 0;
          pf[21] = 0;
          pf[22] = 0;
          pf[23] = 0;
        } else {
          const lOpen = leftEO <= 0.16 ? 0.0 : leftEO > 1.14 ? 1.14 : (leftEO - 0.16) * 1.1904761904761905;
          const rOpen = rightEO <= 0.16 ? 0.0 : rightEO > 1.14 ? 1.14 : (rightEO - 0.16) * 1.1904761904761905;
          const lC = 1.0 - lOpen;
          const rC = 1.0 - rOpen;
          pf[20] = lC * jacXy;
          pf[21] = lC * jacYy;
          pf[22] = rC * jacXy;
          pf[23] = rC * jacYy;
        }
        pf[24] = maxHairY;
      } else if (sIdx === 5) {
        const invMaxGazeDx = 1.0 / (0.015 * eyeSpanX + 1e-5);
        const invMaxGazeDy = 1.0 / (0.012 * eyeSpanY + 1e-5);
        const lOpen = leftEO <= 0.16 ? 0.0 : leftEO > 1.12 ? 1.12 : (leftEO - 0.16) * 1.1904761904761905;
        const rOpen = rightEO <= 0.16 ? 0.0 : rightEO > 1.12 ? 1.12 : (rightEO - 0.16) * 1.1904761904761905;
        const baseEy = eyeBY * eyeSpanY * (eyeBY < 0 ? 0.005 : 0.012);
        const baseEyn = baseEy * invMaxGazeDy;
        const baseEyn2 = baseEyn * baseEyn;

        let lDx = eyeBX * eyeSpanX * (eyeBX < 0 ? 0.015 : 0.011);
        let lDy = baseEy;
        const lExn = lDx * invMaxGazeDx;
        const lR2 = lExn * lExn + baseEyn2;
        if (lR2 > 1.0) {
          const invR = 1.0 / Math.sqrt(lR2);
          lDx *= invR;
          lDy *= invR;
        }
        const lOneMinus = 1.0 - lOpen;
        const lDyShift = lDy * (lOpen < 1.0 ? lOpen : 1.0);

        let rDx = eyeBX * eyeSpanX * (eyeBX < 0 ? 0.011 : 0.015);
        let rDy = baseEy;
        const rExn = rDx * invMaxGazeDx;
        const rR2 = rExn * rExn + baseEyn2;
        if (rR2 > 1.0) {
          const invR = 1.0 / Math.sqrt(rR2);
          rDx *= invR;
          rDy *= invR;
        }
        const rOneMinus = 1.0 - rOpen;
        const rDyShift = rDy * (rOpen < 1.0 ? rOpen : 1.0);

        pf[20] = lDx * jacXx + lDyShift * jacXy;
        pf[21] = lDx * jacYx + lDyShift * jacYy;
        pf[22] = rDx * jacXx + rDyShift * jacXy;
        pf[23] = rDx * jacYx + rDyShift * jacYy;
        pf[24] = lOneMinus * jacXy;
        pf[25] = lOneMinus * jacYy;
        pf[26] = rOneMinus * jacXy;
        pf[27] = rOneMinus * jacYy;
        pf[28] = maxHairY;
      } else if (sIdx === 7) {
        const mouthScaleXMinus1 = -(mouthScaleY - 1.0) * 0.26 + mouthF * 0.06;
        const mouthScaleYMinus1 = mouthScaleY - 1.0;
        const mouthCornerCoeff = mouthF * 0.013;
        pf[20] = mouthScaleXMinus1 * jacXx;
        pf[21] = mouthScaleXMinus1 * jacYx;
        pf[22] = mouthScaleYMinus1 * jacXy;
        pf[23] = mouthScaleYMinus1 * jacYy;
        pf[24] = mouthCornerCoeff * jacXy;
        pf[25] = mouthCornerCoeff * jacYy;
        pf[26] = maxHairY;
      } else if (sIdx === 8 || sIdx === 9) {
        const isLeftLock = sIdx === 8;
        const rawLenScale = Math.max(0.28, Math.min(1.35, 1.0 - (1.0 - Math.abs(totalHairCosZ)) * 0.25));
        const s0 = (isLeftLock ? hL0 : hR0) * rawLenScale;
        const s1 = (isLeftLock ? hL1 : hR1) * rawLenScale;
        const s2 = (isLeftLock ? hL2 : hR2) * rawLenScale;
        const lockYawSign = isLeftLock ? -ax : ax;
        const foreshortenPx = (lockYawSign < 0 ? lockYawSign * 0.011 : lockYawSign * 0.006) * S;
        pf[20] = 0.035 * dzUnitX;
        pf[21] = 0.035 * dzUnitY;
        pf[22] = s0 * totalHairCosZ;
        pf[23] = s0 * totalHairSinZ;
        pf[24] = s1 * totalHairCosZ;
        pf[25] = s1 * totalHairSinZ;
        pf[26] = s2 * totalHairCosZ;
        pf[27] = s2 * totalHairSinZ;
        pf[28] = foreshortenPx * totalHairCosZ;
        pf[29] = foreshortenPx * totalHairSinZ;
        pf[30] = maxHairY;
      } else if (sIdx === 10) {
        const rawLenScale = Math.max(0.28, Math.min(1.35, 1.0 - (1.0 - Math.abs(totalHairCosZ)) * 0.25));
        const bScaled = bangsPx * rawLenScale;
        pf[20] = 0.075 * dzUnitX;
        pf[21] = 0.075 * dzUnitY;
        pf[22] = bScaled * totalHairCosZ;
        pf[23] = bScaled * totalHairSinZ;
        pf[24] = maxHairY;
      } else if (sIdx === 11) {
        if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) {
          const eX = earFoldC * 0.028;
          const eY = earFoldC * 0.036;
          pf[20] = -eX * jacXx + eY * jacXy;
          pf[21] = -eX * jacYx + eY * jacYy;
          pf[22] = eX * jacXx + eY * jacXy;
          pf[23] = eX * jacYx + eY * jacYy;
          if (accStyle === ACC_STYLE_CAT_EARS_AHOGE) {
            const aX = ahogeVal * 0.045;
            const aY = -absAhogeVal * 0.008;
            pf[24] = aX * jacXx + aY * jacXy;
            pf[25] = aX * jacYx + aY * jacYy;
          } else {
            pf[24] = 0;
            pf[25] = 0;
          }
        } else {
          if (accStyle === ACC_STYLE_HAT_RIGID) {
            const dy = rig.bounceY * 0.032;
            pf[18] = layerOffX + dy * jacXy;
            pf[19] = layerOffY + dy * jacYy;
          } else if (accStyle === ACC_STYLE_HAIRPIN) {
            const dx = rig.bangs * 0.004 * bangsSway;
            pf[18] = layerOffX + dx * jacXx;
            pf[19] = layerOffY + dx * jacYx;
          }
          pf[20] = 0;
          pf[21] = 0;
          pf[22] = 0;
          pf[23] = 0;
          pf[24] = 0;
          pf[25] = 0;
        }
        pf[26] = maxHairY;
      }

      ui.setMeshCage!(slot.nodeId, tex, slot.cageSpecBytes, cageParamsSlices[kCount]!);
      slot.cleared = false;
      if (sIdx === 3 && typeof ui.setProp === "function") {
        const q = Math.round(clamp(rig.blush, 0, 1) * 20) / 20;
        if (q !== rig.lastBlushOpacity) {
          rig.lastBlushOpacity = q;
          ui.setProp(slot.nodeId, PROP_OPACITY, q);
        }
      }
      continue;
    }
    if (
      (sIdx === 2 && pout <= 0.03) ||
      sIdx === 3 ||
      ((sIdx === 4 || (sIdx === 6 && !singleEyeWink && eyeLashActiveMode === 0)) && eyesStaticOpen)
    ) {
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      for (let i = 0; i < vc; i++) {
        const c00 = cIdx[i]!;
        const c01 = c00 + 3;
        const wb = i << 2;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + wb;
        f32[base] =
          wgX[c00]! * w00 +
          wgX[c00 + 1]! * w10 +
          wgX[c01]! * w01 +
          wgX[c01 + 1]! * w11 +
          layerOffX;
        f32[base + 1] =
          wgY[c00]! * w00 +
          wgY[c00 + 1]! * w10 +
          wgY[c01]! * w01 +
          wgY[c01 + 1]! * w11 +
          layerOffY;
      }
    } else if (sIdx === 2) {
      // HeadBase with cute puffed-cheek pout morph (active during climb-up pout)
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      const puffScale = pout * 0.020;
      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        const gx = rv[i6 + 4]!;
        const gy = rv[i6 + 5]!;
        let dx = 0.0;
        let dy = 0.0;
        if (gy > 0.38 && gy < 0.96) {
          const vBell = 1.0 - Math.abs(gy - 0.67) * 3.2;
          if (vBell > 0.0) {
            dx = (gx - 0.5) * 2.0 * puffScale * vBell;
            dy = puffScale * 0.25 * vBell;
          }
        }
        const c00 = cIdx[i]!;
        const c01 = c00 + 3;
        const wb = i << 2;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + wb;
        f32[base] =
          wgX[c00]! * w00 +
          wgX[c00 + 1]! * w10 +
          wgX[c01]! * w01 +
          wgX[c01 + 1]! * w11 +
          dx * jacXx +
          dy * jacXy;
        f32[base + 1] =
          wgY[c00]! * w00 +
          wgY[c00 + 1]! * w10 +
          wgY[c01]! * w01 +
          wgY[c01 + 1]! * w11 +
          dx * jacYx +
          dy * jacYy;
      }
    } else if (sIdx === 0 || (sIdx >= 8 && sIdx <= 10)) {
      // Fast Path B: Length-scaled hair layers -> pre-baked 4-tap bilinear +
      // crown-welded `crown_depth -> tip_depth` gradient (zero hairline sliding!) +
      // yaw-coupled side-lock foreshortening + head-local S-curve spring!
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      const refLen = sIdx === 0 ? 0.88 : sIdx === 10 ? 0.46 : 0.60;
      const rawLenScale = slot.hairLen / refLen;
      const lenScale = rawLenScale < 0.28 ? 0.28 : rawLenScale > 1.35 ? 1.35 : rawLenScale;
      const hairLenPx = slot.hairLen * S;
      const invTwoL = 1.0 / (2.0 * hairLenPx + 12.0);
      if (sIdx === 10) {
        const bScaled = bangsPx * lenScale;
        const tipDzX = 0.075 * dzUnitX;
        const tipDzY = 0.075 * dzUnitY;
        for (let i = 0; i < vc; i++) {
          const c00 = cIdx[i]!;
          const c01 = c00 + 3;
          const wb = i << 2;
          const w00 = cW[wb]!;
          const w10 = cW[wb + 1]!;
          const w01 = cW[wb + 2]!;
          const w11 = cW[wb + 3]!;
          const gy = rv[i * 6 + 5]!;
          const px =
            wgX[c00]! * w00 +
            wgX[c00 + 1]! * w10 +
            wgX[c01]! * w01 +
            wgX[c01 + 1]! * w11 +
            tipDzX * gy;
          const py =
            wgY[c00]! * w00 +
            wgY[c00 + 1]! * w10 +
            wgY[c01]! * w01 +
            wgY[c01 + 1]! * w11 +
            tipDzY * gy;
          const base = 2 + wb;
          if (gy <= 0.14) {
            f32[base] = px;
            f32[base + 1] = py;
          } else {
            const t = (gy - 0.14) * 1.1627906976744187;
            const localDx = bScaled * t * t;
            let localDy = -(localDx * localDx) * invTwoL;
            const maxLift = (localDx < 0 ? -localDx : localDx) * 0.22;
            if (localDy < -maxLift) localDy = -maxLift;
            f32[base] = px + localDx * totalHairCosZ - localDy * totalHairSinZ;
            const fy = py + localDx * totalHairSinZ + localDy * totalHairCosZ;
            f32[base + 1] = fy > maxHairY ? maxHairY : fy;
          }
        }
      } else if (sIdx === 0) {
        const s0 = hB0 * lenScale;
        const s1 = hB1 * lenScale;
        const s2 = hB2 * lenScale;
        const sSpread = hB2Spread * lenScale;
        // Crown stays welded (dz = 0.0) while hanging ends lag behind (dz = -0.38)
        const tipDzX = -0.38 * dzUnitX;
        const tipDzY = -0.38 * dzUnitY;
        for (let i = 0; i < vc; i++) {
          const c00 = cIdx[i]!;
          const c01 = c00 + 3;
          const wb = i << 2;
          const w00 = cW[wb]!;
          const w10 = cW[wb + 1]!;
          const w01 = cW[wb + 2]!;
          const w11 = cW[wb + 3]!;
          const i6 = i * 6;
          const gy = rv[i6 + 5]!;
          const base = 2 + wb;
          if (gy <= 0.14) {
            f32[base] =
              wgX[c00]! * w00 +
              wgX[c00 + 1]! * w10 +
              wgX[c01]! * w01 +
              wgX[c01 + 1]! * w11;
            f32[base + 1] =
              wgY[c00]! * w00 +
              wgY[c00 + 1]! * w10 +
              wgY[c01]! * w01 +
              wgY[c01 + 1]! * w11;
          } else {
            const t = (gy - 0.14) * 1.1627906976744187;
            const px =
              wgX[c00]! * w00 +
              wgX[c00 + 1]! * w10 +
              wgX[c01]! * w01 +
              wgX[c01 + 1]! * w11 +
              tipDzX * t;
            const py =
              wgY[c00]! * w00 +
              wgY[c00 + 1]! * w10 +
              wgY[c01]! * w01 +
              wgY[c01 + 1]! * w11 +
              tipDzY * t;
            const t2 = t * t;
            const localDx = s0 * t + s1 * t2 + s2 * t2 * t + (rv[i6 + 4]! - 0.5) * sSpread * t2;
            let localDy = -(localDx * localDx) * invTwoL;
            const maxLift = (localDx < 0 ? -localDx : localDx) * 0.22;
            if (localDy < -maxLift) localDy = -maxLift;
            f32[base] = px + localDx * totalHairCosZ - localDy * totalHairSinZ;
            const fy = py + localDx * totalHairSinZ + localDy * totalHairCosZ;
            f32[base + 1] = fy > maxHairY ? maxHairY : fy;
          }
        }
      } else {
        const isLeftLock = sIdx === 8;
        const s0 = (isLeftLock ? hL0 : hR0) * lenScale;
        const s1 = (isLeftLock ? hL1 : hR1) * lenScale;
        const s2 = (isLeftLock ? hL2 : hR2) * lenScale;
        const tipDzX = 0.035 * dzUnitX;
        const tipDzY = 0.035 * dzUnitY;
        // Yaw-coupled perspective foreshortening: far-side lock tucks/narrows gently,
        // near-side lock opens slightly around the cheek for true 3D volume.
        const lockYawSign = isLeftLock ? -ax : ax; // >0 when this side is closer to viewer
        const foreshortenPx = (lockYawSign < 0 ? lockYawSign * 0.011 : lockYawSign * 0.006) * S;
        for (let i = 0; i < vc; i++) {
          const c00 = cIdx[i]!;
          const c01 = c00 + 3;
          const wb = i << 2;
          const w00 = cW[wb]!;
          const w10 = cW[wb + 1]!;
          const w01 = cW[wb + 2]!;
          const w11 = cW[wb + 3]!;
          const i6 = i * 6;
          const gx = rv[i6 + 4]!;
          const gy = rv[i6 + 5]!;
          const px =
            wgX[c00]! * w00 +
            wgX[c00 + 1]! * w10 +
            wgX[c01]! * w01 +
            wgX[c01 + 1]! * w11 +
            tipDzX * gy;
          const py =
            wgY[c00]! * w00 +
            wgY[c00 + 1]! * w10 +
            wgY[c01]! * w01 +
            wgY[c01 + 1]! * w11 +
            tipDzY * gy;
          const base = 2 + wb;
          if (gy <= 0.14) {
            f32[base] = px;
            f32[base + 1] = py;
          } else {
            const t = (gy - 0.14) * 1.1627906976744187;
            const t2 = t * t;
            const outerEdge = isLeftLock ? 1.0 - gx : gx;
            const sideDir = isLeftLock ? -1.0 : 1.0;
            const localDx = s0 * t + s1 * t2 + s2 * t2 * t + sideDir * outerEdge * foreshortenPx * t;
            let localDy = -(localDx * localDx) * invTwoL;
            const maxLift = (localDx < 0 ? -localDx : localDx) * 0.22;
            if (localDy < -maxLift) localDy = -maxLift;
            f32[base] = px + localDx * totalHairCosZ - localDy * totalHairSinZ;
            const fy = py + localDx * totalHairSinZ + localDy * totalHairCosZ;
            f32[base + 1] = fy > maxHairY ? maxHairY : fy;
          }
        }
      }
    } else if (sIdx === 5) {
      // Fast Path C-Iris: precompute left/right iris gaze shifts ONCE outside vertex loop!
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      const invMaxGazeDx = 1.0 / (0.015 * eyeSpanX + 1e-5);
      const invMaxGazeDy = 1.0 / (0.012 * eyeSpanY + 1e-5);
      const lOpen = leftEO <= 0.16 ? 0.0 : leftEO > 1.12 ? 1.12 : (leftEO - 0.16) * 1.1904761904761905;
      const rOpen = rightEO <= 0.16 ? 0.0 : rightEO > 1.12 ? 1.12 : (rightEO - 0.16) * 1.1904761904761905;
      const baseEy = eyeBY * eyeSpanY * (eyeBY < 0 ? 0.005 : 0.012);
      const baseEyn = baseEy * invMaxGazeDy;
      const baseEyn2 = baseEyn * baseEyn;

      let lDx = eyeBX * eyeSpanX * (eyeBX < 0 ? 0.015 : 0.011);
      let lDy = baseEy;
      const lExn = lDx * invMaxGazeDx;
      const lR2 = lExn * lExn + baseEyn2;
      if (lR2 > 1.0) {
        const invR = 1.0 / Math.sqrt(lR2);
        lDx *= invR;
        lDy *= invR;
      }
      const lOneMinus = 1.0 - lOpen;
      const lDyShift = lDy * (lOpen < 1.0 ? lOpen : 1.0);

      let rDx = eyeBX * eyeSpanX * (eyeBX < 0 ? 0.011 : 0.015);
      let rDy = baseEy;
      const rExn = rDx * invMaxGazeDx;
      const rR2 = rExn * rExn + baseEyn2;
      if (rR2 > 1.0) {
        const invR = 1.0 / Math.sqrt(rR2);
        rDx *= invR;
        rDy *= invR;
      }
      const rOneMinus = 1.0 - rOpen;
      const rDyShift = rDy * (rOpen < 1.0 ? rOpen : 1.0);

      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        const isLeft = rv[i6 + 4]! < 0.5;
        const dx = isLeft ? lDx : rDx;
        const dy = (irisCenterY - rv[i6 + 1]!) * (isLeft ? lOneMinus : rOneMinus) + (isLeft ? lDyShift : rDyShift);
        const c00 = cIdx[i]!;
        const c01 = c00 + 3;
        const wb = i << 2;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + wb;
        f32[base] =
          wgX[c00]! * w00 +
          wgX[c00 + 1]! * w10 +
          wgX[c01]! * w01 +
          wgX[c01 + 1]! * w11 +
          dx * jacXx +
          dy * jacXy +
          layerOffX;
        f32[base + 1] =
          wgY[c00]! * w00 +
          wgY[c00 + 1]! * w10 +
          wgY[c01]! * w01 +
          wgY[c01 + 1]! * w11 +
          dx * jacYx +
          dy * jacYy +
          layerOffY;
      }
    } else if (sIdx === 7) {
      // Fast Path C-Mouth: branch-free tight vertex loop
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      const mouthScaleXMinus1 = -(mouthScaleY - 1.0) * 0.26 + mouthF * 0.06;
      const mouthScaleYMinus1 = mouthScaleY - 1.0;
      const mouthCornerCoeff = mouthF * 0.013;
      const invMouthHalfW = 1.0 / mouthHalfW;
      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        let uNorm = (rv[i6 + 4]! - mouthMidGx) * invMouthHalfW;
        if (uNorm < -1.0) uNorm = -1.0;
        else if (uNorm > 1.0) uNorm = 1.0;
        const dx = (rv[i6]! - mouthMidStageX) * mouthScaleXMinus1;
        const dy = (rv[i6 + 1]! - mouthCenterY) * mouthScaleYMinus1 - mouthCornerCoeff * uNorm * uNorm;
        const c00 = cIdx[i]!;
        const c01 = c00 + 3;
        const wb = i << 2;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + wb;
        f32[base] =
          wgX[c00]! * w00 +
          wgX[c00 + 1]! * w10 +
          wgX[c01]! * w01 +
          wgX[c01 + 1]! * w11 +
          dx * jacXx +
          dy * jacXy +
          layerOffX;
        f32[base + 1] =
          wgY[c00]! * w00 +
          wgY[c00 + 1]! * w10 +
          wgY[c01]! * w01 +
          wgY[c01 + 1]! * w11 +
          dx * jacYx +
          dy * jacYy +
          layerOffY;
      }
    } else {
      // Fast Path C: Morphing eyelids (sIdx=4,6) & accessory (sIdx=11)
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      const accEarSpan = Math.max(0.08, accEarSeamY - (spec.box[1] ?? 0.05));
      const invAccEarSpan = 1.0 / accEarSpan;
      const accAhogeSpan = Math.max(0.05, accAhogeSeamY - (spec.box[1] ?? 0.03));
      const invAccAhogeSpan = 1.0 / accAhogeSpan;
      const archArr = eyeLashArchW;
      const topArr = eyeLashIsTop;

      // Update eyeLash index slice when entering/exiting single-eye wink (zero alloc!)
      if (sIdx === 6) {
        const wantMode = singleEyeWink ? (leftClosedWink ? 2 : 1) : 0;
        if (wantMode !== eyeLashActiveMode) {
          eyeLashActiveMode = wantMode;
          const srcIdx =
            wantMode === 1
              ? eyeLashLeftIdx
              : wantMode === 2
                ? eyeLashRightIdx
                : spec.indices;
          const subIc = srcIdx.length;
          slot.dv.setUint16(2, subIc, true);
          const idxBase = 8 + vc * 16;
          for (let j = 0; j < subIc; j++) {
            slot.dv.setUint16(idxBase + j * 2, srcIdx[j]!, true);
          }
        }
      }

      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        const ry0 = rv[i6 + 1]!;
        const gx = rv[i6 + 4]!;
        const gy = rv[i6 + 5]!;
        let dx = 0.0;
        let dy = 0.0;

        if (sIdx === 4) {
          const eo = gx < 0.5 ? leftEO : rightEO;
          const openScale = eo <= 0.16 ? 0.0 : eo > 1.14 ? 1.14 : (eo - 0.16) * 1.1904761904761905;
          dy = (eyeCenterY - ry0) * (1.0 - openScale);
        } else if (sIdx === 6) {
          if (!isHappy && !bothClosed) {
            const eo = gx < 0.5 ? leftEO : rightEO;
            const archW = i < archArr.length ? archArr[i]! : 0.5;
            const isTop = i < topArr.length ? topArr[i]! === 1 : gy < 0.5;
            const closeT = eo >= 1.0 ? 0.0 : eo <= 0.0 ? 1.0 : 1.0 - eo;
            if (!singleEyeWink && eo < 0.22) {
              const lashScale = 0.12 + 0.88 * eo;
              dy = (1.0 - eo) * 0.005 + (eyeCenterY - ry0) * (1.0 - lashScale);
            } else if (isTop) {
              dy = (eyeCenterY - ry0) * (closeT * (0.72 + 0.28 * archW));
            } else {
              dy = (eyeCenterY - ry0) * (closeT * 0.18);
              if (eyeSm > 0.01 && eo > 0.3) {
                dy -= 0.014 * archW * eyeSm;
              }
            }
          } else {
            const sc = isHappy ? 0.96 + eyeSm * 0.08 : 0.96;
            dy = (eyeCenterY - ry0) * (1.0 - sc);
          }
        } else {
          if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) {
            if (gx < accSplitL) {
              let earTip = (accEarSeamY - ry0) * invAccEarSpan;
              if (earTip < 0.0) earTip = 0.0;
              else if (earTip > 1.0) earTip = 1.0;
              dx = -earFoldC * 0.028 * earTip;
              dy = earFoldC * 0.036 * earTip;
            } else if (gx > accSplitR) {
              let earTip = (accEarSeamY - ry0) * invAccEarSpan;
              if (earTip < 0.0) earTip = 0.0;
              else if (earTip > 1.0) earTip = 1.0;
              dx = earFoldC * 0.028 * earTip;
              dy = earFoldC * 0.036 * earTip;
            } else if (accStyle === ACC_STYLE_CAT_EARS_AHOGE) {
              let ahogeTip = (accAhogeSeamY - ry0) * invAccAhogeSpan;
              if (ahogeTip < 0.0) ahogeTip = 0.0;
              else if (ahogeTip > 1.0) ahogeTip = 1.0;
              dx = ahogeVal * 0.045 * ahogeTip;
              dy = -absAhogeVal * 0.008 * ahogeTip;
            }
          } else if (accStyle === ACC_STYLE_HAT_RIGID) {
            dy = rig.bounceY * 0.032;
          } else if (accStyle === ACC_STYLE_HAIRPIN) {
            dx = rig.bangs * 0.004 * bangsSway;
          }
        }

        const c00 = cIdx[i]!;
        const c01 = c00 + 3;
        const wb = i << 2;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + wb;
        f32[base] =
          wgX[c00]! * w00 +
          wgX[c00 + 1]! * w10 +
          wgX[c01]! * w01 +
          wgX[c01 + 1]! * w11 +
          dx * jacXx +
          dy * jacXy +
          layerOffX;
        f32[base + 1] =
          wgY[c00]! * w00 +
          wgY[c00 + 1]! * w10 +
          wgY[c01]! * w01 +
          wgY[c01 + 1]! * w11 +
          dx * jacYx +
          dy * jacYy +
          layerOffY;
      }

      // Companion single-eye wink overlay: render the closed eye with REAL `texEyesBlink` art!
      if (sIdx === 6 && singleEyeWink) {
        const wantSide = leftClosedWink ? 1 : 2;
        const sideIdx = wantSide === 1 ? eyeLashLeftIdx : eyeLashRightIdx;
        const sideIc = sideIdx.length;
        if (wantSide !== eyeBlinkActiveSide) {
          eyeBlinkActiveSide = wantSide;
          eyeBlinkDv.setUint16(2, sideIc, true);
          const idxBase = 8 + vc * 16;
          for (let j = 0; j < sideIc; j++) {
            eyeBlinkDv.setUint16(idxBase + j * 2, sideIdx[j]!, true);
          }
        }
        const ebF32 = eyeBlinkF32;
        for (let i = 0; i < vc; i++) {
          const dy = (eyeCenterY - rv[i * 6 + 1]!) * 0.04;
          const c00 = cIdx[i]!;
          const c01 = c00 + 3;
          const wb = i << 2;
          const w00 = cW[wb]!;
          const w10 = cW[wb + 1]!;
          const w01 = cW[wb + 2]!;
          const w11 = cW[wb + 3]!;
          const base = 2 + wb;
          ebF32[base] =
            wgX[c00]! * w00 +
            wgX[c00 + 1]! * w10 +
            wgX[c01]! * w01 +
            wgX[c01 + 1]! * w11 +
            dy * jacXy +
            layerOffX;
          ebF32[base + 1] =
            wgY[c00]! * w00 +
            wgY[c00 + 1]! * w10 +
            wgY[c01]! * w01 +
            wgY[c01 + 1]! * w11 +
            dy * jacYy +
            layerOffY;
        }
        ui.setMesh(
          eyeBlinkNodeId,
          texEyesBlink,
          wantSide === 1 ? eyeBlinkLeftBytes : eyeBlinkRightBytes,
        );
        eyeBlinkCleared = false;
      }
    }

    if (sIdx === 6 && singleEyeWink) {
      ui.setMesh(
        slot.nodeId,
        tex,
        leftClosedWink ? eyeLashRightBytes : eyeLashLeftBytes,
      );
      slot.cleared = false;
    } else {
      ui.setMesh(slot.nodeId, tex, slot.bytes);
      slot.cleared = false;
    }

    if (sIdx === 3 && typeof ui.setProp === "function") {
      const q = Math.round(clamp(rig.blush, 0, 1) * 20) / 20;
      if (q !== rig.lastBlushOpacity) {
        rig.lastBlushOpacity = q;
        ui.setProp(slot.nodeId, PROP_OPACITY, q);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 60 Hz Simulation Step (ZERO per-frame JS allocations!)
// ---------------------------------------------------------------------------

export function stepLive2DEngine(dtMs: number): void {
  const dt = clamp((dtMs > 0 ? dtMs : 16.67) * 0.001, 0.004, 0.05);
  rig.time += dt;

  // Drain hardware bridge every frame (zero-alloc callback):
  //   1. Raw zero-slop hardware touch (`pointerX`, `pointerY`, `pointerDown`) from m5_pocket_app
  //   2. Real BMI270 6-axis IMU (`accelX/Y`, `gyroX/Y`) from m5stack-firmware services.c
  //   3. Dynamic character pack updates (`charGen`, `charRig`, `charMesh0..11`, `charTexHandles`)
  syncHardwareSensors();

  const charUpdate = consumeBridgeCharacterUpdate();
  if (charUpdate !== null) {
    if (charUpdate.isBuiltInDefault || !charUpdate.pack) {
      restoreDefaultLive2DCharacter({ index: charUpdate.index, count: charUpdate.count });
    } else {
      loadLive2DCharacterPack(charUpdate.pack, charUpdate.texHandles, {
        index: charUpdate.index,
        count: charUpdate.count,
      });
    }
  } else {
    const hc = hwCharCount();
    const hi = hwCharIndex();
    if (hc !== activeCharCount || hi !== activeCharIndex) {
      activeCharCount = hc;
      activeCharIndex = hi;
      localCharGen++;
    }
  }

  if (hwHasPointerBridge()) {
    const down = hwPointerActive();
    if (down) {
      const px = hwPointerX();
      const py = hwPointerY();
      if (!prevHwPointerDown) {
        // Ignore touches starting inside the top status pill, drawer, Tab5 right Studio panel, or collapsed Menu pill
        const outsideStage =
          rig.drawerOpen ||
          (rig.stagePx !== 360 && py < 68 && px > 125 && px < 341) ||
          (rig.stagePx === 360 &&
            (rig.tab5PanelOpen ? px > 360 : px > 540 && py < 56));
        hwPointerBlocked = outsideStage;
      }
      if (!hwPointerBlocked) {
        live2DTouchMove(px - rig.stageOffsetX, py - rig.stageOffsetY);
      }
    } else if (prevHwPointerDown) {
      if (!hwPointerBlocked) {
        live2DTouchEnd();
      }
      hwPointerBlocked = false;
    }
    prevHwPointerDown = down;
  }

  // Smooth low-pass filtered BMI270 tilt + gyro angular responsiveness +
  // vigorous shake detector for the ita-bag fall/pout gimmick.
  // StopWatch factory axes (see fluid.ts): screen gravity is (-accelX, -accelY),
  // where upright watch reads accelY ≈ -1g and flat desk reads accelY ≈ 0g.
  // A slow adaptive baseline on pitch lets Mika respond naturally at ANY holding angle.
  if (rig.imuShakeCooldown > 0) {
    rig.imuShakeCooldown -= dt;
    if (rig.imuShakeCooldown < 0) rig.imuShakeCooldown = 0;
  }
  if (rig.imuEnabled) {
    const gxGravity = -hwAccelX();
    const gyGravity = -hwAccelY();
    const rawGyroX = hwGyroX();
    const rawGyroY = hwGyroY();

    // High-pass jerk + gyro energy detects vigorous shaking (ignores slow tilts)
    if (rig.imuRawInit) {
      const dAx = gxGravity - rig.imuPrevRawX;
      const dAy = gyGravity - rig.imuPrevRawY;
      const absDAx = dAx < 0 ? -dAx : dAx;
      const absDAy = dAy < 0 ? -dAy : dAy;
      const absGx = rawGyroX < 0 ? -rawGyroX : rawGyroX;
      const absGy = rawGyroY < 0 ? -rawGyroY : rawGyroY;
      const impulse = absDAx + absDAy + (absGx + absGy) * 0.0028;
      if (impulse > 0.65) {
        rig.imuShakeEnergy += (impulse - 0.55) * dt * 10.5;
        if (rig.imuShakeEnergy > 2.0) rig.imuShakeEnergy = 2.0;
      } else {
        rig.imuShakeEnergy *= 1.0 - expRate(dt, 4.5);
      }
      if (rig.imuShakeEnergy >= 1.0 && rig.imuShakeCooldown <= 0 && rig.gimmick === "none") {
        const shakeDir = dAx !== 0 ? (dAx > 0 ? 1 : -1) : gxGravity >= 0 ? 1 : -1;
        if (rig.touchActive) {
          // User is holding/petting the screen ("holding onto the glass"):
          // startled wobble & hair whip WITHOUT falling over!
          rig.imuShakeEnergy = 0;
          rig.imuShakeCooldown = 0.65;
          rig.bounceYV -= 0.36;
          rig.earTwitchV -= 4.8;
          rig.ahogeV += shakeDir * 6.5;
          rig.hairL0V += shakeDir * 3.8;
          rig.hairR0V += shakeDir * 3.8;
          rig.hairB0V += shakeDir * 3.2;
          rig.bangsV += shakeDir * 3.5;
          if (rig.mood !== "sleepy" && rig.mood !== "happy") {
            rig.blinkPhase = 0.001;
          }
          hwVibrate(14, 42);
        } else {
          // Hands-free vigorous shake -> tumble off screen & climb back pouting!
          triggerLive2DFall(shakeDir);
        }
      }
    } else {
      rig.imuRawInit = true;
    }
    rig.imuPrevRawX = gxGravity;
    rig.imuPrevRawY = gyGravity;

    const baseA = expRate(dt, 0.22);
    let nextBaseY = rig.imuBaseY + (gyGravity - rig.imuBaseY) * baseA;
    if (nextBaseY < -0.95) nextBaseY = -0.95;
    else if (nextBaseY > 0.95) nextBaseY = 0.95;
    rig.imuBaseY = nextBaseY;
    const pitchDelta = gyGravity - nextBaseY;
    const gX = rawGyroX > 4 || rawGyroX < -4 ? rawGyroX : 0;
    const gY = rawGyroY > 4 || rawGyroY < -4 ? rawGyroY : 0;
    let rawImuX = gxGravity * 1.25 + gY * 0.004;
    if (rawImuX < -1.15) rawImuX = -1.15;
    else if (rawImuX > 1.15) rawImuX = 1.15;
    let rawImuY = pitchDelta * 1.25 - gX * 0.004;
    if (rawImuY < -1.15) rawImuY = -1.15;
    else if (rawImuY > 1.15) rawImuY = 1.15;
    const imuAlpha = expRate(dt, 7.5);
    rig.imuSmoothX += (rawImuX - rig.imuSmoothX) * imuAlpha;
    rig.imuSmoothY += (rawImuY - rig.imuSmoothY) * imuAlpha;
  } else {
    rig.imuRawInit = false;
    rig.imuShakeEnergy = 0;
    const imuDecay = expRate(dt, 6.0);
    rig.imuSmoothX -= rig.imuSmoothX * imuDecay;
    rig.imuSmoothY -= rig.imuSmoothY * imuDecay;
  }
  const imuX = rig.imuSmoothX;
  const imuY = rig.imuSmoothY;

  // Front-camera face tracking: snappy single-stage exponential filter (zero lag!)
  const rawFaceDetected = rig.faceEnabled && hwFaceDetected();
  if (rawFaceDetected) {
    const faceAlpha = expRate(dt, 18.0);
    const fx = hwFaceX();
    const fy = hwFaceY();
    const fr = hwFaceRoll();
    rig.faceSmoothX += ((fx > -0.015 && fx < 0.015 ? 0 : fx) - rig.faceSmoothX) * faceAlpha;
    rig.faceSmoothY += ((fy > -0.015 && fy < 0.015 ? 0 : fy) - rig.faceSmoothY) * faceAlpha;
    rig.faceSmoothRoll += ((fr > -0.03 && fr < 0.03 ? 0 : fr) - rig.faceSmoothRoll) * faceAlpha;
    rig.faceHoldTimer = 1.0;
  } else if (rig.faceHoldTimer > 0) {
    rig.faceHoldTimer -= dt;
    if (rig.faceHoldTimer < 0) rig.faceHoldTimer = 0;
  } else if (rig.faceEnabled) {
    const decay = expRate(dt, 4.5);
    rig.faceSmoothX -= rig.faceSmoothX * decay;
    rig.faceSmoothY -= rig.faceSmoothY * decay;
    rig.faceSmoothRoll -= rig.faceSmoothRoll * decay;
  }
  const faceTracking = rig.faceEnabled && (rawFaceDetected || rig.faceHoldTimer > 0);

  // Interactive gimmick state machine:
  //   1. Shake-fall -> offscreen pause -> climb back up with puffed-cheek pout
  //   2. Hide-and-peek -> duck below bezel -> peek eyes & glance around -> pop back up
  let gimmickTargetDropY = 0;
  let gimmickTargetFallX = 0;
  let gimmickTargetRoll = 0;
  let gimmickTargetPout = 0;
  let gimmickHeadX = 0;
  let gimmickHeadY = 0;
  let gimmickHeadZ = 0;
  let gimmickEyeOverride = false;
  let gimmickEyeX = 0;
  let gimmickEyeY = 0;

  if (rig.gimmick !== "none") {
    rig.gimmickTime += dt;
    const gt = rig.gimmickTime;
    if (rig.gimmick === "falling") {
      const dur = 0.65;
      const p = gt / dur;
      if (p >= 1.0) {
        rig.gimmick = "fallen_wait";
        rig.gimmickTime = 0;
        rig.dropY = 1.18;
        gimmickTargetDropY = 1.18;
        gimmickTargetFallX = rig.fallDir * 0.24;
        gimmickTargetRoll = rig.fallDir * 0.56;
        hwVibrate(18, 48);
      } else {
        const easeIn = p * p;
        gimmickTargetDropY = easeIn * 1.18;
        gimmickTargetFallX = rig.fallDir * p * 0.24;
        gimmickTargetRoll = rig.fallDir * Math.sin(p * Math.PI * 0.5) * 0.56;
        gimmickHeadZ = rig.fallDir * 0.45 * p;
        gimmickHeadY = -0.25 * (1.0 - p);
        gimmickEyeOverride = true;
        gimmickEyeX = -rig.fallDir * 0.4;
        gimmickEyeY = -0.35;
      }
    } else if (rig.gimmick === "fallen_wait") {
      gimmickTargetDropY = 1.18;
      gimmickTargetFallX = rig.fallDir * 0.10;
      gimmickTargetRoll = rig.fallDir * 0.18;
      if (gt >= 0.65) {
        rig.gimmick = "climbing_pout";
        rig.gimmickTime = 0;
        rig.fallX = 0;
        rig.fallRoll = 0;
        rig.earTwitchV -= 3.2;
      }
    } else if (rig.gimmick === "climbing_pout") {
      const totalDur = 4.2;
      if (gt >= totalDur) {
        rig.gimmick = "none";
        rig.gimmickTime = 0;
      } else {
        if (gt < 0.70) {
          // Slow hesitant peek up from bottom bezel
          const u = gt / 0.70;
          const easeOut = 1.0 - (1.0 - u) * (1.0 - u);
          gimmickTargetDropY = 1.18 - easeOut * 0.74; // -> 0.44
          gimmickTargetRoll = Math.sin(u * Math.PI * 2.0) * 0.04;
        } else if (gt < 1.25) {
          // Climb smoothly all the way back up with a cute landing bounce
          const u = (gt - 0.70) / 0.55;
          const easeOut = 1.0 - (1.0 - u) * (1.0 - u);
          gimmickTargetDropY = 0.44 * (1.0 - easeOut);
          if (u > 0.85 && u < 0.96) {
            rig.bounceYV -= 0.04;
          }
        } else {
          gimmickTargetDropY = 0;
        }
        // Hold grumpy puffed-cheek pout staring at user, then gently soften
        gimmickTargetPout = gt < 3.45 ? 1.0 : clamp((totalDur - gt) / 0.75, 0, 1);
        gimmickHeadZ = -0.16 * gimmickTargetPout;
        gimmickHeadY = 0.10 * gimmickTargetPout;
        gimmickHeadX = Math.sin(gt * 2.6) * 0.08 * gimmickTargetPout;
        gimmickEyeOverride = gt < 2.2;
        gimmickEyeX = 0;
        gimmickEyeY = -0.10;
      }
    } else if (rig.gimmick === "peeking") {
      const totalDur = 3.35;
      if (gt >= totalDur) {
        rig.gimmick = "none";
        rig.gimmickTime = 0;
        rig.bounceYV -= 0.24;
        if (rig.mood !== "sleepy" && rig.mood !== "happy") {
          rig.blinkPhase = 0.001;
        }
      } else if (gt < 0.52) {
        // Smoothly duck down out of sight
        const u = gt / 0.52;
        gimmickTargetDropY = u * u * 1.16;
      } else if (gt < 0.90) {
        // Brief hide pause below bottom bezel
        gimmickTargetDropY = 1.16;
      } else if (gt < 2.75) {
        // Sneak half-head up (ears + eyes peeking!) and glance curiously left -> right -> center
        const u = clamp((gt - 0.90) / 0.45, 0, 1);
        const easeOut = 1.0 - (1.0 - u) * (1.0 - u);
        gimmickTargetDropY = 1.16 - easeOut * 0.70; // -> 0.46
        const lookPhase = gt - 1.35;
        gimmickEyeOverride = true;
        if (lookPhase < 0) {
          gimmickEyeX = 0;
          gimmickEyeY = -0.18;
        } else if (lookPhase < 0.50) {
          gimmickEyeX = -0.68;
          gimmickEyeY = -0.12;
          gimmickHeadX = -0.26;
        } else if (lookPhase < 1.00) {
          gimmickEyeX = 0.68;
          gimmickEyeY = -0.12;
          gimmickHeadX = 0.26;
        } else {
          gimmickEyeX = 0;
          gimmickEyeY = -0.15;
        }
      } else {
        // Pop smoothly back up
        const u = (gt - 2.75) / 0.60;
        const easeOut = 1.0 - (1.0 - u) * (1.0 - u);
        gimmickTargetDropY = 0.46 * (1.0 - easeOut);
      }
    }
  }

  const dropRate = rig.gimmick === "falling" ? expRate(dt, 28.0) : expRate(dt, 14.0);
  rig.dropY += (gimmickTargetDropY - rig.dropY) * dropRate;
  if (rig.gimmick === "none" && rig.dropY < 0.0005) rig.dropY = 0;
  rig.fallX += (gimmickTargetFallX - rig.fallX) * dropRate;
  if (rig.gimmick === "none" && rig.fallX > -0.0005 && rig.fallX < 0.0005) rig.fallX = 0;
  rig.fallRoll += (gimmickTargetRoll - rig.fallRoll) * dropRate;
  if (rig.gimmick === "none" && rig.fallRoll > -0.0005 && rig.fallRoll < 0.0005) rig.fallRoll = 0;
  rig.poutAmount += (gimmickTargetPout - rig.poutAmount) * expRate(dt, 9.0);
  if (rig.poutAmount < 0.005 && gimmickTargetPout === 0) rig.poutAmount = 0;

  // Organic breathing wave (slower & deeper when sleepy)
  const breathFreq = rig.mood === "sleepy" ? 1.35 : 2.05;
  rig.breath = 0.5 + 0.5 * Math.sin(rig.time * breathFreq);

  // Motion preset offsets (nod / tilt / breeze / bounce)
  let motionHeadX = gimmickHeadX;
  let motionHeadY = gimmickHeadY;
  let motionHeadZ = gimmickHeadZ;
  let motionWind = 0;
  if (rig.motion !== "none") {
    rig.motionTime += dt;
    const t = rig.motionTime;
    const dur = rig.motionDuration;
    if (t >= dur) {
      rig.motion = "none";
      rig.motionTime = 0;
    } else {
      const env = Math.sin((t / dur) * Math.PI);
      if (rig.motion === "nod") {
        motionHeadY += Math.sin((t / dur) * Math.PI * 4.0) * 0.42 * env;
      } else if (rig.motion === "tilt") {
        motionHeadZ += 0.55 * env;
        motionHeadX += 0.22 * env;
      } else if (rig.motion === "breeze") {
        motionWind = (0.75 + 0.25 * Math.sin(t * 7.5)) * env;
      } else if (rig.motion === "bounce") {
        motionHeadY += -0.25 * Math.sin((t / dur) * Math.PI * 2.0) * env;
      }
    }
  }

  // Expression base posture bias
  let moodBiasY = 0;
  let moodBiasZ = 0;
  if (rig.gimmick === "none") {
    if (rig.mood === "wink") moodBiasZ = 0.14;
    else if (rig.mood === "shy") {
      moodBiasY = 0.14;
      moodBiasZ = -0.16;
    } else if (rig.mood === "sleepy") {
      moodBiasY = 0.22;
      moodBiasZ = 0.18;
    }
  }

  // Touch afterglow countdown when finger lifts
  if (!rig.touchActive && rig.touchHoldTimer > 0) {
    rig.touchHoldTimer -= dt;
    if (rig.touchHoldTimer < 0) rig.touchHoldTimer = 0;
  }

  // Hands-free target: gimmick eye override, front-camera face follow, OR IMU tilt + idle gaze
  if (gimmickEyeOverride) {
    rig.targetEyeX = gimmickEyeX;
    rig.targetEyeY = gimmickEyeY;
    rig.targetAngleX = gimmickHeadX;
    rig.targetAngleY = gimmickHeadY;
    rig.targetAngleZ = gimmickHeadZ;
  } else if (!rig.touchActive && rig.touchHoldTimer <= 0) {
    if (faceTracking) {
      // High desktop gain so modest head movement (+/-20% of wide webcam FOV) produces
      // vivid, unmistakable eye-contact, head turn, coupled Z tilt, and torso/hair follow!
      const fxRaw = rig.faceSmoothX * 2.65;
      const fyRaw = rig.faceSmoothY * 2.40;
      const aimX = clamp(fxRaw / (1.0 + Math.abs(fxRaw) * 0.18), -1.0, 1.0);
      const aimY = clamp(fyRaw / (1.0 + Math.abs(fyRaw) * 0.18), -1.0, 1.0);
      const proxLift = hwFaceSize() > 0.45 ? -0.10 : 0.0;
      rig.targetEyeX = clamp(aimX * 1.25, -1.0, 1.0);
      rig.targetEyeY = clamp(aimY * 1.15 + proxLift, -1.0, 1.0);
      rig.targetAngleX = clamp(aimX * 1.12 + imuX * 0.15, -1.15, 1.15);
      rig.targetAngleY = clamp(aimY * 0.96 + proxLift + imuY * 0.12, -0.95, 0.95);
      rig.targetAngleZ = clamp(
        aimX * 0.44 + rig.faceSmoothRoll * 0.50 + imuX * 0.12,
        -0.65,
        0.65,
      );
    } else {
      if (rig.autoGaze) {
        rig.idleGazeTimer -= dt;
        if (rig.idleGazeTimer <= 0) {
          rig.idleGazeTimer = 2.0 + (Math.sin(rig.time * 7.3) + 1.0) * 1.1;
          rig.idleTargetX = Math.sin(rig.time * 1.17) * 0.28;
          rig.idleTargetY = Math.cos(rig.time * 0.89) * 0.18;
        }
        const gRate = expRate(dt, 5.0);
        let tEx = rig.idleTargetX + imuX * 0.72;
        if (tEx < -1) tEx = -1;
        else if (tEx > 1) tEx = 1;
        let tEy = rig.idleTargetY + imuY * 0.60;
        if (tEy < -1) tEy = -1;
        else if (tEy > 1) tEy = 1;
        rig.targetEyeX += (tEx - rig.targetEyeX) * gRate;
        rig.targetEyeY += (tEy - rig.targetEyeY) * gRate;
      } else {
        const gRate = expRate(dt, 5.5);
        let tEx = imuX * 0.75;
        if (tEx < -1) tEx = -1;
        else if (tEx > 1) tEx = 1;
        let tEy = imuY * 0.62;
        if (tEy < -1) tEy = -1;
        else if (tEy > 1) tEy = 1;
        rig.targetEyeX += (tEx - rig.targetEyeX) * gRate;
        rig.targetEyeY += (tEy - rig.targetEyeY) * gRate;
      }
      const microX = Math.sin(rig.time * 0.72) * 0.07 + imuX * 0.78;
      const microY = Math.cos(rig.time * 0.54) * 0.05 + imuY * 0.64;
      let tAx = rig.idleTargetX * 0.42 + microX;
      if (tAx < -1) tAx = -1;
      else if (tAx > 1) tAx = 1;
      let tAy = rig.idleTargetY * 0.35 + microY;
      if (tAy < -0.9) tAy = -0.9;
      else if (tAy > 0.9) tAy = 0.9;
      let tAz = Math.sin(rig.time * 0.61) * 0.06 + imuX * 0.36;
      if (tAz < -0.5) tAz = -0.5;
      else if (tAz > 0.5) tAz = 0.5;
      rig.targetAngleX = tAx;
      rig.targetAngleY = tAy;
      rig.targetAngleZ = tAz;
    }
  }

  // Smoothly track target eyes -> head -> body with frame-rate-independent exponential damping
  // (preserves smooth deceleration tails at 20-35 FPS instead of saturating to 1.0!)
  const eyeRate = expRate(dt, rig.touchActive ? 20.0 : faceTracking ? 22.0 : 9.5);
  const headRate = expRate(dt, rig.touchActive ? 11.0 : faceTracking ? 14.0 : 4.8);
  const bodyRate = expRate(dt, rig.touchActive ? 5.2 : faceTracking ? 7.0 : 3.0);

  rig.prevAngleX = rig.angleX;
  rig.prevAngleY = rig.angleY;
  let dAx = rig.targetAngleX + (gimmickEyeOverride ? 0 : motionHeadX);
  if (dAx < -1.15) dAx = -1.15;
  else if (dAx > 1.15) dAx = 1.15;
  let dAy = rig.targetAngleY + moodBiasY + (gimmickEyeOverride ? 0 : motionHeadY);
  if (dAy < -1.0) dAy = -1.0;
  else if (dAy > 1.0) dAy = 1.0;
  let dAz = rig.targetAngleZ + moodBiasZ + (gimmickEyeOverride ? 0 : motionHeadZ);
  if (dAz < -0.7) dAz = -0.7;
  else if (dAz > 0.7) dAz = 0.7;
  rig.angleX += (dAx - rig.angleX) * headRate;
  rig.angleY += (dAy - rig.angleY) * headRate;
  rig.angleZ += (dAz - rig.angleZ) * headRate;

  rig.bodyAngleX += (rig.angleX * 0.52 + imuX * 0.24 - rig.bodyAngleX) * bodyRate;
  rig.bodyAngleZ += (rig.angleZ * 0.42 + imuX * 0.14 - rig.bodyAngleZ) * bodyRate;
  rig.eyeBallX += (rig.targetEyeX - rig.eyeBallX) * eyeRate;
  rig.eyeBallY += (rig.targetEyeY - rig.eyeBallY) * eyeRate;

  // Cat ear fold & spring twitch (ears droop slightly when pouting, perk when falling!)
  const isFallingNow = rig.gimmick === "falling";
  const isPoutingNow = rig.poutAmount > 0.15;
  const earFoldTarget = isFallingNow
    ? -0.28
    : isPoutingNow
      ? 0.42 * rig.poutAmount
      : rig.mood === "shy"
        ? 0.55
        : rig.mood === "sleepy"
          ? 0.32
          : rig.mood === "surprised"
            ? -0.24
            : 0.0;
  rig.earFold += (earFoldTarget - rig.earFold) * expRate(dt, 8.0);
  rig.earTwitchV += (-rig.earTwitch * 210 - rig.earTwitchV * 14) * dt;
  rig.earTwitch += rig.earTwitchV * dt;

  // Natural asymmetric 170ms blinking + occasional double-blink + independent L/R eyelids
  let baseLeftOpen = 1.0;
  let baseRightOpen = 1.0;
  if (isFallingNow) {
    baseLeftOpen = 1.14;
    baseRightOpen = 1.14;
  } else if (isPoutingNow) {
    const poutSquint = 1.0 - 0.28 * rig.poutAmount;
    baseLeftOpen = poutSquint;
    baseRightOpen = poutSquint;
  } else if (rig.mood === "sleepy") {
    baseLeftOpen = 0.0;
    baseRightOpen = 0.0;
  } else if (rig.mood === "wink") {
    baseLeftOpen = 1.0;
    baseRightOpen = 0.04;
  } else if (rig.mood === "shy") {
    baseLeftOpen = 0.78;
    baseRightOpen = 0.78;
  } else if (rig.mood === "surprised") {
    baseLeftOpen = 1.14;
    baseRightOpen = 1.14;
  }

  let blinkMult = 1.0;
  const canBlink = !isFallingNow && (isPoutingNow || (rig.mood !== "happy" && rig.mood !== "sleepy"));
  if (canBlink) {
    rig.blinkTimer -= dt;
    if (rig.blinkTimer <= 0 && rig.blinkPhase === 0) {
      rig.blinkPhase = 0.001;
      // Occasional crisp double-blink (~15% chance via deterministic trig hash)
      const dbl = Math.sin(rig.time * 13.7 + 0.5) > 0.84;
      rig.blinkTimer = dbl ? 0.22 : 2.4 + (Math.sin(rig.time * 5.7) + 1.0) * 1.4;
    }
    if (rig.blinkPhase > 0) {
      rig.blinkPhase += dt / 0.17; // 170ms natural blink
      if (rig.blinkPhase >= 1.0) {
        rig.blinkPhase = 0;
      } else {
        // Asymmetric close-fast (40%) / open-smooth (60%) eyelid curve
        const bp = rig.blinkPhase;
        const openFrac = bp < 0.4 ? 1.0 - bp / 0.4 : (bp - 0.4) / 0.6;
        blinkMult = 0.04 + 0.96 * openFrac;
      }
    }
  } else {
    rig.blinkPhase = 0;
  }

  const eyeOpenRate = expRate(dt, rig.blinkPhase > 0 ? 30.0 : 14.0);
  rig.leftEyeOpen += (baseLeftOpen * blinkMult - rig.leftEyeOpen) * eyeOpenRate;
  rig.rightEyeOpen +=
    ((!isPoutingNow && rig.mood === "wink" ? baseRightOpen : baseRightOpen * blinkMult) -
      rig.rightEyeOpen) *
    eyeOpenRate;
  const smileTarget =
    isFallingNow || isPoutingNow
      ? 0.0
      : rig.mood === "happy"
        ? 1.0
        : rig.mood === "wink"
          ? 0.55
          : 0.0;
  rig.eyeSmile += (smileTarget - rig.eyeSmile) * expRate(dt, 10.0);

  // Mouth & blush targets
  const mouthOpenTarget = isFallingNow
    ? 0.92
    : isPoutingNow
      ? 0.02
      : rig.mood === "surprised"
        ? 0.85
        : rig.mood === "happy"
          ? 0.45
          : rig.mood === "wink"
            ? 0.30
            : 0.04 + rig.breath * 0.05;
  const mouthFormTarget = isFallingNow
    ? -0.25
    : isPoutingNow
      ? -0.48
      : rig.mood === "happy"
        ? 0.95
        : rig.mood === "wink"
          ? 0.80
          : rig.mood === "shy"
            ? -0.35
            : rig.mood === "surprised"
              ? -0.20
              : 0.18;
  const blushTarget = isPoutingNow
    ? 0.82 * rig.poutAmount
    : rig.mood === "shy"
      ? 0.88
      : rig.mood === "happy"
        ? 0.52
        : rig.mood === "wink"
          ? 0.35
          : rig.mood === "sleepy"
            ? 0.22
            : 0.0;

  rig.mouthOpenY += (mouthOpenTarget - rig.mouthOpenY) * expRate(dt, 12.0);
  rig.mouthForm += (mouthFormTarget - rig.mouthForm) * expRate(dt, 10.0);
  rig.blush += (blushTarget - rig.blush) * expRate(dt, 7.5);

  // Bounce spring (inlined for zero JS call overhead on QuickJS-Oxide)
  rig.bounceYV += (-rig.bounceY * 180 - rig.bounceYV * 14) * dt;
  rig.bounceY += rig.bounceYV * dt;

  // 3-segment chained hair spring pendulums driven by head velocity + IMU gravity + wind
  let headVelX = (rig.angleX - rig.prevAngleX) / dt;
  if (headVelX < -14) headVelX = -14;
  else if (headVelX > 14) headVelX = 14;
  const ps = rig.physicsStrength;
  const idleBreeze = Math.sin(rig.time * 1.35) * 0.065 + motionWind * 1.15;
  let hairDrive = (-headVelX * 0.18 + imuX * 0.65 + idleBreeze) * ps;
  if (hairDrive < -1.45) hairDrive = -1.45;
  else if (hairDrive > 1.45) hairDrive = 1.45;

  rig.hairL0V += ((hairDrive * 0.72 - rig.hairL0) * 130 - rig.hairL0V * 11.5) * dt;
  rig.hairL0 += rig.hairL0V * dt;
  rig.hairL1V += ((rig.hairL0 * 1.15 - rig.hairL0V * 0.05 - rig.hairL1) * 88 - rig.hairL1V * 9.2) * dt;
  rig.hairL1 += rig.hairL1V * dt;
  rig.hairL2V += ((rig.hairL1 * 1.18 - rig.hairL1V * 0.06 - rig.hairL2) * 56 - rig.hairL2V * 7.6) * dt;
  rig.hairL2 += rig.hairL2V * dt;

  const hairDriveR = hairDrive + Math.sin(rig.time * 1.7 + 1.1) * 0.045 * ps;
  rig.hairR0V += ((hairDriveR * 0.72 - rig.hairR0) * 126 - rig.hairR0V * 11.2) * dt;
  rig.hairR0 += rig.hairR0V * dt;
  rig.hairR1V += ((rig.hairR0 * 1.15 - rig.hairR0V * 0.05 - rig.hairR1) * 84 - rig.hairR1V * 9.0) * dt;
  rig.hairR1 += rig.hairR1V * dt;
  rig.hairR2V += ((rig.hairR1 * 1.18 - rig.hairR1V * 0.06 - rig.hairR2) * 54 - rig.hairR2V * 7.4) * dt;
  rig.hairR2 += rig.hairR2V * dt;

  rig.hairB0V += ((hairDrive * 0.62 - rig.hairB0) * 108 - rig.hairB0V * 10.5) * dt;
  rig.hairB0 += rig.hairB0V * dt;
  rig.hairB1V += ((rig.hairB0 * 1.16 - rig.hairB0V * 0.05 - rig.hairB1) * 72 - rig.hairB1V * 8.4) * dt;
  rig.hairB1 += rig.hairB1V * dt;
  rig.hairB2V += ((rig.hairB1 * 1.20 - rig.hairB1V * 0.06 - rig.hairB2) * 46 - rig.hairB2V * 6.8) * dt;
  rig.hairB2 += rig.hairB2V * dt;

  rig.bangsV += ((hairDrive * 0.56 - rig.bangs) * 175 - rig.bangsV * 13.5) * dt;
  rig.bangs += rig.bangsV * dt;

  let ahogeTarget = (hairDrive * 0.95 + Math.sin(rig.time * 2.4) * 0.14) * ps;
  if (ahogeTarget < -1.45) ahogeTarget = -1.45;
  else if (ahogeTarget > 1.45) ahogeTarget = 1.45;
  rig.ahogeV += ((ahogeTarget - rig.ahoge) * 155 - rig.ahogeV * 8.8) * dt;
  rig.ahoge += rig.ahogeV * dt;

  submitMeshes();
}

export function getLive2DStateSnapshot() {
  return {
    characterId: activePack.id,
    characterName: activePack.name,
    characterIndex: activeCharIndex,
    characterCount: activeCharCount,
    mood: rig.mood,
    motion: rig.motion,
    gimmick: rig.gimmick,
    dropY: rig.dropY,
    fallRoll: rig.fallRoll,
    poutAmount: rig.poutAmount,
    angleX: rig.angleX,
    angleY: rig.angleY,
    angleZ: rig.angleZ,
    bodyAngleX: rig.bodyAngleX,
    bodyAngleZ: rig.bodyAngleZ,
    eyeBallX: rig.eyeBallX,
    eyeBallY: rig.eyeBallY,
    leftEyeOpen: rig.leftEyeOpen,
    rightEyeOpen: rig.rightEyeOpen,
    earFold: rig.earFold,
    blush: rig.blush,
    hairL2: rig.hairL2,
    hairB2: rig.hairB2,
    faceEnabled: rig.faceEnabled,
    faceTracking: rig.faceEnabled && (hwFaceDetected() || rig.faceHoldTimer > 0),
    stageOffsetX: rig.stageOffsetX,
    tab5PanelOpen: rig.tab5PanelOpen,
    headBaseBytes: slots[2]!.bytes,
    eyeLashBytes: slots[6]!.bytes,
    hairLeftBytes: slots[8]!.bytes,
    hairBackBytes: slots[0]!.bytes,
    bodyBytes: slots[1]!.bytes,
    accessoryBytes: slots[11]!.bytes,
  };
}
