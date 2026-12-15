import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateClip } from './providers.js';
import { buildScenePrompt, planStoryboard, STYLES } from './storyboard.js';
import { assemble, extractLastFrame, OUTPUT_SIZES, probeDuration, processClip, snapLengths } from './compose.js';

export const DEFAULT_OPTIONS = {
  style: 'cinematic', aspect: '16:9', quality: '1080p', sceneCount: 4, sceneSeconds: 3,
  grade: null, music: true, sfx: true, subtitles: true, overlays: true, letterbox: false,
};

export function normalizeOptions(raw = {}) {
  const o = { ...DEFAULT_OPTIONS };
  if (raw.style in STYLES) o.style = raw.style;
  if (['16:9', '9:16', '1:1'].includes(raw.aspect)) o.aspect = raw.aspect;
  if (['1080p', '720p'].includes(raw.quality)) o.quality = raw.quality;
  o.sceneCount = Math.min(8, Math.max(1, Math.round(Number(raw.sceneCount) || o.sceneCount)));
  o.sceneSeconds = Math.min(5, Math.max(2, Number(raw.sceneSeconds) || o.sceneSeconds));
  if (typeof raw.grade === 'string') o.grade = raw.grade;
  for (const k of ['music', 'sfx', 'subtitles', 'overlays', 'letterbox']) if (typeof raw[k] === 'boolean') o[k] = raw[k];
  o.letterbox = o.letterbox && o.aspect === '16:9';
  return o;
}

export function decodeImage(image) {
  if (!image?.data) return null;
  const mimeType = /^image\/(png|jpeg|webp)$/.test(image.mimeType) ? image.mimeType : 'image/png';
  const buffer = Buffer.from(String(image.data), 'base64');
  if (!buffer.length || buffer.length > 8 * 1024 * 1024) return null;
  return { mimeType, data: buffer.toString('base64'), buffer };
}

export async function runStudioJob(job, { prompt, options, image, ai, model, providers, fast = false }) {
  const update = (patch) => Object.assign(job, patch);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vox-studio-'));
  job.dir = dir;
  try {
    update({ status: 'planning', message: 'Writing the storyboard…', progress: 0.02 });
    const { storyboard, source } = await planStoryboard({
      prompt, style: options.style, sceneCount: options.sceneCount, sceneSeconds: options.sceneSeconds,
      image, ai, model,
    });
    const grade = options.grade || STYLES[storyboard.style].grade;
    update({
      storyboard, plannerSource: source,
      scenes: storyboard.scenes.map(() => ({ status: 'queued', model: null })),
      progress: 0.08,
    });

    let keyframe = null;
    if (image) {
      keyframe = path.join(dir, 'input.png');
      await writeFile(keyframe, image.buffer);
    }
    const seed = Math.floor(Math.random() * 2 ** 31);
    const clips = [];
    for (let i = 0; i < storyboard.scenes.length; i += 1) {
      const scene = storyboard.scenes[i];
      const raw = path.join(dir, `clip${i}.mp4`);
      const useFrame = (i === 0 && keyframe) || (scene.continues && clips[i - 1] && path.join(dir, `last${i - 1}.png`));
      job.scenes[i].status = 'generating';
      update({ status: 'generating', message: `Generating scene ${i + 1} of ${storyboard.scenes.length} with an AI video model…` });
      const modelId = await generateClip(
        { prompt: buildScenePrompt(storyboard, scene), imagePath: useFrame || null, aspect: options.aspect, seconds: scene.seconds, seed, destination: raw },
        { providers }
      );
      const duration = await probeDuration(raw);
      await extractLastFrame(raw, path.join(dir, `last${i}.png`)).catch(() => {});
      clips.push({ raw, rawDuration: duration });
      job.scenes[i] = { status: 'generated', model: modelId };
      update({ progress: 0.08 + 0.7 * ((i + 1) / storyboard.scenes.length) });
    }

    update({ status: 'editing', message: 'Editing: camera moves, color grade, transitions, music and subtitles…' });
    const size = OUTPUT_SIZES[options.quality][options.aspect];
    const lengths = snapLengths(clips.map((c) => c.rawDuration), storyboard.mood);
    for (let i = 0; i < clips.length; i += 1) {
      clips[i].processed = path.join(dir, `scene${i}.mp4`);
      clips[i].duration = lengths[i];
      await processClip({
        input: clips[i].raw, output: clips[i].processed, scene: storyboard.scenes[i], size, grade,
        duration: lengths[i], letterbox: options.letterbox, fast,
      });
      update({ progress: 0.78 + 0.1 * ((i + 1) / clips.length) });
    }
    const output = path.join(dir, 'final.mp4');
    const report = await assemble({
      dir, clips, storyboard, size, output, options: { ...options, fast },
      onProgress: (p) => update({ progress: 0.88 + 0.1 * p }),
    });
    update({ status: 'done', message: 'Your video is ready.', progress: 1, file: output, report: { ...report, size, grade } });
  } catch (err) {
    console.error('[Vox Studio] job failed:', err?.message || err);
    update({ status: 'error', error: err?.quota ? err.message : err?.message?.startsWith('ffmpeg') ? 'Editing the video failed.' : err?.message || 'Video generation failed.' });
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function createJobStore({ ttlMs = 30 * 60 * 1000 } = {}) {
  const jobs = new Map();
  return {
    create() {
      const job = { id: randomUUID(), status: 'queued', message: 'Queued…', progress: 0, scenes: [], createdAt: Date.now() };
      jobs.set(job.id, job);
      const timer = setTimeout(() => {
        jobs.delete(job.id);
        if (job.dir) rm(job.dir, { recursive: true, force: true }).catch(() => {});
      }, ttlMs);
      timer.unref?.();
      return job;
    },
    get: (id) => jobs.get(id),
    activeCount: () => [...jobs.values()].filter((j) => !['done', 'error'].includes(j.status)).length,
  };
}

export function publicJob(job) {
  return {
    id: job.id, status: job.status, message: job.message, progress: job.progress, error: job.error,
    storyboard: job.storyboard, scenes: job.scenes, plannerSource: job.plannerSource,
    report: job.report, url: job.status === 'done' ? `/api/studio/jobs/${job.id}/video` : undefined,
  };
}
