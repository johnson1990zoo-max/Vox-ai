/* Vox AI video: real AI-generated footage via the server's /api/media/video (Gemini Omni). */
(function () {
  'use strict';
  const root = document.getElementById('aiVideo');
  if (!root) return;
  const $ = (id) => root.querySelector(`#${id}`);
  const els = {
    prompt: $('avPrompt'), aspect: $('avAspect'), duration: $('avDuration'), resolution: $('avResolution'),
    image: $('avImage'), imageClear: $('avImageClear'), imagePreview: $('avImagePreview'),
    stageTitle: $('avStageTitle'), track: $('avTrack'), time: $('avTime'), status: $('avStatus'),
    create: $('avCreate'), cancel: $('avCancel'), close: $('avClose'),
  };
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
  let image = null;
  let abort = null;
  let onDone = null;

  const fileToBase64 = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('The image could not be read.'));
      reader.readAsDataURL(file);
    });

  const setImage = async (file) => {
    els.status.textContent = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > MAX_IMAGE_BYTES) {
      els.image.value = '';
      els.status.textContent = 'Use a PNG, JPEG or WebP image of 4 MB or less.';
      return;
    }
    image = { mimeType: file.type, data: await fileToBase64(file) };
    els.imagePreview.src = `data:${file.type};base64,${image.data}`;
    els.imagePreview.hidden = false;
    els.imageClear.hidden = false;
  };
  const clearImage = () => {
    image = null;
    els.image.value = '';
    els.imagePreview.hidden = true;
    els.imageClear.hidden = true;
  };
  els.image.addEventListener('change', () => setImage(els.image.files[0]));
  els.imageClear.addEventListener('click', clearImage);

  const fmt = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const setBusy = (busy) => {
    els.create.disabled = busy;
    els.track.hidden = !busy;
    els.cancel.textContent = busy ? 'Cancel generation' : 'Close';
  };

  function close() {
    if (abort) abort.abort();
    root.hidden = true;
    document.body.classList.remove('video-studio-open');
  }
  els.close.addEventListener('click', close);
  els.cancel.addEventListener('click', close);
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !root.hidden) close(); });

  async function generate() {
    const prompt = els.prompt.value.trim();
    if (!prompt) {
      els.status.textContent = 'Describe the video you want first.';
      return;
    }
    abort = new AbortController();
    const startedAt = Date.now();
    const clock = setInterval(() => {
      els.time.textContent = `Elapsed ${fmt(Math.round((Date.now() - startedAt) / 1000))} (usually 1 to 5 minutes)`;
    }, 1000);
    els.status.textContent = '';
    els.stageTitle.textContent = 'Sending your request…';
    setBusy(true);
    try {
      const response = await fetch('/api/media/video', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          aspectRatio: els.aspect.value,
          duration: Number(els.duration.value),
          resolution: els.resolution.value,
          ...(image ? { image } : {}),
        }),
        signal: abort.signal,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Server error (${response.status})`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let videoUrl = null;
      const handle = (raw) => {
        const data = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) return;
        const event = JSON.parse(data);
        if (event.type === 'status') els.stageTitle.textContent = event.text;
        else if (event.type === 'error') throw new Error(event.error);
        else if (event.type === 'done') videoUrl = event.url;
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        events.forEach(handle);
      }
      if (buffer.trim()) handle(buffer);
      if (!videoUrl) throw new Error('Video generation ended without a video.');
      els.stageTitle.textContent = 'Downloading your video…';
      const file = await fetch(videoUrl, { signal: abort.signal });
      if (!file.ok) {
        const data = await file.json().catch(() => ({}));
        throw new Error(data.error || `Video download failed (${file.status})`);
      }
      const blob = new Blob([await file.blob()], { type: 'video/mp4' });
      const result = { url: URL.createObjectURL(blob), prompt, aspectRatio: els.aspect.value, fromImage: Boolean(image) };
      const done = onDone;
      abort = null;
      close();
      done?.(result);
    } catch (err) {
      els.stageTitle.textContent = 'Generation did not finish.';
      els.status.textContent = err.name === 'AbortError' ? 'Cancelled.' : err.message || 'Video generation failed.';
    } finally {
      clearInterval(clock);
      abort = null;
      els.time.textContent = '';
      setBusy(false);
    }
  }
  els.create.addEventListener('click', generate);

  window.VoxAIVideo = {
    open({ text, onDone: cb } = {}) {
      onDone = cb;
      if (typeof text === 'string' && text.trim()) els.prompt.value = text.trim();
      els.stageTitle.textContent = 'Ready when you are.';
      els.status.textContent = '';
      root.hidden = false;
      document.body.classList.add('video-studio-open');
      els.prompt.focus();
    },
  };
})();
