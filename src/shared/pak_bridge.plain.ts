/**
 * Plain JS hardware bridge & texture handle resolver (Perceus-UI D18 Outlet).
 *
 * Connects to `m5stack-firmware/programs/stopwatch/main/services.c` &
 * `m5_pocket_app/src/input.c`:
 *   - Raw zero-slop hardware touch: `pointerX`, `pointerY`, `pointerDown`
 *   - BMI270 6-axis IMU: `accelX/Y/Z` (g) and `gyroX/Y/Z` (dps)
 *   - RX8130 RTC & PMIC: `hour`, `minute`, `batteryLevel`, `charging`
 *   - Haptics & audio: `vibrate <ms> <strength>`, `tone <hz> <seconds>`
 */

import {
  L2D_BRIDGE_DESC_FLOATS,
  L2D_LAYER_COUNT,
  L2D_MAX_LAYERS,
  L2D_MAX_TEX_SLOTS,
  L2D_PAK_VERSION,
  createEmptyMeshLayer,
  decodeBridgeLayerDesc,
  decodeBridgeMeshArray,
  rigConfigFromFloats,
  type CharacterMeshLayer,
  type CharacterPackSpec,
  type LayerDesc,
} from "../live2d/character_pack.plain";

const PAK_MAGIC = 0x4b504344; // 'DCPK' LE
const PAK_VERSION = 1;
const PAK_HEADER_SIZE = 32;
const PAK_ENTRY_SIZE = 24;
const IMG_PREFIX = "ui:img.";
const SIM_TEXTURES: readonly string[] = [
  "images/mika_hair_back.png",
  "images/mika_body.png",
  "images/mika_head_base.png",
  "images/mika_blush.png",
  "images/mika_eye_sclera.png",
  "images/mika_eye_iris.png",
  "images/mika_eye_lash.png",
  "images/mika_eyes_happy.png",
  "images/mika_eyes_blink.png",
  "images/mika_mouth_calm.png",
  "images/mika_mouth_happy.png",
  "images/mika_mouth_surprised.png",
  "images/mika_mouth_shy.png",
  "images/mika_hair_left.png",
  "images/mika_hair_right.png",
  "images/mika_hair_front.png",
  "images/mika_accessory.png",
  "images/particle_heart.png",
  "images/particle_star.png",
];
const SIM_TEXTURE_BASE = 100;

export interface HostUiApi {
  createNode?: (nodeType: number) => number;
  destroyNode?: (id: number) => void;
  insertBefore?: (parent: number, child: number, anchorOr0: number) => void;
  removeChild?: (parent: number, child: number) => void;
  setStyle?: (id: number, styleId: number) => void;
  setProp?: (id: number, propId: number, value: number) => void;
  setText?: (id: number, str: string) => void;
  setImage?: (id: number, texHandle: number) => void;
  hitTest?: (x: number, y: number) => number;
  loadFontAtlas?: (buf: Uint8Array) => boolean;
  freeTexture?: (handle: number) => void;
  uploadTexture?: (buf: Uint8Array, w: number, h: number, psm: number) => number;
  uploadImgEntry?: (buf: Uint8Array) => number;
  setMesh?: (id: number, texHandle: number, data: Uint8Array | ArrayBuffer) => void;
  setMeshCage?: (
    id: number,
    texHandle: number,
    spec: Uint8Array | ArrayBuffer,
    params: Uint8Array | ArrayBuffer,
  ) => void;
  __textures?: Record<string, number>;
  __pui_textures?: Record<string, number>;
}

interface HostM5Api {
  sync?: (
    setNum?: (name: string, val: unknown) => void,
    setTxt?: (name: string, val: unknown) => void,
    setArr?: (name: string, val: unknown) => void,
  ) => void;
  request?: (cmd: string) => void;
  textures?: (bind: (name: string, handle: number) => void) => void;
}

