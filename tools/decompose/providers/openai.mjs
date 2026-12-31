import { postJSON } from "./http.mjs";

function dataURL({ mimeType, data }) {
  return `data:${mimeType};base64,${data}`;
}

export default function createProvider({ env, model, visionModel, quality }) {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY for --provider openai.");
  model ??= env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-sunburst";
  visionModel ??= env.OPENAI_VISION_MODEL || "gpt-5-mini";
  if (quality && !["auto", "low", "medium", "high", "xhigh", "max"].includes(quality)) {
    throw new Error("Invalid OpenAI --quality. Use auto, low, medium, high, xhigh or max.");
  }

  const post = (endpoint, body) => postJSON(`https://api.openai.com/v1/${endpoint}`,
    { Authorization: `Bearer ${apiKey}` }, body, apiKey);

  async function render({ prompt, image, size = "1024x1024" }) {
    const body = { model, prompt, quality, size, output_format: "png", background: "opaque" };
    const json = image
      ? await post("images/edits", { ...body, images: [{ image_url: dataURL(image) }], store: false })
      : await post("images/generations", body);
    const data = json.data?.[0]?.b64_json;
    if (!data) throw new Error("GPT Image returned no image payload (data[0].b64_json).");
    return { bytes: Buffer.from(data, "base64"), usage: json.usage };
  }

  async function vision({ prompt, image }) {
    const json = await post("responses", {
      model: visionModel,
      store: false,
      input: [{
        role: "user",
        content: [
          { type: "input_text", text: prompt },
          { type: "input_image", image_url: dataURL(image), detail: "high" },
        ],
      }],
      text: { format: { type: "json_object" } },
    });
    const part = json.output?.flatMap((item) => item.content ?? []).find((p) => p.type === "output_text");
    return { text: part?.text, usage: json.usage };
  }

  return { model, generate: render, edit: render, visionModel, vision };
}
