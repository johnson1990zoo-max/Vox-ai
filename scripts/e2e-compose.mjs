// Exercises planning + editing with stub clips (no GPU quota used): node scripts/e2e-compose.mjs <clip.mp4> [aspect] [out]
import { copyFile } from 'node:fs/promises';
import { createJobStore, normalizeOptions, runStudioJob } from '../studio/pipeline.js';
const [,, clip, aspect = '16:9', out = '/tmp/vox-compose.mp4'] = process.argv;
const providers = [{ id: 'stub', run: async ({ destination }) => copyFile(clip, destination) }];
const job = createJobStore().create();
const sb = (await import('../studio/storyboard.js')).fallbackStoryboard('a samurai in a bamboo forest. he draws his sword. a duel with sparks', { sceneCount: 3 });
sb.scenes[0].caption = 'Dawn breaks over the bamboo forest'; sb.scenes[1].caption = 'A rival appears'; sb.scenes[2].action = true; sb.scenes[2].caption = 'Steel meets steel';
const sbMod = await import('../studio/storyboard.js');
// inject our storyboard through the Gemini path with a fake client
const ai = { models: { generateContent: async () => ({ text: JSON.stringify(sb) }) } };
await runStudioJob(job, { prompt: 'x', options: normalizeOptions({ aspect, sceneCount: 3, quality: '1080p' }), ai, model: 'fake', providers });
console.log(job.status, job.error || '', JSON.stringify(job.report));
if (job.file) await copyFile(job.file, out);