interface Live2DHwState {
  bridged: boolean;
  hour: number;
  minute: number;
  second: number;
  batteryPct: number;
  charging: boolean;
  ax: number;
  ay: number;
  az: number;
  gx: number;
  gy: number;
  gz: number;
  hasImu: boolean;
  peakHz: number;
  voiceLevel: number;
  spectrum: number[];
  pointerDown: boolean;
  pointerX: number;
  pointerY: number;
  hasPointer: boolean;
  // Front-camera face tracking (Tab5 SC2356/SC202CS + ESP-DL human_face_detect)
  faceReady: boolean;
  faceDetected: boolean;
  faceX: number;
  faceY: number;
  faceRoll: number;
  faceSize: number;
  // Multi-character pack bridge state (from firmware / simulator)
  charCount: number;
  charIndex: number;
  charGen: number;
  charAppliedGen: number;
  charBuiltin: boolean;
  charVersion: number;
  charLayerCount: number;
  charId: string;
  charName: string;
  charApActive: boolean;
  charApSsid: string;
  charApUrl: string;
  charApMsg: string;
  hasBridgeCharData: boolean;
  // Pull-on-Demand Sync & Dynamic Scene / Motion bridge state
  syncState: string; // "idle" | "wifi_qr" | "connecting" | "syncing" | "ok" | "error"
  syncMsg: string;
  syncQr: string;
  syncWifiSsid: string;
  syncHasWifi: boolean;
  sceneGen: number;
  sceneCount: number;
  sceneIndex: number;
  sceneId: string;
  sceneName: string;
  sceneBgTex: number;
  sceneFgTex: number;
  motCount: number;
}

const hwState: Live2DHwState = {
  bridged: false,
  hour: 10,
  minute: 30,
  second: 0,
  batteryPct: 88,
  charging: false,
  ax: 0,
  ay: 0,
  az: 1,
  gx: 0,
  gy: 0,
  gz: 0,
  hasImu: false,
  peakHz: 0,
  voiceLevel: 0,
  spectrum: [],
  pointerDown: false,
  pointerX: 233,
  pointerY: 233,
  hasPointer: false,
  faceReady: false,
  faceDetected: false,
  faceX: 0,
  faceY: 0,
  faceRoll: 0,
  faceSize: 0,
  charCount: 1,
  charIndex: 0,
  charGen: 0,
  charAppliedGen: 0,
  charBuiltin: true,
  charVersion: 1,
  charLayerCount: L2D_LAYER_COUNT,
  charId: "mika",
  charName: "Mika",
  charApActive: false,
  charApSsid: "",
  charApUrl: "http://192.168.4.1",
  charApMsg: "",
  hasBridgeCharData: false,
  syncState: "idle",
  syncMsg: "",
  syncQr: "",
  syncWifiSsid: "",
  syncHasWifi: false,
  sceneGen: 0,
  sceneCount: 0,
  sceneIndex: 0,
  sceneId: "",
  sceneName: "",
  sceneBgTex: -1,
  sceneFgTex: -1,
  motCount: 0,
};

let bridgeRigFloats: number[] | null = null;
let bridgeTexHandles: number[] | null = null;
let bridgeLayerDescs: number[] | null = null;
const bridgeRawMeshes: (number[] | null)[] = new Array(L2D_MAX_LAYERS).fill(null);

let texturesBooted = false;
const resolvedTextures: Record<string, number> = {};

function readAscii(u8: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(u8[off + i]!);
  }
  return out;
}

export function getHostUi(): HostUiApi | undefined {
  return (globalThis as { ui?: HostUiApi }).ui;
}

function getM5(): HostM5Api | undefined {
  return (globalThis as { m5?: HostM5Api }).m5;
}

function registerTextureAlias(name: string, handle: number): void {
  if (typeof handle !== "number" || handle < 0) return;
  const clean = name.startsWith(IMG_PREFIX) ? name.slice(IMG_PREFIX.length) : name;
  const base = clean.startsWith("images/") ? clean.slice("images/".length) : clean;
  resolvedTextures[base] = handle;
  resolvedTextures[`images/${base}`] = handle;
  resolvedTextures[clean] = handle;
  const ui = getHostUi();
  if (ui) {
    if (!ui.__pui_textures) ui.__pui_textures = {};
    ui.__pui_textures[base] = handle;
    ui.__pui_textures[`images/${base}`] = handle;
  }
}

