#!/usr/bin/env bun
/**
 * Compile a Modern TypeScript motion module into a verified `.mot.pak` (MOTP v1)
 * containing QuickJS-Oxide OXBC v5 bytecode ready for hot-loading on StopWatch / Tab5.
 *
 * Usage:
 *   bun tools/pack-motion.mjs <input.ts> [-o output.mot.pak] [--id slug]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QJS = path.join(ROOT, "vendor/quickjs-oxide/target/release/qjs");

const MOTP_MAGIC = 0x50544f4d; // "MOTP" LE
const MOTP_VERSION = 1;
const MOTP_HEADER_SIZE = 64;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const SDK_SHIM_SOURCE = `
const sdk = globalThis.__motionSdk;
if (!sdk) throw new Error("Pocket-Chara motion SDK is not mounted on globalThis.__motionSdk");
export const defineMotion = sdk.defineMotion;
export const ease = sdk.ease;
export const tween = sdk.tween;
export const spring = sdk.spring;
export const wait = sdk.wait;
export const waitUntil = sdk.waitUntil;
export const parallel = sdk.parallel;
`;

export function packMotionFile(inputPath, outPath, explicitId) {
  const absIn = path.resolve(inputPath);
  if (!existsSync(absIn)) {
    throw new Error(`Input motion file not found: ${absIn}`);
  }
  if (!existsSync(QJS)) {
    throw new Error(`Missing quickjs-oxide compiler binary: ${QJS}`);
  }

  const slug = (
    explicitId ||
    path
      .basename(absIn)
      .replace(/\.(ts|tsx|js|mjs)$/i, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .toLowerCase()
  ).slice(0, 31);

  const tmp = mkdtempSync(path.join(tmpdir(), "pocket-mot-"));
  try {
    // Provide @pocket-chara/motion via a tiny virtual shim referencing globalThis.__motionSdk
    const shimDir = path.join(tmp, "node_modules", "@pocket-chara", "motion");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(path.join(shimDir, "index.js"), SDK_SHIM_SOURCE, "utf8");
    writeFileSync(
      path.join(shimDir, "package.json"),
      JSON.stringify({ name: "@pocket-chara/motion", main: "index.js", type: "module" }),
      "utf8",
    );

    const copiedMotion = path.join(tmp, `motion${path.extname(absIn) || ".ts"}`);
    writeFileSync(copiedMotion, readFileSync(absIn));
    const entryWrapper = path.join(tmp, "entry.ts");
    const relImport = JSON.stringify(`./${path.basename(copiedMotion)}`);
    writeFileSync(
      entryWrapper,
      `import modDefault, * as modAll from ${relImport};\n` +
        `const reg = globalThis.__registerMotion;\n` +
        `if (typeof reg !== "function") throw new Error("__registerMotion missing");\n` +
        `const list = Array.isArray(modDefault) ? modDefault : modDefault ? [modDefault] : [];\n` +
        `if (list.length === 0 && modAll && typeof modAll.motion === "object") list.push(modAll.motion);\n` +
        `for (const m of list) { if (m && typeof m.id === "string") reg(m); }\n`,
      "utf8",
    );

    const bundleJs = path.join(tmp, "motion.bundle.js");
    const oxbcPath = path.join(tmp, "motion.oxc");

    execFileSync(
      process.execPath,
      [
        "build",
        "--bundle",
        "--target=browser",
        "--format=iife",
        entryWrapper,
        "--outfile",
        bundleJs,
      ],
      { cwd: tmp, stdio: "pipe" },
    );

    execFileSync(QJS, ["-s", "--compile", oxbcPath, bundleJs], {
      cwd: ROOT,
      stdio: "pipe",
    });

    const oxbc = readFileSync(oxbcPath);
    if (oxbc.length < 44 || oxbc.subarray(0, 4).toString("ascii") !== "OXBC") {
      throw new Error("qjs --compile did not produce a valid OXBC payload");
    }

    const pak = new Uint8Array(MOTP_HEADER_SIZE + oxbc.length);
    const dv = new DataView(pak.buffer);
    dv.setUint32(0, MOTP_MAGIC, true);
    dv.setUint16(4, MOTP_VERSION, true);
    dv.setUint16(6, 0, true);
    dv.setUint32(8, oxbc.length, true);
    dv.setUint32(12, crc32(oxbc), true);
    const idBytes = Buffer.from(slug, "ascii");
    pak.set(idBytes.subarray(0, 31), 16);
    // Copy first 8 bytes of OXBC engine ABI fingerprint into header[48..56]
    pak.set(oxbc.subarray(12, 20), 48);
    pak.set(oxbc, MOTP_HEADER_SIZE);

    const absOut = path.resolve(
      outPath || path.join(ROOT, "dist/motions", `${slug}.mot.pak`),
    );
    mkdirSync(path.dirname(absOut), { recursive: true });
    writeFileSync(absOut, pak);
    return {
      outPath: absOut,
      id: slug,
      oxbcBytes: oxbc.length,
      totalBytes: pak.length,
      crc32: dv.getUint32(12, true),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let input = "";
  let output = "";
  let id = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--out") {
      output = args[++i] || "";
    } else if (a === "--id") {
      id = args[++i] || "";
    } else if (!a.startsWith("-")) {
      input = a;
    }
  }
  if (!input) {
    console.error("Usage: bun tools/pack-motion.mjs <motion.ts> [-o out.mot.pak] [--id slug]");
    process.exit(1);
  }
  const res = packMotionFile(input, output || undefined, id || undefined);
  console.log(
    `Packed motion '${res.id}': oxbc=${res.oxbcBytes}B -> ${res.outPath} (${res.totalBytes}B, crc32=0x${res.crc32.toString(16).padStart(8, "0")})`,
  );
}
