#!/usr/bin/env node
/**
 * Nano Banana 3 (`gemini-nano-banana-3` / Gemini Image) Live2D Anime Humanoid
 * Generator, Parallel Layer Decomposer & Vision Auto-Rigger.
 *
 * Supports:
 *   - Text-to-character (`--prompt "..."`) or existing anime portrait (`--master img.png`)
 *   - `--normalize-master` to reframe an existing OC portrait to centered front-facing 1:1
 *   - `--master-only` to inspect/approve the master portrait before decomposing
 *   - `--only hair_front,head_base` to re-roll individual layers during QA
 *   - `--chroma auto|green|magenta|cyan` (auto-avoids green screen on green-haired characters)
 *   - `--no-accessory` / `--no-hair-back` for short-haired or accessory-free characters
 *   - `--concurrency 4` parallel decomposition (~4x faster)
 *   - `--detect-rig` optional Gemini Vision JSON auto-anchor detection -> `<name>_rig.json`
 *
 * Usage:
 *   GEMINI_API_KEY=... bun run decompose -- \
 *     --name sora \
 *     --prompt "Cyberpunk anime boy with short indigo hair, crimson eyes, white tech collar"
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_MODEL = process.env.NANO_BANANA_MODEL || "gemini-nano-banana-3";
const DEFAULT_VISION_MODEL = process.env.GEMINI_VISION_MODEL || "gemini-2.5-flash";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const CHROMA_SPECS = {
  green: { hex: "#00FF00", desc: "pure flat solid #00FF00 chromakey green" },
  magenta: { hex: "#FF00FF", desc: "pure flat solid #FF00FF chromakey magenta" },
  cyan: { hex: "#00FFFF", desc: "pure flat solid #00FFFF chromakey cyan" },
};

function chooseChroma(requested, prompt) {
  if (requested && requested !== "auto" && CHROMA_SPECS[requested]) {
    return requested;
  }
  const p = (prompt || "").toLowerCase();
  if (/\b(green|emerald|mint|teal|sage|jade|olive|lime|miku|forest|leaf)\b|绿|翠|薄荷|青/.test(p)) {
    return "magenta";
  }
  return "green";
}

function mimeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

const ARCHETYPE_PROMPTS = {
  three_quarter_charm:
    "Dynamic, charismatic Live2D-ready anime character bust-up portrait (NOT a stiff symmetrical passport photo!). " +
    "Gentle 3/4 turned shoulders (15-20 degrees) with a playful slight head tilt (5-8 degrees), lively eye contact looking directly toward the viewer, " +
    "rich asymmetrical silhouette with layered hair strands, expressive dangling accessories/earrings/hairpin, crisp high-contrast cel shading and bright anime catchlights, " +
    "centered in a 1:1 square frame with clean top/left/right margins while shoulders/torso extend cleanly flush to the bottom edge.",
  window_peek:
    "Interactive 'window peek' Live2D-ready anime character portrait (NOT a stiff symmetrical passport photo!). " +
    "Slightly leaning forward toward the camera with playful curiosity and expressive eye contact, slightly angled shoulders and dynamic hair volume, " +
    "hands or collar resting naturally near the bottom edge of the 1:1 frame so the character feels like she is leaning out of a circular display window to look at you, " +
    "clean margins around head and hair, bottom torso flush to the bottom edge.",
  chibi_fullbody:
    "Adorable, super-expressive chibi 2.5-head-tall full-body anime character portrait for Live2D, lively slight 3/4 stance with asymmetrical hair/accessories and cute big expressive eyes, " +
    "entire character centered inside a 1:1 square frame with clean margins on all sides.",
  front_classic:
    "Live2D-ready anime character bust-up portrait, front-facing neutral pose, centered in 1:1 square frame with clean top/left/right margins and shoulders flush to the bottom edge.",
};

function buildLayerPrompts(chromaDesc, expressive = false) {
  const headBasePrompt = expressive
    ? `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the clean head silhouette, anime ears, bare forehead, smooth skin face, and subtle nose on a ${chromaDesc} background. Completely remove the front hair bangs, side hair locks, back hair, headwear/glasses/accessories, body, eyes, EYEBROWS, and mouth (cleanly inpainting smooth uniform skin where eyes, eyebrows, mouth, and bangs sat) at the exact same pixel position and scale.`
    : `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the clean head silhouette, anime ears, bare forehead, smooth skin face, subtle eyebrows, and nose on a ${chromaDesc} background. Completely remove the front hair bangs, side hair locks, back hair, headwear/glasses/accessories, body, eyes, and mouth (cleanly inpainting smooth uniform skin where eyes, mouth, and bangs sat) at the exact same pixel position and scale.`;

  const layers = [
    {
      id: "hair_back",
      optional: true,
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the back hair behind the head and shoulders on a ${chromaDesc} background. Completely remove the body, neck, face, front bangs, side locks, and headwear/accessories, and cleanly inpaint the hidden inner back hair area so it forms one continuous piece at the exact same pixel position and scale.`,
    },
    {
      id: "body",
      optional: false,
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the neck, shoulders, collar, clothing, ribbon/tie, and any foreground hands/arms/props resting on the torso on a ${chromaDesc} background. Completely remove the head, face, hair, and head accessories, and smoothly inpaint the top of the neck at the exact same pixel position and scale.`,
    },
    {
      id: "head_base",
      optional: false,
      prompt: headBasePrompt,
    },
    {
      id: "hair_front",
      optional: false,
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the front forehead bangs/fringe hair strands on a ${chromaDesc} background. Remove everything else (face, eyes, eyebrows, body, back hair, side locks, accessories) at the exact same pixel position and scale.`,
    },
    {
      id: "hair_sides",
      optional: false,
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the left-side and right-side hanging hair locks framing both cheeks on a ${chromaDesc} background. Remove everything else (face, eyes, front bangs, back hair, body, accessories) at the exact same pixel position and scale.`,
    },
    {
      id: "accessory",
      optional: true,
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the headwear, hairpins, glasses, earrings, animal ears, ribbons, or top ahoge strand on a ${chromaDesc} background. Remove everything else (face, body, hair) at the exact same pixel position and scale.`,
    },
    {
      id: "eyes_no_iris",
      optional: false,
      prompt:
        `Live2D semantic eye decomposition. From this exact anime character portrait, keep the head, face, hair, front bangs, body, accessories, mouth, eyebrows, eyelashes, upper eyelid creases, eye outlines, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale. ONLY erase the colored irises, pupils, and eye catchlights inside both eyes and fill the empty eyeball interior with smooth, clean pure white sclera, keeping all eyelashes and eye outlines completely intact and untouched.`,
    },
    {
      id: "eyes_closed",
      optional: true,
      prompt:
        `Live2D expression sheet variant. From this exact anime character portrait, keep the head, hair, front bangs, body, accessories, mouth, eyebrows, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale, and ONLY change both open eyes to peacefully closed sleeping/blinking anime eyes (clean, delicate gentle downward-curved eyelashes matching the character's exact lineart style, with smooth skin where the open eyeballs used to be).`,
    },
    {
      id: "expr_happy",
      optional: true,
      prompt:
        `Live2D expression sheet variant. From this exact anime character portrait, keep the head, hair, body, pose, framing, and ${chromaDesc} background 100% pixel-identical, and ONLY change the eyes to cheerful curved closed smiling eyes (^_^) and the mouth to a bright happy open smile at the exact same pixel position.`,
    },
  ];

  if (expressive) {
    layers.push(
      {
        id: "eyebrows",
        optional: true,
        prompt:
          `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the left and right eyebrows on a ${chromaDesc} background at the exact same pixel position and scale. Completely remove the hair, bangs, face, skin, eyes, mouth, body, and accessories so only the two crisp eyebrow strokes remain.`,
      },
      {
        id: "expr_shock",
        optional: true,
        prompt:
          `Live2D exaggerated 2D anime expression variant. From this exact anime character portrait, keep the head, hair, body, accessories, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale, and ONLY change the eyes to comedic shocked anime wide-open eyes (crisp wide white sclera rings with dramatic outlines) and the mouth to a big expressive comical shocked open mouth (with cute little fang/tongue) at the exact same face position.`,
      },
      {
        id: "expr_smug",
        optional: true,
        prompt:
          `Live2D expressive anime variant. From this exact anime character portrait, keep the head, hair, body, accessories, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale, and ONLY change the eyes to cheeky half-lidded confident smug anime eyes and the mouth to a playful mischievous cat-like grin / tiny cheeky blep tongue smile at the exact same face position.`,
      },
    );
  }
  return layers;
}

function parseArgs(argv) {
  const opts = {
    name: "mika",
    prompt:
      "Cheerful original anime girl companion, pearl-silver hair with lavender shadows, sapphire-violet eyes, midnight-navy and white cyber-sailor collar with coral-pink ribbon tie, cat-ear headband",
    archetype: "three_quarter_charm",
    spec: null,
    expressive: true,
    master: null,
    normalizeMaster: false,
    masterOnly: false,
    only: null,
    chroma: "auto",
    noAccessory: false,
    noHairBack: false,
    detectRig: false,
    concurrency: 4,
    model: DEFAULT_MODEL,
    visionModel: DEFAULT_VISION_MODEL,
    outDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name") opts.name = argv[++i];
    else if (a === "--prompt") opts.prompt = argv[++i];
    else if (a === "--archetype") opts.archetype = argv[++i];
    else if (a === "--spec") opts.spec = argv[++i];
    else if (a === "--no-expressive") opts.expressive = false;
    else if (a === "--expressive") opts.expressive = true;
    else if (a === "--master") opts.master = argv[++i];
    else if (a === "--normalize-master") opts.normalizeMaster = true;
    else if (a === "--master-only") opts.masterOnly = true;
    else if (a === "--only") opts.only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--chroma") opts.chroma = argv[++i];
    else if (a === "--no-accessory") opts.noAccessory = true;
    else if (a === "--no-hair-back") opts.noHairBack = true;
    else if (a === "--detect-rig") opts.detectRig = true;
    else if (a === "--concurrency") opts.concurrency = Math.max(1, Number(argv[++i]) || 4);
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--vision-model") opts.visionModel = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
  }
  if (opts.spec && existsSync(opts.spec)) {
    const specJson = JSON.parse(readFileSync(opts.spec, "utf8"));
    if (specJson.name) opts.name = specJson.name;
    if (specJson.prompt) opts.prompt = specJson.prompt;
    if (specJson.archetype) opts.archetype = specJson.archetype;
    if (specJson.chroma) opts.chroma = specJson.chroma;
    if (typeof specJson.expressive === "boolean") opts.expressive = specJson.expressive;
  }
  opts.name = opts.name.trim().toLowerCase();
  if (!opts.outDir) {
    opts.outDir = path.resolve("assets/raw", opts.name);
  }
  return opts;
}

async function callNanoBananaImage({ apiKey, model, textPrompt, inputImagePath }) {
  const parts = [];
  if (inputImagePath) {
    const b64 = readFileSync(inputImagePath).toString("base64");
    parts.push({
      inlineData: {
        mimeType: mimeForPath(inputImagePath),
        data: b64,
      },
    });
  }
  parts.push({ text: textPrompt });

  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseModalities: ["IMAGE", "TEXT"],
      },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Nano Banana API error (${res.status}): ${body.slice(0, 400)}`);
  }
  const json = await res.json();
  const candidates = json.candidates || [];
  for (const cand of candidates) {
    for (const part of cand.content?.parts || []) {
      const data = part.inlineData?.data || part.inline_data?.data;
      if (data) {
        return Buffer.from(data, "base64");
      }
    }
  }
  throw new Error(`Nano Banana API returned no image payload for prompt: ${textPrompt.slice(0, 80)}`);
}

async function detectRigWithVision({ apiKey, model, masterPath }) {
  const b64 = readFileSync(masterPath).toString("base64");
  const prompt =
    "Analyze this 1:1 anime portrait for Live2D rigging (may be front-facing, 3/4-angled, head-tilted, or chibi). " +
    "Return ONLY valid JSON with normalized [0..1] coordinates: " +
    '{"headCx":0.5,"headCy":0.46,"headRx":0.22,"headRy":0.25,"neckY":0.70,' +
    '"restYaw":0.0,"restRoll":0.0,' +
    '"eyeBox":[x0,y0,x1,y1],"mouthBox":[x0,y0,x1,y1],"blushBox":[x0,y0,x1,y1],' +
    '"accStyle":"none|cat_ears_ahoge|ears_only|hat_rigid|glasses|hairpin",' +
    '"accDz":-0.04..0.09,' +
    '"hairBackSway":0.0..1.2,"hairSideSway":0.0..1.2,"bangsSway":0.5..1.2}. ' +
    "restYaw is the portrait's base head yaw (-0.4 facing left, 0 front, +0.4 facing right). " +
    "restRoll is the portrait's base head tilt in radians (-0.25..+0.25). " +
    "accDz is depth relief relative to head center: +0.085 for hairpins on front bangs, +0.055 for glasses, +0.02 for hats, -0.04 for top/back cat ears. " +
    "eyeBox must tightly wrap both open eyes horizontally and vertically with slight margin. " +
    "mouthBox must tightly wrap the mouth. blushBox sits under the eyes across both cheeks.";

  const url = `${API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: mimeForPath(masterPath), data: b64 } },
            { text: prompt },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Vision rig detection error (${res.status}): ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const txt = json.candidates?.[0]?.content?.parts?.[0]?.text || "";
  const match = txt.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`Vision rig detection returned non-JSON: ${txt.slice(0, 200)}`);
  }
  return JSON.parse(match[0]);
}

async function runPool(items, concurrency, worker) {
  let next = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    console.error("Missing GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable.");
    console.error("Example: GEMINI_API_KEY=... bun run decompose -- --name sora --prompt \"...\"");
    process.exit(1);
  }

  const chromaName = chooseChroma(opts.chroma, opts.prompt);
  const chroma = CHROMA_SPECS[chromaName];
  mkdirSync(opts.outDir, { recursive: true });

  const masterOutPath = path.join(opts.outDir, `${opts.name}_master.png`);
  let masterPath = opts.master ? path.resolve(opts.master) : masterOutPath;

  const archetypeDesc = ARCHETYPE_PROMPTS[opts.archetype] || ARCHETYPE_PROMPTS.three_quarter_charm;
  if (opts.master && opts.normalizeMaster) {
    console.log(`[master] Normalizing input portrait (${opts.archetype}) on ${chroma.hex}...`);
    const normPrompt =
      `Convert this anime character into a ${archetypeDesc} ` +
      `Preserve the exact hair, eyes, outfit, accessories, and art style. Background must be 100% ${chroma.desc} with zero shadows or gradients.`;
    const png = await callNanoBananaImage({
      apiKey,
      model: opts.model,
      textPrompt: normPrompt,
      inputImagePath: masterPath,
    });
    writeFileSync(masterOutPath, png);
    masterPath = masterOutPath;
    console.log(`  -> Saved normalized master: ${masterOutPath}`);
  } else if (!existsSync(masterPath)) {
    console.log(`[master] Generating Live2D portrait (${opts.archetype}) via ${opts.model} (chroma=${chromaName} ${chroma.hex})...`);
    const avoidColor = chromaName === "green" ? "GREEN" : chromaName === "magenta" ? "BRIGHT MAGENTA" : "BRIGHT CYAN";
    const masterPrompt =
      `${archetypeDesc} ` +
      `Character: ${opts.prompt}. STRICTLY NO ${avoidColor} background bleed on the character edges. ` +
      `100% ${chroma.desc} background with zero shadows or gradients.`;
    const png = await callNanoBananaImage({ apiKey, model: opts.model, textPrompt: masterPrompt });
    writeFileSync(masterOutPath, png);
    masterPath = masterOutPath;
    console.log(`  -> Saved ${masterOutPath}`);
  } else {
    console.log(`[master] Using existing master portrait: ${masterPath}`);
    if (masterPath !== masterOutPath && !existsSync(masterOutPath)) {
      writeFileSync(masterOutPath, readFileSync(masterPath));
    }
  }

  if (opts.detectRig) {
    console.log(`[rig] Detecting head/eye/mouth/accessory anchors via ${opts.visionModel}...`);
    try {
      const rig = await detectRigWithVision({ apiKey, model: opts.visionModel, masterPath });
      const rigPath = path.join(opts.outDir, `${opts.name}_rig.json`);
      writeFileSync(rigPath, JSON.stringify(rig, null, 2) + "\n");
      console.log(`  -> Saved auto-rig anchors: ${rigPath}`);
    } catch (err) {
      console.warn(`  ! Vision rig detection skipped (${err.message}); baker will auto-estimate from alpha masks.`);
    }
  }

  if (opts.masterOnly) {
    console.log("\nMaster portrait ready! Inspect it and re-run without --master-only to decompose layers.");
    return;
  }

  let layers = buildLayerPrompts(chroma.desc, opts.expressive);
  if (opts.noAccessory) layers = layers.filter((l) => l.id !== "accessory");
  if (opts.noHairBack) layers = layers.filter((l) => l.id !== "hair_back");
  if (opts.only && opts.only.length > 0) {
    const set = new Set(opts.only);
    layers = layers.filter((l) => set.has(l.id));
  }

  console.log(
    `\nDecomposing ${layers.length} layers in parallel (concurrency=${opts.concurrency}, chroma=${chromaName})...`,
  );

  await runPool(layers, opts.concurrency, async (layer, idx) => {
    const outFile = path.join(opts.outDir, `${opts.name}_${layer.id}.png`);
    console.log(`  [${idx + 1}/${layers.length}] Generating "${layer.id}"...`);
    const png = await callNanoBananaImage({
      apiKey,
      model: opts.model,
      textPrompt: layer.prompt,
      inputImagePath: masterPath,
    });
    writeFileSync(outFile, png);
    console.log(`  [${idx + 1}/${layers.length}] Saved ${outFile}`);
  });

  console.log(`\nDone! Next bake & pack into .l2d.pak:`);
  console.log(
    `  python3 tools/bake-live2d-mesh.py --raw-dir "${opts.outDir}" --name "${opts.name}" --out-dir "assets/characters/${opts.name}" --chroma "${chromaName}"`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