export function bootLive2DTextures(): number {
  const ui = getHostUi();
  if (!ui) return 0;
  let count = 0;

  if (ui.__textures) {
    for (const key in ui.__textures) {
      const h = ui.__textures[key];
      if (typeof h === "number" && h >= 0) {
        registerTextureAlias(key, h);
        count++;
      }
    }
  }

  if (ui.__pui_textures) {
    for (const key in ui.__pui_textures) {
      const h = ui.__pui_textures[key];
      if (typeof h === "number" && h >= 0) {
        registerTextureAlias(key, h);
        count++;
      }
    }
  }

  const m5 = getM5();
  if (m5 && typeof m5.textures === "function") {
    try {
      m5.textures((name: string, handle: number) => {
        if (typeof handle === "number" && handle >= 0) {
          registerTextureAlias(name, handle);
          count++;
        }
      });
    } catch {
      // Ignore host bridge error
    }
  }

  if (!texturesBooted && count === 0) {
    texturesBooted = true;
    const rawPak = (globalThis as { __pak?: Uint8Array | ArrayBuffer }).__pak;
    if (rawPak) {
      const bytes = rawPak instanceof Uint8Array ? rawPak : new Uint8Array(rawPak);
      if (bytes.byteLength >= PAK_HEADER_SIZE) {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const magic = dv.getUint32(0, true);
        const ver = dv.getUint32(4, true);
        const entryCount = dv.getUint32(8, true);
        const dirOff = dv.getUint32(12, true);
        const strOff = dv.getUint32(16, true);
        const dataOff = dv.getUint32(20, true);
        if (magic === PAK_MAGIC && ver === PAK_VERSION) {
          for (let i = 0; i < entryCount; i++) {
            const eOff = dirOff + i * PAK_ENTRY_SIZE;
            if (eOff + PAK_ENTRY_SIZE > bytes.byteLength) break;
            const nameOff = dv.getUint32(eOff, true);
            const nameLen = dv.getUint32(eOff + 4, true);
            const payloadOff = dv.getUint32(eOff + 8, true);
            const payloadLen = dv.getUint32(eOff + 12, true);
            const key = readAscii(bytes, strOff + nameOff, nameLen);
            if (!key.startsWith(IMG_PREFIX)) continue;
            const entryStart = dataOff + payloadOff;
            if (entryStart + payloadLen > bytes.byteLength) continue;
            const slice = bytes.subarray(entryStart, entryStart + payloadLen);
            let handle = -1;
            if (typeof ui.uploadImgEntry === "function") {
              handle = ui.uploadImgEntry(slice);
            }
            if (handle >= 0) {
              registerTextureAlias(key, handle);
              count++;
            }
          }
        }
      }
    } else if (count === 0) {
      for (let i = 0; i < SIM_TEXTURES.length; i++) {
        registerTextureAlias(SIM_TEXTURES[i]!, SIM_TEXTURE_BASE + i);
        count++;
      }
    }
  } else if (count > 0) {
    texturesBooted = true;
  }

  return count;
}

export function resolveTextureHandle(filename: string): number {
  let h = resolvedTextures[filename];
  if (typeof h === "number" && h >= 0) return h;
  bootLive2DTextures();
  h = resolvedTextures[filename];
  return typeof h === "number" && h >= 0 ? h : -1;
}

