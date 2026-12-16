import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { mountTest } from "perceus-ui/test";
import stopwatchApp from "../src/stopwatch/app";
import tab5App from "../src/tab5/app";
import {
  cycleLive2DMoodCode,
  getLive2DStateSnapshot,
  live2DTouchEnd,
  live2DTouchMove,
  live2DTouchStart,
  loadLive2DCharacterPack,
  resetLive2DEngine,
  setLive2DMood,
  setLive2DOptions,
  stepLive2DEngine,
  triggerLive2DFall,
  triggerLive2DMotion,
  triggerLive2DPeek,
} from "../src/live2d/engine.plain";
import {
  ACC_STYLE_NONE,
  L2D_LAYER_COUNT,
  L2D_TEX_SLOT_COUNT,
  createEmptyMeshLayer,
  decodePakTextureToRgba,
  parseL2dPak,
} from "../src/live2d/character_pack.plain";
import { MIKA_ART_MESHES, MIKA_MESH_ORDER } from "../src/live2d/mika_meshes";
import { resetTextureBridge } from "../src/shared/pak_bridge.plain";
import { switchCharacter } from "../src/shared/model";

function readMeshVert(bytes: Uint8Array, idx: number): { x: number; y: number; u: number; v: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = 8 + idx * 16;
  return {
    x: dv.getFloat32(o, true),
    y: dv.getFloat32(o + 4, true),
    u: dv.getFloat32(o + 8, true),
    v: dv.getFloat32(o + 12, true),
  };
}

