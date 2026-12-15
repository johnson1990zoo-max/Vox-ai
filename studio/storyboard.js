// AI storyboard: breaks a prompt into scenes with camera, movement, lighting,
// environment and transitions, and builds the per-scene prompt for the video model.

export const STYLES = {
  cinematic: {
    label: 'Cinematic',
    prefix: 'Cinematic film still in motion, shot on ARRI Alexa with anamorphic lenses, 35mm film look, rich detail,',
    suffix: 'shallow depth of field, natural motion blur, volumetric lighting, high dynamic range, 4k, masterpiece',
    grade: 'teal_orange',
  },
  anime: {
    label: 'Anime',
    prefix: 'High-quality anime film, hand-drawn cel animation by a top studio, vibrant painterly backgrounds, fluid animation,',
    suffix: 'clean line art, dramatic lighting, detailed background art, smooth character animation, 4k',
    grade: 'anime',
  },
  realistic: {
    label: 'Realistic',
    prefix: 'Ultra realistic live-action footage, real camera, natural skin and materials, physically accurate lighting,',
    suffix: 'photorealistic, sharp focus, natural color, realistic motion, documentary quality, 4k',
    grade: 'natural',
  },
  action: {
    label: 'Action',
    prefix: 'High-energy action movie sequence, dynamic fast motion, practical effects, debris and dust in the air,',
    suffix: 'dramatic contrast, motion blur, dynamic camera, blockbuster cinematography, 4k',
    grade: 'teal_orange',
  },
};

export const CAMERAS = {
  push_in: { prompt: 'The camera slowly pushes in toward the subject (cinematic zoom).', post: 'zoom_in' },
  pull_out: { prompt: 'The camera slowly pulls back to reveal the whole scene.', post: 'zoom_out' },
  pan_left: { prompt: 'The camera pans smoothly to the left.', post: 'pan_left' },
  pan_right: { prompt: 'The camera pans smoothly to the right.', post: 'pan_right' },
  tracking: { prompt: 'A tracking shot: the camera follows the subject as it moves, keeping pace.', post: 'zoom_in' },
  dolly: { prompt: 'A smooth dolly shot: the camera glides forward on a dolly track.', post: 'zoom_in' },
  aerial: { prompt: 'An aerial drone shot: the camera flies high above, moving forward and descending slowly.', post: 'zoom_out' },
  orbit: { prompt: 'The camera orbits around the subject.', post: 'pan_right' },
  static: { prompt: 'Locked-off steady camera.', post: 'none' },
};

export const SHOTS = {
  wide: 'Wide-angle establishing shot.',
  medium: 'Medium shot.',
  close_up: 'Extreme close-up shot with shallow depth of field.',
  aerial: 'High aerial wide shot.',
  low_angle: 'Low-angle hero shot.',
};

export const TRANSITIONS = ['fade', 'dissolve', 'fadeblack', 'wipeleft', 'slideleft', 'circleopen', 'zoomin', 'smoothleft', 'radial'];
const SFX = ['whoosh', 'impact', 'rise', 'none'];
const MOODS = ['epic', 'calm', 'dark', 'uplifting', 'tense', 'mystic'];

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const text = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function normalizeStoryboard(raw, { prompt, style = 'cinematic', sceneCount = 4, sceneSeconds = 3 } = {}) {
  const scenes = Array.isArray(raw?.scenes) ? raw.scenes : [];
  const styleKey = pick(raw?.style, Object.keys(STYLES), style);
  const characters = (Array.isArray(raw?.characters) ? raw.characters : [])
    .map((c) => ({ name: text(c?.name, 40), description: text(c?.description, 300) }))
    .filter((c) => c.name && c.description)
    .slice(0, 3);
  const list = scenes.slice(0, 8).map((s, i) => ({
    description: text(s?.description) || `Scene ${i + 1}`,
    shot: pick(s?.shot, Object.keys(SHOTS), 'wide'),
    camera: pick(s?.camera, Object.keys(CAMERAS), 'push_in'),
    movement: text(s?.movement, 300),
    lighting: text(s?.lighting, 200),
    environment: text(s?.environment, 200),
    characters: (Array.isArray(s?.characters) ? s.characters : []).map((n) => text(n, 40)).filter(Boolean),
    transition: pick(s?.transition, TRANSITIONS, 'dissolve'),
    sfx: pick(s?.sfx, SFX, 'whoosh'),
    seconds: clamp(Number(s?.seconds) || sceneSeconds, 2, 6),
    continues: Boolean(s?.continues) && i > 0,
    action: Boolean(s?.action),
    caption: text(s?.caption, 120),
    overlay: text(s?.overlay, 50),
  }));
  if (!list.length) return null;
  return {
    title: text(raw?.title, 60) || text(prompt, 60),
    style: styleKey,
    mood: pick(raw?.mood, MOODS, 'epic'),
    characters,
    scenes: list,
  };
}