export function resetTextureBridge(): void {
  texturesBooted = false;
  for (const k in resolvedTextures) {
    delete resolvedTextures[k];
  }
  hwState.ax = 0;
  hwState.ay = 0;
  hwState.az = 1;
  hwState.gx = 0;
  hwState.gy = 0;
  hwState.gz = 0;
  hwState.batteryPct = 88;
  hwState.charging = false;
  hwState.hour = 10;
  hwState.minute = 30;
  hwState.second = 0;
  hwState.hasImu = false;
  hwState.pointerDown = false;
  hwState.hasPointer = false;
  hwState.faceReady = false;
  hwState.faceDetected = false;
  hwState.faceX = 0;
  hwState.faceY = 0;
  hwState.faceRoll = 0;
  hwState.faceSize = 0;
  hwState.charCount = 1;
  hwState.charIndex = 0;
  hwState.charGen = 0;
  hwState.charAppliedGen = 0;
  hwState.charBuiltin = true;
  hwState.charId = "mika";
  hwState.charName = "Mika";
  hwState.charApActive = false;
  hwState.charApSsid = "";
  hwState.charApUrl = "http://192.168.4.1";
  hwState.charApMsg = "";
  hwState.hasBridgeCharData = false;
  hwState.charVersion = 1;
  hwState.charLayerCount = L2D_LAYER_COUNT;
  bridgeRigFloats = null;
  bridgeTexHandles = null;
  bridgeLayerDescs = null;
  for (let i = 0; i < L2D_MAX_LAYERS; i++) {
    bridgeRawMeshes[i] = null;
  }
}

// Single hoisted zero-alloc callbacks for m5.sync!
function onBridgeNumber(name: string, raw: unknown): void {
  const v = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(v)) return;
  if (name === "pointerX") {
    hwState.pointerX = v;
    hwState.hasPointer = true;
  } else if (name === "pointerY") {
    hwState.pointerY = v;
    hwState.hasPointer = true;
  } else if (name === "pointerDown") {
    hwState.pointerDown = v > 0.5;
    hwState.hasPointer = true;
  } else if (name === "accelX" || name === "imuX") {
    hwState.ax = v < -2 ? -2 : v > 2 ? 2 : v;
    hwState.hasImu = true;
  } else if (name === "accelY" || name === "imuY") {
    hwState.ay = v < -2 ? -2 : v > 2 ? 2 : v;
    hwState.hasImu = true;
  } else if (name === "accelZ" || name === "imuZ") {
    hwState.az = v < -2 ? -2 : v > 2 ? 2 : v;
    hwState.hasImu = true;
  } else if (name === "gyroX") {
    hwState.gx = v;
    hwState.hasImu = true;
  } else if (name === "gyroY") {
    hwState.gy = v;
    hwState.hasImu = true;
  } else if (name === "gyroZ") {
    hwState.gz = v;
    hwState.hasImu = true;
  } else if (name === "hour") {
    hwState.hour = v < 0 ? 0 : v > 23 ? 23 : v | 0;
  } else if (name === "minute") {
    hwState.minute = v < 0 ? 0 : v > 59 ? 59 : v | 0;
  } else if (name === "second") {
    hwState.second = v < 0 ? 0 : v > 59 ? 59 : v | 0;
  } else if (name === "peakHz") {
    hwState.peakHz = v < 0 ? 0 : v;
  } else if (name === "voiceLevel") {
    hwState.voiceLevel = v < 0 ? 0 : v > 1 ? 1 : v;
  } else if (name === "batteryLevel" || name === "batteryPct" || name === "battery") {
    hwState.batteryPct = v < 0 ? 0 : v > 100 ? 100 : Math.round(v);
  } else if (name === "charging") {
    hwState.charging = v > 0.5;
  } else if (name === "charCount") {
    hwState.charCount = Math.max(1, v | 0);
  } else if (name === "charIndex") {
    hwState.charIndex = Math.max(0, v | 0);
  } else if (name === "charGen") {
    hwState.charGen = v | 0;
  } else if (name === "charBuiltin") {
    hwState.charBuiltin = v > 0.5;
  } else if (name === "charVersion") {
    hwState.charVersion = Math.max(1, v | 0);
  } else if (name === "charLayerCount") {
    hwState.charLayerCount = Math.max(1, Math.min(L2D_MAX_LAYERS, v | 0));
  } else if (name === "charApActive") {
    hwState.charApActive = v > 0.5;
  } else if (name === "syncHasWifi") {
    hwState.syncHasWifi = v > 0.5;
  } else if (name === "sceneGen") {
    hwState.sceneGen = v | 0;
  } else if (name === "sceneCount") {
    hwState.sceneCount = Math.max(0, v | 0);
  } else if (name === "sceneIndex") {
    hwState.sceneIndex = Math.max(0, v | 0);
  } else if (name === "sceneBgTex") {
    hwState.sceneBgTex = v | 0;
  } else if (name === "sceneFgTex") {
    hwState.sceneFgTex = v | 0;
  } else if (name === "motCount") {
    hwState.motCount = Math.max(0, v | 0);
  } else if (name === "faceReady") {
    hwState.faceReady = v > 0.5;
  } else if (name === "faceDetected") {
    hwState.faceDetected = v > 0.5;
  } else if (name === "faceX") {
    hwState.faceX = v < -1 ? -1 : v > 1 ? 1 : v;
  } else if (name === "faceY") {
    hwState.faceY = v < -1 ? -1 : v > 1 ? 1 : v;
  } else if (name === "faceRoll") {
    hwState.faceRoll = v < -1 ? -1 : v > 1 ? 1 : v;
  } else if (name === "faceSize") {
    hwState.faceSize = v < 0 ? 0 : v > 1 ? 1 : v;
  }
}

