/** @jsxImportSource perceus-ui */
/**
 * M5Stack StopWatch (C152 — 466x466 round AMOLED, ESP32-S3) Perceus-UI v1 App.
 *
 * Full-screen unobstructed Mika Live2D companion:
 *   - Touch & drag anywhere -> eyes, 2.5D head, torso, and spring hair follow your finger
 *   - Tilt StopWatch (IMU)  -> smooth gravity gaze, head/body lean, and hair sway
 *   - Button A (Left)       -> cycle 6 expressions (Normal, Happy, Wink, Shy, Surprised, Sleepy)
 *   - Button B (Right)      -> cycle scenic backgrounds (Tech, Sakura, Class, Black)
 *   - Button A + B (Chord)  -> switch character
 *   - Tap top bar           -> optional translucent expression & motion sheet
 */

import { Image, Show, Text, View, defineApp, type Focus, type GestureEvent, type Sub } from "perceus-ui";
import { Live2DStage } from "../shared/Live2DStage";
import {
  createInitialModel,
  cycleMood,
  cyclePhysics,
  cycleTheme,
  cycleTrackingMode,
  pad2,
  playMotion,
  selectMood,
  stageQuickTap,
  stageTouchEnd,
  stageTouchMove,
  stageTouchStart,
  stepAppFrame,
  switchCharacter,
  syncClockBattery,
  themeLabel,
  toggleCharUploadAp,
  toggleDrawer,
  type Live2DAppModel,
} from "../shared/model";

function init(): Live2DAppModel {
  return createInitialModel("stopwatch");
}

function subscriptions(m: Focus<Live2DAppModel>, sub: Sub) {
  sub.frame((_nowMs, dtMs) => stepAppFrame(m, dtMs));
  sub.every(1000, () => syncClockBattery(m));
  sub.button("A", () => cycleMood(m, 1));
  sub.button("B", () => cycleTheme(m));
  sub.button("SELECT", () => switchCharacter(m, 1));
}

