/**
 * Minimal Perceus-UI v1 linear model for Mika Live2D HUD & Controls.
 *
 * All 60 Hz continuous ArtMesh vertex deformation, 3-segment hair pendulums,
 * 2.5D head/body follow, independent L/R eyelid morphing, and IMU tilt run
 * zero-alloc in `src/live2d/engine.plain.ts` via PocketJS `OP.setMesh`.
 *
 * This linear model ONLY holds discrete UI state so 99% of frames perform zero
 * Perceus-UI transactions and zero view reconciliation.
 */

import { tx, type Focus } from "perceus-ui";
import {
  configureLive2DStage,
  consumeLive2DCharacterDirty,
  consumeLive2DHudDirty,
  cycleLive2DMoodCode,
  getActiveLive2DCharacterCount,
  getActiveLive2DCharacterIndex,
  getActiveLive2DCharacterName,
  getLive2DMoodCode,
  live2DQuickTap,
  live2DTouchEnd,
  live2DTouchMove,
  live2DTouchMoveScreen,
  live2DTouchStart,
  live2DTouchStartScreen,
  setLive2DDrawerOpen,
  setLive2DMood,
  setLive2DOptions,
  setLive2DTab5PanelOpen,
  stepLive2DEngine,
  triggerLive2DMotion,
  type Live2DMood,
  type Live2DMotion,
  type Live2DTrackingMode,
} from "../live2d/engine.plain";
import {
  bootLive2DTextures,
  hwBatteryPct,
  hwCharApActive,
  hwCharApSsid,
  hwCharApUrl,
  hwCharRequest,
  hwCharging,
  hwFaceRequest,
  hwHour,
  hwMinute,
  hwTone,
  hwVibrate,
  syncHardwareSensors,
} from "./pak_bridge.plain";

export type DeviceKind = "stopwatch" | "tab5";
export type StageTheme = "tech" | "sakura" | "classroom" | "midnight";
export type TrackingMode = Live2DTrackingMode;

export interface Live2DAppModel {
  device: DeviceKind;
  charName: string;
  charIndex: number;
  charCount: number;
  charApActive: boolean;
  charApSsid: string;
  charApUrl: string;
  mood: Live2DMood;
  theme: StageTheme;
  trackingMode: TrackingMode;
  physicsLevel: number; // 0 = Soft, 1 = Balanced, 2 = Bouncy
  drawerOpen: boolean;
  panelCollapsed: boolean;
  hour: number;
  minute: number;
  batteryPct: number;
  charging: boolean;
}

export function createInitialModel(device: DeviceKind): Live2DAppModel {
  bootLive2DTextures();
  const defaultTracking: TrackingMode = device === "tab5" ? "face" : "imu";
  if (device === "stopwatch") {
    configureLive2DStage(376, 45, 90);
  } else {
    configureLive2DStage(360, 0, 8);
    setLive2DTab5PanelOpen(true);
  }
  setLive2DOptions({ trackingMode: defaultTracking });
  return {
    device,
    charName: `${getActiveLive2DCharacterName()}`,
    charIndex: getActiveLive2DCharacterIndex() | 0,
    charCount: getActiveLive2DCharacterCount() | 0,
    charApActive: false,
    charApSsid: "",
    charApUrl: "http://192.168.4.1",
    mood: "calm",
    theme: "tech",
    trackingMode: defaultTracking,
    physicsLevel: 1,
    drawerOpen: false,
    panelCollapsed: false,
    hour: 10,
    minute: 30,
    batteryPct: 92,
    charging: false,
  };
}

export function themeLabel(theme: StageTheme): string {
  if (theme === "tech") return "Tech";
  if (theme === "sakura") return "Sakura";
  if (theme === "classroom") return "Class";
  return "Black";
}

export function trackingLabel(mode: TrackingMode): string {
  if (mode === "face") return "Face";
  if (mode === "imu") return "IMU";
  return "Off";
}

export function moodFromCode(code: number): Live2DMood {
  if (code === 1) return "happy";
  if (code === 2) return "wink";
  if (code === 3) return "shy";
  if (code === 4) return "surprised";
  if (code === 5) return "sleepy";
  return "calm";
}

export function moodLabel(mood: Live2DMood): string {
  if (mood === "happy") return "Happy";
  if (mood === "wink") return "Wink";
  if (mood === "shy") return "Shy";
  if (mood === "surprised") return "Surprised";
  if (mood === "sleepy") return "Sleepy";
  return "Normal";
}

const syncMoodOnly = tx((m: Live2DAppModel, moodCode: number) => {
  m.mood = moodFromCode(moodCode);
});

const syncCharacterMeta = tx((m: Live2DAppModel, name: string, index: number, count: number) => {
  if (m.charName !== name) m.charName = name;
  if (m.charIndex !== index) m.charIndex = index;
  if (m.charCount !== count) m.charCount = count;
});

/**
 * 60 Hz frame step: runs the zero-alloc Live2D ArtMesh engine and submits
 * deformed vertices via PocketJS `OP.setMesh`.
 */
export function stepAppFrame(m: Focus<Live2DAppModel>, dtMs: number): void {
  stepLive2DEngine(dtMs);
  if (consumeLive2DHudDirty()) {
    syncMoodOnly(m, getLive2DMoodCode() | 0);
  }
  if (consumeLive2DCharacterDirty()) {
    syncCharacterMeta(
      m,
      `${getActiveLive2DCharacterName()}`,
      getActiveLive2DCharacterIndex() | 0,
      getActiveLive2DCharacterCount() | 0,
    );
  }
}

