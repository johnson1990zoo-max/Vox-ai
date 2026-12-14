import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import express from 'express';
import helmet from 'helmet';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const DEFAULT_VIDEO_MODEL = 'gemini-omni-1.2-flash';
// Veo models (including veo-2.0 and veo-3.1-*) are not served by the Gemini
// Developer API any more, so a veo-* setting is replaced with the default.
const CONFIGURED_VIDEO_MODEL = process.env.GEMINI_VIDEO_MODEL?.trim();
const VIDEO_MODEL =
  CONFIGURED_VIDEO_MODEL && !/^veo-/i.test(CONFIGURED_VIDEO_MODEL)
    ? CONFIGURED_VIDEO_MODEL
    : DEFAULT_VIDEO_MODEL;
if (CONFIGURED_VIDEO_MODEL && VIDEO_MODEL !== CONFIGURED_VIDEO_MODEL) {
  console.warn(
    `[Vox] GEMINI_VIDEO_MODEL "${CONFIGURED_VIDEO_MODEL}" is not available on the Gemini API; using ${VIDEO_MODEL}.`
  );
}
const APP_MODEL = process.env.GEMINI_APP_MODEL || 'gemini-2.5-pro';
const MAX_MEDIA_PROMPT_LENGTH = 4000;
const MAX_APP_PROMPT_LENGTH = 12000;
const MAX_APP_FILES = 40;
const MAX_APP_FILE_BYTES = 100 * 1024;
const MAX_APP_TOTAL_BYTES = 1024 * 1024;
const MAX_SCREENSHOTS_PER_REQUEST = 4;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_SCREENSHOTS_TOTAL_BYTES = 16 * 1024 * 1024;
const MODEL_LIST_CACHE_MS = 5 * 60 * 1000;
const VIDEO_GENERATION_TIMEOUT_MS = 5 * 60 * 1000;
const TEMP_VIDEO_TTL_MS = 10 * 60 * 1000;
const generatedVideos = new Map();
const MAX_CONVERT_BYTES = 80 * 1024 * 1024;
let ffmpegPath = null;
try {
  // ffmpeg-static is a free optional dependency used to turn browser WebM
  // recordings into real MP4 files. Without it Vox keeps the original format.
  ffmpegPath = (await import('ffmpeg-static')).default || null;
} catch {
  ffmpegPath = null;
}

