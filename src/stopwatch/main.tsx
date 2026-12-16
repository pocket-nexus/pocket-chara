/**
 * PocketJS asset-carrier entry for `pocket compile` (StopWatch 466x466 @1x).
 *
 * `pocket compile` scans this Solid entry to bake:
 *   1. Authentic PocketJS bundle header (`POCKET_BINDING_GENERATION`, `profile_hash`,
 *      `SECTION_HOST_INPUTS`, `SECTION_PLAN`)
 *   2. Montserrat font atlases (`ui:font.0`, `ui:font.7`, `ui:font.8`, `ui:font.9`)
 *   3. All 19 Nano Banana 3 RGBA8888 Live2D textures (`ui:img.images/*.png`)
 *
 * Then `bun build --bundle --target=browser --format=iife src/stopwatch/app.ts`
 * + `vendor/m5stack-firmware/tools/pack_oxide_pkb.py --ts-bundle` compiles the
 * pure PocketJS `ui.*` application (`app.oxc`, ZERO Perceus-UI) into `.oxide.pkb`.
 */

import { mount } from "@pocketjs/framework/solid";
import { Image, Text, View } from "@pocketjs/framework/solid/components";

const GLYPH_SET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 :·°~!?.,'\"/%+-()^_<>[]#&=;";

mount(() => (
  <View class="w-[466px] h-[466px] bg-black">
    <Text class="text-xs text-white">{GLYPH_SET}</Text>
    <Text class="text-sm text-white">{GLYPH_SET}</Text>
    <Text class="text-xs font-bold text-white">{GLYPH_SET}</Text>
    <Text class="text-sm font-bold text-white">{GLYPH_SET}</Text>
    <Text class="text-base font-bold text-white">{GLYPH_SET}</Text>
    <Image class="w-[256px] h-[256px]" src="images/mika_hair_back.png" />
    <Image class="w-[256px] h-[256px]" src="images/mika_body.png" />
    <Image class="w-[256px] h-[256px]" src="images/mika_head_base.png" />
    <Image class="w-[128px] h-[256px]" src="images/mika_hair_left.png" />
    <Image class="w-[128px] h-[256px]" src="images/mika_hair_right.png" />
    <Image class="w-[256px] h-[256px]" src="images/mika_hair_front.png" />
    <Image class="w-[256px] h-[128px]" src="images/mika_accessory.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_eye_sclera.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_eye_iris.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_eye_lash.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_eyes_happy.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_eyes_blink.png" />
    <Image class="w-[64px] h-[64px]" src="images/mika_mouth_calm.png" />
    <Image class="w-[64px] h-[64px]" src="images/mika_mouth_happy.png" />
    <Image class="w-[64px] h-[64px]" src="images/mika_mouth_surprised.png" />
    <Image class="w-[64px] h-[64px]" src="images/mika_mouth_shy.png" />
    <Image class="w-[128px] h-[64px]" src="images/mika_blush.png" />
    <Image class="w-[32px] h-[32px]" src="images/particle_heart.png" />
    <Image class="w-[32px] h-[32px]" src="images/particle_star.png" />
    <Image class="w-[512px] h-[512px]" src="images/bg_tech.png" />
    <Image class="w-[512px] h-[512px]" src="images/bg_sakura.png" />
    <Image class="w-[512px] h-[512px]" src="images/bg_classroom.png" />
  </View>
));
