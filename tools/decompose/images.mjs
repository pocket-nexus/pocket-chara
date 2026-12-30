import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

// Keep precedence in sync with load_raw_opt in bake-live2d-mesh.py.
const extensions = [".png", ".jpg", ".jpeg", ".webp"];
const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");

function imageFormat(bytes) {
  // Some old <name>_master.png files actually contain JPEG data.
  if (bytes.subarray(0, 8).equals(pngHeader)) return { mimeType: "image/png", ext: ".png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: "image/jpeg", ext: ".jpg" };
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  throw new Error("Received invalid PNG, JPEG or WebP image data.");
}

export function readImage(file) {
  const bytes = readFileSync(file);
  return Object.freeze({ mimeType: imageFormat(bytes).mimeType, data: bytes.toString("base64") });
}

export function findImage(stem) {
  return extensions.map((ext) => stem + ext).find(existsSync);
}

export function missingLayers(opts, plan, layers) {
  const missing = [];
  for (const layer of layers) {
    const file = findImage(path.join(opts.outDir, `${opts.name}_${layer.id}`));
    if (!file) {
      missing.push(layer);
    } else {
      if (plan.action !== "reuse" || plan.copy) {
        throw new Error("Cannot use --skip-existing with layers but no matching local master. Choose a fresh --out.");
      }
      imageFormat(readFileSync(file));
    }
  }
  return missing;
}

export function saveImage(stem, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error("Provider must return image bytes as a Uint8Array.");
  const { ext } = imageFormat(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const file = stem + ext;
  writeFileSync(file, bytes);
  // A JPEG re-roll must not be hidden by a previous PNG. Retain the old file.
  for (const earlier of extensions.slice(0, extensions.indexOf(ext))) {
    const old = stem + earlier;
    if (!existsSync(old)) continue;
    let backup = old + ".previous";
    while (existsSync(backup)) backup += ".previous";
    renameSync(old, backup);
    console.log(`  -> Preserved ${old} as ${backup}`);
  }
  return file;
}

export function masterPlan(opts) {
  const stem = path.join(opts.outDir, `${opts.name}_master`);
  const cached = findImage(stem);
  const source = opts.master ? path.resolve(opts.master) : cached;
  if (opts.master && !opts.printPrompts) {
    if (!existsSync(source)) throw new Error(`Master image not found: ${source}`);
    if (cached && !opts.normalizeMaster && path.resolve(cached) !== source &&
        !readFileSync(cached).equals(readFileSync(source))) {
      throw new Error(`Different master already exists at ${cached}. Choose another --name or --out.`);
    }
  }
  const action = opts.normalizeMaster ? "edit" : source ? "reuse" : "generate";
  return { stem, source, action, copy: action === "reuse" && !cached };
}
