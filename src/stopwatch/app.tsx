/** @jsxImportSource perceus-ui */
/**
 * M5Stack StopWatch (C152 — 466x466 round AMOLED, ESP32-S3) Perceus-UI v1 App.
 *
 * Full-screen unobstructed Mika Live2D companion:
 *   - Touch & drag anywhere -> eyes, 2.5D head, torso, and spring hair follow your finger
 *   - Tilt StopWatch (IMU)  -> smooth gravity gaze, head/body lean, and hair sway
 *   - Button A              -> cycle 6 expressions (Normal, Happy, Wink, Shy, Surprised, Sleepy)
 *   - Button B              -> toggle IMU tilt follow
 *   - Button A+B            -> toggle ArtMesh layer explode
 *   - Tap top bar           -> optional translucent expression & motion sheet
 */

import { Show, Text, View, defineApp, type Focus, type GestureEvent, type Sub } from "perceus-ui";
import { Live2DStage } from "../shared/Live2DStage";
import {
  createInitialModel,
  cycleMood,
  cyclePhysics,
  cycleTheme,
  moodLabel,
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
  toggleCharUploadAp,
  toggleDrawer,
  toggleExplode,
  toggleImu,
  type Live2DAppModel,
} from "../shared/model";

function init(): Live2DAppModel {
  return createInitialModel("stopwatch");
}

function subscriptions(m: Focus<Live2DAppModel>, sub: Sub) {
  sub.frame((_nowMs, dtMs) => stepAppFrame(m, dtMs));
  sub.every(1000, () => syncClockBattery(m));
  sub.button("A", () => cycleMood(m, 1));
  sub.button("B", () => toggleImu(m));
  sub.button("A+B", () => toggleExplode(m));
}

