# Web and Google Play release

## Deploy the web app

The app is a Node.js server, not a static site: the Gemini API key must stay on
the server. The included `render.yaml` can create a Render web service from this
repository. Set `GEMINI_API_KEY` as a secret in the hosting dashboard, deploy,
and verify `/api/health` reports `"configured": true`. Do not put the key in
`public/` or in browser code.

The web app is installable from a supported browser through its web app
manifest and service worker. It caches the app shell only; chat requests still
require an internet connection and a configured Gemini API key.

Chat discovers models available to the configured API key and only offers those
that support text generation. It prefers `GEMINI_MODEL` when that model is
available, otherwise it selects an available Flash model. Replies stream as
they arrive, context is limited to the latest 12 messages, and responses are
capped at 2,048 tokens.
Users can attach or paste up to four PNG, JPEG, or WebP screenshots (4 MB each)
and ask questions about them. Image data is sent to Gemini with the chat context
and is not persisted in browser conversation storage.

Image and video generation use the server-side Gemini API key. The defaults are
`gemini-2.5-flash-image` and `gemini-omni-1.2-flash` (Veo models are not available on the Gemini API; a `veo-*` value is ignored); set `GEMINI_IMAGE_MODEL` or
`GEMINI_VIDEO_MODEL` to another supported model if needed. Google API billing
and model availability apply. Anonymous requests are limited per client IP to
5 images per hour and 5 videos per day. Generated video files are held
temporarily for download and deleted within 10 minutes.

Use **Build project** to create a downloadable web-app ZIP from a description.
It uses `GEMINI_APP_MODEL` (default `gemini-2.5-pro`), is limited to 3 projects
per client IP per hour, and packages up to 40 text files / 1 MB of source.
Vox does not execute generated code. The resulting app may still need
installation, configuration, and review before it is run or deployed.
These generation limits are kept in server memory and reset on restart; use a
shared rate limiter before running multiple server instances.

## Prepare a Google Play release

The PWA is the web foundation for an Android release. Before publishing, the
operator must:

1. Deploy to a permanent HTTPS domain and choose the final Android application
   ID and store listing name.
2. Provide production-ready 192px and 512px PNG launcher icons and Play Store
   listing artwork. The included SVG is a source mark, not a Play listing asset.
3. Package the verified website as an Android Trusted Web Activity (TWA), create
   a release signing key, and publish an Android App Bundle (`.aab`).
4. Serve the Digital Asset Links file at
   `https://<your-domain>/.well-known/assetlinks.json` using the final package
   ID and signing certificate fingerprint.
5. Complete Play Console setup, including app content, data safety, target API
   requirements, and a public privacy policy URL. Review `/privacy.html` against
   the final services and policies before submitting.

The canonical URL, structured data, `public/robots.txt`, and
`public/sitemap.xml` currently reference the Railway URL. Update those URLs to
the final canonical domain if the site moves to a custom domain.
Actual store publication requires the service owner's domain and Google Play
Console access; those credentials are not stored in this repository.

## Railway, MP4 export and Google Search Console

- Railway runs `npm install` then `npm start`; no new variables are required. The existing `GEMINI_API_KEY` is unchanged.
- MP4 export: browsers that only record WebM post the recording to `POST /api/video/convert`, which converts it with the free `ffmpeg-static` package (optional dependency). If it is unavailable, `/api/health` reports `"mp4Export": false` and users keep the WebM file.
- Canonical site: `https://voxai.up.railway.app` (in `public/index.html`, `robots.txt`, `sitemap.xml`). Update these if the domain changes.
- Search Console: add the URL-prefix property `https://voxai.up.railway.app/`. The HTML-tag verification meta (`google-site-verification`) is already in `public/index.html`; if Google issues a different token, replace its content value. Then submit `https://voxai.up.railway.app/sitemap.xml`.
