/** @jsxImportSource perceus-ui */
/**
 * M5Stack Tab5 (ESP32-P4 — 640x360 logical @2x = 1280x720 physical MIPI-DSI) Perceus-UI v1 App.
 *
 * Interactive Nano Banana 3 Live2D ArtMesh Viewer:
 *   - Left 360x360: continuous finger-follow Live2D ArtMesh stage (12 meshes, OP.setMesh)
 *   - Right 280x360: clean Expression (6), Motion (4), and Rig/IMU controls
 */

import { Show, Text, View, defineApp, type Focus, type GestureEvent, type Sub } from "perceus-ui";
import { Live2DStage } from "../shared/Live2DStage";
import {
  createInitialModel,
  cycleMood,
  cyclePhysics,
  cycleTheme,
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
  toggleExplode,
  toggleImu,
  type Live2DAppModel,
} from "../shared/model";

function init(): Live2DAppModel {
  return createInitialModel("tab5");
}

function subscriptions(m: Focus<Live2DAppModel>, sub: Sub) {
  sub.frame((_nowMs, dtMs) => stepAppFrame(m, dtMs));
  sub.every(1000, () => syncClockBattery(m));
  sub.button("A", () => cycleMood(m, 1));
  sub.button("B", () => toggleImu(m));
}