async function convertToMp4(input) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vox-mp4-'));
  const src = path.join(dir, 'in.webm');
  const dest = path.join(dir, 'out.mp4');
  try {
    await writeFile(src, input);
    await new Promise((resolve, reject) => {
      const child = spawn(
        ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast',
          '-crf', '22', '-pix_fmt', 'yuv420p', '-r', '30', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-movflags', '+faststart', '-an', dest],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(err.slice(0, 300) || `ffmpeg exited with ${code}`));
      });
    });
    return await readFile(dest);
  } finally {
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function createApp(
  overrideApiKey = process.env.GEMINI_API_KEY,
  aiClientOverride = null,
  options = {}
) {
  const app = express();
  const apiKey = overrideApiKey?.trim();
  const ai = aiClientOverride || (apiKey ? new GoogleGenAI({ apiKey }) : null);
  const videoAi =
    aiClientOverride || (apiKey ? createGeminiVideoClient(apiKey, options.video) : null);
  let cachedChatModels = null;
  let chatModelsExpiresAt = 0;
  let chatModelsRequest = null;
  const generationRequests = new Map();
  const generationRateLimits = {
    image: { limit: 5, windowMs: 60 * 60 * 1000 },
    video: { limit: 5, windowMs: 24 * 60 * 60 * 1000 },
    project: { limit: 3, windowMs: 60 * 60 * 1000 },
    plan: { limit: 30, windowMs: 60 * 60 * 1000 },
    convert: { limit: 20, windowMs: 60 * 60 * 1000 },
  };

  const checkGenerationLimit = (req, res, type) => {
    const { limit, windowMs } = generationRateLimits[type];
    const now = Date.now();
    const key = `${type}:${req.ip}`;
    const requests = (generationRequests.get(key) || []).filter(
      (timestamp) => now - timestamp < windowMs
    );

    if (requests.length >= limit) {
      const retryAfter = Math.ceil((windowMs - (now - requests[0])) / 1000);
      const name =
        type === 'project' ? 'Project' : type === 'video' ? 'Video' : type === 'plan' ? 'Storyboard' : type === 'convert' ? 'MP4 conversion' : 'Image';
      const period = windowMs >= 24 * 60 * 60 * 1000 ? '24 hours' : 'hour';
      const waitTime =
        retryAfter >= 60 * 60
          ? `${Math.ceil(retryAfter / (60 * 60))} hours`
          : `${Math.ceil(retryAfter / 60)} minutes`;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `${name} generation limit reached (${limit} per ${period}). Try again in about ${waitTime}.`,
      });
      return false;
    }

    requests.push(now);
    generationRequests.set(key, requests);
    if (generationRequests.size > 1000) {
      for (const [requestKey, timestamps] of generationRequests) {
        const requestType = requestKey.slice(0, requestKey.indexOf(':'));
        const requestWindow = generationRateLimits[requestType]?.windowMs;
        if (
          requestWindow &&
          timestamps.every((timestamp) => now - timestamp >= requestWindow)
        ) {
          generationRequests.delete(requestKey);
        }
      }
    }
    return true;
  };

  const getAvailableChatModels = async () => {
    if (cachedChatModels && Date.now() < chatModelsExpiresAt) {
      return cachedChatModels;
    }
    if (chatModelsRequest) return chatModelsRequest;

    chatModelsRequest = (async () => {
      const pager = await ai.models.list({ config: { pageSize: 100 } });
      const models = [];
      for await (const model of pager) {
        const id = model.name?.replace(/^models\//, '');
        if (
          id?.startsWith('gemini-') &&
          !/image|tts|audio|live|embedding|veo|imagen|omni|genie/i.test(id) &&
          model.supportedActions?.includes('generateContent')
        ) {
          models.push({
            id,
            displayName: model.displayName || id,
          });
        }
      }

      if (models.length === 0) {
        throw new Error('No Gemini chat models are available to this API key.');
      }

      cachedChatModels = models.sort((a, b) => a.id.localeCompare(b.id));
      chatModelsExpiresAt = Date.now() + MODEL_LIST_CACHE_MS;
      return cachedChatModels;
    })();

    try {
      return await chatModelsRequest;
    } finally {
      chatModelsRequest = null;
    }
  };

  const getDefaultChatModel = (models) =>
    models.find((model) => model.id === DEFAULT_MODEL)?.id ||
    models.find((model) => model.id.includes('flash') && !model.id.includes('lite'))?.id ||
    models.find((model) => model.id.includes('flash-lite'))?.id ||
    models[0].id;

  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
          ],
          styleSrc: [
            "'self'",
            "'unsafe-inline'",
            'https://fonts.googleapis.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
          ],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdn.jsdelivr.net'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: ["'self'"],
        },
      },
    })
  );

  app.use('/api/chat', express.json({ limit: '24mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      configured: Boolean(ai),
      mediaGeneration: Boolean(ai),
      projectGeneration: Boolean(ai),
      mediaModels: { image: IMAGE_MODEL, video: VIDEO_MODEL },
      mp4Export: Boolean(ffmpegPath),
      projectModel: APP_MODEL,
    });
  });

  app.get('/api/models', async (_req, res) => {
    if (!ai) {
      return res.status(503).json({
        error: 'Gemini models are unavailable until GEMINI_API_KEY is configured on the server.',
      });
    }

    try {
      const models = await getAvailableChatModels();
      return res.json({
        models,
        defaultModel: getDefaultChatModel(models),
      });
    } catch (err) {
      console.error('[Vox Model Discovery Error]', err?.message || err);
      const status = Number(err?.status || err?.code);
      const message =
        status === 401 || status === 403
          ? 'Gemini authentication failed. Check the server API key.'
          : 'Vox could not list chat models available to this API key.';
      return res.status(status === 401 || status === 403 ? status : 502)
        .json({ error: message });
    }
  });

  app.post('/api/build-app', async (req, res) => {
    const prompt = req.body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Describe the web app you want to build.' });
    }
    if (prompt.length > MAX_APP_PROMPT_LENGTH) {
      return res.status(400).json({
        error: `App descriptions must be ${MAX_APP_PROMPT_LENGTH} characters or fewer.`,
      });
    }
    if (!ai) {
      return res.status(503).json({
        error: 'Project generation is unavailable until GEMINI_API_KEY is configured on the server.',
      });
    }
    if (!checkGenerationLimit(req, res, 'project')) return;

    try {
      const response = await ai.models.generateContent({
        model: APP_MODEL,
        contents: [{ parts: [{ text: prompt.trim() }] }],
        config: {
          responseMimeType: 'application/json',
          maxOutputTokens: 32768,
          temperature: 0.2,
          systemInstruction: `You are Vox Build, a senior full-stack web app engineer.
Create a complete, runnable web app project from the user's description.
Return only valid JSON with this exact shape:
{"name":"short project name","files":[{"path":"relative/file/path","content":"complete UTF-8 file contents"}]}

Implementation requirements:
- Deliver a polished, working app, not a plan, pseudocode, or TODO placeholders.
- Include a root index.html, package.json with a "dev" script, and README.md with setup/run instructions.
- Prefer a simple browser app using Vite, HTML, CSS, and JavaScript unless the requested features need a different web stack.
- Include all source files required to run the project. Keep the project to at most ${MAX_APP_FILES} text files and at most 1 MB total.
- Do not include node_modules, .git, binary data, lockfiles, or real credentials. Use .env.example and document required environment variables for any secrets.
- Do not create malware, credential theft, covert surveillance, unauthorized access, or exploit tooling; offer a safe alternative for those requests.
- Do not claim features that need a backend, paid service, or external credentials work unless the generated project includes a safe implementation and clearly documents those requirements.
- Use only relative paths in the files array. Escape JSON strings correctly.`,
        },
      });
      const rawText = response.text?.trim();
      if (!rawText) {
        return res.status(502).json({ error: 'Gemini returned no project files. Try a more specific description.' });
      }

      let project;
      try {
        const jsonText = rawText
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/, '');
        project = validateProject(JSON.parse(jsonText));
      } catch (err) {
        console.error('[Vox Project Validation Error]', err?.message || err);
        return res.status(502).json({
          error: `Vox could not package that project: ${err.message}`,
        });
      }

      const archive = createZip(project.name, project.files);
      const filename = `${project.name}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Project-Filename', filename);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(archive);
    } catch (err) {
      console.error('[Vox Project Generation Error]', err?.message || err);
      const status = Number(err?.status || err?.code);
      const message =
        status === 401 || status === 403
          ? 'Gemini authentication failed. Check the server API key and its app-generation access.'
          : status === 404
            ? `Project model "${APP_MODEL}" is unavailable. Set GEMINI_APP_MODEL to a supported text model.`
            : status === 429
              ? 'Gemini project-generation quota or rate limit reached. Try again later.'
              : 'Project generation failed. Please try again.';
      return res.status(status === 429 ? 429 : status === 401 || status === 403 ? status : 502)
        .json({ error: message });
    }
  });

  app.post('/api/media/image', async (req, res) => {
    const prompt = req.body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'A non-empty image prompt is required.' });
    }
    if (prompt.length > MAX_MEDIA_PROMPT_LENGTH) {
      return res.status(400).json({
        error: `Image prompts must be ${MAX_MEDIA_PROMPT_LENGTH} characters or fewer.`,
      });
    }
    if (!ai) {
      return res.status(503).json({
        error: 'Image generation is unavailable until GEMINI_API_KEY is configured on the server.',
      });
    }
    if (!checkGenerationLimit(req, res, 'image')) return;

    try {
      const response = await ai.models.generateContent({
        model: IMAGE_MODEL,
        contents: [{ parts: [{ text: prompt.trim() }] }],
        config: { responseModalities: ['TEXT', 'IMAGE'] },
      });
      const parts = response.candidates?.[0]?.content?.parts ?? [];
      const image = parts.find((part) => part.inlineData?.data)?.inlineData;

      if (!image) {
        return res.status(502).json({
          error: 'Gemini did not return an image. Try a different prompt.',
        });
      }

      return res.json({
        mimeType: image.mimeType || 'image/png',
        data: image.data,
        text: parts.map((part) => part.text).filter(Boolean).join('\n'),
      });
    } catch (err) {
      console.error('[Vox Image Generation Error]', err?.message || err);
      const status = Number(err?.status || err?.code);
      const message =
        status === 401 || status === 403
          ? 'Gemini authentication failed. Check the server API key and its image-generation access.'
          : status === 404
            ? `Image model "${IMAGE_MODEL}" is unavailable. Set GEMINI_IMAGE_MODEL to a supported image model.`
            : status === 429
              ? 'Gemini image-generation quota or rate limit reached. Try again later.'
              : 'Image generation failed. Please try again.';
      return res.status(status === 429 ? 429 : status === 401 || status === 403 ? status : 502)
        .json({ error: message });
    }
  });

  app.post('/api/media/video', async (req, res) => {
    const prompt = req.body?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'A non-empty video prompt is required.' });
    }
    if (prompt.length > MAX_MEDIA_PROMPT_LENGTH) {
      return res.status(400).json({
        error: `Video prompts must be ${MAX_MEDIA_PROMPT_LENGTH} characters or fewer.`,
      });
    }
    if (!ai) {
      return res.status(503).json({
        error: 'Video generation is unavailable until GEMINI_API_KEY is configured on the server.',
      });
    }
    if (!checkGenerationLimit(req, res, 'video')) return;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      clientClosed = !res.writableFinished;
    });

    const sendEvent = (payload) => {
      if (!clientClosed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      sendEvent({ type: 'status', text: 'Generating your video. This may take a few minutes…' });
      let operation = await videoAi.models.generateVideos({
        model: VIDEO_MODEL,
        source: { prompt: prompt.trim() },
      });
      const deadline = Date.now() + VIDEO_GENERATION_TIMEOUT_MS;

      while (!operation.done && Date.now() < deadline) {
        if (clientClosed) return;
        sendEvent({ type: 'status', text: 'Generating your video. This may take a few minutes…' });
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        operation = await videoAi.operations.getVideosOperation({ operation });
      }

      if (!operation.done) {
        sendEvent({ type: 'error', error: 'Video generation timed out. Please try again.' });
        return;
      }
      if (clientClosed) return;
      if (operation.error) {
        console.error('[Vox Video Operation Error]', operation.error);
        const quotaError =
          Number(operation.error.code) === 429 ||
          /quota|resource exhausted/i.test(String(operation.error.message || ''));
        sendEvent({
          type: 'error',
          error: quotaError
            ? 'Gemini video-generation quota reached. Check your Google AI usage and billing limits, then try again.'
            : 'Google could not complete this video generation. Check your video model access and quota, then try again.',
        });
        return;
      }

      const video = operation.response?.generatedVideos?.[0];
      if (!video) {
        sendEvent({ type: 'error', error: 'Gemini did not return a video. Try a different prompt.' });
        return;
      }

      const directory = await mkdtemp(path.join(os.tmpdir(), 'vox-video-'));
      const filePath = path.join(directory, 'generated.mp4');
      try {
        await videoAi.files.download({ file: video, downloadPath: filePath });
        const id = randomUUID();
        generatedVideos.set(id, { directory, filePath });
        const cleanup = setTimeout(() => {
          generatedVideos.delete(id);
          rm(directory, { recursive: true, force: true }).catch((err) => {
            console.error('[Vox Video Cleanup Error]', err?.message || err);
          });
        }, TEMP_VIDEO_TTL_MS);
        cleanup.unref?.();
        sendEvent({ type: 'done', url: `/api/media/video/${id}` });
      } catch (err) {
        await rm(directory, { recursive: true, force: true });
        throw err;
      }
    } catch (err) {
      console.error('[Vox Video Generation Error]', err?.message || err);
      const status = Number(err?.status || err?.code);
      const message =
        status === 401 || status === 403
          ? 'Gemini authentication failed. Check the server API key and its video-generation access.'
          : status === 404
            ? `Video model "${VIDEO_MODEL}" is unavailable. Set GEMINI_VIDEO_MODEL to a supported video model.`
            : status === 429
              ? 'Gemini video-generation quota or rate limit reached. Try again later.'
              : 'Video generation failed. Please try again.';
      sendEvent({ type: 'error', error: message });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // Turns a natural-language video description into a storyboard the in-browser
  // cinematic renderer can play. Text-only model call; no video API involved.
  app.post('/api/video/plan', async (req, res) => {
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return res.status(400).json({ error: 'A video description is required.' });
    if (prompt.length > MAX_MEDIA_PROMPT_LENGTH) {
      return res.status(400).json({
        error: `Descriptions must be ${MAX_MEDIA_PROMPT_LENGTH} characters or fewer.`,
      });
    }
    if (!ai) return res.status(503).json({ error: 'Storyboard planning needs the Gemini key.' });
    if (!checkGenerationLimit(req, res, 'plan')) return;

    const instruction = `You are a film director planning a short cinematic video that will be rendered by a procedural 2D animation engine (stylized, not photorealistic footage). Turn the user's description into 2 to 6 scenes. Reply with JSON only:
{"scenes":[{"environment":"cyber_city|space|tech|ai_character|nature|tunnel","camera":"push_in|pull_out|pan_left|pan_right|tilt_up|orbit|handheld","transition":"crossfade|glitch|flash|wipe|zoom","mood":"neon|warm|cold|matrix|mono","seconds":3,"title":"optional short on-screen title","caption":"optional subtitle line","imagePrompt":"one-sentence visual description of the scene's backdrop"}]}
Environments: cyber_city = rainy neon futuristic city; space = planets, nebula, stars; tech = holographic globe, data grids, digital lab; ai_character = a glowing android/AI face or robot; nature = mountains, sunrise, lake; tunnel = hyperspace or energy tunnel. Pick the closest match for each scene and vary camera moves and transitions.

User description:
"""${prompt}"""`;

    try {
      const models = await getAvailableChatModels();
      const model = getDefaultChatModel(models);
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: instruction }] }],
        config: { responseMimeType: 'application/json', temperature: 0.8, maxOutputTokens: 2048 },
      });
      const raw = String(response.text || '').replace(/^```(?:json)?\s*|\s*```$/g, '');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
        throw new Error('Planner returned no scenes.');
      }
      return res.json({ scenes: parsed.scenes.slice(0, 6) });
    } catch (err) {
      console.error('[Vox Video Plan Error]', err?.message || err);
      return res.status(502).json({ error: 'Could not plan scenes with the model.' });
    }
  });

  // Free MP4 export: converts the browser's WebM recording with ffmpeg.
  app.post(
    '/api/video/convert',
    express.raw({ type: ['video/webm', 'video/mp4', 'application/octet-stream'], limit: MAX_CONVERT_BYTES }),
    async (req, res) => {
      if (!ffmpegPath) {
        return res.status(501).json({ error: 'MP4 conversion is not available on this server.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length < 1024) {
        return res.status(400).json({ error: 'A video file is required.' });
      }
      if (!checkGenerationLimit(req, res, 'convert')) return;
      try {
        const mp4 = await convertToMp4(req.body);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'no-store');
        return res.send(mp4);
      } catch (err) {
        console.error('[Vox MP4 Convert Error]', err?.message || err);
        return res.status(502).json({ error: 'MP4 conversion failed.' });
      }
    }
  );

  app.get('/api/media/video/:id', async (req, res) => {
    const entry = generatedVideos.get(req.params.id);
    if (!entry) {
      return res.status(404).json({
        error: 'This generated video has expired. Generate it again to download it.',
      });
    }

    try {
      const video = await readFile(entry.filePath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', 'inline; filename="vox-video.mp4"');
      res.setHeader('Cache-Control', 'private, no-store');
      res.once('finish', () => {
        generatedVideos.delete(req.params.id);
        rm(entry.directory, { recursive: true, force: true }).catch((err) => {
          console.error('[Vox Video Cleanup Error]', err?.message || err);
        });
      });
      return res.send(video);
    } catch (err) {
      console.error('[Vox Video Read Error]', err?.message || err);
      generatedVideos.delete(req.params.id);
      return res.status(500).json({ error: 'The generated video could not be loaded.' });
    }
  });

  app.post('/api/chat', async (req, res) => {
    if (!ai) {
      return res.status(503).json({
        error:
          'Gemini API key is not configured on the server. Add GEMINI_API_KEY to your .env file and restart the server.',
      });
    }

    const { messages, model, mode } = req.body ?? {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required.' });
    }

    const history = messages
      .slice(-12)
      .filter(
        (m) =>
          m &&
          (m.role === 'user' || m.role === 'model') &&
          typeof m.text === 'string' &&
          m.text.trim().length > 0
      );

    if (history.some((message) => message.images !== undefined && !Array.isArray(message.images))) {
      return res.status(400).json({ error: 'Screenshot attachments must be an array.' });
    }

    const imageEntries = history.flatMap((message, messageIndex) =>
      message.role === 'user'
        ? (message.images || []).map((image) => ({ image, messageIndex }))
        : []
    ).slice(-MAX_SCREENSHOTS_PER_REQUEST);
    const imagesByMessage = new Map();
    let totalImageBytes = 0;

    for (const { image, messageIndex } of imageEntries) {
      if (
        !image ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType) ||
        typeof image.data !== 'string' ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)
      ) {
        return res.status(400).json({
          error: 'Screenshots must be valid PNG, JPEG, or WebP images.',
        });
      }

      const imageBytes = Buffer.byteLength(image.data, 'base64');
      const imageBuffer = Buffer.from(image.data, 'base64');
      const validSignature =
        image.mimeType === 'image/png'
          ? imageBuffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : image.mimeType === 'image/jpeg'
            ? imageBuffer[0] === 0xff &&
              imageBuffer[1] === 0xd8 &&
              imageBuffer[2] === 0xff
            : imageBuffer.length >= 12 &&
              imageBuffer.toString('ascii', 0, 4) === 'RIFF' &&
              imageBuffer.toString('ascii', 8, 12) === 'WEBP';
      if (
        imageBytes === 0 ||
        imageBytes > MAX_SCREENSHOT_BYTES ||
        totalImageBytes + imageBytes > MAX_SCREENSHOTS_TOTAL_BYTES ||
        !validSignature
      ) {
        return res.status(400).json({
          error: 'Screenshots must be valid images, each 4 MB or smaller and total no more than 16 MB.',
        });
      }
      totalImageBytes += imageBytes;
      const attachments = imagesByMessage.get(messageIndex) || [];
      attachments.push({ mimeType: image.mimeType, data: image.data });
      imagesByMessage.set(messageIndex, attachments);
    }

    const sanitizedHistory = history.map((message, index) => ({
      role: message.role,
      parts: [
        { text: message.text.slice(0, 4000) },
        ...(imagesByMessage.get(index) || []).map((image) => ({
          inlineData: image,
        })),
      ],
    }));

    if (
      sanitizedHistory.length === 0 ||
      sanitizedHistory[sanitizedHistory.length - 1].role !== 'user'
    ) {
      return res.status(400).json({
        error: 'The latest message must be a non-empty user message.',
      });
    }

    let availableModels;
    try {
      availableModels = await getAvailableChatModels();
    } catch (err) {
      console.error('[Vox Model Discovery Error]', err?.message || err);
      return res.status(502).json({
        error: 'Vox could not find a chat model available to this API key.',
      });
    }
    const defaultModel = getDefaultChatModel(availableModels);
    const selectedModel = availableModels.some((availableModel) => availableModel.id === model)
      ? model
      : defaultModel;

    const modeExtra = MODE_INSTRUCTIONS[mode] || MODE_INSTRUCTIONS.general;
    const systemInstruction = `${BASE_SYSTEM_INSTRUCTION}\n\nActive focus mode:\n${modeExtra}`;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let clientClosed = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
      }
    });

    const sendEvent = (payload) => {
      if (!clientClosed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const requestConfig = {
        contents: sanitizedHistory,
        config: {
          systemInstruction,
          maxOutputTokens: 4096,
          temperature:
            mode === 'coding' ? 0.35 : mode === 'brainstorm' ? 0.9 : 0.7,
        },
      };
      const failedModels = new Set();
      const alternativeModels = availableModels.filter(
        (availableModel) => availableModel.id !== selectedModel
      );
      const preferredFallbackModel = getDefaultChatModel(alternativeModels);
      const fallbackModels = alternativeModels.sort(
        (a, b) =>
          Number(b.id === preferredFallbackModel) -
          Number(a.id === preferredFallbackModel)
      );
      let activeModel = selectedModel;
      let responseStream;
      let lastModelError;

      for (const candidate of [selectedModel, ...fallbackModels.map(({ id }) => id)]) {
        activeModel = candidate;
        try {
          responseStream = await ai.models.generateContentStream({
            ...requestConfig,
            model: activeModel,
          });
          break;
        } catch (err) {
          if (![404, 429].includes(Number(err?.status || err?.code))) throw err;
          failedModels.add(activeModel);
          lastModelError = err;
        }
      }

      if (!responseStream) throw lastModelError;
      if (failedModels.size > 0) {
        cachedChatModels = availableModels.filter(
          (availableModel) => !failedModels.has(availableModel.id)
        );
        chatModelsExpiresAt = Date.now() + MODEL_LIST_CACHE_MS;
      }
      for await (const chunk of responseStream) {
        if (clientClosed) break;
        const delta = chunk.text;
        if (delta) {
          sendEvent({ type: 'delta', text: delta });
        }
      }

      sendEvent({ type: 'done' });
    } catch (err) {
      console.error('[Vox API Error]', err?.message || err);

      const status = err?.status || err?.code;
      let friendlyMessage =
        'Something went wrong while generating a response. Please try again.';

      if (status === 401 || status === 403) {
        friendlyMessage =
          'Authentication failed. Please check that GEMINI_API_KEY in .env is valid.';
      } else if (status === 429) {
        friendlyMessage =
          'Rate limit reached. Please wait a moment before sending another message.';
      } else if (status === 404) {
        friendlyMessage = `No available chat model could be used. The API key may not have access to any listed models.`;
      }

      sendEvent({ type: 'error', error: friendlyMessage });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.get('*', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  return { app, configured: Boolean(ai) };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const { app, configured } = createApp();
  app.listen(PORT, () => {
    console.log(`\n✨ Vox AI Assistant running at http://localhost:${PORT}`);
    if (!configured) {
      console.warn(
        '⚠️  GEMINI_API_KEY is not set. Add it to .env to enable live AI responses.\n'
      );
    }
  });
  }
