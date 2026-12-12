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
  resetLive2DEngine,
  setLive2DExplode,
  setLive2DMood,
  setLive2DOptions,
  stepLive2DEngine,
  triggerLive2DMotion,
} from "../src/live2d/engine.plain";
import { MIKA_ART_MESHES, MIKA_MESH_ORDER } from "../src/live2d/mika_meshes";
import { resetTextureBridge } from "../src/shared/pak_bridge.plain";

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
  });

  test("3-segment chained hair physics, breeze motion & Tab5 explode mode work cleanly", () => {
    const textures = Object.fromEntries(
      MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i]),
    );
    mountTest(tab5App, { viewport: { w: 640, h: 360 }, tickHz: 60, textures });
    globalThis.ui.setMesh = () => {};

    // Sweep gaze rapidly left -> right + trigger breeze motion
    live2DTouchStart(50, 180);
    for (let i = 0; i < 12; i++) {
      live2DTouchMove(50 + i * 24, 180);
      stepLive2DEngine(16.67);
    }
    live2DTouchEnd();
    triggerLive2DMotion("breeze");
    setLive2DExplode(true);
    setLive2DMood("shy");
    for (let i = 0; i < 30; i++) stepLive2DEngine(16.67);

    const snap = getLive2DStateSnapshot();
    expect(snap.explode).toBeGreaterThan(0.7);
    expect(snap.mood).toBe("shy");
    expect(snap.blush).toBeGreaterThan(0.5);
    expect(Math.abs(snap.hairL2) + Math.abs(snap.hairB2)).toBeGreaterThan(0.05);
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
});
