import { postJSON } from "./http.mjs";

export default function createProvider({ env, model, visionModel, quality }) {
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY (or GOOGLE_API_KEY) for --provider gemini.");
  if (quality) throw new Error("Gemini does not support --quality. Omit it to use the model defaults.");
  model ??= env.GEMINI_IMAGE_MODEL || env.NANO_BANANA_MODEL || "gemini-nano-banana-3";
  visionModel ??= env.GEMINI_VISION_MODEL || "gemini-3.5-flash-lite";

  function request(modelId, { prompt, image }, generationConfig) {
    const parts = image ? [{ inlineData: image }, { text: prompt }] : [{ text: prompt }];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    return postJSON(url, { "x-goog-api-key": apiKey }, {
      contents: [{ role: "user", parts }], generationConfig,
    }, apiKey);
  }

  async function render(task) {
    const json = await request(model, task, {
      responseModalities: ["IMAGE", "TEXT"],
      imageConfig: task.id === "atlas" ? { aspectRatio: "4:3", imageSize: "2K" } : undefined,
    });
    for (const candidate of json.candidates || []) {
      for (const part of candidate.content?.parts || []) {
        const data = part.inlineData?.data || part.inline_data?.data;
        if (data && !part.thought) return { bytes: Buffer.from(data, "base64"), usage: json.usageMetadata };
      }
    }
    throw new Error("Gemini returned no image payload.");
  }

  async function vision(task) {
    const json = await request(visionModel, task, { responseMimeType: "application/json" });
    const part = json.candidates?.[0]?.content?.parts?.find((p) => p.text && !p.thought);
    return { text: part?.text, usage: json.usageMetadata };
  }

  return { model, generate: render, edit: render, visionModel, vision };
}
