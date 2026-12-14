/* Vox AI video: real AI-generated footage via the server's /api/media/video (Magic Hour). */
(function () {
  'use strict';
  const root = document.getElementById('aiVideo');
  if (!root) return;
  const $ = (id) => root.querySelector(`#${id}`);
  const els = {
    prompt: $('avPrompt'), aspect: $('avAspect'), duration: $('avDuration'), resolution: $('avResolution'),
    stageTitle: $('avStageTitle'), track: $('avTrack'), time: $('avTime'), status: $('avStatus'),
    create: $('avCreate'), cancel: $('avCancel'), close: $('avClose'),
  };
  let abort = null;
  let onDone = null;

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
      const result = { url: URL.createObjectURL(blob), prompt, aspectRatio: els.aspect.value };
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
      // Zero-cost mode: show whether free credits are available before the user tries.
      els.create.disabled = false;
      fetch('/api/video/credits')
        .then((r) => r.json())
        .then((info) => {
          if (info.available) {
            els.status.textContent = Number.isFinite(info.credits) ? `Free credits left: ${info.credits} (a 5 second clip uses 120).` : '';
          } else {
            els.status.textContent = info.message || 'Free video credits are unavailable right now.';
            els.create.disabled = true;
          }
        })
        .catch(() => {});
    },
  };
})();