function onBridgeText(name: string, raw: unknown): void {
  if (typeof raw !== "string") return;
  if (name === "charId") {
    hwState.charId = raw || "mika";
  } else if (name === "syncState") {
    hwState.syncState = raw || "idle";
  } else if (name === "syncMsg") {
    hwState.syncMsg = raw;
  } else if (name === "syncQr") {
    hwState.syncQr = raw;
  } else if (name === "syncWifiSsid") {
    hwState.syncWifiSsid = raw;
  } else if (name === "sceneId") {
    hwState.sceneId = raw;
  } else if (name === "sceneName") {
    hwState.sceneName = raw;
  } else if (name === "charName") {
    hwState.charName = raw || "Mika";
  } else if (name === "charApSsid") {
    hwState.charApSsid = raw;
  } else if (name === "charApUrl") {
    hwState.charApUrl = raw || "http://192.168.4.1";
  } else if (name === "charApMsg") {
    hwState.charApMsg = raw;
  }
}

function onBridgeArray(name: string, raw: unknown): void {
  if (!raw || typeof (raw as ArrayLike<number>).length !== "number") return;
  const arr = raw as ArrayLike<number>;
  if (name === "charRig") {
    bridgeRigFloats = Array.isArray(raw) ? (raw as number[]) : Array.from(arr, (v) => Number(v ?? 0));
    hwState.hasBridgeCharData = true;
  } else if (name === "charTexHandles") {
    const copy: number[] = new Array(L2D_MAX_TEX_SLOTS).fill(-1);
    const n = arr.length < L2D_MAX_TEX_SLOTS ? arr.length : L2D_MAX_TEX_SLOTS;
    for (let i = 0; i < n; i++) copy[i] = Math.round(Number(arr[i] ?? -1));
    bridgeTexHandles = copy;
    hwState.hasBridgeCharData = true;
  } else if (name === "charLayerDescs") {
    bridgeLayerDescs = Array.isArray(raw) ? (raw as number[]) : Array.from(arr, (v) => Number(v ?? 0));
    hwState.hasBridgeCharData = true;
  } else if (name === "spectrum") {
    const n = arr.length;
    if (hwState.spectrum.length !== n) hwState.spectrum = new Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const val = Number(arr[i] ?? 0);
      hwState.spectrum[i] = val;
      sum += val;
    }
    if (n > 0) hwState.voiceLevel = Math.min(1, Math.max(0, sum / n));
  } else if (name.startsWith("charMesh")) {
    const idx = Number(name.slice(8));
    if (Number.isInteger(idx) && idx >= 0 && idx < L2D_MAX_LAYERS) {
      bridgeRawMeshes[idx] = Array.isArray(raw) ? (raw as number[]) : Array.from(arr, (v) => Number(v ?? 0));
      hwState.hasBridgeCharData = true;
    }
  }
}

export function syncHardwareSensors(): boolean {
  const m5 = getM5();
  if (!m5 || typeof m5.sync !== "function") {
    return false;
  }
  hwState.bridged = true;
  try {
    m5.sync(onBridgeNumber, onBridgeText, onBridgeArray);
  } catch {
    return false;
  }
  return true;
}

