/**
 * Ultra-lean pure PocketJS `ui.*` imperative UI kit (ZERO Perceus-UI, ZERO SolidJS).
 *
 * All UI nodes are constructed ONCE at boot and mutated strictly on state changes
 * via dirty-checked setters, keeping steady-state 60 Hz frame overhead near zero
 * with zero per-frame JS heap allocations.
 */

import { getHostUi, type HostUiApi } from "../shared/pak_bridge.plain";

// Exact wire constants pinned in `vendor/pocketjs/contracts/spec/spec.ts`.
export const ROOT_ID = 1;

export const NODE_TYPE = {
  view: 0,
  text: 1,
  image: 2,
} as const;

export const BTN = {
  SELECT: 0x0001,
  START: 0x0008,
  UP: 0x0010,
  RIGHT: 0x0020,
  DOWN: 0x0040,
  LEFT: 0x0080,
  A: 0x0100, // LTRIGGER on StopWatch (Left hardware button)
  B: 0x0200, // RTRIGGER on StopWatch (Right hardware button)
} as const;

export const PROP = {
  width: 1,
  height: 2,
  paddingT: 8,
  paddingR: 9,
  paddingB: 10,
  paddingL: 11,
  marginT: 12,
  marginR: 13,
  marginB: 14,
  marginL: 15,
  gap: 16,
  flexDir: 17,
  justify: 18,
  align: 19,
  posType: 24,
  insetT: 25,
  insetR: 26,
  insetB: 27,
  insetL: 28,
  display: 29,
  overflow: 30,
  zIndex: 31,
  hitPass: 32,
  bgColor: 64,
  radius: 68,
  opacity: 69,
  borderColor: 70,
  borderWidth: 71,
  textColor: 96,
  fontSlot: 97,
  textAlign: 98,
  lineHeight: 99,
  textWrap: 101,
  translateX: 128,
  translateY: 129,
  scale: 130,
} as const;

export const FLEX_DIR = { row: 0, col: 1 } as const;
export const JUSTIFY = { start: 0, center: 1, end: 2, between: 3, around: 4 } as const;
export const ALIGN = { start: 0, center: 1, end: 2, stretch: 3 } as const;
export const POS_TYPE = { relative: 0, absolute: 1 } as const;
export const DISPLAY = { flex: 0, none: 1 } as const;
export const OVERFLOW = { visible: 0, hidden: 1 } as const;
export const TEXT_ALIGN = { left: 0, center: 1, right: 2 } as const;

// Font atlas slots baked by `pocket compile` (Montserrat Regular / SemiBold)
export const FONT = {
  xs: 0, // 12px regular
  sm: 1, // 14px regular (when baked)
  md: 2, // 16px regular
  xsBold: 7, // 12px bold
  smBold: 8, // 14px bold
  mdBold: 9, // 16px bold
} as const;

/** Pack `#RRGGBB` or `#RRGGBBAA` into PocketJS u32 ABGR (`0xAABBGGRR`). */
export function rgba(hex: string): number {
  const s = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
  const r = parseInt(s.slice(0, 2), 16) & 0xff;
  const g = parseInt(s.slice(2, 4), 16) & 0xff;
  const b = parseInt(s.slice(4, 6), 16) & 0xff;
  const a = s.length >= 8 ? parseInt(s.slice(6, 8), 16) & 0xff : 0xff;
  return (((a << 24) | (b << 16) | (g << 8) | r) >>> 0);
}

export interface UiNodeStyle {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  abs?: boolean;
  bg?: number;
  border?: number;
  borderW?: number;
  radius?: number;
  opacity?: number;
  overflowHidden?: boolean;
  hitPass?: boolean;
  zIndex?: number;
  visible?: boolean;
  row?: boolean;
  justify?: number;
  align?: number;
  gap?: number;
  padX?: number;
  padY?: number;
  tx?: number;
  ty?: number;
}

export interface TextStyle extends UiNodeStyle {
  color?: number;
  font?: number;
  textAlign?: number;
  wrap?: boolean;
}

export interface NodeHandle {
  readonly id: number;
  setVisible(v: boolean): void;
  setBg(color: number): void;
  setBorder(color: number, width?: number): void;
  setOpacity(op: number): void;
  setPos(x: number, y: number): void;
  setSize(w: number, h: number): void;
  setTranslate(tx: number, ty: number): void;
}