const PLAN_INSTRUCTION = (prompt, { style, sceneCount, sceneSeconds, hasImage }) => `You are a film director and cinematographer. Break the user's idea into exactly ${sceneCount} scenes for a short ${STYLES[style].label.toLowerCase()} video. Each scene will be generated as a real AI video clip of about ${sceneSeconds} seconds by a text-to-video model, then edited together.${hasImage ? ' The first scene must animate the attached image (describe what it shows and how it comes alive).' : ''}
Rules: describe concrete visible things only (no abstract ideas, no on-screen text in the description). Give every recurring character a fixed visual description (age, hair, clothing, colors) in "characters" and list who appears in each scene so they look the same throughout. Vary shots and camera moves. Set "continues": true when a scene is the same location/moment as the previous one (it will be generated from the previous scene's last frame).
Reply with JSON only:
{"title":"short title","mood":"${MOODS.join('|')}","characters":[{"name":"","description":""}],"scenes":[{"description":"what happens, subject and setting","shot":"${Object.keys(SHOTS).join('|')}","camera":"${Object.keys(CAMERAS).join('|')}","movement":"how the characters/objects move","lighting":"light direction, quality, color","environment":"detailed location","characters":["names"],"transition":"${TRANSITIONS.join('|')}","sfx":"${SFX.join('|')}","seconds":${sceneSeconds},"continues":false,"action":false,"caption":"optional subtitle line, under 12 words","overlay":"optional big title text, under 5 words, first scene only"}]}

User idea:
"""${prompt}"""`;

function extractJson(textValue) {
  const cleaned = String(textValue || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  return JSON.parse(start >= 0 ? cleaned.slice(start, end + 1) : cleaned);
}

async function planWithGemini({ ai, model, instruction, image }) {
  const parts = [{ text: instruction }];
  if (image) parts.unshift({ inlineData: { mimeType: image.mimeType, data: image.data } });
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config: { responseMimeType: 'application/json', temperature: 0.8, maxOutputTokens: 4096 },
  });
  return extractJson(response.text);
}

// Rule-based storyboard used when no language model is reachable.
export function fallbackStoryboard(prompt, { style = 'cinematic', sceneCount = 4, sceneSeconds = 3 } = {}) {
  const parts = String(prompt).split(/(?:\.\s+|\n+|;\s*|,?\s+then\s+|,?\s+after that\s+)/i).map((s) => s.trim()).filter((s) => s.length > 3);
  const chunks = parts.length ? parts : [String(prompt).trim()];
  const shots = ['wide', 'medium', 'close_up', 'aerial', 'low_angle'];
  const cams = ['aerial', 'tracking', 'push_in', 'dolly', 'pan_right', 'pull_out'];
  const transitions = ['dissolve', 'fadeblack', 'wipeleft', 'zoomin', 'smoothleft', 'circleopen'];
  const n = clamp(Math.max(sceneCount, 1), 1, 8);
  const scenes = Array.from({ length: n }, (_, i) => {
    const base = chunks[i % chunks.length];
    return {
      description: chunks.length >= n || i < chunks.length ? base : `${chunks[chunks.length - 1]} (new angle)`,
      shot: shots[i % shots.length],
      camera: cams[i % cams.length],
      movement: i % 2 ? 'the subject moves with purpose through the frame' : 'subtle natural motion, wind and drifting particles',
      lighting: ['golden hour backlight', 'soft dramatic key light with rim light', 'moody low-key lighting', 'bright natural daylight'][i % 4],
      environment: '',
      transition: transitions[i % transitions.length],
      sfx: i === 0 ? 'rise' : 'whoosh',
      seconds: sceneSeconds,
      continues: false,
      caption: '',
      overlay: i === 0 ? String(prompt).trim().split(/\s+/).slice(0, 4).join(' ') : '',
    };
  });
  return normalizeStoryboard({ title: String(prompt).slice(0, 50), style, scenes }, { prompt, style, sceneCount, sceneSeconds });
}

export async function planStoryboard({ prompt, style = 'cinematic', sceneCount = 4, sceneSeconds = 3, image, ai, model }) {
  const opts = { style, sceneCount, sceneSeconds, hasImage: Boolean(image) };
  const instruction = PLAN_INSTRUCTION(prompt, opts);
  const attempts = [];
  if (ai && model) attempts.push(['gemini', () => planWithGemini({ ai, model, instruction, image })]);
  for (const [source, run] of attempts) {
    try {
      const board = normalizeStoryboard(await run(), { prompt, ...opts });
      if (board) return { storyboard: board, source };
    } catch (err) {
      console.error(`[Vox Studio] ${source} planner failed:`, err?.message || err);
    }
  }
  return { storyboard: fallbackStoryboard(prompt, opts), source: 'rules' };
}

// The text that is sent to the video model for one scene.
export function buildScenePrompt(storyboard, scene, { hasKeyframe = false } = {}) {
  const style = STYLES[storyboard.style] || STYLES.cinematic;
  const cast = (scene.characters.length ? scene.characters : storyboard.characters.map((c) => c.name))
    .map((name) => storyboard.characters.find((c) => c.name.toLowerCase() === name.toLowerCase()))
    .filter(Boolean)
    .map((c) => `${c.name}: ${c.description}`)
    .join('. ');
  return [
    style.prefix,
    SHOTS[scene.shot],
    scene.description.replace(/\.$/, '') + '.',
    cast && `Characters (keep identical appearance): ${cast}.`,
    scene.movement && `Motion: ${scene.movement}.`,
    scene.environment && `Environment: ${scene.environment}.`,
    scene.lighting && `Lighting: ${scene.lighting}.`,
    CAMERAS[scene.camera].prompt,
    scene.action ? 'Fast dynamic action, strong motion.' : '',
    style.suffix,
  ].filter(Boolean).join(' ');
}
