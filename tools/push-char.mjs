#!/usr/bin/env node
/**
 * Pocket Live2D Character Pack (`.l2d.pak`) Inspector & Dual-Mode Device Pusher.
 *
 * Modes:
 *   1. Inspect a `.l2d.pak` binary (header, CRC-32, rig anchors, meshes, textures):
 *        bun run push:char -- --inspect assets/characters/mika/mika-stopwatch.l2d.pak
 *
 *   2. Method A — Push via on-demand Wi-Fi SoftAP (`http://192.168.4.1`):
 *        bun run push:char -- --pak assets/characters/sora/sora-stopwatch.l2d.pak --url http://192.168.4.1
 *
 *   3. Method B — Pack one or more `.l2d.pak` files into a FATFS `storage` partition
 *      image (`0x3F0000` @ `0xC10000` on M5Stack StopWatch) and flash via USB `esptool`:
 *        bun run push:char -- --usb --port /dev/cu.usbmodem1101 --paks a.l2d.pak b.l2d.pak
 *        bun run push:char -- --usb --image-only dist/storage.bin --paks a.l2d.pak
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { L2D_LAYER_COUNT, L2D_MAX_LAYERS, L2D_PAK_VERSION_V2, parseL2dPak } from "../src/live2d/character_pack.plain.ts";

const STOPWATCH_STORAGE_OFFSET = "0xC10000";
const STOPWATCH_STORAGE_SIZE = 0x3f0000; // 4,128,768 bytes (matches partitions.csv)

function parseArgs(argv) {
  const opts = {
    inspect: null,
    pak: null,
    paks: [],
    scenes: [],
    url: "http://192.168.4.1",
    usb: false,
    port: null,
    baud: "921600",
    chip: "esp32s3",
    offset: STOPWATCH_STORAGE_OFFSET,
    size: STOPWATCH_STORAGE_SIZE,
    imageOnly: null,
    activeId: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--inspect") opts.inspect = argv[++i];
    else if (a === "--pak") opts.pak = argv[++i];
    else if (a === "--paks") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        opts.paks.push(argv[++i]);
      }
    } else if (a === "--scenes") {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        opts.scenes.push(argv[++i]);
      }
    } else if (a === "--url") opts.url = argv[++i];
    else if (a === "--usb") opts.usb = true;
    else if (a === "--port") opts.port = argv[++i];
    else if (a === "--baud") opts.baud = argv[++i];
    else if (a === "--chip") opts.chip = argv[++i];
    else if (a === "--offset") opts.offset = argv[++i];
    else if (a === "--image-only") opts.imageOnly = argv[++i];
    else if (a === "--active") opts.activeId = argv[++i];
  }
  if (opts.pak && opts.paks.length === 0) {
    opts.paks.push(opts.pak);
  }
  return opts;
}

function validateAndDescribe(filePath) {
  const abs = path.resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`File not found: ${abs}`);
  }
  const bytes = new Uint8Array(readFileSync(abs));
  const parsed = parseL2dPak(bytes);
  return { abs, bytes, parsed };
}

function printInspection(filePath) {
  const { abs, bytes, parsed } = validateAndDescribe(filePath);
  const { pack, textures } = parsed;
  const activeMeshes = pack.meshes.filter((m) => m.vertexCount > 0);
  const totalVerts = activeMeshes.reduce((s, m) => s + m.vertexCount, 0);
  const totalTris = activeMeshes.reduce((s, m) => s + m.indexCount / 3, 0);
  console.log(`File:      ${abs}`);
  console.log(`Size:      ${bytes.byteLength} bytes (${(bytes.byteLength / 1024).toFixed(1)} KiB) — CRC32 OK`);
  console.log(`Character: ${pack.name} (id="${pack.id}", scale=${pack.scale2x ? "@2x Tab5" : "@1x StopWatch"})`);
  console.log(
    `Rig:       head=(${pack.rig.headCx.toFixed(3)}, ${pack.rig.headCy.toFixed(3)}) ` +
      `r=(${pack.rig.headRx.toFixed(3)}, ${pack.rig.headRy.toFixed(3)}) neckY=${pack.rig.neckY.toFixed(3)} ` +
      `accStyle=${pack.rig.accStyle}`,
  );
  const maxLayers = pack.version === L2D_PAK_VERSION_V2 ? L2D_MAX_LAYERS : L2D_LAYER_COUNT;
  console.log(`Geometry:  ${activeMeshes.length}/${maxLayers} active layers, ${totalVerts} verts, ${totalTris} tris`);
  console.log(`Textures:  ${textures.length} entries`);
  for (const t of textures) {
    const psmName =
      t.psm === 5 ? "PSM_T8" : t.psm === 3 ? "PSM_8888" : t.psm === 2 ? "PSM_4444" : `PSM_${t.psm}`;
    console.log(
      `  slot ${String(t.texSlot).padStart(2, " ")}: ${String(t.width).padStart(3, " ")}x${String(t.height).padEnd(3, " ")} ${psmName} (${(t.byteLength / 1024).toFixed(1)} KiB)`,
    );
  }
}

async function pushOverSoftAp(filePath, baseUrl) {
  const { bytes, parsed } = validateAndDescribe(filePath);
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const remoteFile = `${parsed.pack.id}.l2d.pak`;
  console.log(
    `Uploading '${parsed.pack.name}' (${remoteFile}, ${(bytes.byteLength / 1024).toFixed(1)} KiB) -> ${cleanBase}...`,
  );
  const res = await fetch(`${cleanBase}/api/upload?file=${encodeURIComponent(remoteFile)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Device rejected upload (${res.status}): ${text}`);
  }
  console.log("Upload succeeded! Fetching installed character roster...");
  try {
    const listRes = await fetch(`${cleanBase}/api/chars`);
    if (listRes.ok) {
      const roster = await listRes.json();
      for (const c of roster.chars || []) {
        const mark = c.index === roster.active ? "*" : " ";
        console.log(`  [${mark}] #${c.index} ${c.name} (${c.id}) ${c.builtin ? "[built-in]" : `${(c.bytes / 1024).toFixed(1)} KiB`}`);
      }
    }
  } catch {
    // Ignore optional roster fetch
  }
}

function findIdfFatfsGen() {
  const idfPath = process.env.IDF_PATH;
  const candidates = [];
  if (idfPath) {
    candidates.push(path.join(idfPath, "components/fatfs/wl_fatfsgen.py"));
  }
  const home = process.env.HOME || "";
  candidates.push(
    path.join(home, "esp/esp-idf-v6.2/components/fatfs/wl_fatfsgen.py"),
    path.join(home, "esp/esp-idf/components/fatfs/wl_fatfsgen.py"),
    path.join(home, "esp/v5.4/esp-idf/components/fatfs/wl_fatfsgen.py"),
    path.join(home, "esp/v5.5/esp-idf/components/fatfs/wl_fatfsgen.py"),
  );
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function pushOverUsbStorage(opts) {
  if (opts.paks.length === 0) {
    throw new Error("Pass one or more .l2d.pak files with --paks <a.l2d.pak> [b.l2d.pak ...]");
  }
  const stageDir = path.resolve("dist/storage-stage");
  const charsDir = path.join(stageDir, "chars");
  const scenesDir = path.join(stageDir, "scenes");
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(charsDir, { recursive: true });
  if (opts.scenes.length > 0) mkdirSync(scenesDir, { recursive: true });

  let totalBytes = 0;
  let firstId = null;
  for (const p of opts.paks) {
    const { abs, bytes, parsed } = validateAndDescribe(p);
    totalBytes += bytes.byteLength;
    const fname = `${parsed.pack.id}.l2d.pak`;
    copyFileSync(abs, path.join(charsDir, fname));
    if (!firstId) firstId = parsed.pack.id;
    console.log(`  Staged ${fname} (${parsed.pack.name}, ${(bytes.byteLength / 1024).toFixed(1)} KiB)`);
  }
  for (const s of opts.scenes) {
    const abs = path.resolve(s);
    if (!existsSync(abs)) throw new Error(`Scene file not found: ${abs}`);
    const bytes = readFileSync(abs);
    if (bytes.byteLength < 64 || bytes.subarray(0, 4).toString("ascii") !== "SCNP") {
      throw new Error(`Invalid .scene.pak header: ${abs}`);
    }
    totalBytes += bytes.byteLength;
    const base = path.basename(abs).replace(/-stopwatch(?=\.scene\.pak$)/i, "");
    copyFileSync(abs, path.join(scenesDir, base));
    console.log(`  Staged scene ${base} (${(bytes.byteLength / 1024).toFixed(1)} KiB)`);
  }
  if (totalBytes > opts.size - 196 * 1024) {
    throw new Error(
      `Total staged packs (${(totalBytes / 1024).toFixed(1)} KiB) exceed StopWatch storage partition usable capacity (~3.8 MiB).`,
    );
  }
  writeFileSync(path.join(charsDir, "active.txt"), `${opts.activeId || firstId}\n`);

  const imgOut = path.resolve(opts.imageOnly || "dist/stopwatch-storage.bin");
  mkdirSync(path.dirname(imgOut), { recursive: true });

  const wlGen = findIdfFatfsGen();
  if (!wlGen) {
    console.error("\nCould not locate ESP-IDF `wl_fatfsgen.py` (set IDF_PATH or source export.sh).");
    console.error(`Staged files are ready in: ${stageDir}`);
    console.error(
      `Run:\n  python3 $IDF_PATH/components/fatfs/wl_fatfsgen.py --partition_size ${opts.size} --sector_size 4096 --output_file "${imgOut}" "${stageDir}"`,
    );
    process.exit(1);
  }

  console.log(`\nBuilding wear-levelled FATFS storage image (${(opts.size / 1024).toFixed(0)} KiB, LFN enabled)...`);
  const idfPython = process.env.IDF_PYTHON_ENV_PATH
    ? path.join(process.env.IDF_PYTHON_ENV_PATH, "bin/python")
    : "python3";
  execFileSync(
    idfPython,
    [
      wlGen,
      "--partition_size",
      String(opts.size),
      "--sector_size",
      "4096",
      "--long_name_support",
      "--output_file",
      imgOut,
      stageDir,
    ],
    { stdio: "inherit" },
  );
  console.log(`Built storage partition image: ${imgOut}`);

  if (opts.imageOnly) {
    return;
  }
  if (!opts.port) {
    console.log(
      `\nPass --port /dev/cu.usbmodem... to flash directly, or run:\n  python3 -m esptool --chip ${opts.chip} --baud ${opts.baud} write_flash ${opts.offset} "${imgOut}"`,
    );
    return;
  }

  console.log(`\nFlashing storage partition (${opts.offset}) on ${opts.port}...`);
  execFileSync(
    "python3",
    [
      "-m",
      "esptool",
      "--chip",
      opts.chip,
      "--port",
      opts.port,
      "--baud",
      opts.baud,
      "write_flash",
      opts.offset,
      imgOut,
    ],
    { stdio: "inherit" },
  );
  console.log("\nDone! Rebooted StopWatch will automatically load your new character pack.");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.inspect) {
    printInspection(opts.inspect);
    return;
  }
  if (opts.usb) {
    pushOverUsbStorage(opts);
    return;
  }
  if (opts.pak) {
    await pushOverSoftAp(opts.pak, opts.url);
    return;
  }
  console.log("Usage:");
  console.log("  Inspect:  bun run push:char -- --inspect <file.l2d.pak>");
  console.log("  Wi-Fi AP: bun run push:char -- --pak <file.l2d.pak> [--url http://192.168.4.1]");
  console.log("  USB FAT:  bun run push:char -- --usb --port /dev/cu.usbmodem... --paks <a.l2d.pak> [b.l2d.pak]");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