function StopWatchLive2DView(m: Focus<Live2DAppModel>) {
  const rootBg =
    m.theme === "midnight"
      ? "w-[466px] h-[466px] bg-[#000000] overflow-hidden"
      : "w-[466px] h-[466px] overflow-hidden";

  const timeLabel = `${pad2(m.hour)}:${pad2(m.minute)}`;
  const pct = m.batteryPct < 0 ? 0 : m.batteryPct > 100 ? 100 : m.batteryPct;
  const batteryLabel = m.charging ? `${pct}%+` : `${pct}%`;
  const batBarW = pct <= 0 ? 0 : Math.max(2, Math.round((pct * 16) / 100));
  const batBarClass = m.charging
    ? "h-[7px] rounded-[2px] bg-[#4ADE80]"
    : pct <= 15
      ? "h-[7px] rounded-[2px] bg-[#F87171]"
      : pct <= 35
        ? "h-[7px] rounded-[2px] bg-[#FBBF24]"
        : "h-[7px] rounded-[2px] bg-[#7DD3FC]";
  const batTextClass = m.charging
    ? "text-xs font-bold text-[#86EFAC]"
    : pct <= 15
      ? "text-xs font-bold text-[#FCA5A5]"
      : "text-xs font-bold text-[#DCE4FF]";
  const physLabel = m.physicsLevel === 0 ? "Soft" : m.physicsLevel === 2 ? "Bouncy" : "Balanced";
  const bgLabel = themeLabel(m.theme);
  const imuLabel = m.trackingMode === "imu" ? "IMU: On" : "IMU: Off";
  const charHeader =
    m.charCount > 1 ? `${m.charName} (${m.charIndex + 1}/${m.charCount})` : `${m.charName}`;
  const apSsidText = m.charApSsid ? m.charApSsid : "M5StopWatch";
  const apUrlText = m.charApUrl ? m.charApUrl : "http://192.168.4.1";

  return (
    <View
      class={rootBg}
      debugName="stopwatch-live2d-root"
      onPress={() => stageQuickTap(m)}
      onPanStart={(e: GestureEvent) => stageTouchStart(e.x - 45, e.y - 90)}
      onPanMove={(e: GestureEvent) => stageTouchMove(e.x - 45, e.y - 90)}
      onPanEnd={() => stageTouchEnd()}
    >
      {/* 1:1 unscaled opaque PSM_5650 static scenic background (4-byte aligned 32-bit blit, ~0 FPS cost) */}
      <Show when={m.theme === "tech"}>
        <Image
          class="absolute left-0 top-0 w-[512px] h-[512px]"
          style={{ translateX: -24, translateY: -24, hitPass: 1 }}
          src="images/bg_tech.png"
        />
      </Show>
      <Show when={m.theme === "sakura"}>
        <Image
          class="absolute left-0 top-0 w-[512px] h-[512px]"
          style={{ translateX: -24, translateY: -24, hitPass: 1 }}
          src="images/bg_sakura.png"
        />
      </Show>
      <Show when={m.theme === "classroom"}>
        <Image
          class="absolute left-0 top-0 w-[512px] h-[512px]"
          style={{ translateX: -24, translateY: -24, hitPass: 1 }}
          src="images/bg_classroom.png"
        />
      </Show>

      {/* Bottom-flush 376x376 Live2D ArtMesh Stage (90+376=466, zero bottom black bar, circular-clipped in raster) */}
      <Live2DStage m={m} stageSize={376} offsetLeft={45} offsetTop={90} />

      {/* Circular-safe top bar (shows time + live battery, tap to open controls) */}
      <View
        class="absolute left-[135px] top-[28px] w-[196px] h-[34px] rounded-[17px] bg-[#0C0E1CC8] border border-[#FFFFFF28] flex flex-row items-center justify-between px-4"
        debugName="sw-topbar"
        onPress={() => toggleDrawer(m)}
      >
        <Text class="text-xs font-bold text-[#DCE4FF]">{timeLabel}</Text>
        <View class="flex flex-row items-center gap-1.5">
          <View class="flex flex-row items-center">
            <View class="w-[20px] h-[11px] rounded-[3px] border border-[#DCE4FF88] p-[1px] flex flex-row items-center">
              <View class={batBarClass} style={{ width: batBarW }} />
            </View>
            <View class="w-[2px] h-[5px] rounded-[1px] bg-[#DCE4FF88]" />
          </View>
          <Text class={batTextClass}>{batteryLabel}</Text>
        </View>
      </View>

      {/* Circular-safe Translucent Controls Sheet (all buttons well inside 466px round bezel) */}
      <Show when={m.drawerOpen}>
        <View
          class="absolute left-[58px] top-[76px] w-[350px] h-[304px] rounded-[36px] bg-[#0E1122F0] border border-[#FFFFFF24] flex flex-col items-center justify-between px-4 py-3.5"
          debugName="sw-drawer"
        >
          {/* Top action row centered safely away from round bezel corners */}
          <View class="w-[220px] h-[32px] flex flex-row items-center justify-center gap-3">
            <View
              class={
                m.charApActive
                  ? "w-[96px] h-[30px] rounded-[15px] bg-[#2D7A5E] flex items-center justify-center"
                  : "w-[96px] h-[30px] rounded-[15px] bg-[#1B2038] flex items-center justify-center"
              }
              debugName="sw-char-ap"
              onPress={() => toggleCharUploadAp(m)}
            >
              <Text class="text-xs font-bold text-white">
                {m.charApActive ? "AP On" : "Upload"}
              </Text>
            </View>
            <View
              class="w-[82px] h-[30px] rounded-[15px] bg-[#262E4F] flex items-center justify-center"
              debugName="sw-drawer-close"
              onPress={() => toggleDrawer(m)}
            >
              <Text class="text-xs font-bold text-white">Done</Text>
            </View>
          </View>

          {/* Character switcher row in wide safe middle of circle */}
          <View class="w-[318px] h-[38px] rounded-[14px] bg-[#141930] border border-[#FFFFFF1A] flex flex-row items-center justify-between px-1.5">
            <View
              class="w-[52px] h-[32px] rounded-[12px] bg-[#212848] flex items-center justify-center"
              debugName="sw-char-prev"
              onPress={() => switchCharacter(m, -1)}
            >
              <Text class="text-sm font-bold text-[#DCE4FF]">&lt;</Text>
            </View>
            <View
              class="w-[196px] h-[32px] flex items-center justify-center"
              debugName="sw-char-label"
              onPress={() => switchCharacter(m, 1)}
            >
              <Text class="text-sm font-bold text-white">{charHeader}</Text>
            </View>
            <View
              class="w-[52px] h-[32px] rounded-[12px] bg-[#212848] flex items-center justify-center"
              debugName="sw-char-next"
              onPress={() => switchCharacter(m, 1)}
            >
              <Text class="text-sm font-bold text-[#DCE4FF]">&gt;</Text>
            </View>
          </View>

          <Show when={m.charApActive}>
            <View
              class="w-[318px] h-[40px] rounded-[12px] bg-[#16273A] border border-[#3B79A8] flex flex-col justify-center px-3"
              debugName="sw-ap-banner"
            >
              <Text class="text-xs font-bold text-white">{`Wi-Fi: ${apSsidText}`}</Text>
              <Text class="text-xs text-[#9CD3FF]">{`Open ${apUrlText} to upload .l2d.pak`}</Text>
            </View>
          </Show>

          {/* 6 Expressions (3x2 grid) */}
          <View class="w-[318px] flex flex-col gap-1.5">
            <View class="w-[318px] h-[32px] flex flex-row justify-between">
              <View
                class={
                  m.mood === "calm"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#5B6CFF] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-calm"
                onPress={() => selectMood(m, "calm")}
              >
                <Text class="text-xs font-bold text-white">Normal</Text>
              </View>
              <View
                class={
                  m.mood === "happy"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#FF6E9C] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-happy"
                onPress={() => selectMood(m, "happy")}
              >
                <Text class="text-xs font-bold text-white">Happy</Text>
              </View>
              <View
                class={
                  m.mood === "wink"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#A774FF] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-wink"
                onPress={() => selectMood(m, "wink")}
              >
                <Text class="text-xs font-bold text-white">Wink</Text>
              </View>
            </View>

            <View class="w-[318px] h-[32px] flex flex-row justify-between">
              <View
                class={
                  m.mood === "shy"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#FF82A9] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-shy"
                onPress={() => selectMood(m, "shy")}
              >
                <Text class="text-xs font-bold text-white">Shy</Text>
              </View>
              <View
                class={
                  m.mood === "surprised"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#5BB8FF] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-surprised"
                onPress={() => selectMood(m, "surprised")}
              >
                <Text class="text-xs font-bold text-white">Surprised</Text>
              </View>
              <View
                class={
                  m.mood === "sleepy"
                    ? "w-[102px] h-[32px] rounded-[10px] bg-[#4C78A8] flex items-center justify-center"
                    : "w-[102px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-sleepy"
                onPress={() => selectMood(m, "sleepy")}
              >
                <Text class="text-xs font-bold text-white">Sleepy</Text>
              </View>
            </View>
          </View>

          {/* 4 Motion & Gimmick Presets */}
          <View class="w-[318px] h-[30px] flex flex-row justify-between">
            <View
              class="w-[75px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              onPress={() => playMotion(m, "nod")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Nod</Text>
            </View>
            <View
              class="w-[75px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              onPress={() => playMotion(m, "breeze")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Breeze</Text>
            </View>
            <View
              class="w-[75px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              debugName="sw-motion-peek"
              onPress={() => playMotion(m, "peek")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Peek</Text>
            </View>
            <View
              class="w-[75px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              debugName="sw-motion-fall"
              onPress={() => playMotion(m, "fall")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Fall</Text>
            </View>
          </View>

          {/* Sensor, Background & Physics Row (centered safely inside lower circular chord) */}
          <View class="w-[298px] h-[30px] flex flex-row justify-between">
            <View
              class={
                m.trackingMode !== "off"
                  ? "w-[90px] h-[30px] rounded-[10px] bg-[#2D7A5E] flex items-center justify-center"
                  : "w-[90px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              }
              debugName="sw-btn-track"
              onPress={() => cycleTrackingMode(m)}
            >
              <Text class="text-xs font-bold text-white">{imuLabel}</Text>
            </View>
            <View
              class="w-[106px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              debugName="sw-btn-bg"
              onPress={() => cycleTheme(m)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">{`BG: ${bgLabel}`}</Text>
            </View>
            <View
              class="w-[90px] h-[30px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
              onPress={() => cyclePhysics(m)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">{physLabel}</Text>
            </View>
          </View>
        </View>
      </Show>
    </View>
  );
}

export default defineApp({
  schema: "m5-stopwatch-live2d-v3",
  init,
  subscriptions,
  view: StopWatchLive2DView,
});
