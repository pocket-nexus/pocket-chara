#!/usr/bin/env node
/**
 * Build & Local Dev Server for the Dual-Device (StopWatch 466x466 + Tab5 640x360 @2x)
 * & Dual-Engine (QuickJS-Oxide WASM `.oxc` + Pure Browser JS) Live2D Simulator.
 *
 * Usage:
 *   node tools/sim/serve.mjs [--port 4680] [--host 127.0.0.1] [--build-only]
 */

import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SIM_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SIM_DIR, "../..");
const QJSC_BIN = path.join(ROOT, "vendor/quickjs-oxide/target/release/qjsc");
const WASM_PKG_SRC = path.join(ROOT, "vendor/quickjs-oxide/target/web-pkg");
const CHAR_DIR = path.join(ROOT, "assets/characters/mika");
const IMAGES_DIR = path.join(CHAR_DIR, "images");
const SW_IMAGES_DIR = path.join(ROOT, "src/stopwatch/images");

const OUT_DIR = path.join(ROOT, "dist/sim");
const ARTIFACTS_DIR = path.join(OUT_DIR, "artifacts");
const PKG_DIR = path.join(OUT_DIR, "pkg");
const DIST_DIR = path.join(OUT_DIR, "dist");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".oxc": "application/octet-stream",
  ".pak": "application/octet-stream",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const CHARS_ROOT = path.join(ROOT, "assets/characters");

function listAvailableCharacters() {
  const out = [];
  if (!existsSync(CHARS_ROOT)) return out;
  for (const slug of readdirSync(CHARS_ROOT).sort()) {
    const dir = path.join(CHARS_ROOT, slug);
    if (!statSync(dir).isDirectory()) continue;
    const swPak = path.join(dir, `${slug}-stopwatch.l2d.pak`);
    const t5Pak = path.join(dir, `${slug}-tab5.l2d.pak`);
    const metaPath = path.join(dir, "character.json");
    const gridPath = path.join(dir, "preview_layers_grid.png");
    if (!existsSync(swPak) && !existsSync(t5Pak)) continue;
    let name = slug;
    let metrics = null;
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        if (meta.name) name = meta.name;
        if (meta.metrics) metrics = meta.metrics;
      } catch {
        // ignore malformed character.json
      }
    }
    out.push({
      id: slug,
      name,
      stopwatchPak: existsSync(swPak) ? `/characters/${slug}/${slug}-stopwatch.l2d.pak` : null,
      tab5Pak: existsSync(t5Pak) ? `/characters/${slug}/${slug}-tab5.l2d.pak` : null,
      previewGrid: existsSync(gridPath) ? `/characters/${slug}/preview_layers_grid.png` : null,
      metrics,
    });
  }
  return out;
}

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function parseArgs(argv) {
  const opts = { port: 4680, host: "127.0.0.1", buildOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--build-only") opts.buildOnly = true;
    else if (a === "--port") opts.port = Number(argv[++i]);
    else if (a.startsWith("--port=")) opts.port = Number(a.slice(7));
    else if (a === "--host") opts.host = argv[++i];
    else if (a.startsWith("--host=")) opts.host = a.slice(7);
  }
  return opts;
}

function augmentStylesImages(stylesPath) {
  const doc = JSON.parse(readFileSync(stylesPath, "utf8"));
  const list = [];
  const seenId = new Set();

  // Preserve compiler-assigned IDs with root-relative `/images/...` URLs
  for (const e of Array.isArray(doc.images) ? doc.images : []) {
    const p = e.path.startsWith("/") ? e.path : `/${e.path}`;
    list.push({ id: e.id, path: p });
    seenId.add(e.id);
  }

  // Register deterministic `__pui_resolveTextureHandle` FNV-1a IDs for every PNG
  // so both static and dynamic `<Image src={...} />` resolve identically in WASM & JS!
  for (const dir of [IMAGES_DIR, SW_IMAGES_DIR]) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".png")) continue;
      const rel = `images/${file}`;
      const hashId = (fnv1a32(rel) & 0x7fff) + 1;
      if (!seenId.has(hashId)) {
        list.push({ id: hashId, path: `/${rel}` });
        seenId.add(hashId);
      }
    }
  }

  doc.images = list;
  writeFileSync(stylesPath, JSON.stringify(doc, null, 2));
}

