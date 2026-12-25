import { defineHostConfig } from "@pocketjs/framework/host-config";
import { sugarat } from "@pocketjs/targets/sugarat";

export default defineHostConfig({
  host: sugarat.compose({
    mode: "js",
    sdkconfig: [
      "CONFIG_COMPILER_OPTIMIZATION_PERF=y",
      "CONFIG_POCKET_APP_PROFILE=y",
    ],
  }),
  app: {
    id: "dev.pocketjs.sugarat.chara",
    title: "Pocket Chara Live2D (Sugarat)",
    version: "1.0.0",
    entry: "main.tsx",
    output: "sugarat-chara",
    framework: "solid",
    viewport: { fixed: { logical: [360, 360], presentation: "native" } },
    features: [
      "input.touch",
      "text.glyphs.baked",
      "driver.battery",
      "driver.backlight",
      "driver.tone",
      "driver.imu",
      "driver.button",
      "driver.power",
    ],
    tickHz: 60,
  },
});