function StopWatchLive2DView(m: Focus<Live2DAppModel>) {
  const rootBg =
    m.theme === "sakura"
      ? "w-[466px] h-[466px] bg-[#1E1324] overflow-hidden"
      : m.theme === "ocean"
        ? "w-[466px] h-[466px] bg-[#0B1726] overflow-hidden"
        : "w-[466px] h-[466px] bg-[#000000] overflow-hidden";

  const timeLabel = `${pad2(m.hour)}:${pad2(m.minute)}`;
  const exprLabel = moodLabel(m.mood);
  const physLabel = m.physicsLevel === 0 ? "Soft" : m.physicsLevel === 2 ? "Bouncy" : "Balanced";
  const themeLabel = m.theme === "sakura" ? "Sakura" : m.theme === "ocean" ? "Ocean" : "Midnight";
  const charHeader =
    m.charCount > 1 ? `${m.charName} (${m.charIndex + 1}/${m.charCount})` : `${m.charName}`;
  const apSsidText = m.charApSsid ? m.charApSsid : "M5StopWatch";
  const apUrlText = m.charApUrl ? m.charApUrl : "http://192.168.4.1";

  return (
    <View
      class={rootBg}
      debugName="stopwatch-live2d-root"
      onPress={() => stageQuickTap()}
      onPanStart={(e: GestureEvent) => stageTouchStart(e.x - 19, e.y - 42)}
      onPanMove={(e: GestureEvent) => stageTouchMove(e.x - 19, e.y - 42)}
      onPanEnd={() => stageTouchEnd()}
    >
      {/* Full-screen unobstructed 428x428 Live2D ArtMesh Stage + finger-follow field */}
      <Live2DStage m={m} stageSize={428} offsetLeft={19} offsetTop={42} />

      {/* Whisper-light circular-safe top bar (shows time + expression, tap to open controls) */}
      <View
        class="absolute left-[145px] top-[18px] w-[176px] h-[30px] rounded-[15px] bg-[#0C0E1CA6] border border-[#FFFFFF1E] flex flex-row items-center justify-between px-3.5"
        debugName="sw-topbar"
        onPress={() => toggleDrawer(m)}
      >
        <Text class="text-xs font-bold text-[#DCE4FF]">{timeLabel}</Text>
        <Text class="text-xs font-bold text-[#FF9EC0]">{exprLabel}</Text>
      </View>

      {/* Optional Translucent Controls Sheet (hidden by default so character stays 100% unobstructed) */}
      <Show when={m.drawerOpen}>
        <View
          class="absolute left-[48px] top-[58px] w-[370px] h-[366px] rounded-[24px] bg-[#0E1122EE] border border-[#FFFFFF24] flex flex-col justify-between p-4"
          debugName="sw-drawer"
        >
          <View class="w-[338px] h-[30px] flex flex-row items-center justify-between">
            <View class="flex flex-row items-center gap-1.5">
              <View
                class="w-[28px] h-[28px] rounded-[14px] bg-[#1B2038] flex items-center justify-center"
                debugName="sw-char-prev"
                onPress={() => switchCharacter(-1)}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">&lt;</Text>
              </View>
              <Text class="text-sm font-bold text-white">{charHeader}</Text>
              <View
                class="w-[28px] h-[28px] rounded-[14px] bg-[#1B2038] flex items-center justify-center"
                debugName="sw-char-next"
                onPress={() => switchCharacter(1)}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">&gt;</Text>
              </View>
            </View>
            <View class="flex flex-row items-center gap-1.5">
              <View
                class={
                  m.charApActive
                    ? "w-[68px] h-[26px] rounded-[13px] bg-[#2D7A5E] flex items-center justify-center"
                    : "w-[68px] h-[26px] rounded-[13px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-char-ap"
                onPress={() => toggleCharUploadAp(m)}
              >
                <Text class="text-xs font-bold text-white">
                  {m.charApActive ? "AP On" : "Upload"}
                </Text>
              </View>
              <View
                class="w-[54px] h-[26px] rounded-[13px] bg-[#222845] flex items-center justify-center"
                debugName="sw-drawer-close"
                onPress={() => toggleDrawer(m)}
              >
                <Text class="text-xs font-bold text-white">Done</Text>
              </View>
            </View>
          </View>

          <Show when={m.charApActive}>
            <View
              class="w-[338px] h-[44px] rounded-[12px] bg-[#16273A] border border-[#3B79A8] flex flex-col justify-center px-3"
              debugName="sw-ap-banner"
            >
              <Text class="text-xs font-bold text-white">{`Wi-Fi: ${apSsidText}`}</Text>
              <Text class="text-xs text-[#9CD3FF]">{`Open ${apUrlText} to upload .l2d.pak`}</Text>
            </View>
          </Show>

          {/* 6 Expressions (3x2 grid) */}
          <View class="w-[338px] flex flex-col gap-1.5">
            <Text class="text-xs font-bold text-[#9AA8CE]">Expression (Button A)</Text>
            <View class="w-[338px] h-[34px] flex flex-row justify-between">
              <View
                class={
                  m.mood === "calm"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#5B6CFF] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-calm"
                onPress={() => selectMood(m, "calm")}
              >
                <Text class="text-xs font-bold text-white">Normal</Text>
              </View>
              <View
                class={
                  m.mood === "happy"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#FF6E9C] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-happy"
                onPress={() => selectMood(m, "happy")}
              >
                <Text class="text-xs font-bold text-white">Happy</Text>
              </View>
              <View
                class={
                  m.mood === "wink"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#A774FF] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-wink"
                onPress={() => selectMood(m, "wink")}
              >
                <Text class="text-xs font-bold text-white">Wink</Text>
              </View>
            </View>

            <View class="w-[338px] h-[34px] flex flex-row justify-between">
              <View
                class={
                  m.mood === "shy"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#FF82A9] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-shy"
                onPress={() => selectMood(m, "shy")}
              >
                <Text class="text-xs font-bold text-white">Shy</Text>
              </View>
              <View
                class={
                  m.mood === "surprised"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#5BB8FF] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-surprised"
                onPress={() => selectMood(m, "surprised")}
              >
                <Text class="text-xs font-bold text-white">Surprised</Text>
              </View>
              <View
                class={
                  m.mood === "sleepy"
                    ? "w-[108px] h-[34px] rounded-[10px] bg-[#4C78A8] flex items-center justify-center"
                    : "w-[108px] h-[34px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-mood-sleepy"
                onPress={() => selectMood(m, "sleepy")}
              >
                <Text class="text-xs font-bold text-white">Sleepy</Text>
              </View>
            </View>
          </View>

          {/* 4 Motion Presets */}
          <View class="w-[338px] flex flex-col gap-1.5">
            <Text class="text-xs font-bold text-[#9AA8CE]">Motion</Text>
            <View class="w-[338px] h-[32px] flex flex-row justify-between">
              <View
                class="w-[80px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => {
                  playMotion("nod");
                  toggleDrawer(m);
                }}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">Nod</Text>
              </View>
              <View
                class="w-[80px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => {
                  playMotion("tilt");
                  toggleDrawer(m);
                }}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">Tilt</Text>
              </View>
              <View
                class="w-[80px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => {
                  playMotion("breeze");
                  toggleDrawer(m);
                }}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">Breeze</Text>
              </View>
              <View
                class="w-[80px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => {
                  playMotion("bounce");
                  toggleDrawer(m);
                }}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">Bounce</Text>
              </View>
            </View>
          </View>

          {/* Sensor & Rig Toggles */}
          <View class="w-[338px] flex flex-col gap-1.5">
            <View class="w-[338px] h-[32px] flex flex-row justify-between">
              <View
                class={
                  m.imuEnabled
                    ? "w-[165px] h-[32px] rounded-[10px] bg-[#2D7A5E] flex items-center justify-center"
                    : "w-[165px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-btn-imu"
                onPress={() => toggleImu(m)}
              >
                <Text class="text-xs font-bold text-white">
                  {m.imuEnabled ? "IMU Tilt: On" : "IMU Tilt: Off"}
                </Text>
              </View>
              <View
                class={
                  m.explodeOn
                    ? "w-[165px] h-[32px] rounded-[10px] bg-[#5B6CFF] flex items-center justify-center"
                    : "w-[165px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                }
                debugName="sw-btn-explode"
                onPress={() => toggleExplode(m)}
              >
                <Text class="text-xs font-bold text-white">
                  {m.explodeOn ? "Merge layers" : "Explode layers"}
                </Text>
              </View>
            </View>

            <View class="w-[338px] h-[32px] flex flex-row justify-between">
              <View
                class="w-[165px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => cyclePhysics(m)}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">{`Spring: ${physLabel}`}</Text>
              </View>
              <View
                class="w-[165px] h-[32px] rounded-[10px] bg-[#1B2038] flex items-center justify-center"
                onPress={() => cycleTheme(m)}
              >
                <Text class="text-xs font-bold text-[#DCE4FF]">{`Scene: ${themeLabel}`}</Text>
              </View>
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