describe("Mika Live2D ArtMesh engine & Perceus-UI apps", () => {
  beforeEach(() => {
    resetLive2DEngine();
    resetTextureBridge();
  });

  test("baked ArtMeshes cover all 12 layers with valid triangle indices", () => {
    expect(MIKA_MESH_ORDER.length).toBe(12);
    for (const key of MIKA_MESH_ORDER) {
      const m = MIKA_ART_MESHES[key];
      expect(m.vertexCount).toBeGreaterThan(0);
      expect(m.indexCount % 3).toBe(0);
      expect(m.restVerts.length).toBe(m.vertexCount * 6);
      for (const idx of m.indices) {
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(m.vertexCount);
      }
    }
  });

  test("OP.setMesh submits valid binary mesh buffers for StopWatch app", () => {
    const meshCalls = new Map<number, { tex: number; byteLen: number }>();
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, {
      viewport: { w: 466, h: 466 },
      tickHz: 60,
      textures,
    });
    globalThis.ui.setMesh = (id, tex, data) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength === 0) meshCalls.delete(id);
      else meshCalls.set(id, { tex, byteLen: bytes.byteLength });
    };

    app.tick(2);

    // 11 visible layers in calm normal pose (blush is cleanly skipped when 0)
    expect(meshCalls.size).toBeGreaterThanOrEqual(11);
    for (const [, call] of meshCalls) {
      expect(call.tex).toBeGreaterThanOrEqual(0);
      expect(call.byteLen).toBeGreaterThan(8);
    }
  });

  test("touch drag smoothly guides eyes, 2.5D head, and torso without dragging the sprite", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};
    setLive2DOptions({ imuEnabled: false, autoGaze: false });

    stepLive2DEngine(16.67);
    const restHeadX = readMeshVert(getLive2DStateSnapshot().headBaseBytes, 0).x;

    // Touch and glide toward upper-right quadrant (just like cursor follow in reference video)
    live2DTouchStart(360, 120);
    for (let i = 0; i < 30; i++) {
      live2DTouchMove(370, 115);
      stepLive2DEngine(16.67);
    }
    const looked = getLive2DStateSnapshot();
    const turnedHeadX = readMeshVert(looked.headBaseBytes, 0).x;

    expect(looked.eyeBallX).toBeGreaterThan(0.5);
    expect(looked.eyeBallY).toBeLessThan(-0.3);
    expect(looked.angleX).toBeGreaterThan(0.5);
    expect(looked.angleY).toBeLessThan(-0.3);
    expect(looked.angleZ).toBeGreaterThan(0.1);
    expect(looked.bodyAngleX).toBeGreaterThan(0.2);
    expect(turnedHeadX).toBeGreaterThan(restHeadX + 5);

    // Release finger -> smoothly eases back toward relaxed center
    live2DTouchEnd();
    for (let i = 0; i < 90; i++) stepLive2DEngine(16.67);
    const settled = getLive2DStateSnapshot();
    expect(Math.abs(settled.angleX)).toBeLessThan(0.18);
    expect(Math.abs(settled.eyeBallX)).toBeLessThan(0.18);
  });

  test("Button A cycles all 6 sticky expressions including independent L/R Wink", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};

    const expected = ["happy", "wink", "shy", "surprised", "sleepy", "calm"];
    for (const mood of expected) {
      cycleLive2DMoodCode(1);
      expect(getLive2DStateSnapshot().mood).toBe(mood);
    }

    // Verify Wink keeps left eye open and closes right eye independently
    setLive2DMood("wink");
    for (let i = 0; i < 35; i++) stepLive2DEngine(16.67);
    const winkSnap = getLive2DStateSnapshot();
    expect(winkSnap.mood).toBe("wink");
    expect(winkSnap.leftEyeOpen).toBeGreaterThan(0.8);
    expect(winkSnap.rightEyeOpen).toBeLessThan(0.15);

    // Verify Sleepy closes both eyes
    setLive2DMood("sleepy");
    for (let i = 0; i < 35; i++) stepLive2DEngine(16.67);
    const sleepySnap = getLive2DStateSnapshot();
    expect(sleepySnap.leftEyeOpen).toBeLessThan(0.1);
    expect(sleepySnap.rightEyeOpen).toBeLessThan(0.1);

    // StopWatch top bar shows live battery (not expression), Button B cycles scenic backgrounds,
    // A+B chord (SELECT) switches character, and Gaze toggle is removed (always on)
    const requests: string[] = [];
    (globalThis as { m5?: unknown }).m5 = {
      sync() {},
      request(name: string, text?: string) {
        requests.push(`${name}:${text ?? ""}`);
      },
    };
    const sw = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};
    expect(sw.text()).toContain("92%");
    expect(sw.text()).not.toContain("Normal");
    expect(sw.model().theme).toBe("tech");
    sw.button("B");
    sw.tick(1);
    expect(sw.model().theme).toBe("sakura");
    sw.button("B");
    sw.tick(1);
    expect(sw.model().theme).toBe("classroom");
    sw.button("B");
    sw.tick(1);
    expect(sw.model().theme).toBe("midnight");
    sw.button("B");
    sw.tick(1);
    expect(sw.model().theme).toBe("tech");
    sw.button("SELECT");
    sw.tick(1);
    expect(requests.some((r) => r === "char:next" || r === "char next:")).toBe(true);
    sw.press("sw-topbar");
    sw.tick(1);
    expect(sw.text()).toContain("BG: Tech");
    expect(sw.text()).toContain("IMU: On");
    expect(sw.text()).not.toContain("Gaze:");
    sw.press("sw-btn-bg");
    sw.tick(1);
    expect(sw.text()).toContain("BG: Sakura");
    sw.press("sw-btn-track");
    sw.tick(1);
    expect(sw.text()).toContain("IMU: Off");
    delete (globalThis as { m5?: unknown }).m5;
  });

  test("3-segment chained hair physics, breeze motion & Tab5 camera face-tracking work cleanly", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(tab5App, { viewport: { w: 640, h: 360 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};

    // Sweep gaze rapidly left -> right + trigger breeze motion
    live2DTouchStart(50, 180);
    for (let i = 0; i < 12; i++) {
      live2DTouchMove(50 + i * 24, 180);
      stepLive2DEngine(16.67);
    }
    live2DTouchEnd();
    triggerLive2DMotion("breeze");
    setLive2DMood("shy");
    for (let i = 0; i < 30; i++) stepLive2DEngine(16.67);

    const snap = getLive2DStateSnapshot();
    expect(snap.mood).toBe("shy");
    expect(snap.blush).toBeGreaterThan(0.5);
    expect(snap.faceEnabled).toBe(true);
    expect(Math.abs(snap.hairL2) + Math.abs(snap.hairB2)).toBeGreaterThan(0.05);

    // Feed front-camera face detection via m5.sync bridge (user on right & slightly up, head tilted)
    setLive2DOptions({ imuEnabled: false, autoGaze: false, faceEnabled: true });
    const requests: string[] = [];
    const hw: Record<string, number> = {
      faceReady: 1,
      faceDetected: 1,
      faceX: 0.72,
      faceY: -0.45,
      faceRoll: 0.35,
      faceSize: 0.32,
    };
    (globalThis as { m5?: unknown }).m5 = {
      sync(setNum?: (name: string, val: number) => void) {
        if (!setNum) return;
        for (const k of Object.keys(hw)) setNum(k, hw[k]!);
      },
      request(cmd: string) {
        requests.push(cmd);
      },
    };
    try {
      for (let i = 0; i < 40; i++) stepLive2DEngine(16.67);
      const faceSnap = getLive2DStateSnapshot();
      expect(faceSnap.faceTracking).toBe(true);
      expect(faceSnap.eyeBallX).toBeGreaterThan(0.55);
      expect(faceSnap.angleX).toBeGreaterThan(0.5);
      expect(faceSnap.angleY).toBeLessThan(-0.2);

      // Switch tracking mode to IMU -> strictly mutually exclusive (sends "face off" & disables face)
      app.press("tab5-track-imu");
      app.tick(2);
      expect(requests).toContain("face off");
      expect(getLive2DStateSnapshot().faceEnabled).toBe(false);

      // Switch tracking mode to Off -> neither IMU nor Face active
      app.press("tab5-track-off");
      app.tick(2);
      expect(getLive2DStateSnapshot().faceEnabled).toBe(false);

      // Switch tracking mode back to Face -> sends "face on"
      app.press("tab5-track-face");
      app.tick(2);
      expect(requests).toContain("face on");
      expect(getLive2DStateSnapshot().faceEnabled).toBe(true);

      // Cycle Tab5 scenic backgrounds (Tech -> Sakura -> Class -> Black)
      expect(app.text()).toContain("BG: Tech");
      app.press("tab5-btn-bg");
      app.tick(1);
      expect(app.text()).toContain("BG: Sakura");
      app.press("tab5-btn-bg");
      app.tick(1);
      expect(app.text()).toContain("BG: Class");
      app.press("tab5-btn-bg");
      app.tick(1);
      expect(app.text()).toContain("BG: Black");
    } finally {
      delete (globalThis as { m5?: unknown }).m5;
    }
  });

  test("m5.sync raw pointer bridge and BMI270 IMU drive gaze, head, hair, and space-separated haptics", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};
    setLive2DOptions({ imuEnabled: true, autoGaze: false });

    const hw: Record<string, number> = {
      pointerDown: 0,
      pointerX: 233,
      pointerY: 233,
      accelX: 0,
      accelY: -1.0,
      accelZ: 0,
      gyroX: 0,
      gyroY: 0,
      gyroZ: 0,
    };
    const requests: string[] = [];
    (globalThis as { m5?: unknown }).m5 = {
      sync(setNum?: (name: string, val: number) => void) {
        if (!setNum) return;
        for (const k of Object.keys(hw)) setNum(k, hw[k]!);
      },
      request(cmd: string) {
        requests.push(cmd);
      },
    };

    try {
      // 1. Raw hardware touch drag (zero pan-slop via m5.sync pointerX/Y/Down)
      hw.pointerDown = 1;
      hw.pointerX = 410;
      hw.pointerY = 120;
      for (let i = 0; i < 24; i++) stepLive2DEngine(16.67);
      const dragSnap = getLive2DStateSnapshot();
      expect(dragSnap.eyeBallX).toBeGreaterThan(0.55);
      expect(dragSnap.angleX).toBeGreaterThan(0.5);
      expect(dragSnap.angleY).toBeLessThan(-0.3);

      // Release touch and settle
      hw.pointerDown = 0;
      for (let i = 0; i < 60; i++) stepLive2DEngine(16.67);

      // 2. Tilt StopWatch right (factory gravity: -accelX > 0 when tilted right) + gyro turn
      hw.accelX = -0.65;
      hw.gyroY = 120;
      for (let i = 0; i < 50; i++) stepLive2DEngine(16.67);
      const imuSnap = getLive2DStateSnapshot();
      expect(imuSnap.angleX).toBeGreaterThan(0.45);
      expect(imuSnap.bodyAngleX).toBeGreaterThan(0.25);
      expect(imuSnap.hairL2).toBeGreaterThan(0.15);

      // 3. Space-separated services.c vibrate/tone requests
      cycleLive2DMoodCode(1);
      expect(requests.some((r) => /^vibrate \d+ \d+$/.test(r))).toBe(true);
      expect(requests.some((r) => /^tone \d+ /.test(r))).toBe(true);
    } finally {
      delete (globalThis as { m5?: unknown }).m5;
    }
  });

  test("parses baked .l2d.pak v1 binaries, verifies CRC32, and decodes PSM_T8/4444/8888 textures", () => {
    const swBytes = new Uint8Array(readFileSync("assets/characters/mika/mika-stopwatch.l2d.pak"));
    const parsed = parseL2dPak(swBytes);
    expect(parsed.pack.id).toBe("mika");
    expect(parsed.pack.name).toBe("Mika");
    expect(parsed.pack.scale2x).toBe(false);
    expect(parsed.pack.meshes.length).toBe(L2D_LAYER_COUNT);
    expect(parsed.textures.length).toBe(L2D_TEX_SLOT_COUNT);
    // Alpha-sorted PSM_T8 cuts StopWatch pack size below 180 KiB (was ~279 KiB in PSM_4444)
    expect(swBytes.byteLength).toBeLessThan(180 * 1024);

    // Decode Alpha-sorted PSM_T8 (hairBack, eyeIris) + synthetic PSM_4444 & PSM_8888 textures
    const hairBackTex = parsed.textures.find((t) => t.texSlot === 0)!;
    expect(hairBackTex.psm).toBe(5);
    expect(hairBackTex.pixels[3]).toBe(0); // palette index 0 is transparent
    const hairRgba = decodePakTextureToRgba(hairBackTex);
    expect(hairRgba.byteLength).toBe(hairBackTex.width * hairBackTex.height * 4);

    const irisTex = parsed.textures.find((t) => t.texSlot === 5)!;
    expect(irisTex.psm).toBe(5);
    const irisRgba = decodePakTextureToRgba(irisTex);
    expect(irisRgba.byteLength).toBe(irisTex.width * irisTex.height * 4);

    const synthetic4444 = decodePakTextureToRgba({
      texSlot: 0,
      psm: 2,
      width: 2,
      height: 2,
      flags: 0,
      byteOffset: 0,
      byteLength: 8,
      pixels: new Uint8Array(8).fill(0xff),
    });
    expect(synthetic4444.byteLength).toBe(16);
    expect(synthetic4444[0]).toBe(255);

    const synthetic8888 = decodePakTextureToRgba({
      texSlot: 5,
      psm: 3,
      width: 2,
      height: 2,
      flags: 0,
      byteOffset: 0,
      byteLength: 16,
      pixels: new Uint8Array(16).fill(0x80),
    });
    expect(synthetic8888.byteLength).toBe(16);

    // Tab5 @2x pack validates cleanly too (PSM_T8 < 640 KiB, was ~1.1 MiB)
    const t5Bytes = new Uint8Array(readFileSync("assets/characters/mika/mika-tab5.l2d.pak"));
    const parsedT5 = parseL2dPak(t5Bytes);
    expect(parsedT5.pack.scale2x).toBe(true);
    expect(parsedT5.textures.length).toBe(L2D_TEX_SLOT_COUNT);
    expect(t5Bytes.byteLength).toBeLessThan(640 * 1024);

    // Flipping a single payload byte must fail CRC-32 verification
    const corrupted = new Uint8Array(swBytes);
    corrupted[corrupted.byteLength - 1] ^= 0xff;
    expect(() => parseL2dPak(corrupted)).toThrow(/CRC32/);
  });

  test("hot-swaps external character via m5.sync bridge with optional omitted layers", () => {
    const swBytes = new Uint8Array(readFileSync("assets/characters/mika/mika-stopwatch.l2d.pak"));
    const parsed = parseL2dPak(swBytes);

    // Build a short-haired, accessory-free character ("Ren") with custom head/neck proportions
    const customMeshes = parsed.pack.meshes.map((m, idx) =>
      idx === 0 || idx === 11 ? createEmptyMeshLayer(idx) : m,
    );
    const customRig = [
      0.5, 0.44, 0.21, 0.24, 0.72,
      0.48, 0.478, 0.61,
      0.37, 0.66, 0.36, 0.15, ACC_STYLE_NONE,
      0.0, 0.6, 0.85,
      2, 1, 1.0, 1.0,
      0x07fe, 0x001f, 0, 0,
    ];
    const customHandles = Array.from({ length: L2D_TEX_SLOT_COUNT }, (_, i) =>
      i === 0 || i === 11 ? -1 : 300 + i,
    );

    const meshCalls = new Map<number, { tex: number; byteLen: number }>();
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = (id, tex, data) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength === 0) meshCalls.delete(id);
      else meshCalls.set(id, { tex, byteLen: bytes.byteLength });
    };

    // Start on Mika -> 11 active layers (blush hidden in calm)
    app.tick(2);
    expect(meshCalls.size).toBe(11);

    // Now simulate firmware pushing "Ren" via m5.sync (charGen=1)
    const requests: string[] = [];
    let bridgeStage = 1;
    (globalThis as { m5?: unknown }).m5 = {
      sync(
        cbNum?: (name: string, val: number) => void,
        cbTxt?: (name: string, val: string) => void,
        cbArr?: (name: string, val: number[]) => void,
      ) {
        if (bridgeStage === 1 && cbNum && cbTxt && cbArr) {
          bridgeStage = 0;
          cbNum("charBuiltin", 0);
          cbTxt("charId", "ren");
          cbTxt("charName", "Ren");
          cbNum("charCount", 2);
          cbNum("charIndex", 1);
          cbArr("charRig", customRig);
          cbArr("charTexHandles", customHandles);
          for (let i = 0; i < L2D_LAYER_COUNT; i++) {
            const m = customMeshes[i]!;
            const full = m.fullIndices ?? [];
            cbArr(
              `charMesh${i}`,
              m.vertexCount === 0
                ? [0, 0, 0, 255, 0, 0, 0, 0]
                : [
                    m.vertexCount,
                    m.indexCount,
                    full.length,
                    m.texSlot,
                    ...m.box,
                    ...m.restVerts,
                    ...m.indices,
                    ...full,
                  ],
            );
          }
          cbNum("charGen", 1);
        } else if (bridgeStage === 2 && cbNum && cbTxt) {
          // Exact hardware switch sequence from external pack (idx=1) -> built-in Mika (idx=0):
          // firmware does NOT re-send charRig / charTexHandles!
          bridgeStage = 0;
          cbNum("charBuiltin", 1);
          cbTxt("charId", "mika");
          cbTxt("charName", "Mika");
          cbNum("charCount", 2);
          cbNum("charIndex", 0);
          cbNum("charGen", 2);
        }
      },
      request(cmd: string) {
        requests.push(cmd);
      },
    };

    try {
      app.tick(3);
      const snap = getLive2DStateSnapshot();
      expect(snap.characterId).toBe("ren");
      expect(snap.characterName).toBe("Ren");
      expect(snap.characterIndex).toBe(1);
      expect(snap.characterCount).toBe(2);
      // hairBack (0) and accessory (11) were omitted and cleared, blush hidden -> 9 drawn layers!
      expect(meshCalls.size).toBe(9);
      for (const [, call] of meshCalls) {
        expect(call.tex).toBeGreaterThanOrEqual(300);
      }

      // Switch from external character back to built-in Mika via bridge (must clear stale external handles!)
      meshCalls.clear();
      bridgeStage = 2;
      app.tick(2);
      const mikaSnap = getLive2DStateSnapshot();
      expect(mikaSnap.characterId).toBe("mika");
      expect(mikaSnap.characterName).toBe("Mika");
      expect(mikaSnap.characterIndex).toBe(0);
      expect(mikaSnap.characterCount).toBe(2);
      expect(meshCalls.size).toBe(11);
      for (const [, call] of meshCalls) {
        expect(call.tex).toBeLessThan(300);
      }

      // Direct loadLive2DCharacterPack with real Sora .l2d.pak (odd 7-triangle hairpin mesh!)
      const soraBytes = new Uint8Array(readFileSync("assets/characters/sora/sora-stopwatch.l2d.pak"));
      const soraParsed = parseL2dPak(soraBytes);
      expect(soraParsed.pack.id).toBe("sora");
      expect(soraParsed.pack.name).toBe("Sora");
      loadLive2DCharacterPack(soraParsed.pack, customHandles, { index: 1, count: 2 });
      stepLive2DEngine(16.67);
      expect(getLive2DStateSnapshot().characterId).toBe("sora");

      // Direct loadLive2DCharacterPack back to Mika
      loadLive2DCharacterPack(parsed.pack, customHandles, { index: 0, count: 2 });
      expect(getLive2DStateSnapshot().characterId).toBe("mika");

      // Character switching via StopWatch drawer switcher buttons matches firmware protocol
      app.tick(2);
      app.press("sw-topbar");
      app.press("sw-char-next");
      app.press("sw-char-prev");
      app.press("sw-drawer-close");
      expect(requests).toContain("char next");
      expect(requests).toContain("char prev");
    } finally {
      delete (globalThis as { m5?: unknown }).m5;
    }
  });

  test("Tab5 collapsible menu toggles cleanly, centers stage without losing mesh nodes, and updates pointer bounds", () => {
    const meshNodeIds = new Set<number>();
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(tab5App, { viewport: { w: 640, h: 360 }, tickHz: 60, textures });
    globalThis.ui.setMesh = (id, _tex, data) => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength > 0) meshNodeIds.add(id);
    };
    setLive2DOptions({ imuEnabled: false, autoGaze: false });

    const hw: Record<string, number> = {
      pointerDown: 0,
      pointerX: 0,
      pointerY: 0,
    };
    (globalThis as { m5?: unknown }).m5 = {
      sync(setNum?: (name: string, val: number) => void) {
        if (!setNum) return;
        for (const k of Object.keys(hw)) setNum(k, hw[k]!);
      },
      request() {},
    };

    try {
      app.tick(3);
      const initialIds = [...meshNodeIds].sort((a, b) => a - b);
      expect(initialIds.length).toBe(11);
      expect(getLive2DStateSnapshot().tab5PanelOpen).toBe(true);
      expect(getLive2DStateSnapshot().stageOffsetX).toBe(0);

      // While panel is open, raw touch inside right panel (x=500) must NOT move gaze
      hw.pointerDown = 1;
      hw.pointerX = 500;
      hw.pointerY = 180;
      app.tick(15);
      expect(Math.abs(getLive2DStateSnapshot().eyeBallX)).toBeLessThan(0.05);
      hw.pointerDown = 0;
      app.tick(2);

      // Collapse menu via Hide button — ArtMesh nodes must stay mounted with identical node IDs
      meshNodeIds.clear();
      app.press("tab5-panel-hide");
      app.tick(2);
      expect(getLive2DStateSnapshot().tab5PanelOpen).toBe(false);
      expect(getLive2DStateSnapshot().stageOffsetX).toBe(140);
      expect([...meshNodeIds].sort((a, b) => a - b)).toEqual(initialIds);

      // Touching the top-right floating Menu pill (x=590, y=30) must NOT yank gaze
      hw.pointerDown = 1;
      hw.pointerX = 590;
      hw.pointerY = 30;
      app.tick(15);
      expect(Math.abs(getLive2DStateSnapshot().eyeBallX)).toBeLessThan(0.05);
      hw.pointerDown = 0;
      app.tick(2);

      // Now dragging on the newly exposed right side (x=500, y=180) drives gaze right!
      hw.pointerDown = 1;
      hw.pointerX = 500;
      hw.pointerY = 180;
      app.tick(20);
      expect(getLive2DStateSnapshot().eyeBallX).toBeGreaterThan(0.5);
      hw.pointerDown = 0;
      app.tick(2);

      // Reopen menu via floating Menu pill
      app.press("tab5-panel-show");
      app.tick(2);
      expect(getLive2DStateSnapshot().tab5PanelOpen).toBe(true);
      expect(getLive2DStateSnapshot().stageOffsetX).toBe(0);
    } finally {
      delete (globalThis as { m5?: unknown }).m5;
    }
  });

  test("exponential damping stays frame-rate invariant and body stepped throttling skips idle lower-body redraws", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    let bodySubmits = 0;
    const origSetMesh = globalThis.ui.setMesh;
    const nodeIdsByLayer = new Map<number, number>();
    let firstFrameCalls = 0;
    globalThis.ui.setMesh = (id, tex, data) => {
      if (firstFrameCalls < 12) {
        nodeIdsByLayer.set(tex, id);
        firstFrameCalls++;
      }
      if (tex === 1) bodySubmits++;
      origSetMesh?.(id, tex, data);
    };
    setLive2DOptions({ imuEnabled: false, autoGaze: false });

    // Frame 1 submits body; over 30 quiet frames, stepped throttling skips most redundant body submits
    app.tick(30);
    expect(bodySubmits).toBeGreaterThanOrEqual(1);
    expect(bodySubmits).toBeLessThan(15);

    // Frame-rate invariance: 1 step of 45ms (~22 FPS) must NOT saturate eyeBallX to target (1.0)
    live2DTouchStart(360, 180);
    stepLive2DEngine(45);
    const eyeAfter22FpsStep = getLive2DStateSnapshot().eyeBallX;
    expect(eyeAfter22FpsStep).toBeGreaterThan(0.35);
    expect(eyeAfter22FpsStep).toBeLessThan(0.85);
    live2DTouchEnd();
  });

  test("IMU vigorous shake triggers fall -> offscreen pause -> climb-up pout, while touch-hold prevents falling", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};
    setLive2DOptions({ imuEnabled: true, autoGaze: false });

    const hw: Record<string, number> = { accelX: 0, accelY: -1, gyroX: 0, gyroY: 0 };
    (globalThis as { m5?: unknown }).m5 = {
      sync(setNum?: (name: string, val: number) => void) {
        if (!setNum) return;
        for (const k of Object.keys(hw)) setNum(k, hw[k]!);
      },
      request() {},
    };

    try {
      app.tick(2);
      // 1. Touch-hold protection ("holding onto the glass"): shaking while touching must NOT fall!
      live2DTouchStart(188, 188);
      for (let i = 0; i < 8; i++) {
        hw.accelX = i % 2 === 0 ? 1.8 : -1.8;
        hw.gyroY = i % 2 === 0 ? 280 : -280;
        stepLive2DEngine(25);
      }
      expect(getLive2DStateSnapshot().gimmick).toBe("none");
      expect(getLive2DStateSnapshot().dropY).toBeLessThan(0.05);
      live2DTouchEnd();

      // Clear cooldown & shake hands-free -> must trigger falling!
      hw.accelX = 0;
      hw.gyroY = 0;
      for (let i = 0; i < 30; i++) stepLive2DEngine(30);
      for (let i = 0; i < 10; i++) {
        hw.accelX = i % 2 === 0 ? 1.9 : -1.9;
        hw.gyroY = i % 2 === 0 ? 320 : -320;
        stepLive2DEngine(25);
        if (getLive2DStateSnapshot().gimmick === "falling") break;
      }
      expect(getLive2DStateSnapshot().gimmick).toBe("falling");

      // Advance through falling -> fallen_wait -> climbing_pout -> recovery
      hw.accelX = 0;
      hw.gyroY = 0;
      let sawOffscreen = false;
      let sawPout = false;
      for (let i = 0; i < 240; i++) {
        stepLive2DEngine(30);
        const s = getLive2DStateSnapshot();
        if (s.gimmick === "fallen_wait" && s.dropY >= 1.1) sawOffscreen = true;
        if (s.gimmick === "climbing_pout" && s.poutAmount > 0.75 && s.blush > 0.5) sawPout = true;
      }
      expect(sawOffscreen).toBe(true);
      expect(sawPout).toBe(true);
      expect(getLive2DStateSnapshot().gimmick).toBe("none");
      expect(getLive2DStateSnapshot().dropY).toBeLessThan(0.01);
    } finally {
      delete (globalThis as { m5?: unknown }).m5;
    }
  });

  test("hide-and-peek gimmick ducks below bezel, peeks eyes while glancing, and pops back up", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};
    setLive2DOptions({ imuEnabled: false, autoGaze: false });
    app.tick(2);

    triggerLive2DPeek();
    expect(getLive2DStateSnapshot().gimmick).toBe("peeking");

    let maxDrop = 0;
    let sawPeekLeft = false;
    let sawPeekRight = false;
    for (let i = 0; i < 140; i++) {
      stepLive2DEngine(30);
      const s = getLive2DStateSnapshot();
      if (s.dropY > maxDrop) maxDrop = s.dropY;
      if (s.dropY > 0.35 && s.dropY < 0.60 && s.eyeBallX < -0.3) sawPeekLeft = true;
      if (s.dropY > 0.35 && s.dropY < 0.60 && s.eyeBallX > 0.3) sawPeekRight = true;
    }
    expect(maxDrop).toBeGreaterThan(1.0);
    expect(sawPeekLeft).toBe(true);
    expect(sawPeekRight).toBe(true);
    expect(getLive2DStateSnapshot().gimmick).toBe("none");
    expect(getLive2DStateSnapshot().dropY).toBeLessThan(0.01);

    // Direct fall helper also transitions cleanly into falling
    triggerLive2DFall(-1);
    expect(getLive2DStateSnapshot().gimmick).toBe("falling");
  });

  test("OP.setMeshCage offloads all face/hair/accessory layers with valid spec and params buffers", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    const app = mountTest(stopwatchApp, { viewport: { w: 466, h: 466 }, tickHz: 60, textures });
    const cageCalls = new Map<number, { specLen: number; paramFloats: number; vcount: number; icount: number; basisCount: number; specId: number }>();
    let setMeshCount = 0;
    const uiAny = globalThis.ui as {
      setMesh?: (id: number, tex: number, data: Uint8Array | ArrayBuffer) => void;
      setMeshCage?: (id: number, tex: number, spec: Uint8Array, params: Uint8Array) => void;
    };
    uiAny.setMesh = (_id, tex, data) => {
      if (tex >= 0 && (data instanceof Uint8Array ? data.byteLength : data.byteLength) > 0) {
        setMeshCount++;
      }
    };
    uiAny.setMeshCage = (id, tex, spec, params) => {
      expect(tex).toBeGreaterThanOrEqual(0);
      expect(spec.byteLength).toBeGreaterThan(16);
      const dv = new DataView(spec.buffer, spec.byteOffset, spec.byteLength);
      const vcount = dv.getUint16(0, true);
      const icount = dv.getUint16(2, true);
      const cols = dv.getUint8(4);
      const rows = dv.getUint8(5);
      const basisCount = dv.getUint8(6);
      const specId = dv.getUint32(12, true);
      expect(cols).toBe(3);
      expect(rows).toBe(3);
      expect(basisCount).toBeLessThanOrEqual(5);
      expect(specId).toBeGreaterThan(0);
      expect(spec.byteLength).toBe(16 + vcount * (28 + basisCount * 4) + icount * 2);
      const expectedParamFloats = cols * rows * 2 + 2 + basisCount * 2 + 1;
      expect(params.byteLength).toBe(expectedParamFloats * 4);
      const pf = new Float32Array(params.buffer, params.byteOffset, expectedParamFloats);
      for (let i = 0; i < expectedParamFloats; i++) {
        expect(Number.isFinite(pf[i]!)).toBe(true);
      }
      cageCalls.set(id, { specLen: spec.byteLength, paramFloats: expectedParamFloats, vcount, icount, basisCount, specId });
    };
    try {
      setLive2DOptions({ imuEnabled: false, autoGaze: false });
      app.tick(2);
      // All 10 visible steady-state face/hair/accessory layers (blush is culled when calm, body uses setMesh)
      expect(cageCalls.size).toBe(10);
      // Only body uses setMesh on steady open-eye frames
      expect(setMeshCount).toBeLessThanOrEqual(2);
    } finally {
      delete uiAny.setMeshCage;
    }
  });
});
