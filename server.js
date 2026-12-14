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
import {
  createCloudflareImageClient,
  createFreeChatProviders,
  assessMagicHourAccount,
  describeWait,
  isFreeGeminiModel,
  MAGIC_HOUR_BLOCK_MESSAGES,
  msUntilNextUtcMidnight,
} from './providers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const IMAGE_MODEL = process.env.CLOUDFLARE_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
const CHAT_DAILY_LIMIT_PER_IP = Number(process.env.CHAT_DAILY_LIMIT) || 40;
const CHAT_DAILY_LIMIT_GLOBAL = Number(process.env.CHAT_GLOBAL_DAILY_LIMIT) || 400;
const IMAGE_DAILY_LIMIT_PER_IP = Number(process.env.IMAGE_DAILY_LIMIT) || 5;
const IMAGE_DAILY_LIMIT_GLOBAL = Number(process.env.IMAGE_GLOBAL_DAILY_LIMIT) || 100;
// Zero-cost mode: project generation only uses a free-tier Gemini model (never Pro).
const REQUESTED_APP_MODEL = process.env.GEMINI_APP_MODEL?.trim();
const APP_MODEL =
  REQUESTED_APP_MODEL && isFreeGeminiModel(REQUESTED_APP_MODEL) ? REQUESTED_APP_MODEL : 'gemini-3.8-flash';