export interface TextHandle extends NodeHandle {
  setText(value: string): void;
  setColor(color: number): void;
}

export interface ImageHandle extends NodeHandle {
  setImage(tex: number): void;
}

export interface ButtonHandle extends NodeHandle {
  readonly label: TextHandle;
  setLabel(value: string): void;
  setActive(active: boolean, activeBg: number, idleBg: number, activeText?: number, idleText?: number): void;
}

export interface RectHitZone {
  readonly id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  enabled: boolean;
  onPress: () => void;
}

function requireUi(): HostUiApi {
  const u = getHostUi();
  if (!u || typeof u.createNode !== "function") {
    throw new Error("PocketJS host `globalThis.ui` is not installed");
  }
  return u;
}

function applyBaseStyle(u: HostUiApi, id: number, s?: UiNodeStyle): void {
  if (!s) return;
  if (s.abs || s.x !== undefined || s.y !== undefined) {
    u.setProp!(id, PROP.posType, POS_TYPE.absolute);
    if (s.x !== undefined) u.setProp!(id, PROP.insetL, s.x);
    if (s.y !== undefined) u.setProp!(id, PROP.insetT, s.y);
  }
  if (s.w !== undefined) u.setProp!(id, PROP.width, s.w);
  if (s.h !== undefined) u.setProp!(id, PROP.height, s.h);
  if (s.bg !== undefined) u.setProp!(id, PROP.bgColor, s.bg);
  if (s.border !== undefined) u.setProp!(id, PROP.borderColor, s.border);
  if (s.borderW !== undefined) u.setProp!(id, PROP.borderWidth, s.borderW);
  if (s.radius !== undefined) u.setProp!(id, PROP.radius, s.radius);
  if (s.opacity !== undefined) u.setProp!(id, PROP.opacity, s.opacity);
  if (s.overflowHidden) u.setProp!(id, PROP.overflow, OVERFLOW.hidden);
  if (s.hitPass) u.setProp!(id, PROP.hitPass, 1);
  if (s.zIndex !== undefined) u.setProp!(id, PROP.zIndex, s.zIndex);
  if (s.visible === false) u.setProp!(id, PROP.display, DISPLAY.none);
  if (s.row !== undefined) u.setProp!(id, PROP.flexDir, s.row ? FLEX_DIR.row : FLEX_DIR.col);
  if (s.justify !== undefined) u.setProp!(id, PROP.justify, s.justify);
  if (s.align !== undefined) u.setProp!(id, PROP.align, s.align);
  if (s.gap !== undefined) u.setProp!(id, PROP.gap, s.gap);
  if (s.padX !== undefined) {
    u.setProp!(id, PROP.paddingL, s.padX);
    u.setProp!(id, PROP.paddingR, s.padX);
  }
  if (s.padY !== undefined) {
    u.setProp!(id, PROP.paddingT, s.padY);
    u.setProp!(id, PROP.paddingB, s.padY);
  }
  if (s.tx !== undefined) u.setProp!(id, PROP.translateX, s.tx);
  if (s.ty !== undefined) u.setProp!(id, PROP.translateY, s.ty);
}

function makeNodeHandle(u: HostUiApi, id: number, s?: UiNodeStyle): NodeHandle {
  let visible = s?.visible !== false;
  let bg = s?.bg ?? -1;
  let border = s?.border ?? -1;
  let borderW = s?.borderW ?? -1;
  let opacity = s?.opacity ?? 1;
  let px = s?.x ?? NaN;
  let py = s?.y ?? NaN;
  let pw = s?.w ?? NaN;
  let ph = s?.h ?? NaN;
  let tx = s?.tx ?? 0;
  let ty = s?.ty ?? 0;

  return {
    id,
    setVisible(v: boolean) {
      if (v === visible) return;
      visible = v;
      u.setProp!(id, PROP.display, v ? DISPLAY.flex : DISPLAY.none);
    },
    setBg(color: number) {
      if (color === bg) return;
      bg = color;
      u.setProp!(id, PROP.bgColor, color);
    },
    setBorder(color: number, width?: number) {
      if (color !== border) {
        border = color;
        u.setProp!(id, PROP.borderColor, color);
      }
      if (width !== undefined && width !== borderW) {
        borderW = width;
        u.setProp!(id, PROP.borderWidth, width);
      }
    },
    setOpacity(op: number) {
      if (op === opacity) return;
      opacity = op;
      u.setProp!(id, PROP.opacity, op);
    },
    setPos(x: number, y: number) {
      if (x !== px) {
        px = x;
        u.setProp!(id, PROP.insetL, x);
      }
      if (y !== py) {
        py = y;
        u.setProp!(id, PROP.insetT, y);
      }
    },
    setSize(w: number, h: number) {
      if (w !== pw) {
        pw = w;
        u.setProp!(id, PROP.width, w);
      }
      if (h !== ph) {
        ph = h;
        u.setProp!(id, PROP.height, h);
      }
    },
    setTranslate(nx: number, ny: number) {
      if (nx !== tx) {
        tx = nx;
        u.setProp!(id, PROP.translateX, nx);
      }
      if (ny !== ty) {
        ty = ny;
        u.setProp!(id, PROP.translateY, ny);
      }
    },
  };
}

