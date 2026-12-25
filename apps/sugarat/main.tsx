/**
 * Sugarat (360x360 round ST77916 LCD, ESP32-S3) entrypoint on upstream
 * PocketJS (`pocketjs@main`, QuickJS-ng) + `@pocketjs/targets/sugarat`.
 */
import { mountRoundCharaApp, SUGARAT_PROFILE } from "../../src/shared/round_app.ts";

// String-literal carriers scanned by `pocket compile` pass 1 to bake the ASCII
// glyph set and bold font slots (FONT.xsBold=7, FONT.smBold=8, FONT.mdBold=9).
const GLYPH_SET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 :|-/%!?.()+<>";
const _BAKED_FONTS = [
  "text-xs font-bold text-white",
  "text-sm font-bold text-white",
  "text-base font-bold text-white",
] as const;
void GLYPH_SET;
void _BAKED_FONTS;

if (typeof (globalThis as { ui?: { createNode?: unknown } }).ui?.createNode === "function") {
  mountRoundCharaApp(SUGARAT_PROFILE);
}
