import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import { createApp } from './server.js';

async function startTestServer(t, aiClient = null, extra = {}) {
  const { app } = createApp(null, aiClient, {
    magicHourKey: '',
    imageClient: null,
    chatProviders: [],
    ...extra,
    videoClient: aiClient?.models?.generateVideos ? aiClient : null,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('the interface does not display API-key setup or model warnings', async () => {
  const [html, app] = await Promise.all([
    readFile(new URL('./public/index.html', import.meta.url), 'utf8'),
    readFile(new URL('./public/app.js', import.meta.url), 'utf8'),
  ]);

  assert.doesNotMatch(html, /configBanner|modelBanner|Setup required|GEMINI_API_KEY/);
  assert.doesNotMatch(app, /configBanner|modelBanner|Could not load models available/);
});

const TEST_CHAT_MODELS = [
  {
    name: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-2.5-flash-lite',
    displayName: 'Gemini 2.5 Flash-Lite',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    supportedActions: ['generateContent'],
  },
];

function createModelPager(models = TEST_CHAT_MODELS) {
  return {
    async *[Symbol.asyncIterator]() {
      yield* models;
    },
  };
}

test('media endpoints validate prompts and require a configured API key', async (t) => {
  const baseUrl = await startTestServer(t);
  const healthResponse = await fetch(`${baseUrl}/api/health`);
  const health = await healthResponse.json();
  assert.equal(health.configured, false);
  assert.equal(health.mediaGeneration, false);
  assert.equal(health.projectGeneration, false);
  assert.equal(typeof health.mediaModels.image, 'string');
  assert.equal(typeof health.mediaModels.video, 'string');
  const modelsResponse = await fetch(`${baseUrl}/api/models`);
  assert.equal(modelsResponse.status, 503);

  const imageWithoutPrompt = await postJson(`${baseUrl}/api/media/image`, { prompt: ' ' });
  assert.equal(imageWithoutPrompt.status, 400);

  const videoWithLongPrompt = await postJson(`${baseUrl}/api/media/video`, {
    prompt: 'x'.repeat(4001),
  });
  assert.equal(videoWithLongPrompt.status, 400);

  const imageWithoutKey = await postJson(`${baseUrl}/api/media/image`, {
    prompt: 'A blue bird on a branch',
  });
  assert.equal(imageWithoutKey.status, 503);

  const videoWithoutKey = await postJson(`${baseUrl}/api/media/video`, {
    prompt: 'A blue bird flying across a lake',
  });
  assert.equal(videoWithoutKey.status, 503);

  const projectWithoutKey = await postJson(`${baseUrl}/api/build-app`, {
    prompt: 'Build a simple task tracker.',
  });
  assert.equal(projectWithoutKey.status, 503);
});

test('chat streams concise replies using bounded recent context and the fast model', async (t) => {
  let request;
  const ai = {
    models: {
      list: async () => createModelPager(),
      generateContentStream: async (params) => {
        request = params;
        return (async function* () {
          yield { text: 'Fast ' };
          yield { text: 'answer.' };
        })();
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);
  const messages = Array.from({ length: 14 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'model',
    text: 'x'.repeat(5000),
  }));
  messages.push({ role: 'user', text: 'What is 2 + 2?' });

  const response = await postJson(`${baseUrl}/api/chat`, {
    messages,
    model: 'gemini-2.5-flash',
    mode: 'general',
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(body, /"text":"Fast "/);
  assert.match(body, /"text":"answer\."/);
  assert.equal(request.model, 'gemini-2.5-flash');
  assert.equal(request.contents.length, 12);
  assert.equal(request.contents[0].parts[0].text.length, 4000);
  assert.equal(request.contents.at(-1).parts[0].text, 'What is 2 + 2?');
  assert.equal(request.config.maxOutputTokens, 4096);
});

test('chat falls back to the default model for unsupported model IDs', async (t) => {
  let selectedModel;
  const ai = {
    models: {
      list: async () => createModelPager(),
      generateContentStream: async ({ model }) => {
        selectedModel = model;
        return (async function* () {
          yield { text: 'Fast answer.' };
        })();
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  const response = await postJson(`${baseUrl}/api/chat`, {
    messages: [{ role: 'user', text: 'Hello' }],
    model: 'gemini-4-hydrogen',
    mode: 'general',
  });

  assert.equal(response.status, 200);
  assert.equal(selectedModel, 'gemini-2.5-flash');
});

test('chat retries another available model when the selected model returns 404', async (t) => {
  const attemptedModels = [];
  const ai = {
    models: {
      list: async () => createModelPager(),
      generateContentStream: async ({ model }) => {
        attemptedModels.push(model);
        if (model === 'gemini-2.5-flash') {
          const error = new Error('Model not found');
          error.status = 404;
          throw error;
        }
        return (async function* () {
          yield { text: 'Fallback answer.' };
        })();
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  const response = await postJson(`${baseUrl}/api/chat`, {
    messages: [{ role: 'user', text: 'Hello' }],
    model: 'gemini-2.5-flash',
    mode: 'general',
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.deepEqual(attemptedModels, ['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  assert.doesNotMatch(body, /switched to/);
  assert.match(body, /Fallback answer\./);

  const modelsResponse = await fetch(`${baseUrl}/api/models`);
  const models = await modelsResponse.json();
  assert.equal(models.models.some(({ id }) => id === 'gemini-2.5-flash'), false);
});

test('model discovery returns only Gemini models supporting chat', async (t) => {
  const ai = {
    models: {
      list: async () => createModelPager([
        {
          name: 'models/gemini-3.8-flash',
          displayName: 'Gemini 3.8 Flash',
          supportedActions: ['generateContent'],
        },
        {
          name: 'models/gemini-embedding-latest',
          displayName: 'Gemini Embedding',
          supportedActions: ['embedContent'],
        },
        {
          name: 'models/veo-latest',
          displayName: 'Veo',
          supportedActions: ['generateVideos'],
        },
      ]),
    },
  };
  const baseUrl = await startTestServer(t, ai);

  const response = await fetch(`${baseUrl}/api/models`);
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(result.models, [{
    id: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
  }]);
  assert.equal(result.defaultModel, 'gemini-3.8-flash');
});

test('chat forwards recent screenshots to Gemini and rejects invalid image data', async (t) => {
  const pngData = (suffix) =>
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, suffix]).toString('base64');
  let request;
  const ai = {
    models: {
      list: async () => createModelPager(),
      generateContentStream: async (params) => {
        request = params;
        return (async function* () {
          yield { text: 'I can read the screenshot.' };
        })();
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  const response = await postJson(`${baseUrl}/api/chat`, {
    messages: [{
      role: 'user',
      text: 'What is in these screenshots?',
      images: Array.from({ length: 5 }, (_, index) => ({
        mimeType: 'image/png',
        data: pngData(index),
      })),
    }],
    model: 'gemini-2.5-flash',
    mode: 'general',
  });
  assert.equal(response.status, 200);
  assert.equal(request.contents[0].parts.length, 5);
  assert.deepEqual(
    request.contents[0].parts.slice(1).map((part) => part.inlineData.data),
    [pngData(1), pngData(2), pngData(3), pngData(4)]
  );

  const invalidImage = await postJson(`${baseUrl}/api/chat`, {
    messages: [{
      role: 'user',
      text: 'Read this.',
      images: [{ mimeType: 'image/png', data: 'not-an-image' }],
    }],
  });
  assert.equal(invalidImage.status, 400);
});

test('image generation uses the free image provider and enforces the daily per-IP limit', async (t) => {
  let generationCount = 0;
  const imageClient = {
    name: 'Test provider',
    generate: async (prompt) => {
      generationCount += 1;
      assert.equal(prompt, 'A blue bird on a branch');
      return { mimeType: 'image/jpeg', data: 'aGVsbG8=' };
    },
  };
  const baseUrl = await startTestServer(t, null, { imageClient });

  for (let i = 0; i < 5; i += 1) {
    const response = await postJson(`${baseUrl}/api/media/image`, { prompt: 'A blue bird on a branch' });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data, 'aGVsbG8=');
  }
  const limited = await postJson(`${baseUrl}/api/media/image`, { prompt: 'One more image' });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Image generation limit reached \(5 per 24 hours\)/);
  assert.equal(generationCount, 5);
});

test('image quota errors tell the user when the free allowance resets', async (t) => {
  const imageClient = { generate: async () => { throw Object.assign(new Error('quota'), { status: 429 }); } };
  const baseUrl = await startTestServer(t, null, { imageClient });
  const response = await postJson(`${baseUrl}/api/media/image`, { prompt: 'x' });
  assert.equal(response.status, 429);
  assert.match((await response.json()).error, /resets at 00:00 UTC, in about/);
});

test('Cloudflare image client calls FLUX schnell and returns the real base64 image', async () => {
  const { createCloudflareImageClient } = await import('./providers.js');
  let call;
  const client = createCloudflareImageClient(
    { CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' },
    async (url, init) => {
      call = { url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ result: { image: 'QUJD' }, success: true }), { status: 200 });
    }
  );
  assert.deepEqual(await client.generate('a fox'), { mimeType: 'image/jpeg', data: 'QUJD' });
  assert.equal(call.url, 'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/black-forest-labs/flux-1-schnell');
  assert.equal(call.auth, 'Bearer tok');
  assert.deepEqual(call.body, { prompt: 'a fox', steps: 4 });
  assert.equal(createCloudflareImageClient({}), null);
});

const sse = async (response) =>
  (await response.text()).split('\n\n').map((c) => c.match(/^data: (.+)$/m)?.[1]).filter(Boolean).map((e) => JSON.parse(e));

test('chat falls back to a free provider when Gemini is out of quota, and sends images only to vision providers', async (t) => {
  const seen = [];
  const mk = (name, vision, behaviour) => ({
    name, vision,
    async *stream({ messages }) { seen.push({ name, messages }); yield* behaviour(); },
  });
  const textOnly = mk('TextOnly', false, async function* () { yield 'no'; });
  const vis = mk('Vision', true, async function* () { yield 'A '; yield 'cat.'; });
  const ai = {
    models: {
      list: async () => (async function* () { yield { name: 'models/gemini-3.5-flash-lite', supportedActions: ['generateContent'] }; })(),
      generateContentStream: async () => { throw Object.assign(new Error('quota'), { status: 429 }); },
    },
  };
  const baseUrl = await startTestServer(t, ai, { chatProviders: [textOnly, vis] });
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32)]).toString('base64');
  const response = await postJson(`${baseUrl}/api/chat`, {
    messages: [{ role: 'user', text: 'What is this?', images: [{ mimeType: 'image/png', data: png }] }],
  });
  const events = await sse(response);
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'A cat.');
  assert.equal(events.at(-1).type, 'done');
  assert.deepEqual(seen.map((s) => s.name), ['Vision']);
  assert.equal(seen[0].messages.at(-1).content[1].type, 'image_url');
});

test('chat reports used-up free quota with the reset time instead of a vague error', async (t) => {
  const limited = { name: 'P', vision: true, async *stream() { throw Object.assign(new Error('429'), { status: 429 }); } };
  const baseUrl = await startTestServer(t, null, { chatProviders: [limited] });
  const events = await sse(await postJson(`${baseUrl}/api/chat`, { messages: [{ role: 'user', text: 'hi' }] }));
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).error, /free AI allowance is used up.*00:00 UTC/);
});

test('chat works with only a free provider key and enforces the per-IP daily limit', async (t) => {
  const p = { name: 'P', vision: false, async *stream() { yield 'ok'; } };
  const baseUrl = await startTestServer(t, null, { chatProviders: [p] });
  for (let i = 0; i < 40; i += 1) {
    const events = await sse(await postJson(`${baseUrl}/api/chat`, { messages: [{ role: 'user', text: 'hi' }] }));
    assert.equal(events.at(-1).type, 'done');
  }
  const limited = await postJson(`${baseUrl}/api/chat`, { messages: [{ role: 'user', text: 'hi' }] });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Chat generation limit reached \(40 per 24 hours\)/);
  const noKey = await startTestServer(t);
  assert.equal((await postJson(`${noKey}/api/chat`, { messages: [{ role: 'user', text: 'hi' }] })).status, 503);
});

test('video generation returns a downloadable file and enforces the one-per-IP daily limit', async (t) => {
  const videoBytes = Buffer.from('fake mp4 data');
  let generationCount = 0;
  const ai = {
    models: {
      generateVideos: async () => {
        generationCount += 1;
        return {
          done: true,
          response: {
            generatedVideos: [{ video: { videoBytes: videoBytes.toString('base64') } }],
          },
        };
      },
    },
    files: {
      download: async ({ file, downloadPath }) => {
        assert.equal(file.video.videoBytes, videoBytes.toString('base64'));
        await writeFile(downloadPath, videoBytes);
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  for (let i = 0; i < 1; i += 1) {
    const response = await postJson(`${baseUrl}/api/media/video`, {
      prompt: 'A blue bird flying across a lake',
    });
    assert.equal(response.status, 200);
    const events = (await response.text())
      .split('\n\n')
      .map((chunk) => chunk.match(/^data: (.+)$/m)?.[1])
      .filter(Boolean)
      .map((event) => JSON.parse(event));
    const result = events.find((event) => event.type === 'done');
    assert.ok(result?.url);

    const download = await fetch(new URL(result.url, baseUrl));
    assert.equal(download.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), videoBytes);
  }

  const limited = await postJson(`${baseUrl}/api/media/video`, {
    prompt: 'One more video',
  });
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /Video generation limit reached \(1 per 24 hours\)/);
  assert.equal(generationCount, 1);
});

test('video generation reports Magic Hour operation failures clearly', async (t) => {
  const ai = {
    models: {
      generateVideos: async () => ({
        done: true,
        error: { code: 429, message: 'Video quota exhausted' },
      }),
    },
  };
  const baseUrl = await startTestServer(t, ai);

  const response = await postJson(`${baseUrl}/api/media/video`, {
    prompt: 'A blue bird flying across a lake',
  });
  const events = (await response.text())
    .split('\n\n')
    .map((chunk) => chunk.match(/^data: (.+)$/m)?.[1])
    .filter(Boolean)
    .map((event) => JSON.parse(event));

  assert.equal(response.status, 200);
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).error, /Magic Hour could not complete this video: Video quota exhausted/);
});

test('project generation returns a safe ZIP and enforces the per-IP limit', async (t) => {
  const project = {
    name: 'Simple Todo',
    files: [
      {
        path: 'package.json',
        content: JSON.stringify({ name: 'simple-todo', scripts: { dev: 'vite' } }),
      },
      { path: 'README.md', content: '# Simple Todo\nRun npm install, then npm run dev.' },
      { path: 'index.html', content: '<main id="app"></main>' },
      { path: 'src/main.js', content: 'document.querySelector("#app").textContent = "Todo";' },
    ],
  };
  let generationCount = 0;
  const ai = {
    models: {
      generateContent: async (request) => {
        generationCount += 1;
        assert.equal(request.config.responseMimeType, 'application/json');
        return { text: JSON.stringify(project) };
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  for (let i = 0; i < 3; i += 1) {
    const response = await postJson(`${baseUrl}/api/build-app`, {
      prompt: 'Build a simple todo list.',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    assert.equal(response.headers.get('x-project-filename'), 'simple-todo.zip');

    const zip = Buffer.from(await response.arrayBuffer());
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const filenameLength = zip.readUInt16LE(26);
    const extraLength = zip.readUInt16LE(28);
    const compressedSize = zip.readUInt32LE(18);
    const contentOffset = 30 + filenameLength + extraLength;
    const firstFilename = zip.toString('utf8', 30, 30 + filenameLength);
    assert.equal(firstFilename, 'simple-todo/package.json');
    const packageJson = inflateRawSync(
      zip.subarray(contentOffset, contentOffset + compressedSize)
    ).toString('utf8');
    assert.equal(JSON.parse(packageJson).name, 'simple-todo');
    assert.notEqual(zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])), -1);
  }

  const limited = await postJson(`${baseUrl}/api/build-app`, {
    prompt: 'Build another app.',
  });
  assert.equal(limited.status, 429);
  assert.equal(generationCount, 3);
});

test('project generation rejects unsafe generated file paths', async (t) => {
  const ai = {
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          name: 'Unsafe Project',
          files: [
            { path: 'package.json', content: '{"name":"unsafe","scripts":{"dev":"vite"}}' },
            { path: 'README.md', content: '# Unsafe' },
            { path: 'index.html', content: '<main></main>' },
            { path: '../escape.js', content: 'throw new Error("unsafe");' },
          ],
        }),
      }),
    },
  };
  const baseUrl = await startTestServer(t, ai);
  const response = await postJson(`${baseUrl}/api/build-app`, {
    prompt: 'Build an app.',
  });

  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /invalid or restricted file path/i);
});

test('project generation rejects conflicting or oversized file paths', async (t) => {
  for (const invalidPath of ['src', 'src/main.js', 'a'.repeat(241)]) {
    const ai = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            name: 'Conflicting Project',
            files: [
              { path: 'package.json', content: '{"name":"conflict","scripts":{"dev":"vite"}}' },
              { path: 'README.md', content: '# Conflict' },
              { path: 'index.html', content: '<main></main>' },
              { path: invalidPath, content: 'content' },
              ...(invalidPath === 'src'
                ? [{ path: 'src/main.js', content: 'console.log("app")' }]
                : invalidPath === 'src/main.js'
                  ? [{ path: 'src', content: 'not a directory' }]
                  : []),
            ],
          }),
        }),
      },
    };
    const baseUrl = await startTestServer(t, ai);
    const response = await postJson(`${baseUrl}/api/build-app`, {
      prompt: 'Build a web app.',
    });

    assert.equal(response.status, 502);
  }
});