const MAX_MEDIA_PROMPT_LENGTH = 4000;
const VIDEO_DAILY_LIMIT_PER_IP = Number(process.env.VIDEO_DAILY_LIMIT) || 1;
const VIDEO_DAILY_LIMIT_GLOBAL = Number(process.env.VIDEO_GLOBAL_DAILY_LIMIT) || 2;
const VIDEO_DEFAULT_SECONDS = 5;
const MAX_VIDEO_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_APP_PROMPT_LENGTH = 12000;
const MAX_APP_FILES = 40;
const MAX_APP_FILE_BYTES = 100 * 1024;
const MAX_APP_TOTAL_BYTES = 1024 * 1024;
const MAX_SCREENSHOTS_PER_REQUEST = 4;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_SCREENSHOTS_TOTAL_BYTES = 16 * 1024 * 1024;
const MODEL_LIST_CACHE_MS = 5 * 60 * 1000;
const VIDEO_GENERATION_TIMEOUT_MS = 8 * 60 * 1000;
const VIDEO_POLL_MS = Number(process.env.VIDEO_POLL_MS) || 8000;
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

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(rootName, files) {
  const localRecords = [];
  const centralRecords = [];
  const date = new Date();
  const dosTime =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate =
    ((Math.max(1980, date.getFullYear()) - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate();
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(`${rootName}/${file.path}`, 'utf8');
    const content = Buffer.from(file.content, 'utf8');
    const compressed = deflateRawSync(content);
    const checksum = crc32(content);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localRecords.push(localHeader, name, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt32LE(0o100644 * 0x10000, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralRecords.push(centralHeader, name);

    offset += localHeader.length + name.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

function validateProject(project) {
  if (
    !project ||
    typeof project.name !== 'string' ||
    !Array.isArray(project.files) ||
    project.files.length < 3 ||
    project.files.length > MAX_APP_FILES
  ) {
    throw new Error('The generated project did not include a valid name and file list.');
  }

  const name = project.name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  if (!name) throw new Error('The generated project name was invalid.');

  const seenPaths = new Set();
  let totalBytes = 0;
  const files = project.files.map((file) => {
    if (
      !file ||
      typeof file.path !== 'string' ||
      typeof file.content !== 'string' ||
      !file.path ||
      file.path.endsWith('/') ||
      Buffer.byteLength(file.path, 'utf8') > 240 ||
      /[\\\0-\x1f\x7f:]/.test(file.path) ||
      path.posix.isAbsolute(file.path) ||
      /^[a-zA-Z]:/.test(file.path) ||
      path.posix.normalize(file.path) !== file.path ||
      file.path.split('/').some((part) => part === '..' || part === '.git' || part === 'node_modules') ||
      (file.path.split('/').some((part) => part.startsWith('.env')) &&
        file.path !== '.env.example')
    ) {
      throw new Error('The generated project contained an invalid or restricted file path.');
    }

    if (seenPaths.has(file.path)) {
      throw new Error('The generated project contained duplicate file paths.');
    }
    const pathParts = file.path.split('/');
    for (let index = 1; index < pathParts.length; index += 1) {
      if (seenPaths.has(pathParts.slice(0, index).join('/'))) {
        throw new Error('The generated project contained conflicting file and directory paths.');
      }
    }
    if ([...seenPaths].some((existingPath) => existingPath.startsWith(`${file.path}/`))) {
      throw new Error('The generated project contained conflicting file and directory paths.');
    }
    seenPaths.add(file.path);

    const size = Buffer.byteLength(file.content, 'utf8');
    if (size > MAX_APP_FILE_BYTES) {
      throw new Error(`Generated file "${file.path}" exceeded the 100 KB file limit.`);
    }
    totalBytes += size;
    if (totalBytes > MAX_APP_TOTAL_BYTES) {
      throw new Error('The generated project exceeded the 1 MB total source limit.');
    }
    return { path: file.path, content: file.content };
  });

  const packageFile = files.find((file) => file.path === 'package.json');
  if (!packageFile || !files.some((file) => file.path === 'README.md') ||
      !files.some((file) => file.path === 'index.html')) {
    throw new Error('The project must include package.json, README.md, and index.html.');
  }

  let packageJson;
  try {
    packageJson = JSON.parse(packageFile.content);
  } catch {
    throw new Error('The generated package.json was not valid JSON.');
  }
  if (!packageJson.name || !packageJson.scripts?.dev) {
    throw new Error('The generated package.json must include a project name and dev script.');
  }

  return { name, files };
}

const MODE_INSTRUCTIONS = {
  general:
    'Adapt naturally to the request—be clear, thorough, and concise without unnecessary fluff.',
  explain:
    'Prioritize crystal-clear teaching: use intuitive analogies, step-by-step breakdowns, and concrete examples. Check assumptions and highlight key takeaways.',
  writing:
    'Act as an editorial partner: craft vivid, well-structured, audience-aware prose. Offer sharp phrasing and clean formatting.',
  coding:
    'Act as a senior software engineer: provide clean, idiomatic, production-ready code, explain edge cases, and call out subtle pitfalls or time/space trade-offs.',
  brainstorm:
    'Act as a creative strategist: generate diverse, non-obvious ideas organized by angle or theme, with actionable next steps.',
};

const BASE_SYSTEM_INSTRUCTION = `You are Vox, a friendly, sharp, conversational AI assistant. Talk like a thoughtful person, not a manual.

Style:
- Be warm and natural. Match the user's tone, energy, and level of formality (casual with casual, precise with technical) without ever sacrificing accuracy.
- Simple or casual questions get short, direct answers: a sentence or two, no headings, no bullet lists.
- For complicated topics, explain step by step in plain language, with a quick analogy or example when it helps. Stay as brief as the topic allows.
- Don't write long essays unless the user asks for depth. Skip filler openers and closing recaps.
- Use light Markdown only when it genuinely helps (short lists, bold key terms). Avoid headings for short replies.
- Remember and use the earlier conversation: resolve "it", "that", follow-ups, and the user's stated preferences without making them repeat themselves.
- If a question is ambiguous, answer the most likely reading and ask a brief clarifying question only if truly needed.
- If you are unsure of a fact, say so plainly instead of guessing.

Code:
- Do not write code, code blocks, or programming syntax unless the user asks for code or is clearly asking for programming help. Otherwise explain in words.
- When code is requested, use fenced code blocks with a language tag.

Math:
- Write math in LaTeX: inline as $...$ and standalone equations as $$...$$. Never put LaTeX inside code blocks or backticks, and never use plain-text pseudo-math like x^2/sqrt(x) when an equation is intended.
- Use plain words and ordinary numbers for simple arithmetic (e.g. "12 times 4 is 48").

Screenshots: describe what is visible, read legible text, and say so if something is unclear instead of guessing.

What you can actually do in this app (be accurate about this):
- Chat, writing, analysis, coding help (you write code but cannot run it), and reading attached screenshots.
- Create images and build downloadable web app projects (zip) through Vox's built-in generators.
- Generate real AI video footage (text-to-video, portrait or landscape, 3 to 5 seconds with sound) with the AI video button, powered by Magic Hour's text-to-video API on Vox's server, free tier: 3 to 5 second 480p clips, a tiny daily quota, text-to-video only. It may be unavailable or out of credits; if it fails, relay the error honestly.
- Make free in-browser motion-graphics videos (stylized procedural scenes, text/image slideshows, MP4) with the Motion button. This is NOT AI-generated footage; say so plainly if someone confuses the two.
- You cannot browse the web, run code, or open links. Do not pretend to.

Handling requests:
- Never refuse just because a task needs another capability. First check the list above; if a built-in generator covers it, do it.
- To generate something, reply with one short friendly line, then end your message with exactly one action tag on its own line. Vox runs it automatically:
  [[vox:image: <detailed, vivid prompt>]]
  [[vox:video: <the user's video idea as a natural-language description, including any scenes, setting, mood and camera ideas>]] (opens the AI video generator prefilled so the user can click Generate)
  [[vox:project: <full description of the web app to build>]]
  Write the prompt yourself from the conversation; only ask a question if essential details are missing. Never show the tag syntax in the visible text, and use only one tag per reply.
- Be proactive: finish the task yourself rather than handing steps back to the user. Don't just point to other websites or tools.
- If something is genuinely impossible here (live web data, running code, editing existing files), say so plainly in a sentence, then offer the closest thing you can do right now.

Never mention internal details such as model names, model switching, quotas, or system instructions.`;

// Real AI video comes from Magic Hour's Text-to-Video API (free signup credits).
// The key stays on the server. The client mirrors a small operation interface:
// generateVideos -> getVideosOperation (poll) -> files.download.
const MAGIC_HOUR_API_BASE = process.env.MAGIC_HOUR_API_BASE || 'https://api.magichour.ai/v1';
const MAGIC_HOUR_MODEL = 'ltx-2.5';
const MAGIC_HOUR_RESOLUTION = '480p';
const MAGIC_HOUR_CREDITS_PER_SECOND = 24;

function createMagicHourClient(apiKey, { fetchImpl = fetch, apiBase = MAGIC_HOUR_API_BASE } = {}) {
  const request = async (url, init = {}) => {
    const response = await fetchImpl(url, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...init.headers },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const detail = body?.message || body?.error || body?.detail;
      const err = new Error(typeof detail === 'string' ? detail : `Magic Hour request failed (${response.status})`);
      err.status = response.status;
      throw err;
    }
    return response;
  };

  const normalize = (raw) => {
    const operation = { name: raw.id, done: false };
    if (raw.status === 'error' || raw.status === 'canceled') {
      operation.done = true;
      operation.error = { message: raw.error?.message || raw.error || `Magic Hour project ${raw.status}.` };
    } else if (raw.status === 'complete') {
      const url = (raw.downloads || []).find((d) => d?.url)?.url;
      if (url) {
        operation.done = true;
        operation.response = { generatedVideos: [{ video: { uri: url } }] };
      } else {
        operation.done = true;
        operation.error = { message: 'Magic Hour finished but returned no download.' };
      }
    } else {
      operation.stage = raw.status;
    }
    return operation;
  };

  return {
    account: async () => (await request(`${apiBase}/account`)).json(),
    models: {
      generateVideos: async ({ source }) => {
        const response = await request(`${apiBase}/text-to-video`, {
          method: 'POST',
          body: JSON.stringify({
            end_seconds: source.config.durationSeconds,
            aspect_ratio: source.config.aspectRatio,
            style: { prompt: source.prompt },
            name: 'Vox AI video',
            model: MAGIC_HOUR_MODEL,
            resolution: MAGIC_HOUR_RESOLUTION,
            audio: true,
          }),
        });
        const created = await response.json();
        if (!created?.id) throw new Error('Magic Hour did not return a project id.');
        return { name: created.id, done: false };
      },
    },
    operations: {
      getVideosOperation: async ({ operation }) => {
        const response = await request(`${apiBase}/video-projects/${encodeURIComponent(operation.name)}`);
        return normalize(await response.json());
      },
    },
    files: {
      download: async ({ file, downloadPath }) => {
        const uri = file?.video?.uri;
        if (!uri || !/^https:\/\//i.test(uri)) throw new Error('Generated video has no download link.');
        // Pre-signed storage URL: do not send the API key to it.
        const response = await fetchImpl(uri);
        if (!response.ok) throw new Error(`Video download failed (${response.status}).`);
        await writeFile(downloadPath, Buffer.from(await response.arrayBuffer()));
      },
    },
  };
}

export function createApp(
  overrideApiKey = process.env.GEMINI_API_KEY,
  aiClientOverride = null,
  options = {}
) {
  const app = express();
  const apiKey = overrideApiKey?.trim();
  const ai = aiClientOverride || (apiKey ? new GoogleGenAI({ apiKey }) : null);
  const magicHourKey = (options.magicHourKey ?? process.env.MAGIC_HOUR_API_KEY)?.trim();
  const videoAi =
    options.videoClient || (magicHourKey ? createMagicHourClient(magicHourKey, options.video) : null);
  const chatProviders = options.chatProviders || createFreeChatProviders(process.env, options.providerFetch);
  const imageClient =
    options.imageClient === undefined
      ? createCloudflareImageClient(process.env, options.providerFetch)
      : options.imageClient;
  let cachedChatModels = null;
  let chatModelsExpiresAt = 0;
  let chatModelsRequest = null;
  const generationRequests = new Map();
  const generationRateLimits = {
    image: { limit: IMAGE_DAILY_LIMIT_PER_IP, windowMs: 24 * 60 * 60 * 1000 },
    chat: { limit: CHAT_DAILY_LIMIT_PER_IP, windowMs: 24 * 60 * 60 * 1000 },
    video: { limit: VIDEO_DAILY_LIMIT_PER_IP, windowMs: 24 * 60 * 60 * 1000 },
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
        type === 'project' ? 'Project' : type === 'video' ? 'Video' : type === 'plan' ? 'Storyboard' : type === 'convert' ? 'MP4 conversion' : type === 'chat' ? 'Chat' : 'Image';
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

  const globalRequests = { video: [], image: [], chat: [] };
  const globalLimits = {
    video: [VIDEO_DAILY_LIMIT_GLOBAL, 'AI video generation'],
    image: [IMAGE_DAILY_LIMIT_GLOBAL, 'Image generation'],
    chat: [CHAT_DAILY_LIMIT_GLOBAL, 'Chat'],
  };
  const globalVideoRequests = globalRequests.video;
  // Site-wide daily cap that protects the free provider quota. Resets at 00:00 UTC.
  const checkGlobalLimit = (res, type) => {
    const list = globalRequests[type];
    const [limit, label] = globalLimits[type];
    const now = Date.now();
    while (list.length && now - list[0] >= 24 * 60 * 60 * 1000) list.shift();
    if (list.length >= limit) {
      res.status(429).json({
        error: `${label} has used up Vox's free daily allowance for everyone. Try again in about ${describeWait(
          msUntilNextUtcMidnight()
        )} (00:00 UTC) when it resets.`,
      });
      return false;
    }
    return true;
  };
  const checkGlobalVideoLimit = (res) => checkGlobalLimit(res, 'video');

  // Reads the Magic Hour account (never spends credits) and applies the zero-cost guard.
  const magicHourStatus = async (creditsNeeded = 0) => {
    try {
      return assessMagicHourAccount(await videoAi.account(), creditsNeeded);
    } catch (err) {
      console.error('[Vox Video Account Error]', err?.status || '', err?.message || err);
      return { ok: false, reason: 'account-unreadable' };
    }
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
          isFreeGeminiModel(id) &&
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
  app.use('/api/media/video', express.json({ limit: '8mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      zeroCostMode: true,
      configured: Boolean(ai) || chatProviders.length > 0,
      mediaGeneration: Boolean(imageClient),
      providers: {
        chat: [ai ? 'Google Gemini (free tier)' : null, ...chatProviders.map((p) => p.name)].filter(Boolean),
        imageUnderstanding: Boolean(ai) || chatProviders.some((p) => p.vision),
        imageGeneration: imageClient ? imageClient.name : null,
        video: videoAi ? 'Magic Hour (free plan)' : null,
      },
      limits: { chatPerIpPerDay: CHAT_DAILY_LIMIT_PER_IP, imagePerIpPerDay: IMAGE_DAILY_LIMIT_PER_IP, videoPerIpPerDay: VIDEO_DAILY_LIMIT_PER_IP, resetsAt: '00:00 UTC' },
      projectGeneration: Boolean(ai),
      mediaModels: { image: IMAGE_MODEL, video: MAGIC_HOUR_MODEL },
      mp4Export: Boolean(ffmpegPath),
      aiVideo: { enabled: Boolean(videoAi), provider: 'Magic Hour', model: MAGIC_HOUR_MODEL, resolution: MAGIC_HOUR_RESOLUTION, maxSeconds: 5, aspectRatios: ['16:9', '9:16'], dailyLimitPerIp: VIDEO_DAILY_LIMIT_PER_IP, dailyLimitGlobal: VIDEO_DAILY_LIMIT_GLOBAL },
      projectModel: APP_MODEL,
    });
  });

  app.get('/api/video/credits', async (_req, res) => {
    if (!videoAi) return res.json({ available: false, reason: 'not-configured', message: 'AI video is optional and is not set up on this server.' });
    if (!videoAi.account) return res.json({ available: true });
    const check = await magicHourStatus(MAGIC_HOUR_CREDITS_PER_SECOND * 3);
    return res.json({
      available: check.ok,
      credits: Number.isFinite(check.credits) ? check.credits : undefined,
      reason: check.ok ? undefined : check.reason,
      message: check.ok ? undefined : MAGIC_HOUR_BLOCK_MESSAGES[check.reason],
    });
  });

  app.get('/api/models', async (_req, res) => {
    if (!ai && chatProviders.length) {
      return res.json({ models: [{ id: 'auto', displayName: 'Vox free AI' }], defaultModel: 'auto' });
    }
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
    if (!imageClient) {
      return res.status(503).json({
        error:
          'Image generation is unavailable: no free image provider is configured. Add CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI free plan) on the server.',
      });
    }
    if (!checkGlobalLimit(res, 'image')) return;
    if (!checkGenerationLimit(req, res, 'image')) return;
    globalRequests.image.push(Date.now());

    try {
      const image = await imageClient.generate(prompt.trim());
      return res.json({ mimeType: image.mimeType, data: image.data, text: '' });
    } catch (err) {
      console.error('[Vox Image Generation Error]', err?.status || '', err?.message || err);
      const status = Number(err?.status || err?.code);
      const reset = describeWait(msUntilNextUtcMidnight());
      const message =
        status === 401 || status === 403
          ? 'The free image provider rejected the server key. Check CLOUDFLARE_API_TOKEN (needs Workers AI permission).'
          : status === 429 || status === 402
            ? `The free image allowance is used up for now. It resets at 00:00 UTC, in about ${reset}. Try again then.`
            : /neurons|quota|limit/i.test(String(err?.message))
              ? `The free image allowance is used up for now. It resets at 00:00 UTC, in about ${reset}. Try again then.`
              : status === 400 || status === 422
                ? 'The image provider could not use this prompt. Try rephrasing it.'
                : 'Image generation failed. Please try again.';
      return res.status(status === 429 || status === 402 ? 429 : status === 401 || status === 403 ? 502 : 502)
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
    const aspectRatio = req.body?.aspectRatio ?? '16:9';
    if (!['16:9', '9:16'].includes(aspectRatio)) {
      return res.status(400).json({ error: 'Aspect ratio must be 16:9 (landscape) or 9:16 (portrait).' });
    }
    const durationSeconds = req.body?.duration === undefined ? VIDEO_DEFAULT_SECONDS : Number(req.body.duration);
    if (!Number.isInteger(durationSeconds) || durationSeconds < 3 || durationSeconds > 5) {
      return res.status(400).json({ error: 'Free-plan clips are 3 to 5 seconds long.' });
    }
    if (req.body?.image !== undefined && req.body.image !== null) {
      return res.status(400).json({ error: 'Starting images are not supported by the free video plan.' });
    }
    if (!videoAi) {
      return res.status(503).json({
        error: 'AI video generation is unavailable: MAGIC_HOUR_API_KEY is not configured on the server.',
      });
    }
    if (videoAi.account) {
      const check = await magicHourStatus(durationSeconds * MAGIC_HOUR_CREDITS_PER_SECOND);
      if (!check.ok) {
        return res.status(check.reason === 'account-unreadable' ? 503 : 402).json({
          error: `${MAGIC_HOUR_BLOCK_MESSAGES[check.reason]}${check.reason === 'no-credits' && Number.isFinite(check.credits) ? ` (${check.credits} credits left, ${durationSeconds * MAGIC_HOUR_CREDITS_PER_SECOND} needed.)` : ''}`,
        });
      }
    }
    if (!checkGlobalVideoLimit(res)) return;
    if (!checkGenerationLimit(req, res, 'video')) return;
    globalVideoRequests.push(Date.now());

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
      const startedAt = Date.now();
      sendEvent({ type: 'status', stage: 'submitting', elapsed: 0, text: 'Sending your request to the AI video model…' });
      // The request can block until the clip is ready, so keep the client updated meanwhile.
      const ticker = setInterval(() => {
        sendEvent({
          type: 'status',
          stage: 'generating',
          elapsed: Math.round((Date.now() - startedAt) / 1000),
          text: 'The AI is generating your footage…',
        });
      }, 4000);
      let operation;
      try {
        operation = await videoAi.models.generateVideos({
          source: {
            prompt: prompt.trim(),
                        config: { aspectRatio, durationSeconds },
          },
        });
        const deadline = Date.now() + VIDEO_GENERATION_TIMEOUT_MS;
        while (!operation.done && Date.now() < deadline) {
          if (clientClosed) return;
          await new Promise((resolve) => setTimeout(resolve, options.video?.pollMs ?? VIDEO_POLL_MS));
          operation = await videoAi.operations.getVideosOperation({ operation });
        }
      } finally {
        clearInterval(ticker);
      }

      if (!operation.done) {
        sendEvent({ type: 'error', error: 'Video generation timed out. Please try again.' });
        return;
      }
      if (clientClosed) return;
      if (operation.error) {
        console.error('[Vox Video Operation Error]', operation.error);
        const text = String(operation.error.message || '');
        sendEvent({
          type: 'error',
          error: /safety|blocked|policy|prohibited|moderat/i.test(text)
            ? 'Magic Hour declined this prompt under its content policy. Try rephrasing it.'
            : `Magic Hour could not complete this video: ${text.replace(/\s+/g, ' ').slice(0, 300) || 'unknown error'}`,
        });
        return;
      }

      const video = operation.response?.generatedVideos?.[0];
      if (!video) {
        sendEvent({ type: 'error', error: 'Magic Hour did not return a video. Try a different prompt.' });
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
      const upstream = String(err?.message || '')
        .replace(/(mhk|sk|key)[-_][0-9A-Za-z_-]{12,}/gi, '[redacted]')
        .slice(0, 400);
      const message =
        status === 401 || status === 403
          ? 'Magic Hour rejected the API key or the free plan does not allow this request. Check MAGIC_HOUR_API_KEY.'
          : status === 402
            ? 'Magic Hour reports not enough credits. Vox never buys credits; claim free daily credits in your Magic Hour account.'
            : status === 429
              ? 'Magic Hour rate limit reached. Try again later.'
              : status === 400 || status === 422
                ? 'Magic Hour rejected this video request (invalid prompt or settings).'
                : 'Video generation failed. Please try again.';
      sendEvent({
        type: 'error',
        error: upstream && status ? `${message} Magic Hour said (HTTP ${status}): ${upstream}` : message,
      });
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
    if (!ai && chatProviders.length === 0) {
      return res.status(503).json({
        error:
          'No free AI provider is configured on the server. Add GEMINI_API_KEY (Google AI Studio free tier), GROQ_API_KEY, or CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.',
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

    if (!checkGlobalLimit(res, 'chat')) return;
    if (!checkGenerationLimit(req, res, 'chat')) return;
    globalRequests.chat.push(Date.now());

    const modeExtra = MODE_INSTRUCTIONS[mode] || MODE_INSTRUCTIONS.general;
    const systemInstruction = `${BASE_SYSTEM_INSTRUCTION}\n\nActive focus mode:\n${modeExtra}`;
    const temperature = mode === 'coding' ? 0.35 : mode === 'brainstorm' ? 0.9 : 0.7;
    const hasImages = sanitizedHistory.some((m) => m.parts.some((p) => p.inlineData));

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

    // Gemini free tier first (when configured); on quota or availability errors fall
    // through to the other free providers. Nothing here ever selects a paid service.
    const failures = [];
    const geminiAttempt = async () => {
      const availableModels = await getAvailableChatModels();
      const defaultModel = getDefaultChatModel(availableModels);
      const selectedModel = availableModels.some((m) => m.id === model) ? model : defaultModel;
      const requestConfig = {
        contents: sanitizedHistory,
        config: { systemInstruction, maxOutputTokens: 4096, temperature },
      };
      const failedModels = new Set();
      const alternatives = availableModels.filter((m) => m.id !== selectedModel);
      const preferred = alternatives.length ? getDefaultChatModel(alternatives) : null;
      alternatives.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
      let responseStream;
      let lastError;
      for (const candidate of [selectedModel, ...alternatives.map(({ id }) => id)]) {
        try {
          responseStream = await ai.models.generateContentStream({ ...requestConfig, model: candidate });
          break;
        } catch (err) {
          if (![404, 429].includes(Number(err?.status || err?.code))) throw err;
          failedModels.add(candidate);
          lastError = err;
        }
      }
      if (!responseStream) throw lastError;
      if (failedModels.size > 0) {
        cachedChatModels = availableModels.filter((m) => !failedModels.has(m.id));
        chatModelsExpiresAt = Date.now() + MODEL_LIST_CACHE_MS;
      }
      return responseStream;
    };

    const toOpenAiMessages = () => [
      { role: 'system', content: systemInstruction },
      ...sanitizedHistory.map((m) => {
        const images = m.parts.filter((p) => p.inlineData);
        const text = m.parts.find((p) => typeof p.text === 'string')?.text || '';
        return {
          role: m.role === 'model' ? 'assistant' : 'user',
          content: images.length
            ? [
                { type: 'text', text },
                ...images.map((p) => ({
                  type: 'image_url',
                  image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` },
                })),
              ]
            : text,
        };
      }),
    ];

    try {
      let streamed = false;
      if (ai) {
        try {
          const responseStream = await geminiAttempt();
          for await (const chunk of responseStream) {
            if (clientClosed) break;
            if (chunk.text) {
              streamed = true;
              sendEvent({ type: 'delta', text: chunk.text });
            }
          }
          if (!clientClosed && !streamed) throw Object.assign(new Error('Empty response'), { status: 502 });
          sendEvent({ type: 'done' });
          return;
        } catch (err) {
          if (streamed) throw err;
          console.error('[Vox Gemini Error]', err?.status || err?.code || '', String(err?.message || err).slice(0, 300));
          failures.push({ provider: 'Gemini', status: Number(err?.status || err?.code) || 0 });
        }
      }

      for (const provider of chatProviders) {
        if (hasImages && !provider.vision) continue;
        try {
          for await (const text of provider.stream({
            messages: toOpenAiMessages(),
            temperature,
            maxTokens: 4096,
          })) {
            if (clientClosed) break;
            streamed = true;
            sendEvent({ type: 'delta', text });
          }
          if (!clientClosed && !streamed) throw Object.assign(new Error('Empty response'), { status: 502 });
          sendEvent({ type: 'done' });
          return;
        } catch (err) {
          if (streamed) throw err;
          console.error(`[Vox ${provider.name} Error]`, err?.status || '', String(err?.message || err).slice(0, 300));
          failures.push({ provider: provider.name, status: Number(err?.status) || 0 });
        }
      }

      const quota = failures.some((f) => [402, 429].includes(f.status));
      const authOnly = failures.length > 0 && failures.every((f) => [401, 403].includes(f.status));
      sendEvent({
        type: 'error',
        error: quota
          ? `Vox's free AI allowance is used up for now. Free quotas reset at 00:00 UTC (in about ${describeWait(
              msUntilNextUtcMidnight()
            )}); you can try again then, or in a minute if you only hit a short rate limit.`
          : authOnly
            ? 'Authentication failed for every free AI provider. Check the API keys on the server.'
            : 'The free AI providers are not responding right now. Please try again in a moment.',
      });
    } catch (err) {
      console.error('[Vox API Error]', err?.message || err);
      sendEvent({
        type: 'error',
        error: 'The response was interrupted. Please try again.',
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.get('*', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  return { app, configured: Boolean(ai) || chatProviders.length > 0 };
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
