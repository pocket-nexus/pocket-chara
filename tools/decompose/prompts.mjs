export const CHROMA_SPECS = {
  green: { hex: "#00FF00", desc: "pure flat solid #00FF00 chromakey green" },
  magenta: { hex: "#FF00FF", desc: "pure flat solid #FF00FF chromakey magenta" },
  cyan: { hex: "#00FFFF", desc: "pure flat solid #00FFFF chromakey cyan" },
};

export function chooseChroma(requested, prompt) {
  if (requested && requested !== "auto" && CHROMA_SPECS[requested]) {
    return requested;
  }
  const p = (prompt || "").toLowerCase();
  if (/\b(green|emerald|mint|teal|sage|jade|olive|lime|miku|forest|leaf)\b|绿|翠|薄荷|青/.test(p)) {
    return "magenta";
  }
  return "green";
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
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the back hair behind the head and shoulders on a ${chromaDesc} background. Completely remove the body, neck, face, front bangs, side locks, and headwear/accessories, and cleanly inpaint the hidden inner back hair area so it forms one continuous piece at the exact same pixel position and scale.`,
    },
    {
      id: "body",
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the neck, shoulders, collar, clothing, ribbon/tie, and any foreground hands/arms/props resting on the torso on a ${chromaDesc} background. Completely remove the head, face, hair, and head accessories, and smoothly inpaint the top of the neck at the exact same pixel position and scale.`,
    },
    {
      id: "head_base",
      prompt: headBasePrompt,
    },
    {
      id: "hair_front",
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the front forehead bangs/fringe hair strands on a ${chromaDesc} background. Remove everything else (face, eyes, eyebrows, body, back hair, side locks, accessories) at the exact same pixel position and scale.`,
    },
    {
      id: "hair_sides",
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the left-side and right-side hanging hair locks framing both cheeks on a ${chromaDesc} background. Remove everything else (face, eyes, front bangs, back hair, body, accessories) at the exact same pixel position and scale.`,
    },
    {
      id: "accessory",
      prompt:
        `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the headwear, hairpins, glasses, earrings, animal ears, ribbons, or top ahoge strand on a ${chromaDesc} background. Remove everything else (face, body, hair) at the exact same pixel position and scale.`,
    },
    {
      id: "eyes_no_iris",
      prompt:
        `Live2D semantic eye decomposition. From this exact anime character portrait, keep the head, face, hair, front bangs, body, accessories, mouth, eyebrows, eyelashes, upper eyelid creases, eye outlines, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale. ONLY erase the colored irises, pupils, and eye catchlights inside both eyes and fill the empty eyeball interior with smooth, clean pure white sclera, keeping all eyelashes and eye outlines completely intact and untouched.`,
    },
    {
      id: "eyes_closed",
      prompt:
        `Live2D expression sheet variant. From this exact anime character portrait, keep the head, hair, front bangs, body, accessories, mouth, eyebrows, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale, and ONLY change both open eyes to peacefully closed sleeping/blinking anime eyes (clean, delicate gentle downward-curved eyelashes matching the character's exact lineart style, with smooth skin where the open eyeballs used to be).`,
    },
    {
      id: "expr_happy",
      prompt:
        `Live2D expression sheet variant. From this exact anime character portrait, keep the head, hair, body, pose, framing, and ${chromaDesc} background 100% pixel-identical, and ONLY change the eyes to cheerful curved closed smiling eyes (^_^) and the mouth to a bright happy open smile at the exact same pixel position.`,
    },
  ];

  if (expressive) {
    layers.push(
      {
        id: "eyebrows",
        prompt:
          `Layer decomposition for Live2D rigging. From this exact anime character portrait, output ONLY the left and right eyebrows on a ${chromaDesc} background at the exact same pixel position and scale. Completely remove the hair, bangs, face, skin, eyes, mouth, body, and accessories so only the two crisp eyebrow strokes remain.`,
      },
      {
        id: "expr_shock",
        // The baker clips expression swaps to the original eye and mouth boxes.
        prompt:
          "Edit only the eyes and mouth for a Live2D shocked expression. Keep the same head angle, hair, " +
          `accessories, body, brows and ${chromaDesc} background. Replace the irises with tiny centered dot pupils ` +
          "inside white eyes with thin dark complete outlines. Preserve the original eye contours and centers. " +
          "Make a small round open mouth with a tongue, no larger than the original smile. Leave clear skin margins " +
          "above and below each feature. No extra symbols, blush, tears or effects.",
      },
      {
        id: "expr_smug",
        prompt:
          `Live2D expressive anime variant. From this exact anime character portrait, keep the head, hair, body, accessories, pose, framing, and ${chromaDesc} background 100% pixel-identical at the exact same position and scale, and ONLY change the eyes to cheeky half-lidded confident smug anime eyes and the mouth to a playful mischievous cat-like grin / tiny cheeky blep tongue smile at the exact same face position.`,
      },
    );
  }
  return layers;
}

