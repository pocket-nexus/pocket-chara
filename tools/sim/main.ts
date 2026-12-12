/**
 * Dual-Device, Dual-Engine Interactive Simulator for Mika Live2D:
 *   - Devices: M5Stack StopWatch (466x466 round AMOLED) & M5Stack Tab5 (640x360 @2x landscape)
 *   - Engines: QuickJS-Oxide WASM (.oxc AOT bytecode) & Pure Browser JS (perceus-ui/browser)
 */

import {
  BrowserInputController,
  createBrowserDomHost,
  mountBrowserApp,
  type BrowserAppHandle,
  type BrowserDomHost,
} from "perceus-ui/browser";
import stopwatchApp from "../../src/stopwatch/app.tsx";
import tab5App from "../../src/tab5/app.tsx";
import { resetLive2DEngine } from "../../src/live2d/engine.plain.ts";
import { resetTextureBridge } from "../../src/shared/pak_bridge.plain.ts";
import {
  L2D_LAYER_COUNT,
  L2D_TEX_SLOT_COUNT,
  decodePakTextureToRgba,
  parseL2dPak,
  type ParsedL2dPak,
} from "../../src/live2d/character_pack.plain.ts";

type TargetDevice = "stopwatch" | "tab5";
type RuntimeMode = "wasm" | "js";

interface WasmTickResult {
  readonly tick: number;
  readonly skippedIdle: boolean;
  readonly hostOps: number;
  readonly instructions: number;
  readonly gcCollections: number;
  readonly liveNodes: number;
}

interface WasmUiSession {
  loadOxc(oxcBytes: Uint8Array): void;
  mount(): void;
  mountWithEncodedModel(encoded: string): void;
  tick(tick: number, buttons: number, touches: Uint32Array, hits: Int32Array): WasmTickResult;
  encodeModel(): string;
  liveNodeCount(): number;
  teardown(): void;
}

interface WasmPkgModule {
  default: (wasmUrl: string) => Promise<unknown>;
  UiSession: new (
    wasmCallbacks: BrowserDomHost["wasmCallbacks"],
    onPortCall: (
      kind: "command" | "request" | "stream_start" | "stream_stop",
      port: string,
      op: string,
      reqId: number,
      argsJson: string,
    ) => void,
    width: number,
    height: number,
    tickHz: number,
  ) => WasmUiSession;
}

const VIEWPORTS: Record<TargetDevice, { w: number; h: number }> = {
  stopwatch: { w: 466, h: 466 },
  tab5: { w: 640, h: 360 },
};

const TICK_HZ = 60;
const STEP_MS = 1000 / TICK_HZ;
const BTN_A = 1 << 0;
const BTN_B = 1 << 1;
const EMPTY_TOUCHES = new Uint32Array(0);
const EMPTY_HITS = new Int32Array(0);

const el = {
  chassis: document.getElementById("device-chassis")!,
  screen: document.getElementById("screen-mount")!,
  overlay: document.getElementById("screen-overlay")!,
  swHwButtons: document.getElementById("sw-hw-buttons")!,
  btnDevSw: document.getElementById("btn-dev-stopwatch")!,
  btnDevTab5: document.getElementById("btn-dev-tab5")!,
  btnModeWasm: document.getElementById("btn-mode-wasm")!,
  btnModeJs: document.getElementById("btn-mode-js")!,
  btnKeyA: document.getElementById("btn-key-a")!,
  btnKeyB: document.getElementById("btn-key-b")!,
  btnKeyAB: document.getElementById("btn-key-ab")!,
  imuX: document.getElementById("imu-x") as HTMLInputElement,
  imuY: document.getElementById("imu-y") as HTMLInputElement,
  imuXVal: document.getElementById("imu-x-val")!,
  imuYVal: document.getElementById("imu-y-val")!,
  imuWave: document.getElementById("imu-wave") as HTMLInputElement,
  btnImuReset: document.getElementById("btn-imu-reset")!,
  ledVibe: document.getElementById("led-vibe")!,
  ledSfx: document.getElementById("led-sfx")!,
  mEngine: document.getElementById("m-engine")!,
  mFps: document.getElementById("m-fps")!,
  mOps: document.getElementById("m-ops")!,
  mInstrs: document.getElementById("m-instrs")!,
  mGc: document.getElementById("m-gc")!,
  mNodes: document.getElementById("m-nodes")!,
  charList: document.getElementById("char-list")!,
  pakDropzone: document.getElementById("pak-dropzone")!,
  pakFileInput: document.getElementById("pak-file-input") as HTMLInputElement,
  pakDropLabel: document.getElementById("pak-drop-label")!,
  assetDesc: document.getElementById("asset-desc")!,
  layerPreview: document.getElementById("layer-preview") as HTMLImageElement,
};