function build() {
  mkdirSync(PKG_DIR, { recursive: true });
  mkdirSync(DIST_DIR, { recursive: true });

  for (const target of ["stopwatch", "tab5"]) {
    const targetArt = path.join(ARTIFACTS_DIR, target);
    mkdirSync(targetArt, { recursive: true });
    console.log(`==> Compiling ${target} Perceus-UI app (strict AOT)...`);
    execFileSync(
      QJSC_BIN,
      ["ui", "build", "--strict", path.join(ROOT, `src/${target}/app.tsx`), "-o", targetArt],
      { cwd: ROOT, stdio: "inherit" },
    );
    augmentStylesImages(path.join(targetArt, "styles.json"));
  }

  for (const f of ["quickjs_oxide_web.js", "quickjs_oxide_web_bg.wasm"]) {
    const src = path.join(WASM_PKG_SRC, f);
    if (!existsSync(src)) {
      throw new Error(`Missing WASM file ${src}. Build quickjs-oxide-web first.`);
    }
    copyFileSync(src, path.join(PKG_DIR, f));
  }

  copyFileSync(path.join(SIM_DIR, "index.html"), path.join(OUT_DIR, "index.html"));
  copyFileSync(path.join(SIM_DIR, "styles.css"), path.join(OUT_DIR, "styles.css"));
  if (existsSync(path.join(CHAR_DIR, "preview_layers_grid.png"))) {
    copyFileSync(
      path.join(CHAR_DIR, "preview_layers_grid.png"),
      path.join(OUT_DIR, "preview_layers_grid.png"),
    );
  }

  console.log("==> Bundling simulator frontend (bun build)...");
  execFileSync(
    "bun",
    [
      `--tsconfig-override=${path.join(SIM_DIR, "tsconfig.json")}`,
      "build",
      path.join(SIM_DIR, "main.ts"),
      "--outdir",
      DIST_DIR,
      "--target",
      "browser",
      "--sourcemap=inline",
    ],
    { cwd: SIM_DIR, stdio: "inherit" },
  );

  console.log(`\nSimulator build ready: ${OUT_DIR}`);
}

function startServer(opts) {
  const outRes = path.resolve(OUT_DIR);
  const imgRes = path.resolve(IMAGES_DIR);
  const swImgRes = path.resolve(SW_IMAGES_DIR);
  const charsRes = path.resolve(CHARS_ROOT);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", `http://${opts.host}:${opts.port}`);
    let pathname = decodeURIComponent(u.pathname);
    if (pathname === "/") pathname = "/index.html";

    if (pathname === "/api/characters") {
      const payload = Buffer.from(JSON.stringify({ characters: listAvailableCharacters() }), "utf8");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(payload.byteLength),
        "Cache-Control": "no-store",
      });
      res.end(payload);
      return;
    }

    let filePath;
    if (pathname.startsWith("/images/")) {
      const relImg = pathname.slice("/images/".length);
      filePath = path.resolve(imgRes, relImg);
      if (!filePath.startsWith(imgRes + path.sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (!existsSync(filePath)) {
        const swAlt = path.resolve(swImgRes, relImg);
        if (swAlt.startsWith(swImgRes + path.sep) && existsSync(swAlt)) {
          filePath = swAlt;
        }
      }
    } else if (pathname.startsWith("/characters/")) {
      filePath = path.resolve(charsRes, pathname.slice("/characters/".length));
      if (!filePath.startsWith(charsRes + path.sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
    } else {
      filePath = path.resolve(outRes, `.${pathname}`);
      if (!filePath.startsWith(outRes + path.sep) && filePath !== outRes) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
    }

    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Not found: ${pathname}`);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const body = readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Content-Length": String(body.byteLength),
      "Cache-Control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(body);
  });

  server.listen(opts.port, opts.host, () => {
    console.log(`\nMika Live2D M5Stack Simulator running at:`);
    console.log(`  http://${opts.host}:${opts.port}/`);
  });
}

const opts = parseArgs(process.argv.slice(2));
build();
if (!opts.buildOnly) {
  startServer(opts);
}
