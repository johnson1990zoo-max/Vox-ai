import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';

export const ALLOWED_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
]);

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

const BASE_SYSTEM_INSTRUCTION = `You are Vox, an insightful, articulate, and friendly AI assistant.

Core capabilities:
- Answer questions accurately across science, technology, history, math, arts, and everyday life.
- Explain complex concepts clearly using structured formatting, analogies, and plain language.
- Assist with writing, editing, coding, debugging, brainstorming, and learning.

Guidelines:
- Format responses with clean Markdown (headings, bullet lists, tables, and fenced code blocks with language tags when helpful).
- If a question is ambiguous, give the most helpful answer first and briefly mention reasonable assumptions or follow-up directions.
- If you are uncertain about a fact, say so honestly instead of guessing.
- Keep your tone warm, intelligent, and respectful.`;

export function createApp(overrideApiKey = process.env.GEMINI_API_KEY) {
  const app = express();
  const apiKey = overrideApiKey?.trim();
  const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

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
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
        },
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      configured: Boolean(ai),
      defaultModel: ALLOWED_MODELS.has(DEFAULT_MODEL)
        ? DEFAULT_MODEL
        : 'gemini-4-hydrogen',
      models: Array.from(ALLOWED_MODELS),
    });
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

    const sanitizedHistory = messages
      .slice(-40)
      .filter(
        (m) =>
          m &&
          (m.role === 'user' || m.role === 'model') &&
          typeof m.text === 'string' &&
          m.text.trim().length > 0
      )
      .map((m) => ({
        role: m.role,
        parts: [{ text: m.text.slice(0, 32000) }],
      }));

    if (
      sanitizedHistory.length === 0 ||
      sanitizedHistory[sanitizedHistory.length - 1].role !== 'user'
    ) {
      return res.status(400).json({
        error: 'The latest message must be a non-empty user message.',
      });
    }

    const selectedModel = ALLOWED_MODELS.has(model)
      ? model
      : ALLOWED_MODELS.has(DEFAULT_MODEL)
        ? DEFAULT_MODEL
        : 'gemini-4-hydrogen';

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
      const responseStream = await ai.models.generateContentStream({
        model: selectedModel,
        contents: sanitizedHistory,
        config: {
          systemInstruction,
          temperature:
            mode === 'coding' ? 0.35 : mode === 'brainstorm' ? 0.9 : 0.7,
        },
      });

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
        friendlyMessage = `Model "${selectedModel}" is unavailable for this API key. Try switching models in the top bar.`;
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
