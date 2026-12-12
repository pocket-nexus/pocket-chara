import { defineHostConfig } from "../../vendor/pocketjs/framework/src/host-config.ts";

export default defineHostConfig({
  host: "../../programs/stopwatch/pocket.host.json",
  app: {
    id: "com.m5stack.stopwatch.live2d",
    title: "Mika Live2D (StopWatch)",
    version: "0.1.0",
    entry: "main.tsx",
    output: "stopwatch-live2d",
    framework: "solid",
    viewport: { fixed: { logical: [466, 466], presentation: "native" } },
    features: ["input.buttons", "input.touch", "text.glyphs.baked"],
    fonts: {
      regular: "fonts/Montserrat-Medium.ttf",
      bold: "fonts/Montserrat-SemiBold.ttf",
    },
    tickHz: 60,
  },
});
