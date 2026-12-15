// Real generative video models, served free through Hugging Face Spaces (Gradio API).
// Primary: Lightricks LTX-Video (distilled). Fallback: Wan 2.1 fast (Alibaba).
// An optional HF_TOKEN (free account) raises the free GPU quota; it is never required.
import { readFile, writeFile } from 'node:fs/promises';
import { Client } from '@gradio/client';

const NEGATIVE =
  'worst quality, low quality, blurry, jittery, inconsistent motion, distorted, deformed hands, extra limbs, ' +
  'morphing, watermark, text, logo, static image, overexposed';

// Native generation sizes (multiples of 32). The compositor upscales to 720p/1080p.
export const GEN_SIZES = {
  '16:9': { width: 832, height: 480 },
  '9:16': { width: 480, height: 832 },
  '1:1': { width: 640, height: 640 },
};

const clients = new Map();
async function connect(space) {
  if (!clients.has(space)) {
    const token = process.env.HF_TOKEN?.trim();
    const promise = Client.connect(space, token ? { hf_token: token } : {}).catch((err) => {
      clients.delete(space);
      throw err;
    });
    clients.set(space, promise);
  }
  return clients.get(space);
}

async function download(data, destination) {
  const file = data?.[0]?.video || data?.[0];
  const url = file?.url || (file?.path ? null : null);
  if (!url) throw new Error('Model returned no video.');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download clip (${res.status}).`);
  await writeFile(destination, Buffer.from(await res.arrayBuffer()));
}

async function runLtx({ prompt, imagePath, aspect, seconds, seed, destination }) {
  const { width, height } = GEN_SIZES[aspect] || GEN_SIZES['16:9'];
  const client = await connect('Lightricks/ltx-video-distilled');
  const base = {
    prompt,
    negative_prompt: NEGATIVE,
    input_video_filepath: null,
    height_ui: height,
    width_ui: width,
    duration_ui: Math.min(8, Math.max(1, seconds)),
    ui_frames_to_use: 9,
    seed_ui: seed,
    randomize_seed: false,
    ui_guidance_scale: 1,
    improve_texture_flag: true,
  };
  let result;
  if (imagePath) {
    const image = new Blob([await readFile(imagePath)], { type: 'image/png' });
    result = await client.predict('/image_to_video', {
      ...base, mode: 'image-to-video', input_image_filepath: image,
    });
  } else {
    result = await client.predict('/text_to_video', {
      ...base, mode: 'text-to-video', input_image_filepath: null,
    });
  }
  await download(result.data, destination);
}

async function runWan({ prompt, imagePath, aspect, seconds, seed, destination }) {
  const { width, height } = GEN_SIZES[aspect] || GEN_SIZES['16:9'];
  const client = await connect('multimodalart/wan2-1-fast');
  // Wan's Space is image-to-video only; for text-only scenes a keyframe is required.
  if (!imagePath) throw new Error('Wan needs a keyframe image.');
  const image = new Blob([await readFile(imagePath)], { type: 'image/png' });
  const result = await client.predict('/generate_video', {
    input_image: image,
    prompt,
    height: Math.min(896, height),
    width: Math.min(896, width),
    duration_seconds: Math.min(3.4, seconds),
    guidance_scale: 1,
    steps: 6,
    seed,
    randomize_seed: false,
  });
  await download(result.data, destination);
}

export const PROVIDERS = [
  { id: 'ltx-video', name: 'LTX-Video', run: runLtx },
  { id: 'wan-2.1', name: 'Wan 2.1', run: runWan, needsImage: true },
];

export function isQuotaError(err) {
  return /quota|gpu|zerogpu|exceeded|too many|rate/i.test(String(err?.message || err));
}

// Tries each model in turn; retries transient failures once.
export async function generateClip(options, { onAttempt, providers } = {}) {
  let lastError;
  for (const provider of providers || PROVIDERS) {
    if (provider.needsImage && !options.imagePath) continue;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        onAttempt?.(provider, attempt);
        await provider.run(options);
        return provider.id;
      } catch (err) {
        lastError = err;
        console.error(`[Vox Studio] ${provider.id} attempt ${attempt} failed:`, err?.message || err);
        if (isQuotaError(err)) break; // retrying the same model will not help
      }
    }
  }
  const quota = isQuotaError(lastError);
  const error = new Error(
    quota
      ? 'The free video-model GPU quota is used up right now. Try again later, or add a free HF_TOKEN on the server for a larger quota.'
      : 'The video models could not generate this scene. Try again or simplify the scene.'
  );
  error.quota = quota;
  throw error;
}