export function createView(parent: number, style?: UiNodeStyle): NodeHandle {
  const u = requireUi();
  const id = u.createNode!(NODE_TYPE.view);
  applyBaseStyle(u, id, style);
  u.insertBefore!(parent, id, 0);
  return makeNodeHandle(u, id, style);
}

export function createText(parent: number, initialText: string, style?: TextStyle): TextHandle {
  const u = requireUi();
  const id = u.createNode!(NODE_TYPE.text);
  applyBaseStyle(u, id, style);
  let curText = initialText;
  let curColor = style?.color ?? rgba("#FFFFFF");
  u.setProp!(id, PROP.textColor, curColor);
  u.setProp!(id, PROP.fontSlot, style?.font ?? FONT.xsBold);
  if (style?.textAlign !== undefined) u.setProp!(id, PROP.textAlign, style.textAlign);
  if (style?.wrap) u.setProp!(id, PROP.textWrap, 1);
  u.setText!(id, initialText);
  u.insertBefore!(parent, id, 0);

  const base = makeNodeHandle(u, id, style);
  return {
    ...base,
    setText(value: string) {
      if (value === curText) return;
      curText = value;
      u.setText!(id, value);
    },
    setColor(color: number) {
      if (color === curColor) return;
      curColor = color;
      u.setProp!(id, PROP.textColor, color);
    },
  };
}

export function createImage(parent: number, texHandle: number, style?: UiNodeStyle): ImageHandle {
  const u = requireUi();
  const id = u.createNode!(NODE_TYPE.image);
  applyBaseStyle(u, id, style);
  let curTex = texHandle;
  if (texHandle >= 0) {
    u.setImage!(id, texHandle);
  }
  u.insertBefore!(parent, id, 0);

  const base = makeNodeHandle(u, id, style);
  return {
    ...base,
    setImage(tex: number) {
      if (tex === curTex) return;
      curTex = tex;
      u.setImage!(id, tex);
    },
  };
}

export function createButton(
  parent: number,
  labelText: string,
  style: UiNodeStyle & { font?: number; textColor?: number },
  onPress: () => void,
  hitTable: Map<number, () => void>,
): ButtonHandle {
  const box = createView(parent, {
    ...style,
    justify: style.justify ?? JUSTIFY.center,
    align: style.align ?? ALIGN.center,
  });
  const label = createText(box.id, labelText, {
    font: style.font ?? FONT.xsBold,
    color: style.textColor ?? rgba("#FFFFFF"),
    hitPass: true,
  });
  hitTable.set(box.id, onPress);
  let activeState: boolean | null = null;
  return {
    ...box,
    label,
    setLabel(value: string) {
      label.setText(value);
    },
    setActive(active: boolean, activeBg: number, idleBg: number, activeText?: number, idleText?: number) {
      if (active === activeState) return;
      activeState = active;
      box.setBg(active ? activeBg : idleBg);
      if (activeText !== undefined && idleText !== undefined) {
        label.setColor(active ? activeText : idleText);
      }
    },
  };
}

/**
 * Lightweight zero-alloc pointer/button dispatcher for `globalThis.frame(...)`.
 * Routes taps to registered node IDs (via `ui.hitTest` / `hits` array) and
 * streams continuous touch coordinates to the Live2D stage when not hitting UI.
 */