export interface BridgeCharacterUpdate {
  readonly isBuiltInDefault: boolean;
  readonly pack: CharacterPackSpec | null;
  readonly texHandles: readonly number[] | null;
  readonly id: string;
  readonly name: string;
  readonly index: number;
  readonly count: number;
}

/**
 * Consume a pending character switch published by firmware/simulator via `m5.sync`.
 * Returns `null` when no new generation has arrived since the last check.
 */
export function consumeBridgeCharacterUpdate(): BridgeCharacterUpdate | null {
  if (hwState.charGen === hwState.charAppliedGen) {
    return null;
  }
  hwState.charAppliedGen = hwState.charGen;

  // Built-in default character (Mika) must ALWAYS clear stale external handles/rig
  // from a previously active `.l2d.pak` (e.g. switching Sora -> Mika)!
  if (
    hwState.charBuiltin ||
    (hwState.charIndex === 0 && hwState.charId === "mika") ||
    !hwState.hasBridgeCharData ||
    !bridgeRigFloats
  ) {
    bridgeRigFloats = null;
    bridgeTexHandles = null;
    bridgeLayerDescs = null;
    hwState.hasBridgeCharData = false;
    return {
      isBuiltInDefault: true,
      pack: null,
      texHandles: null,
      id: hwState.charId || "mika",
      name: hwState.charName || "Mika",
      index: hwState.charIndex,
      count: hwState.charCount,
    };
  }

  const rig = rigConfigFromFloats(bridgeRigFloats);
  const hasV2Descs =
    hwState.charVersion >= 2 &&
    bridgeLayerDescs !== null &&
    bridgeLayerDescs.length >= L2D_BRIDGE_DESC_FLOATS;
  const count = hasV2Descs
    ? Math.max(1, Math.min(L2D_MAX_LAYERS, hwState.charLayerCount))
    : L2D_LAYER_COUNT;
  const meshes: CharacterMeshLayer[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const raw = bridgeRawMeshes[i];
    bridgeRawMeshes[i] = null;
    const descOverride: LayerDesc | undefined =
      hasV2Descs && bridgeLayerDescs!.length >= (i + 1) * L2D_BRIDGE_DESC_FLOATS
        ? decodeBridgeLayerDesc(bridgeLayerDescs!, i)
        : undefined;
    meshes[i] = raw
      ? decodeBridgeMeshArray(i, raw, descOverride, rig)
      : createEmptyMeshLayer(i);
  }
  for (let i = count; i < L2D_MAX_LAYERS; i++) {
    bridgeRawMeshes[i] = null;
  }
  const texHandlesOut = bridgeTexHandles;
  bridgeRigFloats = null;
  bridgeTexHandles = null;
  bridgeLayerDescs = null;
  hwState.hasBridgeCharData = false;

  const textureNames: string[] = new Array(L2D_MAX_TEX_SLOTS).fill("");
  for (let i = 0; i < L2D_MAX_TEX_SLOTS; i++) {
    textureNames[i] = `${hwState.charId}_slot_${i}`;
  }

  return {
    isBuiltInDefault: false,
    pack: {
      id: hwState.charId || "custom",
      name: hwState.charName || hwState.charId || "Custom",
      version: hasV2Descs ? hwState.charVersion : L2D_PAK_VERSION,
      scale2x: false,
      rig,
      meshes,
      textureNames,
    },
    texHandles: texHandlesOut,
    id: hwState.charId || "custom",
    name: hwState.charName || "Custom",
    index: hwState.charIndex,
    count: hwState.charCount,
  };
}

export function hwCharCount(): number {
  return hwState.charCount | 0;
}

export function hwCharIndex(): number {
  return hwState.charIndex | 0;
}

export function hwCharName(): string {
  return hwState.charName;
}

export function hwCharApActive(): boolean {
  return hwState.charApActive;
}

export function hwCharApSsid(): string {
  return hwState.charApSsid;
}

export function hwCharApUrl(): string {
  return hwState.charApUrl;
}

export function hwCharApMsg(): string {
  return hwState.charApMsg;
}