test('video planner returns a storyboard from the model and reports failures', async (t) => {
  const ai = {
    models: {
      list: async () => createModelPager(),
      generateContent: async ({ contents }) => {
        assert.match(contents[0].parts[0].text, /neon city/);
        return {
          text: '```json\n{"scenes":[{"environment":"cyber_city","camera":"push_in","seconds":3,"caption":"Neon rain"}]}\n```',
        };
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);
  const ok = await postJson(`${baseUrl}/api/video/plan`, { prompt: 'A neon city at night' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).scenes[0].environment, 'cyber_city');

  const empty = await postJson(`${baseUrl}/api/video/plan`, { prompt: '  ' });
  assert.equal(empty.status, 400);

  const noKey = await startTestServer(t);
  assert.equal((await postJson(`${noKey}/api/video/plan`, { prompt: 'x' })).status, 503);
});

test('SEO files use the Vox AI canonical domain', async (t) => {
  const { app } = createApp(null, null);
  const server = app.listen(0);
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const robots = await (await fetch(`${base}/robots.txt`)).text();
  assert.match(robots, /Sitemap: https:\/\/voxai\.up\.railway\.app\/sitemap\.xml/);
  const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>https:\/\/voxai\.up\.railway\.app\/<\/loc>/);
  assert.doesNotMatch(sitemap, /vox-ai-production/);
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /rel="canonical" href="https:\/\/voxai\.up\.railway\.app\/"/);
  assert.match(html, /google-site-verification/);
  assert.match(html, /FAQPage/);
});