export interface FrameInputCallbacks {
  readonly hitHandlers: Map<number, () => void>;
  readonly isOverlayOpen: () => boolean;
  readonly onOverlayDismiss?: () => void;
  readonly onStageTouchStart: (x: number, y: number) => void;
  readonly onStageTouchMove: (x: number, y: number) => void;
  readonly onStageTouchEnd: (wasQuickTap: boolean, x: number, y: number) => void;
  readonly onButtonEdge: (pressedMask: number, currentMask: number) => void;
  readonly onTick: (dtMs: number, currentButtons: number) => void;
}

export function createFrameDispatcher(cb: FrameInputCallbacks) {
  let prevButtons = 0;
  let touchActive = false;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchLastX = 0;
  let touchLastY = 0;
  let touchMovedSq = 0;
  let downHitId = 0;
  let downOnUi = false;

  return function handleFrame(
    buttons = 0,
    _analog = 0,
    touches?: number[],
    hits?: number[],
    _surfaces?: number[],
    _rightAnalog = 0,
    _deltas?: unknown[],
    _motion?: unknown,
    _text?: unknown[],
    pointer?: { x: number; y: number; buttons: number } | null,
    positions?: number[],
  ): void {
    // Fixed 60 Hz simulation quantum (matches v4 cadence, preserves body stepped
    // throttling, avoids Date.now() overhead and lag-amplifying dt feedback loops).
    const dtMs = 16.67;

    const btnMask = buttons | 0;
    const edge = (btnMask & ~prevButtons) >>> 0;
    prevButtons = btnMask;
    if (edge !== 0) {
      cb.onButtonEdge(edge, btnMask);
    }

    // Extract primary active contact (prefer unpacked `positions` from OxideGuest,
    // fallback to packed 32-bit touch words or desktop `pointer`).
    let isDown = false;
    let px = touchLastX;
    let py = touchLastY;
    let hitNode = 0;

    if (touches && touches.length > 0) {
      const w0 = touches[0]! >>> 0;
      const isCancel = (w0 & 0x40000000) !== 0;
      if (!isCancel) {
        isDown = true;
        if (positions && positions.length >= 2) {
          px = positions[0]!;
          py = positions[1]!;
        } else if ((w0 & 0x80000000) !== 0) {
          px = w0 & 0x3ff;
          py = (w0 >>> 10) & 0x3ff;
        } else {
          px = w0 & 0x1ff;
          py = (w0 >>> 9) & 0x1ff;
        }
        if (hits && hits.length > 0 && (hits[0]! | 0) !== 0) {
          hitNode = hits[0]! | 0;
        } else {
          const u = getHostUi();
          if (u && typeof u.hitTest === "function") {
            hitNode = u.hitTest(px, py) | 0;
          }
        }
      }
    } else if (pointer && (pointer.buttons & 1) !== 0) {
      isDown = true;
      px = pointer.x;
      py = pointer.y;
      const u = getHostUi();
      if (u && typeof u.hitTest === "function") {
        hitNode = u.hitTest(px, py) | 0;
      }
    }

    if (isDown && !touchActive) {
      touchActive = true;
      touchStartX = px;
      touchStartY = py;
      touchLastX = px;
      touchLastY = py;
      touchMovedSq = 0;
      downHitId = hitNode;
      downOnUi = cb.hitHandlers.has(hitNode);
      if (!downOnUi && !cb.isOverlayOpen()) {
        cb.onStageTouchStart(px, py);
      }
    } else if (isDown && touchActive) {
      const dx = px - touchStartX;
      const dy = py - touchStartY;
      const d2 = dx * dx + dy * dy;
      if (d2 > touchMovedSq) touchMovedSq = d2;
      touchLastX = px;
      touchLastY = py;
      if (!downOnUi && !cb.isOverlayOpen()) {
        cb.onStageTouchMove(px, py);
      }
    } else if (!isDown && touchActive) {
      touchActive = false;
      const isTap = touchMovedSq <= 18 * 18;
      if (downOnUi) {
        if (isTap) {
          const fn = cb.hitHandlers.get(downHitId);
          if (fn) fn();
        }
      } else if (cb.isOverlayOpen()) {
        if (isTap && cb.onOverlayDismiss) {
          cb.onOverlayDismiss();
        }
      } else {
        cb.onStageTouchEnd(isTap, touchLastX, touchLastY);
      }
      downHitId = 0;
      downOnUi = false;
    }

    cb.onTick(dtMs, btnMask);
  };
}

