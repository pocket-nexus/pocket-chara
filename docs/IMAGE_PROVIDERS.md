# Image providers

The [decomposition CLI](../tools/decompose.mjs) owns the portrait, prompts, layer IDs, concurrency and file layout. An adapter handles API credentials, requests and responses. The [baker](../tools/bake-live2d-mesh.py) accepts the same raw layers from any adapter.

## Edit, resume or switch models

The commands below use an existing portrait. The first requests one layer from Gemini. The second sends the remaining 11 edits to OpenAI. The last replaces just the closed eyes at a different quality. Check the output before spending more on retries.

```sh
bun run decompose -- --provider gemini --name trial --chroma green \
  --master assets/raw/pocketjs/pocketjs_master.jpg --only eyes_no_iris \
  --out dist/trial/raw --usage-log dist/trial/usage.jsonl

bun run decompose -- --provider openai --quality medium --name trial --chroma green \
  --skip-existing --out dist/trial/raw --usage-log dist/trial/usage.jsonl

bun run decompose -- --provider openai --quality high --name trial --chroma green \
  --only eyes_closed --out dist/trial/raw --usage-log dist/trial/usage.jsonl
```

- Add `--print-prompts` to see the planned image prompts without loading an adapter, using credentials, writing files or making requests. You can edit the same master manually and save `<name>_<id>.png` for each layer.
- With no portrait, the first run also generates a master. `--master-only` lets a text-to-image model do just this step. `--master <path> --normalize-master` requests a separate edit before layering.
- Reuse the same name, output directory, original master and chroma color. Use a new name or directory for different artwork. The CLI preserves an existing master and rejects a conflicting reference. `--skip-existing` checks for local files, not visual quality or changes to your prompts. Use `--only` separately for deliberate replacements. A regular run edits every enabled layer again.
- To select another vision model for rig detection, add `--detect-rig --vision-provider openai --vision-model gpt-5-mini`. Both providers must have credentials if both are used. Omit `--detect-rig` to use a local rig or the baker's estimate.

## Built-in adapters

CLI flags `--model` and `--vision-model` override the environment. The image provider defaults to `gemini`. The old `tools/nano-banana-decompose.mjs` command calls the same CLI.

| Adapter | API key | Image model override | Vision model override |
| --- | --- | --- | --- |
| [Gemini](../tools/decompose/providers/gemini.mjs) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `GEMINI_IMAGE_MODEL` or legacy `NANO_BANANA_MODEL` | `GEMINI_VISION_MODEL` |
| [OpenAI](../tools/decompose/providers/openai.mjs) | `OPENAI_API_KEY` | `OPENAI_IMAGE_MODEL` | `OPENAI_VISION_MODEL` |

For GPT Image 2.6, `--quality` accepts `low`, `medium`, `high`, `xhigh`, `max` or `auto`. Omitting the flag leaves quality to the model. OpenAI requests an opaque 1024×1024 PNG. Gemini uses the image model's default resolution and format. The default Gemini vision model is `gemini-3.5-flash-lite`, the [replacement for the old 2.5 Flash alias](https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models).

## Add a model without modifying the project

Pass `--provider ./my-editor.mjs` or an absolute `.mjs` path. The CLI runs the module as local code with access to your environment, so load only trusted files. A character spec cannot select executable code. No SDK dependency or registration is required.

Export a default factory that takes `{ env, model, visionModel, quality }` and returns an object. The factory and its methods can be asynchronous. Return `model` and `visionModel` strings to identify the resolved models in logs. Implement the capabilities you need.

| Method | Called for | Return value |
| --- | --- | --- |
| `generate({ id, prompt })` | A new master from text | `{ bytes, usage? }` |
| `edit({ id, prompt, image })` | Normalization or a layer of an existing master | `{ bytes, usage? }` |
| `vision({ id, prompt, image })` | Optional rig detection | `{ text, usage? }` with JSON text |

