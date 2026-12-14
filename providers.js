// Free-tier AI providers used by Vox AI besides Gemini. Every provider here has a
// no-card free allowance; none of them is ever configured to spend money. Keys are
// read on the server only.

export class ProviderError extends Error {
  constructor(message, status, retryAfterSeconds) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const readError = async (response, name) => {
  const body = await response.json().catch(() => ({}));
  const detail = body?.error?.message || body?.errors?.[0]?.message || body?.message || body?.error;
  const retry = Number(response.headers.get('retry-after'));
  return new ProviderError(
    `${name}: ${typeof detail === 'string' ? detail.slice(0, 300) : `HTTP ${response.status}`}`,
    response.status,
    Number.isFinite(retry) && retry > 0 ? retry : undefined
  );
};

// OpenAI-compatible streaming chat (Groq and Cloudflare Workers AI both speak it).
export function createChatProvider({ name, url, apiKey, model, vision, fetchImpl = fetch }) {
  return {
    name,
    vision: Boolean(vision),
    async *stream({ messages, temperature, maxTokens, signal }) {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, stream: true }),
        signal,
      });
      if (!response.ok) throw await readError(response, name);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const text = JSON.parse(data).choices?.[0]?.delta?.content;
            if (text) yield text;
          } catch {
            /* ignore keep-alive or partial lines */
          }
        }
      }
    },
  };
}

// ZERO-COST MODE (always on): only models on these allowlists can be used. A
// model named in an env var that is not listed is ignored, so a typo or a paid
// model can never be selected. Every listed model is inside its provider's free
// allowance (Groq free plan, Cloudflare Workers AI free 10,000 neurons/day).
export const FREE_MODELS = {
  groq: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  cloudflareChat: [
    '@cf/meta/llama-4-scout-17b-16e-instruct',
    '@cf/google/gemma-3-12b-it',
    '@cf/meta/llama-3.2-11b-vision-instruct',
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
  ],
  cloudflareImage: ['@cf/black-forest-labs/flux-1-schnell', '@cf/black-forest-labs/flux-2-klein-4b'],
};
// Gemini API models that have a free tier (text/vision). Pro, image, video, TTS and
// other paid-only models never match.
export const isFreeGeminiModel = (id) =>
  /^gemini-[\d.]+-flash(-lite)?(-preview)?$/.test(id) ||
  /^gemini-flash(-lite)?-latest$/.test(id) ||
  /^gemma-/.test(id);

const pickFree = (list, requested, fallback, label) => {
  if (!requested) return fallback;
  if (list.includes(requested)) return requested;
  console.warn(`[Vox zero-cost] ${label} "${requested}" is not on the free-model allowlist; using ${fallback}.`);
  return fallback;
};

export function createFreeChatProviders(env = process.env, fetchImpl = fetch) {
  const providers = [];
  const cfAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const groqKey = env.GROQ_API_KEY?.trim();
  if (groqKey) {
    providers.push(
      createChatProvider({
        name: 'Groq',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        apiKey: groqKey,
        model: pickFree(FREE_MODELS.groq, env.GROQ_MODEL, 'qwen/qwen3.8-27b', 'GROQ_MODEL'),
        vision: true,
        fetchImpl,
      })
    );
  }
  if (cfAccount && cfToken) {
    providers.push(
      createChatProvider({
        name: 'Cloudflare Workers AI',
        url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccount)}/ai/v1/chat/completions`,
        apiKey: cfToken,
        model: pickFree(FREE_MODELS.cloudflareChat, env.CLOUDFLARE_CHAT_MODEL, '@cf/meta/llama-4-scout-17b-16e-instruct', 'CLOUDFLARE_CHAT_MODEL'),
        vision: true,
        fetchImpl,
      })
    );
  }
  return providers;
}

// Cloudflare Workers AI FLUX.1 [schnell]: real text-to-image, inside the free
// 10,000 neurons per day allowance (about 170 images at 1024x1024, 4 steps).
export function createCloudflareImageClient(env = process.env, fetchImpl = fetch) {
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !token) return null;
  const model = pickFree(FREE_MODELS.cloudflareImage, env.CLOUDFLARE_IMAGE_MODEL, '@cf/black-forest-labs/flux-1-schnell', 'CLOUDFLARE_IMAGE_MODEL');
  return {
    name: 'Cloudflare Workers AI',
    model,
    async generate(prompt) {
      const response = await fetchImpl(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, steps: 4 }),
        }
      );
      if (!response.ok) throw await readError(response, 'Cloudflare Workers AI');
      const body = await response.json();
      const data = body?.result?.image;
      if (!data) throw new ProviderError('Cloudflare Workers AI returned no image.', 502);
      return { mimeType: 'image/jpeg', data };
    },
  };
}

// Magic Hour free-plan guard. Returns { ok, credits, reason }. It fails closed: if the
// account cannot be read, is not on the free tier, or has Auto Reload on, video is blocked.
export function assessMagicHourAccount(info, creditsNeeded = 0) {
  if (!info || typeof info !== 'object') return { ok: false, reason: 'account-unreadable' };
  const credits = Number(info.credits);
  if (info.tier !== 'free') return { ok: false, credits, reason: 'not-free-tier' };
  if (info.auto_reload?.status !== 'disabled') return { ok: false, credits, reason: 'auto-reload' };
  if (!Number.isFinite(credits) || credits < creditsNeeded) return { ok: false, credits, reason: 'no-credits' };
  return { ok: true, credits };
}

export const MAGIC_HOUR_BLOCK_MESSAGES = {
  'account-unreadable': 'AI video is paused: Vox could not confirm the Magic Hour account is on the free plan.',
  'not-free-tier': 'AI video is blocked in zero-cost mode: the Magic Hour account is on a paid plan, and Vox only uses free-plan credits.',
  'auto-reload': 'AI video is blocked in zero-cost mode: Auto Reload is on for the Magic Hour account. Turn it off in the Magic Hour Developer Hub and video will resume.',
  'no-credits': 'Free video credits are used up for now. Magic Hour gives free accounts a daily credit claim (up to 7 times); claim it in the Magic Hour account and try again.',
};

export const msUntilNextUtcMidnight = (now = new Date()) =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();

export const describeWait = (ms) => {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
};
