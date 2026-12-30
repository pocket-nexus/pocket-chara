import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decompose } from "../tools/decompose.mjs";
import { decompose as legacyDecompose } from "../tools/nano-banana-decompose.mjs";

const png = readFileSync("assets/characters/pocketjs/images/particle_star.png");
const b64 = png.toString("base64");
const openai = { OPENAI_API_KEY: "test-openai" };
const imageResponse = { data: [{ b64_json: b64 }] };
let dir, calls, fetchMock;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pocket-decompose-"));
  calls = [];
  fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return Response.json(imageResponse);
  });
});

afterEach(() => {
  fetchMock.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

function run(args, env = openai) {
  return decompose(["--name", "trial", "--out", dir, ...args], env);
}

function file(name) {
  return path.join(dir, `trial_${name}`);
}

test("OpenAI generates a square chroma master and edits that same PNG for each selected layer", async () => {
  await run(["--provider", "openai", "--prompt", "mint hair", "--only", "body,eyes_no_iris"]);
  expect(calls.map((c) => c.url)).toEqual([
    "https://api.openai.com/v1/images/generations",
    "https://api.openai.com/v1/images/edits",
    "https://api.openai.com/v1/images/edits",
  ]);
  for (const { headers, body } of calls) {
    expect(headers.Authorization).toBe("Bearer test-openai");
    expect(body.model).toBe("gpt-image-2.6-sunburst");
    expect(body.size).toBe("1024x1024");
    expect(body.output_format).toBe("png");
    expect(body.background).toBe("opaque");
    expect(body.prompt).toContain("#FF00FF");
  }
  expect(calls[0].body.images).toBeUndefined();
  for (const { body } of calls.slice(1)) {
    expect(body.images).toEqual([{ image_url: `data:image/png;base64,${b64}` }]);
    expect(body.store).toBe(false);
  }
  for (const layer of ["master", "body", "eyes_no_iris"]) {
    expect(readFileSync(file(`${layer}.png`))).toEqual(png);
  }
});

test("OpenAI normalizes a JPEG and detects the rig from the normalized master without Gemini", async () => {
  const master = "assets/raw/pocketjs/pocketjs_master.jpg";
  const rig = JSON.parse(readFileSync("assets/raw/pocketjs/pocketjs_rig.json", "utf8"));
  fetchMock.mockImplementation(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.endsWith("/responses")) {
      return Response.json({ output: [
        { type: "reasoning" },
        { type: "message", content: [{ type: "output_text", text: JSON.stringify(rig) }] },
      ] });
    }
    return Response.json(imageResponse);
  });
  await run(["--provider=openai", "--master", master, "--normalize-master", "--master-only",
    "--detect-rig", "--model", "custom-image", "--vision-model", "custom-vision"]);
  expect(calls).toHaveLength(2);
  expect(calls[0].url).toEndWith("/images/edits");
  expect(calls[0].body.model).toBe("custom-image");
  expect(calls[0].body.images[0].image_url).toStartWith("data:image/jpeg;base64,");
  expect(calls[1].url).toBe("https://api.openai.com/v1/responses");
  expect(calls[1].body.model).toBe("custom-vision");
  expect(calls[1].body.input[0].content[1].image_url).toBe(`data:image/png;base64,${b64}`);
  expect(JSON.parse(readFileSync(file("rig.json"), "utf8"))).toEqual(rig);
});

test("re-rolls reuse the local JPEG master with the correct MIME type", async () => {
  await run(["--provider", "openai", "--master", "assets/raw/pocketjs/pocketjs_master.jpg", "--master-only"]);
  expect(calls).toHaveLength(0);
  await run(["--provider", "openai", "--only", "eyebrows"], { ...openai, OPENAI_IMAGE_MODEL: "override" });
  expect(calls).toHaveLength(1);
  expect(calls[0].body.model).toBe("override");
  expect(calls[0].body.images[0].image_url).toStartWith("data:image/jpeg;base64,");
  expect(readFileSync(file("eyebrows.png"))).toEqual(png);
});