interface SimCharacterEntry {
  id: string;
  name: string;
  isBuiltInDefault: boolean;
  pakUrlSw?: string | null;
  pakUrlT5?: string | null;
  previewGrid?: string | null;
  parsed?: ParsedL2dPak;
  texUrls?: Map<number, string>;
}

const simRoster: SimCharacterEntry[] = [
  {
    id: "mika",
    name: "Mika",
    isBuiltInDefault: true,
    previewGrid: "/preview_layers_grid.png",
  },
];
let activeCharIdx = 0;
let bridgeCharGen = 0;
let simApActive = false;
const PAK_TEXTURE_BASE = 220;

let activeDevice: TargetDevice = "stopwatch";
let activeMode: RuntimeMode = "wasm";
let jsHandle: BrowserAppHandle<unknown> | null = null;
let wasmDomHost: BrowserDomHost | null = null;
let wasmInput: BrowserInputController | null = null;
let wasmSession: WasmUiSession | null = null;
let wasmRafId: number | null = null;
let wasmModCache: WasmPkgModule | null = null;
let buttonPulseMask = 0;

const artifactCache: Partial<Record<TargetDevice, { oxc: Uint8Array; stylesJson: string; textures: Record<string, number> }>> = {};

// ---------------------------------------------------------------------------
// Simulated M5Stack Hardware Bridge (`globalThis.m5`)
// ---------------------------------------------------------------------------

let vibeTimer: number | null = null;
let sfxTimer: number | null = null;

function flashLed(node: HTMLElement, cls: string, ms: number): void {
  node.classList.add(cls);
  const existing = cls === "flash-vibe" ? vibeTimer : sfxTimer;
  if (existing !== null) window.clearTimeout(existing);
  const id = window.setTimeout(() => node.classList.remove(cls), ms);
  if (cls === "flash-vibe") vibeTimer = id;
  else sfxTimer = id;
}

function encodeMeshForBridge(parsed: ParsedL2dPak, layerIdx: number): number[] {
  const m = parsed.pack.meshes[layerIdx];
  if (!m || m.vertexCount === 0) return [0, 0, 0, 255, 0, 0, 0, 0];
  const full = m.fullIndices ?? [];
  return [
    m.vertexCount,
    m.indexCount,
    full.length,
    m.texSlot,
    m.box[0],
    m.box[1],
    m.box[2],
    m.box[3],
    ...m.restVerts,
    ...m.indices,
    ...full,
  ];
}

function encodeRigForBridge(parsed: ParsedL2dPak): number[] {
  const r = parsed.pack.rig;
  return [
    r.headCx,
    r.headCy,
    r.headRx,
    r.headRy,
    r.neckY,
    r.eyeCenterY,
    r.irisCenterY,
    r.mouthCenterY,
    r.accSplitL,
    r.accSplitR,
    r.accEarSeamY,
    r.accAhogeSeamY,
    r.accStyle,
    r.hairBackSway,
    r.hairSideSway,
    r.bangsSway,
    r.defaultTheme,
    r.defaultPhysics,
    r.eyeSpanX,
    r.eyeSpanY,
    r.layerMask,
    r.exprMask,
    r.accDz,
    0,
  ];
}