export const syncClockBattery = tx((m: Live2DAppModel) => {
  syncHardwareSensors();
  const h = hwHour() | 0;
  const min = hwMinute() | 0;
  const bat = hwBatteryPct() | 0;
  const chg = Boolean(hwCharging());
  const apActive = Boolean(hwCharApActive());
  const apSsid = `${hwCharApSsid()}`;
  const apUrl = `${hwCharApUrl()}`;
  if (m.hour !== h) m.hour = h;
  if (m.minute !== min) m.minute = min;
  if (m.batteryPct !== bat) m.batteryPct = bat;
  if (m.charging !== chg) m.charging = chg;
  if (m.charApActive !== apActive) m.charApActive = apActive;
  if (m.charApSsid !== apSsid) m.charApSsid = apSsid;
  if (m.charApUrl !== apUrl) m.charApUrl = apUrl;
});

export const switchCharacter = tx((m: Live2DAppModel, dir: number) => {
  // Keep `m` read so Perceus-UI strictly binds this `tx` to EVT_PRESS
  if (m.charCount >= 1) {
    hwCharRequest(dir >= 0 ? "char next" : "char prev");
    hwVibrate(14, 52);
  }
});

export const toggleCharUploadAp = tx((m: Live2DAppModel) => {
  const next = !m.charApActive;
  m.charApActive = next;
  hwCharRequest(next ? "char ap_start" : "char ap_stop");
});

export const selectMood = tx((m: Live2DAppModel, mood: Live2DMood) => {
  setLive2DMood(mood);
  m.mood = mood;
});

export const cycleMood = tx((m: Live2DAppModel, dir: number) => {
  const code = cycleLive2DMoodCode(dir >= 0 ? 1 : -1) | 0;
  m.mood = moodFromCode(code);
});

export const setTrackingMode = tx((m: Live2DAppModel, mode: TrackingMode) => {
  const next: TrackingMode = m.device === "stopwatch" && mode === "face" ? "imu" : mode;
  m.trackingMode = next;
  setLive2DOptions({ trackingMode: next });
  if (m.device === "tab5") {
    hwFaceRequest(next === "face");
  }
});

export const cycleTrackingMode = tx((m: Live2DAppModel) => {
  let next: TrackingMode;
  if (m.device === "tab5") {
    next = m.trackingMode === "face" ? "imu" : m.trackingMode === "imu" ? "off" : "face";
  } else {
    next = m.trackingMode === "imu" ? "off" : "imu";
  }
  m.trackingMode = next;
  setLive2DOptions({ trackingMode: next });
  if (m.device === "tab5") {
    hwFaceRequest(next === "face");
  }
});

export const cyclePhysics = tx((m: Live2DAppModel) => {
  const next = (m.physicsLevel + 1) % 3;
  m.physicsLevel = next;
  const strength = next === 0 ? 0.65 : next === 2 ? 1.45 : 1.0;
  setLive2DOptions({ physicsStrength: strength });
});

export const selectTheme = tx((m: Live2DAppModel, theme: StageTheme) => {
  m.theme = theme;
});

export const cycleTheme = tx((m: Live2DAppModel) => {
  if (m.theme === "tech") m.theme = "sakura";
  else if (m.theme === "sakura") m.theme = "classroom";
  else if (m.theme === "classroom") m.theme = "midnight";
  else m.theme = "tech";
  hwVibrate(12, 36);
});

export const toggleDrawer = tx((m: Live2DAppModel) => {
  m.drawerOpen = !m.drawerOpen;
  setLive2DDrawerOpen(m.drawerOpen);
});

export const toggleTab5Panel = tx((m: Live2DAppModel) => {
  m.panelCollapsed = !m.panelCollapsed;
  setLive2DTab5PanelOpen(!m.panelCollapsed);
});

export const playMotion = tx((m: Live2DAppModel, motion: Live2DMotion) => {
  if (m.device === "stopwatch" && m.drawerOpen) {
    m.drawerOpen = false;
    setLive2DDrawerOpen(false);
  }
  if (motion === "nod") triggerLive2DMotion("nod");
  else if (motion === "tilt") triggerLive2DMotion("tilt");
  else if (motion === "breeze") triggerLive2DMotion("breeze");
  else if (motion === "bounce") triggerLive2DMotion("bounce");
  else if (motion === "fall") triggerLive2DMotion("fall");
  else if (motion === "peek") triggerLive2DMotion("peek");
});

// Pure continuous fingertip gaze/head/body follow (no dragging the sprite!)
export function stageTouchStart(localX: number, localY: number): void {
  live2DTouchStart(+localX, +localY);
}

export function stageTouchMove(localX: number, localY: number): void {
  live2DTouchMove(+localX, +localY);
}

export function stageTouchStartScreen(screenX: number, screenY: number): void {
  live2DTouchStartScreen(+screenX, +screenY);
}

export function stageTouchMoveScreen(screenX: number, screenY: number): void {
  live2DTouchMoveScreen(+screenX, +screenY);
}

export function stageTouchEnd(): void {
  live2DTouchEnd();
}

export const stageQuickTap = tx((m: Live2DAppModel) => {
  if (!m.drawerOpen) {
    live2DQuickTap();
  }
});

export function pad2(n: number): string {
  const v = Math.max(0, n | 0);
  return v < 10 ? `0${v}` : `${v}`;
}