test("the default provider still uses Gemini, including the GOOGLE_API_KEY alias", async () => {
  fetchMock.mockResolvedValue(Response.json({
    candidates: [{ content: { parts: [{ inlineData: { data: b64 } }] } }],
  }));
  await run(["--master-only"], { GOOGLE_API_KEY: "test-google", ...openai });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent",
  );
  expect(fetchMock.mock.calls[0][1].headers["x-goog-api-key"]).toBe("test-google");
  expect(readFileSync(file("master.png"))).toEqual(png);
});

test("wrong provider, missing credentials or missing explicit master fail before making paid requests", async () => {
  await expect(run(["--provider", "other"])).rejects.toThrow("--provider");
  await expect(run(["--provider", "openai"], { GEMINI_API_KEY: "unused" })).rejects.toThrow("OPENAI_API_KEY");
  await expect(run([], openai)).rejects.toThrow("GEMINI_API_KEY");
  await expect(run(["--provider", "openai", "--master", file("missing.png")])).rejects.toThrow("not found");
  await expect(run(["--provider", "openai", "--only", "body,typo"])).rejects.toThrow("typo");
  await expect(run(["--provider", "openai", "--only", ""])).rejects.toThrow("--only");
  expect(calls).toHaveLength(0);
});

test("a layer re-roll accepts --only= and fails closed on typos or a different local master", async () => {
  writeFileSync(file("master.png"), png);
  await expect(run(["--provider=openai", "--onyl=body"])).rejects.toThrow("onyl");
  await expect(run(["--provider=openai", "--only"])).rejects.toThrow("only");
  await expect(run(["--provider=openai", "--normalize-master"])).rejects.toThrow("--master");
  await expect(run(["--provider=openai", "--master", "assets/raw/pocketjs/pocketjs_master.jpg"]))
    .rejects.toThrow("Different master");
  expect(calls).toHaveLength(0);
  await run(["--provider=openai", "--only=body", "--spec", "assets/raw/pocketjs/chara.spec.json"]);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toEndWith("/images/edits");
  expect(readFileSync(file("body.png"))).toEqual(png);
});

test("offline prompt export respects the spec, uses all 12 layers and does not create artwork", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await decompose(["--provider", "openai", "--spec", "assets/raw/pocketjs/chara.spec.json",
      "--out", dir, "--print-prompts"], {});
    const prompts = JSON.parse(log.mock.calls[0][0]);
    expect(prompts.name).toBe("pocketjs");
    expect(prompts.chroma).toBe("green");
    expect(prompts.master).toContain("PocketJS");
    expect(prompts.layers).toHaveLength(12);
    expect(new Set(prompts.layers.map((l) => l.id)).size).toBe(12);
    expect(calls).toHaveLength(0);
    expect(readdirSync(dir)).toEqual([]);
    await run(["--provider", "openai", "--spec", "assets/raw/pocketjs/chara.spec.json", "--only", "body"]);
    expect(calls[0].body.prompt).toBe(prompts.master);
    expect(calls[1].body.prompt).toBe(prompts.layers.find((l) => l.id === "body").prompt);
  } finally {
    log.mockRestore();
  }
});

test("rig detection failure still allows a layer edit, without falling back to another service", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(file("master.png"), png);
    fetchMock.mockResolvedValueOnce(Response.json({ output: [] }));
    await run(["--provider", "openai", "--only", "eyes_closed", "--detect-rig"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(existsSync(file("rig.json"))).toBe(false);
    expect(calls.map((c) => c.url)).toEqual(["https://api.openai.com/v1/images/edits"]);
    expect(readFileSync(file("eyes_closed.png"))).toEqual(png);
  } finally {
    warn.mockRestore();
  }
});

test("failed image requests preserve existing artwork and stop queuing new layers", async () => {
  writeFileSync(file("master.png"), png);
  writeFileSync(file("body.png"), png);
  const args = ["--provider", "openai", "--only", "body,head_base", "--concurrency", "1"];
  fetchMock.mockResolvedValueOnce(Response.json({ error: { message: "quota exceeded" } }, { status: 429 }));
  await expect(run(args)).rejects.toThrow("429");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockResolvedValueOnce(Response.json({ data: [] }));
  await expect(run(args)).rejects.toThrow("no image");
  fetchMock.mockResolvedValueOnce(Response.json({ data: [{ b64_json: "dGVzdA==" }] }));
  await expect(run(args)).rejects.toThrow("invalid PNG");
  expect(readFileSync(file("body.png"))).toEqual(png);
  expect(existsSync(file("head_base.png"))).toBe(false);
});

