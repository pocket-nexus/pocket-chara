#!/usr/bin/env node
/** Generate or normalize an anime portrait and decompose it for the Live2D baker. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseOptions } from "node:util";
import { buildAtlas, checkAtlasDestination, decomposeAtlas } from "./decompose/atlas.mjs";
import { masterPlan, missingLayers, readImage, saveImage } from "./decompose/images.mjs";
import { buildPrompts, chooseChroma, CHROMA_SPECS, RIG_PROMPT } from "./decompose/prompts.mjs";
import { DEFAULT_PROVIDER, loadProviders, providerURL } from "./decompose/provider.mjs";

const HELP = `Usage: bun run decompose -- --name <slug> [options]

  --provider <name|./adapter.mjs>   gemini (default), openai or a trusted local module
  --model <model>                   Image model override
  --quality <value>                 Provider-specific rendering quality
  --master <file>                   Reuse one portrait for every layer
  --prompt <text> | --spec <file>   Character description or JSON spec
  --archetype <name>                Portrait composition
  --normalize-master                Edit the supplied portrait before decomposition
  --master-only                     Stop after preparing the portrait
  --atlas                           Edit a 4×3 grid once, then cut 12 layers locally
  --from-atlas <file>               Cut an existing grid offline with the same master
  --only <ids>                      Comma-separated layer IDs to re-roll
  --skip-existing                   Resume using the same master, editing only missing layers
  --no-hair-back | --no-accessory   Omit optional pieces
  --no-expressive                   Skip eyebrows, shocked and smug swaps
  --chroma <color>                  auto, green, magenta or cyan
  --detect-rig                      Ask a vision model for rig anchors
  --vision-provider <name|path>     Separate provider for --detect-rig
  --vision-model <model>            Vision model override
  --out <dir>                       Raw output directory (default assets/raw/<slug>)
  --concurrency <count>             Maximum simultaneous edits (default 4)
  --print-prompts                   Export prompts offline without loading adapters
  --usage-log <file.jsonl>          Append usage per response, including re-rolls`;

function parseArgs(argv) {
  // Reject typos before a misspelled --only or --master starts a full paid run.
  const string = { type: "string" };
  const flag = { type: "boolean" };
  const { values } = parseOptions({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      provider: string, "vision-provider": string, "usage-log": string, quality: string,
      model: string, "vision-model": string, spec: string, name: string,
      prompt: string, archetype: string, chroma: string, master: string, only: string,
      out: string, concurrency: string, "normalize-master": flag, "master-only": flag,
      "print-prompts": flag, "skip-existing": flag, "detect-rig": flag, "no-accessory": flag, "no-hair-back": flag,
      expressive: flag, "no-expressive": flag, atlas: flag, "from-atlas": string,
    },
  });
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string" && !value.trim()) throw new Error(`Expected a value for --${key}.`);
  }
  const spec = values.spec ? JSON.parse(readFileSync(values.spec, "utf8")) : {};
  const name = (values.name ?? spec.name ?? "mika").trim().toLowerCase();
  const provider = values.provider ?? DEFAULT_PROVIDER;
  const chroma = values.chroma ?? spec.chroma ?? "auto";
  const concurrency = Number(values.concurrency ?? 4);
  providerURL(provider);
  if (values["vision-provider"]) {
    providerURL(values["vision-provider"], "--vision-provider");
    if (!values["detect-rig"]) throw new Error("--vision-provider requires --detect-rig.");
  }
  if (values["usage-log"] && !values["usage-log"].endsWith(".jsonl")) {
    throw new Error("--usage-log must end with .jsonl.");
  }
  if (!name || path.basename(name) !== name || name === "." || name === "..") throw new Error("Invalid --name.");
  if (chroma !== "auto" && !Object.hasOwn(CHROMA_SPECS, chroma)) throw new Error("Invalid --chroma.");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("Expected a positive integer for --concurrency.");
  if (values["normalize-master"] && !values.master) throw new Error("--normalize-master requires --master.");
  if (values["master-only"] && values.only) throw new Error("Cannot combine --master-only and --only.");
  if (values["skip-existing"] && (values.only || values["normalize-master"])) {
    throw new Error("Use --skip-existing separately from --only and --normalize-master.");
  }
  const atlas = values.atlas || Boolean(values["from-atlas"]);
  const expressive = values["no-expressive"] ? false : values.expressive ?? spec.expressive ?? true;
  if (atlas) {
    const conflict = ["only", "skip-existing", "normalize-master", "master-only", "no-accessory",
      "no-hair-back", "no-expressive", "detect-rig"].find((key) => values[key]);
    if (conflict) throw new Error(`Atlas mode cannot be combined with --${conflict}.`);
    if (!expressive) throw new Error("Atlas mode requires --expressive for all 12 layers.");
  }
  return {
    name, provider, chroma, concurrency,
    prompt: values.prompt ?? spec.prompt ??
      "Cheerful original anime girl companion, pearl-silver hair with lavender shadows, sapphire-violet eyes, midnight-navy and white cyber-sailor collar with coral-pink ribbon tie, cat-ear headband",
    archetype: values.archetype ?? spec.archetype ?? "three_quarter_charm",
    expressive, atlas, fromAtlas: values["from-atlas"],
    master: values.master,
    normalizeMaster: values["normalize-master"],
    masterOnly: values["master-only"],
    printPrompts: values["print-prompts"],
    skipExisting: values["skip-existing"],
    only: values.only?.split(",").map((s) => s.trim()).filter(Boolean),
    noAccessory: values["no-accessory"],
    noHairBack: values["no-hair-back"],
    detectRig: values["detect-rig"],
    quality: values.quality,
    usageLog: values["usage-log"],
    visionProvider: values["vision-provider"],
    model: values.model,
    visionModel: values["vision-model"],
    outDir: values.out ?? path.resolve("assets/raw", name),
  };
}

async function runPool(items, concurrency, worker) {
  let next = 0;
  let failure;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure && next < items.length) {
      const idx = next++;
      try {
        await worker(items[idx], idx);
      } catch (error) {
        // Finish in-flight edits, but do not queue any more billable work.
        failure ??= error;
      }
    }
  });
  await Promise.all(runners);
  if (failure) throw failure;
}

function usageLogger(opts) {
  if (!opts.usageLog || opts.fromAtlas) return () => {};
  mkdirSync(path.dirname(opts.usageLog), { recursive: true });
  appendFileSync(opts.usageLog, ""); // Check writability before starting billed requests.
  return (operation, id, model, usage) => {
    const isVision = operation === "vision";
    const record = {
      character: opts.name, id, operation, model,
      provider: isVision ? opts.visionProvider ?? opts.provider : opts.provider,
      quality: isVision ? undefined : opts.quality,
      usage: usage ?? null,
    };
    appendFileSync(opts.usageLog, JSON.stringify(record) + "\n");
  };
}

function parseRig(text) {
  const match = text?.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("Vision model returned no JSON object.");
  return JSON.parse(match[0]);
}

export async function decompose(argv, env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }
  const opts = parseArgs(argv);
  const plan = masterPlan(opts);
  const chroma = chooseChroma(opts.chroma, opts.prompt);
  const atlas = opts.atlas ? buildAtlas(chroma) : null;
  if (atlas && !opts.printPrompts && plan.action !== "reuse") {
    throw new Error("Atlas mode needs an existing --master or cached portrait.");
  }
  const prompts = atlas ? { master: null, layers: [] } : buildPrompts(opts, chroma);
  const master = plan.action === "reuse" ? null : prompts.master;
  const layers = opts.skipExisting ? missingLayers(opts, plan, prompts.layers) : prompts.layers;
  if (opts.printPrompts) {
    const edits = atlas ? { atlas } : { layers };
    console.log(JSON.stringify({ name: opts.name, chroma, master, ...edits }, null, 2));
    return;
  }

  if (atlas) checkAtlasDestination(opts, atlas);
  const { images, rig } = await loadProviders(opts, env, {
    generate: plan.action === "generate",
    edit: plan.action === "edit" || layers.length > 0 || (opts.atlas && !opts.fromAtlas),
  });
  const model = images?.model ?? opts.model ?? opts.provider;
  const logUsage = usageLogger(opts);
  mkdirSync(opts.outDir, { recursive: true });

  async function render(operation, id, prompt, image, size) {
    const result = await images[operation]({ id, prompt, image, size });
    logUsage(operation, id, model, result.usage);
    return saveImage(path.join(opts.outDir, `${opts.name}_${id}`), result.bytes);
  }

  let portrait;
  if (plan.action === "reuse") {
    console.log(`[master] Using existing portrait: ${plan.source}`);
    portrait = readImage(plan.source);
    if (plan.copy) saveImage(plan.stem, readFileSync(plan.source));
  } else {
    console.log(`[master] ${plan.action} via ${model} on ${CHROMA_SPECS[chroma].hex}...`);
    const source = plan.source ? readImage(plan.source) : undefined;
    const file = await render(plan.action, "master", master, source);
    portrait = readImage(file);
    console.log(`  -> Saved ${file}`);
  }

  if (rig) {
    const visionModel = rig.visionModel ?? opts.visionModel ?? opts.visionProvider ?? opts.provider;
    console.log(`[rig] Detecting anchors via ${visionModel}...`);
    try {
      const result = await rig.vision({ id: "rig", prompt: RIG_PROMPT, image: portrait });
      logUsage("vision", "rig", visionModel, result.usage);
      const rigPath = path.join(opts.outDir, `${opts.name}_rig.json`);
      writeFileSync(rigPath, JSON.stringify(parseRig(result.text), null, 2) + "\n");
      console.log(`  -> Saved ${rigPath}`);
    } catch (err) {
      console.warn(`  ! Vision rig detection skipped (${err.message}). The baker can use local anchors or estimate them.`);
    }
  }

  if (opts.masterOnly) {
    console.log("Inspect the portrait and re-run without --master-only to decompose layers.");
    return;
  }

  if (atlas) {
    await decomposeAtlas(opts, plan, atlas, env, render);
  } else if (layers.length === 0) {
    console.log("All requested layers are present. No image requests needed.");
  } else {
    const count = layers.length === 1 ? "1 layer" : `${layers.length} layers`;
    console.log(`Decomposing ${count} via ${model} (concurrency=${opts.concurrency}, chroma=${chroma})...`);
    await runPool(layers, opts.concurrency, async ({ id, prompt }, idx) => {
      const file = await render("edit", id, prompt, portrait);
      console.log(`  [${idx + 1}/${layers.length}] Saved ${file}`);
    });
  }
  console.log(
    `Next run: python3 tools/bake-live2d-mesh.py --raw-dir "${opts.outDir}" --name "${opts.name}" --out-dir "assets/characters/${opts.name}" --chroma "${chroma}"`,
  );
}

export function runCLI() {
  decompose(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCLI();
