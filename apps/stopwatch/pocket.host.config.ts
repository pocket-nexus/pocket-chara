import { defineHostConfig } from "@pocketjs/framework/host-config";
import { defineNativeModule } from "@pocketjs/targets/core";
import {
  m5stackStopwatch,
  m5stackStopwatchHost,
} from "@pocketjs/targets/m5stack-stopwatch";

const stopwatchCharaPlugin = defineNativeModule({
  id: "stopwatch-chara-services",
  root: import.meta.dir,
  depends: [m5stackStopwatchHost],
  espIdf: {
    components: ["native/stopwatch_chara"],
    requires: ["stopwatch_chara"],
  },
  hooks: {
    headers: ["stopwatch_chara_plugin.h"],
    init: "stopwatch_chara_plugin_init",
    beforeFrame: "stopwatch_chara_plugin_before_frame",
    onRequest: "stopwatch_chara_plugin_on_request",
    buttons: "stopwatch_chara_plugin_buttons",
  },
  bridge: {
    fields: [
      "hour",
      "minute",
      "second",
      "batteryLevel",
      "charging",
      "keyA",
      "keyB",
      "accelX",
      "accelY",
      "accelZ",
      "gyroX",
      "gyroY",
      "gyroZ",
    ],
  },
});

export default defineHostConfig({
  host: m5stackStopwatch.compose({
    mode: "js",
    modules: [stopwatchCharaPlugin],
    sdkconfig: [
      "CONFIG_COMPILER_OPTIMIZATION_PERF=y",
      "CONFIG_POCKET_APP_PROFILE=y",
    ],
  }),
  app: {
    id: "dev.pocketjs.stopwatch.chara",
    title: "Pocket Chara Live2D (StopWatch)",
    version: "1.0.0",
    entry: "main.tsx",
    output: "stopwatch-chara",
    framework: "solid",
    viewport: { fixed: { logical: [466, 466], presentation: "native" } },
    features: ["input.buttons", "input.touch", "text.glyphs.baked"],
    tickHz: 60,
  },
});
