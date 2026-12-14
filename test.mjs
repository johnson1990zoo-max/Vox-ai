import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import { createApp } from './server.js';

async function startTestServer(t, aiClient = null) {
  const { app } = createApp(null, aiClient);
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

test('image generation returns media and enforces the per-IP limit', async (t) => {
  let generationCount = 0;
  const ai = {
    models: {
      generateContent: async (request) => {
        generationCount += 1;
        assert.deepEqual(request.config.responseModalities, ['TEXT', 'IMAGE']);
        return {
          candidates: [{
            content: {
              parts: [{ inlineData: { data: 'aGVsbG8=', mimeType: 'image/png' } }],
            },
          }],
        };
      },
    },
  };
  const baseUrl = await startTestServer(t, ai);

  for (let i = 0; i < 5; i += 1) {
    const response = await postJson(`${baseUrl}/api/media/image`, {
      prompt: 'A blue bird on a branch',
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data, 'aGVsbG8=');
  }

  const limited = await postJson(`${baseUrl}/api/media/image`, {
    prompt: 'One more image',
  });
  assert.equal(limited.status, 429);
  assert.equal(generationCount, 5);
});

test('video generation returns a downloadable file and enforces the five-per-IP daily limit', async (t) => {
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

  for (let i = 0; i < 5; i += 1) {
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
  assert.match((await limited.json()).error, /Video generation limit reached \(5 per 24 hours\)/);
  assert.equal(generationCount, 5);
});

test('video generation reports Google operation failures clearly', async (t) => {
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
  assert.match(events.at(-1).error, /Google AI video quota reached/);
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

test('video generation works through the Gemini Interactions REST API', async (t) => {
  const videoBytes = Buffer.from('omni mp4 data');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), key: init.headers['x-goog-api-key'] });
    assert.equal(String(url), 'https://api.test/v1beta/interactions');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gemini-omni-1.2-flash');
    assert.equal(body.input, 'A red fox');
    return new Response(
      JSON.stringify({
        id: 'v1_abc',
        status: 'completed',
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: 'A red fox' }] },
          { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: videoBytes.toString('base64') }] },
        ],
      }),
      { status: 200 }
    );
  };
  const { app } = createApp('test-key', null, { video: { fetchImpl, apiBase: 'https://api.test/v1beta' } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const response = await postJson(`${baseUrl}/api/media/video`, { prompt: 'A red fox' });
  const events = (await response.text())
    .split('\n\n')
    .map((chunk) => chunk.match(/^data: (.+)$/m)?.[1])
    .filter(Boolean)
    .map((event) => JSON.parse(event));
  const result = events.find((event) => event.type === 'done');
  assert.ok(result?.url, JSON.stringify(events));
  const download = await fetch(new URL(result.url, baseUrl));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), videoBytes);
  assert.ok(calls.every((call) => call.key === 'test-key'));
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

test('AI video sends image, portrait ratio and duration to Omni and downloads a hosted file', async (t) => {
  const videoBytes = Buffer.from('00000018667479706d703432', 'hex');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
    const json = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (String(url).endsWith('/interactions')) {
      return json({ id: 'i1', status: 'in_progress' });
    }
    if (String(url).endsWith('/interactions/i1')) {
      return json({ id: 'i1', status: 'completed', output_video: { uri: 'https://api.test/v1beta/files/abc123' } });
    }
    if (String(url).endsWith('/files/abc123')) return json({ state: 'ACTIVE' });
    if (String(url).includes('/files/abc123:download')) return new Response(videoBytes, { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const { app } = createApp('test-key', null, { video: { fetchImpl, apiBase: 'https://api.test/v1beta', pollMs: 1 } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(32)]).toString('base64');

  const response = await postJson(`${baseUrl}/api/media/video`, {
    prompt: 'Make the dog run', aspectRatio: '9:16', duration: 6, image: { mimeType: 'image/png', data: png },
  });
  const events = (await response.text()).split('\n\n').map((c) => c.match(/^data: (.+)$/m)?.[1]).filter(Boolean).map((e) => JSON.parse(e));
  const done = events.find((e) => e.type === 'done');
  assert.ok(done?.url, JSON.stringify(events));
  const created = JSON.parse(calls[0].body);
  assert.equal(created.model, 'gemini-omni-1.2-flash');
  assert.equal(created.input[0].type, 'image');
  assert.equal(created.input[1].text, 'Make the dog run');
  assert.deepEqual(created.response_format, { type: 'video', aspect_ratio: '9:16', duration: '6s', resolution: '720p' });
  const download = await fetch(new URL(done.url, baseUrl));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), videoBytes);
});

test('AI video validates aspect ratio, duration and image, and gives honest auth errors', async (t) => {
  const ai = { models: { generateVideos: async () => { const e = new Error('no'); e.status = 403; throw e; } } };
  const baseUrl = await startTestServer(t, ai);
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', aspectRatio: '1:1' })).status, 400);
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', duration: 99 })).status, 400);
  assert.equal((await postJson(`${baseUrl}/api/media/video`, { prompt: 'x', image: { mimeType: 'image/png', data: 'AAAA' } })).status, 400);
  const response = await postJson(`${baseUrl}/api/media/video`, { prompt: 'x' });
  assert.match(await response.text(), /billing-enabled/);
});
