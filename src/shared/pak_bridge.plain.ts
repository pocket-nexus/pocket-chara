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

const PAK_MAGIC = 0x4b504344; // 'DCPK' LE
const PAK_VERSION = 1;
const PAK_HEADER_SIZE = 32;
const PAK_ENTRY_SIZE = 24;
const IMG_PREFIX = "ui:img.";
const SIM_TEXTURES: readonly string[] = [
  "mika_hair_back.png",
  "mika_body.png",
  "mika_head_base.png",
  "mika_blush.png",
  "mika_eye_sclera.png",
  "mika_eye_iris.png",
  "mika_eye_lash.png",
  "mika_eyes_happy.png",
  "mika_eyes_blink.png",
  "mika_mouth_calm.png",
  "mika_mouth_happy.png",
  "mika_mouth_surprised.png",
  "mika_mouth_shy.png",
  "mika_hair_left.png",
  "mika_hair_right.png",
  "mika_hair_front.png",
  "mika_accessory.png",
  "particle_heart.png",
  "particle_star.png",
];
const SIM_TEXTURE_BASE = 100;

export interface HostUiApi {
  uploadTexture?: (buf: Uint8Array, w: number, h: number, psm: number) => number;
  uploadImgEntry?: (buf: Uint8Array) => number;
  setMesh?: (id: number, texHandle: number, data: Uint8Array | ArrayBuffer) => void;
  setProp?: (id: number, propId: number, value: number) => void;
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
  batteryPct: number;
  charging: boolean;
  ax: number;
  ay: number;
  az: number;
  gx: number;
  gy: number;
  gz: number;
  hasImu: boolean;
  pointerDown: boolean;
  pointerX: number;
  pointerY: number;
  hasPointer: boolean;
}

const hwState: Live2DHwState = {
  bridged: false,
  hour: 10,
  minute: 30,
  batteryPct: 88,
  charging: false,
  ax: 0,
  ay: 0,
  az: 1,
  gx: 0,
  gy: 0,
  gz: 0,
  hasImu: false,
  pointerDown: false,
  pointerX: 233,
  pointerY: 233,
  hasPointer: false,
};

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
  hwState.hasImu = false;
  hwState.pointerDown = false;
  hwState.hasPointer = false;
}

// Single hoisted zero-alloc callback for m5.sync!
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
  } else if (name === "batteryLevel" || name === "batteryPct" || name === "battery") {
    hwState.batteryPct = v < 0 ? 0 : v > 100 ? 100 : Math.round(v);
  } else if (name === "charging") {
    hwState.charging = v > 0.5;
  }
}

export function syncHardwareSensors(): boolean {
  const m5 = getM5();
  if (!m5 || typeof m5.sync !== "function") {
    return false;
  }
  hwState.bridged = true;
  try {
    m5.sync(onBridgeNumber);
  } catch {
    return false;
  }
  return true;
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

export function hwGyroX(): number {
  return hwState.gx;
}

export function hwGyroY(): number {
  return hwState.gy;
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