function decodePakTexturesToDataUrls(parsed: ParsedL2dPak): Map<number, string> {
  const map = new Map<number, string>();
  const canvas = document.createElement("canvas");
  for (const tex of parsed.textures) {
    canvas.width = tex.width;
    canvas.height = tex.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    const rgba = decodePakTextureToRgba(tex);
    const imgData = new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength), tex.width, tex.height);
    ctx.putImageData(imgData, 0, 0);
    map.set(tex.texSlot, canvas.toDataURL("image/png"));
  }
  return map;
}

function installM5Bridge(textureMap: Record<string, number>): void {
  let publishedGen = -1;
  (globalThis as Record<string, unknown>).m5 = {
    textures(bind: (name: string, handle: number) => void) {
      for (const [k, v] of Object.entries(textureMap)) {
        bind(k, v);
      }
    },
    sync(
      cbNum?: (name: string, val: number) => void,
      cbTxt?: (name: string, val: string) => void,
      cbArr?: (name: string, val: number[]) => void,
    ) {
      if (cbNum) {
        const now = new Date();
        const t = performance.now() * 0.001;
        cbNum("hour", now.getHours());
        cbNum("minute", now.getMinutes());
        cbNum("batteryPct", 92);
        cbNum("charging", 0);

        let ax = Number(el.imuX.value);
        let ay = Number(el.imuY.value);
        if (el.imuWave.checked) {
          ax = Math.sin(t * 1.35) * 0.52;
          ay = Math.cos(t * 0.95) * 0.25;
        }
        cbNum("accelX", ax);
        cbNum("accelY", ay);
        cbNum("accelZ", Math.sqrt(Math.max(0.05, 1 - ax * ax - ay * ay)));
        cbNum("charCount", simRoster.length);
        cbNum("charIndex", activeCharIdx);
        cbNum("charApActive", simApActive ? 1 : 0);
      }
      if (cbTxt) {
        const cur = simRoster[activeCharIdx] ?? simRoster[0]!;
        cbTxt("charId", cur.id);
        cbTxt("charName", cur.name);
        cbTxt("charApSsid", activeDevice === "stopwatch" ? "M5StopWatch-Sim" : "M5Tab5-Sim");
        cbTxt("charApUrl", "http://192.168.4.1");
      }
      if (publishedGen !== bridgeCharGen) {
        publishedGen = bridgeCharGen;
        const cur = simRoster[activeCharIdx] ?? simRoster[0]!;
        if (cbNum) {
          cbNum("charBuiltin", cur.isBuiltInDefault ? 1 : 0);
        }
        if (!cur.isBuiltInDefault && cur.parsed && cbArr) {
          const handles = new Array<number>(L2D_TEX_SLOT_COUNT).fill(-1);
          for (const tex of cur.parsed.textures) {
            handles[tex.texSlot] = PAK_TEXTURE_BASE + tex.texSlot;
          }
          cbArr("charRig", encodeRigForBridge(cur.parsed));
          cbArr("charTexHandles", handles);
          for (let i = 0; i < L2D_LAYER_COUNT; i++) {
            cbArr(`charMesh${i}`, encodeMeshForBridge(cur.parsed, i));
          }
        }
        if (cbNum) {
          cbNum("charGen", bridgeCharGen);
        }
      }
    },
    request(cmd: string) {
      if (cmd.startsWith("vibrate")) {
        flashLed(el.ledVibe, "flash-vibe", 180);
      } else if (cmd.startsWith("tone")) {
        flashLed(el.ledSfx, "flash-sfx", 180);
      } else if (cmd === "char next") {
        void selectCharacterIndex((activeCharIdx + 1) % simRoster.length);
      } else if (cmd === "char prev") {
        void selectCharacterIndex((activeCharIdx + simRoster.length - 1) % simRoster.length);
      } else if (cmd === "char ap_start") {
        simApActive = true;
      } else if (cmd === "char ap_stop") {
        simApActive = false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Artifact Loading
// ---------------------------------------------------------------------------

const SIM_TEXTURES: readonly string[] = [
  "mika_hair_back.png",
  "mika_body.png",
  "mika_head_base.png",
  "mika_blush.png",
  "mika_eye_sclera.png",
  "mika_eye_iris.png",
  "mika_eye_lash.png",
  "mika_eyes_happy.png",
  "mika_eyes_blink.png",
  "mika_mouth_calm.png",
  "mika_mouth_happy.png",
  "mika_mouth_surprised.png",
  "mika_mouth_shy.png",
  "mika_hair_left.png",
  "mika_hair_right.png",
  "mika_hair_front.png",
  "mika_accessory.png",
  "particle_heart.png",
  "particle_star.png",
];
const SIM_TEXTURE_BASE = 100;

async function loadDeviceArtifacts(device: TargetDevice) {
  if (artifactCache[device]) return artifactCache[device]!;
  const [oxcRes, stylesRes] = await Promise.all([
    fetch(`/artifacts/${device}/app.oxc`, { cache: "no-store" }),
    fetch(`/artifacts/${device}/styles.json`, { cache: "no-store" }),
  ]);
  if (!oxcRes.ok || !stylesRes.ok) {
    throw new Error(`Failed to fetch ${device} artifacts (oxc=${oxcRes.status}, styles=${stylesRes.status})`);
  }
  const oxc = new Uint8Array(await oxcRes.arrayBuffer());
  const rawStyles = await stylesRes.text();
  const parsed = JSON.parse(rawStyles) as { images?: Array<{ id: number; path: string }> };
  const images = parsed.images ? [...parsed.images] : [];
  const textures: Record<string, number> = {};
  for (const img of images) {
    const key = img.path.startsWith("/") ? img.path.slice(1) : img.path;
    if (textures[key] === undefined) {
      textures[key] = img.id;
    }
  }
  // Ensure every Mika ArtMesh texture is registered at deterministic SIM_TEXTURE_BASE + i
  for (let i = 0; i < SIM_TEXTURES.length; i++) {
    const fname = SIM_TEXTURES[i]!;
    const id = SIM_TEXTURE_BASE + i;
    const urlPath = `images/${fname}`;
    images.push({ id, path: urlPath });
    textures[fname] = id;
    textures[urlPath] = id;
  }
  parsed.images = images;
  const stylesJson = JSON.stringify(parsed);
  const entry = { oxc, stylesJson, textures };
  artifactCache[device] = entry;
  return entry;
}

async function loadWasmModule(): Promise<WasmPkgModule> {
  if (wasmModCache) return wasmModCache;
  const jsUrl = new URL("/pkg/quickjs_oxide_web.js", window.location.origin).href;
  const wasmUrl = new URL("/pkg/quickjs_oxide_web_bg.wasm", window.location.origin).href;
  const mod = (await import(/* @vite-ignore */ jsUrl)) as WasmPkgModule;
  await (mod.default as (opts: { module_or_path: string }) => Promise<unknown>)({
    module_or_path: wasmUrl,
  });
  wasmModCache = mod;
  return mod;
}

// ---------------------------------------------------------------------------
// Runtime Mounting & Hot Switching
// ---------------------------------------------------------------------------

function showOverlay(html: string | null): void {
  if (html === null) {
    el.overlay.classList.add("hidden");
    el.overlay.innerHTML = "";
  } else {
    el.overlay.innerHTML = html;
    el.overlay.classList.remove("hidden");
  }
}

function teardownActive(): void {
  if (wasmRafId !== null) {
    cancelAnimationFrame(wasmRafId);
    wasmRafId = null;
  }
  if (jsHandle) {
    jsHandle.unmount();
    jsHandle = null;
  }
  resetLive2DEngine();
  resetTextureBridge();
  if (wasmInput) {
    wasmInput.dispose();
    wasmInput = null;
  }
  if (wasmSession) {
    try {
      wasmSession.teardown();
    } catch {
      // ignore teardown errors
    }
    wasmSession = null;
  }
  if (wasmDomHost) {
    wasmDomHost.reset();
    wasmDomHost = null;
  }
  el.screen.replaceChildren();
}

function updateChrome(): void {
  el.chassis.className = `chassis chassis-${activeDevice}`;
  el.swHwButtons.classList.toggle("hidden", activeDevice !== "stopwatch");
  el.btnDevSw.classList.toggle("active", activeDevice === "stopwatch");
  el.btnDevTab5.classList.toggle("active", activeDevice === "tab5");
  el.btnModeWasm.classList.toggle("active", activeMode === "wasm");
  el.btnModeJs.classList.toggle("active", activeMode === "js");
  el.mEngine.textContent =
    activeMode === "wasm" ? "QuickJS-Oxide WASM (.oxc)" : "Pure Browser JS";
}

async function mountCurrent(): Promise<void> {
  teardownActive();
  updateChrome();

  const viewport = VIEWPORTS[activeDevice];
  const artifacts = await loadDeviceArtifacts(activeDevice);
  const curChar = simRoster[activeCharIdx] ?? simRoster[0]!;
  let effectiveStylesJson = artifacts.stylesJson;
  const effectiveTextures = { ...artifacts.textures };

  if (!curChar.isBuiltInDefault && curChar.parsed && curChar.texUrls) {
    const parsedStyles = JSON.parse(artifacts.stylesJson) as { images?: Array<{ id: number; path: string }> };
    const imgs = parsedStyles.images ? [...parsedStyles.images] : [];
    for (const [slotIdx, dataUrl] of curChar.texUrls.entries()) {
      const id = PAK_TEXTURE_BASE + slotIdx;
      imgs.push({ id, path: dataUrl });
      effectiveTextures[`${curChar.id}_slot_${slotIdx}`] = id;
    }
    parsedStyles.images = imgs;
    effectiveStylesJson = JSON.stringify(parsedStyles);
  }

  installM5Bridge(effectiveTextures);

  let fpsFrames = 0;
  let fpsLastMs = performance.now();

  if (activeMode === "js") {
    showOverlay(null);
    const appDef = activeDevice === "stopwatch" ? stopwatchApp : tab5App;
    jsHandle = mountBrowserApp(appDef, {
      rootEl: el.screen,
      viewport,
      tickHz: TICK_HZ,
      stylesJson: effectiveStylesJson,
      textures: effectiveTextures,
      onFrame: (stats) => {
        fpsFrames += 1;
        const now = performance.now();
        if (now - fpsLastMs >= 450) {
          const fps = (fpsFrames * 1000) / (now - fpsLastMs);
          el.mFps.textContent = `${fps.toFixed(1)} FPS`;
          fpsFrames = 0;
          fpsLastMs = now;
        }
        el.mOps.textContent = String(stats.hostOps);
        el.mInstrs.textContent = "n/a (JS)";
        el.mGc.textContent = "n/a";
        el.mNodes.textContent = String(jsHandle?.host.liveNodeCount() ?? 0);
      },
    });
    return;
  }

  showOverlay("<strong>Loading QuickJS-Oxide WASM &amp; app.oxc…</strong>");
  try {
    const wasmMod = await loadWasmModule();
    const domHost = createBrowserDomHost({
      rootEl: el.screen,
      viewport,
      tickHz: TICK_HZ,
      stylesJson: artifacts.stylesJson,
    });
    const input = new BrowserInputController(el.screen, domHost);
    const session = new wasmMod.UiSession(
      domHost.wasmCallbacks,
      () => {},
      viewport.w,
      viewport.h,
      TICK_HZ,
    );
    session.loadOxc(artifacts.oxc);
    session.mount();

    wasmDomHost = domHost;
    wasmInput = input;
    wasmSession = session;
    showOverlay(null);

    let tick = 0;
    let lastMs = performance.now();
    let accumMs = 0;

    const loop = (nowMs: number) => {
      if (wasmSession !== session) return;
      try {
      const dt = Math.min(80, Math.max(0, nowMs - lastMs));
      lastMs = nowMs;
      accumMs += dt;

      let lastRes: WasmTickResult | null = null;
      let steps = 0;
      while (accumMs >= STEP_MS && steps < 3) {
        accumMs -= STEP_MS;
        steps += 1;
        tick += 1;
        const frameIn = input.sampleFrame();
        const mask = frameIn.buttons | buttonPulseMask;
        buttonPulseMask = 0;
        lastRes = session.tick(
          tick,
          mask,
          frameIn.touches ?? EMPTY_TOUCHES,
          frameIn.hits ?? EMPTY_HITS,
        );
      }

      if (lastRes) {
        fpsFrames += 1;
        if (nowMs - fpsLastMs >= 450) {
          const fps = (fpsFrames * 1000) / (nowMs - fpsLastMs);
          el.mFps.textContent = `${fps.toFixed(1)} FPS`;
          fpsFrames = 0;
          fpsLastMs = nowMs;
        }
        el.mOps.textContent = String(lastRes.hostOps ?? 0);
        el.mInstrs.textContent = (lastRes.instructions ?? 0).toLocaleString();
        el.mGc.textContent = String(lastRes.gcCollections ?? 0);
        el.mNodes.textContent = String(lastRes.liveNodes ?? 0);
      }
      } catch (err) {
        el.mFps.textContent = "ERR: " + (err instanceof Error ? err.message : String(err));
        return;
      }

      wasmRafId = requestAnimationFrame(loop);
    };
    wasmRafId = requestAnimationFrame(loop);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showOverlay(`<strong>WASM load error</strong><span>${msg}</span>`);
  }
}

// ---------------------------------------------------------------------------
// Wire UI Controls
// ---------------------------------------------------------------------------

el.btnDevSw.addEventListener("click", () => {
  if (activeDevice === "stopwatch") return;
  activeDevice = "stopwatch";
  void mountCurrent();
});

el.btnDevTab5.addEventListener("click", () => {
  if (activeDevice === "tab5") return;
  activeDevice = "tab5";
  void mountCurrent();
});

el.btnModeWasm.addEventListener("click", () => {
  if (activeMode === "wasm") return;
  activeMode = "wasm";
  void mountCurrent();
});

el.btnModeJs.addEventListener("click", () => {
  if (activeMode === "js") return;
  activeMode = "js";
  void mountCurrent();
});

function pulseButton(mask: number): void {
  if (activeMode === "wasm") {
    buttonPulseMask |= mask;
  } else if (jsHandle) {
    if (mask & BTN_A) jsHandle.input.setButton("A", true);
    if (mask & BTN_B) jsHandle.input.setButton("B", true);
    window.setTimeout(() => {
      if (mask & BTN_A) jsHandle?.input.setButton("A", false);
      if (mask & BTN_B) jsHandle?.input.setButton("B", false);
    }, 60);
  }
}

el.btnKeyA.addEventListener("click", () => pulseButton(BTN_A));
el.btnKeyB.addEventListener("click", () => pulseButton(BTN_B));
el.btnKeyAB.addEventListener("click", () => pulseButton(BTN_A | BTN_B));

const updateImuLabels = () => {
  el.imuXVal.textContent = `${Number(el.imuX.value).toFixed(2)} g`;
  el.imuYVal.textContent = `${Number(el.imuY.value).toFixed(2)} g`;
};
el.imuX.addEventListener("input", updateImuLabels);
el.imuY.addEventListener("input", updateImuLabels);
el.btnImuReset.addEventListener("click", () => {
  el.imuX.value = "0";
  el.imuY.value = "0";
  el.imuWave.checked = false;
  updateImuLabels();
});

function renderCharacterRoster(): void {
  el.charList.replaceChildren();
  simRoster.forEach((entry, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = idx === activeCharIdx ? "char-btn active" : "char-btn";
    btn.textContent = entry.isBuiltInDefault ? `${entry.name} (Built-in)` : `${entry.name} (.l2d.pak)`;
    btn.addEventListener("click", () => {
      void selectCharacterIndex(idx);
    });
    el.charList.appendChild(btn);
  });
}

async function selectCharacterIndex(idx: number): Promise<void> {
  if (idx < 0 || idx >= simRoster.length) return;
  const entry = simRoster[idx]!;
  if (!entry.isBuiltInDefault && !entry.parsed) {
    const url = (activeDevice === "tab5" && entry.pakUrlT5) ? entry.pakUrlT5 : (entry.pakUrlSw ?? entry.pakUrlT5);
    if (url) {
      const res = await fetch(url, { cache: "no-store" });
      if (res.ok) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        entry.parsed = parseL2dPak(bytes);
        entry.texUrls = decodePakTexturesToDataUrls(entry.parsed);
      }
    }
  }
  activeCharIdx = idx;
  bridgeCharGen++;
  if (!entry.isBuiltInDefault && activeMode === "wasm") {
    // WASM sandbox isolates globalThis.m5; switch to Browser JS for live custom .l2d.pak preview
    activeMode = "js";
  }
  if (entry.previewGrid) {
    el.layerPreview.src = entry.previewGrid;
    el.layerPreview.style.display = "block";
  } else {
    el.layerPreview.style.display = "none";
  }
  if (entry.parsed) {
    const kb = (entry.parsed.rawBytes.byteLength / 1024).toFixed(1);
    const activeMeshes = entry.parsed.pack.meshes.filter((m) => m.vertexCount > 0).length;
    el.assetDesc.textContent = `${entry.name} (${entry.id}) · ${activeMeshes} ArtMeshes · ${kb} KiB .l2d.pak`;
  } else {
    el.assetDesc.textContent =
      "12 pruned ArtMeshes baked to tight power-of-two PocketJS textures (~300 KiB @1x StopWatch · ~1.2 MiB @2x Tab5).";
  }
  renderCharacterRoster();
  await mountCurrent();
}

async function loadDroppedPakFile(file: File): Promise<void> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const parsed = parseL2dPak(bytes);
    const texUrls = decodePakTexturesToDataUrls(parsed);
    const existingIdx = simRoster.findIndex((c) => !c.isBuiltInDefault && c.id === parsed.pack.id);
    const entry: SimCharacterEntry = {
      id: parsed.pack.id,
      name: parsed.pack.name,
      isBuiltInDefault: false,
      parsed,
      texUrls,
      previewGrid: null,
    };
    let targetIdx: number;
    if (existingIdx >= 0) {
      simRoster[existingIdx] = entry;
      targetIdx = existingIdx;
    } else {
      simRoster.push(entry);
      targetIdx = simRoster.length - 1;
    }
    el.pakDropLabel.textContent = `Loaded ${parsed.pack.name} (${(bytes.byteLength / 1024).toFixed(1)} KiB)`;
    await selectCharacterIndex(targetIdx);
  } catch (err) {
    el.pakDropLabel.textContent = `Invalid .l2d.pak: ${err instanceof Error ? err.message : String(err)}`;
  }
}

el.pakFileInput.addEventListener("change", () => {
  const file = el.pakFileInput.files?.[0];
  if (file) void loadDroppedPakFile(file);
  el.pakFileInput.value = "";
});

el.pakDropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  el.pakDropzone.classList.add("dragover");
});
el.pakDropzone.addEventListener("dragleave", () => {
  el.pakDropzone.classList.remove("dragover");
});
el.pakDropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  el.pakDropzone.classList.remove("dragover");
  const file = e.dataTransfer?.files?.[0];
  if (file) void loadDroppedPakFile(file);
});

async function discoverLocalCharacters(): Promise<void> {
  try {
    const res = await fetch("/api/characters", { cache: "no-store" });
    if (!res.ok) return;
    const data = (await res.json()) as {
      characters?: Array<{
        id: string;
        name: string;
        stopwatchPak: string | null;
        tab5Pak: string | null;
        previewGrid: string | null;
      }>;
    };
    for (const c of data.characters ?? []) {
      if (c.id === "mika") {
        // Also expose Mika's .l2d.pak entry so users can test .l2d.pak decode directly
        simRoster.push({
          id: "mika_pak",
          name: `${c.name} Pak`,
          isBuiltInDefault: false,
          pakUrlSw: c.stopwatchPak,
          pakUrlT5: c.tab5Pak,
          previewGrid: c.previewGrid,
        });
      } else {
        simRoster.push({
          id: c.id,
          name: c.name,
          isBuiltInDefault: false,
          pakUrlSw: c.stopwatchPak,
          pakUrlT5: c.tab5Pak,
          previewGrid: c.previewGrid,
        });
      }
    }
  } catch {
    // Ignore when serving static build without API
  }
  renderCharacterRoster();
}

updateImuLabels();
renderCharacterRoster();
void discoverLocalCharacters();
void mountCurrent();
