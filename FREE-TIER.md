# Vox AI: free-tier setup and limits

Checked against provider docs on 2026-12-14. Free quotas change; confirm in each dashboard.
No provider here needs a card, and Vox never calls a paid endpoint. Use keys from accounts
with billing OFF (a Google project with billing enabled would charge for Gemini calls).

| Feature | Provider (server-side key) | Free allowance | Vox limit |
| --- | --- | --- | --- |
| Chat | Gemini free tier (`GEMINI_API_KEY`), then Groq (`GROQ_API_KEY`), then Cloudflare Workers AI | Gemini: per-project limits shown in AI Studio (3.8 Flash showed 20 requests/day). Groq: about 100 requests/day per model. Cloudflare: 10,000 neurons/day shared | 40 chats/IP/day (`CHAT_DAILY_LIMIT`), 400/day site-wide (`CHAT_GLOBAL_DAILY_LIMIT`) |
| Image understanding | Same chain, vision models only (Gemini, Groq `qwen/qwen3.8-27b`, Cloudflare Llama 4 Scout) | Same pools | Same as chat |
| Image generation | Cloudflare Workers AI FLUX.1 schnell (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) | Shared 10,000 neurons/day, roughly 170 images at 1024x1024 | 5/IP/day (`IMAGE_DAILY_LIMIT`), 100/day site-wide |
| Video | Magic Hour (`MAGIC_HOUR_API_KEY`), `ltx-2.5`, 480p | 300 signup credits, then 100/day claim up to 7 times; 24 credits per second | 1/IP/day, 2/day site-wide, 3-5 s clips |
| History | Browser localStorage and IndexedDB | n/a | Never leaves the device |

Gemini image models are NOT free on the Gemini API (free tier "Not available"), so they are not used.
Quotas reset at 00:00 UTC for Cloudflare. Out-of-quota replies show the reset time.
Free Gemini tier input may be used by Google to improve products.

## Zero-cost mode (always on, no switch)

- Gemini: only free-tier text/vision models (`gemini-N-flash`, `-flash-lite`, `gemma-*`) can be chosen. Pro, image, video and TTS models are filtered out, including for project generation (`GEMINI_APP_MODEL` is ignored unless free).
- Groq and Cloudflare: models must be on the allowlist in `providers.js`; an env override outside it is ignored with a warning.
- Image generation: Gemini image models are removed; only Cloudflare FLUX on the free plan.
- Video: before every request Vox reads the Magic Hour account and blocks unless tier is `free`, Auto Reload is `disabled` and credits cover the clip. If the account cannot be read, video is blocked. `GET /api/video/credits` reports this and the modal shows it.
- Provider quota or payment errors (429 / 402) become a friendly "free allowance used up, resets 00:00 UTC" message. No request is ever retried on a different, paid model.
- Limit: Vox cannot detect whether the Google project behind `GEMINI_API_KEY` has billing enabled. Use a key from a project with billing off.
