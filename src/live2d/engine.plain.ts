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

import { type MikaMeshKey } from "./mika_meshes";
import {
  MotionScheduler,
  installGlobalMotionRegistry,
  type DayPeriod,
  type DeviceEnv,
  type DeviceOrientation,
  type MotionDefinition,
  type ParticleKind,
  type TouchZone,
} from "../motion/sdk";
import { BUILTIN_MOTIONS } from "../motion/builtin_motions";
import {
  BEND_AHOGE,
  BEND_EAR_L,
  BEND_EAR_R,
  BEND_LEGACY_CAT_EARS_AHOGE,
  BEND_LEGACY_EARS_ONLY,
  DEFORM_BEND_TIP,
  DEFORM_BODY_TORSO,
  DEFORM_CHEEK_PUFF,
  DEFORM_EYE_IRIS,
  DEFORM_EYE_LASH,
  DEFORM_EYE_SCLERA,
  DEFORM_MOUTH,
  DEFORM_PENDULUM_CHAIN,
  DEFORM_RIGID,
  EYE_SIDE_LEFT,
  EYE_SIDE_RIGHT,
  L2D_MAX_LAYERS,
  L2D_MAX_TEX_SLOTS,
  LAYER_FLAG_STEP_THROTTLE,
  LAYER_FLAG_WINK_OVERLAY,
  OPACITY_BLUSH,
  OPACITY_HIDE_EYES_CLOSED,
  PARENT_BODY,
  SPRING_BACK,
  SPRING_BANGS,
  SPRING_LEFT,
  SPRING_RIGHT,
  TEX_SLOT_EYES_BLINK,
  createEmptyMeshLayer,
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
  hwAccelZ,
  hwBatteryPct,
  hwCharCount,
  hwCharIndex,
  hwCharging,
  hwFaceDetected,
  hwFaceReady,
  hwFaceRoll,
  hwFaceSize,
  hwFaceX,
  hwFaceY,
  hwGyroX,
  hwGyroY,
  hwGyroZ,
  hwHasImu,
  hwHasPointerBridge,
  hwHour,
  hwMinute,
  hwPeakHz,
  hwPointerActive,
  hwPointerX,
  hwPointerY,
  hwSecond,
  hwSpectrum,
  hwTone,
  hwVibrate,
  hwVoiceLevel,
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
const LAYER_COUNT = L2D_MAX_LAYERS;

const DEFAULT_MIKA_PACK: CharacterPackSpec = createMikaDefaultPack();
let activePack: CharacterPackSpec = DEFAULT_MIKA_PACK;
let activeRig: CharacterRigConfig = DEFAULT_MIKA_PACK.rig;
let activeLayerCount = DEFAULT_MIKA_PACK.meshes.length;
let activeBodySlotIdx = 1;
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
  key: string;
  spec: CharacterMeshLayer;
  readonly debugName: string;
  rv: number[];
  cellIdx: number[];
  cellW: number[];
  buffer: ArrayBuffer;
  dv: DataView;
  bytes: Uint8Array;
  f32: Float32Array;
  cageBackingBuf: ArrayBuffer;
  cageBackingDv: DataView;
  cageSpecBytes: Uint8Array;
  cageBasisCount: number;
  hairLen: number;
  nodeId: number;
  texHandle: number;
  altTexHandles: [number, number, number, number];
  lastOpacity: number;
  throttleValid: boolean;
  throttlePrevQ: Int32Array;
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
const EMPTY_AB = new ArrayBuffer(0);
const EMPTY_DV = new DataView(EMPTY_AB);
const EMPTY_F32 = new Float32Array(0);
const EMPTY_NUMS: number[] = [];
let eyeBlinkBackingBuf: ArrayBuffer = EMPTY_AB;
let eyeBlinkDv: DataView = EMPTY_DV;
let eyeBlinkF32: Float32Array = EMPTY_F32;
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
    eyeBlinkDv = EMPTY_DV;
    eyeBlinkF32 = EMPTY_F32;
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
    if (eyeBlinkBackingBuf.byteLength < allocLen) {
      eyeBlinkBackingBuf = new ArrayBuffer(allocLen);
      eyeBlinkDv = new DataView(eyeBlinkBackingBuf);
      eyeBlinkF32 = new Float32Array(eyeBlinkBackingBuf);
    }
    const dv = eyeBlinkDv;
    const f32 = eyeBlinkF32;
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
    eyeBlinkBytes = new Uint8Array(eyeBlinkBackingBuf, 0, byteLen);
    eyeBlinkLeftBytes =
      lTri.length === sideIc ? eyeBlinkBytes : eyeBlinkBytes.subarray(0, 8 + vc * 16 + lTri.length * 2);
    eyeBlinkRightBytes =
      rTri.length === sideIc ? eyeBlinkBytes : eyeBlinkBytes.subarray(0, 8 + vc * 16 + rTri.length * 2);
  } else {
    eyeBlinkBytes = EMPTY_BYTES;
    eyeBlinkLeftBytes = EMPTY_BYTES;
    eyeBlinkRightBytes = EMPTY_BYTES;
    eyeBlinkDv = EMPTY_DV;
    eyeBlinkF32 = EMPTY_F32;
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
  slot.key = spec.key;
  slot.hairLen = Math.max(0.08, (spec.box[3] ?? 1) - (spec.box[1] ?? 0));
  slot.throttleValid = false;
  slot.lastOpacity = -1;
  const mode = spec.desc.deformMode;
  if (mode === DEFORM_EYE_LASH) buildEyeLashAux(spec);
  else if (mode === DEFORM_MOUTH) buildMouthAux(spec);
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  if (vc <= 0 || ic <= 0) {
    slot.rv = EMPTY_NUMS;
    slot.cellIdx = EMPTY_NUMS;
    slot.cellW = EMPTY_NUMS;
    slot.bytes = EMPTY_BYTES;
    slot.cageSpecBytes = EMPTY_BYTES;
    slot.cageBasisCount = 0;
    return;
  }
  const hasMeshCage = typeof getHostUi()?.setMeshCage === "function";
  const needJsMeshBuf =
    !hasMeshCage || mode === DEFORM_BODY_TORSO || spec.desc.parent === PARENT_BODY || mode === DEFORM_EYE_LASH;

  // Reuse restVerts array directly (avoids duplicating 600+ floats per character swap)
  const rv: number[] = Array.isArray(spec.restVerts)
    ? (spec.restVerts as number[])
    : Array.from(spec.restVerts);
  const cellIdx: number[] = new Array(vc).fill(0);
  const cellW: number[] = new Array(vc * 4).fill(0);

  if (needJsMeshBuf) {
    const byteLen = 8 + vc * 16 + ic * 2;
    const allocLen = (byteLen + 3) & ~3; // Float32Array requires 4-byte multiple even when ic is odd!
    if (slot.buffer.byteLength < allocLen) {
      slot.buffer = new ArrayBuffer(allocLen);
      slot.dv = new DataView(slot.buffer);
      slot.f32 = new Float32Array(slot.buffer);
    }
    slot.bytes = new Uint8Array(slot.buffer, 0, byteLen);
    // Static header: [u16 vcount, u16 icount, u32 flags = 0]
    slot.dv.setUint16(0, vc, true);
    slot.dv.setUint16(2, ic, true);
    slot.dv.setUint32(4, 0, true);
  } else {
    slot.bytes = EMPTY_BYTES;
  }

  const f32 = slot.f32;
  for (let i = 0; i < vc; i++) {
    const i6 = i * 6;
    const rx = rv[i6]!;
    const ry = rv[i6 + 1]!;
    if (needJsMeshBuf) {
      const base = 2 + i * 4;
      f32[base] = rx;
      f32[base + 1] = ry;
      f32[base + 2] = rv[i6 + 2]!;
      f32[base + 3] = rv[i6 + 3]!;
    }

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

  if (needJsMeshBuf) {
    // Static u16 indices written once (normal mode)
    const idxBase = 8 + vc * 16;
    for (let i = 0; i < ic; i++) {
      slot.dv.setUint16(idxBase + i * 2, spec.indices[i]!, true);
    }
  }

  slot.rv = rv;
  slot.cellIdx = cellIdx;
  slot.cellW = cellW;
  buildCageSpecForSlot(slot, spec, rv, cellIdx, cellW);
  if (
    mode !== DEFORM_EYE_LASH &&
    slot.cageSpecBytes.byteLength > 0 &&
    hasMeshCage
  ) {
    // Host supports OP.setMeshCage: release JS fallback lattice weights and
    // transient external restVerts/indices so ValueHeap stays well below 16,384!
    // Keep DEFORM_EYE_LASH weights because blink/wink animates via submitJsFallbackLayer.
    slot.rv = EMPTY_NUMS;
    slot.cellIdx = EMPTY_NUMS;
    slot.cellW = EMPTY_NUMS;
    if (activePack !== DEFAULT_MIKA_PACK) {
      const m = spec as { restVerts: readonly number[]; indices: readonly number[]; fullIndices?: readonly number[] };
      m.restVerts = EMPTY_NUMS;
      m.indices = EMPTY_NUMS;
      m.fullIndices = undefined;
    }
  }
  if (mode === DEFORM_EYE_LASH && needJsMeshBuf) {
    const lLen = 8 + vc * 16 + eyeLashLeftIdx.length * 2;
    const rLen = 8 + vc * 16 + eyeLashRightIdx.length * 2;
    eyeLashLeftBytes = lLen <= slot.bytes.byteLength ? slot.bytes.subarray(0, lLen) : slot.bytes;
    eyeLashRightBytes = rLen <= slot.bytes.byteLength ? slot.bytes.subarray(0, rLen) : slot.bytes;
  }
}

/**
 * Pre-bake static per-vertex cage weights and linear basis scalars for generic
 * `ui.setMeshCage` (spec op 65) once on character load from each layer's
 * self-describing `LayerDesc` (zero hardcoded layer indices or art enums!).
 */
function buildCageSpecForSlot(
  slot: MeshBufferSlot,
  spec: CharacterMeshLayer,
  rv: number[],
  cellIdx: number[],
  cellW: number[],
): void {
  const d = spec.desc;
  const mode = d.deformMode;
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  if (mode === DEFORM_BODY_TORSO || d.parent === PARENT_BODY || vc <= 0 || ic <= 0) {
    slot.cageSpecBytes = EMPTY_BYTES;
    slot.cageBasisCount = 0;
    return;
  }

  const hasDepthGrad = Math.abs(d.tipDz - d.crownDz) > 1e-4;
  let basisCount = 0;
  let cageFlags = 0;
  if (mode === DEFORM_RIGID) {
    basisCount = hasDepthGrad ? 1 : 0;
  } else if (mode === DEFORM_CHEEK_PUFF) {
    basisCount = 2;
  } else if (mode === DEFORM_EYE_LASH) {
    basisCount = 0;
  } else if (mode === DEFORM_EYE_SCLERA) {
    basisCount = 2;
  } else if (mode === DEFORM_EYE_IRIS) {
    basisCount = 4;
  } else if (mode === DEFORM_MOUTH) {
    basisCount = 3;
  } else if (mode === DEFORM_PENDULUM_CHAIN) {
    cageFlags = 1;
    if (d.springGroup === SPRING_BANGS) {
      basisCount = 2;
    } else if (d.param2 < 0) {
      basisCount = 4;
    } else {
      basisCount = 5;
    }
  } else if (mode === DEFORM_BEND_TIP) {
    basisCount =
      d.springGroup === BEND_LEGACY_CAT_EARS_AHOGE || d.springGroup === BEND_LEGACY_EARS_ONLY
        ? 3
        : 1;
  }

  const vertStride = 28 + basisCount * 4;
  const totalBytes = 16 + vc * vertStride + ic * 2;
  // Grow-only backing buffer reuse: zero ArrayBuffer allocations across character hot-swaps!
  if (slot.cageBackingBuf.byteLength < totalBytes) {
    slot.cageBackingBuf = new ArrayBuffer(totalBytes);
    slot.cageBackingDv = new DataView(slot.cageBackingBuf);
  }
  const dv = slot.cageBackingDv;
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
  const eyeCenterY = d.rootY > 0.05 ? d.rootY : activeRig.eyeCenterY;
  const irisCenterY = d.rootY > 0.05 ? d.rootY : activeRig.irisCenterY;
  const mouthCenterY = d.rootY > 0.05 ? d.rootY : activeRig.mouthCenterY;
  const rootGy = d.rootY > 0.0 && d.rootY < 0.85 ? d.rootY : 0.14;
  const invRootSpan = 1.0 / Math.max(0.05, 1.0 - rootGy);
  const foreshortenDir = d.param1;
  const accSplitL = activeRig.accSplitL;
  const accSplitR = activeRig.accSplitR;
  const seamY = d.rootY > 0.01 ? d.rootY : activeRig.accEarSeamY;
  const tipSpan = Math.max(0.04, d.param2 > 0.01 ? d.param2 : seamY - (spec.box[1] ?? 0.05));
  const invTipSpan = 1.0 / tipSpan;
  const ahogeSeamY = d.param3 > 0.01 ? d.param3 : activeRig.accAhogeSeamY;
  const invAhogeSpan = 1.0 / Math.max(0.05, ahogeSeamY - (spec.box[1] ?? 0.03));
  const invMouthHalfW = 1.0 / mouthHalfW;
  const cheekYLo = d.param0 > 0.05 ? d.param0 : activeRig.eyeCenterY + 0.01;
  const cheekYHi = d.param1 > cheekYLo + 0.04 ? d.param1 : activeRig.mouthCenterY + 0.10;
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

    if (mode === DEFORM_RIGID) {
      if (basisCount === 1) {
        dv.setFloat32(off + 28, gy, true);
      }
    } else if (mode === DEFORM_CHEEK_PUFF) {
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
    } else if (mode === DEFORM_EYE_SCLERA) {
      const isLeft =
        d.springGroup === EYE_SIDE_LEFT
          ? true
          : d.springGroup === EYE_SIDE_RIGHT
            ? false
            : gx < 0.5;
      const dyBase = eyeCenterY - ry;
      dv.setFloat32(off + 28, isLeft ? dyBase : 0, true);
      dv.setFloat32(off + 32, isLeft ? 0 : dyBase, true);
    } else if (mode === DEFORM_EYE_IRIS) {
      const isLeft =
        d.springGroup === EYE_SIDE_LEFT
          ? true
          : d.springGroup === EYE_SIDE_RIGHT
            ? false
            : gx < 0.5;
      const dyBase = irisCenterY - ry;
      dv.setFloat32(off + 28, isLeft ? 1.0 : 0.0, true);
      dv.setFloat32(off + 32, isLeft ? 0.0 : 1.0, true);
      dv.setFloat32(off + 36, isLeft ? dyBase : 0.0, true);
      dv.setFloat32(off + 40, isLeft ? 0.0 : dyBase, true);
    } else if (mode === DEFORM_MOUTH) {
      let uNorm = (gx - mouthMidGx) * invMouthHalfW;
      if (uNorm < -1.0) uNorm = -1.0;
      else if (uNorm > 1.0) uNorm = 1.0;
      dv.setFloat32(off + 28, rx - mouthMidStageX, true);
      dv.setFloat32(off + 32, ry - mouthCenterY, true);
      dv.setFloat32(off + 36, -(uNorm * uNorm), true);
    } else if (mode === DEFORM_PENDULUM_CHAIN) {
      if (d.springGroup === SPRING_BANGS) {
        dv.setFloat32(off + 28, gy, true);
        if (gy <= rootGy) {
          dv.setFloat32(off + 32, 0, true);
        } else {
          const t = (gy - rootGy) * invRootSpan;
          dv.setFloat32(off + 32, t * t, true);
        }
      } else if (d.param2 < 0) {
        // Spread-enabled back hair (4 basis scalars)
        if (gy <= rootGy) {
          dv.setFloat32(off + 28, 0, true);
          dv.setFloat32(off + 32, 0, true);
          dv.setFloat32(off + 36, 0, true);
          dv.setFloat32(off + 40, 0, true);
        } else {
          const t = (gy - rootGy) * invRootSpan;
          const t2 = t * t;
          dv.setFloat32(off + 28, t, true);
          dv.setFloat32(off + 32, t2, true);
          dv.setFloat32(off + 36, t2 * t, true);
          dv.setFloat32(off + 40, (gx - 0.5) * t2, true);
        }
      } else {
        // General 3-segment pendulum strand (side hair / ribbon / scarf / twin-tail)
        dv.setFloat32(off + 28, gy, true);
        if (gy <= rootGy) {
          dv.setFloat32(off + 32, 0, true);
          dv.setFloat32(off + 36, 0, true);
          dv.setFloat32(off + 40, 0, true);
          dv.setFloat32(off + 44, 0, true);
        } else {
          const t = (gy - rootGy) * invRootSpan;
          const t2 = t * t;
          const outerEdge = foreshortenDir < 0 ? 1.0 - gx : gx;
          dv.setFloat32(off + 32, t, true);
          dv.setFloat32(off + 36, t2, true);
          dv.setFloat32(off + 40, t2 * t, true);
          dv.setFloat32(off + 44, foreshortenDir * outerEdge * t, true);
        }
      }
    } else if (mode === DEFORM_BEND_TIP) {
      if (basisCount === 1) {
        const tip = clamp((seamY - ry) * invTipSpan, 0, 1);
        dv.setFloat32(off + 28, tip, true);
      } else {
        // Legacy v1 single-mesh cat-ears + ahoge
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        if (gx < accSplitL) {
          b0 = clamp((seamY - ry) * invTipSpan, 0, 1);
        } else if (gx > accSplitR) {
          b1 = clamp((seamY - ry) * invTipSpan, 0, 1);
        } else if (d.springGroup === BEND_LEGACY_CAT_EARS_AHOGE) {
          b2 = clamp((ahogeSeamY - ry) * invAhogeSpan, 0, 1);
        }
        dv.setFloat32(off + 28, b0, true);
        dv.setFloat32(off + 32, b1, true);
        dv.setFloat32(off + 36, b2, true);
      }
    }
  }

  const idxOff = 16 + vc * vertStride;
  for (let i = 0; i < ic; i++) {
    dv.setUint16(idxOff + i * 2, spec.indices[i]!, true);
  }
  slot.cageSpecBytes = new Uint8Array(slot.cageBackingBuf, 0, totalBytes);
  slot.cageBasisCount = basisCount;
}

