import { existsSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  STOPWATCH_PROFILE,
  SUGARAT_PROFILE,
  mountRoundCharaApp,
} from "../src/shared/round_app";
import { BUILTIN_ROSTER, BUILTIN_SCENES } from "../src/generated/builtin_roster";
import { mountStopWatchApp } from "../src/stopwatch/app";
import { mountTab5App } from "../src/tab5/app";
import { BTN, DISPLAY, PROP } from "../src/ui/kit";
import { encodeQrMatrix, uploadQrTexture } from "../src/ui/qr";
import {
  MotionScheduler,
  defineMotion,
  ease,
  parallel,
  spring,
  tween,
  wait,
  waitUntil,
} from "../src/motion/sdk";
import {
  cycleLive2DMoodCode,
  getActiveLive2DCharacterName,
  getLive2DDeviceEnv,
  getLive2DMoodCode,
  getLive2DParallaxOffset,
  getLive2DStateSnapshot,
  live2DTouchEnd,
  live2DTouchMove,
  live2DTouchStart,
  loadLive2DCharacterPack,
  registerLive2DMotion,
  resetLive2DEngine,
  setLive2DMood,
  setLive2DOptions,
  stepLive2DEngine,
  triggerLive2DFall,
  triggerLive2DMotion,
  triggerLive2DMotionById,
  triggerLive2DPeek,
} from "../src/live2d/engine.plain";
import {
  ACC_STYLE_NONE,
  DEFORM_EYEBROW,
  DEFORM_FLIPBOOK,
  DEFORM_FX_OVERLAY,
  L2D_LAYER_COUNT,
  L2D_TEX_SLOT_COUNT,
  OPACITY_FX,
  PARENT_STAGE,
  createEmptyMeshLayer,
  decodePakTextureToRgba,
  parseL2dPak,
} from "../src/live2d/character_pack.plain";
import { MIKA_ART_MESHES, MIKA_MESH_ORDER } from "../src/live2d/mika_meshes";
import { resetTextureBridge } from "../src/shared/pak_bridge.plain";
import { crc32, packMotionFile } from "../tools/pack-motion.mjs";

interface MockNode {
  id: number;
  type: number;
  parent: number;
  children: number[];
  props: Map<number, number>;
  text: string;
  image: number;
}

interface MockUiHost {
  nodes: Map<number, MockNode>;
  meshCalls: Map<number, { tex: number; byteLen: number; bytes: Uint8Array; vcount: number }>;
  cageCalls: Map<
    number,
    {
      tex: number;
      specLen: number;
      paramFloats: number;
      vcount: number;
      icount: number;
      basisCount: number;
      specId: number;
    }
  >;
  uploadedTextures: Map<number, { w: number; h: number; psm: number; byteLen: number }>;
  allText: () => string;
  findButtonByText: (label: string) => number | undefined;
  tapNode: (frameFn: Function, nodeId: number) => void;
  tick: (frameFn: Function, count?: number, buttons?: number) => void;
}

function installMockPocketUi(opts?: {
  enableCage?: boolean;
  textures?: Record<string, number>;
}): MockUiHost {
  let nextId = 2;
  let nextTex = 500;
  const nodes = new Map<number, MockNode>();
  nodes.set(1, {
    id: 1,
    type: 0,
    parent: 0,
    children: [],
    props: new Map(),
    text: "",
    image: -1,
  });

  const meshCalls = new Map<number, { tex: number; byteLen: number; bytes: Uint8Array; vcount: number }>();
  const cageCalls = new Map<
    number,
    {
      tex: number;
      specLen: number;
      paramFloats: number;
      vcount: number;
      icount: number;
      basisCount: number;
      specId: number;
    }
  >();
  const uploadedTextures = new Map<
    number,
    { w: number; h: number; psm: number; byteLen: number }
  >();

  const defaultTextures: Record<string, number> = {
    ...Object.fromEntries(MIKA_MESH_ORDER.map((k, i) => [MIKA_ART_MESHES[k].texture, i])),
    "images/mika_eyes_happy.png": 20,
    "images/mika_eyes_blink.png": 21,
    "images/mika_mouth_happy.png": 22,
    "images/mika_mouth_surprised.png": 23,
    "images/mika_mouth_shy.png": 24,
    "images/bg_tech.png": 30,
    "images/bg_sakura.png": 31,
    "images/bg_classroom.png": 32,
    ...(opts?.textures ?? {}),
  };

  const uiObj: Record<string, unknown> = {
    __textures: defaultTextures,
    createNode(type: number) {
      const id = nextId++;
      nodes.set(id, {
        id,
        type,
        parent: 0,
        children: [],
        props: new Map(),
        text: "",
        image: -1,
      });
      return id;
    },
    destroyNode(id: number) {
      nodes.delete(id);
    },
    insertBefore(parent: number, child: number, _anchor: number) {
      const p = nodes.get(parent);
      const c = nodes.get(child);
      if (p && c) {
        c.parent = parent;
        if (!p.children.includes(child)) p.children.push(child);
      }
    },
    removeChild(parent: number, child: number) {
      const p = nodes.get(parent);
      if (p) p.children = p.children.filter((x) => x !== child);
    },
    setProp(id: number, prop: number, val: number) {
      nodes.get(id)?.props.set(prop, val);
    },
    setText(id: number, text: string) {
      const n = nodes.get(id);
      if (n) n.text = String(text);
    },
    setImage(id: number, tex: number) {
      const n = nodes.get(id);
      if (n) n.image = tex;
    },
    uploadTexture(buf: ArrayBuffer | Uint8Array, w: number, h: number, psm: number) {
      const hdl = nextTex++;
      const byteLen = buf instanceof Uint8Array ? buf.byteLength : buf.byteLength;
      uploadedTextures.set(hdl, { w, h, psm, byteLen });
      return hdl;
    },
    freeTexture(handle: number) {
      uploadedTextures.delete(handle);
    },
    setMesh(id: number, tex: number, data: Uint8Array | ArrayBuffer) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength === 0) meshCalls.delete(id);
      else {
        const copy = new Uint8Array(bytes);
        const vcount = copy.byteLength >= 8 ? new DataView(copy.buffer).getUint16(0, true) : 0;
        meshCalls.set(id, { tex, byteLen: copy.byteLength, bytes: copy, vcount });
      }
    },
  };

  if (opts?.enableCage) {
    uiObj.setMeshCage = (id: number, tex: number, spec: Uint8Array, params: Uint8Array) => {
      const dv = new DataView(spec.buffer, spec.byteOffset, spec.byteLength);
      const vcount = dv.getUint16(0, true);
      const icount = dv.getUint16(2, true);
      const basisCount = dv.getUint8(6);
      const specId = dv.getUint32(12, true);
      cageCalls.set(id, {
        tex,
        specLen: spec.byteLength,
        paramFloats: params.byteLength / 4,
        vcount,
        icount,
        basisCount,
        specId,
      });
    };
  }

  (globalThis as { ui?: unknown }).ui = uiObj;

  function isVisible(id: number): boolean {
    let cur: number | undefined = id;
    while (cur && cur !== 1) {
      const n = nodes.get(cur);
      if (!n) return false;
      if (n.props.get(PROP.display) === 1) return false;
      cur = n.parent;
    }
    return true;
  }

  return {
    nodes,
    meshCalls,
    cageCalls,
    uploadedTextures,
    allText() {
      const parts: string[] = [];
      for (const n of nodes.values()) {
        if (n.type === 1 && n.text && isVisible(n.id)) parts.push(n.text);
      }
      return parts.join(" | ");
    },
    findButtonByText(label: string) {
      for (const n of nodes.values()) {
        if (n.type === 1 && n.text === label && isVisible(n.id)) {
          return n.parent;
        }
      }
      return undefined;
    },
    tapNode(frameFn: Function, nodeId: number) {
      frameFn(0, 0, [100 | (100 << 9)], [nodeId], [0], 0, [], null, [], null, [100, 100]);
      frameFn(0, 0, [], [], [], 0, [], null, [], null, []);
    },
    tick(frameFn: Function, count = 1, buttons = 0) {
      for (let i = 0; i < count; i++) {
        frameFn(buttons, 0, [], [], [], 0, [], null, [], null, []);
      }
    },
  };
}

