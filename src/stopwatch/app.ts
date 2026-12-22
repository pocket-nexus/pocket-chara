/**
 * M5Stack StopWatch (466x466 round AMOLED, ESP32-S3) — Pure PocketJS `ui.*` App.
 *
 * ZERO Perceus-UI, ZERO SolidJS, ZERO per-frame UI re-renders:
 *   - All UI nodes are created once at boot and mutated only on discrete state changes.
 *   - `globalThis.frame(...)` drives the 60 Hz Live2D engine + `OP.setMeshCage` +
 *     Modern TS `@pocket-chara/motion` scheduler directly.
 *   - Redesigned spacious, circular-native menu + Pull-on-Demand Sync / QR overlay.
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
  getLive2DParallaxOffset,
  live2DQuickTap,
  live2DTouchEnd,
  live2DTouchMove,
  live2DTouchStart,
  setLive2DButtonState,
  setLive2DDeviceMeta,
  setLive2DDrawerOpen,
  setLive2DOptions,
  stepLive2DEngine,
  triggerLive2DMotionById,
} from "../live2d/engine.plain";
import { L2D_MAX_LAYERS } from "../live2d/character_pack.plain";
import {
  bootLive2DTextures,
  hwBatteryPct,
  hwCharRequest,
  hwCharging,
  hwHour,
  hwMinute,
  hwSceneBgTex,
  hwSceneCount,
  hwSceneFgTex,
  hwSceneGen,
  hwSceneName,
  hwSyncHasWifi,
  hwSyncMsg,
  hwSyncQr,
  hwSyncRequest,
  hwSyncState,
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
  TEXT_ALIGN,
  createButton,
  createFrameDispatcher,
  createImage,
  createParticlePool,
  createText,
  createView,
  rgba,
} from "../ui/kit";
import { uploadQrTexture } from "../ui/qr";

const MOOD_NAMES = ["Normal", "Happy", "Wink", "Shy", "Surprised", "Sleepy", "Smug", "Shock"] as const;
const MOOD_ACCENTS = [
  rgba("#232B45"),
  rgba("#8B3258"),
  rgba("#55388A"),
  rgba("#8F3B5E"),
  rgba("#235A85"),
  rgba("#2B4466"),
  rgba("#6A328B"),
  rgba("#A63A3A"),
] as const;

const BUILTIN_SCENES = [
  { id: "tech", label: "Tech", tex: "images/bg_tech.png" },
  { id: "sakura", label: "Sakura", tex: "images/bg_sakura.png" },
  { id: "classroom", label: "Class", tex: "images/bg_classroom.png" },
  { id: "midnight", label: "Black", tex: "" },
] as const;

const STAGE_SIZE = 376;
const STAGE_X = 45;
const STAGE_Y = 90;

function pad2(n: number): string {
  const v = n < 0 ? 0 : n | 0;
  return v < 10 ? `0${v}` : `${v}`;
}

export function mountStopWatchApp() {
  bootLive2DTextures();
  configureLive2DStage(STAGE_SIZE, STAGE_X, STAGE_Y);
  setLive2DOptions({ trackingMode: "imu" });

  const hitHandlers = new Map<number, () => void>();

  // State
  let menuOpen = false;
  let syncPanelOpen = false;
  let sceneIdx = 0;
  let imuOn = true;
  let moodCode = 0;
  let lastHudTickMs = 0;
  let lastQrPayload = "";
  let qrTexHandle = -1;
  let lastSceneGen = -1;
  let dynamicSceneActive = false;

  // 1. Root Full-Screen Stage (466x466 round AMOLED; transparent bg while opaque bgImg covers screen)
  const root = createView(ROOT_ID, {
    w: 466,
    h: 466,
    overflowHidden: true,
  });

  // 2. Background Layer (512x512 1:1 opaque PSM_5650)
  const bgImg = createImage(root.id, resolveTextureHandle(BUILTIN_SCENES[0]!.tex), {
    x: 0,
    y: 0,
    w: 512,
    h: 512,
    tx: -24,
    ty: -24,
    hitPass: true,
  });

  // 3. Live2D 12-Layer ArtMesh Stage + eyeBlink companion overlay
  const stageContainer = createView(root.id, {
    x: STAGE_X,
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
    // Companion single-eye blink node sits directly above eyeLash (index 6)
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

  // Optional Foreground Scene Frame (from synced `.scene.pak` PSM_T8 overlay)
  const fgImg = createImage(root.id, -1, {
    x: 0,
    y: 0,
    w: 466,
    h: 466,
    hitPass: true,
    visible: false,
  });

  // 4. Minimal Floating Top Bar (safe inside round bezel top chord)
  const topBar = createView(root.id, {
    x: 145,
    y: 26,
    w: 176,
    h: 32,
    radius: 16,
    bg: rgba("#0B0F1CC8"),
    border: rgba("#FFFFFF22"),
    borderW: 1,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    padX: 14,
  });
  const timeText = createText(topBar.id, "10:30", {
    font: FONT.xsBold,
    color: rgba("#E4EAFF"),
    hitPass: true,
  });
  const batGroup = createView(topBar.id, {
    row: true,
    align: ALIGN.center,
    gap: 6,
    hitPass: true,
  });
  const batFrame = createView(batGroup.id, {
    w: 20,
    h: 11,
    radius: 3,
    border: rgba("#DCE4FF88"),
    borderW: 1,
    row: true,
    align: ALIGN.center,
    padX: 2,
    hitPass: true,
  });
  const batFill = createView(batFrame.id, {
    w: 14,
    h: 6,
    radius: 2,
    bg: rgba("#7DD3FC"),
    hitPass: true,
  });
  const batText = createText(batGroup.id, "92%", {
    font: FONT.xsBold,
    color: rgba("#DCE4FF"),
    hitPass: true,
  });

  // 5. Redesigned Spacious Circular Menu Overlay (zero clutter!)
  const menuScrim = createView(root.id, {
    x: 0,
    y: 0,
    w: 466,
    h: 466,
    bg: rgba("#060812DC"),
    visible: false,
  });

  const menuBox = createView(menuScrim.id, {
    x: 73,
    y: 74,
    w: 320,
    h: 318,
    hitPass: true,
  });

  // Zone 1: Character Switcher Carousel (y=0, h=48)
  const charRow = createView(menuBox.id, {
    x: 0,
    y: 0,
    w: 320,
    h: 48,
    radius: 24,
    bg: rgba("#14192EE8"),
    border: rgba("#FFFFFF1E"),
    borderW: 1,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    padX: 5,
  });
  createButton(
    charRow.id,
    "<",
    { w: 48, h: 38, radius: 19, bg: rgba("#222B4A"), font: FONT.mdBold, textColor: rgba("#DCE4FF") },
    () => {
      hwCharRequest("char prev");
      hwVibrate(12, 42);
    },
    hitHandlers,
  );
  const charBtn = createButton(
    charRow.id,
    "Mika",
    { w: 206, h: 38, radius: 19, bg: rgba("#00000000"), font: FONT.mdBold, textColor: rgba("#FFFFFF") },
    () => {
      hwCharRequest("char next");
      hwVibrate(12, 42);
    },
    hitHandlers,
  );
  createButton(
    charRow.id,
    ">",
    { w: 48, h: 38, radius: 19, bg: rgba("#222B4A"), font: FONT.mdBold, textColor: rgba("#DCE4FF") },
    () => {
      hwCharRequest("char next");
      hwVibrate(12, 42);
    },
    hitHandlers,
  );

  // Zone 2: Expression & Scene (y=62, h=52)
  const moodBtn = createButton(
    menuBox.id,
    "Normal",
    {
      x: 0,
      y: 62,
      w: 154,
      h: 52,
      radius: 18,
      bg: MOOD_ACCENTS[0],
      border: rgba("#FFFFFF1C"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      moodCode = cycleLive2DMoodCode(1);
      refreshMenuLabels();
    },
    hitHandlers,
  );
  const sceneBtn = createButton(
    menuBox.id,
    "Tech",
    {
      x: 166,
      y: 62,
      w: 154,
      h: 52,
      radius: 18,
      bg: rgba("#19213AE8"),
      border: rgba("#FFFFFF1C"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#E4EAFF"),
    },
    () => {
      cycleScene();
    },
    hitHandlers,
  );

  // Zone 3: Quick Motions (y=128, h=46) — taps immediately close menu to showcase animation!
  createButton(
    menuBox.id,
    "Peek",
    {
      x: 0,
      y: 128,
      w: 100,
      h: 46,
      radius: 16,
      bg: rgba("#1B233DE8"),
      border: rgba("#FFFFFF14"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#DCE4FF"),
    },
    () => playAndClose("peek"),
    hitHandlers,
  );
  createButton(
    menuBox.id,
    "Fall",
    {
      x: 110,
      y: 128,
      w: 100,
      h: 46,
      radius: 16,
      bg: rgba("#1B233DE8"),
      border: rgba("#FFFFFF14"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#DCE4FF"),
    },
    () => playAndClose("fall"),
    hitHandlers,
  );
  createButton(
    menuBox.id,
    "Breeze",
    {
      x: 220,
      y: 128,
      w: 100,
      h: 46,
      radius: 16,
      bg: rgba("#1B233DE8"),
      border: rgba("#FFFFFF14"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#DCE4FF"),
    },
    () => playAndClose("breeze"),
    hitHandlers,
  );

  // Zone 4: IMU & Pull-on-Demand Sync (y=188, h=48)
  const imuBtn = createButton(
    menuBox.id,
    "IMU On",
    {
      x: 0,
      y: 188,
      w: 154,
      h: 48,
      radius: 18,
      bg: rgba("#1F624E"),
      border: rgba("#FFFFFF1A"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      imuOn = !imuOn;
      setLive2DOptions({ trackingMode: imuOn ? "imu" : "off" });
      hwVibrate(10, 32);
      refreshMenuLabels();
    },
    hitHandlers,
  );
  const syncBtn = createButton(
    menuBox.id,
    "Sync",
    {
      x: 166,
      y: 188,
      w: 154,
      h: 48,
      radius: 18,
      bg: rgba("#3A4ED8"),
      border: rgba("#FFFFFF22"),
      borderW: 1,
      font: FONT.smBold,
      textColor: rgba("#FFFFFF"),
    },
    () => {
      openSyncPanel();
    },
    hitHandlers,
  );

  // Zone 5: Calm Bottom Close Pill (centered safely inside round bezel)
  createButton(
    menuBox.id,
    "Done",
    {
      x: 92,
      y: 256,
      w: 136,
      h: 42,
      radius: 21,
      bg: rgba("#252E4A"),
      font: FONT.smBold,
      textColor: rgba("#FFFFFF"),
    },
    () => closeOverlays(),
    hitHandlers,
  );

  // 6. Pull-on-Demand Sync & QR Wi-Fi Overlay (shown cleanly in place of menu)
  const syncBox = createView(menuScrim.id, {
    x: 73,
    y: 66,
    w: 320,
    h: 334,
    visible: false,
    hitPass: true,
  });
  const syncTitle = createText(syncBox.id, "Sync", {
    x: 40,
    y: 4,
    w: 240,
    h: 24,
    font: FONT.mdBold,
    color: rgba("#FFFFFF"),
    textAlign: TEXT_ALIGN.center,
    hitPass: true,
  });
  const syncStatus = createText(syncBox.id, "Ready to pull updates", {
    x: 16,
    y: 34,
    w: 288,
    h: 34,
    font: FONT.xs,
    color: rgba("#B8C7EE"),
    textAlign: TEXT_ALIGN.center,
    wrap: true,
    hitPass: true,
  });
  const qrCard = createView(syncBox.id, {
    x: 84,
    y: 78,
    w: 152,
    h: 152,
    radius: 16,
    bg: rgba("#FFFFFF"),
    visible: false,
    justify: JUSTIFY.center,
    align: ALIGN.center,
    hitPass: true,
  });
  const qrImg = createImage(qrCard.id, -1, {
    w: 136,
    h: 136,
    hitPass: true,
  });
  const syncActionBtn = createButton(
    syncBox.id,
    "Wi-Fi QR",
    {
      x: 18,
      y: 246,
      w: 136,
      h: 42,
      radius: 21,
      bg: rgba("#232C49"),
      font: FONT.xsBold,
      textColor: rgba("#DCE4FF"),
    },
    () => {
      const st = hwSyncState();
      if (st === "wifi_qr") {
        hwSyncRequest("sync cancel");
      } else {
        hwSyncRequest("sync wifi_qr");
      }
      hwVibrate(10, 34);
    },
    hitHandlers,
  );
  createButton(
    syncBox.id,
    "Pull Now",
    {
      x: 166,
      y: 246,
      w: 136,
      h: 42,
      radius: 21,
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
  createButton(
    syncBox.id,
    "Back",
    {
      x: 92,
      y: 298,
      w: 136,
      h: 36,
      radius: 18,
      bg: rgba("#1B223A"),
      font: FONT.xsBold,
      textColor: rgba("#DCE4FF"),
    },
    () => {
      if (hwSyncState() === "wifi_qr") {
        hwSyncRequest("sync cancel");
      }
      syncPanelOpen = false;
      syncBox.setVisible(false);
      menuBox.setVisible(true);
    },
    hitHandlers,
  );

  // Bind top bar tap -> open menu
  hitHandlers.set(topBar.id, () => {
    if (menuOpen) closeOverlays();
    else openMenu();
  });

  function applyScene(idx: number): void {
    sceneIdx = ((idx % BUILTIN_SCENES.length) + BUILTIN_SCENES.length) % BUILTIN_SCENES.length;
    dynamicSceneActive = false;
    const sc = BUILTIN_SCENES[sceneIdx]!;
    if (sc.tex) {
      const h = resolveTextureHandle(sc.tex);
      if (h >= 0) {
        root.setBg(0);
        bgImg.setImage(h);
        bgImg.setVisible(true);
      } else {
        root.setBg(rgba("#000000"));
        bgImg.setVisible(false);
      }
    } else {
      root.setBg(rgba("#000000"));
      bgImg.setVisible(false);
    }
    fgImg.setVisible(false);
    setLive2DDeviceMeta("stopwatch", sc.id, { onSetScene: selectSceneById });
    refreshMenuLabels();
  }

  function selectSceneById(id: string): void {
    const idx = BUILTIN_SCENES.findIndex((s) => s.id === id);
    if (idx >= 0) applyScene(idx);
  }

  function cycleScene(): void {
    const extCount = hwSceneCount();
    if (dynamicSceneActive && extCount > 0) {
      hwCharRequest("scene next");
    } else if (extCount > 0 && sceneIdx + 1 >= BUILTIN_SCENES.length) {
      hwCharRequest("scene next");
    } else {
      applyScene(sceneIdx + 1);
    }
    hwVibrate(10, 32);
  }

  function refreshMenuLabels(): void {
    const name = getActiveLive2DCharacterName();
    const count = getActiveLive2DCharacterCount();
    const idx = getActiveLive2DCharacterIndex();
    charBtn.setLabel(count > 1 ? `${name} (${idx + 1}/${count})` : name);
    moodBtn.setLabel(MOOD_NAMES[moodCode] ?? "Normal");
    moodBtn.setBg(MOOD_ACCENTS[moodCode] ?? MOOD_ACCENTS[0]);
    const sceneLabel = dynamicSceneActive && hwSceneName() ? hwSceneName() : BUILTIN_SCENES[sceneIdx]!.label;
    sceneBtn.setLabel(sceneLabel);
    imuBtn.setLabel(imuOn ? "IMU On" : "IMU Off");
    imuBtn.setBg(imuOn ? rgba("#1F624E") : rgba("#1B233D"));
  }

  function refreshSyncPanel(): void {
    if (!syncPanelOpen) return;
    const st = hwSyncState();
    const msg = hwSyncMsg();
    const qr = hwSyncQr();

    if (st === "wifi_qr") {
      syncTitle.setText("Wi-Fi Setup");
      syncStatus.setText(msg || "Scan QR with phone camera");
      syncActionBtn.setLabel("Stop AP");
    } else if (st === "connecting" || st === "syncing") {
      syncTitle.setText("Syncing");
      syncStatus.setText(msg || "Pulling updates...");
      syncActionBtn.setLabel("Wi-Fi QR");
    } else if (st === "ok") {
      syncTitle.setText("Synced");
      syncStatus.setText(msg || "Up to date");
      syncActionBtn.setLabel("Wi-Fi QR");
    } else if (st === "error") {
      syncTitle.setText("Sync");
      syncStatus.setText(msg || "Connection failed");
      syncActionBtn.setLabel("Wi-Fi QR");
    } else {
      syncTitle.setText("Sync");
      syncStatus.setText(hwSyncHasWifi() ? "Tap Pull Now to sync" : "Tap Wi-Fi QR to connect");
      syncActionBtn.setLabel("Wi-Fi QR");
    }

    if (qr && qr.length > 0) {
      if (qr !== lastQrPayload) {
        lastQrPayload = qr;
        qrTexHandle = uploadQrTexture(qr);
        if (qrTexHandle >= 0) qrImg.setImage(qrTexHandle);
      }
      qrCard.setVisible(qrTexHandle >= 0);
    } else {
      qrCard.setVisible(false);
    }
  }

  function openMenu(): void {
    menuOpen = true;
    syncPanelOpen = false;
    setLive2DDrawerOpen(true);
    refreshMenuLabels();
    menuBox.setVisible(true);
    syncBox.setVisible(false);
    menuScrim.setVisible(true);
  }

  function openSyncPanel(): void {
    menuOpen = true;
    syncPanelOpen = true;
    setLive2DDrawerOpen(true);
    menuBox.setVisible(false);
    syncBox.setVisible(true);
    menuScrim.setVisible(true);
    if (hwSyncHasWifi()) {
      hwSyncRequest("sync now");
    } else {
      hwSyncRequest("sync wifi_qr");
    }
    refreshSyncPanel();
  }

  function closeOverlays(): void {
    if (syncPanelOpen && hwSyncState() === "wifi_qr") {
      hwSyncRequest("sync cancel");
    }
    menuOpen = false;
    syncPanelOpen = false;
    menuScrim.setVisible(false);
    setLive2DDrawerOpen(false);
  }

  function playAndClose(motionId: string): void {
    closeOverlays();
    triggerLive2DMotionById(motionId);
  }

  let wasCharging = false;
  let lastAutoSyncMs = -900_000;
  let lastHudHr = -1;
  let lastHudMin = -1;
  let lastHudPct = -1;
  let lastHudChg = false;

  function syncHud(): void {
    const hr = hwHour();
    const min = hwMinute();
    const pct = Math.max(0, Math.min(100, hwBatteryPct() | 0));
    const chg = hwCharging();
    if (chg && !wasCharging && hwSyncHasWifi() && hwSyncState() === "idle") {
      const nowMs = typeof Date !== "undefined" ? Date.now() : 0;
      if (nowMs - lastAutoSyncMs >= 900_000) {
        lastAutoSyncMs = nowMs;
        hwSyncRequest("sync now");
      }
    }
    wasCharging = chg;
    if (hr !== lastHudHr || min !== lastHudMin) {
      lastHudHr = hr;
      lastHudMin = min;
      timeText.setText(`${pad2(hr)}:${pad2(min)}`);
    }
    if (pct !== lastHudPct || chg !== lastHudChg) {
      lastHudPct = pct;
      lastHudChg = chg;
      batText.setText(chg ? `${pct}%+` : `${pct}%`);
      const fillW = pct <= 0 ? 0 : Math.max(2, Math.round((pct * 16) / 100));
      batFill.setSize(fillW, 6);
      const barColor = chg
        ? rgba("#4ADE80")
        : pct <= 15
          ? rgba("#F87171")
          : pct <= 35
            ? rgba("#FBBF24")
            : rgba("#7DD3FC");
      const txtColor = chg
        ? rgba("#86EFAC")
        : pct <= 15
          ? rgba("#FCA5A5")
          : rgba("#DCE4FF");
      batFill.setBg(barColor);
      batText.setColor(txtColor);
    }

    // Check dynamic synced `.scene.pak` updates from firmware
    const sg = hwSceneGen();
    if (sg !== lastSceneGen) {
      lastSceneGen = sg;
      const bgH = hwSceneBgTex();
      const fgH = hwSceneFgTex();
      if (bgH >= 0) {
        dynamicSceneActive = true;
        bgImg.setImage(bgH);
        bgImg.setVisible(true);
        if (fgH >= 0) {
          fgImg.setImage(fgH);
          fgImg.setVisible(true);
        } else {
          fgImg.setVisible(false);
        }
        refreshMenuLabels();
      } else if (dynamicSceneActive) {
        dynamicSceneActive = false;
        applyScene(0);
      }
    }
  }

  setLive2DDeviceMeta("stopwatch", BUILTIN_SCENES[0]!.id, {
    onParticle: (kind, count) => particles.spawn(kind, count),
    onSetScene: selectSceneById,
  });
  refreshMenuLabels();
  syncHud();

  let lastBgTx = -24;
  let lastBgTy = -24;
  let lastFgTx = 0;
  let lastFgTy = 0;

  const onFrame = createFrameDispatcher({
    hitHandlers,
    isOverlayOpen: () => menuOpen,
    onOverlayDismiss: () => closeOverlays(),
    onStageTouchStart: (x, y) => live2DTouchStart(x - STAGE_X, y - STAGE_Y),
    onStageTouchMove: (x, y) => live2DTouchMove(x - STAGE_X, y - STAGE_Y),
    onStageTouchEnd: (wasTap) => {
      live2DTouchEnd();
      if (wasTap) live2DQuickTap();
    },
    onButtonEdge: (edge) => {
      if ((edge & BTN.SELECT) !== 0) {
        hwCharRequest("char next");
        hwVibrate(14, 52);
      } else if ((edge & BTN.A) !== 0) {
        moodCode = cycleLive2DMoodCode(1);
        if (menuOpen) refreshMenuLabels();
      } else if ((edge & BTN.B) !== 0) {
        cycleScene();
      }
    },
    onTick: (dtMs, currentButtons) => {
      setLive2DButtonState(currentButtons);
      stepLive2DEngine(dtMs);
      particles.step(dtMs);

      // Smooth quantized overscan parallax on 512x512 background (and optional foreground)
      const px = getLive2DParallaxOffset();
      const bgTx = Math.max(-44, Math.min(-2, Math.round(-24 + px.bgX)));
      const bgTy = Math.max(-44, Math.min(-2, Math.round(-24 + px.bgY)));
      if (bgTx !== lastBgTx || bgTy !== lastBgTy) {
        lastBgTx = bgTx;
        lastBgTy = bgTy;
        bgImg.setTranslate(bgTx, bgTy);
      }
      if (dynamicSceneActive) {
        const fgTx = Math.max(-10, Math.min(10, Math.round(px.fgX)));
        const fgTy = Math.max(-8, Math.min(8, Math.round(px.fgY)));
        if (fgTx !== lastFgTx || fgTy !== lastFgTy) {
          lastFgTx = fgTx;
          lastFgTy = fgTy;
          fgImg.setTranslate(fgTx, fgTy);
        }
      }

      if (consumeLive2DHudDirty()) {
        moodCode = getLive2DMoodCode() | 0;
        if (menuOpen) refreshMenuLabels();
      }
      if (consumeLive2DCharacterDirty()) {
        if (menuOpen) refreshMenuLabels();
      }

      lastHudTickMs += dtMs;
      if (lastHudTickMs >= 500) {
        lastHudTickMs = 0;
        syncHardwareSensors();
        syncHud();
        if (syncPanelOpen) refreshSyncPanel();
      }
    },
  });

  // Expose standard PocketJS / QuickJS-Oxide entry callback
  (globalThis as { frame?: typeof onFrame }).frame = onFrame;

  return {
    frame: onFrame,
    openMenu,
    closeOverlays,
    openSyncPanel,
    cycleScene,
    isMenuOpen: () => menuOpen,
    hitHandlers,
    topBarId: topBar.id,
  };
}

// Auto-mount when executed directly inside PocketJS / QuickJS-Oxide runtime
if (
  typeof (globalThis as { __POCKET_TEST_NO_AUTOMOUNT?: boolean }).__POCKET_TEST_NO_AUTOMOUNT === "undefined" &&
  typeof (globalThis as { ui?: { createNode?: unknown } }).ui?.createNode === "function"
) {
  mountStopWatchApp();
}