function createMeshSlot(layerIdx: number): MeshBufferSlot {
  const spec =
    layerIdx < activePack.meshes.length
      ? activePack.meshes[layerIdx]!
      : createEmptyMeshLayer(layerIdx);
  const slot: MeshBufferSlot = {
    layerIdx,
    key: spec.key,
    spec,
    debugName: `live2d-layer-${layerIdx}`,
    rv: EMPTY_NUMS,
    cellIdx: EMPTY_NUMS,
    cellW: EMPTY_NUMS,
    buffer: EMPTY_AB,
    dv: EMPTY_DV,
    bytes: EMPTY_BYTES,
    f32: EMPTY_F32,
    cageBackingBuf: EMPTY_AB,
    cageBackingDv: EMPTY_DV,
    cageSpecBytes: EMPTY_BYTES,
    cageBasisCount: 0,
    hairLen: 0.5,
    nodeId: 0,
    texHandle: -1,
    altTexHandles: [-1, -1, -1, -1],
    lastOpacity: -1,
    throttleValid: false,
    throttlePrevQ: new Int32Array(12),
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
function invalidateThrottleCaches(): void {
  rig.bodyCacheValid = false;
  for (let i = 0; i < LAYER_COUNT; i++) {
    slots[i]!.throttleValid = false;
  }
}

export function loadLive2DCharacterPack(
  pack: CharacterPackSpec,
  explicitTexHandles?: readonly number[] | null,
  rosterMeta?: { index?: number; count?: number },
): void {
  activePack = pack;
  activeRig = pack.rig;
  activeLayerCount = Math.min(LAYER_COUNT, pack.meshes.length);
  activeExplicitTexHandles =
    explicitTexHandles && explicitTexHandles.length > 0
      ? explicitTexHandles.slice(0, L2D_MAX_TEX_SLOTS)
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
  // Release previous slot JS array references before building new character
  // (keep grow-only mesh/cage backing ArrayBuffers to avoid heap churn!).
  for (let i = 0; i < LAYER_COUNT; i++) {
    const slot = slots[i]!;
    slot.rv = EMPTY_NUMS;
    slot.cellIdx = EMPTY_NUMS;
    slot.cellW = EMPTY_NUMS;
    slot.bytes = EMPTY_BYTES;
    slot.cageSpecBytes = EMPTY_BYTES;
  }

  activeBodySlotIdx = -1;
  for (let i = 0; i < LAYER_COUNT; i++) {
    const slot = slots[i]!;
    const layerSpec =
      i < activeLayerCount ? pack.meshes[i]! : createEmptyMeshLayer(i);
    if (activeBodySlotIdx < 0 && layerSpec.vertexCount > 0 && layerSpec.desc.deformMode === DEFORM_BODY_TORSO) {
      activeBodySlotIdx = i;
    }
    buildSlotGeometry(slot, layerSpec);
    slot.texHandle = -1;
    slot.altTexHandles[0] = -1;
    slot.altTexHandles[1] = -1;
    slot.altTexHandles[2] = -1;
    slot.altTexHandles[3] = -1;
    slot.cleared = false;
    if (layerSpec.vertexCount === 0 && slot.nodeId > 0 && ui && typeof ui.setMesh === "function") {
      ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
      slot.cleared = true;
    }
  }

  texEyesBlink = -1;
  texturesBound = false;
  rig.lastBlushOpacity = -1;
  invalidateThrottleCaches();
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
  invalidateThrottleCaches();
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
  invalidateThrottleCaches();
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
  invalidateThrottleCaches();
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
  motionScheduler.stop();
  texturesBound = false;
  nodesBound = false;
  lastSyncedMoodCode = 0;
  activePack = DEFAULT_MIKA_PACK;
  activeRig = DEFAULT_MIKA_PACK.rig;
  activeLayerCount = DEFAULT_MIKA_PACK.meshes.length;
  activeBodySlotIdx = 1;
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
    const spec = i < activeLayerCount ? activePack.meshes[i]! : createEmptyMeshLayer(i);
    buildSlotGeometry(slot, spec);
    slot.nodeId = 0;
    slot.texHandle = -1;
    slot.altTexHandles[0] = -1;
    slot.altTexHandles[1] = -1;
    slot.altTexHandles[2] = -1;
    slot.altTexHandles[3] = -1;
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
  envTouchX = localX;
  envTouchY = localY;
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
  envTouchPrevX = localX;
  envTouchPrevY = localY;
  envTouchHoldSec = 0;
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
  envTouchTaps++;
  envTouchTapDecay = 1.6;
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
    texEyesBlink = -1;
    for (let i = 0; i < activeLayerCount; i++) {
      const slot = slots[i]!;
      if (slot.spec.vertexCount === 0) {
        slot.texHandle = -1;
        continue;
      }
      expectedCount++;
      const texSlot = slot.spec.texSlot < L2D_MAX_TEX_SLOTS ? slot.spec.texSlot : i;
      const fallback = activePack.textureNames[texSlot] || slot.spec.texture;
      const h = resolvePackTextureSlot(texSlot, fallback);
      if (h >= 0) {
        slot.texHandle = h;
        boundCount++;
      }
      const alt = slot.spec.desc.altTex;
      for (let a = 0; a < 4; a++) {
        const aSlot = alt[a]!;
        if (aSlot < L2D_MAX_TEX_SLOTS) {
          slot.altTexHandles[a] = resolvePackTextureSlot(
            aSlot,
            activePack.textureNames[aSlot] || "",
          );
        } else {
          slot.altTexHandles[a] = -1;
        }
      }
      if ((slot.spec.desc.flags & LAYER_FLAG_WINK_OVERLAY) !== 0 && slot.altTexHandles[1] >= 0) {
        texEyesBlink = slot.altTexHandles[1];
      }
    }
    if (texEyesBlink < 0) {
      texEyesBlink = resolvePackTextureSlot(
        TEX_SLOT_EYES_BLINK,
        activePack.textureNames[TEX_SLOT_EYES_BLINK] || "",
      );
    }
    if (boundCount >= expectedCount) {
      texturesBound = true;
    }
  }
  if (!nodesBound) {
    let found = 0;
    for (let i = 0; i < activeLayerCount; i++) {
      if (slots[i]!.nodeId > 0) found++;
    }
    if (found >= activeLayerCount) {
      nodesBound = true;
    }
  }
}

/**
 * Directly bind pure PocketJS `ui.createNode(NODE_TYPE.view)` node IDs to the
 * dynamic Live2D mesh layers (up to 16) + 1 companion `eyeBlink` overlay node.
 */
export function bindLive2DNodes(layerNodeIds: readonly number[], blinkNodeId = 0): void {
  let bound = 0;
  for (let i = 0; i < LAYER_COUNT; i++) {
    const id = i < layerNodeIds.length ? layerNodeIds[i]! | 0 : 0;
    slots[i]!.nodeId = id;
    slots[i]!.cleared = false;
    if (id > 0) bound++;
  }
  eyeBlinkNodeId = blinkNodeId | 0;
  eyeBlinkCleared = true;
  nodesBound = bound >= activeLayerCount;
  invalidateThrottleCaches();
}

// ---------------------------------------------------------------------------
// Modern TS Motion Scheduler & Full Device Environment (`@pocket-chara/motion`)
// ---------------------------------------------------------------------------

const motionScheduler = new MotionScheduler();
for (let i = 0; i < BUILTIN_MOTIONS.length; i++) {
  motionScheduler.register(BUILTIN_MOTIONS[i]!);
}
installGlobalMotionRegistry(motionScheduler);

let envDeviceKind: "stopwatch" | "tab5" = "stopwatch";
let envSceneId = "tech";
let envButtonsMask = 0;
let envPrevButtonsMask = 0;
let envTouchX = 0;
let envTouchY = 0;
let envTouchPrevX = 0;
let envTouchPrevY = 0;
let envTouchVx = 0;
let envTouchVy = 0;
let envTouchHoldSec = 0;
let envTouchTaps = 0;
let envTouchTapDecay = 0;
let envParticleCb: ((kind: ParticleKind, count: number) => void) | null = null;
let envSceneCb: ((sceneId: string) => void) | null = null;

export function setLive2DDeviceMeta(
  kind: "stopwatch" | "tab5",
  sceneId: string,
  callbacks?: {
    onParticle?: (kind: ParticleKind, count: number) => void;
    onSetScene?: (sceneId: string) => void;
  },
): void {
  envDeviceKind = kind;
  envSceneId = sceneId;
  if (callbacks?.onParticle) envParticleCb = callbacks.onParticle;
  if (callbacks?.onSetScene) envSceneCb = callbacks.onSetScene;
}

export function setLive2DButtonState(buttonsMask: number): void {
  envButtonsMask = buttonsMask | 0;
}

export function registerLive2DMotion(def: MotionDefinition): void {
  motionScheduler.register(def);
}

export function listLive2DMotions(): readonly MotionDefinition[] {
  return motionScheduler.list();
}

export function triggerLive2DMotionById(id: string, payload = 1): boolean {
  if (id === "peek") {
    triggerLive2DPeek();
    return true;
  }
  if (id === "fall" || id === "shake-fall-pout") {
    triggerLive2DFall(payload < 0 ? -1 : 1);
    return true;
  }
  return motionScheduler.triggerById(id, buildDeviceEnv(), motionFxHost, payload);
}

const motionFxHost = {
  haptic(ms: number, strength = 55) {
    hwVibrate(ms, strength);
  },
  tone(hz: number, sec = 0.025) {
    hwTone(hz, sec);
  },
  particle(kind: ParticleKind, count = 2) {
    if (envParticleCb) envParticleCb(kind, count);
  },
  setScene(sceneId: string) {
    envSceneId = sceneId;
    if (envSceneCb) envSceneCb(sceneId);
  },
};

function classifyOrientation(ax: number, ay: number, az: number): DeviceOrientation {
  const absX = ax < 0 ? -ax : ax;
  const absY = ay < 0 ? -ay : ay;
  const absZ = az < 0 ? -az : az;
  if (absZ >= absX && absZ >= absY) {
    return az >= 0 ? "face_up" : "face_down";
  }
  if (absX > absY) {
    return ax >= 0 ? "right" : "left";
  }
  return ay <= 0 ? "upright" : "upside_down";
}

function classifyTouchZone(down: boolean, localX: number, localY: number): TouchZone {
  if (!down) return "none";
  const S = rig.stagePx > 0 ? rig.stagePx : 376;
  const nx = localX / S;
  const ny = localY / S;
  if (nx < 0.08 || nx > 0.92 || ny < 0.06 || ny > 0.95) return "edge";
  if (ny < activeRig.eyeCenterY - 0.05) return "head";
  if (ny > activeRig.neckY + 0.04) return "body";
  const dx = nx - activeRig.headCx;
  if (ny >= activeRig.eyeCenterY && ny <= activeRig.mouthCenterY + 0.08) {
    if (dx < -0.08) return "cheek_l";
    if (dx > 0.08) return "cheek_r";
  }
  return "face";
}

function classifyDayPeriod(hour: number): DayPeriod {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 22) return "evening";
  return "night";
}

