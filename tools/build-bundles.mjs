#!/usr/bin/env node
/**
 * 100% Standard Build Pipeline for M5Stack StopWatch (466x466 @1x) & Tab5 (640x360 @2x):
 *
 *   1. `vendor/m5stack-firmware/tools/pocket compile` (Eric-Song-Nop/pocketjs @ feat/pocket-chara)
 *        -> genuine raw `.pkb` with POCKET_BINDING_GENERATION `host_abi`, SHA-256 `profile_hash`,
 *           `SECTION_HOST_INPUTS`, `SECTION_PLAN`, baked Montserrat `ui:font.*`, and all Live2D `ui:img.*`
 *   2. `bun build --bundle --target=browser --format=iife src/<target>/app.ts`
 *        -> pure PocketJS `ui.*` imperative application bundle (ZERO Perceus-UI, ZERO SolidJS at runtime)
 *   3. `vendor/m5stack-firmware/tools/pack_oxide_pkb.py --ts-bundle <app.bundle.js>`
 *        -> compiles via `qjs -s --compile` into QuickJS-Oxide OXBC v5 bytecode inside `QJBC` envelope
 *   4. `vendor/pocketjs/platforms/esp-idf/pocket_runtime/tools/embed_bundle.py`
 *        -> verifies the `.oxide.pkb` passes the exact ESP-IDF link-time contract & ABI validator
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POCKET_CLI = path.join(ROOT, "vendor/m5stack-firmware/tools/pocket");
const PACK_OXIDE = path.join(ROOT, "vendor/m5stack-firmware/tools/pack_oxide_pkb.py");
const EMBED_BUNDLE = path.join(
  ROOT,
  "vendor/pocketjs/platforms/esp-idf/pocket_runtime/tools/embed_bundle.py",
);
const QJS = path.join(ROOT, "vendor/quickjs-oxide/target/release/qjs");

function findBun() {
  for (const cand of [
    process.env.BUN,
    "bun",
    path.join(process.env.HOME || "", ".bun/bin/bun"),
  ]) {
    if (!cand) continue;
    if (cand === "bun" || existsSync(cand)) return cand;
  }
  throw new Error("bun binary not found in PATH or ~/.bun/bin/bun");
}

function run(label, cmd, args, cwd = ROOT) {
  console.log(`\n==> ${label}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function main() {
  const bunBin = findBun();
  for (const [name, p] of [
    ["pocket CLI", POCKET_CLI],
    ["pack_oxide_pkb.py", PACK_OXIDE],
    ["embed_bundle.py", EMBED_BUNDLE],
    ["qjs", QJS],
  ]) {
    if (!existsSync(p)) {
      throw new Error(`Missing required toolchain file (${name}): ${p}`);
    }
  }

  for (const target of ["stopwatch", "tab5"]) {
    const projectRoot = path.join(ROOT, `src/${target}`);
    const hostConfig = path.join(projectRoot, "pocket.host.config.ts");
    const appEntry = path.join(projectRoot, "app.ts");
    const outDir = path.join(ROOT, `dist/${target}`);
    const bundlesDir = path.join(ROOT, "dist/bundles");
    const rawPkb = path.join(bundlesDir, `${target}-live2d_raw.pkb`);
    const appBundleJs = path.join(outDir, `${target}-app.bundle.js`);
    const oxidePkb = path.join(bundlesDir, `${target}-live2d.oxide.pkb`);
    const verifyDir = path.join(outDir, "embed-verify");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(bundlesDir, { recursive: true });
    mkdirSync(verifyDir, { recursive: true });

    // Step 1: Real PocketJS `pocket compile` (host contract, fonts, Live2D textures)
    run(`[${target}] pocket compile -> raw .pkb`, POCKET_CLI, [
      "compile",
      "--config",
      hostConfig,
      "--project-root",
      projectRoot,
      "--outdir",
      path.join(outDir, "pocket"),
      "--plan-dir",
      path.join(outDir, "plans"),
      "--output",
      rawPkb,
    ]);

    // Step 2: Bundle pure PocketJS `ui.*` TypeScript app (zero Perceus-UI)
    run(`[${target}] bun build -> ${path.basename(appBundleJs)}`, bunBin, [
      "build",
      "--bundle",
      "--target=browser",
      "--format=iife",
      appEntry,
      "--outfile",
      appBundleJs,
    ]);

    // Step 3: Pack OXBC v5 bytecode into `.oxide.pkb`
    run(`[${target}] pack_oxide_pkb.py --ts-bundle -> .oxide.pkb`, "python3", [
      PACK_OXIDE,
      "--input",
      rawPkb,
      "--output",
      oxidePkb,
      "--qjs",
      QJS,
      "--ts-bundle",
      appBundleJs,
    ]);

    // Step 4: Export host profile & validate against ESP-IDF's exact `embed_bundle.py` contract checker
    const profileDir = path.join(outDir, "profile-export");
    mkdirSync(profileDir, { recursive: true });
    run(`[${target}] pocket host export -> pocket.host.json`, POCKET_CLI, [
      "host",
      "export",
      "--config",
      hostConfig,
      "--out",
      profileDir,
    ]);
    const profileJson = path.join(profileDir, "pocket.host.json");
    const bundleName = `${target}_live2d`;
    run(`[${target}] embed_bundle.py ESP-IDF ABI & contract verification`, "python3", [
      EMBED_BUNDLE,
      "--bundle",
      oxidePkb,
      "--profile",
      profileJson,
      "--name",
      bundleName,
      "--output-dir",
      verifyDir,
    ]);
    const cOut = path.join(verifyDir, `pocketjs_bundle_${bundleName}.c`);
    const contractText = readFileSync(cOut, "utf8");
    const abiMatch = contractText.match(/\.host_abi\s*=\s*(\d+U)/);
    const vpMatch = contractText.match(
      /\.logical_width\s*=\s*(\d+U)[\s\S]*?\.logical_height\s*=\s*(\d+U)/,
    );
    console.log(
      `    Verified ESP-IDF contract: host_abi=${abiMatch?.[1] ?? "?"}, ` +
        `logical=${vpMatch ? `${vpMatch[1]}x${vpMatch[2]}` : "?"}`,
    );
  }

  console.log("\nAll M5Stack StopWatch & Tab5 pure-ui bundles built and ABI-verified!");
}

main();
