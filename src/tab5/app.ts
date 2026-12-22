/**
 * M5Stack Tab5 (640x360 logical @2x -> 1280x720 physical, ESP32-P4) — Pure PocketJS `ui.*` App.
 *
 * ZERO Perceus-UI, ZERO SolidJS, ZERO per-frame UI re-renders:
 *   - 360x360 Live2D ArtMesh stage (left-aligned when dock open, centered when hidden)
 *   - Clean collapsible right dock (204px wide) with Character, Mood, Scene, Motions,
 *     Face/IMU Tracking, and Sync controls.
 */

import {
  bindLive2DNodes,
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
  live2DTouchStart,
  setLive2DButtonState,
  setLive2DDeviceMeta,
  setLive2DOptions,
  setLive2DTab5PanelOpen,
  stepLive2DEngine,
  triggerLive2DMotionById,
} from "../live2d/engine.plain";
import { L2D_MAX_LAYERS } from "../live2d/character_pack.plain";
import {
  bootLive2DTextures,
  hwBatteryPct,
  hwCharRequest,
  hwCharging,
  hwFaceRequest,
  hwHour,
  hwMinute,
  hwSyncRequest,
  hwVibrate,
  resolveTextureHandle,
  syncHardwareSensors,
} from "../shared/pak_bridge.plain";
import {
  ALIGN,
  BTN,
  FONT,
  JUSTIFY,
  ROOT_ID,
  createButton,
  createFrameDispatcher,
  createImage,
  createParticlePool,
  createText,
  createView,
  rgba,
} from "../ui/kit";

const MOOD_NAMES = ["Normal", "Happy", "Wink", "Shy", "Surprised", "Sleepy", "Smug", "Shock"] as const;
const TRACK_MODES = ["face", "imu", "off"] as const;
const TRACK_LABELS = ["Track: Face", "Track: IMU", "Track: Off"] as const;

const BUILTIN_SCENES = [
  { id: "tech", label: "Scene: Tech", tex: "images/bg_tech.png" },
  { id: "sakura", label: "Scene: Sakura", tex: "images/bg_sakura.png" },
  { id: "classroom", label: "Scene: Class", tex: "images/bg_classroom.png" },
  { id: "midnight", label: "Scene: Black", tex: "" },
] as const;

const STAGE_SIZE = 352;
const STAGE_Y = 8;
const STAGE_X_OPEN = 36;
const STAGE_X_CENTERED = 144;

function pad2(n: number): string {
  const v = n < 0 ? 0 : n | 0;
  return v < 10 ? `0${v}` : `${v}`;
}