// Pre-allocated mutable DeviceEnv singleton (ZERO per-frame object allocations on QuickJS-Oxide!)
const cachedDeviceEnv = {
  imu: {
    ready: false,
    ax: 0,
    ay: -1,
    az: 0,
    gx: 0,
    gy: 0,
    gz: 0,
    tiltX: 0,
    tiltY: 0,
    shakeEnergy: 0,
    accelMag: 1,
    freefall: false,
    orientation: "upright" as DeviceOrientation,
  },
  touch: {
    down: false,
    x: 0,
    y: 0,
    normX: 0,
    normY: 0,
    vx: 0,
    vy: 0,
    holdSec: 0,
    taps: 0,
    zone: "none" as TouchZone,
  },
  buttons: {
    mask: 0,
    a: false,
    b: false,
    chord: false,
    justA: false,
    justB: false,
    justChord: false,
  },
  power: {
    batteryPct: 100,
    charging: false,
    lowBattery: false,
  },
  time: {
    hour: 10,
    minute: 30,
    second: 0,
    elapsedSec: 0,
    period: "day" as DayPeriod,
  },
  audio: {
    peakHz: 0,
    voiceLevel: 0,
    bands: [] as readonly number[],
  },
  face: {
    ready: false,
    detected: false,
    x: 0,
    y: 0,
    size: 0,
  },
  device: {
    kind: "stopwatch" as "stopwatch" | "tab5",
    stagePx: 376,
    characterId: "mika",
    sceneId: "tech",
  },
};

