/**
 * Shared pure PocketJS `ui.*` round-screen Live2D application for both
 * M5Stack StopWatch (466x466 round AMOLED) and Sugarat (360x360 round LCD).
 *
 * Runs directly on upstream `pocketjs@main` (`quickjs-ng`, ZERO QuickJS-Oxide,
 * ZERO per-frame SolidJS re-renders):
 *   - All 8 built-in v2 ArtMesh characters (Kazusa, Setsuna, Mika, DeepSeek,
 *     Marin, Rei, Sora, PocketJS) with zero-copy Flash XIP `rgba4` textures
 *   - All 9 scenes (Xmas Snow, Xmas Tree, Tech, Sakura, Class, Whale, Studio,
 *     Grid, Black) with 512x512 native `rgb565` IMU overscan parallax
 *   - Circular-safe bezel-aware HUD pill & menu overlay scaled to the panel
 */

import {
  bindLive2DNodes,
  configureLive2DStage,
  consumeLive2DHudDirty,
  cycleLive2DMoodCode,
  getLive2DMoodCode,
  getLive2DParallaxOffset,
  live2DQuickTap,
  live2DTouchEnd,
  live2DTouchMove,
  live2DTouchStart,
  loadLive2DCharacterPack,
  setLive2DButtonState,
  setLive2DDeviceMeta,
  setLive2DDrawerOpen,
  setLive2DOptions,
  stepLive2DEngine,
  triggerLive2DMotionById,
} from "../live2d/engine.plain.ts";
import { L2D_MAX_LAYERS } from "../live2d/character_pack.plain.ts";
import {
  bootLive2DTextures,
  hwHour,
  hwMinute,
  resolveTextureHandle,
  syncHardwareSensors,
} from "./pak_bridge.plain.ts";
import {
  installPocketDeviceBridge,
  type DriverBridgeMode,
} from "./driver_bridge.ts";
import { BUILTIN_ROSTER, BUILTIN_SCENES } from "../generated/builtin_roster.ts";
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
} from "../ui/kit.ts";

export interface RoundDeviceProfile {
  readonly id: "stopwatch" | "sugarat";
  readonly screenSize: number;
  readonly stageSize: number;
  readonly stageX: number;
  readonly stageY: number;
  readonly showClock: boolean;
  readonly bridgeMode: DriverBridgeMode;
  readonly topBar: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly menu: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly rowH: number;
    readonly gap: number;
  };
}

export const STOPWATCH_PROFILE: RoundDeviceProfile = {
  id: "stopwatch",
  screenSize: 466,
  stageSize: 376,
  stageX: 45,
  stageY: 90,
  showClock: true,
  bridgeMode: "direct-bridge",
  topBar: { x: 118, y: 26, w: 230, h: 34 },
  menu: { x: 75, y: 74, w: 316, h: 318, rowH: 48, gap: 10 },
};

export const SUGARAT_PROFILE: RoundDeviceProfile = {
  id: "sugarat",
  screenSize: 360,
  stageSize: 304,
  stageX: 28,
  stageY: 56,
  showClock: false,
  bridgeMode: "std-drivers",
  topBar: { x: 96, y: 20, w: 168, h: 30 },
  menu: { x: 56, y: 54, w: 248, h: 244, rowH: 42, gap: 8 },
};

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

const BRIGHTNESS_LEVELS = [30, 70, 100] as const;
const BG_SIZE = 512;

function pad2(n: number): string {
  const v = n < 0 ? 0 : n | 0;
  return v < 10 ? `0${v}` : `${v}`;
}