export function mountTab5App() {
  bootLive2DTextures();
  configureLive2DStage(STAGE_SIZE, STAGE_X_OPEN, STAGE_Y);
  setLive2DTab5PanelOpen(true);
  setLive2DOptions({ trackingMode: "face" });

  const hitHandlers = new Map<number, () => void>();

  let panelOpen = true;
  let sceneIdx = 0;
  let trackIdx = 0;
  let moodCode = 0;
  let lastHudTickMs = 0;

  const root = createView(ROOT_ID, {
    w: 640,
    h: 360,
    bg: rgba("#060812"),
    overflowHidden: true,
  });

  const bgImg = createImage(root.id, resolveTextureHandle(BUILTIN_SCENES[0]!.tex), {
    x: 0,
    y: 0,
    w: 640,
    h: 360,
    hitPass: true,
  });

  const stageContainer = createView(root.id, {
    x: STAGE_X_OPEN,
    y: STAGE_Y,
    w: STAGE_SIZE,
    h: STAGE_SIZE,
    hitPass: true,
  });

  const layerNodeIds: number[] = new Array(L2D_MAX_LAYERS);
  let blinkNodeId = 0;
  for (let i = 0; i < L2D_MAX_LAYERS; i++) {
    const n = createView(stageContainer.id, {
      x: 0,
      y: 0,
      w: STAGE_SIZE,
      h: STAGE_SIZE,
      hitPass: true,
    });
    layerNodeIds[i] = n.id;
    if (i === 6) {
      const blinkNode = createView(stageContainer.id, {
        x: 0,
        y: 0,
        w: STAGE_SIZE,
        h: STAGE_SIZE,
        hitPass: true,
      });
      blinkNodeId = blinkNode.id;
    }
  }
  bindLive2DNodes(layerNodeIds, blinkNodeId);
  const particles = createParticlePool(stageContainer.id, STAGE_SIZE, resolveTextureHandle, 8);

  // Floating reopen pill when dock is hidden
  const showDockBtn = createButton(
    root.id,
    "Menu",
    {
      x: 562,
      y: 12,
      w: 66,
      h: 32,
      radius: 16,
      bg: rgba("#0E1324D8"),
      border: rgba("#FFFFFF22"),
      borderW: 1,
      font: FONT.xsBold,
      textColor: rgba("#E4EAFF"),
      visible: false,
    },
    () => setPanelOpen(true),
    hitHandlers,
  );

  // Clean collapsible right dock (206x336)
  const dock = createView(root.id, {
    x: 422,
    y: 12,
    w: 206,
    h: 336,
    radius: 20,
    bg: rgba("#0C1020E4"),
    border: rgba("#FFFFFF1E"),
    borderW: 1,
  });

  // Top status row: time + battery + hide button
  const headerRow = createView(dock.id, {
    x: 12,
    y: 12,
    w: 182,
    h: 28,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    hitPass: true,
  });
  const statusText = createText(headerRow.id, "10:30 · 92%", {
    font: FONT.xsBold,
    color: rgba("#C8D4F4"),
    hitPass: true,
  });
  createButton(
    headerRow.id,
    "Hide",
    { w: 50, h: 26, radius: 13, bg: rgba("#1D2540"), font: FONT.xsBold, textColor: rgba("#DCE4FF") },
    () => setPanelOpen(false),
    hitHandlers,
  );

  // Character switcher
  const charRow = createView(dock.id, {
    x: 12,
    y: 50,
    w: 182,
    h: 38,
    radius: 14,
    bg: rgba("#151C34"),
    border: rgba("#FFFFFF16"),
    borderW: 1,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    padX: 4,
  });
  createButton(
    charRow.id,
    "<",
    { w: 32, h: 30, radius: 10, bg: rgba("#222B4A"), font: FONT.smBold, textColor: rgba("#DCE4FF") },
    () => hwCharRequest("char prev"),
    hitHandlers,
  );
  const charBtn = createButton(
    charRow.id,
    "Mika",
    { w: 104, h: 30, radius: 10, bg: rgba("#00000000"), font: FONT.smBold, textColor: rgba("#FFFFFF") },
    () => hwCharRequest("char next"),
    hitHandlers,
  );
  createButton(
    charRow.id,
    ">",
    { w: 32, h: 30, radius: 10, bg: rgba("#222B4A"), font: FONT.smBold, textColor: rgba("#DCE4FF") },
    () => hwCharRequest("char next"),
    hitHandlers,
  );

  // Mood button
  const moodBtn = createButton(
    dock.id,
    "Mood: Normal",
    {
      x: 12,
      y: 100,
      w: 182,
      h: 38,
      radius: 14,
      bg: rgba("#232C4A"),
      font: FONT.xsBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      moodCode = cycleLive2DMoodCode(1);
      refreshLabels();
    },
    hitHandlers,
  );

  // Scene button
  const sceneBtn = createButton(
    dock.id,
    BUILTIN_SCENES[0]!.label,
    {
      x: 12,
      y: 148,
      w: 182,
      h: 38,
      radius: 14,
      bg: rgba("#1B223C"),
      font: FONT.xsBold,
      textColor: rgba("#E4EAFF"),
    },
    () => cycleScene(),
    hitHandlers,
  );

  // Motion row (3 compact pills)
  createButton(
    dock.id,
    "Peek",
    { x: 12, y: 196, w: 56, h: 36, radius: 12, bg: rgba("#1B223C"), font: FONT.xsBold, textColor: rgba("#DCE4FF") },
    () => triggerLive2DMotionById("peek"),
    hitHandlers,
  );
  createButton(
    dock.id,
    "Fall",
    { x: 75, y: 196, w: 56, h: 36, radius: 12, bg: rgba("#1B223C"), font: FONT.xsBold, textColor: rgba("#DCE4FF") },
    () => triggerLive2DMotionById("fall"),
    hitHandlers,
  );
  createButton(
    dock.id,
    "Shock",
    { x: 138, y: 196, w: 56, h: 36, radius: 12, bg: rgba("#1B223C"), font: FONT.xsBold, textColor: rgba("#DCE4FF") },
    () => triggerLive2DMotionById("comic-shock"),
    hitHandlers,
  );

  // Tracking mode button
  const trackBtn = createButton(
    dock.id,
    TRACK_LABELS[0]!,
    {
      x: 12,
      y: 244,
      w: 182,
      h: 36,
      radius: 12,
      bg: rgba("#1F624E"),
      font: FONT.xsBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      trackIdx = (trackIdx + 1) % TRACK_MODES.length;
      const mode = TRACK_MODES[trackIdx]!;
      setLive2DOptions({ trackingMode: mode });
      hwFaceRequest(mode === "face");
      refreshLabels();
    },
    hitHandlers,
  );

  // Sync button
  createButton(
    dock.id,
    "Sync",
    {
      x: 12,
      y: 290,
      w: 182,
      h: 34,
      radius: 12,
      bg: rgba("#3A4ED8"),
      font: FONT.xsBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      hwSyncRequest("sync now");
      hwVibrate(12, 42);
    },
    hitHandlers,
  );

  function setPanelOpen(open: boolean): void {
    panelOpen = open;
    dock.setVisible(open);
    showDockBtn.setVisible(!open);
    const sx = open ? STAGE_X_OPEN : STAGE_X_CENTERED;
    stageContainer.setPos(sx, STAGE_Y);
    configureLive2DStage(STAGE_SIZE, sx, STAGE_Y);
    setLive2DTab5PanelOpen(open);
  }

  function cycleScene(): void {
    sceneIdx = (sceneIdx + 1) % BUILTIN_SCENES.length;
    const sc = BUILTIN_SCENES[sceneIdx]!;
    if (sc.tex) {
      const h = resolveTextureHandle(sc.tex);
      if (h >= 0) {
        bgImg.setImage(h);
        bgImg.setVisible(true);
      } else {
        bgImg.setVisible(false);
      }
    } else {
      bgImg.setVisible(false);
    }
    setLive2DDeviceMeta("tab5", sc.id);
    refreshLabels();
  }

  function refreshLabels(): void {
    const name = getActiveLive2DCharacterName();
    const count = getActiveLive2DCharacterCount();
    const idx = getActiveLive2DCharacterIndex();
    charBtn.setLabel(count > 1 ? `${name} ${idx + 1}/${count}` : name);
    moodBtn.setLabel(`Mood: ${MOOD_NAMES[moodCode] ?? "Normal"}`);
    sceneBtn.setLabel(BUILTIN_SCENES[sceneIdx]!.label);
    trackBtn.setLabel(TRACK_LABELS[trackIdx]!);
    trackBtn.setBg(trackIdx === 2 ? rgba("#1B223C") : rgba("#1F624E"));
  }

  function syncHud(): void {
    const pct = Math.max(0, Math.min(100, hwBatteryPct() | 0));
    const suffix = hwCharging() ? "%+" : "%";
    statusText.setText(`${pad2(hwHour())}:${pad2(hwMinute())} · ${pct}${suffix}`);
  }

  setLive2DDeviceMeta("tab5", BUILTIN_SCENES[0]!.id, {
    onParticle: (kind, count) => particles.spawn(kind, count),
  });
  refreshLabels();
  syncHud();

  const onFrame = createFrameDispatcher({
    hitHandlers,
    isOverlayOpen: () => false,
    onStageTouchStart: (x, y) => {
      const sx = panelOpen ? STAGE_X_OPEN : STAGE_X_CENTERED;
      live2DTouchStart(x - sx, y - STAGE_Y);
    },
    onStageTouchMove: (x, y) => {
      const sx = panelOpen ? STAGE_X_OPEN : STAGE_X_CENTERED;
      live2DTouchMove(x - sx, y - STAGE_Y);
    },
    onStageTouchEnd: (wasTap) => {
      live2DTouchEnd();
      if (wasTap) live2DQuickTap();
    },
    onButtonEdge: (edge) => {
      if ((edge & BTN.A) !== 0) {
        moodCode = cycleLive2DMoodCode(1);
        refreshLabels();
      } else if ((edge & BTN.B) !== 0) {
        cycleScene();
      } else if ((edge & BTN.SELECT) !== 0) {
        hwCharRequest("char next");
      }
    },
    onTick: (dtMs, currentButtons) => {
      setLive2DButtonState(currentButtons);
      stepLive2DEngine(dtMs);
      particles.step(dtMs);
      if (consumeLive2DHudDirty()) {
        moodCode = getLive2DMoodCode() | 0;
        refreshLabels();
      }
      if (consumeLive2DCharacterDirty()) {
        refreshLabels();
      }
      lastHudTickMs += dtMs;
      if (lastHudTickMs >= 500) {
        lastHudTickMs = 0;
        syncHardwareSensors();
        syncHud();
      }
    },
  });

  (globalThis as { frame?: typeof onFrame }).frame = onFrame;
  return {
    frame: onFrame,
    setPanelOpen,
    isPanelOpen: () => panelOpen,
    hitHandlers,
  };
}

if (
  typeof (globalThis as { __POCKET_TEST_NO_AUTOMOUNT?: boolean }).__POCKET_TEST_NO_AUTOMOUNT === "undefined" &&
  typeof (globalThis as { ui?: { createNode?: unknown } }).ui?.createNode === "function"
) {
  mountTab5App();
}
