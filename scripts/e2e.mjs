// Real end-to-end run of the studio pipeline (needs internet; uses the free HF Spaces).
import { createJobStore, normalizeOptions, publicJob, runStudioJob } from '../studio/pipeline.js';
import { copyFile } from 'node:fs/promises';
const [,, aspect = '16:9', scenes = '3', out = '/tmp/vox-e2e.mp4', quality = '1080p', style = 'cinematic'] = process.argv;
const prompt = process.env.PROMPT || 'A lone samurai walks through a misty bamboo forest at dawn, then draws his sword as a rival appears, then they clash in a fast sword duel with sparks.';
const store = createJobStore();
const job = store.create();
const t = Date.now();
const timer = setInterval(() => console.log(((Date.now() - t) / 1000).toFixed(0) + 's', job.status, job.message, job.scenes.map((s) => s.model || s.status).join(',')), 10000);
await runStudioJob(job, { prompt, options: normalizeOptions({ aspect, sceneCount: Number(scenes), quality, style, sceneSeconds: 3 }) });
clearInterval(timer);
console.log(JSON.stringify({ ...publicJob(job), storyboard: undefined }, null, 1));
console.log(JSON.stringify(job.storyboard, null, 1));
if (job.file) { await copyFile(job.file, out); console.log('saved', out); }