function buildDeviceEnv(): DeviceEnv {
  const ax = hwAccelX();
  const ay = hwAccelY();
  const az = hwAccelZ();
  const accelMag = Math.sqrt(ax * ax + ay * ay + az * az);
  const edge = (envButtonsMask & ~envPrevButtonsMask) >>> 0;
  const bat = hwBatteryPct();
  const chg = hwCharging();
  const hr = hwHour();
  const hasImu = hwHasImu();

  const imu = cachedDeviceEnv.imu;
  imu.ready = hasImu;
  imu.ax = ax;
  imu.ay = ay;
  imu.az = az;
  imu.gx = hwGyroX();
  imu.gy = hwGyroY();
  imu.gz = hwGyroZ();
  imu.tiltX = rig.imuSmoothX;
  imu.tiltY = rig.imuSmoothY;
  imu.shakeEnergy = rig.imuShakeEnergy;
  imu.accelMag = accelMag;
  imu.freefall = hasImu && accelMag < 0.35;
  imu.orientation = classifyOrientation(ax, ay, az);

  const touch = cachedDeviceEnv.touch;
  touch.down = rig.touchActive;
  touch.x = envTouchX;
  touch.y = envTouchY;
  touch.normX = rig.touchNormX;
  touch.normY = rig.touchNormY;
  touch.vx = envTouchVx;
  touch.vy = envTouchVy;
  touch.holdSec = envTouchHoldSec;
  touch.taps = envTouchTaps;
  touch.zone = classifyTouchZone(rig.touchActive, envTouchX, envTouchY);

  const btn = cachedDeviceEnv.buttons;
  btn.mask = envButtonsMask;
  btn.a = (envButtonsMask & 0x0100) !== 0;
  btn.b = (envButtonsMask & 0x0200) !== 0;
  btn.chord = (envButtonsMask & 0x0001) !== 0;
  btn.justA = (edge & 0x0100) !== 0;
  btn.justB = (edge & 0x0200) !== 0;
  btn.justChord = (edge & 0x0001) !== 0;

  const pwr = cachedDeviceEnv.power;
  pwr.batteryPct = bat;
  pwr.charging = chg;
  pwr.lowBattery = bat <= 15 && !chg;

  const tm = cachedDeviceEnv.time;
  tm.hour = hr;
  tm.minute = hwMinute();
  tm.second = hwSecond();
  tm.elapsedSec = rig.time;
  tm.period = classifyDayPeriod(hr);

  const aud = cachedDeviceEnv.audio;
  aud.peakHz = hwPeakHz();
  aud.voiceLevel = hwVoiceLevel();
  aud.bands = hwSpectrum();

  const fc = cachedDeviceEnv.face;
  fc.ready = hwFaceReady();
  fc.detected = hwFaceDetected();
  fc.x = hwFaceX();
  fc.y = hwFaceY();
  fc.size = hwFaceSize();

  const dev = cachedDeviceEnv.device;
  dev.kind = envDeviceKind;
  dev.stagePx = rig.stagePx;
  dev.characterId = activePack.id;
  dev.sceneId = envSceneId;

  return cachedDeviceEnv;
}

export function getLive2DDeviceEnv(): DeviceEnv {
  return buildDeviceEnv();
}

// Pre-allocated frame scratch struct shared across split mesh helpers so
// `submitMeshes` stays well under QuickJS-Oxide's 255-register spill threshold
// (ZERO `NewSpill` heap allocations per frame!).
const meshFrame = {
  S: 376,
  ax: 0,
  dropY: 0,
  fallX: 0,
  fallRoll: 0,
  pout: 0,
  hasStageTumble: false,
  cosFR: 1,
  sinFR: 0,
  totalHairCosZ: 1,
  totalHairSinZ: 0,
  maxHairY: 376,
  headCx: 0.5,
  eyeCenterY: 0.48,
  irisCenterY: 0.48,
  mouthCenterY: 0.62,
  eyeSpanX: 1,
  eyeSpanY: 1,
  accStyle: 0,
  accSplitL: 0.35,
  accSplitR: 0.65,
  accEarSeamY: 0.35,
  accAhogeSeamY: 0.15,
  baz: 0,
  bodyShiftX: 0,
  bodyYShift: 0,
  dzUnitX: 0,
  dzUnitY: 0,
  jacXx: 1,
  jacYx: 0,
  jacXy: 0,
  jacYy: 1,
  eyeBX: 0,
  eyeBY: 0,
  leftEO: 1,
  rightEO: 1,
  eyeSm: 0,
  mouthOpen: 0,
  mouthF: 0,
  earFoldC: 0,
  ahogeVal: 0,
  absAhogeVal: 0,
  mouthScaleY: 1,
  bangsSway: 1,
  hB0: 0,
  hB1: 0,
  hB2: 0,
  hB2Spread: 0,
  hL0: 0,
  hL1: 0,
  hL2: 0,
  hR0: 0,
  hR1: 0,
  hR2: 0,
  bangsPx: 0,
  isHappy: false,
  bothClosed: false,
  leftClosedWink: false,
  singleEyeWink: false,
  eyesStaticOpen: true,
  layerOffX: 0,
  layerOffY: 0,
};

function checkStepThrottleSkip(slot: MeshBufferSlot, pf: Float32Array, tex: number): boolean {
  const prev = slot.throttlePrevQ;
  const q0 = Math.round(pf[0]! * 2.0);
  const q1 = Math.round(pf[1]! * 2.0);
  const q2 = Math.round(pf[8]! * 2.0);
  const q3 = Math.round(pf[9]! * 2.0);
  const q4 = Math.round(pf[16]! * 2.0);
  const q5 = Math.round(pf[17]! * 2.0);
  const q6 = Math.round(pf[20]! * 2.0);
  const q7 = Math.round(pf[21]! * 2.0);
  const q8 = Math.round(pf[22]! * 2.0);
  const q9 = Math.round(pf[24]! * 2.0);
  const q10 = Math.round(pf[26]! * 2.0);
  if (
    slot.throttleValid &&
    !slot.cleared &&
    q0 === prev[0] &&
    q1 === prev[1] &&
    q2 === prev[2] &&
    q3 === prev[3] &&
    q4 === prev[4] &&
    q5 === prev[5] &&
    q6 === prev[6] &&
    q7 === prev[7] &&
    q8 === prev[8] &&
    q9 === prev[9] &&
    q10 === prev[10] &&
    tex === prev[11]
  ) {
    return true;
  }
  slot.throttleValid = true;
  prev[0] = q0;
  prev[1] = q1;
  prev[2] = q2;
  prev[3] = q3;
  prev[4] = q4;
  prev[5] = q5;
  prev[6] = q6;
  prev[7] = q7;
  prev[8] = q8;
  prev[9] = q9;
  prev[10] = q10;
  prev[11] = tex;
  return false;
}

