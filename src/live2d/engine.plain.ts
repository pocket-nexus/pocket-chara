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
export type Live2DMotion = "none" | "nod" | "tilt" | "breeze" | "bounce";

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

// ---------------------------------------------------------------------------
// Cubism-Style 5x5 Master Head Warp Deformer Lattice (25 control points)
// ---------------------------------------------------------------------------
// Columns: x = [0.06, 0.28, 0.50, 0.72, 0.94] -> exact midline & cheek rims
// Rows:    y = [0.02, 0.27, 0.52, 0.77, 1.02] -> exact brow, eye, & chin lines
// Only 25 control points run the 3D ellipsoid projection + perspective division
// once per frame; all 105 head vertices evaluate fast zero-division bilinear
// lattice interpolation (with static-rest layers using pre-baked cell weights!).
const LATTICE_N = 5;
const LATTICE_X0 = 0.06;
const LATTICE_STEP_X = 0.22;
const LATTICE_INV_X = 1.0 / LATTICE_STEP_X;
const LATTICE_Y0 = 0.02;
const LATTICE_STEP_Y = 0.25;
const LATTICE_INV_Y = 1.0 / LATTICE_STEP_Y;

const LATTICE_UX = new Float32Array(25);
const LATTICE_UY = new Float32Array(25);
const LATTICE_Z0 = new Float32Array(25);
const warpGridX = new Float32Array(25);
const warpGridY = new Float32Array(25);

function rebuildLatticeForRig(cfg: CharacterRigConfig): void {
  const hcx = cfg.headCx;
  const hcy = cfg.headCy;
  const hrx = cfg.headRx;
  const hry = cfg.headRy;
  for (let row = 0; row < LATTICE_N; row++) {
    const gy = LATTICE_Y0 + row * LATTICE_STEP_Y;
    const uy = (gy - hcy) / hry;
    for (let col = 0; col < LATTICE_N; col++) {
      const gx = LATTICE_X0 + col * LATTICE_STEP_X;
      const ux = (gx - hcx) / hrx;
      const idx = row * LATTICE_N + col;
      LATTICE_UX[idx] = ux;
      LATTICE_UY[idx] = uy;
      LATTICE_Z0[idx] = 1.0 / (1.0 + 0.58 * (ux * ux + uy * uy)) - 0.42;
    }
  }
}

rebuildLatticeForRig(activeRig);

interface MeshBufferSlot {
  readonly key: MikaMeshKey;
  spec: CharacterMeshLayer;
  readonly debugName: string;
  rv: Float32Array;
  cellIdx: Uint8Array;
  cellW: Float32Array;
  buffer: ArrayBuffer;
  dv: DataView;
  bytes: Uint8Array;
  fullBytes: Uint8Array | null;
  f32: Float32Array;
  usingFull: boolean;
  nodeId: number;
  texHandle: number;
  cleared: boolean;
}

