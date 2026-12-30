import path from "node:path";
import { pathToFileURL } from "node:url";

const builtins = new Map([
  ["gemini", new URL("./providers/gemini.mjs", import.meta.url)],
  ["openai", new URL("./providers/openai.mjs", import.meta.url)],
]);
export const DEFAULT_PROVIDER = "gemini";

// Only explicit CLI arguments can select executable code. Specs contain artwork data.
export function providerURL(name, option = "--provider") {
  if (builtins.has(name)) return builtins.get(name);
  if ((path.isAbsolute(name) || name.startsWith("./") || name.startsWith("../")) && name.endsWith(".mjs")) {
    return pathToFileURL(path.resolve(name));
  }
  throw new Error(`Expected ${option} ${[...builtins.keys()].join(", ")} or a local ./adapter.mjs file.`);
}

async function load(url, config) {
  const { default: create } = await import(url.href);
  if (typeof create !== "function") throw new Error(`${url.pathname} must export a default provider factory.`);
  return create(config);
}

// Check every required capability before starting any potentially billable work.
export async function loadProviders(opts, env, { generate, edit }) {
  const { provider, visionProvider, detectRig, model, visionModel, quality } = opts;
  const shared = !visionProvider || visionProvider === provider;
  const images = generate || edit || (detectRig && shared)
    ? await load(providerURL(provider), { env, model, visionModel, quality }) : null;
  const rig = !detectRig ? null : shared ? images
    : await load(providerURL(visionProvider, "--vision-provider"), { env, visionModel });
  if (generate && typeof images?.generate !== "function") {
    throw new Error(`${provider} cannot generate a portrait. Supply an existing --master.`);
  }
  if (edit && typeof images?.edit !== "function") {
    throw new Error(`${provider} must implement edit() for normalization or layer decomposition.`);
  }
  if (detectRig && typeof rig?.vision !== "function") {
    throw new Error("No vision() adapter for --detect-rig. Set --vision-provider or omit --detect-rig.");
  }
  return { images, rig };
}
