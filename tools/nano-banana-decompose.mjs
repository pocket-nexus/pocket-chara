#!/usr/bin/env node
/**
 * Nano Banana 3 (`gemini-nano-banana-3`) Live2D Layered Character Generator & Decomposer.
 *
 * Generates a Live2D-ready anime bust portrait and decomposes it into isolated
 * structural layers (back hair, torso/outfit, head base, front bangs, side locks,
 * ears/accessories, eye expressions) ready for `tools/bake-character.py` -> PocketJS `.pak`.
 *
 * Usage:
 *   GEMINI_API_KEY=... node tools/nano-banana-decompose.mjs \
 *     --name mika \
 *     --prompt "Silver-lavender hair cyber-sailor anime girl with cat-ear headband" \
 *     [--master path/to/existing.png] \
 *     [--model gemini-nano-banana-3]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_MODEL = process.env.NANO_BANANA_MODEL || "gemini-nano-banana-3";
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const LAYER_PROMPTS = [
  {
    id: "hair_back",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the back hair behind the head and shoulders on a pure flat #00FF00 chromakey green background. Completely remove the body, neck, face, front bangs, side locks, and headband, and cleanly inpaint the hidden inner back hair area so it forms one continuous piece at the exact same pixel position and scale.",
  },
  {
    id: "body",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the neck, shoulders, collar, ribbon, and upper torso clothing on a pure flat #00FF00 chromakey green background. Completely remove the head, face, hair, and headband, and smoothly inpaint the top of the neck at the exact same pixel position and scale.",
  },
  {
    id: "head_base",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the clean head silhouette, anime ears, bare forehead, skin face, subtle eyebrows, and nose on a pure flat #00FF00 chromakey green background. Completely remove the front hair bangs, side hair locks, back hair, headband, body, eyes, and mouth (cleanly inpainting smooth skin where eyes, mouth, and bangs sat) at the exact same pixel position and scale.",
  },
  {
    id: "hair_front",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the front forehead bangs/fringe hair strands on a pure flat #00FF00 chromakey green background. Remove everything else (face, eyes, body, back hair, side locks, headband) at the exact same pixel position and scale.",
  },
  {
    id: "hair_left",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the viewer's left-side hanging hair lock framing the left cheek on a pure flat #00FF00 chromakey green background. Remove everything else at the exact same pixel position and scale.",
  },
  {
    id: "hair_right",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the viewer's right-side hanging hair lock framing the right cheek on a pure flat #00FF00 chromakey green background. Remove everything else at the exact same pixel position and scale.",
  },
  {
    id: "accessory",
    prompt:
      "Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the top headwear (cat-ear headband / hair clips) and the playful top ahoge strand on a pure flat #00FF00 chromakey green background. Remove everything else at the exact same pixel position and scale.",
  },
];

function parseArgs(argv) {
  const opts = {
    name: "mika",
    prompt:
      "Cheerful original anime girl companion, pearl-silver hair with lavender shadows, sapphire-violet eyes, midnight-navy and white cyber-sailor collar with coral-pink ribbon tie, cat-ear headband",
    master: null,
    model: DEFAULT_MODEL,
    outDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--name") opts.name = argv[++i];
    else if (a === "--prompt") opts.prompt = argv[++i];
    else if (a === "--master") opts.master = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
  }
  if (!opts.outDir) {
    opts.outDir = path.resolve("assets/raw", opts.name);
  }
  return opts;
}

async function callNanoBanana({ apiKey, model, textPrompt, inputImagePath }) {
  const parts = [];
  if (inputImagePath) {
    const b64 = readFileSync(inputImagePath).toString("base64");
    parts.push({
      inlineData: {
        mimeType: "image/png",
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    console.error("Missing GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable.");
    console.error("Example: GEMINI_API_KEY=... bun run decompose -- --name mika");
    process.exit(1);
  }

  mkdirSync(opts.outDir, { recursive: true });
  const masterPath = opts.master
    ? path.resolve(opts.master)
    : path.join(opts.outDir, `${opts.name}_master.png`);

  if (!existsSync(masterPath)) {
    console.log(`[1/${LAYER_PROMPTS.length + 1}] Generating master Live2D portrait via ${opts.model}...`);
    const masterPrompt =
      `Live2D-ready anime character bust-up portrait, symmetrical front-facing neutral pose, centered in 1:1 square frame with clean margins. ` +
      `Character: ${opts.prompt}. STRICTLY NO GREEN colors on the character. ` +
      `100% pure flat solid #00FF00 chromakey green background with zero shadows or gradients.`;
    const png = await callNanoBanana({ apiKey, model: opts.model, textPrompt: masterPrompt });
    writeFileSync(masterPath, png);
    console.log(`  -> Saved ${masterPath}`);
  } else {
    console.log(`Using existing master portrait: ${masterPath}`);
  }

  for (let i = 0; i < LAYER_PROMPTS.length; i++) {
    const layer = LAYER_PROMPTS[i];
    const outFile = path.join(opts.outDir, `${opts.name}_${layer.id}.png`);
    console.log(`[${i + 2}/${LAYER_PROMPTS.length + 1}] Decomposing layer "${layer.id}" via ${opts.model}...`);
    const png = await callNanoBanana({
      apiKey,
      model: opts.model,
      textPrompt: layer.prompt,
      inputImagePath: masterPath,
    });
    writeFileSync(outFile, png);
    console.log(`  -> Saved ${outFile}`);
  }

  console.log(`\nDone! Next run:\n  python3 tools/bake-character.py --raw-dir ${opts.outDir} --name ${opts.name}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
