import { defineHostConfig } from "../../vendor/pocketjs/framework/src/host-config.ts";

export default defineHostConfig({
  host: "../../programs/tab5/pocket.host.json",
  app: {
    id: "com.m5stack.tab5.live2d",
    title: "Mika Live2D Studio (Tab5)",
    version: "0.1.0",
    entry: "main.tsx",
    output: "tab5-live2d",
    framework: "solid",
    viewport: { fixed: { logical: [640, 360], presentation: "integer-fit" } },
    features: ["input.touch", "text.glyphs.baked"],
    fonts: {
      regular: "fonts/Montserrat-Medium.ttf",
      bold: "fonts/Montserrat-SemiBold.ttf",
    },
    tickHz: 60,
  },
});