test('MP4 conversion validates its input', async (t) => {
  const { app } = createApp(null, null);
  const server = app.listen(0);
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/video/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'video/webm' },
    body: Buffer.from('tiny'),
  });
  assert.equal(response.status, 400);
});

test('Magic Hour client creates a free-plan job, polls it and downloads the MP4', async (t) => {
  const videoBytes = Buffer.from('00000018667479706d703432', 'hex');
  const calls = [];
  let polls = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.Authorization, body: init.body });
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (String(url).endsWith('/account')) return json({ credits: 300, tier: 'free', auto_reload: { status: 'disabled' } });
    if (String(url).endsWith('/text-to-video')) return json({ id: 'p1', credits_charged: 120 });
    if (String(url).endsWith('/video-projects/p1')) {
      polls += 1;
      return json(polls < 2 ? { id: 'p1', status: 'rendering' } : { id: 'p1', status: 'complete', downloads: [{ url: 'https://cdn.test/v.mp4' }] });
    }
    if (String(url) === 'https://cdn.test/v.mp4') return new Response(videoBytes, { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const { app } = createApp(null, null, { magicHourKey: 'mh-test-key', video: { fetchImpl, apiBase: 'https://mh.test/v1' } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const response = await postJson(`${baseUrl}/api/media/video`, { prompt: 'A red fox in snow', aspectRatio: '9:16', duration: 5 });
  const events = (await response.text()).split('\n\n').map((c) => c.match(/^data: (.+)$/m)?.[1]).filter(Boolean).map((e) => JSON.parse(e));
  const done = events.find((e) => e.type === 'done');
  assert.ok(done?.url, JSON.stringify(events));
  const created = JSON.parse(calls.find((c) => c.url.endsWith('/text-to-video')).body);
  assert.deepEqual(created, { end_seconds: 5, aspect_ratio: '9:16', style: { prompt: 'A red fox in snow' }, name: 'Vox AI video', model: 'ltx-2.5', resolution: '480p', audio: true });
  assert.equal(calls[0].auth, 'Bearer mh-test-key');
  assert.equal(calls.find((c) => c.url === 'https://cdn.test/v.mp4').auth, undefined);
  const download = await fetch(new URL(done.url, baseUrl));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), videoBytes);
});

