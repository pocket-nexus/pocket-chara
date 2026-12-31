import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findImage } from "./images.mjs";
import { CHROMA_SPECS } from "./prompts.mjs";

// Keep the prompt and the baker's filenames in the same row-major order.
const rows = [
  [
    "TOP ROW, from left to right, erase everything except:",
    ["hair_back", "Back hair only. Preserve its outer silhouette. Inpaint the missing area behind the head and body with continuous shaded back hair, all the way to the bottom. Erase the top ahoge, bangs, face and accessories."],
    ["body", "Neck and clothed torso only. Fill in the jacket where hair overlapped and extend the neck behind the missing chin to the level of the mouth. Do not move the shoulders up."],
    ["head_base", "Blank head only. Bald scalp, human ears, blush and tiny nose. Smooth uninterrupted skin from nose to chin, NO mouth or smile line. Erase all eyes, brows, hair, headwear, accessories, neck and body. Keep original jaw and chin position."],
    ["hair_front", "Forehead fringe and crown of the bangs only. Remove ALL clips, headwear and accessories, painting continuous hair underneath them. Erase back hair, longer cheek locks, ahoge and face. Keep the opening above the eyes."],
  ],
  [
    "MIDDLE ROW, left to right:",
    ["hair_sides", "Keep only the two separate side hair locks framing the cheeks with roots extending under the fringe, nothing else."],
    ["accessory", "Keep only existing head accessories, headwear, earrings and top ahoge exactly where they are. Erase all other hair, face and body. Do not invent accessories."],
    ["eyebrows", "Keep only the two eyebrow strokes against {chroma}, in the same position and small size."],
    ["eyes_no_iris", "Keep the full portrait as is, only remove the irises, pupils and highlights. Fill the inside of both eyes with solid white keeping the full original lash contours."],
  ],
  [
    "BOTTOM ROW, left to right, retain four complete portraits. Change nothing except the eyes and mouth as follows:",
    ["eyes_closed", "Peacefully closed sleepy eyes with shallow U-shaped lashes, original mouth."],
    ["expr_happy", "Happy laughing eyes like upward arches and joyful open smile."],
    ["expr_shock", "Shock. White eyes within the existing eye outlines, tiny dot pupils, small open O mouth no bigger than the original smile."],
    ["expr_smug", "Smug half-lidded eyes and playful grin with small tongue tip."],
  ],
];

export function buildAtlas(chroma) {
  const intro = `Edit the supplied Live2D sprite sheet IN PLACE. Return one 4:3 image with exactly the original 4 columns × 3 rows of equal square cells. Preserve the thin straight black separators, outer edges, original colors and sharp anime linework. Keep every retained part fixed at its original pixel location within each cell. No re-centering, scaling, new pose, rearranging, labels, numbers, text or extra marks. Replace erased areas with the exact same flat ${CHROMA_SPECS[chroma].hex} chroma background, no shadows. Each cell will be cut at the grid lines and overlaid on the others.`;
  const prompt = [intro];
  const layers = [];
  for (const [heading, ...cells] of rows) {
    prompt.push(heading);
    for (const [index, [id, instruction]] of cells.entries()) {
      layers.push(id);
      prompt.push(`${index + 1}. ${instruction.replace("{chroma}", chroma)}`);
    }
  }
  prompt.push("Maintain the exact 12 original squares in this order without shifting or enlarging any pieces.");
  return { id: "atlas", size: "1536x1152", columns: 4, rows: 3, layers, prompt: prompt.join("\n") };
}

function runPillow(python, args) {
  const script = fileURLToPath(new URL("./atlas.py", import.meta.url));
  const { error, status, stderr, stdout } = spawnSync(python || "python3", [script, ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });
  if (error) throw new Error(`Cannot run atlas.py (set PYTHON to a Python with Pillow): ${error.message}`);
  if (status !== 0) throw new Error(stderr.toString().trim() || "Atlas processing failed.");
  return stdout;
}

export function checkAtlasDestination(opts, atlas) {
  const ids = opts.fromAtlas ? atlas.layers : [atlas.id, ...atlas.layers];
  for (const id of ids) {
    const conflict = findImage(path.join(opts.outDir, `${opts.name}_${id}`));
    if (conflict) throw new Error(`Found ${conflict}. Choose a fresh --out or use --only for individual edits.`);
  }
}

export async function decomposeAtlas(opts, plan, atlas, env, render) {
  let sheet = opts.fromAtlas;
  if (!sheet) {
    // Verify the master and the local Pillow installation before paying for an edit.
    const grid = runPillow(env.PYTHON, ["template", plan.source]);
    const image = Object.freeze({ mimeType: "image/png", data: grid.toString("base64") });
    sheet = await render("edit", atlas.id, atlas.prompt, image, atlas.size);
    console.log(`[atlas] Saved ${sheet}`);
  }
  const files = atlas.layers.map((id) => path.resolve(opts.outDir, `${opts.name}_${id}.png`));
  const info = runPillow(env.PYTHON, ["split", path.resolve(sheet), plan.source, ...files]);
  console.log(`[atlas] ${info.toString().trim()} Inspect the layers before baking.`);
}