export function mountRoundCharaApp(profile: RoundDeviceProfile): void {
  const bgBaseOffset = Math.round((profile.screenSize - BG_SIZE) / 2);
  let onKeyACb: (() => void) | undefined;
  let onKeyBCb: (() => void) | undefined;

  const hw = installPocketDeviceBridge({
    mode: profile.bridgeMode,
    onKeyA: () => onKeyACb?.(),
    onKeyB: () => onKeyBCb?.(),
  });

  bootLive2DTextures();
  configureLive2DStage(profile.stageSize, profile.stageX, profile.stageY);
  setLive2DOptions({ trackingMode: "imu" });

  const hitHandlers = new Map<number, () => void>();
  let menuOpen = false;
  let charIdx = 0;
  let sceneIdx = 0;
  let moodCode = 0;
  let imuEnabled = true;
  let brightIdx = 1;
  let lastHudMs = 0;
  let lastHudPct = -1;
  let lastHudChg = false;
  let lastClockKey = -1;
  let lastBgTx = bgBaseOffset;
  let lastBgTy = bgBaseOffset;
  let bgVisible = false;

  // 1. Root full-screen round stage
  const root = createView(ROOT_ID, {
    w: profile.screenSize,
    h: profile.screenSize,
    overflowHidden: true,
  });

  // 2. 512x512 native RGB565 background with 1:1 IMU overscan parallax
  const initialBgHandle = resolveTextureHandle(BUILTIN_SCENES[0]!.tex);
  const bgImg = createImage(root.id, initialBgHandle, {
    x: 0,
    y: 0,
    w: BG_SIZE,
    h: BG_SIZE,
    tx: bgBaseOffset,
    ty: bgBaseOffset,
    hitPass: true,
    visible: initialBgHandle >= 0,
  });
  if (initialBgHandle < 0) {
    root.setBg(rgba("#0E1222"));
  }

  // 3. Real 16-layer v2 ArtMesh Live2D stage + companion single-eye wink overlay
  const stageContainer = createView(root.id, {
    x: profile.stageX,
    y: profile.stageY,
    w: profile.stageSize,
    h: profile.stageSize,
    hitPass: true,
  });

  const layerNodeIds: number[] = new Array(L2D_MAX_LAYERS);
  let blinkNodeId = 0;
  for (let i = 0; i < L2D_MAX_LAYERS; i++) {
    const n = createView(stageContainer.id, {
      x: 0,
      y: 0,
      w: profile.stageSize,
      h: profile.stageSize,
      hitPass: true,
    });
    layerNodeIds[i] = n.id;
    if (i === 6) {
      const blinkNode = createView(stageContainer.id, {
        x: 0,
        y: 0,
        w: profile.stageSize,
        h: profile.stageSize,
        hitPass: true,
      });
      blinkNodeId = blinkNode.id;
    }
  }
  bindLive2DNodes(layerNodeIds, blinkNodeId);
  const particles = createParticlePool(
    stageContainer.id,
    profile.stageSize,
    resolveTextureHandle,
    8,
  );

  // 4. Minimal floating top pill (inside circular top chord; tap opens menu)
  const topBar = createView(root.id, {
    x: profile.topBar.x,
    y: profile.topBar.y,
    w: profile.topBar.w,
    h: profile.topBar.h,
    radius: Math.round(profile.topBar.h / 2),
    bg: rgba("#0B0F1CC8"),
    border: rgba("#FFFFFF22"),
    borderW: 1,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    padX: 12,
  });

  const topTitleText = createText(topBar.id, "Kazusa", {
    font: profile.showClock ? FONT.smBold : FONT.xsBold,
    color: rgba("#E4EAFF"),
    hitPass: true,
  });

  const clockText = profile.showClock
    ? createText(topBar.id, "12:00", {
        font: FONT.smBold,
        color: rgba("#FFFFFF"),
        hitPass: true,
      })
    : null;

  const batGroup = createView(topBar.id, {
    row: true,
    align: ALIGN.center,
    gap: 5,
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
  const batText = createText(batGroup.id, "90%", {
    font: FONT.xsBold,
    color: rgba("#DCE4FF"),
    hitPass: true,
  });

  // 5. Circular-safe menu overlay
  const menuScrim = createView(root.id, {
    x: 0,
    y: 0,
    w: profile.screenSize,
    h: profile.screenSize,
    bg: rgba("#060812DC"),
    visible: false,
  });
  const M = profile.menu;
  const menuBox = createView(menuScrim.id, {
    x: M.x,
    y: M.y,
    w: M.w,
    h: M.h,
    hitPass: true,
  });

  const stepY = M.rowH + M.gap;
  const halfW = Math.floor((M.w - M.gap) / 2);
  const thirdW = Math.floor((M.w - M.gap * 2) / 3);
  const arrowBtnW = profile.screenSize >= 420 ? 46 : 40;
  const charRowInset = 6;
  const charRowW = M.w - charRowInset * 2;
  const charLabelW = charRowW - arrowBtnW * 2 - 12;

  // Row 0: Character switcher carousel
  const charRow = createView(menuBox.id, {
    x: charRowInset,
    y: 0,
    w: charRowW,
    h: M.rowH,
    radius: Math.round(M.rowH / 2),
    bg: rgba("#14192EE8"),
    border: rgba("#FFFFFF22"),
    borderW: 1,
    row: true,
    justify: JUSTIFY.between,
    align: ALIGN.center,
    padX: 4,
  });
  createButton(
    charRow.id,
    "<",
    {
      w: arrowBtnW,
      h: M.rowH - 8,
      radius: Math.round((M.rowH - 8) / 2),
      bg: rgba("#222B4A"),
      font: FONT.mdBold,
      textColor: rgba("#DCE4FF"),
    },
    () => switchCharacter(charIdx - 1),
    hitHandlers,
  );
  const charBtn = createButton(
    charRow.id,
    "Kazusa (1/8)",
    {
      w: charLabelW,
      h: M.rowH - 8,
      radius: Math.round((M.rowH - 8) / 2),
      bg: rgba("#00000000"),
      font: FONT.smBold,
      textColor: rgba("#FFFFFF"),
    },
    () => switchCharacter(charIdx + 1),
    hitHandlers,
  );
  createButton(
    charRow.id,
    ">",
    {
      w: arrowBtnW,
      h: M.rowH - 8,
      radius: Math.round((M.rowH - 8) / 2),
      bg: rgba("#222B4A"),
      font: FONT.mdBold,
      textColor: rgba("#DCE4FF"),
    },
    () => switchCharacter(charIdx + 1),
    hitHandlers,
  );

  // Row 1: Mood & Scene
  const moodBtn = createButton(
    menuBox.id,
    "Normal",
    {
      x: 0,
      y: stepY,
      w: halfW,
      h: M.rowH,
      radius: 16,
      bg: MOOD_ACCENTS[0],
      border: rgba("#FFFFFF22"),
      borderW: 1,
      font: FONT.smBold,
    },
    () => {
      moodCode = cycleLive2DMoodCode(1);
      refreshMenuButtons();
      hw.feedbackClick(784);
    },
    hitHandlers,
  );
  const sceneBtn = createButton(
    menuBox.id,
    BUILTIN_SCENES[0]!.label,
    {
      x: halfW + M.gap,
      y: stepY,
      w: M.w - halfW - M.gap,
      h: M.rowH,
      radius: 16,
      bg: rgba("#1A233EE8"),
      border: rgba("#FFFFFF22"),
      borderW: 1,
      font: FONT.smBold,
    },
    () => {
      applyScene((sceneIdx + 1) % BUILTIN_SCENES.length);
      hw.feedbackClick(880);
    },
    hitHandlers,
  );

  // Row 2: Motions (Peek / Fall / Breeze)
  const motionH = M.rowH - 4;
  createButton(
    menuBox.id,
    "Peek",
    {
      x: 0,
      y: stepY * 2,
      w: thirdW,
      h: motionH,
      radius: 15,
      bg: rgba("#2D2148E8"),
      border: rgba("#FFFFFF1E"),
      borderW: 1,
      font: FONT.xsBold,
    },
    () => {
      triggerLive2DMotionById("peek-hide");
      setMenuOpen(false);
      hw.feedbackClick(988);
    },
    hitHandlers,
  );
  createButton(
    menuBox.id,
    "Fall",
    {
      x: thirdW + M.gap,
      y: stepY * 2,
      w: thirdW,
      h: motionH,
      radius: 15,
      bg: rgba("#42233CE8"),
      border: rgba("#FFFFFF1E"),
      borderW: 1,
      font: FONT.xsBold,
    },
    () => {
      triggerLive2DMotionById("shake-fall");
      setMenuOpen(false);
      hw.feedbackHeavy();
    },
    hitHandlers,
  );
  createButton(
    menuBox.id,
    "Breeze",
    {
      x: (thirdW + M.gap) * 2,
      y: stepY * 2,
      w: M.w - (thirdW + M.gap) * 2,
      h: motionH,
      radius: 15,
      bg: rgba("#1C314AE8"),
      border: rgba("#FFFFFF1E"),
      borderW: 1,
      font: FONT.xsBold,
    },
    () => {
      triggerLive2DMotionById("breeze");
      setMenuOpen(false);
      hw.feedbackClick(1046);
    },
    hitHandlers,
  );

  // Row 3: IMU & Brightness
  const row3Y = stepY * 2 + motionH + M.gap;
  const imuBtn = createButton(
    menuBox.id,
    "IMU On",
    {
      x: 0,
      y: row3Y,
      w: halfW,
      h: motionH,
      radius: 15,
      bg: rgba("#1A3A36E8"),
      border: rgba("#5EEAD444"),
      borderW: 1,
      font: FONT.xsBold,
    },
    () => {
      imuEnabled = !imuEnabled;
      setLive2DOptions({ trackingMode: imuEnabled ? "imu" : "off" });
      hw.setImuEnabled(imuEnabled);
      refreshMenuButtons();
      hw.feedbackClick(imuEnabled ? 880 : 520);
    },
    hitHandlers,
  );
  const brightBtn = createButton(
    menuBox.id,
    "Bright 70%",
    {
      x: halfW + M.gap,
      y: row3Y,
      w: M.w - halfW - M.gap,
      h: motionH,
      radius: 15,
      bg: rgba("#222B4AE8"),
      border: rgba("#FFFFFF22"),
      borderW: 1,
      font: FONT.xsBold,
    },
    () => {
      brightIdx = (brightIdx + 1) % BRIGHTNESS_LEVELS.length;
      hw.setBrightness(BRIGHTNESS_LEVELS[brightIdx]!);
      refreshMenuButtons();
      hw.feedbackClick(740);
    },
    hitHandlers,
  );

  // Row 4: Done button
  const doneW = profile.screenSize >= 420 ? 140 : 120;
  const doneY = row3Y + motionH + M.gap + 2;
  createButton(
    menuBox.id,
    "Done",
    {
      x: Math.round((M.w - doneW) / 2),
      y: doneY,
      w: doneW,
      h: M.rowH - 4,
      radius: Math.round((M.rowH - 4) / 2),
      bg: rgba("#2A355CE8"),
      border: rgba("#FFFFFF2C"),
      borderW: 1,
      font: FONT.smBold,
    },
    () => {
      setMenuOpen(false);
      hw.feedbackClick(660);
    },
    hitHandlers,
  );

  function selectSceneById(id: string): void {
    const idx = BUILTIN_SCENES.findIndex((s) => s.id === id);
    if (idx >= 0) applyScene(idx);
  }

  function applyScene(idx: number): void {
    sceneIdx = ((idx % BUILTIN_SCENES.length) + BUILTIN_SCENES.length) % BUILTIN_SCENES.length;
    const sc = BUILTIN_SCENES[sceneIdx]!;
    if (!sc.tex) {
      bgVisible = false;
      bgImg.setVisible(false);
      root.setBg(rgba("#000000"));
    } else {
      const h = resolveTextureHandle(sc.tex);
      if (h >= 0) {
        bgImg.setImage(h);
        bgVisible = true;
        bgImg.setVisible(true);
        root.setBg(rgba("#00000000"));
      } else {
        bgVisible = false;
        bgImg.setVisible(false);
        root.setBg(rgba("#0E1222"));
      }
    }
    setLive2DDeviceMeta("stopwatch", sc.id, {
      onParticle: (kind, count) => particles.spawn(kind, count),
      onSetScene: selectSceneById,
    });
    sceneBtn.setLabel(sc.label);
  }

  function refreshMenuButtons(): void {
    const ch = BUILTIN_ROSTER[charIdx]!;
    topTitleText.setText(ch.name);
    charBtn.setLabel(`${ch.name} (${charIdx + 1}/${BUILTIN_ROSTER.length})`);
    moodBtn.setLabel(MOOD_NAMES[moodCode] ?? "Normal");
    moodBtn.setBg(MOOD_ACCENTS[moodCode] ?? MOOD_ACCENTS[0]);
    imuBtn.setLabel(imuEnabled ? "IMU On" : "IMU Off");
    imuBtn.setBg(imuEnabled ? rgba("#1A3A36E8") : rgba("#262D42E8"));
    brightBtn.setLabel(`Bright ${BRIGHTNESS_LEVELS[brightIdx]}%`);
  }

  function switchCharacter(nextIdx: number): void {
    const n = BUILTIN_ROSTER.length;
    charIdx = ((nextIdx % n) + n) % n;
    const ch = BUILTIN_ROSTER[charIdx]!;
    loadLive2DCharacterPack(ch.pack, null, { index: charIdx, count: n });
    selectSceneById(ch.defaultScene);
    refreshMenuButtons();
    hw.feedbackClick(784 + charIdx * 55);
  }

  function setMenuOpen(open: boolean): void {
    if (menuOpen === open) return;
    menuOpen = open;
    menuScrim.setVisible(open);
    topBar.setVisible(!open);
    setLive2DDrawerOpen(open);
    if (open) {
      moodCode = getLive2DMoodCode() | 0;
      refreshMenuButtons();
    }
  }

  hitHandlers.set(topBar.id, () => {
    setMenuOpen(true);
    hw.feedbackClick(988);
  });
  hitHandlers.set(menuScrim.id, () => setMenuOpen(false));

  // Hardware buttons:
  //   - Sugarat: single side key (PR #11 button_key_click) switches character.
  //   - StopWatch: handled in onButtonEdge via native A+B chord arbiter
  //     (A = mood, B = scene, A+B/SELECT = character; menu via top pill only).
  if (profile.id === "sugarat") {
    onKeyACb = () => {
      switchCharacter(charIdx + 1);
    };
  }

  // Load default character (Kazusa v2 + Xmas Snow)
  switchCharacter(0);

  function updateHud(dtMs: number): void {
    lastHudMs += dtMs;
    if (lastHudMs < 500) return;
    lastHudMs = 0;

    if (clockText) {
      const hh = hwHour();
      const mm = hwMinute();
      const clockKey = hh * 60 + mm;
      if (clockKey !== lastClockKey) {
        lastClockKey = clockKey;
        clockText.setText(`${pad2(hh)}:${pad2(mm)}`);
      }
    }

    const pct = hw.getBatteryPct();
    const chg = hw.isCharging();
    if (pct !== lastHudPct || chg !== lastHudChg) {
      lastHudPct = pct;
      lastHudChg = chg;
      batText.setText(chg ? `${pct}%+` : `${pct}%`);
      const fillW = pct <= 0 ? 0 : Math.max(2, Math.round((pct / 100) * 14));
      batFill.setSize(fillW, 6);
      batFill.setBg(
        chg ? rgba("#6EE7B7") : pct <= 20 ? rgba("#FCA5A5") : rgba("#7DD3FC"),
      );
    }
  }

  // 6. Frame dispatcher
  const dispatchFrame = createFrameDispatcher({
    hitHandlers,
    isOverlayOpen: () => menuOpen,
    onOverlayDismiss: () => setMenuOpen(false),
    onStageTouchStart: (px, py) => live2DTouchStart(px - profile.stageX, py - profile.stageY),
    onStageTouchMove: (px, py) => live2DTouchMove(px - profile.stageX, py - profile.stageY),
    onStageTouchEnd: (wasTap) => {
      live2DTouchEnd();
      if (wasTap) live2DQuickTap();
    },
    onButtonEdge: (edge) => {
      if (profile.id !== "stopwatch") return;
      if ((edge & BTN.SELECT) !== 0) {
        switchCharacter(charIdx + 1);
      } else if ((edge & BTN.A) !== 0) {
        moodCode = cycleLive2DMoodCode(1);
        refreshMenuButtons();
        hw.feedbackClick(784);
      } else if ((edge & BTN.B) !== 0) {
        applyScene((sceneIdx + 1) % BUILTIN_SCENES.length);
        hw.feedbackClick(880);
      }
    },
    onTick: (dtMs, btnBits) => {
      syncHardwareSensors();
      setLive2DButtonState(btnBits);
      stepLive2DEngine(dtMs);
      particles.step(dtMs);

      if (bgVisible) {
        const bgOff = getLive2DParallaxOffset();
        const tx = Math.max(
          bgBaseOffset - 20,
          Math.min(bgBaseOffset + 20, Math.round(bgBaseOffset + bgOff.bgX)),
        );
        const ty = Math.max(
          bgBaseOffset - 20,
          Math.min(bgBaseOffset + 20, Math.round(bgBaseOffset + bgOff.bgY)),
        );
        if (tx !== lastBgTx || ty !== lastBgTy) {
          lastBgTx = tx;
          lastBgTy = ty;
          bgImg.setTranslate(tx, ty);
        }
      }

      if (consumeLive2DHudDirty()) {
        moodCode = getLive2DMoodCode() | 0;
        if (menuOpen) refreshMenuButtons();
      }
      updateHud(dtMs);
    },
  });

  (globalThis as unknown as { frame?: typeof dispatchFrame }).frame = dispatchFrame;
}