test('AI video refuses when credits are short, and validates free-plan limits', async (t) => {
  const fetchImpl = async (url) => new Response(JSON.stringify({ credits: 10, tier: 'free', auto_reload: { status: 'disabled' } }), { status: 200 });
  const { app } = createApp(null, null, { magicHourKey: 'k', video: { fetchImpl, apiBase: 'https://mh.test/v1' } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', aspectRatio: '1:1' })).status, 400);
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', duration: 15 })).status, 400);
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', image: { mimeType: 'image/png', data: 'AAAA' } })).status, 400);
  const short = await postJson(`${baseUrl}/api/media/video`, { prompt: 'x' });
  assert.equal(short.status, 402);
  assert.match((await short.json()).error, /Free video credits are used up/);
});

test('zero-cost mode blocks video on paid accounts, Auto Reload and unreadable accounts, and never calls the generation endpoint', async (t) => {
  const cases = [
    [{ credits: 9999, tier: 'creator', auto_reload: { status: 'disabled' } }, 402, /paid plan/],
    [{ credits: 9999, tier: 'free', auto_reload: { status: 'active' } }, 402, /Auto Reload/],
    [{ credits: 9999, tier: 'free' }, 402, /Auto Reload/],
    [null, 503, /could not confirm/],
  ];
  for (const [account, status, pattern] of cases) {
    let created = false;
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/text-to-video')) created = true;
      if (String(url).endsWith('/account')) {
        return account ? new Response(JSON.stringify(account), { status: 200 }) : new Response('{}', { status: 500 });
      }
      return new Response('{}', { status: 404 });
    };
    const { app } = createApp(null, null, { magicHourKey: 'k', imageClient: null, chatProviders: [], video: { fetchImpl, apiBase: 'https://mh.test/v1' } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const response = await postJson(`${baseUrl}/api/media/video`, { prompt: 'x' });
    assert.equal(response.status, status);
    assert.match((await response.json()).error, pattern);
    const credits = await (await fetch(`${baseUrl}/api/video/credits`)).json();
    assert.equal(credits.available, false);
    assert.equal(created, false);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('zero-cost mode: health flag, free-model allowlists and optional video credits endpoint', async (t) => {
  const { isFreeGeminiModel, createFreeChatProviders, createCloudflareImageClient } = await import('./providers.js');
  for (const id of ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemma-4-27b']) assert.ok(isFreeGeminiModel(id), id);
  for (const id of ['gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-2.5-flash-image', 'gemini-omni-1.2-flash', 'gemini-3.8-flash-tts']) assert.ok(!isFreeGeminiModel(id), id);
  const env = { GROQ_API_KEY: 'g', GROQ_MODEL: 'some-paid-model', CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_CHAT_MODEL: '@cf/moonshotai/kimi-k2.6', CLOUDFLARE_IMAGE_MODEL: '@cf/leonardo/lucid-origin' };
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response('{}', { status: 500 }); };
  for (const p of createFreeChatProviders(env, fetchImpl)) await p.stream({ messages: [] }).next().catch(() => {});
  assert.deepEqual(bodies.map((b) => b.model), ['qwen/qwen3.8-27b', '@cf/meta/llama-4-scout-17b-16e-instruct']);
  assert.equal(createCloudflareImageClient(env).model, '@cf/black-forest-labs/flux-1-schnell');
  const baseUrl = await startTestServer(t);
  assert.equal((await (await fetch(`${baseUrl}/api/health`)).json()).zeroCostMode, true);
  const credits = await (await fetch(`${baseUrl}/api/video/credits`)).json();
  assert.equal(credits.available, false);
  assert.equal(credits.reason, 'not-configured');
});