function Tab5Live2DView(m: Focus<Live2DAppModel>) {
  const stageBg =
    m.theme === "sakura"
      ? "w-[360px] h-[360px] bg-[#1F1325] overflow-hidden"
      : m.theme === "ocean"
        ? "w-[360px] h-[360px] bg-[#0B1726] overflow-hidden"
        : "w-[360px] h-[360px] bg-[#0B0D18] overflow-hidden";

  const timeLabel = `${pad2(m.hour)}:${pad2(m.minute)}`;
  const physLabel = m.physicsLevel === 0 ? "Soft" : m.physicsLevel === 2 ? "Bouncy" : "Balanced";
  const themeLabel = m.theme === "sakura" ? "Sakura" : m.theme === "ocean" ? "Ocean" : "Midnight";
  const charMeta =
    m.charCount > 1 ? `Character ${m.charIndex + 1} / ${m.charCount}` : "Live2D Rig Viewer";
  const apSsidText = m.charApSsid ? m.charApSsid : "M5Tab5-Live2D";
  const apUrlText = m.charApUrl ? m.charApUrl : "http://192.168.4.1";

  return (
    <View
      class="w-[640px] h-[360px] bg-[#0C0F1D] flex flex-row overflow-hidden"
      debugName="tab5-live2d-root"
    >
      {/* Left 360x360 Interactive Finger-Follow Live2D ArtMesh Stage */}
      <View
        class={stageBg}
        debugName="tab5-stage-pane"
        onPress={() => stageQuickTap(m)}
        onPanStart={(e: GestureEvent) => stageTouchStart(e.x, e.y - 8)}
        onPanMove={(e: GestureEvent) => stageTouchMove(e.x, e.y - 8)}
        onPanEnd={() => stageTouchEnd()}
      >
        <Live2DStage m={m} stageSize={360} offsetLeft={0} offsetTop={8} />
      </View>

      {/* Right 280x360 Live2D Viewer Panel */}
      <View
        class="w-[280px] h-[360px] bg-[#12162A] flex flex-col justify-between p-4"
        debugName="tab5-studio-panel"
      >
        {/* Header + Character Switcher */}
        <View class="w-[248px] h-[36px] flex flex-row items-center justify-between">
          <View class="flex flex-col">
            <Text class="text-base font-bold text-white">{m.charName}</Text>
            <Text class="text-xs text-[#94A1C8]">{charMeta}</Text>
          </View>
          <View class="flex flex-row items-center gap-1.5">
            <View
              class="w-[26px] h-[26px] rounded-[8px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-char-prev"
              onPress={() => switchCharacter(m, -1)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">&lt;</Text>
            </View>
            <View
              class="w-[26px] h-[26px] rounded-[8px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-char-next"
              onPress={() => switchCharacter(m, 1)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">&gt;</Text>
            </View>
            <View
              class={
                m.charApActive
                  ? "w-[54px] h-[26px] rounded-[8px] bg-[#2D7A5E] flex items-center justify-center"
                  : "w-[54px] h-[26px] rounded-[8px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-char-ap"
              onPress={() => toggleCharUploadAp(m)}
            >
              <Text class="text-xs font-bold text-white">
                {m.charApActive ? "AP" : "Load"}
              </Text>
            </View>
          </View>
        </View>

        <Show when={m.charApActive}>
          <View
            class="w-[248px] h-[36px] rounded-[9px] bg-[#16273A] border border-[#3B79A8] flex flex-col justify-center px-2.5"
            debugName="tab5-ap-banner"
          >
            <Text class="text-xs font-bold text-white">{`${apSsidText} · ${apUrlText}`}</Text>
          </View>
        </Show>

        {/* 6 Expressions (3x2 Grid) */}
        <View class="w-[248px] flex flex-col gap-1.5">
          <Text class="text-xs font-bold text-[#B8C4E6]">Expression</Text>
          <View class="w-[248px] h-[32px] flex flex-row justify-between">
            <View
              class={
                m.mood === "calm"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#5B6CFF] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-calm"
              onPress={() => selectMood(m, "calm")}
            >
              <Text class="text-xs font-bold text-white">Normal</Text>
            </View>
            <View
              class={
                m.mood === "happy"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#FF6E9C] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-happy"
              onPress={() => selectMood(m, "happy")}
            >
              <Text class="text-xs font-bold text-white">Happy</Text>
            </View>
            <View
              class={
                m.mood === "wink"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#A774FF] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-wink"
              onPress={() => selectMood(m, "wink")}
            >
              <Text class="text-xs font-bold text-white">Wink</Text>
            </View>
          </View>
          <View class="w-[248px] h-[32px] flex flex-row justify-between">
            <View
              class={
                m.mood === "shy"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#FF82A9] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-shy"
              onPress={() => selectMood(m, "shy")}
            >
              <Text class="text-xs font-bold text-white">Shy</Text>
            </View>
            <View
              class={
                m.mood === "surprised"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#5BB8FF] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-surprised"
              onPress={() => selectMood(m, "surprised")}
            >
              <Text class="text-xs font-bold text-white">Surprised</Text>
            </View>
            <View
              class={
                m.mood === "sleepy"
                  ? "w-[80px] h-[32px] rounded-[9px] bg-[#4C78A8] flex items-center justify-center"
                  : "w-[80px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-mood-sleepy"
              onPress={() => selectMood(m, "sleepy")}
            >
              <Text class="text-xs font-bold text-white">Sleepy</Text>
            </View>
          </View>
        </View>

        {/* 4 Motion Presets (2x2 Grid) */}
        <View class="w-[248px] flex flex-col gap-1.5">
          <Text class="text-xs font-bold text-[#B8C4E6]">Motion</Text>
          <View class="w-[248px] h-[30px] flex flex-row justify-between">
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-motion-nod"
              onPress={() => playMotion(m, "nod")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Nod</Text>
            </View>
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-motion-tilt"
              onPress={() => playMotion(m, "tilt")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Head Tilt</Text>
            </View>
          </View>
          <View class="w-[248px] h-[30px] flex flex-row justify-between">
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-motion-breeze"
              onPress={() => playMotion(m, "breeze")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Breeze</Text>
            </View>
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              debugName="tab5-motion-bounce"
              onPress={() => playMotion(m, "bounce")}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">Bounce</Text>
            </View>
          </View>
        </View>

        {/* Rig & Sensor Controls */}
        <View class="w-[248px] flex flex-col gap-1.5">
          <View class="w-[248px] h-[32px] flex flex-row justify-between">
            <View
              class={
                m.imuEnabled
                  ? "w-[121px] h-[32px] rounded-[9px] bg-[#2D7A5E] flex items-center justify-center"
                  : "w-[121px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-btn-imu"
              onPress={() => toggleImu(m)}
            >
              <Text class="text-xs font-bold text-white">
                {m.imuEnabled ? "IMU: On" : "IMU: Off"}
              </Text>
            </View>
            <View
              class={
                m.explodeOn
                  ? "w-[121px] h-[32px] rounded-[9px] bg-[#5B6CFF] flex items-center justify-center"
                  : "w-[121px] h-[32px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              }
              debugName="tab5-btn-explode"
              onPress={() => toggleExplode(m)}
            >
              <Text class="text-xs font-bold text-white">
                {m.explodeOn ? "Merge" : "Explode"}
              </Text>
            </View>
          </View>

          <View class="w-[248px] h-[30px] flex flex-row justify-between">
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              onPress={() => cyclePhysics(m)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">{`Spring: ${physLabel}`}</Text>
            </View>
            <View
              class="w-[121px] h-[30px] rounded-[9px] bg-[#1C223D] flex items-center justify-center"
              onPress={() => cycleTheme(m)}
            >
              <Text class="text-xs font-bold text-[#DCE4FF]">{`Scene: ${themeLabel}`}</Text>
            </View>
          </View>
        </View>

        {/* Subtle interaction guide */}
        <View class="w-[248px] h-[18px] flex flex-row items-center">
          <Text class="text-xs text-[#8D9AC2]">Drag stage to guide gaze & head</Text>
        </View>
      </View>
    </View>
  );
}

export default defineApp({
  schema: "m5-tab5-live2d-v3",
  init,
  subscriptions,
  view: Tab5Live2DView,
});