test("offline plans are identical across adapters and never execute plugin code", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const adapter = file("provider.mjs");
  writeFileSync(adapter, 'throw new Error("Must not import");');
  try {
    for (const provider of ["openai", "gemini", adapter]) {
      await run(["--provider", provider, "--print-prompts", "--no-accessory", "--no-expressive"], {});
    }
    expect(log.mock.calls[0][0]).toBe(log.mock.calls[1][0]);
    expect(log.mock.calls[0][0]).toBe(log.mock.calls[2][0]);
    expect(JSON.parse(log.mock.calls[0][0]).layers).toHaveLength(8);
    expect(legacyDecompose).toBe(decompose);
    expect(calls).toHaveLength(0);
  } finally {
    log.mockRestore();
  }
});

test("a local adapter can generate and re-edit the same portrait with no cloud key", async () => {
  const adapter = file("local.mjs");
  writeFileSync(adapter, `
    export default ({ model, quality }) => ({
      model,
      generate({ id, image }) {
        if (id !== 'master' || image) throw new Error('Unexpected generation input');
        return { bytes: Buffer.from('${b64}', 'base64') };
      },
      edit({ id, prompt, image }) {
        if (image.mimeType !== 'image/png' || image.data !== '${b64}' || !prompt.includes('#00FFFF')) {
          throw new Error('Unexpected edit input');
        }
        return { bytes: Buffer.from(image.data, 'base64'), usage: { steps: Number(quality) } };
      },
    });
  `);
  const usage = file("usage.jsonl");
  const args = ["--provider", adapter, "--model", "local", "--quality", "18", "--chroma", "cyan",
    "--usage-log", usage];
  await run([...args, "--only", "head_base,body"], {});
  await run([...args, "--only", "body"], {});
  const rows = readFileSync(usage, "utf8").trim().split("\n").map((s) => JSON.parse(s));
  expect(rows.map((r) => r.operation)).toEqual(["generate", "edit", "edit", "edit"]);
  expect(rows.map((r) => r.id).sort()).toEqual(["body", "body", "head_base", "master"]);
  expect(rows[3]).toMatchObject({ model: "local", quality: "18", usage: { steps: 18 } });
  expect(readFileSync(file("head_base.png"))).toEqual(png);
  expect(calls).toHaveLength(0);
});

test("preflight rejects missing capabilities before generating artwork or calling a service", async () => {
  const adapter = file("edit-only.mjs");
  writeFileSync(adapter, "export default () => ({ edit() { throw new Error('Unexpected call'); } });");
  await expect(run(["--provider", adapter], {})).rejects.toThrow("--master");
  await expect(run(["--provider", "openai", "--detect-rig", "--vision-provider", adapter]))
    .rejects.toThrow("vision()");
  await expect(run(["--provider", "https://example.org/adapter.mjs"])).rejects.toThrow("--provider");
  await expect(run(["--provider", "openai", "--quality", "typo"])).rejects.toThrow("--quality");
  await expect(run(["--provider", "openai", "--usage-log", file("master.png")])).rejects.toThrow(".jsonl");
  expect(existsSync(file("master.png"))).toBe(false);
  expect(calls).toHaveLength(0);
});