// Edits are independent overlays of the same master. Retain the blank space
// even in very sparse layers (e.g. eyebrows), and paint overlap for head turns.
function layerPrompt(layer) {
  const framing = " Edit in place without cropping, scaling or re-centering. Return one full square image.";
  if (layer.id === "eyes_closed") {
    return layer.prompt + framing + " Make two gentle shallow U shapes with centers lower than the corners.";
  }
  if (layer.id === "eyes_no_iris") return layer.prompt + framing;
  if (layer.id.startsWith("expr_")) {
    return layer.prompt + framing + " Keep the edits within the original eye and mouth regions. No extra symbols.";
  }
  const overlap = {
    body: " Extend the shaded neck upward behind the missing chin to mouth height for head turns. Keep clothing and shoulders fixed.",
    hair_back: " Fill behind the missing head and neck with continuous shaded hair. Exclude the top ahoge.",
    hair_front: " Keep the crown of the fringe, painting the hair under any clips. Exclude the top ahoge.",
    hair_sides: " Keep the two sides separate, extending their roots under the bangs.",
  };
  return layer.prompt + framing +
    " Keep all empty margins in the same solid chroma color. Do not enlarge small parts. No shadows, guides or text." +
    (overlap[layer.id] || "");
}

export function buildPrompts(opts, chromaName) {
  const { desc } = CHROMA_SPECS[chromaName];
  const archetype = ARCHETYPE_PROMPTS[opts.archetype] || ARCHETYPE_PROMPTS.three_quarter_charm;
  const avoid = { green: "GREEN", magenta: "BRIGHT MAGENTA", cyan: "BRIGHT CYAN" }[chromaName];
  const margins = opts.archetype !== "chibi_fullbody"
    ? " Leave a continuous empty band of background over the top 8% and along the outer 6% of both sides, " +
      "including around all flyaway hair and headwear. Zoom out if needed, keeping the same character proportions " +
      "and extending the torso to the bottom edge."
    : "";
  const master = opts.master && opts.normalizeMaster
    ? `Convert this anime character into a ${archetype} Preserve the exact hair, eyes, outfit, accessories, and art style. ` +
      `Background must be 100% ${desc} with zero shadows or gradients.${margins}`
    : `${archetype} Character: ${opts.prompt}. STRICTLY NO ${avoid} background bleed on the character edges. ` +
      `100% ${desc} background with zero shadows or gradients.${margins}`;

  let layers = opts.masterOnly ? [] : buildLayerPrompts(desc, opts.expressive);
  if (opts.noAccessory) layers = layers.filter((l) => l.id !== "accessory");
  if (opts.noHairBack) layers = layers.filter((l) => l.id !== "hair_back");
  if (opts.only && !opts.masterOnly) {
    const unknown = opts.only.filter((id) => !layers.some((l) => l.id === id));
    if (!opts.only.length || unknown.length) throw new Error(`Invalid or disabled --only layers: ${unknown.join(", ")}`);
    layers = layers.filter((l) => opts.only.includes(l.id));
  }
  return {
    master: opts.master && !opts.normalizeMaster ? null : master,
    layers: layers.map((l) => ({
      id: l.id,
      prompt: layerPrompt(l),
    })),
  };
}

export const RIG_PROMPT =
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