function buildSlotGeometry(slot: MeshBufferSlot, spec: CharacterMeshLayer): void {
  slot.spec = spec;
  slot.usingFull = false;
  const vc = spec.vertexCount;
  const ic = spec.indexCount;
  if (vc <= 0 || ic <= 0) {
    slot.rv = new Float32Array(0);
    slot.cellIdx = new Uint8Array(0);
    slot.cellW = new Float32Array(0);
    slot.buffer = new ArrayBuffer(0);
    slot.dv = new DataView(slot.buffer);
    slot.bytes = EMPTY_BYTES;
    slot.fullBytes = null;
    slot.f32 = new Float32Array(0);
    return;
  }
  const fullIc = spec.fullIndices ? spec.fullIndices.length : ic;
  const maxIc = fullIc > ic ? fullIc : ic;
  const byteLen = 8 + vc * 16 + maxIc * 2;
  const allocLen = (byteLen + 3) & ~3; // Float32Array requires 4-byte multiple even when maxIc is odd!
  const buffer = new ArrayBuffer(allocLen);
  const fullView = new Uint8Array(buffer, 0, byteLen);
  const normalByteLen = 8 + vc * 16 + ic * 2;
  const bytes = normalByteLen === byteLen ? fullView : fullView.subarray(0, normalByteLen);
  const dv = new DataView(buffer);
  const f32 = new Float32Array(buffer);

  // Static header: [u16 vcount, u16 icount, u32 flags = 0]
  dv.setUint16(0, vc, true);
  dv.setUint16(2, ic, true);
  dv.setUint32(4, 0, true);

  // Static rest verts + pre-baked 5x5 Warp Deformer bilinear cell weights
  const rv = new Float32Array(spec.restVerts);
  const cellIdx = new Uint8Array(vc);
  const cellW = new Float32Array(vc * 4);
  for (let i = 0; i < vc; i++) {
    const i6 = i * 6;
    const rx = rv[i6]!;
    const ry = rv[i6 + 1]!;
    const base = 2 + i * 4;
    f32[base] = rx;
    f32[base + 1] = ry;
    f32[base + 2] = rv[i6 + 2]!;
    f32[base + 3] = rv[i6 + 3]!;

    const fx = (rx - LATTICE_X0) * LATTICE_INV_X;
    const fy = (ry - LATTICE_Y0) * LATTICE_INV_Y;
    const ix = fx < 0 ? 0 : fx >= 4 ? 3 : fx | 0;
    const iy = fy < 0 ? 0 : fy >= 4 ? 3 : fy | 0;
    const tx = fx - ix;
    const ty = fy - iy;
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
  slot.fullBytes = spec.fullIndices ? fullView : null;
  slot.f32 = f32;
}

function createMeshSlot(layerIdx: number): MeshBufferSlot {
  const key = LIVE2D_LAYER_KEYS[layerIdx]!;
  const spec = activePack.meshes[layerIdx]!;
  const slot: MeshBufferSlot = {
    key,
    spec,
    debugName: `mika-${key}`,
    rv: new Float32Array(0),
    cellIdx: new Uint8Array(0),
    cellW: new Float32Array(0),
    buffer: new ArrayBuffer(0),
    dv: new DataView(new ArrayBuffer(0)),
    bytes: EMPTY_BYTES,
    fullBytes: null,
    f32: new Float32Array(0),
    usingFull: false,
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
  stagePx: 428,
  stageOffsetX: 19,
  stageOffsetY: 42,
  drawerOpen: false,
  time: 0,
  mood: "calm" as Live2DMood,
  imuEnabled: true,
  autoGaze: true,
  physicsStrength: 1.0,
  explodeTarget: 0,
  explode: 0,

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

  // Low-pass filtered IMU tilt + adaptive upright pitch baseline
  imuSmoothX: 0,
  imuSmoothY: 0,
  imuBaseY: 0,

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

  rebuildLatticeForRig(activeRig);

  const ui = getHostUi();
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
  rig.bounceYV -= 0.24;
  localCharGen++;
}

export function restoreDefaultLive2DCharacter(rosterMeta?: { index?: number; count?: number }): void {
  loadLive2DCharacterPack(DEFAULT_MIKA_PACK, null, rosterMeta ?? { index: 0, count: activeCharCount });
}

export function configureLive2DStage(stagePx: number, offsetX = 19, offsetY = 42): void {
  rig.stagePx = stagePx > 0 ? stagePx : 428;
  rig.stageOffsetX = offsetX;
  rig.stageOffsetY = offsetY;
}

export function setLive2DDrawerOpen(open: boolean): void {
  rig.drawerOpen = open;
  if (open) {
    rig.touchActive = false;
    hwPointerBlocked = true;
  }
}

export function resetLive2DEngine(): void {
  rig.time = 0;
  rig.mood = "calm";
  rig.motion = "none";
  rig.motionTime = 0;
  rig.motionDuration = 0;
  rig.explodeTarget = 0;
  rig.explode = 0;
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
  rig.imuSmoothX = 0;
  rig.imuSmoothY = 0;
  rig.imuBaseY = 0;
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
  rebuildLatticeForRig(activeRig);
  for (let i = 0; i < LAYER_COUNT; i++) {
    const slot = slots[i]!;
    buildSlotGeometry(slot, activePack.meshes[i]!);
    slot.nodeId = 0;
    slot.texHandle = -1;
    slot.cleared = false;
    slot.usingFull = false;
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

export function triggerLive2DMotion(motion: Live2DMotion): void {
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

export function setLive2DExplode(on: boolean): void {
  rig.explodeTarget = on ? 1 : 0;
}

export function setLive2DOptions(opts: {
  imuEnabled?: boolean;
  autoGaze?: boolean;
  physicsStrength?: number;
}): void {
  if (opts.imuEnabled !== undefined) rig.imuEnabled = opts.imuEnabled;
  if (opts.autoGaze !== undefined) rig.autoGaze = opts.autoGaze;
  if (opts.physicsStrength !== undefined) rig.physicsStrength = clamp(opts.physicsStrength, 0.4, 1.8);
}

/**
 * Pure fingertip gaze/head/body follow (no dragging the character!).
 * Maps screen touch position relative to Mika's face center into smooth look targets.
 */
function updateTouchAim(localX: number, localY: number): void {
  const S = rig.stagePx > 0 ? rig.stagePx : 428;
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
// Zero-Alloc Spring Solver & Deformer Submission
// ---------------------------------------------------------------------------

let sVal = 0;
let sVel = 0;

function stepSpringInPlace(
  val: number,
  vel: number,
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
): void {
  const acc = (target - val) * stiffness - vel * damping;
  const nv = vel + acc * dt;
  sVal = val + nv * dt;
  sVel = nv;
}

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
    if (found === LAYER_COUNT) {
      nodesBound = true;
    }
  }
}

function submitMeshes(): void {
  const ui = getHostUi();
  if (!ui || typeof ui.setMesh !== "function") return;
  ensureHostBindings();

  const S = rig.stagePx;
  const ex = rig.explode;

  const isSleepy = rig.mood === "sleepy";
  const isHappy = rig.mood === "happy";
  const isWink = rig.mood === "wink";
  const bothClosed = isSleepy || (rig.leftEyeOpen < 0.16 && rig.rightEyeOpen < 0.16);
  const hideOpenEyeBalls = isHappy || bothClosed;

  const ax = rig.angleX;
  const ay = rig.angleY;
  const az = rig.angleZ * 0.24;
  const cosZ = Math.cos(az);
  const sinZ = Math.sin(az);
  const breathY = -rig.breath * 0.009;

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

  // Parent BodyDeformer -> Child NeckPivot (Cubism parent-child hierarchy)
  // The torso pivots around the bottom waist (0.50, 1.00); the neck joint at
  // (headCx, neckY) inherits the exact body displacement so head & neck never separate.
  const baz = rig.bodyAngleZ * 0.11;
  const cosBZ = Math.cos(baz);
  const sinBZ = Math.sin(baz);
  const bodyShiftX = rig.bodyAngleX * 0.036;
  const bodyYShift = breathY * 1.15 + rig.bounceY * 0.45 + ay * 0.008;
  // Exact position of neck anchor (headCx, neckY) after BodyDeformer
  const neckAnchorW = 0.78;
  const neckRelY = neckY - 1.0;
  const neckDx = -neckRelY * sinBZ + bodyShiftX * neckAnchorW;
  const neckDy = neckRelY * (cosBZ - 1.0) + bodyYShift * neckAnchorW + rig.bounceY * 0.55;

  // Cubism 5x5 Master Head Warp Deformer: project ONLY 25 control points once/frame
  // (25 divisions total instead of 228!), already roll-rotated, neck-translated, and
  // scaled by stagePx `S` so every vertex loop is pure zero-division multiply-adds!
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

  for (let c = 0; c < 25; c++) {
    const ux = LATTICE_UX[c]!;
    const uy = LATTICE_UY[c]!;
    const z0 = LATTICE_Z0[c]!;
    const x1 = ux * cosY + z0 * sinY;
    const z1 = -ux * sinY + z0 * cosY;
    const y2 = uy * cosP + z1 * sinP;
    const z2 = -uy * sinP + z1 * cosP;
    const persp = 1.0 / (1.0 - 0.11 * z2);
    const lx = x1 * headRx * persp;
    const ly = headCy - neckY + y2 * headRy * persp;
    warpGridX[c] = (baseHeadX + (lx * cosZ - ly * sinZ)) * S;
    warpGridY[c] = (baseHeadY + (lx * sinZ + ly * cosZ)) * S;
  }

  // Hoist per-frame layer relief derivative vectors (dz -> screen pixels)
  const dzUnitX = (sinY * rxCosZ - cosY * sinP * rySinZ) * S;
  const dzUnitY = (sinY * rxSinZ + cosY * sinP * ryCosZ) * S;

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
      if (rig.mood === "surprised" && texMouthSurp >= 0) tex = texMouthSurp;
      else if (rig.mood === "shy" && texMouthShy >= 0) tex = texMouthShy;
      else if ((isHappy || isWink || mouthOpen > 0.35) && texMouthHappy >= 0) tex = texMouthHappy;
    }
    if (tex < 0) continue;

    const spec = slot.spec;
    const vc = spec.vertexCount;
    const rv = slot.rv;
    const f32 = slot.f32;

    // Swap between hollow (occluded-pruned) and full index buffer only when Explode toggles
    if (slot.fullBytes !== null && spec.fullIndices) {
      const wantFull = ex > 0.005;
      if (wantFull !== slot.usingFull) {
        slot.usingFull = wantFull;
        const srcIdx = wantFull ? spec.fullIndices : spec.indices;
        const ic = srcIdx.length;
        slot.dv.setUint16(2, ic, true);
        const idxBase = 8 + vc * 16;
        for (let j = 0; j < ic; j++) {
          slot.dv.setUint16(idxBase + j * 2, srcIdx[j]!, true);
        }
      }
    }

    let explodeDx = 0;
    if (ex > 0.001) {
      if (sIdx === 0) explodeDx = -0.22 * ex;
      else if (sIdx === 1) explodeDx = -0.10 * ex;
      else if (sIdx === 8) explodeDx = -0.09 * ex;
      else if (sIdx === 9) explodeDx = 0.09 * ex;
      else if (sIdx === 10) explodeDx = 0.14 * ex;
      else if (sIdx === 11) explodeDx = 0.19 * ex;
      else explodeDx = 0.04 * ex;
    }

    // Parent BodyDeformer: torso weight shift + breathing + lean (bottom hem pinned flush!)
    if (sIdx === 1) {
      const breathExpand = rig.breath * 0.020;
      const exPx = explodeDx * S;
      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        const rx = rv[i6]!;
        const ry = rv[i6 + 1]!;
        const anchor = 1.0 - rv[i6 + 5]!;
        const bx = (rx - 0.5) * (1.0 + breathExpand * anchor);
        const by = ry - 1.0;
        const rotX = bx * cosBZ - by * sinBZ;
        const rotY = (bx * sinBZ + by * cosBZ - by) * anchor;
        const nx = 0.5 + rotX + bodyShiftX * anchor;
        const ny = anchor <= 0.01 ? 1.005 : ry + rotY + bodyYShift * anchor;
        const base = 2 + i * 4;
        f32[base] = nx * S + exPx;
        f32[base + 1] = ny * S;
      }
      ui.setMesh(slot.nodeId, tex, slot.bytes);
      slot.cleared = false;
      continue;
    }

    // Subtle anatomical surface relief (dz) hoisted to a single screen-space vector per layer
    let dz = 0.0;
    if (sIdx === 0) dz = -0.42;
    else if (sIdx === 6) dz = 0.015;
    else if (sIdx === 7) dz = 0.025;
    else if (sIdx === 8 || sIdx === 9) dz = 0.03;
    else if (sIdx === 10) dz = 0.075;
    else if (sIdx === 11) dz = accStyle === ACC_STYLE_GLASSES ? 0.055 : -0.04;

    const layerOffX = dz * dzUnitX + explodeDx * S;
    const layerOffY = dz * dzUnitY;

    // Fast Path A: Static-rest face layers (headBase, blush) -> pure pre-baked 4-tap bilinear!
    if (sIdx === 2 || sIdx === 3) {
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      for (let i = 0; i < vc; i++) {
        const c00 = cIdx[i]!;
        const c10 = c00 + 1;
        const c01 = c00 + 5;
        const c11 = c01 + 1;
        const wb = i * 4;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        const base = 2 + i * 4;
        f32[base] =
          warpGridX[c00]! * w00 +
          warpGridX[c10]! * w10 +
          warpGridX[c01]! * w01 +
          warpGridX[c11]! * w11 +
          layerOffX;
        f32[base + 1] =
          warpGridY[c00]! * w00 +
          warpGridY[c10]! * w10 +
          warpGridY[c01]! * w01 +
          warpGridY[c11]! * w11 +
          layerOffY;
      }
    } else if (sIdx === 0 || (sIdx >= 8 && sIdx <= 10)) {
      // Fast Path B: Static-rest hair layers -> pre-baked 4-tap bilinear + S-curve tip spring!
      const cIdx = slot.cellIdx;
      const cW = slot.cellW;
      for (let i = 0; i < vc; i++) {
        const c00 = cIdx[i]!;
        const c10 = c00 + 1;
        const c01 = c00 + 5;
        const c11 = c01 + 1;
        const wb = i * 4;
        const w00 = cW[wb]!;
        const w10 = cW[wb + 1]!;
        const w01 = cW[wb + 2]!;
        const w11 = cW[wb + 3]!;
        let px =
          warpGridX[c00]! * w00 +
          warpGridX[c10]! * w10 +
          warpGridX[c01]! * w01 +
          warpGridX[c11]! * w11 +
          layerOffX;
        let py =
          warpGridY[c00]! * w00 +
          warpGridY[c10]! * w10 +
          warpGridY[c01]! * w01 +
          warpGridY[c11]! * w11 +
          layerOffY;
        const i6 = i * 6;
        const gy = rv[i6 + 5]!;
        const w2 = gy * gy;
        if (sIdx === 0) {
          const bend = hB0 * gy + hB1 * w2 + hB2 * w2 * gy;
          const absBend = bend < 0 ? -bend : bend;
          px += bend + (rv[i6 + 4]! - 0.5) * hB2Spread * w2;
          py += absBend * 0.11 * gy;
        } else if (sIdx === 10) {
          const flutter = bangsPx * w2;
          px += flutter;
          py += (flutter < 0 ? -flutter : flutter) * 0.06;
        } else {
          const bend =
            sIdx === 8
              ? hL0 * gy + hL1 * w2 + hL2 * w2 * gy
              : hR0 * gy + hR1 * w2 + hR2 * w2 * gy;
          px += bend;
          py += (bend < 0 ? -bend : bend) * 0.12 * gy;
        }
        const base = 2 + i * 4;
        f32[base] = px;
        f32[base + 1] = py;
      }
    } else {
      // Fast Path C: Morphing face/ear layers (eyeSclera, eyeIris, eyeLash, mouth, accessory)
      // Local anatomical morph -> zero-division 5x5 lattice bilinear sample!
      for (let i = 0; i < vc; i++) {
        const i6 = i * 6;
        let rx = rv[i6]!;
        let ry = rv[i6 + 1]!;
        const gx = rv[i6 + 4]!;
        const gy = rv[i6 + 5]!;

        if (sIdx === 4) {
          const eo = gx < 0.5 ? leftEO : rightEO;
          // Collapse fully closed eye (e.g. wink) to zero height so zero sclera pixels peek out!
          const openScale = eo < 0.14 ? 0.0 : eo > 1.14 ? 1.14 : eo;
          ry = eyeCenterY + (ry - eyeCenterY) * openScale;
        } else if (sIdx === 5) {
          const isLeft = gx < 0.5;
          const eo = isLeft ? leftEO : rightEO;
          const openScale = eo < 0.14 ? 0.0 : eo > 1.12 ? 1.12 : eo;
          const eyeXShift =
            eyeBX * eyeSpanX * (eyeBX < 0 ? (isLeft ? 0.015 : 0.011) : isLeft ? 0.011 : 0.015);
          const eyeYShift = eyeBY * eyeSpanY * (eyeBY < 0 ? 0.005 : 0.012);
          rx += eyeXShift;
          ry = irisCenterY + (ry - irisCenterY) * openScale + eyeYShift * (openScale < 1 ? openScale : 1);
        } else if (sIdx === 6) {
          if (!isHappy && !bothClosed) {
            const eo = gx < 0.5 ? leftEO : rightEO;
            // Compress the entire eyeLash quad (upper + lower rim) symmetrically toward eyeCenterY
            // as eo -> 0 so single-eye wink merges cleanly into a single closed eyelash arc with
            // zero hanging lower-rim ring!
            const lashScale = 0.13 + 0.87 * eo;
            const closeDrop = (1.0 - eo) * 0.006;
            ry = eyeCenterY + closeDrop + (ry - eyeCenterY) * lashScale;
            if (eyeSm > 0.01 && eo > 0.3) {
              const dL = gx < 0.25 ? 0.25 - gx : gx - 0.25;
              const dR = gx < 0.75 ? 0.75 - gx : gx - 0.75;
              ry -= (0.14 - (dL < dR ? dL : dR)) * 0.095 * eyeSm;
            }
          } else {
            ry = eyeCenterY + (ry - eyeCenterY) * (isHappy ? 0.96 + eyeSm * 0.08 : 0.92);
          }
        } else if (sIdx === 7) {
          const cOff = gx < 0.5 ? 0.5 - gx : gx - 0.5;
          ry = mouthCenterY + (ry - mouthCenterY) * mouthScaleY - mouthF * 0.015 * cOff;
        } else {
          // accessory morph dispatched by character's accStyle
          if (accStyle === ACC_STYLE_CAT_EARS_AHOGE || accStyle === ACC_STYLE_EARS_ONLY) {
            if (gx < accSplitL) {
              const t = (accEarSeamY - ry) * 4.0;
              const earTip = t < 0 ? 0 : t > 1 ? 1 : t;
              rx -= earFoldC * 0.028 * earTip;
              ry += earFoldC * 0.036 * earTip;
            } else if (gx > accSplitR) {
              const t = (accEarSeamY - ry) * 4.0;
              const earTip = t < 0 ? 0 : t > 1 ? 1 : t;
              rx += earFoldC * 0.028 * earTip;
              ry += earFoldC * 0.036 * earTip;
            } else if (accStyle === ACC_STYLE_CAT_EARS_AHOGE) {
              const t = (accAhogeSeamY - ry) * 9.0909;
              const ahogeTip = t < 0 ? 0 : t > 1 ? 1 : t;
              rx += ahogeVal * 0.045 * ahogeTip;
              ry += absAhogeVal * 0.010 * ahogeTip;
            }
          } else if (accStyle === ACC_STYLE_HAT_RIGID) {
            ry += rig.bounceY * 0.14 * (1.0 - gy);
          } else if (accStyle === ACC_STYLE_HAIRPIN) {
            const sway = ahogeVal * 0.018 * (1.0 - gy);
            rx += sway;
          }
          // ACC_STYLE_GLASSES & ACC_STYLE_NONE stay rigidly locked to head lattice
        }

        const fx = (rx - LATTICE_X0) * LATTICE_INV_X;
        const fy = (ry - LATTICE_Y0) * LATTICE_INV_Y;
        const ix = fx < 0 ? 0 : fx >= 4 ? 3 : fx | 0;
        const iy = fy < 0 ? 0 : fy >= 4 ? 3 : fy | 0;
        const tx = fx - ix;
        const ty = fy - iy;
        const omx = 1.0 - tx;
        const omy = 1.0 - ty;
        const w00 = omx * omy;
        const w10 = tx * omy;
        const w01 = omx * ty;
        const w11 = tx * ty;
        const c00 = iy * 5 + ix;
        const c10 = c00 + 1;
        const c01 = c00 + 5;
        const c11 = c01 + 1;
        const base = 2 + i * 4;
        f32[base] =
          warpGridX[c00]! * w00 +
          warpGridX[c10]! * w10 +
          warpGridX[c01]! * w01 +
          warpGridX[c11]! * w11 +
          layerOffX;
        f32[base + 1] =
          warpGridY[c00]! * w00 +
          warpGridY[c10]! * w10 +
          warpGridY[c01]! * w01 +
          warpGridY[c11]! * w11 +
          layerOffY;
      }
    }

    ui.setMesh(slot.nodeId, tex, slot.usingFull && slot.fullBytes ? slot.fullBytes : slot.bytes);
    slot.cleared = false;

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
        // Ignore touches starting inside the top status pill, bottom char switcher, drawer, or Tab5 right Studio panel
        const outsideStage =
          rig.drawerOpen ||
          (rig.stagePx === 428 &&
            ((py < 68 && px > 125 && px < 341) ||
              (activeCharCount > 1 && py > 388 && px > 115 && px < 351))) ||
          (rig.stagePx === 360 && px > 360);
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

  // Smooth low-pass filtered BMI270 tilt + gyro angular responsiveness.
  // StopWatch factory axes (see fluid.ts): screen gravity is (-accelX, -accelY),
  // where upright watch reads accelY ≈ -1g and flat desk reads accelY ≈ 0g.
  // A slow adaptive baseline on pitch lets Mika respond naturally at ANY holding angle.
  if (rig.imuEnabled) {
    const gxGravity = -hwAccelX();
    const gyGravity = -hwAccelY();
    rig.imuBaseY = clamp(lerp(rig.imuBaseY, gyGravity, clamp(dt * 0.22, 0, 1)), -0.95, 0.95);
    const pitchDelta = gyGravity - rig.imuBaseY;
    const rawGyroX = hwGyroX();
    const rawGyroY = hwGyroY();
    const gX = rawGyroX > 4 || rawGyroX < -4 ? rawGyroX : 0;
    const gY = rawGyroY > 4 || rawGyroY < -4 ? rawGyroY : 0;
    const rawImuX = clamp(gxGravity * 1.25 + gY * 0.004, -1.15, 1.15);
    const rawImuY = clamp(pitchDelta * 1.25 - gX * 0.004, -1.15, 1.15);
    const imuAlpha = clamp(dt * 7.5, 0, 1);
    rig.imuSmoothX = lerp(rig.imuSmoothX, rawImuX, imuAlpha);
    rig.imuSmoothY = lerp(rig.imuSmoothY, rawImuY, imuAlpha);
  } else {
    const imuDecay = clamp(dt * 6.0, 0, 1);
    rig.imuSmoothX = lerp(rig.imuSmoothX, 0, imuDecay);
    rig.imuSmoothY = lerp(rig.imuSmoothY, 0, imuDecay);
  }
  const imuX = rig.imuSmoothX;
  const imuY = rig.imuSmoothY;

  // Smooth explode progress
  rig.explode = lerp(rig.explode, rig.explodeTarget, clamp(dt * 8.5, 0, 1));

  // Organic breathing wave (slower & deeper when sleepy)
  const breathFreq = rig.mood === "sleepy" ? 1.35 : 2.05;
  rig.breath = 0.5 + 0.5 * Math.sin(rig.time * breathFreq);

  // Motion preset offsets (nod / tilt / breeze / bounce)
  let motionHeadX = 0;
  let motionHeadY = 0;
  let motionHeadZ = 0;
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
        motionHeadY = Math.sin((t / dur) * Math.PI * 4.0) * 0.42 * env;
      } else if (rig.motion === "tilt") {
        motionHeadZ = 0.55 * env;
        motionHeadX = 0.22 * env;
      } else if (rig.motion === "breeze") {
        motionWind = (0.75 + 0.25 * Math.sin(t * 7.5)) * env;
      } else if (rig.motion === "bounce") {
        motionHeadY = -0.25 * Math.sin((t / dur) * Math.PI * 2.0) * env;
      }
    }
  }

  // Expression base posture bias
  let moodBiasY = 0;
  let moodBiasZ = 0;
  if (rig.mood === "wink") moodBiasZ = 0.14;
  else if (rig.mood === "shy") {
    moodBiasY = 0.14;
    moodBiasZ = -0.16;
  } else if (rig.mood === "sleepy") {
    moodBiasY = 0.22;
    moodBiasZ = 0.18;
  }

  // Touch afterglow countdown when finger lifts
  if (!rig.touchActive && rig.touchHoldTimer > 0) {
    rig.touchHoldTimer -= dt;
    if (rig.touchHoldTimer < 0) rig.touchHoldTimer = 0;
  }

  // Hands-free target: IMU tilt + gentle natural idle gaze/micro-sway
  if (!rig.touchActive && rig.touchHoldTimer <= 0) {
    if (rig.autoGaze) {
      rig.idleGazeTimer -= dt;
      if (rig.idleGazeTimer <= 0) {
        rig.idleGazeTimer = 2.0 + (Math.sin(rig.time * 7.3) + 1.0) * 1.1;
        rig.idleTargetX = Math.sin(rig.time * 1.17) * 0.28;
        rig.idleTargetY = Math.cos(rig.time * 0.89) * 0.18;
      }
      rig.targetEyeX = lerp(rig.targetEyeX, clamp(rig.idleTargetX + imuX * 0.72, -1, 1), clamp(dt * 5.0, 0, 1));
      rig.targetEyeY = lerp(rig.targetEyeY, clamp(rig.idleTargetY + imuY * 0.60, -1, 1), clamp(dt * 5.0, 0, 1));
    } else {
      rig.targetEyeX = lerp(rig.targetEyeX, clamp(imuX * 0.75, -1, 1), clamp(dt * 5.5, 0, 1));
      rig.targetEyeY = lerp(rig.targetEyeY, clamp(imuY * 0.62, -1, 1), clamp(dt * 5.5, 0, 1));
    }
    const microX = Math.sin(rig.time * 0.72) * 0.07 + imuX * 0.78;
    const microY = Math.cos(rig.time * 0.54) * 0.05 + imuY * 0.64;
    rig.targetAngleX = clamp(rig.idleTargetX * 0.42 + microX, -1.0, 1.0);
    rig.targetAngleY = clamp(rig.idleTargetY * 0.35 + microY, -0.9, 0.9);
    rig.targetAngleZ = clamp(Math.sin(rig.time * 0.61) * 0.06 + imuX * 0.36, -0.5, 0.5);
  }

  // Smoothly track target eyes -> head -> body (cascading natural timing!)
  const eyeRate = clamp(dt * (rig.touchActive ? 20.0 : 10.0), 0, 1);
  const headRate = clamp(dt * (rig.touchActive ? 10.5 : 4.8), 0, 1);
  const bodyRate = clamp(dt * (rig.touchActive ? 5.2 : 3.2), 0, 1);

  rig.prevAngleX = rig.angleX;
  rig.prevAngleY = rig.angleY;
  rig.angleX = lerp(rig.angleX, clamp(rig.targetAngleX + motionHeadX, -1.15, 1.15), headRate);
  rig.angleY = lerp(rig.angleY, clamp(rig.targetAngleY + moodBiasY + motionHeadY, -1.0, 1.0), headRate);
  rig.angleZ = lerp(rig.angleZ, clamp(rig.targetAngleZ + moodBiasZ + motionHeadZ, -0.7, 0.7), headRate);

  rig.bodyAngleX = lerp(rig.bodyAngleX, rig.angleX * 0.52 + imuX * 0.24, bodyRate);
  rig.bodyAngleZ = lerp(rig.bodyAngleZ, rig.angleZ * 0.42 + imuX * 0.14, bodyRate);
  rig.eyeBallX = lerp(rig.eyeBallX, rig.targetEyeX, eyeRate);
  rig.eyeBallY = lerp(rig.eyeBallY, rig.targetEyeY, eyeRate);

  // Cat ear fold & spring twitch
  const earFoldTarget =
    rig.mood === "shy"
      ? 0.55
      : rig.mood === "sleepy"
        ? 0.32
        : rig.mood === "surprised"
          ? -0.24
          : 0.0;
  rig.earFold = lerp(rig.earFold, earFoldTarget, clamp(dt * 8.0, 0, 1));
  stepSpringInPlace(rig.earTwitch, rig.earTwitchV, 0, 210, 14, dt);
  rig.earTwitch = sVal;
  rig.earTwitchV = sVel;

  // Natural blinking + independent L/R eyelid targets for expressions (real Wink!)
  let baseLeftOpen = 1.0;
  let baseRightOpen = 1.0;
  if (rig.mood === "sleepy") {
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
  if (rig.mood !== "happy" && rig.mood !== "sleepy") {
    rig.blinkTimer -= dt;
    if (rig.blinkTimer <= 0 && rig.blinkPhase === 0) {
      rig.blinkPhase = 0.001;
      rig.blinkTimer = 2.6 + (Math.sin(rig.time * 5.7) + 1.0) * 1.4;
    }
    if (rig.blinkPhase > 0) {
      rig.blinkPhase += dt * 7.2;
      if (rig.blinkPhase >= 1.0) {
        rig.blinkPhase = 0;
      } else {
        const s = Math.sin(rig.blinkPhase * Math.PI);
        blinkMult = 1.0 - s * 0.96;
      }
    }
  } else {
    rig.blinkPhase = 0;
  }

  const eyeOpenRate = clamp(dt * 18.0, 0, 1);
  rig.leftEyeOpen = lerp(rig.leftEyeOpen, baseLeftOpen * blinkMult, eyeOpenRate);
  rig.rightEyeOpen = lerp(
    rig.rightEyeOpen,
    rig.mood === "wink" ? baseRightOpen : baseRightOpen * blinkMult,
    eyeOpenRate,
  );
  const smileTarget = rig.mood === "happy" ? 1.0 : rig.mood === "wink" ? 0.55 : 0.0;
  rig.eyeSmile = lerp(rig.eyeSmile, smileTarget, clamp(dt * 10.0, 0, 1));

  // Mouth & blush targets
  const mouthOpenTarget =
    rig.mood === "surprised"
      ? 0.85
      : rig.mood === "happy"
        ? 0.45
        : rig.mood === "wink"
          ? 0.30
          : 0.04 + rig.breath * 0.05;
  const mouthFormTarget =
    rig.mood === "happy"
      ? 0.95
      : rig.mood === "wink"
        ? 0.80
        : rig.mood === "shy"
          ? -0.35
          : rig.mood === "surprised"
            ? -0.20
            : 0.18;
  const blushTarget =
    rig.mood === "shy"
      ? 0.88
      : rig.mood === "happy"
        ? 0.52
        : rig.mood === "wink"
          ? 0.35
          : rig.mood === "sleepy"
            ? 0.22
            : 0.0;

  rig.mouthOpenY = lerp(rig.mouthOpenY, mouthOpenTarget, clamp(dt * 11.0, 0, 1));
  rig.mouthForm = lerp(rig.mouthForm, mouthFormTarget, clamp(dt * 10.0, 0, 1));
  rig.blush = lerp(rig.blush, blushTarget, clamp(dt * 7.0, 0, 1));

  // Bounce spring
  stepSpringInPlace(rig.bounceY, rig.bounceYV, 0, 180, 14, dt);
  rig.bounceY = sVal;
  rig.bounceYV = sVel;

  // 3-segment chained hair spring pendulums driven by head velocity + IMU gravity + wind
  const headVelX = clamp((rig.angleX - rig.prevAngleX) / dt, -14, 14);
  const ps = rig.physicsStrength;
  const idleBreeze = Math.sin(rig.time * 1.35) * 0.065 + motionWind * 1.15;
  const hairDrive = clamp((-headVelX * 0.18 + imuX * 0.65 + idleBreeze) * ps, -1.45, 1.45);

  stepSpringInPlace(rig.hairL0, rig.hairL0V, hairDrive * 0.72, 130, 11.5, dt);
  rig.hairL0 = sVal; rig.hairL0V = sVel;
  stepSpringInPlace(rig.hairL1, rig.hairL1V, rig.hairL0 * 1.15 - rig.hairL0V * 0.05, 88, 9.2, dt);
  rig.hairL1 = sVal; rig.hairL1V = sVel;
  stepSpringInPlace(rig.hairL2, rig.hairL2V, rig.hairL1 * 1.18 - rig.hairL1V * 0.06, 56, 7.6, dt);
  rig.hairL2 = sVal; rig.hairL2V = sVel;

  const hairDriveR = hairDrive + Math.sin(rig.time * 1.7 + 1.1) * 0.045 * ps;
  stepSpringInPlace(rig.hairR0, rig.hairR0V, hairDriveR * 0.72, 126, 11.2, dt);
  rig.hairR0 = sVal; rig.hairR0V = sVel;
  stepSpringInPlace(rig.hairR1, rig.hairR1V, rig.hairR0 * 1.15 - rig.hairR0V * 0.05, 84, 9.0, dt);
  rig.hairR1 = sVal; rig.hairR1V = sVel;
  stepSpringInPlace(rig.hairR2, rig.hairR2V, rig.hairR1 * 1.18 - rig.hairR1V * 0.06, 54, 7.4, dt);
  rig.hairR2 = sVal; rig.hairR2V = sVel;

  stepSpringInPlace(rig.hairB0, rig.hairB0V, hairDrive * 0.62, 108, 10.5, dt);
  rig.hairB0 = sVal; rig.hairB0V = sVel;
  stepSpringInPlace(rig.hairB1, rig.hairB1V, rig.hairB0 * 1.16 - rig.hairB0V * 0.05, 72, 8.4, dt);
  rig.hairB1 = sVal; rig.hairB1V = sVel;
  stepSpringInPlace(rig.hairB2, rig.hairB2V, rig.hairB1 * 1.20 - rig.hairB1V * 0.06, 46, 6.8, dt);
  rig.hairB2 = sVal; rig.hairB2V = sVel;

  stepSpringInPlace(rig.bangs, rig.bangsV, hairDrive * 0.56, 175, 13.5, dt);
  rig.bangs = sVal; rig.bangsV = sVel;

  const ahogeTarget = clamp((hairDrive * 0.95 + Math.sin(rig.time * 2.4) * 0.14) * ps, -1.45, 1.45);
  stepSpringInPlace(rig.ahoge, rig.ahogeV, ahogeTarget, 155, 8.8, dt);
  rig.ahoge = sVal; rig.ahogeV = sVel;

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
    explode: rig.explode,
    headBaseBytes: slots[2]!.bytes,
    eyeLashBytes: slots[6]!.bytes,
    hairLeftBytes: slots[8]!.bytes,
    accessoryBytes: slots[11]!.bytes,
  };
}