test("independent vision and image providers log usage without saving secrets or portraits", async () => {
  const usage = file("usage.jsonl");
  writeFileSync(file("master.png"), png);
  const metadata = { promptTokenCount: 1313, candidatesTokenCount: 240 };
  const tokens = { input_tokens_details: { text_tokens: 197, image_tokens: 989 }, output_tokens: 1449 };
  fetchMock.mockImplementation(async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (url.includes("googleapis")) {
      return Response.json({
        candidates: [{ content: { parts: [{ text: '{"headCx":0.5}' }] } }], usageMetadata: metadata,
      });
    }
    return Response.json({ ...imageResponse, usage: tokens });
  });
  await run(["--provider", "openai", "--vision-provider", "gemini", "--detect-rig",
    "--only", "expr_shock", "--usage-log", usage, "--quality", "medium", "--vision-model", "anchors"],
    { ...openai, GEMINI_API_KEY: "test-gemini" });
  expect(calls[0].url).toEndWith("/anchors:generateContent");
  expect(calls[0].headers["x-goog-api-key"]).toBe("test-gemini");
  expect(calls[0].body.contents[0].parts[0].inlineData.data).toBe(b64);
  expect(calls[1].headers.Authorization).toBe("Bearer test-openai");
  expect(calls[1].body.quality).toBe("medium");
  const jsonl = readFileSync(usage, "utf8");
  expect(jsonl).not.toContain(b64);
  expect(jsonl).not.toContain("test-openai");
  expect(jsonl).not.toContain("test-gemini");
  expect(jsonl).not.toContain(calls[1].body.prompt);
  const [vision, layer] = jsonl.trim().split("\n").map((s) => JSON.parse(s));
  expect(vision).toMatchObject({ provider: "gemini", model: "anchors", id: "rig", usage: metadata });
  expect(layer).toMatchObject({ provider: "openai", quality: "medium", id: "expr_shock", usage: tokens });
});

test("JPEG edits from Gemini remain visible to the baker after a PNG re-roll", async () => {
  const jpeg = readFileSync("assets/raw/pocketjs/pocketjs_master.jpg");
  writeFileSync(file("master.png"), jpeg); // Legacy extension mismatch.
  writeFileSync(file("body.png"), png);
  fetchMock.mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [
    { thought: true, inlineData: { data: b64 } }, { inline_data: { data: jpeg.toString("base64") } },
  ] } }] }));
  await run(["--only=body"], { GEMINI_API_KEY: "test-gemini", GEMINI_IMAGE_MODEL: "custom" });
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toEndWith("/custom:generateContent");
  expect(JSON.parse(init.body).contents[0].parts[0].inlineData.mimeType).toBe("image/jpeg");
  expect(existsSync(file("body.png"))).toBe(false);
  expect(readFileSync(file("body.png.previous"))).toEqual(png);
  expect(readFileSync(file("body.jpg"))).toEqual(jpeg);
});