export function hwCharRequest(cmd: string): boolean {
  const m5 = getM5();
  if (!m5 || typeof m5.request !== "function") return false;
  try {
    m5.request(cmd);
    return true;
  } catch {
    return false;
  }
}

export function hwHour(): number {
  return hwState.hour | 0;
}

export function hwMinute(): number {
  return hwState.minute | 0;
}

export function hwBatteryPct(): number {
  return hwState.batteryPct | 0;
}

export function hwCharging(): boolean {
  return hwState.charging;
}

export function hwAccelX(): number {
  return hwState.ax;
}

export function hwAccelY(): number {
  return hwState.ay;
}

export function hwAccelZ(): number {
  return hwState.az;
}

export function hwGyroX(): number {
  return hwState.gx;
}

export function hwGyroY(): number {
  return hwState.gy;
}

export function hwGyroZ(): number {
  return hwState.gz;
}

export function hwHasImu(): boolean {
  return hwState.hasImu;
}

export function hwSecond(): number {
  return hwState.second;
}

export function hwPeakHz(): number {
  return hwState.peakHz;
}

export function hwVoiceLevel(): number {
  return hwState.voiceLevel;
}

export function hwSpectrum(): readonly number[] {
  return hwState.spectrum;
}

export function hwSyncState(): string {
  return hwState.syncState;
}

export function hwSyncMsg(): string {
  return hwState.syncMsg;
}

export function hwSyncQr(): string {
  return hwState.syncQr;
}

export function hwSyncWifiSsid(): string {
  return hwState.syncWifiSsid;
}

export function hwSyncHasWifi(): boolean {
  return hwState.syncHasWifi;
}

export function hwSyncRequest(cmd: string): boolean {
  return hwCharRequest(cmd);
}

export function hwSceneBgTex(): number {
  return hwState.sceneBgTex;
}

export function hwSceneFgTex(): number {
  return hwState.sceneFgTex;
}

export function hwSceneName(): string {
  return hwState.sceneName;
}

export function hwSceneGen(): number {
  return hwState.sceneGen;
}

export function hwSceneCount(): number {
  return hwState.sceneCount;
}

export function hwMotCount(): number {
  return hwState.motCount;
}

export function hwPointerActive(): boolean {
  return hwState.hasPointer && hwState.pointerDown;
}

export function hwPointerX(): number {
  return hwState.pointerX;
}

export function hwPointerY(): number {
  return hwState.pointerY;
}

export function hwHasPointerBridge(): boolean {
  return hwState.hasPointer;
}

export function hwFaceReady(): boolean {
  return hwState.faceReady;
}

export function hwFaceDetected(): boolean {
  return hwState.faceDetected;
}

export function hwFaceX(): number {
  return hwState.faceX;
}

export function hwFaceY(): number {
  return hwState.faceY;
}

export function hwFaceRoll(): number {
  return hwState.faceRoll;
}

export function hwFaceSize(): number {
  return hwState.faceSize;
}

export function hwFaceRequest(enabled: boolean): boolean {
  return hwCharRequest(enabled ? "face on" : "face off");
}

export function hwVibrate(ms: number, strength = 55): void {
  const m5 = getM5();
  if (!m5 || typeof m5.request !== "function") return;
  try {
    // Matches `m5stack-firmware/programs/stopwatch/main/services.c`: `vibrate <ms> <strength>`
    const dur = Math.max(8, Math.min(120, ms | 0));
    const amp = Math.max(10, Math.min(100, strength | 0));
    m5.request(`vibrate ${dur} ${amp}`);
  } catch {
    // Ignore unsupported host
  }
}

export function hwTone(freqHz: number, durationSec = 0.025): void {
  const m5 = getM5();
  if (!m5 || typeof m5.request !== "function") return;
  try {
    // Matches `m5stack-firmware/programs/stopwatch/main/services.c`: `tone <hz> <seconds>`
    const hz = Math.max(200, Math.min(4000, freqHz | 0));
    const sec = Math.max(0.01, Math.min(0.25, durationSec));
    m5.request(`tone ${hz} ${sec}`);
  } catch {
    // Ignore unsupported host
  }
}