function readMeshVert(
  bytes: Uint8Array,
  idx: number,
): { x: number; y: number; u: number; v: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = 8 + idx * 16;
  return {
    x: dv.getFloat32(o, true),
    y: dv.getFloat32(o + 4, true),
    u: dv.getFloat32(o + 8, true),
    v: dv.getFloat32(o + 12, true),
  };
}

describe("Pocket-Chara Pure PocketJS ui.* Engine, Motions, QR & Sync", () => {
  beforeEach(() => {
    delete (globalThis as { m5?: unknown }).m5;
    delete (globalThis as { ui?: unknown }).ui;
    delete (globalThis as { frame?: unknown }).frame;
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

  test("pure PocketJS ui.* StopWatch app mounts cleanly and submits OP.setMesh buffers", () => {
    const host = installMockPocketUi();
    const app = mountStopWatchApp();
    host.tick(app.frame, 2);

    expect(host.meshCalls.size).toBeGreaterThanOrEqual(11);
    for (const [, call] of host.meshCalls) {
      expect(call.tex).toBeGreaterThanOrEqual(0);
      expect(call.byteLen).toBeGreaterThan(8);
    }
  });

  test("OP.setMeshCage offloads all face/hair/accessory layers with valid spec and params buffers", () => {
    const host = installMockPocketUi({ enableCage: true });
    const app = mountStopWatchApp();
    setLive2DOptions({ imuEnabled: false, autoGaze: false });
    host.tick(app.frame, 2);

    // 10 steady-state face/hair/accessory layers use setMeshCage (body uses setMesh, blush hidden)
    expect(host.cageCalls.size).toBe(10);
    for (const [, c] of host.cageCalls) {
      expect(c.tex).toBeGreaterThanOrEqual(0);
      expect(c.basisCount).toBeLessThanOrEqual(5);
      expect(c.specId).toBeGreaterThan(0);
      expect(c.specLen).toBe(16 + c.vcount * (28 + c.basisCount * 4) + c.icount * 2);
      expect(c.paramFloats).toBe(9 * 2 + 2 + c.basisCount * 2 + 1);
    }
  });

  test("touch drag smoothly guides eyes, 2.5D head, and torso", () => {
    const host = installMockPocketUi();
    mountStopWatchApp();
    setLive2DOptions({ imuEnabled: false, autoGaze: false });

    stepLive2DEngine(16.67);
    const restHeadX = readMeshVert(getLive2DStateSnapshot().headBaseBytes, 0).x;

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
    expect(turnedHeadX).toBeGreaterThan(restHeadX + 5);

    live2DTouchEnd();
    for (let i = 0; i < 90; i++) stepLive2DEngine(16.67);
    const settled = getLive2DStateSnapshot();
    expect(Math.abs(settled.angleX)).toBeLessThan(0.2);
  });

  test("StopWatch redesigned circular menu, hardware buttons, and Pull-on-Demand Sync + QR overlay work cleanly", () => {
    const requests: string[] = [];
    const hwStr: Record<string, string> = {
      syncState: "idle",
      syncMsg: "Scan Wi-Fi QR to link server",
      syncQr: "",
      syncWifiSsid: "",
    };
    const hwNum: Record<string, number> = {
      batteryPct: 86,
      charging: 0,
      syncHasWifi: 0,
    };
    (globalThis as { m5?: unknown }).m5 = {
      sync(
        cbNum?: (k: string, v: number) => void,
        cbTxt?: (k: string, v: string) => void,
      ) {
        if (cbNum) for (const k of Object.keys(hwNum)) cbNum(k, hwNum[k]!);
        if (cbTxt) for (const k of Object.keys(hwStr)) cbTxt(k, hwStr[k]!);
      },
      request(cmd: string) {
        requests.push(cmd);
      },
    };

    const host = installMockPocketUi();
    const app = mountStopWatchApp();
    host.tick(app.frame, 2);

    // Hardware Button A cycles mood, Button B cycles scene, SELECT switches character
    host.tick(app.frame, 1, BTN.A);
    host.tick(app.frame, 1, 0);
    expect(getLive2DStateSnapshot().mood).toBe("happy");

    host.tick(app.frame, 1, BTN.SELECT);
    host.tick(app.frame, 1, 0);
    expect(requests).toContain("char next");

    // Open redesigned spacious circular menu
    app.openMenu();
    expect(host.allText()).toContain("Mika");
    expect(host.allText()).toContain("Sync");
    expect(host.allText()).toContain("Peek");
    expect(host.allText()).toContain("IMU On");

    // Tap IMU On -> toggles to IMU Off
    const imuBtnId = host.findButtonByText("IMU On")!;
    expect(imuBtnId).toBeGreaterThan(0);
    host.tapNode(app.frame, imuBtnId);
    expect(host.allText()).toContain("IMU Off");

    // Tap Sync -> requests `sync wifi_qr` when no Wi-Fi configured yet
    const syncBtnId = host.findButtonByText("Sync")!;
    host.tapNode(app.frame, syncBtnId);
    expect(requests).toContain("sync wifi_qr");

    // Firmware replies with QR payload -> StopWatch renders QR code texture!
    hwStr.syncState = "wifi_qr";
    hwStr.syncQr = "WIFI:T:WPA;S:StopWatch-1A2B;P:sw112233;;";
    hwStr.syncMsg = "Scan QR -> StopWatch-1A2B";
    for (let i = 0; i < 35; i++) host.tick(app.frame, 1);
    expect(host.uploadedTextures.size).toBeGreaterThanOrEqual(1);
    const qrTex = [...host.uploadedTextures.values()][0]!;
    expect(qrTex.w).toBe(64);
    expect(qrTex.h).toBe(64);
    expect(qrTex.psm).toBe(0); // PSM_5650

    // Closing overlay cancels active QR SoftAP cleanly
    app.closeOverlays();
    expect(requests).toContain("sync cancel");
  });

  test("Tab5 collapsible pure-ui dock toggles cleanly and preserves mesh nodes", () => {
    const requests: string[] = [];
    (globalThis as { m5?: unknown }).m5 = {
      sync() {},
      request(cmd: string) {
        requests.push(cmd);
      },
    };
    const host = installMockPocketUi();
    const app = mountTab5App();
    setLive2DOptions({ imuEnabled: false, autoGaze: false });
    host.tick(app.frame, 2);

    const initialIds = [...host.meshCalls.keys()].sort((a, b) => a - b);
    expect(initialIds.length).toBe(11);
    expect(app.isPanelOpen()).toBe(true);

    const hideBtn = host.findButtonByText("Hide")!;
    host.tapNode(app.frame, hideBtn);
    host.tick(app.frame, 2);
    expect(app.isPanelOpen()).toBe(false);
    expect(getLive2DStateSnapshot().stageOffsetX).toBe(144);
    expect([...host.meshCalls.keys()].sort((a, b) => a - b)).toEqual(initialIds);

    const menuBtn = host.findButtonByText("Menu")!;
    host.tapNode(app.frame, menuBtn);
    host.tick(app.frame, 2);
    expect(app.isPanelOpen()).toBe(true);
    expect(getLive2DStateSnapshot().stageOffsetX).toBe(36);

    // Cycle tracking mode: Face -> IMU -> Off -> Face
    const trackBtn = host.findButtonByText("Track: Face")!;
    host.tapNode(app.frame, trackBtn);
    expect(requests).toContain("face off");
    expect(host.allText()).toContain("Track: IMU");
  });

  test("QR encoder generates valid scannable matrices for Wi-Fi URIs", () => {
    const m = encodeQrMatrix("WIFI:T:WPA;S:StopWatch-4F2A;P:sw001122;;");
    expect(m.size).toBeGreaterThanOrEqual(25);
    expect(m.size).toBeLessThanOrEqual(33);
    expect(m.modules.length).toBe(m.size * m.size);
    // Top-left 7x7 finder pattern outer ring must be dark (1)
    expect(m.modules[0]).toBe(1);
    expect(m.modules[6]).toBe(1);
    expect(m.modules[3 * m.size + 3]).toBe(1);

    installMockPocketUi();
    const h = uploadQrTexture("WIFI:T:WPA;S:StopWatch-4F2A;P:sw001122;;");
    expect(h).toBeGreaterThanOrEqual(500);
  });

  test("Modern TS Motion SDK supports tween, spring, parallel, waitUntil, preemption, and fault isolation", () => {
    const sched = new MotionScheduler();
    const env = getLive2DDeviceEnv();
    const events: string[] = [];
    const fx = {
      haptic: (ms: number, strength?: number) => events.push(`haptic:${ms}:${strength ?? 0}`),
      tone: (hz: number, sec?: number) => events.push(`tone:${hz}:${sec ?? 0}`),
      particle: (kind: string, n?: number) => events.push(`particle:${kind}:${n ?? 1}`),
      setScene: (s: string) => events.push(`scene:${s}`),
    };

    const custom = defineMotion({
      id: "test-bounce",
      name: "Test Bounce",
      priority: 50,
      *play(ctx) {
        yield* parallel(
          tween(ctx.rig, { dropY: -0.12 }, { dur: 0.2, ease: ease.outCubic }),
          spring(ctx.rig, { angleZ: 0.4 }, { stiffness: 260, damping: 18 }),
        );
        ctx.fx.haptic(12, 40);
        ctx.fx.particle("heart", 2);
        yield* wait(0.06);
        yield* waitUntil(() => true, { timeout: 0.1 });
      },
    });
    sched.register(custom);
    expect(sched.triggerById("test-bounce", env, fx)).toBe(true);

    let peakDropY = 0;
    for (let i = 0; i < 30; i++) {
      sched.step(0.02, env, fx);
      if ((sched.patch.dropY ?? 0) < peakDropY) peakDropY = sched.patch.dropY ?? 0;
    }
    expect(peakDropY).toBeLessThan(-0.08);
    expect(events).toContain("haptic:12:40");
    expect(events).toContain("particle:heart:2");

    // Fault isolation: a throwing motion must not crash the engine
    sched.register(
      defineMotion({
        id: "bad-motion",
        name: "Bad",
        priority: 80,
        *play() {
          throw new Error("boom");
        },
      }),
    );
    sched.triggerById("bad-motion", env, fx);
    expect(() => sched.step(0.016, env, fx)).not.toThrow();
    expect(sched.activeId()).toBeNull();
  });

  test("built-in reactive motions respond to real StopWatch hardware sensors (sideways tilt glass squish & low battery)", () => {
    installMockPocketUi();
    mountStopWatchApp();
    setLive2DOptions({ imuEnabled: true, autoGaze: false });

    const hw: Record<string, number> = {
      accelX: 0.92, // tilted sideways!
      accelY: -0.2,
      accelZ: 0.0,
      batteryPct: 80,
      charging: 0,
    };
    (globalThis as { m5?: unknown }).m5 = {
      sync(cbNum?: (k: string, v: number) => void) {
        if (!cbNum) return;
        for (const k of Object.keys(hw)) cbNum(k, hw[k]!);
      },
      request() {},
    };

    // Run until glass-squish triggers
    for (let i = 0; i < 20; i++) stepLive2DEngine(20);
    expect(getLive2DDeviceEnv().imu.orientation).toBe("right");
    expect(getLive2DStateSnapshot().activeMotionId).toBe("glass-squish");

    // Return upright so glass-squish finishes, then drop battery to 10% -> low-battery-sleepy
    hw.accelX = 0;
    hw.accelY = -1.0;
    for (let i = 0; i < 60; i++) stepLive2DEngine(25);

    hw.batteryPct = 10;
    hw.charging = 0;
    for (let i = 0; i < 15; i++) stepLive2DEngine(25);
    expect(getLive2DDeviceEnv().power.lowBattery).toBe(true);
    expect(getLive2DStateSnapshot().activeMotionId).toBe("low-battery-sleepy");

    // Manual trigger of custom registered motion also works seamlessly
    registerLive2DMotion(
      defineMotion({
        id: "wave-hi",
        name: "Wave Hi",
        priority: 90,
        *play(ctx) {
          yield* tween(ctx.rig, { angleX: 0.45 }, { dur: 0.25 });
        },
      }),
    );
    expect(triggerLive2DMotionById("wave-hi")).toBe(true);
    stepLive2DEngine(20);
    expect(getLive2DStateSnapshot().activeMotionId).toBe("wave-hi");
  });

  test.skipIf(!existsSync("vendor/quickjs-oxide/target/release/qjs"))(
    "pack-motion.mjs compiles Modern TS motion into verified MOTP v1 .mot.pak with OXBC v5 & valid CRC32",
    () => {
    const outPath = "/tmp/test-coffee-stretch.mot.pak";
    const res = packMotionFile("assets/motions/coffee-stretch.ts", outPath, "coffee-stretch");
    expect(existsSync(outPath)).toBe(true);
    const bytes = new Uint8Array(readFileSync(outPath));
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x50544f4d); // "MOTP"
    expect(dv.getUint16(4, true)).toBe(1);
    const plen = dv.getUint32(8, true);
    const storedCrc = dv.getUint32(12, true);
    expect(64 + plen).toBe(bytes.byteLength);
    const oxbc = bytes.subarray(64);
    expect(String.fromCharCode(oxbc[0]!, oxbc[1]!, oxbc[2]!, oxbc[3]!)).toBe("OXBC");
    expect(crc32(oxbc)).toBe(storedCrc);
    expect(res.totalBytes).toBeLessThan(12 * 1024);
  });

  test("parses baked .l2d.pak v1 binaries, verifies CRC32, and decodes PSM_T8/4444/8888 textures", () => {
    const swBytes = new Uint8Array(readFileSync("assets/characters/mika/mika-stopwatch.l2d.pak"));
    const parsed = parseL2dPak(swBytes);
    expect(parsed.pack.id).toBe("mika");
    expect(parsed.pack.name).toBe("Mika");
    expect(parsed.pack.meshes.length).toBe(L2D_LAYER_COUNT);
    expect(parsed.textures.length).toBe(L2D_TEX_SLOT_COUNT);
    expect(swBytes.byteLength).toBeLessThan(180 * 1024);

    const hairBackTex = parsed.textures.find((t) => t.texSlot === 0)!;
    expect(hairBackTex.psm).toBe(5);
    const hairRgba = decodePakTextureToRgba(hairBackTex);
    expect(hairRgba.byteLength).toBe(hairBackTex.width * hairBackTex.height * 4);

    const corrupted = new Uint8Array(swBytes);
    corrupted[corrupted.byteLength - 1] ^= 0xff;
    expect(() => parseL2dPak(corrupted)).toThrow(/CRC32/);
  });

  test("IMU vigorous shake triggers fall -> offscreen pause -> climb-up pout, and peek gimmick works", () => {
    installMockPocketUi();
    mountStopWatchApp();
    setLive2DOptions({ imuEnabled: true, autoGaze: false });

    const hw: Record<string, number> = { accelX: 0, accelY: -1, gyroX: 0, gyroY: 0 };
    (globalThis as { m5?: unknown }).m5 = {
      sync(cbNum?: (k: string, v: number) => void) {
        if (!cbNum) return;
        for (const k of Object.keys(hw)) cbNum(k, hw[k]!);
      },
      request() {},
    };

    stepLive2DEngine(16.67);
    // Default (shakeFallEnabled=false): hands-free shake wobbles without tumbling off screen
    for (let i = 0; i < 10; i++) {
      hw.accelX = i % 2 === 0 ? 1.9 : -1.9;
      hw.gyroY = i % 2 === 0 ? 320 : -320;
      stepLive2DEngine(25);
    }
    expect(getLive2DStateSnapshot().gimmick).toBe("none");

    // Opt-in shakeFallEnabled=true: touch-hold prevents fall, hands-free triggers fall
    setLive2DOptions({ shakeFallEnabled: true });
    hw.accelX = 0;
    hw.gyroY = 0;
    for (let i = 0; i < 30; i++) stepLive2DEngine(30);
    live2DTouchStart(188, 188);
    for (let i = 0; i < 8; i++) {
      hw.accelX = i % 2 === 0 ? 1.8 : -1.8;
      hw.gyroY = i % 2 === 0 ? 280 : -280;
      stepLive2DEngine(25);
    }
    expect(getLive2DStateSnapshot().gimmick).toBe("none");
    live2DTouchEnd();

    // Release and shake -> fall!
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

    // Advance through recovery
    hw.accelX = 0;
    hw.gyroY = 0;
    for (let i = 0; i < 240; i++) stepLive2DEngine(30);
    expect(getLive2DStateSnapshot().gimmick).toBe("none");

    // Direct triggers
    triggerLive2DPeek();
    expect(getLive2DStateSnapshot().gimmick).toBe("peeking");
    for (let i = 0; i < 140; i++) stepLive2DEngine(30);
    expect(getLive2DStateSnapshot().gimmick).toBe("none");

    triggerLive2DFall(-1);
    expect(getLive2DStateSnapshot().gimmick).toBe("falling");
  });

  test("hot-swaps external character pack with optional omitted layers cleanly", () => {
    const swBytes = new Uint8Array(readFileSync("assets/characters/mika/mika-stopwatch.l2d.pak"));
    const parsed = parseL2dPak(swBytes);
    const customMeshes = parsed.pack.meshes.map((m, idx) =>
      idx === 0 || idx === 11 ? createEmptyMeshLayer(idx) : m,
    );
    const customRig = [
      0.5, 0.44, 0.21, 0.24, 0.72, 0.48, 0.478, 0.61, 0.37, 0.66, 0.36, 0.15, ACC_STYLE_NONE, 0.0,
      0.6, 0.85, 2, 1, 1.0, 1.0, 0x07fe, 0x001f, 0, 0,
    ];
    const customHandles = Array.from({ length: L2D_TEX_SLOT_COUNT }, (_, i) =>
      i === 0 || i === 11 ? -1 : 300 + i,
    );

    const host = installMockPocketUi();
    const app = mountStopWatchApp();
    host.tick(app.frame, 2);
    expect(host.meshCalls.size).toBe(11);

    let stage = 1;
    (globalThis as { m5?: unknown }).m5 = {
      sync(
        cbNum?: (k: string, v: number) => void,
        cbTxt?: (k: string, v: string) => void,
        cbArr?: (k: string, v: number[]) => void,
      ) {
        if (stage === 1 && cbNum && cbTxt && cbArr) {
          stage = 0;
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
        }
      },
      request() {},
    };

    host.tick(app.frame, 2);
    const snap = getLive2DStateSnapshot();
    expect(snap.characterId).toBe("ren");
    expect(host.meshCalls.size).toBe(9);

    // Direct load back to Mika
    loadLive2DCharacterPack(parsed.pack, customHandles, { index: 0, count: 2 });
    expect(getLive2DStateSnapshot().characterId).toBe("mika");
    triggerLive2DMotion("breeze");
    stepLive2DEngine(16.67);
  });

  test("baked PocketJS, Sora, and Mika v2 packs carry self-describing LayerDesc, adaptive textures, and welded accessories", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const {
      DEFORM_BEND_TIP,
      DEFORM_BODY_TORSO,
      DEFORM_PENDULUM_CHAIN,
      DEFORM_RIGID,
      L2D_PAK_VERSION_V2,
      LAYER_FLAG_STEP_THROTTLE,
      BEND_EAR_L,
      BEND_EAR_R,
      BEND_AHOGE,
      packLayerDescToFloats,
    } = await import("../src/live2d/character_pack.plain");
    const root = resolve(import.meta.dir, "..");
    for (const [slug, suffix] of [
      ["pocketjs", "stopwatch"],
      ["pocketjs", "tab5"],
      ["sora", "stopwatch"],
      ["sora", "tab5"],
      ["mika", "stopwatch"],
    ] as const) {
      const pakPath = resolve(root, `assets/characters/${slug}/${slug}-${suffix}.l2d.pak`);
      const bytes = new Uint8Array(readFileSync(pakPath));
      const parsed = parseL2dPak(bytes);
      expect(parsed.pack.version).toBe(L2D_PAK_VERSION_V2);
      expect(parsed.pack.meshes.length).toBeGreaterThanOrEqual(12);
      // hairBack & body carry data-driven step throttle flags
      expect(parsed.pack.meshes[0]!.desc.deformMode).toBe(DEFORM_PENDULUM_CHAIN);
      expect((parsed.pack.meshes[0]!.desc.flags & LAYER_FLAG_STEP_THROTTLE) !== 0).toBe(true);
      expect(parsed.pack.meshes[1]!.desc.deformMode).toBe(DEFORM_BODY_TORSO);

      const acc =
        slug === "pocketjs"
          ? parsed.pack.meshes.find((m) => m.desc.deformMode === DEFORM_RIGID && m.desc.crownDz > 0.04)!
          : parsed.pack.meshes[11]!;
      expect(acc).toBeDefined();
      if (slug === "mika") {
        expect(acc.desc.deformMode).toBe(DEFORM_BEND_TIP);
        expect(acc.desc.crownDz).toBeLessThan(0);
      } else {
        expect(acc.desc.deformMode).toBe(DEFORM_RIGID);
        expect(acc.desc.crownDz).toBeGreaterThan(0.04);
        expect(acc.vertexCount).toBeGreaterThanOrEqual(4);
        expect(acc.vertexCount).toBeLessThanOrEqual(9);
      }
      // Re-created expressive PocketJS carries non-passport restYaw/restRoll, independent eyebrows,
      // pendulum earring, bend_tip ahoge, welded cartridge hairpin, and shock/smug/playful expression alts!
      if (slug === "pocketjs") {
        expect(parsed.pack.meshes.length).toBe(15);
        const headLayer = parsed.pack.meshes[2]!;
        expect(Math.abs(headLayer.desc.param2)).toBeGreaterThan(0.05); // non-passport 3/4 restYaw
        expect(Math.abs(headLayer.desc.param3)).toBeGreaterThan(0.02); // playful restRoll
        expect(parsed.pack.meshes.some((m) => m.desc.deformMode === DEFORM_EYEBROW)).toBe(true);
        expect(parsed.pack.meshes.some((m) => m.desc.deformMode === DEFORM_BEND_TIP)).toBe(true);
        // eyeLash carries shock (altTex[2]) + smug (altTex[3]); mouth carries playful (altTex[3])
        expect(parsed.pack.meshes[6]!.desc.altTex[2]).toBeLessThan(24);
        expect(parsed.pack.meshes[6]!.desc.altTex[3]).toBeLessThan(24);
        expect(parsed.pack.meshes[7]!.desc.altTex[3]).toBeLessThan(24);
        const earringLayer = parsed.pack.meshes.find(
          (m, idx) => idx >= 11 && m.desc.deformMode === DEFORM_PENDULUM_CHAIN,
        )!;
        expect(earringLayer).toBeDefined();
        const earringTex = parsed.textures.find((t) => t.texSlot === earringLayer.texSlot)!;
        expect(earringTex.height).toBeGreaterThan(earringTex.width);
      }

      // Verify single connected welded accessory component (zero split seams)
      const adj = Array.from({ length: acc.vertexCount }, () => new Set<number>());
      for (let i = 0; i < acc.indexCount; i += 3) {
        const a = acc.indices[i]!;
        const b = acc.indices[i + 1]!;
        const c = acc.indices[i + 2]!;
        adj[a]!.add(b); adj[a]!.add(c);
        adj[b]!.add(a); adj[b]!.add(c);
        adj[c]!.add(a); adj[c]!.add(b);
      }
      const seen = new Set<number>([0]);
      const q = [0];
      while (q.length > 0) {
        const cur = q.pop()!;
        for (const nxt of adj[cur]!) {
          if (!seen.has(nxt)) {
            seen.add(nxt);
            q.push(nxt);
          }
        }
      }
      expect(seen.size).toBe(acc.vertexCount);
    }

    // Verify v2 multi-accessory (14 layers: earL + ahoge + earR + rigid hairpin) via C bridge & OP.setMeshCage!
    const soraBytes = new Uint8Array(
      readFileSync(resolve(root, "assets/characters/sora/sora-stopwatch.l2d.pak")),
    );
    const pjs = parseL2dPak(soraBytes).pack;
    const baseAcc = pjs.meshes[11]!;
    const extraLayers = [
      ...pjs.meshes,
      {
        ...baseAcc,
        key: "acc_ear_l",
        texSlot: 17,
        desc: {
          ...baseAcc.desc,
          layerId: 12,
          texSlot: 17,
          deformMode: DEFORM_BEND_TIP,
          springGroup: BEND_EAR_L,
          crownDz: -0.04,
          tipDz: -0.04,
          rootY: 0.34,
          param0: -0.028,
          param1: 0.036,
          param2: 0.16,
        },
      },
      {
        ...baseAcc,
        key: "acc_ahoge",
        texSlot: 18,
        desc: {
          ...baseAcc.desc,
          layerId: 13,
          texSlot: 18,
          deformMode: DEFORM_BEND_TIP,
          springGroup: BEND_AHOGE,
          crownDz: -0.02,
          tipDz: -0.02,
          rootY: 0.18,
          param0: 0.045,
          param1: -0.008,
          param2: 0.12,
        },
      },
    ];
    const packedDescs: number[] = new Array(extraLayers.length * 16).fill(0);
    for (let i = 0; i < extraLayers.length; i++) {
      packLayerDescToFloats(extraLayers[i]!.desc, packedDescs, i * 16);
    }
    const handles = Array.from({ length: 24 }, (_, i) => 500 + i);
    const rigFloats = [
      pjs.rig.headCx, pjs.rig.headCy, pjs.rig.headRx, pjs.rig.headRy, pjs.rig.neckY,
      pjs.rig.eyeCenterY, pjs.rig.irisCenterY, pjs.rig.mouthCenterY,
      0.37, 0.66, 0.36, 0.15, 5, 1, 1, 1, 0, 1, pjs.rig.eyeSpanX, pjs.rig.eyeSpanY,
      0x3fff, 0x1f, 0.065, 1.0,
    ];
    let sent = false;
    (globalThis as { m5?: unknown }).m5 = {
      sync(
        cbNum?: (k: string, v: number) => void,
        cbTxt?: (k: string, v: string) => void,
        cbArr?: (k: string, v: number[]) => void,
      ) {
        if (!sent && cbNum && cbTxt && cbArr) {
          sent = true;
          cbNum("charBuiltin", 0);
          cbNum("charVersion", 2);
          cbNum("charLayerCount", extraLayers.length);
          cbTxt("charId", "multiacc");
          cbTxt("charName", "MultiAcc");
          cbNum("charCount", 2);
          cbNum("charIndex", 1);
          cbArr("charRig", rigFloats);
          cbArr("charLayerDescs", packedDescs);
          cbArr("charTexHandles", handles);
          for (let i = 0; i < extraLayers.length; i++) {
            const m = extraLayers[i]!;
            const full = m.fullIndices ?? [];
            cbArr(`charMesh${i}`, [
              m.vertexCount, m.indexCount, full.length, m.texSlot,
              ...m.box, ...m.restVerts, ...m.indices, ...full,
            ]);
          }
          cbNum("charGen", 2);
        }
      },
      request() {},
    };
    const host = installMockPocketUi({ enableCage: true });
    const app = mountStopWatchApp();
    host.tick(app.frame, 2);
    expect(getLive2DStateSnapshot().characterId).toBe("multiacc");
    // Rigid hairpin (slot 11) uses basisCount=0; single-component BEND_TIP ear/ahoge (slots 12,13) use basisCount=1!
    const cageEntries = [...host.cageCalls.values()];
    expect(cageEntries.length).toBeGreaterThanOrEqual(11);
    const basisCounts = cageEntries.map((c) => c.basisCount);
    expect(basisCounts.filter((b) => b === 0).length).toBeGreaterThanOrEqual(2);
    expect(basisCounts.filter((b) => b === 1).length).toBe(2);
    expect(BEND_EAR_R).toBe(1);

    // Regression: DEFORM_EYE_LASH falls back to submitJsFallbackLayer during
    // blinks/winks even when OP.setMeshCage is enabled; every vertex must stay finite!
    host.meshCalls.clear();
    setLive2DMood("wink");
    host.tick(app.frame, 8);
    let checkedJsMeshes = 0;
    for (const call of host.meshCalls.values()) {
      if (call.byteLen <= 8 || call.vcount <= 0) continue;
      checkedJsMeshes++;
      for (let i = 0; i < call.vcount; i++) {
        const v = readMeshVert(call.bytes, i);
        expect(Number.isFinite(v.x)).toBe(true);
        expect(Number.isFinite(v.y)).toBe(true);
      }
    }
    expect(checkedJsMeshes).toBeGreaterThanOrEqual(2);
  });

  test("comic-shock motion drives exprOverride, squish/tremor/irisScale/eyebrows, particles, and bg parallax", () => {
    const host = installMockPocketUi({ enableCage: true });
    const app = mountStopWatchApp();
    // Load the new expressive 15-layer PocketJS pack
    const { resolve } = require("node:path");
    const root = resolve(import.meta.dir, "..");
    const pak = parseL2dPak(
      new Uint8Array(readFileSync(resolve(root, "assets/characters/pocketjs/pocketjs-stopwatch.l2d.pak"))),
    );
    const texHandles = Array.from({ length: 24 }, (_, i) => 600 + i);
    loadLive2DCharacterPack(pak.pack, texHandles);
    host.tick(app.frame, 2);

    expect(getLive2DStateSnapshot().characterId).toBe("pocketjs");
    expect(getLive2DStateSnapshot().restYaw).toBeLessThan(-0.1);
    expect(getLive2DStateSnapshot().restRoll).toBeGreaterThan(0.02);

    // Trigger @rotejin-style comic-shock combo motion
    expect(triggerLive2DMotionById("comic-shock")).toBe(true);
    let sawShockExpr = false;
    let sawTinyPupil = false;
    let sawTremor = false;
    let sawSmugAsymBrow = false;
    for (let i = 0; i < 180; i++) {
      host.tick(app.frame, 1);
      const s = getLive2DStateSnapshot();
      if (s.effectiveMood === "shock") sawShockExpr = true;
      if (s.irisScale < 0.65) sawTinyPupil = true;
      if (s.tremor > 0.5) sawTremor = true;
      if (s.effectiveMood === "smug" && s.browLY > 0.3 && s.browRY < 0) {
        sawSmugAsymBrow = true;
      }
    }
    expect(sawShockExpr).toBe(true);
    expect(sawTinyPupil).toBe(true);
    expect(sawTremor).toBe(true);
    expect(sawSmugAsymBrow).toBe(true);
    expect(getLive2DStateSnapshot().activeMotionId).toBe(null);

    // Verify background overscan parallax responds to head angle
    live2DTouchStart(360, 120);
    for (let i = 0; i < 20; i++) {
      live2DTouchMove(360, 120);
      host.tick(app.frame, 1);
    }
    const px = getLive2DParallaxOffset();
    expect(Math.abs(px.bgX)).toBeGreaterThan(2.0);
    live2DTouchEnd();
  });

  test("Living Idle Director produces autonomous eye saccades & micro-acting when hands-free", () => {
    installMockPocketUi({ enableCage: false });
    mountStopWatchApp();
    setLive2DOptions({ imuEnabled: false, autoGaze: true });

    let maxAbsEyeX = 0;
    let maxAbsAngleZ = 0;
    let maxBrowL = 0;
    // Simulate ~6 seconds of hands-free idle
    for (let i = 0; i < 360; i++) {
      stepLive2DEngine(16.67);
      const s = getLive2DStateSnapshot();
      maxAbsEyeX = Math.max(maxAbsEyeX, Math.abs(s.eyeBallX));
      maxAbsAngleZ = Math.max(maxAbsAngleZ, Math.abs(s.angleZ));
      maxBrowL = Math.max(maxBrowL, Math.abs(s.browLY));
    }
    expect(maxAbsEyeX).toBeGreaterThan(0.25);
    expect(maxAbsAngleZ).toBeGreaterThan(0.12);
    expect(maxBrowL).toBeGreaterThan(0.15);
  });

  test("DEFORM_FLIPBOOK & DEFORM_FX_OVERLAY work natively inside .l2d.pak v2 and respond to .mot.pak clips", () => {
    const host = installMockPocketUi({ enableCage: true });
    const app = mountStopWatchApp();
    const { resolve } = require("node:path");
    const root = resolve(import.meta.dir, "..");
    const base = parseL2dPak(
      new Uint8Array(readFileSync(resolve(root, "assets/characters/sora/sora-stopwatch.l2d.pak"))),
    ).pack;

    const flipbookPack = {
      ...base,
      id: "pixel_dancer",
      name: "Pixel Dancer",
      meshes: [
        {
          key: "flipbook_main",
          texture: "clip_idle.png",
          texSlot: 0,
          box: [0.1, 0.05, 0.9, 1.0] as readonly [number, number, number, number],
          vertexCount: 4,
          indexCount: 6,
          restVerts: [
            0.1, 0.05, 0, 0, 0, 0,
            0.9, 0.05, 1, 0, 1, 0,
            0.9, 1.0, 1, 1, 1, 1,
            0.1, 1.0, 0, 1, 0, 1,
          ],
          indices: [0, 1, 2, 0, 2, 3],
          desc: {
            layerId: 0,
            texSlot: 0,
            parent: PARENT_STAGE,
            deformMode: DEFORM_FLIPBOOK,
            springGroup: 0,
            opacityParam: 0,
            flags: 0,
            altTex: [1, 2, 255, 255] as readonly [number, number, number, number],
            crownDz: 0,
            tipDz: 0,
            rootY: 1.0,
            param0: 4, // 4 cols
            param1: 4, // 4 rows
            param2: 16, // 16 frames
            param3: 10, // 10 fps
          },
        },
        {
          key: "fx_comic",
          texture: "fx_shock.png",
          texSlot: 3,
          box: [0.6, 0.1, 0.9, 0.4] as readonly [number, number, number, number],
          vertexCount: 4,
          indexCount: 6,
          restVerts: [
            0.6, 0.1, 0, 0, 0, 0,
            0.9, 0.1, 1, 0, 1, 0,
            0.9, 0.4, 1, 1, 1, 1,
            0.6, 0.4, 0, 1, 0, 1,
          ],
          indices: [0, 1, 2, 0, 2, 3],
          desc: {
            layerId: 1,
            texSlot: 3,
            parent: 0,
            deformMode: DEFORM_FX_OVERLAY,
            springGroup: 0,
            opacityParam: OPACITY_FX,
            flags: 0,
            altTex: [3, 4, 255, 255] as readonly [number, number, number, number],
            crownDz: 0.05,
            tipDz: 0.05,
            rootY: 0,
            param0: 0,
            param1: 0,
            param2: 0,
            param3: 0,
          },
        },
      ],
    };

    loadLive2DCharacterPack(flipbookPack, [700, 701, 702, 703, 704]);
    host.meshCalls.clear();
    host.tick(app.frame, 1);
    const firstCalls = [...host.meshCalls.values()].filter((c) => c.tex === 700 && c.byteLen > 8);
    expect(firstCalls.length).toBe(1);
    const dv0 = new DataView(firstCalls[0]!.bytes.buffer, firstCalls[0]!.bytes.byteOffset);
    const u0Frame0 = dv0.getFloat32(8 + 8, true);

    // Advance 12 frames (~200ms @ 60Hz -> frame 2 in 10fps flipbook!)
    host.tick(app.frame, 12);
    const laterCalls = [...host.meshCalls.values()].filter((c) => c.tex === 700 && c.byteLen > 8);
    const dvLater = new DataView(laterCalls[0]!.bytes.buffer, laterCalls[0]!.bytes.byteOffset);
    const u0Later = dvLater.getFloat32(8 + 8, true);
    expect(u0Later).toBeGreaterThan(u0Frame0 + 0.2);

    // Switch clip via a registered motion
    registerLive2DMotion(
      defineMotion({
        id: "test-flip-clip",
        name: "Test Clip",
        *play(ctx) {
          ctx.rig.clip = 1;
          ctx.rig.fxSlot = 1;
          ctx.rig.fxOpacity = 1;
          yield* wait(0.3);
        },
      }),
    );
    expect(triggerLive2DMotionById("test-flip-clip")).toBe(true);
    host.meshCalls.clear();
    host.tick(app.frame, 2);
    expect([...host.meshCalls.values()].some((c) => c.tex === 701 && c.byteLen > 8)).toBe(true);
  });

  test("baked Kazusa v2 and Setsuna v2 .l2d.pak binaries verify CRC32, layers, and roster registration", () => {
    expect(BUILTIN_ROSTER.length).toBe(8);
    expect(BUILTIN_SCENES.length).toBe(9);
    expect(BUILTIN_ROSTER[0]!.id).toBe("kazusa");
    expect(BUILTIN_ROSTER[1]!.id).toBe("setsuna");

    const kazusa = parseL2dPak(
      new Uint8Array(readFileSync("assets/characters/kazusa/kazusa-stopwatch.l2d.pak")),
    );
    expect(kazusa.pack.id).toBe("kazusa");
    expect(kazusa.pack.version).toBe(2);
    expect(kazusa.pack.meshes.length).toBe(12);
    expect(kazusa.textures.length).toBe(17);

    const setsuna = parseL2dPak(
      new Uint8Array(readFileSync("assets/characters/setsuna/setsuna-stopwatch.l2d.pak")),
    );
    expect(setsuna.pack.id).toBe("setsuna");
    expect(setsuna.pack.version).toBe(2);
    expect(setsuna.pack.meshes.length).toBe(15);
    expect(setsuna.textures.length).toBe(20);
  });

  test("unified round app mounts on both StopWatch (466x466 direct-bridge) and Sugarat (360x360 std-drivers) without Oxide", () => {
    for (const profile of [STOPWATCH_PROFILE, SUGARAT_PROFILE]) {
      const host = installMockPocketUi({ enableCage: true });
      const requests: string[] = [];
      (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice = {
        sync(
          onNum?: (k: string, v: number) => void,
          onTxt?: (k: string, v: string) => void,
          onArr?: (k: string, v: number[]) => void,
        ) {
          if (profile.bridgeMode === "std-drivers") {
            onTxt?.("drivers", "battery,backlight,tone,imu,button,power");
            onNum?.("battery_level", 84);
            onNum?.("battery_charging", 0);
            onArr?.("imu_accel", [0.1, -0.05, 0.98]);
            onArr?.("imu_gyro", [1.0, -2.0, 0.5]);
          } else {
            onNum?.("hour", 20);
            onNum?.("minute", 45);
            onNum?.("batteryLevel", 92);
            onNum?.("charging", 1);
            onNum?.("accelX", 0.08);
            onNum?.("accelY", -0.04);
            onNum?.("accelZ", 0.99);
          }
          return 1;
        },
        request(cmd: string) {
          requests.push(cmd);
          return true;
        },
        textures(bind: (name: string, handle: number) => void) {
          let h = 200;
          for (const sc of BUILTIN_SCENES) {
            if (sc.tex) bind(sc.tex, h++);
          }
          for (const ch of BUILTIN_ROSTER) {
            for (const t of ch.pack.textureNames) {
              if (t) bind(t, h++);
            }
          }
          bind("images/particle_heart.png", h++);
          bind("images/particle_star.png", h++);
          return h - 200;
        },
      };

      mountRoundCharaApp(profile);
      const frameFn = (globalThis as unknown as { frame?: (dt: number, b: number, p: number, x: number, y: number) => void }).frame;
      expect(typeof frameFn).toBe("function");
      host.cageCalls.clear();
      host.tick(frameFn!, 4);
      expect(host.cageCalls.size).toBeGreaterThanOrEqual(8);
      if (profile.bridgeMode === "std-drivers") {
        expect(requests.some((r) => r === "drv:imu.setRate 60")).toBe(true);
      }
      delete (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice;
    }
  });

  test("switching through all 8 BUILTIN_ROSTER characters twice with enableCage preserves geometry and submits valid meshes", () => {
    const host = installMockPocketUi({ enableCage: true });
    (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice = {
      sync: () => 1,
      request: () => true,
      textures(bind: (name: string, handle: number) => void) {
        let h = 300;
        for (const sc of BUILTIN_SCENES) {
          if (sc.tex) bind(sc.tex, h++);
        }
        for (const ch of BUILTIN_ROSTER) {
          for (const t of ch.pack.textureNames) {
            if (t) bind(t, h++);
          }
        }
        bind("images/particle_heart.png", h++);
        bind("images/particle_star.png", h++);
        return h - 300;
      },
    };

    mountRoundCharaApp(STOPWATCH_PROFILE);
    const frameFn = (
      globalThis as unknown as {
        frame?: (dt: number, b: number, p: number, x: number, y: number) => void;
      }
    ).frame!;

    const origCounts = BUILTIN_ROSTER.map((entry) =>
      entry.pack.meshes.map((m) => ({
        restLen: m.restVerts.length,
        idxLen: m.indices.length,
      })),
    );

    // Cycle through all 8 characters TWICE via BTN.SELECT (16 character loads)
    for (let step = 0; step < BUILTIN_ROSTER.length * 2; step++) {
      const expectedIdx = step % BUILTIN_ROSTER.length;
      const expectedChar = BUILTIN_ROSTER[expectedIdx]!;
      host.cageCalls.clear();
      host.meshCalls.clear();
      host.tick(frameFn, 3, 0);

      // Verify immutable roster geometry was NOT wiped in-place
      for (let mIdx = 0; mIdx < expectedChar.pack.meshes.length; mIdx++) {
        const mesh = expectedChar.pack.meshes[mIdx]!;
        expect(mesh.restVerts.length).toBe(origCounts[expectedIdx]![mIdx]!.restLen);
        expect(mesh.indices.length).toBe(origCounts[expectedIdx]![mIdx]!.idxLen);
        expect(mesh.restVerts.length).toBeGreaterThan(0);
        expect(mesh.indices.length).toBeGreaterThan(0);
      }

      // Every active mesh must submit a valid cage or mesh call (no dropped NaN layers)
      const submittedNodes = new Set<number>();
      for (const [id, c] of host.cageCalls) {
        if (c.vcount > 0 && c.icount > 0) submittedNodes.add(id);
      }
      for (const [id, m] of host.meshCalls) {
        if (m.byteLen > 8 && m.vcount > 0) submittedNodes.add(id);
      }
      // All non-zero-opacity layers (everything except hidden blush) must render
      expect(submittedNodes.size).toBeGreaterThanOrEqual(expectedChar.pack.meshes.length - 1);

      // Trigger BTN.SELECT rising edge -> next character, then release
      host.tick(frameFn, 1, BTN.SELECT);
      host.tick(frameFn, 1, 0);
    }

    delete (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice;
  });

  test("StopWatch 3-key arbiter routing: BTN.A cycles mood, BTN.B cycles scene without opening menu, BTN.SELECT switches character", () => {
    const host = installMockPocketUi({ enableCage: true });
    (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice = {
      sync: () => 1,
      request: () => true,
      textures(bind: (name: string, handle: number) => void) {
        let h = 400;
        for (const sc of BUILTIN_SCENES) {
          if (sc.tex) bind(sc.tex, h++);
        }
        for (const ch of BUILTIN_ROSTER) {
          for (const t of ch.pack.textureNames) {
            if (t) bind(t, h++);
          }
        }
        bind("images/particle_heart.png", h++);
        bind("images/particle_star.png", h++);
        return h - 400;
      },
    };

    mountRoundCharaApp(STOPWATCH_PROFILE);
    const frameFn = (
      globalThis as unknown as {
        frame?: (dt: number, b: number, p: number, x: number, y: number) => void;
      }
    ).frame!;

    host.tick(frameFn, 2, 0);
    expect(getActiveLive2DCharacterName()).toBe("Kazusa");
    const mood0 = getLive2DMoodCode();
    // Root's first image child is bgImg
    const bgNode = [...host.nodes.values()].find((n) => n.parent === 2 && n.image >= 0)!;
    const initialBg = bgNode.image;
    // Menu scrim is created hidden (PROP.visible === 0); verify no Done button is visible
    const isMenuVisible = () => {
      const doneBtnId = host.findButtonByText("Done");
      if (!doneBtnId) return false;
      let cur = host.nodes.get(doneBtnId);
      while (cur) {
        if (cur.props.get(PROP.display) === DISPLAY.none) return false;
        cur = cur.parent ? host.nodes.get(cur.parent) : undefined;
      }
      return true;
    };
    expect(isMenuVisible()).toBe(false);

    // 1. BTN.A -> cycles mood, does NOT switch character or open menu
    host.tick(frameFn, 1, BTN.A);
    host.tick(frameFn, 1, 0);
    expect(getLive2DMoodCode()).not.toBe(mood0);
    expect(getActiveLive2DCharacterName()).toBe("Kazusa");
    expect(isMenuVisible()).toBe(false);

    // 2. BTN.B -> cycles scene (bg image changes), does NOT switch character or open menu
    host.tick(frameFn, 1, BTN.B);
    host.tick(frameFn, 1, 0);
    expect(bgNode.image).not.toBe(initialBg);
    expect(getActiveLive2DCharacterName()).toBe("Kazusa");
    expect(isMenuVisible()).toBe(false);

    // 3. BTN.SELECT (A+B chord) -> switches character to Setsuna
    host.tick(frameFn, 1, BTN.SELECT);
    host.tick(frameFn, 1, 0);
    expect(getActiveLive2DCharacterName()).toBe("Setsuna");
    expect(isMenuVisible()).toBe(false);

    delete (globalThis as unknown as { pocketDevice?: unknown }).pocketDevice;
  });
});