test("switching providers resumes the other 11 edits, then a complete run needs no API key", async () => {
  const master = "assets/raw/pocketjs/pocketjs_master.jpg";
  const jpeg = readFileSync(master);
  fetchMock.mockResolvedValueOnce(Response.json({
    candidates: [{ content: { parts: [{ inlineData: { data: jpeg.toString("base64") } }] } }],
  }));
  await run(["--master", master, "--only", "eyes_no_iris"], { GOOGLE_API_KEY: "test" });
  await run(["--provider", "openai", "--skip-existing"]);
  expect(calls).toHaveLength(11);
  for (const { body } of calls) {
    expect(body.images[0].image_url).toBe(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
  }
  expect(existsSync(file("eyes_no_iris.png"))).toBe(false);
  expect(readFileSync(file("eyes_no_iris.jpg"))).toEqual(jpeg);
  await run(["--skip-existing"], {});
  expect(fetchMock).toHaveBeenCalledTimes(12);
});

test("resume rejects orphaned layers and incompatible options before generating a new master", async () => {
  writeFileSync(file("body.png"), png);
  await expect(run(["--provider", "openai", "--skip-existing"])).rejects.toThrow("matching local master");
  await expect(run(["--provider", "openai", "--skip-existing", "--only", "body"])).rejects.toThrow("--only");
  expect(calls).toHaveLength(0);
});

const atlasMaster = "assets/raw/pocketjs/pocketjs_master.jpg";
const atlasFixture = "docs/pocketjs-atlas.png";
const atlasLayers = [
  "hair_back", "body", "head_base", "hair_front",
  "hair_sides", "accessory", "eyebrows", "eyes_no_iris",
  "eyes_closed", "expr_happy", "expr_shock", "expr_smug",
];

test("atlas prompt export gives one chroma-aware plan in cut order without running any adapter", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await run(["--atlas", "--provider", "./missing.mjs", "--chroma", "cyan", "--print-prompts"], {});
    const plan = JSON.parse(log.mock.calls[0][0]);
    expect(plan.master).toBeNull();
    expect(plan.layers).toBeUndefined();
    expect(plan.atlas).toMatchObject({ id: "atlas", columns: 4, rows: 3, size: "1536x1152", layers: atlasLayers });
    expect(plan.atlas.prompt).toContain("#00FFFF");
    expect(plan.atlas.prompt).not.toContain("green");
    expect(readdirSync(dir)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test("atlas mode refuses missing masters, conflicting flags, existing art or missing Python before billing", async () => {
  const args = ["--provider", "openai", "--atlas"];
  await expect(run(args)).rejects.toThrow("--master");
  for (const flag of ["--only=body", "--no-accessory", "--no-expressive", "--skip-existing",
    "--detect-rig", "--master-only", "--normalize-master", "--no-hair-back"]) {
    await expect(run([...args, "--master", atlasMaster, flag])).rejects.toThrow("Atlas mode");
  }
  await expect(run([...args, "--master", atlasMaster], { ...openai, PYTHON: file("missing") })).rejects.toThrow("PYTHON");
  writeFileSync(file("body.jpg"), readFileSync(atlasMaster));
  await expect(run(args)).rejects.toThrow("fresh --out");
  expect(fetchMock).not.toHaveBeenCalled();
});

// Only the end-to-end atlas tests need the same Pillow installation as the baker.
const python = process.env.PYTHON || "python3";
const atlasTest = test.skipIf(spawnSync(python, ["-c", "from PIL import Image"]).status !== 0);

for (const provider of ["openai", "gemini"]) {
  atlasTest(`${provider} receives one landscape grid and logs one edit for 12 cut layers`, async () => {
    const sheet = readFileSync(atlasFixture);
    const data = sheet.toString("base64");
    const usage = file("usage.jsonl");
    fetchMock.mockResolvedValueOnce(Response.json(provider === "openai"
      ? { data: [{ b64_json: data }] }
      : { candidates: [{ content: { parts: [{ inlineData: { data } }] } }] }));
    const args = ["--provider", provider, "--atlas", "--master", atlasMaster, "--usage-log", usage];
    const env = { ...openai, GEMINI_API_KEY: "test", PYTHON: python };
    await run(args, env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    let input;
    if (provider === "openai") {
      expect(url).toEndWith("/images/edits");
      expect(body.size).toBe("1536x1152");
      input = body.images[0].image_url.split(",")[1];
    } else {
      expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: "4:3", imageSize: "2K" });
      input = body.contents[0].parts[0].inlineData.data;
    }
    const grid = Buffer.from(input, "base64");
    expect([grid.readUInt32BE(16), grid.readUInt32BE(20)]).toEqual([1536, 1152]);
    expect(readFileSync(file("master.jpg"))).toEqual(readFileSync(atlasMaster));
    expect(readFileSync(file("atlas.png"))).toEqual(sheet);
    expect(JSON.parse(readFileSync(usage, "utf8"))).toMatchObject({ id: "atlas", operation: "edit", provider });
    for (const id of atlasLayers) {
      const tile = readFileSync(file(id + ".png"));
      expect([tile.readUInt32BE(16), tile.readUInt32BE(20)]).toEqual([358, 358]);
    }
    await expect(run(args, env)).rejects.toThrow("fresh --out");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
}

atlasTest("offline cutting avoids adapter code, then --only repairs one cell using the original portrait", async () => {
  await run(["--from-atlas", atlasFixture, "--master", atlasMaster, "--provider", "./missing.mjs"], { PYTHON: python });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toHaveLength(13);
  const before = readFileSync(file("body.png"));
  await run(["--provider", "openai", "--only", "head_base"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(calls[0].body.images[0].image_url).toBe("data:image/jpeg;base64," + readFileSync(atlasMaster, "base64"));
  expect(readFileSync(file("body.png"))).toEqual(before);
  expect(readFileSync(file("head_base.png"))).toEqual(png);
});

atlasTest("a malformed paid result is retained without partial tiles, automatic retry or fallback", async () => {
  await expect(run(["--provider", "openai", "--atlas", "--master", atlasMaster],
    { ...openai, PYTHON: python })).rejects.toThrow("4:3");
  expect(readFileSync(file("atlas.png"))).toEqual(png);
  expect(readdirSync(dir)).toHaveLength(2);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
