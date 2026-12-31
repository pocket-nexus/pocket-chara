#!/usr/bin/env bun
/**
 * Deterministic built-in roster & asset manifest generator for upstream
 * PocketJS (`pocketjs@main`) + `@pocketjs/targets` builds (`apps/stopwatch`,
 * `apps/sugarat`).
 *
 * Reads the canonical baked `.l2d.pak` v2 character packs in `assets/characters/`
 * and background masters in `assets/backgrounds/`, verifies every texture slot
 * and PNG dimension against the binary `.l2d.pak` directory, and generates:
 *   - `src/generated/builtin_roster.ts` (typed 8-character + 9-scene catalog)
 *   - `apps/{stopwatch,sugarat}/images/` (512x512 RGB565 backgrounds + symlinks
 *     to all baked character & particle PNGs)
 *   - `apps/{stopwatch,sugarat}/images.json` (format manifest: `rgb565` for
 *     opaque 512x512 backgrounds, `rgba4` for ArtMesh & particle textures)
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  L2D_MAX_TEX_SLOTS,
  L2D_PAK_HEADER_SIZE,
  L2D_PAK_RIG_FLOATS,
  parseL2dPak,
} from "../src/live2d/character_pack.plain.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface RosterCharacterDef {
  readonly id: string;
  readonly name: string;
  readonly defaultScene: string;
}

export interface SceneDef {
  readonly id: string;
  readonly label: string;
  readonly master: string;
  readonly tex: string;
}

export const ROSTER_CHARACTERS: readonly RosterCharacterDef[] = [
  { id: "kazusa", name: "Kazusa", defaultScene: "xmas_snow" },
  { id: "setsuna", name: "Setsuna", defaultScene: "xmas_tree" },
  { id: "mika", name: "Mika", defaultScene: "tech" },
  { id: "deepseek", name: "DeepSeek", defaultScene: "whale" },
  { id: "marin", name: "Marin", defaultScene: "studio" },
  { id: "rei", name: "Rei", defaultScene: "grid" },
  { id: "sora", name: "Sora", defaultScene: "classroom" },
  { id: "pocketjs", name: "PocketJS", defaultScene: "sakura" },
];

export const ROSTER_SCENES: readonly SceneDef[] = [
  { id: "xmas_snow", label: "Xmas Snow", master: "bg_kazusa_xmas_master.jpg", tex: "images/bg_kazusa_xmas.png" },
  { id: "xmas_tree", label: "Xmas Tree", master: "bg_setsuna_xmas_master.jpg", tex: "images/bg_setsuna_xmas.png" },
  { id: "tech", label: "Tech", master: "bg_tech_master.jpg", tex: "images/bg_tech.png" },
  { id: "sakura", label: "Sakura", master: "bg_sakura_master.jpg", tex: "images/bg_sakura.png" },
  { id: "classroom", label: "Class", master: "bg_classroom_master.jpg", tex: "images/bg_classroom.png" },
  { id: "whale", label: "Whale", master: "bg_deepseek_room_master.jpg", tex: "images/bg_deepseek_room.png" },
  { id: "studio", label: "Studio", master: "bg_marin_studio_master.jpg", tex: "images/bg_marin_studio.png" },
  { id: "grid", label: "Grid", master: "bg_rei_grid_master.jpg", tex: "images/bg_rei_grid.png" },
  { id: "midnight", label: "Black", master: "", tex: "" },
];

const TARGET_APP_DIRS = ["apps/stopwatch", "apps/sugarat"] as const;

const KEY_TO_SUFFIX: Record<string, string> = {
  hairBack: "hair_back",
  body: "body",
  headBase: "head_base",
  blush: "blush",
  eyeSclera: "eye_sclera",
  eyeIris: "eye_iris",
  eyeLash: "eye_lash",
  mouth: "mouth_calm",
  hairLeft: "hair_left",
  hairRight: "hair_right",
  hairFront: "hair_front",
  eyebrows: "eyebrows",
  accessory: "accessory",
};

const EYE_ALT_SUFFIXES = ["eyes_happy", "eyes_blink", "eyes_shock", "eyes_smug"] as const;
const MOUTH_ALT_SUFFIXES = ["mouth_happy", "mouth_surprised", "mouth_shy", "mouth_playful"] as const;

function pngDims(filePath: string): [number, number] {
  const buf = readFileSync(filePath);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return [dv.getUint32(16, false), dv.getUint32(20, false)];
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function buildCharacterEntry(def: RosterCharacterDef) {
  const charDir = path.join(ROOT, "assets/characters", def.id);
  const imagesDir = path.join(charDir, "images");
  const pakPath = path.join(charDir, `${def.id}-stopwatch.l2d.pak`);
  const charJsonPath = path.join(charDir, "character.json");
  if (!existsSync(pakPath)) {
    throw new Error(`Missing character pak: ${pakPath}`);
  }
  if (!existsSync(charJsonPath)) {
    throw new Error(`Missing character metadata: ${charJsonPath}`);
  }

  const charJson = JSON.parse(readFileSync(charJsonPath, "utf8")) as {
    layers: Array<{ id: number; key: string; texSlot: number }>;
  };
  const bytes = new Uint8Array(readFileSync(pakPath));
  const parsed = parseL2dPak(bytes);
  const spec = parsed.pack;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rigFloats: number[] = [];
  for (let i = 0; i < L2D_PAK_RIG_FLOATS; i++) {
    rigFloats.push(round4(dv.getFloat32(L2D_PAK_HEADER_SIZE + i * 4, true)));
  }
  if (Math.abs(rigFloats[0]! - spec.rig.headCx) > 1e-3) {
    throw new Error(`rigFloats header offset mismatch for ${def.id}`);
  }

  const textureNames: string[] = new Array(L2D_MAX_TEX_SLOTS).fill("");
  const textureSources = new Map<string, string>();
  const layerKeyById = new Map<number, string>();

  for (const layer of charJson.layers) {
    layerKeyById.set(layer.id, layer.key);
    const suffix = KEY_TO_SUFFIX[layer.key] ?? layer.key;
    const fname = `${def.id}_${suffix}.png`;
    const absPng = path.join(imagesDir, fname);
    if (!existsSync(absPng)) {
      throw new Error(`Missing layer PNG: ${absPng}`);
    }
    textureNames[layer.texSlot] = `images/${fname}`;
    textureSources.set(fname, absPng);
  }

  // Map expression altTex slots dynamically from each mesh's LayerDesc.altTex
  for (const mesh of spec.meshes) {
    const key = layerKeyById.get(mesh.desc.layerId) ?? mesh.key;
    const suffixes =
      key === "eyeLash" ? EYE_ALT_SUFFIXES : key === "mouth" ? MOUTH_ALT_SUFFIXES : null;
    if (!suffixes) continue;
    for (let i = 0; i < suffixes.length; i++) {
      const slot = mesh.desc.altTex[i] ?? 255;
      if (slot === 255 || slot >= L2D_MAX_TEX_SLOTS) continue;
      const fname = `${def.id}_${suffixes[i]}.png`;
      const absPng = path.join(imagesDir, fname);
      if (!existsSync(absPng)) {
        throw new Error(`Missing altTex PNG for ${def.id} slot ${slot}: ${absPng}`);
      }
      textureNames[slot] = `images/${fname}`;
      textureSources.set(fname, absPng);
    }
  }

  // Strictly verify every texture entry inside the .l2d.pak binary matches PNG dimensions.
  for (const te of parsed.textures) {
    const rel = textureNames[te.texSlot];
    if (!rel) {
      throw new Error(
        `${def.id}: .l2d.pak has texture at slot ${te.texSlot} (${te.width}x${te.height}) but no PNG mapped`,
      );
    }
    const fname = path.basename(rel);
    const absPng = textureSources.get(fname)!;
    const [pw, ph] = pngDims(absPng);
    if (pw !== te.width || ph !== te.height) {
      throw new Error(
        `${def.id}: ${fname} dimension mismatch (PNG ${pw}x${ph} vs .pak ${te.width}x${te.height})`,
      );
    }
  }

  const meshes = spec.meshes.map((mesh) => {
    const key = layerKeyById.get(mesh.desc.layerId) ?? mesh.key;
    const texture = textureNames[mesh.texSlot];
    if (!texture) {
      throw new Error(`${def.id}: mesh '${key}' references empty texSlot ${mesh.texSlot}`);
    }
    return {
      key,
      texture,
      texSlot: mesh.texSlot,
      box: Array.from(mesh.box, round4),
      vertexCount: mesh.vertexCount,
      indexCount: mesh.indexCount,
      restVerts: Array.from(mesh.restVerts, round4),
      indices: Array.from(mesh.indices),
      desc: {
        layerId: mesh.desc.layerId,
        texSlot: mesh.desc.texSlot,
        parent: mesh.desc.parent,
        deformMode: mesh.desc.deformMode,
        springGroup: mesh.desc.springGroup,
        opacityParam: mesh.desc.opacityParam,
        flags: mesh.desc.flags,
        altTex: Array.from(mesh.desc.altTex),
        crownDz: round4(mesh.desc.crownDz),
        tipDz: round4(mesh.desc.tipDz),
        rootY: round4(mesh.desc.rootY),
        param0: round4(mesh.desc.param0),
        param1: round4(mesh.desc.param1),
        param2: round4(mesh.desc.param2),
        param3: round4(mesh.desc.param3),
      },
      ...(mesh.fullIndices ? { fullIndices: Array.from(mesh.fullIndices) } : {}),
    };
  });

  console.log(
    `  [ok] ${def.id.padEnd(9)} ${String(meshes.length).padStart(2)} layers, ${String(parsed.textures.length).padStart(2)} verified textures`,
  );

  return {
    entry: {
      id: def.id,
      name: def.name,
      defaultScene: def.defaultScene,
      rigFloats,
      meshes,
      textureNames,
    },
    textureSources,
  };
}

function bakeBackgrounds512(bgCacheDir: string): Map<string, string> {
  mkdirSync(bgCacheDir, { recursive: true });
  const bgFiles = new Map<string, string>();
  const jobs: Array<{ src: string; dst: string }> = [];

  for (const sc of ROSTER_SCENES) {
    if (!sc.master || !sc.tex) continue;
    const src = path.join(ROOT, "assets/backgrounds", sc.master);
    if (!existsSync(src)) {
      throw new Error(`Missing background master: ${src}`);
    }
    const fname = path.basename(sc.tex);
    const dst = path.join(bgCacheDir, fname);
    bgFiles.set(fname, dst);
    if (!existsSync(dst)) {
      jobs.push({ src, dst });
    }
  }

  if (jobs.length > 0) {
    const py = `
import json, sys
from PIL import Image
for job in json.loads(sys.argv[1]):
    im = Image.open(job["src"]).convert("RGB")
    w, h = im.size
    side = min(w, h)
    im = im.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2))
    im = im.resize((512, 512), Image.Resampling.LANCZOS)
    im.save(job["dst"], "PNG", optimize=True)
`;
    execFileSync("uv", ["run", "--with", "pillow", "python3", "-c", py, JSON.stringify(jobs)], {
      stdio: "inherit",
    });
  }
  return bgFiles;
}

function main() {
  console.log("Generating built-in Live2D roster & upstream PocketJS image manifests...");

  const entries = [];
  const allCharTextures = new Map<string, string>();
  for (const def of ROSTER_CHARACTERS) {
    const { entry, textureSources } = buildCharacterEntry(def);
    entries.push(entry);
    for (const [fname, abs] of textureSources) {
      allCharTextures.set(fname, abs);
    }
  }

  // Particles from mika character folder
  for (const particle of ["particle_heart.png", "particle_star.png"]) {
    const abs = path.join(ROOT, "assets/characters/mika/images", particle);
    if (!existsSync(abs)) throw new Error(`Missing particle PNG: ${abs}`);
    allCharTextures.set(particle, abs);
  }

  // 512x512 RGB565 background PNG cache
  const bgCacheDir = path.join(ROOT, "assets/backgrounds/baked_512");
  const bgFiles = bakeBackgrounds512(bgCacheDir);

  // 1. Write typed `src/generated/builtin_roster.ts`
  const genDir = path.join(ROOT, "src/generated");
  mkdirSync(genDir, { recursive: true });
  const scenesExport = ROSTER_SCENES.map(({ id, label, tex }) => ({ id, label, tex }));
  const tsSource = `// Auto-generated by tools/generate-roster.ts — do not edit by hand.
// Contains all ${entries.length} baked v2 Live2D characters and ${scenesExport.length} scenes.
// Textures are packed in Flash XIP as RGBA4444 (characters/particles) and RGB565 (512x512 backgrounds).
import { rigConfigFromFloats, type CharacterPackSpec } from "../live2d/character_pack.plain.ts";

export interface BuiltinRosterEntry {
  readonly id: string;
  readonly name: string;
  readonly defaultScene: string;
  readonly pack: CharacterPackSpec;
}

export interface BuiltinSceneEntry {
  readonly id: string;
  readonly label: string;
  readonly tex: string;
}

export const BUILTIN_SCENES: readonly BuiltinSceneEntry[] = ${JSON.stringify(scenesExport, null, 2)} as const;

const RAW_ROSTER = ${JSON.stringify(entries)} as const;

export const BUILTIN_ROSTER: readonly BuiltinRosterEntry[] = RAW_ROSTER.map((r) => ({
  id: r.id,
  name: r.name,
  defaultScene: r.defaultScene,
  pack: {
    id: r.id,
    name: r.name,
    version: 2,
    scale2x: false,
    rig: rigConfigFromFloats(r.rigFloats),
    meshes: r.meshes as unknown as CharacterPackSpec["meshes"],
    textureNames: r.textureNames,
  },
}));
`;
  writeFileSync(path.join(genDir, "builtin_roster.ts"), tsSource);

  // 2. Build shared images.json & populate apps/{stopwatch,sugarat}/images/
  const imagesManifest: Record<string, { format: "rgb565" | "rgba4" }> = {};
  for (const fname of bgFiles.keys()) {
    imagesManifest[`images/${fname}`] = { format: "rgb565" };
  }
  for (const fname of allCharTextures.keys()) {
    imagesManifest[`images/${fname}`] = { format: "rgba4" };
  }

  for (const relAppDir of TARGET_APP_DIRS) {
    const appDir = path.join(ROOT, relAppDir);
    mkdirSync(appDir, { recursive: true });
    const imgDir = path.join(appDir, "images");
    rmSync(imgDir, { recursive: true, force: true });
    mkdirSync(imgDir, { recursive: true });

    for (const [fname, absSrc] of bgFiles) {
      symlinkSync(path.relative(imgDir, absSrc), path.join(imgDir, fname));
    }
    for (const [fname, absSrc] of allCharTextures) {
      symlinkSync(path.relative(imgDir, absSrc), path.join(imgDir, fname));
    }
    writeFileSync(
      path.join(appDir, "images.json"),
      JSON.stringify(imagesManifest, null, 2) + "\n",
    );
  }

  console.log(
    `Done! Wrote src/generated/builtin_roster.ts (${entries.length} chars, ${scenesExport.length} scenes, ${Object.keys(imagesManifest).length} images).`,
  );
}

main();
