/**
 * Framework-agnostic hardware bridge adapter for upstream PocketJS (`pocketjs@main`)
 * + `@pocketjs/targets`.
 *
 * Bridges `globalThis.pocketDevice` into `globalThis.m5` (consumed by
 * `pak_bridge.plain.ts` and `engine.plain.ts`) with zero SolidJS dependency,
 * speaking both:
 *   1. PR #11 standard driver wire format (`battery_level`, `battery_charging`,
 *      `imu_accel`, `imu_gyro`, `button_key_click`, `drv:imu.setRate`,
 *      `drv:tone.play`, `drv:backlight.setLevel`) — used by Sugarat.
 *   2. Direct board-plugin `pocket_bridge` fields (`batteryLevel`, `charging`,
 *      `hour`, `minute`, `second`, `accelX..Z`, `gyroX..Z`, `keyA`, `keyB`,
 *      `vibrate`, `tone`, `brightness`) — used by M5Stack StopWatch.
 */

export interface PocketDeviceBridge {
  sync?: (
    onNum?: (name: string, val: number) => void,
    onTxt?: (name: string, val: string) => void,
    onArr?: (name: string, val: number[]) => void,
    onEvt?: (name: string, val: unknown) => void,
  ) => number;
  request?: (cmd: string) => boolean;
  textures?: (bind: (name: string, handle: number) => void) => number;
}

export type DriverBridgeMode = "std-drivers" | "direct-bridge";

export interface DriverBridgeOptions {
  readonly mode: DriverBridgeMode;
  readonly onKeyA?: () => void;
  readonly onKeyB?: () => void;
}

export interface DriverBridgeHandle {
  readonly setImuEnabled: (enabled: boolean) => void;
  readonly setBrightness: (percent: number) => void;
  readonly feedbackClick: (hz?: number) => void;
  readonly feedbackHeavy: () => void;
  readonly getBatteryPct: () => number;
  readonly isCharging: () => boolean;
}

export function installPocketDeviceBridge(opts: DriverBridgeOptions): DriverBridgeHandle {
  const g = globalThis as {
    pocketDevice?: PocketDeviceBridge;
    m5?: {
      sync: (
        setNum?: (name: string, val: unknown) => void,
        setTxt?: (name: string, val: unknown) => void,
        setArr?: (name: string, val: unknown) => void,
      ) => void;
      request: (cmd: string) => void;
      textures: (bind: (name: string, handle: number) => void) => void;
    };
  };

  let curNum: ((name: string, val: unknown) => void) | undefined;
  let curTxt: ((name: string, val: unknown) => void) | undefined;
  let curArr: ((name: string, val: unknown) => void) | undefined;

  let imuStarted = false;
  let batteryPct = 90;
  let charging = false;
  let prevKeyA = false;
  let prevKeyB = false;
  let hasDrivers = opts.mode === "std-drivers";

  const sendReq = (cmd: string): void => {
    const dev = g.pocketDevice;
    if (dev && typeof dev.request === "function") {
      dev.request(cmd);
    }
  };

  const forwardNum = (name: string, val: number): void => {
    if (name === "battery_level" || name === "batteryLevel") {
      batteryPct = Math.max(0, Math.min(100, Math.round(val)));
      curNum?.("batteryLevel", batteryPct);
    } else if (name === "battery_charging" || name === "charging") {
      charging = val !== 0;
      curNum?.("charging", val);
    } else if (name === "keyA") {
      const pressed = val !== 0;
      if (pressed && !prevKeyA) opts.onKeyA?.();
      prevKeyA = pressed;
      curNum?.(name, val);
    } else if (name === "keyB") {
      const pressed = val !== 0;
      if (pressed && !prevKeyB) opts.onKeyB?.();
      prevKeyB = pressed;
      curNum?.(name, val);
    } else {
      curNum?.(name, val);
    }
  };

  const forwardTxt = (name: string, val: string): void => {
    if (name === "drivers" && val.length > 0) {
      hasDrivers = true;
    }
    curTxt?.(name, val);
  };

  const forwardArr = (name: string, val: number[]): void => {
    if (name === "imu_accel" && val.length >= 3) {
      curNum?.("accelX", val[0]!);
      curNum?.("accelY", val[1]!);
      curNum?.("accelZ", val[2]!);
    } else if (name === "imu_gyro" && val.length >= 3) {
      curNum?.("gyroX", val[0]!);
      curNum?.("gyroY", val[1]!);
      curNum?.("gyroZ", val[2]!);
    } else {
      curArr?.(name, val);
    }
  };

  const forwardEvt = (name: string, _val: unknown): void => {
    if (name === "button_key_click") {
      opts.onKeyA?.();
    }
  };

  g.m5 = {
    sync(setNum, setTxt, setArr) {
      const dev = g.pocketDevice;
      if (!dev || typeof dev.sync !== "function") return;
      curNum = setNum;
      curTxt = setTxt;
      curArr = setArr;
      dev.sync(forwardNum, forwardTxt, forwardArr, forwardEvt);
      if (hasDrivers && !imuStarted) {
        imuStarted = true;
        sendReq("drv:imu.setRate 60");
      }
    },
    request(cmd: string) {
      if (hasDrivers) {
        if (cmd.startsWith("tone ")) {
          const parts = cmd.split(" ");
          const hz = Math.round(Number(parts[1] ?? 880));
          const ms = Math.max(15, Math.round(Number(parts[2] ?? 0.03) * 1000));
          sendReq(`drv:tone.play ${hz} ${ms}`);
        } else if (cmd.startsWith("vibrate ")) {
          sendReq("drv:tone.play 988 18");
        } else {
          sendReq(cmd);
        }
      } else {
        sendReq(cmd);
      }
    },
    textures(bind) {
      const dev = g.pocketDevice;
      if (dev && typeof dev.textures === "function") {
        dev.textures(bind);
      }
    },
  };

  return {
    setImuEnabled(enabled: boolean) {
      if (hasDrivers) {
        sendReq(`drv:imu.setRate ${enabled ? 60 : 0}`);
      }
    },
    setBrightness(percent: number) {
      const clamped = Math.max(10, Math.min(100, Math.round(percent)));
      if (hasDrivers) {
        sendReq(`drv:backlight.setLevel ${clamped} 0`);
      } else {
        sendReq(`brightness ${clamped} 0`);
      }
    },
    feedbackClick(hz = 880) {
      if (hasDrivers) {
        sendReq(`drv:tone.play ${Math.round(hz)} 24`);
      } else {
        sendReq("vibrate 16 55");
      }
    },
    feedbackHeavy() {
      if (hasDrivers) {
        sendReq("drv:tone.play 988 32");
      } else {
        sendReq("vibrate 28 80");
      }
    },
    getBatteryPct: () => batteryPct,
    isCharging: () => charging,
  };
}
