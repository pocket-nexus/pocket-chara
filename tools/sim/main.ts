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
};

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

function installM5Bridge(textureMap: Record<string, number>): void {
  (globalThis as Record<string, unknown>).m5 = {
    textures(bind: (name: string, handle: number) => void) {
      for (const [k, v] of Object.entries(textureMap)) {
        bind(k, v);
      }
    },
    sync(cbNum?: (name: string, val: number) => void) {
      if (!cbNum) return;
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
    },
    request(cmd: string) {
      if (cmd.startsWith("vibrate")) {
        flashLed(el.ledVibe, "flash-vibe", 180);
      } else if (cmd.startsWith("tone")) {
        flashLed(el.ledSfx, "flash-sfx", 180);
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
    jsHandle.destroy();
    jsHandle = null;
  }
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
  installM5Bridge(artifacts.textures);

  let fpsFrames = 0;
  let fpsLastMs = performance.now();

  if (activeMode === "js") {
    showOverlay(null);
    const appDef = activeDevice === "stopwatch" ? stopwatchApp : tab5App;
    jsHandle = mountBrowserApp(appDef, {
      rootEl: el.screen,
      viewport,
      tickHz: TICK_HZ,
      stylesJson: artifacts.stylesJson,
      textures: artifacts.textures,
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
    if (mask & BTN_A) jsHandle.input.pressButton("A");
    if (mask & BTN_B) jsHandle.input.pressButton("B");
    window.setTimeout(() => {
      if (mask & BTN_A) jsHandle?.input.releaseButton("A");
      if (mask & BTN_B) jsHandle?.input.releaseButton("B");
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

updateImuLabels();
void mountCurrent();
