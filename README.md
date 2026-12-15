# Vox AI

A private, installable AI assistant for chat, writing, coding, image and video generation, and brainstorming.

**[Open Vox AI](https://vox-ai-production-8bb3dccb.up.railway.app/)**

The app is also installable as a PWA from a supported browser.

## AI video studio

The Video studio's default mode writes a storyboard (Gemini), generates each scene with LTX-Video on free Hugging Face Spaces (`studio/providers.js`), and edits it with FFmpeg (`studio/compose.js`): camera moves, color grade, motion blur, beat-snapped transitions, synthesized music and sound effects, ASS subtitles and titles, export at 16:9 / 9:16 / 1:1, 720p or 1080p.

The free GPU quota is small for anonymous callers. Set `HF_TOKEN` (a free Hugging Face token) on the server for a larger quota. `node scripts/e2e.mjs` runs a real generation; `node scripts/e2e-compose.mjs <clip.mp4>` tests only the editing.