export interface ParticlePoolHandle {
  spawn(kind: string, count?: number): void;
  step(dtMs: number): void;
  activeCount(): number;
}

/**
 * Zero-allocation pre-created floating particle pool (hearts / stars / sparkles)
 * mounted inside the Live2D stage container. Uses dirty-checked 1px quantized
 * transforms so idle frames cost zero PocketJS ops.
 */
export function createParticlePool(
  parentId: number,
  stageSize: number,
  resolveTex: (name: string) => number,
  poolSize = 8,
): ParticlePoolHandle {
  const nodes: ImageHandle[] = new Array(poolSize);
  const alive = new Uint8Array(poolSize);
  const age = new Float32Array(poolSize);
  const life = new Float32Array(poolSize);
  const x0 = new Float32Array(poolSize);
  const y0 = new Float32Array(poolSize);
  const vx = new Float32Array(poolSize);
  const vy = new Float32Array(poolSize);
  const phase = new Float32Array(poolSize);
  let active = 0;
  let seq = 0;
  let heartTex = -1;
  let starTex = -1;

  for (let i = 0; i < poolSize; i++) {
    nodes[i] = createImage(parentId, -1, {
      x: 0,
      y: 0,
      w: 28,
      h: 28,
      hitPass: true,
      visible: false,
      opacity: 0,
    });
  }

  function ensureTex(): void {
    if (heartTex < 0) heartTex = resolveTex("images/particle_heart.png");
    if (starTex < 0) starTex = resolveTex("images/particle_star.png");
  }

  return {
    spawn(kind: string, count = 2) {
      ensureTex();
      const tex =
        kind === "heart"
          ? heartTex >= 0
            ? heartTex
            : starTex
          : starTex >= 0
            ? starTex
            : heartTex;
      if (tex < 0) return;
      const n = count < 1 ? 1 : count > poolSize ? poolSize : count | 0;
      for (let k = 0; k < n; k++) {
        // Pick first free slot or recycle oldest slot
        let slot = -1;
        let oldestAge = -1;
        let oldestIdx = 0;
        for (let i = 0; i < poolSize; i++) {
          if (alive[i] === 0) {
            slot = i;
            break;
          }
          if (age[i]! > oldestAge) {
            oldestAge = age[i]!;
            oldestIdx = i;
          }
        }
        if (slot < 0) {
          slot = oldestIdx;
        } else {
          active++;
        }
        seq++;
        const side = (seq & 1) === 0 ? 1 : -1;
        const spread = ((seq * 37) % 100) * 0.01;
        alive[slot] = 1;
        age[slot] = 0;
        life[slot] = 0.95 + spread * 0.45;
        x0[slot] = stageSize * (0.5 + side * (0.14 + spread * 0.22)) - 14;
        y0[slot] = stageSize * (0.28 + spread * 0.16) - 14;
        vx[slot] = side * (14 + spread * 24);
        vy[slot] = -(48 + spread * 34);
        phase[slot] = seq * 1.9;
        const nd = nodes[slot]!;
        nd.setImage(tex);
        nd.setTranslate(Math.round(x0[slot]!), Math.round(y0[slot]!));
        nd.setOpacity(1);
        nd.setVisible(true);
      }
    },

    step(dtMs: number) {
      if (active <= 0) return;
      const dt = (dtMs > 0 ? dtMs : 16.67) * 0.001;
      for (let i = 0; i < poolSize; i++) {
        if (alive[i] === 0) continue;
        const t = age[i]! + dt;
        const dur = life[i]!;
        const nd = nodes[i]!;
        if (t >= dur) {
          alive[i] = 0;
          active--;
          nd.setVisible(false);
          nd.setOpacity(0);
          continue;
        }
        age[i] = t;
        const u = t / dur;
        const px = x0[i]! + vx[i]! * t + Math.sin(t * 7.0 + phase[i]!) * 7.0;
        const py = y0[i]! + vy[i]! * t + 18.0 * t * t;
        const op = u < 0.15 ? u / 0.15 : u > 0.65 ? (1.0 - u) / 0.35 : 1.0;
        const qOp = Math.round(Math.max(0, Math.min(1, op)) * 20) / 20;
        nd.setTranslate(Math.round(px), Math.round(py));
        nd.setOpacity(qOp);
      }
    },

    activeCount() {
      return active;
    },
  };
}