`id` is `master`, a layer name such as `hair_front`, or `rig`. The immutable `image` contains a `mimeType` and raw base64 string `data`. Every layer receives the same master. `bytes` is a Buffer or Uint8Array containing one complete square PNG, JPEG or WebP. Keep the full canvas, original registration and requested chroma background. If a previous extension would take precedence in the baker, the CLI retains that file with a `.previous` suffix. Only include non-sensitive, JSON-serializable usage counters in `usage`.

For example, this edit-only adapter assumes a local HTTP server that accepts the JSON shown below and responds with image bytes. Adjust the request and response to match your server.

```js
// my-editor.mjs
export default function createEditor({ model, quality }) {
  return {
    model,
    async edit({ id, prompt, image }) {
      const response = await fetch("http://127.0.0.1:8188/edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, quality, id, prompt, image }),
      });
      if (!response.ok) throw new Error(`Editor returned ${response.status}`);
      return { bytes: new Uint8Array(await response.arrayBuffer()) };
    },
  };
}
```

```sh
bun run decompose -- --provider ./my-editor.mjs --model local-editor --name local-trial \
  --master assets/raw/pocketjs/pocketjs_master.jpg --chroma green \
  --only eyes_no_iris --out dist/local-trial/raw --concurrency 1
```

The CLI checks the required capabilities before starting requests. When a layer fails, it lets work already in flight finish and stops scheduling new edits. Inspect completed layers before resuming.

## PocketJS cost example

The [PocketJS comparison](pocketjs-gpt-image.png) used a built-in image tool and the original rig. It required 12 edits plus one retry each for `body`, `eyes_closed` and `expr_shock`. These are hypothetical standard API costs in USD at 1024×1024, checked on 2026-12-31 in Singapore. The actual built-in model version and billable usage were unavailable.

| Model and quality | Output per image | Est. per edit incl. inputs | 12 edits | 15 edits |
| --- | ---: | ---: | ---: | ---: |
| GPT Image 2.6 low | $0.02472 | $0.03372 | $0.40 | $0.51 |
| GPT Image 2.6 medium | $0.04347 | $0.05247 | $0.63 | $0.79 |
| GPT Image 2.6 high | $0.05268 | $0.06168 | $0.74 | $0.93 |
| GPT Image 2.6 xhigh | $0.09366 | $0.10266 | $1.23 | $1.54 |
| GPT Image 2.6 max | $0.21072 | $0.21972 | $2.64 | $3.30 |
| Nano Banana 3 | $0.03360 | $0.03540 | $0.42 | $0.53 |

For budgeting, assume 1,000 uncached image input tokens and 200 prompt tokens per edit on both services. The 15 English prompts averaged about 797 characters. Actual image token counts vary. Neither the original character design nor rig detection is included. StopWatch and Tab5 reuse the same layers.

- [OpenAI's output calculator](https://developers.openai.com/api/docs/guides/image-generation#calculating-costs) gives the output token counts by quality. [Standard pricing](https://developers.openai.com/api/docs/pricing#image-generation) adds $8 per million input image tokens and $5 per million text tokens. For 15 edits, each extra 1,000 image input tokens per edit adds $0.12.
- [Google's standard pricing](https://aistudio.google.com/docs/pricing#gemini-nano-banana-3) adds $1.50 per million input tokens. Extra text and thinking tokens, if returned, cost $7.50 per million and are excluded from the example.

`--usage-log <file.jsonl>` appends a record per successful adapter response. Each row includes the character, operation, ID, provider, model, requested quality when set, and provider-reported usage or `null`. Check [OpenAI image input usage](https://developers.openai.com/api/docs/guides/images-vision#gpt-image-model-inputs) under `usage.input_tokens_details.image_tokens`. For Gemini inspect `usage.promptTokensDetails`, `usage.candidatesTokensDetails` and `usage.thoughtsTokenCount` when reported. Vision calls have a separate row. Failed requests may be absent. Use the provider's bill to reconcile charges.