function submitBodyLayer(ui: HostUiApi, slot: MeshBufferSlot, tex: number): void {
  const mf = meshFrame;
  const S = mf.S;
  const d = slot.spec.desc;
  const pivotY = d.rootY > 0.25 && d.rootY <= 1.25 ? d.rootY : 1.0;
  const breathExpand = rig.breath * 0.020;
  const qx = Math.round(mf.bodyShiftX * S * 0.55);
  const qy = Math.round(mf.bodyYShift * S * 0.55);
  const qz = Math.round(mf.baz * 80);
  const qb = Math.round(breathExpand * 70);
  const qDrop = Math.round(mf.dropY * S * 1.5);
  const qFallX = Math.round(mf.fallX * S * 1.5);
  const qFallR = Math.round(mf.fallRoll * 180);
  if (
    (d.flags & LAYER_FLAG_STEP_THROTTLE) !== 0 &&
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
    return;
  }
  rig.bodyCacheValid = true;
  rig.bodyQx = qx;
  rig.bodyQy = qy;
  rig.bodyQz = qz;
  rig.bodyQb = qb;
  rig.bodyQDrop = qDrop;
  rig.bodyQFallX = qFallX;
  rig.bodyQFallR = qFallR;

  const sBodyShiftX = qx / (S * 0.55);
  const sBodyYShift = qy / (S * 0.55);
  const sBaz = qz / 80;
  const sCosBZ = Math.cos(sBaz);
  const sSinBZ = Math.sin(sBaz);
  const sBreath = qb / 70;
  const headCx = mf.headCx;
  const hasStageTumble = mf.hasStageTumble;
  const cosFR = mf.cosFR;
  const sinFR = mf.sinFR;
  const fallX = mf.fallX;
  const dropY = mf.dropY;
  const vc = slot.spec.vertexCount;
  const rv = slot.rv;
  const f32 = slot.f32;

  for (let i = 0; i < vc; i++) {
    const i6 = i * 6;
    const rx = rv[i6]!;
    const ry = rv[i6 + 1]!;
    const anchor = 1.0 - rv[i6 + 5]!;
    const bx = (rx - headCx) * (1.0 + sBreath * anchor);
    const by = ry - pivotY;
    const rotX = bx * sCosBZ - by * sSinBZ;
    const rotY = (bx * sSinBZ + by * sCosBZ - by) * anchor;
    let nx = headCx + rotX + sBodyShiftX * anchor;
    let ny =
      !hasStageTumble && pivotY >= 0.99 && anchor <= 0.01
        ? pivotY
        : ry + rotY + sBodyYShift * anchor;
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
  ui.setMesh!(slot.nodeId, tex, slot.bytes);
  slot.cleared = false;
}

function submitCageLayer(ui: HostUiApi, slot: MeshBufferSlot, tex: number): void {
  const mf = meshFrame;
  const d = slot.spec.desc;
  const mode = d.deformMode;
  const pf = cageParamsF32;
  const baseOffX = d.crownDz * mf.dzUnitX;
  const baseOffY = d.crownDz * mf.dzUnitY;
  pf[18] = baseOffX;
  pf[19] = baseOffY;
  const kCount = slot.cageBasisCount;

  if (mode === DEFORM_RIGID) {
    if (d.param2 > 1e-5) {
      const dx = rig.bangs * d.param2;
      pf[18] = baseOffX + dx * mf.jacXx;
      pf[19] = baseOffY + dx * mf.jacYx;
    } else if (d.param2 < -1e-5) {
      const dy = rig.bounceY * -d.param2;
      pf[18] = baseOffX + dy * mf.jacXy;
      pf[19] = baseOffY + dy * mf.jacYy;
    }
    if (kCount === 1) {
      const dzDelta = d.tipDz - d.crownDz;
      pf[20] = dzDelta * mf.dzUnitX;
      pf[21] = dzDelta * mf.dzUnitY;
      pf[22] = mf.maxHairY;
    } else {
      pf[20] = mf.maxHairY;
    }
  } else if (mode === DEFORM_PENDULUM_CHAIN) {
    const rawLenScale = Math.max(
      0.28,
      Math.min(1.35, 1.0 - (1.0 - Math.abs(mf.totalHairCosZ)) * 0.25),
    );
    const swayMult = d.param0;
    const dzDelta = d.tipDz - d.crownDz;
    if (d.springGroup === SPRING_BANGS) {
      const bScaled = rig.bangs * (0.026 * mf.S * swayMult) * rawLenScale;
      pf[20] = dzDelta * mf.dzUnitX;
      pf[21] = dzDelta * mf.dzUnitY;
      pf[22] = bScaled * mf.totalHairCosZ;
      pf[23] = bScaled * mf.totalHairSinZ;
      pf[24] = mf.maxHairY;
    } else if (d.param2 < 0) {
      const s0 = rig.hairB0 * (0.020 * mf.S * swayMult) * rawLenScale;
      const s1 = rig.hairB1 * (0.036 * mf.S * swayMult) * rawLenScale;
      const s2 = rig.hairB2 * (0.044 * mf.S * swayMult) * rawLenScale;
      const sSpread = (rig.hairB2 < 0 ? -rig.hairB2 : rig.hairB2) * (0.028 * mf.S * swayMult) * rawLenScale;
      pf[20] = dzDelta * mf.dzUnitX + s0 * mf.totalHairCosZ;
      pf[21] = dzDelta * mf.dzUnitY + s0 * mf.totalHairSinZ;
      pf[22] = s1 * mf.totalHairCosZ;
      pf[23] = s1 * mf.totalHairSinZ;
      pf[24] = s2 * mf.totalHairCosZ;
      pf[25] = s2 * mf.totalHairSinZ;
      pf[26] = sSpread * mf.totalHairCosZ;
      pf[27] = sSpread * mf.totalHairSinZ;
      pf[28] = mf.maxHairY;
    } else {
      const isLeft = d.springGroup === SPRING_LEFT;
      const isBack = d.springGroup === SPRING_BACK;
      const h0 = isBack ? rig.hairB0 : isLeft ? rig.hairL0 : rig.hairR0;
      const h1 = isBack ? rig.hairB1 : isLeft ? rig.hairL1 : rig.hairR1;
      const h2 = isBack ? rig.hairB2 : isLeft ? rig.hairL2 : rig.hairR2;
      const s0 = h0 * (0.018 * mf.S * swayMult) * rawLenScale;
      const s1 = h1 * (0.032 * mf.S * swayMult) * rawLenScale;
      const s2 = h2 * (0.040 * mf.S * swayMult) * rawLenScale;
      const fDir = d.param1;
      const lockYawSign = fDir < 0 ? -mf.ax : fDir > 0 ? mf.ax : 0;
      const foreshortenPx =
        fDir !== 0
          ? (lockYawSign < 0 ? lockYawSign * 0.011 : lockYawSign * 0.006) * mf.S
          : 0;
      pf[20] = dzDelta * mf.dzUnitX;
      pf[21] = dzDelta * mf.dzUnitY;
      pf[22] = s0 * mf.totalHairCosZ;
      pf[23] = s0 * mf.totalHairSinZ;
      pf[24] = s1 * mf.totalHairCosZ;
      pf[25] = s1 * mf.totalHairSinZ;
      pf[26] = s2 * mf.totalHairCosZ;
      pf[27] = s2 * mf.totalHairSinZ;
      pf[28] = foreshortenPx * mf.totalHairCosZ;
      pf[29] = foreshortenPx * mf.totalHairSinZ;
      pf[30] = mf.maxHairY;
    }
    if ((d.flags & LAYER_FLAG_STEP_THROTTLE) !== 0 && !mf.hasStageTumble) {
      if (checkStepThrottleSkip(slot, pf, tex)) return;
    } else {
      slot.throttleValid = false;
    }
  } else if (mode === DEFORM_CHEEK_PUFF) {
    if (mf.pout > 0.03) {
      const puffScale = mf.pout * 0.020;
      pf[20] = puffScale * mf.jacXx;
      pf[21] = puffScale * mf.jacYx;
      pf[22] = puffScale * mf.jacXy;
      pf[23] = puffScale * mf.jacYy;
    } else {
      pf[20] = 0;
      pf[21] = 0;
      pf[22] = 0;
      pf[23] = 0;
    }
    pf[24] = mf.maxHairY;
  } else if (mode === DEFORM_EYE_LASH) {
    pf[20] = mf.maxHairY;
  } else if (mode === DEFORM_EYE_SCLERA) {
    if (mf.eyesStaticOpen) {
      pf[20] = 0;
      pf[21] = 0;
      pf[22] = 0;
      pf[23] = 0;
    } else {
      const lOpen = mf.leftEO <= 0.16 ? 0.0 : mf.leftEO > 1.14 ? 1.14 : (mf.leftEO - 0.16) * 1.1904761904761905;
      const rOpen = mf.rightEO <= 0.16 ? 0.0 : mf.rightEO > 1.14 ? 1.14 : (mf.rightEO - 0.16) * 1.1904761904761905;
      const lC = 1.0 - lOpen;
      const rC = 1.0 - rOpen;
      pf[20] = lC * mf.jacXy;
      pf[21] = lC * mf.jacYy;
      pf[22] = rC * mf.jacXy;
      pf[23] = rC * mf.jacYy;
    }
    pf[24] = mf.maxHairY;
  } else if (mode === DEFORM_EYE_IRIS) {
    const spanX = d.param0 > 0.05 ? d.param0 : mf.eyeSpanX;
    const spanY = d.param1 > 0.05 ? d.param1 : mf.eyeSpanY;
    const invMaxGazeDx = 1.0 / (0.015 * spanX + 1e-5);
    const invMaxGazeDy = 1.0 / (0.012 * spanY + 1e-5);
    const lOpen = mf.leftEO <= 0.16 ? 0.0 : mf.leftEO > 1.12 ? 1.12 : (mf.leftEO - 0.16) * 1.1904761904761905;
    const rOpen = mf.rightEO <= 0.16 ? 0.0 : mf.rightEO > 1.12 ? 1.12 : (mf.rightEO - 0.16) * 1.1904761904761905;
    const baseEy = mf.eyeBY * spanY * (mf.eyeBY < 0 ? 0.005 : 0.012);
    const baseEyn = baseEy * invMaxGazeDy;
    const baseEyn2 = baseEyn * baseEyn;

    let lDx = mf.eyeBX * spanX * (mf.eyeBX < 0 ? 0.015 : 0.011);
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

    let rDx = mf.eyeBX * spanX * (mf.eyeBX < 0 ? 0.011 : 0.015);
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

    pf[20] = lDx * mf.jacXx + lDyShift * mf.jacXy;
    pf[21] = lDx * mf.jacYx + lDyShift * mf.jacYy;
    pf[22] = rDx * mf.jacXx + rDyShift * mf.jacXy;
    pf[23] = rDx * mf.jacYx + rDyShift * mf.jacYy;
    pf[24] = lOneMinus * mf.jacXy;
    pf[25] = lOneMinus * mf.jacYy;
    pf[26] = rOneMinus * mf.jacXy;
    pf[27] = rOneMinus * mf.jacYy;
    pf[28] = mf.maxHairY;
  } else if (mode === DEFORM_MOUTH) {
    const mouthScaleXMinus1 = -(mf.mouthScaleY - 1.0) * 0.26 + mf.mouthF * 0.06;
    const mouthScaleYMinus1 = mf.mouthScaleY - 1.0;
    const mouthCornerCoeff = mf.mouthF * (d.param0 > 0 ? d.param0 : 0.013);
    pf[20] = mouthScaleXMinus1 * mf.jacXx;
    pf[21] = mouthScaleXMinus1 * mf.jacYx;
    pf[22] = mouthScaleYMinus1 * mf.jacXy;
    pf[23] = mouthScaleYMinus1 * mf.jacYy;
    pf[24] = mouthCornerCoeff * mf.jacXy;
    pf[25] = mouthCornerCoeff * mf.jacYy;
    pf[26] = mf.maxHairY;
  } else if (mode === DEFORM_BEND_TIP) {
    if (kCount === 1) {
      let bX = 0;
      let bY = 0;
      if (d.springGroup === BEND_AHOGE) {
        bX = mf.ahogeVal * d.param0;
        bY = mf.absAhogeVal * d.param1;
      } else {
        bX = mf.earFoldC * d.param0;
        bY = mf.earFoldC * d.param1;
      }
      pf[20] = bX * mf.jacXx + bY * mf.jacXy;
      pf[21] = bX * mf.jacYx + bY * mf.jacYy;
      pf[22] = mf.maxHairY;
    } else {
      // Legacy v1 single-mesh cat-ears + ahoge
      const eX = mf.earFoldC * 0.028;
      const eY = mf.earFoldC * 0.036;
      pf[20] = -eX * mf.jacXx + eY * mf.jacXy;
      pf[21] = -eX * mf.jacYx + eY * mf.jacYy;
      pf[22] = eX * mf.jacXx + eY * mf.jacXy;
      pf[23] = eX * mf.jacYx + eY * mf.jacYy;
      if (d.springGroup === BEND_LEGACY_CAT_EARS_AHOGE) {
        const aX = mf.ahogeVal * 0.045;
        const aY = -mf.absAhogeVal * 0.008;
        pf[24] = aX * mf.jacXx + aY * mf.jacXy;
        pf[25] = aX * mf.jacYx + aY * mf.jacYy;
      } else {
        pf[24] = 0;
        pf[25] = 0;
      }
      pf[26] = mf.maxHairY;
    }
  }

  ui.setMeshCage!(slot.nodeId, tex, slot.cageSpecBytes, cageParamsSlices[kCount]!);
  slot.cleared = false;
  if (d.opacityParam === OPACITY_BLUSH && typeof ui.setProp === "function") {
    const q = Math.round(clamp(rig.blush, 0, 1) * 20) / 20;
    if (q !== slot.lastOpacity) {
      slot.lastOpacity = q;
      ui.setProp(slot.nodeId, PROP_OPACITY, q);
    }
  }
}

function submitJsPendulumFallback(slot: MeshBufferSlot): void {
  const mf = meshFrame;
  const d = slot.spec.desc;
  const S = mf.S;
  const ax = mf.ax;
  const totalHairCosZ = mf.totalHairCosZ;
  const totalHairSinZ = mf.totalHairSinZ;
  const maxHairY = mf.maxHairY;
  const dzUnitX = mf.dzUnitX;
  const dzUnitY = mf.dzUnitY;
  const baseOffX = d.crownDz * dzUnitX;
  const baseOffY = d.crownDz * dzUnitY;
  const wgX = warpGridX;
  const wgY = warpGridY;
  const vc = slot.spec.vertexCount;
  const rv = slot.rv;
  const f32 = slot.f32;
  const cIdx = slot.cellIdx;
  const cW = slot.cellW;

  const refLen = Math.max(0.15, Math.abs(d.param2) > 0.05 ? Math.abs(d.param2) : 0.60);
  const rawLenScale = slot.hairLen / refLen;
  const lenScale = rawLenScale < 0.28 ? 0.28 : rawLenScale > 1.35 ? 1.35 : rawLenScale;
  const invTwoL = 1.0 / (2.0 * slot.hairLen * S + 12.0);
  const rootGy = d.rootY > 0.0 && d.rootY < 0.85 ? d.rootY : 0.14;
  const invRootSpan = 1.0 / Math.max(0.05, 1.0 - rootGy);
  const dzDeltaX = (d.tipDz - d.crownDz) * dzUnitX;
  const dzDeltaY = (d.tipDz - d.crownDz) * dzUnitY;
  const swayMult = d.param0;

  if (d.springGroup === SPRING_BANGS) {
    const bScaled = rig.bangs * (0.026 * S * swayMult) * lenScale;
    for (let i = 0; i < vc; i++) {
      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const gy = rv[i * 6 + 5]!;
      const px =
        wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + baseOffX + dzDeltaX * gy;
      const py =
        wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + baseOffY + dzDeltaY * gy;
      const base = 2 + wb;
      if (gy <= rootGy) {
        f32[base] = px;
        f32[base + 1] = py;
      } else {
        const t = (gy - rootGy) * invRootSpan;
        const localDx = bScaled * t * t;
        let localDy = -(localDx * localDx) * invTwoL;
        const maxLift = (localDx < 0 ? -localDx : localDx) * 0.22;
        if (localDy < -maxLift) localDy = -maxLift;
        f32[base] = px + localDx * totalHairCosZ - localDy * totalHairSinZ;
        const fy = py + localDx * totalHairSinZ + localDy * totalHairCosZ;
        f32[base + 1] = fy > maxHairY ? maxHairY : fy;
      }
    }
  } else if (d.param2 < 0) {
    const s0 = rig.hairB0 * (0.020 * S * swayMult) * lenScale;
    const s1 = rig.hairB1 * (0.036 * S * swayMult) * lenScale;
    const s2 = rig.hairB2 * (0.044 * S * swayMult) * lenScale;
    const sSpread = (rig.hairB2 < 0 ? -rig.hairB2 : rig.hairB2) * (0.028 * S * swayMult) * lenScale;
    for (let i = 0; i < vc; i++) {
      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const i6 = i * 6;
      const gy = rv[i6 + 5]!;
      const base = 2 + wb;
      const bx = wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + baseOffX;
      const by = wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + baseOffY;
      if (gy <= rootGy) {
        f32[base] = bx;
        f32[base + 1] = by;
      } else {
        const t = (gy - rootGy) * invRootSpan;
        const t2 = t * t;
        const px = bx + dzDeltaX * t;
        const py = by + dzDeltaY * t;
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
    const isLeft = d.springGroup === SPRING_LEFT;
    const isBack = d.springGroup === SPRING_BACK;
    const h0 = isBack ? rig.hairB0 : isLeft ? rig.hairL0 : rig.hairR0;
    const h1 = isBack ? rig.hairB1 : isLeft ? rig.hairL1 : rig.hairR1;
    const h2 = isBack ? rig.hairB2 : isLeft ? rig.hairL2 : rig.hairR2;
    const s0 = h0 * (0.018 * S * swayMult) * lenScale;
    const s1 = h1 * (0.032 * S * swayMult) * lenScale;
    const s2 = h2 * (0.040 * S * swayMult) * lenScale;
    const fDir = d.param1;
    const lockYawSign = fDir < 0 ? -ax : fDir > 0 ? ax : 0;
    const foreshortenPx =
      fDir !== 0 ? (lockYawSign < 0 ? lockYawSign * 0.011 : lockYawSign * 0.006) * S : 0;
    for (let i = 0; i < vc; i++) {
      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const i6 = i * 6;
      const gx = rv[i6 + 4]!;
      const gy = rv[i6 + 5]!;
      const px =
        wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + baseOffX + dzDeltaX * gy;
      const py =
        wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + baseOffY + dzDeltaY * gy;
      const base = 2 + wb;
      if (gy <= rootGy) {
        f32[base] = px;
        f32[base + 1] = py;
      } else {
        const t = (gy - rootGy) * invRootSpan;
        const t2 = t * t;
        const outerEdge = fDir < 0 ? 1.0 - gx : gx;
        const localDx = s0 * t + s1 * t2 + s2 * t2 * t + fDir * outerEdge * foreshortenPx * t;
        let localDy = -(localDx * localDx) * invTwoL;
        const maxLift = (localDx < 0 ? -localDx : localDx) * 0.22;
        if (localDy < -maxLift) localDy = -maxLift;
        f32[base] = px + localDx * totalHairCosZ - localDy * totalHairSinZ;
        const fy = py + localDx * totalHairSinZ + localDy * totalHairCosZ;
        f32[base + 1] = fy > maxHairY ? maxHairY : fy;
      }
    }
  }
}

function submitJsFallbackLayer(
  ui: HostUiApi,
  slot: MeshBufferSlot,
  tex: number,
): void {
  const mf = meshFrame;
  const d = slot.spec.desc;
  const mode = d.deformMode;
  const pout = mf.pout;
  const eyeCenterY = d.rootY > 0.05 ? d.rootY : mf.eyeCenterY;
  const irisCenterY = d.rootY > 0.05 ? d.rootY : mf.irisCenterY;
  const mouthCenterY = d.rootY > 0.05 ? d.rootY : mf.mouthCenterY;
  const eyeSpanX = d.param0 > 0.05 ? d.param0 : mf.eyeSpanX;
  const eyeSpanY = d.param1 > 0.05 ? d.param1 : mf.eyeSpanY;
  const accSplitL = mf.accSplitL;
  const accSplitR = mf.accSplitR;
  const dzUnitX = mf.dzUnitX;
  const dzUnitY = mf.dzUnitY;
  const jacXx = mf.jacXx;
  const jacYx = mf.jacYx;
  const jacXy = mf.jacXy;
  const jacYy = mf.jacYy;
  const eyeBX = mf.eyeBX;
  const eyeBY = mf.eyeBY;
  const leftEO = mf.leftEO;
  const rightEO = mf.rightEO;
  const eyeSm = mf.eyeSm;
  const mouthF = mf.mouthF;
  const earFoldC = mf.earFoldC;
  const ahogeVal = mf.ahogeVal;
  const absAhogeVal = mf.absAhogeVal;
  const mouthScaleY = mf.mouthScaleY;
  const isHappy = mf.isHappy;
  const bothClosed = mf.bothClosed;
  const leftClosedWink = mf.leftClosedWink;
  const singleEyeWink = mf.singleEyeWink;
  const eyesStaticOpen = mf.eyesStaticOpen;
  const baseOffX = d.crownDz * dzUnitX;
  const baseOffY = d.crownDz * dzUnitY;
  const wgX = warpGridX;
  const wgY = warpGridY;
  const spec = slot.spec;
  const vc = spec.vertexCount;
  const rv = slot.rv;
  const f32 = slot.f32;
  const cIdx = slot.cellIdx;
  const cW = slot.cellW;

  if (
    mode === DEFORM_RIGID ||
    (mode === DEFORM_CHEEK_PUFF && pout <= 0.03) ||
    ((mode === DEFORM_EYE_SCLERA ||
      (mode === DEFORM_EYE_LASH && !singleEyeWink && eyeLashActiveMode === 0)) &&
      eyesStaticOpen)
  ) {
    let offX = baseOffX;
    let offY = baseOffY;
    if (mode === DEFORM_RIGID) {
      if (d.param2 > 1e-5) {
        const dx = rig.bangs * d.param2;
        offX += dx * jacXx;
        offY += dx * jacYx;
      } else if (d.param2 < -1e-5) {
        const dy = rig.bounceY * -d.param2;
        offX += dy * jacXy;
        offY += dy * jacYy;
      }
    }
    const dzDeltaX = (d.tipDz - d.crownDz) * dzUnitX;
    const dzDeltaY = (d.tipDz - d.crownDz) * dzUnitY;
    const hasGrad = Math.abs(d.tipDz - d.crownDz) > 1e-4;
    for (let i = 0; i < vc; i++) {
      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const w00 = cW[wb]!;
      const w10 = cW[wb + 1]!;
      const w01 = cW[wb + 2]!;
      const w11 = cW[wb + 3]!;
      const gy = hasGrad ? rv[i * 6 + 5]! : 0;
      const base = 2 + wb;
      f32[base] =
        wgX[c00]! * w00 +
        wgX[c00 + 1]! * w10 +
        wgX[c01]! * w01 +
        wgX[c01 + 1]! * w11 +
        offX +
        dzDeltaX * gy;
      f32[base + 1] =
        wgY[c00]! * w00 +
        wgY[c00 + 1]! * w10 +
        wgY[c01]! * w01 +
        wgY[c01 + 1]! * w11 +
        offY +
        dzDeltaY * gy;
    }
  } else if (mode === DEFORM_CHEEK_PUFF) {
    const puffScale = pout * 0.020;
    const cheekYLo = d.param0 > 0.05 ? d.param0 : activeRig.eyeCenterY + 0.01;
    const cheekYHi = d.param1 > cheekYLo + 0.04 ? d.param1 : activeRig.mouthCenterY + 0.10;
    const invCheekYSpan = 1.0 / Math.max(0.06, cheekYHi - cheekYLo);
    const invCheekXSpan = 1.0 / Math.max(0.08, activeRig.headRx * 0.72);
    const headCx = activeRig.headCx;
    for (let i = 0; i < vc; i++) {
      const i6 = i * 6;
      const rx = rv[i6]!;
      const ry = rv[i6 + 1]!;
      let dx = 0.0;
      let dy = 0.0;
      if (ry > cheekYLo && ry < cheekYHi) {
        const dxC = rx - headCx;
        const absDx = dxC < 0 ? -dxC : dxC;
        if (absDx > 0.03) {
          const yNorm = clamp((ry - cheekYLo) * invCheekYSpan, 0, 1);
          const puffW = Math.sin(yNorm * Math.PI) * clamp((absDx - 0.03) * invCheekXSpan, 0, 1);
          dx = puffW * (dxC >= 0 ? 1.0 : -1.0) * puffScale;
          dy = puffW * 0.25 * puffScale;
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
  } else if (mode === DEFORM_PENDULUM_CHAIN) {
    submitJsPendulumFallback(slot);
  } else if (mode === DEFORM_EYE_IRIS) {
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
      const isLeft =
        d.springGroup === EYE_SIDE_LEFT
          ? true
          : d.springGroup === EYE_SIDE_RIGHT
            ? false
            : rv[i6 + 4]! < 0.5;
      const dx = isLeft ? lDx : rDx;
      const dy = (irisCenterY - rv[i6 + 1]!) * (isLeft ? lOneMinus : rOneMinus) + (isLeft ? lDyShift : rDyShift);
      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const base = 2 + wb;
      f32[base] =
        wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + dx * jacXx + dy * jacXy + baseOffX;
      f32[base + 1] =
        wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + dx * jacYx + dy * jacYy + baseOffY;
    }
  } else if (mode === DEFORM_MOUTH) {
    const mouthScaleXMinus1 = -(mouthScaleY - 1.0) * 0.26 + mouthF * 0.06;
    const mouthScaleYMinus1 = mouthScaleY - 1.0;
    const mouthCornerCoeff = mouthF * (d.param0 > 0 ? d.param0 : 0.013);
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
      const base = 2 + wb;
      f32[base] =
        wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + dx * jacXx + dy * jacXy + baseOffX;
      f32[base + 1] =
        wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + dx * jacYx + dy * jacYy + baseOffY;
    }
  } else {
    // DEFORM_EYE_SCLERA, DEFORM_EYE_LASH, DEFORM_BEND_TIP
    const seamY = d.rootY > 0.01 ? d.rootY : mf.accEarSeamY;
    const invTipSpan = 1.0 / Math.max(0.04, d.param2 > 0.01 ? d.param2 : seamY - (spec.box[1] ?? 0.05));
    const ahogeSeamY = d.param3 > 0.01 ? d.param3 : mf.accAhogeSeamY;
    const invAhogeSpan = 1.0 / Math.max(0.05, ahogeSeamY - (spec.box[1] ?? 0.03));
    const archArr = eyeLashArchW;
    const topArr = eyeLashIsTop;

    if (mode === DEFORM_EYE_LASH) {
      const wantMode = singleEyeWink ? (leftClosedWink ? 2 : 1) : 0;
      if (wantMode !== eyeLashActiveMode) {
        eyeLashActiveMode = wantMode;
        const srcIdx =
          wantMode === 1 ? eyeLashLeftIdx : wantMode === 2 ? eyeLashRightIdx : spec.indices;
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

      if (mode === DEFORM_EYE_SCLERA) {
        const isLeft =
          d.springGroup === EYE_SIDE_LEFT ? true : d.springGroup === EYE_SIDE_RIGHT ? false : gx < 0.5;
        const eo = isLeft ? leftEO : rightEO;
        const openScale = eo <= 0.16 ? 0.0 : eo > 1.14 ? 1.14 : (eo - 0.16) * 1.1904761904761905;
        dy = (eyeCenterY - ry0) * (1.0 - openScale);
      } else if (mode === DEFORM_EYE_LASH) {
        if (!isHappy && !bothClosed) {
          const isLeft =
            d.springGroup === EYE_SIDE_LEFT ? true : d.springGroup === EYE_SIDE_RIGHT ? false : gx < 0.5;
          const eo = isLeft ? leftEO : rightEO;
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
      } else if (mode === DEFORM_BEND_TIP) {
        if (d.springGroup === BEND_LEGACY_CAT_EARS_AHOGE || d.springGroup === BEND_LEGACY_EARS_ONLY) {
          if (gx < accSplitL) {
            const tip = clamp((seamY - ry0) * invTipSpan, 0, 1);
            dx = -earFoldC * 0.028 * tip;
            dy = earFoldC * 0.036 * tip;
          } else if (gx > accSplitR) {
            const tip = clamp((seamY - ry0) * invTipSpan, 0, 1);
            dx = earFoldC * 0.028 * tip;
            dy = earFoldC * 0.036 * tip;
          } else if (d.springGroup === BEND_LEGACY_CAT_EARS_AHOGE) {
            const tip = clamp((ahogeSeamY - ry0) * invAhogeSpan, 0, 1);
            dx = ahogeVal * 0.045 * tip;
            dy = -absAhogeVal * 0.008 * tip;
          }
        } else {
          const tip = clamp((seamY - ry0) * invTipSpan, 0, 1);
          if (d.springGroup === BEND_AHOGE) {
            dx = ahogeVal * d.param0 * tip;
            dy = absAhogeVal * d.param1 * tip;
          } else {
            dx = earFoldC * d.param0 * tip;
            dy = earFoldC * d.param1 * tip;
          }
        }
      }

      const c00 = cIdx[i]!;
      const c01 = c00 + 3;
      const wb = i << 2;
      const base = 2 + wb;
      f32[base] =
        wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + dx * jacXx + dy * jacXy + baseOffX;
      f32[base + 1] =
        wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + dx * jacYx + dy * jacYy + baseOffY;
    }

    if (mode === DEFORM_EYE_LASH && singleEyeWink && (d.flags & LAYER_FLAG_WINK_OVERLAY) !== 0) {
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
        const base = 2 + wb;
        ebF32[base] =
          wgX[c00]! * cW[wb]! + wgX[c00 + 1]! * cW[wb + 1]! + wgX[c01]! * cW[wb + 2]! + wgX[c01 + 1]! * cW[wb + 3]! + dy * jacXy + baseOffX;
        ebF32[base + 1] =
          wgY[c00]! * cW[wb]! + wgY[c00 + 1]! * cW[wb + 1]! + wgY[c01]! * cW[wb + 2]! + wgY[c01 + 1]! * cW[wb + 3]! + dy * jacYy + baseOffY;
      }
      const blinkTex = slot.altTexHandles[1] >= 0 ? slot.altTexHandles[1] : texEyesBlink;
      ui.setMesh(
        eyeBlinkNodeId,
        blinkTex,
        wantSide === 1 ? eyeBlinkLeftBytes : eyeBlinkRightBytes,
      );
      eyeBlinkCleared = false;
    }
  }

  if (mode === DEFORM_EYE_LASH && singleEyeWink && (d.flags & LAYER_FLAG_WINK_OVERLAY) !== 0) {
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

  if (d.opacityParam === OPACITY_BLUSH && typeof ui.setProp === "function") {
    const q = Math.round(clamp(rig.blush, 0, 1) * 20) / 20;
    if (q !== slot.lastOpacity) {
      slot.lastOpacity = q;
      ui.setProp(slot.nodeId, PROP_OPACITY, q);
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
      invalidateThrottleCaches();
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

  const hasStageTumble =
    dropY > 0.0005 || fallX > 0.0005 || fallX < -0.0005 || fallRoll > 0.0005 || fallRoll < -0.0005;
  const cosFR = hasStageTumble ? Math.cos(fallRoll) : 1.0;
  const sinFR = hasStageTumble ? Math.sin(fallRoll) : 0.0;
  const headCx = activeRig.headCx;
  const headCy = activeRig.headCy;
  const headRx = activeRig.headRx;
  const headRy = activeRig.headRy;
  const neckY = activeRig.neckY;

  const baz = rig.bodyAngleZ * 0.11;
  const cosBZ = Math.cos(baz);
  const sinBZ = Math.sin(baz);
  const bodyShiftX = rig.bodyAngleX * 0.036;
  const bodyYShift = breathY * 1.15 + rig.bounceY * 0.45 + ay * 0.008;
  const bodySlot = activeBodySlotIdx >= 0 ? slots[activeBodySlotIdx]! : slots[1]!;
  const bodyBox = bodySlot.spec.box;
  const bodyPivotY =
    bodySlot.spec.desc.rootY > 0.25 && bodySlot.spec.desc.rootY <= 1.25
      ? bodySlot.spec.desc.rootY
      : 1.0;
  const bodyTopY = bodyBox[1] ?? 0.62;
  const bodyBotY = bodyBox[3] ?? bodyPivotY;
  const neckAnchorW = clamp(
    1.0 - (neckY - bodyTopY) / Math.max(0.02, bodyBotY - bodyTopY),
    0.0,
    1.0,
  );
  const neckRelY = neckY - bodyPivotY;
  const neckDx = -neckRelY * sinBZ + bodyShiftX * neckAnchorW;
  const neckDy =
    neckRelY * (cosBZ - 1.0) * neckAnchorW + bodyYShift * neckAnchorW + rig.bounceY * 0.55;

  const yaw = ax * 0.36;
  const pitch = ay * 0.26;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const baseHeadX = headCx + neckDx;
  const baseHeadY = neckY + neckDy;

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
  for (let c = 0; c < 9; c++) {
    const ux = LATTICE_UX[c]!;
    const uy = LATTICE_UY[c]!;
    const z0 = LATTICE_Z0[c]!;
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

  const mf = meshFrame;
  mf.S = S;
  mf.ax = ax;
  mf.dropY = dropY;
  mf.fallX = fallX;
  mf.fallRoll = fallRoll;
  mf.pout = pout;
  mf.hasStageTumble = hasStageTumble;
  mf.cosFR = cosFR;
  mf.sinFR = sinFR;
  mf.totalHairCosZ = hasStageTumble ? Math.cos(az + fallRoll) : cosZ;
  mf.totalHairSinZ = hasStageTumble ? Math.sin(az + fallRoll) : sinZ;
  mf.maxHairY = hasStageTumble ? (1.0 + dropY + 0.5) * S : S;
  mf.headCx = headCx;
  mf.eyeCenterY = activeRig.eyeCenterY;
  mf.irisCenterY = activeRig.irisCenterY;
  mf.mouthCenterY = activeRig.mouthCenterY;
  mf.eyeSpanX = activeRig.eyeSpanX;
  mf.eyeSpanY = activeRig.eyeSpanY;
  mf.accStyle = activeRig.accStyle;
  mf.accSplitL = activeRig.accSplitL;
  mf.accSplitR = activeRig.accSplitR;
  mf.accEarSeamY = activeRig.accEarSeamY;
  mf.accAhogeSeamY = activeRig.accAhogeSeamY;
  mf.baz = baz;
  mf.bodyShiftX = bodyShiftX;
  mf.bodyYShift = bodyYShift;
  mf.jacXx = (wgX[5]! - wgX[3]!) * (0.5 * latticeInvX);
  mf.jacYx = (wgY[5]! - wgY[3]!) * (0.5 * latticeInvX);
  mf.jacXy = (wgX[7]! - wgX[1]!) * (0.5 * latticeInvY);
  mf.jacYy = (wgY[7]! - wgY[1]!) * (0.5 * latticeInvY);

  const rawDzX = (sinY * (headRx * cosZ) - cosY * sinP * (headRy * sinZ)) * S;
  const rawDzY = (sinY * (headRx * sinZ) + cosY * sinP * (headRy * cosZ)) * S;
  mf.dzUnitX = hasStageTumble ? rawDzX * cosFR - rawDzY * sinFR : rawDzX;
  mf.dzUnitY = hasStageTumble ? rawDzX * sinFR + rawDzY * cosFR : rawDzY;

  mf.leftEO = rig.leftEyeOpen;
  mf.rightEO = rig.rightEyeOpen;
  mf.eyeBX = rig.eyeBallX;
  mf.eyeBY = rig.eyeBallY;
  mf.eyeSm = rig.eyeSmile;
  mf.mouthOpen = rig.mouthOpenY;
  mf.mouthF = rig.mouthForm;
  mf.earFoldC = rig.earFold + rig.earTwitch * 0.32;
  mf.ahogeVal = rig.ahoge;
  mf.absAhogeVal = rig.ahoge < 0 ? -rig.ahoge : rig.ahoge;
  mf.mouthScaleY = 0.88 + rig.mouthOpenY * 0.34;
  mf.bangsSway = activeRig.bangsSway;
  mf.isHappy = isHappy;
  mf.bothClosed = bothClosed;

  const leftClosedWink = !isHappy && !bothClosed && rig.leftEyeOpen < 0.22;
  const rightClosedWink = !isHappy && !bothClosed && rig.rightEyeOpen < 0.22;
  const singleEyeWink =
    leftClosedWink !== rightClosedWink &&
    eyeBlinkNodeId > 0 &&
    texEyesBlink >= 0 &&
    eyeLashLeftIdx.length > 0 &&
    eyeLashRightIdx.length > 0 &&
    eyeBlinkBytes.byteLength > 0;
  mf.leftClosedWink = leftClosedWink;
  mf.singleEyeWink = singleEyeWink;
  mf.eyesStaticOpen =
    !isHappy && !bothClosed && rig.leftEyeOpen > 0.995 && rig.rightEyeOpen > 0.995 && rig.eyeSmile < 0.01;

  if (!singleEyeWink && eyeBlinkNodeId > 0 && !eyeBlinkCleared) {
    ui.setMesh(eyeBlinkNodeId, -1, EMPTY_BYTES);
    eyeBlinkCleared = true;
  }

  for (let sIdx = 0; sIdx < activeLayerCount; sIdx++) {
    const slot = slots[sIdx]!;
    if (slot.nodeId <= 0) continue;
    if (slot.spec.vertexCount === 0) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }
    const d = slot.spec.desc;
    if (d.opacityParam === OPACITY_HIDE_EYES_CLOSED && hideOpenEyeBalls) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }
    if (d.opacityParam === OPACITY_BLUSH && rig.blush < 0.12) {
      if (!slot.cleared) {
        ui.setMesh(slot.nodeId, -1, EMPTY_BYTES);
        slot.cleared = true;
      }
      continue;
    }

    let tex = slot.texHandle;
    const mode = d.deformMode;
    if (mode === DEFORM_EYE_LASH) {
      if (isHappy && slot.altTexHandles[0] >= 0) tex = slot.altTexHandles[0];
      else if (bothClosed && slot.altTexHandles[1] >= 0) tex = slot.altTexHandles[1];
    } else if (mode === DEFORM_MOUTH) {
      if ((isFalling || rig.mood === "surprised") && slot.altTexHandles[1] >= 0) {
        tex = slot.altTexHandles[1];
      } else if ((isPouting || rig.mood === "shy") && slot.altTexHandles[2] >= 0) {
        tex = slot.altTexHandles[2];
      } else if ((isHappy || isWink || rig.mouthOpenY > 0.35) && slot.altTexHandles[0] >= 0) {
        tex = slot.altTexHandles[0];
      }
    }
    if (tex < 0) continue;

    if (mode === DEFORM_BODY_TORSO || d.parent === PARENT_BODY) {
      submitBodyLayer(ui, slot, tex);
      continue;
    }

    if (
      hasMeshCage &&
      slot.cageSpecBytes.byteLength > 0 &&
      (mode !== DEFORM_EYE_LASH || (mf.eyesStaticOpen && !singleEyeWink && eyeLashActiveMode === 0))
    ) {
      submitCageLayer(ui, slot, tex);
    } else {
      submitJsFallbackLayer(ui, slot, tex);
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

  // Track continuous touch kinematics & tap streak for `@pocket-chara/motion`
  if (rig.touchActive) {
    envTouchHoldSec += dt;
    envTouchVx = (envTouchX - envTouchPrevX) / dt;
    envTouchVy = (envTouchY - envTouchPrevY) / dt;
    envTouchPrevX = envTouchX;
    envTouchPrevY = envTouchY;
  } else {
    envTouchHoldSec = 0;
    envTouchVx = 0;
    envTouchVy = 0;
  }
  if (envTouchTapDecay > 0) {
    envTouchTapDecay -= dt;
    if (envTouchTapDecay <= 0) envTouchTaps = 0;
  }

  // Step Modern TS Motion Scheduler (runs built-in + dynamically loaded `.mot.pak`)
  if (rig.gimmick === "none" && !rig.drawerOpen) {
    const env = buildDeviceEnv();
    motionScheduler.step(dt, env, motionFxHost);
    const p = motionScheduler.patch;
    if (p.angleX !== undefined) rig.angleX = p.angleX;
    if (p.angleY !== undefined) rig.angleY = p.angleY;
    if (p.angleZ !== undefined) rig.angleZ = p.angleZ;
    if (p.bodyX !== undefined) rig.bodyAngleX = p.bodyX;
    if (p.bodyZ !== undefined) rig.bodyAngleZ = p.bodyZ;
    if (p.eyeBallX !== undefined) rig.eyeBallX = p.eyeBallX;
    if (p.eyeBallY !== undefined) rig.eyeBallY = p.eyeBallY;
    if (p.leftEyeOpen !== undefined) rig.leftEyeOpen = p.leftEyeOpen;
    if (p.rightEyeOpen !== undefined) rig.rightEyeOpen = p.rightEyeOpen;
    if (p.eyeSmile !== undefined) rig.eyeSmile = p.eyeSmile;
    if (p.mouthOpenY !== undefined) rig.mouthOpenY = p.mouthOpenY;
    if (p.mouthForm !== undefined) rig.mouthForm = p.mouthForm;
    if (p.blush !== undefined) rig.blush = p.blush;
    if (p.pout !== undefined) rig.poutAmount = p.pout;
    if (p.dropY !== undefined) rig.dropY = p.dropY;
    if (p.fallX !== undefined) rig.fallX = p.fallX;
    if (p.fallRoll !== undefined) rig.fallRoll = p.fallRoll;
    if (p.bounceY !== undefined) rig.bounceY = p.bounceY;
    if (p.earFold !== undefined) rig.earFold = p.earFold;
    if (p.earTwitch !== undefined) rig.earTwitch = p.earTwitch;
    if (p.ahoge !== undefined) rig.ahoge = p.ahoge;
    if (p.hairWind !== undefined && p.hairWind !== 0) {
      rig.hairL0V += p.hairWind * 14 * dt;
      rig.hairR0V += p.hairWind * 14 * dt;
      rig.hairB0V += p.hairWind * 12 * dt;
      rig.bangsV += p.hairWind * 10 * dt;
    }
  }
  envPrevButtonsMask = envButtonsMask;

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
    activeMotionId: motionScheduler.activeId(),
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
