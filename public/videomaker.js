/* Vox Video Studio: free, in-browser animated video renderer (canvas + MediaRecorder).
   Makes animated text/image videos. It does not generate AI footage. */
(function () {
  'use strict';

  const FPS = 30;
  const ASPECTS = {
    '16:9': [1280, 720],
    '9:16': [720, 1280],
    '1:1': [900, 900],
  };
  const PALETTES = {
    aurora: ['#0f172a', '#7c3aed', '#06b6d4'],
    sunset: ['#1f1235', '#f97316', '#ec4899'],
    ocean: ['#031b34', '#0ea5e9', '#14b8a6'],
    forest: ['#06210f', '#22c55e', '#a3e635'],
    midnight: ['#05060f', '#3b3bff', '#8b5cf6'],
    mono: ['#0a0a0a', '#525252', '#e5e5e5'],
  };

  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const easeOut = (x) => 1 - Math.pow(1 - clamp(x), 3);
  const easeBack = (x) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    const t = clamp(x);
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  };
  const rand = (seed) => {
    const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
    return x - Math.floor(x);
  };

  function buildScenes(config) {
    const raw = String(config.text || '').replace(/\r/g, '').trim();
    let lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 1 && lines[0].length > 90) {
      const sentences = lines[0].match(/[^.!?]+[.!?]*/g) || [lines[0]];
      lines = sentences.map((s) => s.trim()).filter(Boolean);
    }
    lines = lines.slice(0, 8);
    const images = config.images || [];
    const count = Math.max(lines.length, images.length, 1);
    return Array.from({ length: count }, (_, i) => ({
      text: lines[i] || '',
      image: images.length ? images[i % images.length] : null,
    }));
  }

  function wrapText(ctx, text, maxWidth) {
    const words = text.split(/\s+/);
    const lines = [];
    let line = '';
    words.forEach((word) => {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    });
    if (line) lines.push(line);
    return lines;
  }

  function drawBackground(ctx, w, h, t, config) {
    const [base, c1, c2] = PALETTES[config.palette] || PALETTES.aurora;
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, w, h);

    const blobs = [
      [c1, 0.3, 0.3, 0.55, 0.13],
      [c2, 0.75, 0.7, 0.5, 0.17],
      [c1, 0.8, 0.2, 0.35, 0.11],
    ];
    blobs.forEach(([color, bx, by, size, speed], i) => {
      const x = (bx + Math.sin(t * speed * 6 + i * 2) * 0.18) * w;
      const y = (by + Math.cos(t * speed * 5 + i) * 0.18) * h;
      const r = size * Math.max(w, h);
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `${color}cc`);
      g.addColorStop(1, `${color}00`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    });

    const style = config.background;
    ctx.save();
    if (style === 'stars') {
      for (let i = 0; i < 90; i += 1) {
        const x = rand(i) * w;
        const y = (rand(i + 500) * h + t * (8 + rand(i + 9) * 20)) % h;
        const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 2 + i));
        ctx.fillStyle = `rgba(255,255,255,${0.7 * tw})`;
        const s = 1 + rand(i + 77) * 2;
        ctx.fillRect(x, y, s, s);
      }
    } else if (style === 'waves') {
      for (let k = 0; k < 4; k += 1) {
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let x = 0; x <= w; x += 12) {
          const y = h * (0.68 + k * 0.07) + Math.sin(x / (110 + k * 30) + t * (0.9 + k * 0.3)) * (22 + k * 8);
          ctx.lineTo(x, y);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = `rgba(255,255,255,${0.05 + k * 0.025})`;
        ctx.fill();
      }
    } else if (style === 'grid') {
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1;
      const gap = Math.max(w, h) / 18;
      const off = (t * 20) % gap;
      for (let x = -gap + off; x < w + gap; x += gap) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      for (let y = -gap + off; y < h + gap; y += gap) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawImage(ctx, w, h, img, progress, alpha) {
    if (!img || alpha <= 0) return;
    const scale = Math.max(w / img.width, h / img.height) * (1.02 + 0.16 * progress);
    const dw = img.width * scale;
    const dh = img.height * scale;
    const panX = (progress - 0.5) * (dw - w) * 0.6;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, (w - dw) / 2 - panX, (h - dh) / 2, dw, dh);
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  function drawText(ctx, w, h, scene, local, len, config) {
    const text = scene.text;
    if (!text) return;
    const template = config.template;
    const unit = Math.min(w, h);
    const accent = (PALETTES[config.palette] || PALETTES.aurora)[2];

    const inP = clamp(local / 0.9);
    const outA = clamp((len - local) / 0.45);
    let alpha = outA;
    let offsetY = 0;
    let scale = 1;
    let visibleChars = text.length;

    switch (config.motion) {
      case 'slide':
        alpha *= easeOut(inP);
        offsetY = (1 - easeOut(inP)) * unit * 0.12;
        break;
      case 'zoom':
        alpha *= easeOut(inP);
        scale = 0.7 + 0.3 * easeOut(inP);
        break;
      case 'pop':
        alpha *= clamp(inP * 3);
        scale = Math.max(0.01, easeBack(inP));
        break;
      case 'typewriter':
        visibleChars = Math.ceil(text.length * clamp(local / Math.max(0.6, len * 0.55)));
        break;
      default:
        alpha *= easeOut(inP);
    }
    // gentle continuous drift so text is never static
    scale *= 1 + 0.03 * (local / len);

    let fontSize = unit * 0.075;
    let family = '"Inter", "Helvetica Neue", Arial, sans-serif';
    let weight = 700;
    let display = text;
    let author = '';
    if (template === 'bold') {
      display = text.toUpperCase();
      weight = 900;
      fontSize = unit * 0.095;
    } else if (template === 'quote') {
      family = 'Georgia, "Times New Roman", serif';
      weight = 400;
      fontSize = unit * 0.06;
      const m = text.match(/^(.*?)\s+[—–-]{1,2}\s+([^—–-]+)$/);
      if (m) {
        display = m[1];
        author = m[2];
      }
    } else if (template === 'lower') {
      fontSize = unit * 0.05;
    }

    const maxWidth = w * (template === 'lower' ? 0.78 : 0.82);
    ctx.save();
    ctx.font = `${template === 'quote' ? 'italic ' : ''}${weight} ${fontSize}px ${family}`;
    const lines = wrapText(ctx, display, maxWidth);
    const lineHeight = fontSize * 1.25;
    const blockH = lines.length * lineHeight;

    let cy = h / 2;
    if (template === 'lower') cy = h - unit * 0.14 - blockH / 2;

    ctx.translate(w / 2, cy + offsetY);
    ctx.scale(scale, scale);
    ctx.globalAlpha = clamp(alpha);
    ctx.textAlign = template === 'lower' ? 'left' : 'center';
    ctx.textBaseline = 'middle';

    const originX = template === 'lower' ? -maxWidth / 2 : 0;
    if (template === 'lower') {
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(originX - 24, -blockH / 2 - 18, maxWidth + 48, blockH + 36);
      ctx.fillStyle = accent;
      ctx.fillRect(originX - 24, -blockH / 2 - 18, 8, blockH + 36);
    }
    if (template === 'quote') {
      ctx.fillStyle = accent;
      ctx.font = `700 ${fontSize * 3}px Georgia, serif`;
      ctx.fillText('\u201C', 0, -blockH / 2 - fontSize * 0.9);
      ctx.font = `italic ${weight} ${fontSize}px ${family}`;
    }

    if (config.effects?.glow) {
      ctx.shadowColor = accent;
      ctx.shadowBlur = unit * 0.035;
    } else {
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = unit * 0.012;
    }

    let remaining = visibleChars;
    lines.forEach((line, i) => {
      const y = -blockH / 2 + lineHeight * (i + 0.5);
      const shown = line.slice(0, Math.max(0, remaining));
      remaining -= line.length + 1;
      const isLast = i === lines.length - 1;
      ctx.fillStyle = template === 'bold' && isLast ? accent : '#ffffff';
      ctx.fillText(shown, originX, y);
    });

    ctx.shadowBlur = 0;
    if (author) {
      ctx.font = `600 ${fontSize * 0.6}px ${family}`;
      ctx.fillStyle = accent;
      ctx.fillText(`— ${author}`, 0, blockH / 2 + fontSize * 0.9);
    }
    if (template === 'cinematic') {
      const bar = easeOut(clamp(local / 1.2)) * Math.min(maxWidth * 0.5, unit * 0.5);
      ctx.fillStyle = accent;
      ctx.fillRect(-bar / 2, blockH / 2 + fontSize * 0.5, bar, Math.max(3, unit * 0.006));
    }
    ctx.restore();
  }

  function drawEffects(ctx, w, h, t, config) {
    const fx = config.effects || {};
    if (fx.sparkles) {
      for (let i = 0; i < 60; i += 1) {
        const speed = 18 + rand(i) * 40;
        const x = (rand(i + 10) * w + Math.sin(t + i) * 20 + w) % w;
        const y = h - ((rand(i + 20) * h + t * speed) % h);
        const tw = 0.3 + 0.7 * Math.abs(Math.sin(t * 2.5 + i));
        ctx.fillStyle = `rgba(255,255,255,${0.55 * tw})`;
        ctx.beginPath();
        ctx.arc(x, y, 1 + rand(i + 30) * 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (fx.grain) {
      ctx.fillStyle = 'rgba(255,255,255,0.07)';
      for (let i = 0; i < 350; i += 1) {
        ctx.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
      }
    }
    if (fx.vignette) {
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.75);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.6)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    }
  }

  function renderFrame(ctx, w, h, t, config, scenes) {
    const total = config.duration;
    const sceneLen = total / scenes.length;
    const index = Math.min(scenes.length - 1, Math.floor(t / sceneLen));
    const local = t - index * sceneLen;
    const scene = scenes[index];

    drawBackground(ctx, w, h, t, config);
    const imgAlpha = clamp(Math.min(local / 0.5, (sceneLen - local) / 0.5));
    drawImage(ctx, w, h, scene.image, local / sceneLen, imgAlpha);
    drawText(ctx, w, h, scene, local, sceneLen, config);
    drawEffects(ctx, w, h, t, config);

    // global fade in/out
    const fade = Math.min(clamp(t / 0.4), clamp((total - t) / 0.5));
    if (fade < 1) {
      ctx.fillStyle = `rgba(0,0,0,${1 - fade})`;
      ctx.fillRect(0, 0, w, h);
    }
  }

  function drawFrame(ctx, w, h, t, config, scenes) {
    if (config.mode === 'cinematic') window.VoxCinema.renderFrame(ctx, w, h, t, config);
    else renderFrame(ctx, w, h, t, config, scenes);
  }

  function pickMime() {
    const candidates = [
      ['video/mp4;codecs=avc1.42E01E', 'mp4'],
      ['video/mp4', 'mp4'],
      ['video/webm;codecs=vp9', 'webm'],
      ['video/webm;codecs=vp8', 'webm'],
      ['video/webm', 'webm'],
    ];
    if (typeof MediaRecorder === 'undefined') return null;
    for (const [mime, ext] of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return { mime, ext };
    }
    return null;
  }

  function loadImages(files) {
    return Promise.all(
      Array.from(files)
        .filter((f) => f.type.startsWith('image/'))
        .slice(0, 10)
        .map(
          (file) =>
            new Promise((resolve, reject) => {
              const url = URL.createObjectURL(file);
              const img = new Image();
              img.onload = () => resolve(img);
              img.onerror = () => reject(new Error(`Could not read image ${file.name}`));
              img.src = url;
            })
        )
    );
  }

  function normalizeConfig(input) {
    return {
      mode: input.mode === 'cinematic' ? 'cinematic' : 'simple',
      plan:
        input.mode === 'cinematic'
          ? window.VoxCinema.normalizePlan(input.plan, input.prompt || input.text)
          : null,
      text: input.text || '',
      images: input.images || [],
      template: input.template || 'cinematic',
      palette: input.palette || 'aurora',
      background: input.background || 'glow',
      motion: input.motion || 'fade',
      aspect: ASPECTS[input.aspect] ? input.aspect : '16:9',
      duration: clamp(Number(input.duration) || 8, 3, 30),
      effects: { sparkles: true, vignette: true, grain: false, glow: true, letterbox: false, ...(input.effects || {}) },
    };
  }

  function createCanvas(config) {
    const [w, h] = ASPECTS[config.aspect];
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return canvas;
  }

  // Records the animation in real time to a video Blob.
  async function render(input, { canvas: given, onProgress, signal } = {}) {
    const config = normalizeConfig(input);
    const scenes = config.mode === 'cinematic' ? null : buildScenes(config);
    const format = pickMime();
    if (!format) throw new Error('This browser cannot record video. Try a recent Chrome, Edge, Firefox or Safari.');
    const canvas = given || createCanvas(config);
    const [w, h] = ASPECTS[config.aspect];
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    const stream = canvas.captureStream(FPS);
    const recorder = new MediaRecorder(stream, {
      mimeType: format.mime,
      videoBitsPerSecond: 5_000_000,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });

    drawFrame(ctx, w, h, 0, config, scenes);
    recorder.start(250);
    const startedAt = performance.now();
    await new Promise((resolve, reject) => {
      const tick = () => {
        if (signal?.aborted) {
          reject(new DOMException('Cancelled', 'AbortError'));
          return;
        }
        const t = (performance.now() - startedAt) / 1000;
        if (t >= config.duration) {
          drawFrame(ctx, w, h, config.duration - 0.001, config, scenes);
          resolve();
          return;
        }
        drawFrame(ctx, w, h, t, config, scenes);
        onProgress?.(t / config.duration);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }).catch((err) => {
      if (recorder.state !== 'inactive') recorder.stop();
      throw err;
    });
    await new Promise((r) => setTimeout(r, 150));
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());

    const blob = new Blob(chunks, { type: format.mime.split(';')[0] });
    if (blob.size === 0) throw new Error('The browser produced an empty video. Please try again.');
    return { blob, mime: blob.type, ext: format.ext, config };
  }

  // ---------- Studio UI ----------
  let studio = null;

  function buildStudio() {
    const root = document.getElementById('videoStudio');
    if (!root) return null;
    const $ = (id) => root.querySelector(`#${id}`);
    const state = { images: [], previewId: 0, rendering: false, abort: null, onDone: null, plan: null, planPrompt: '', fallback: null, fallbackPrompt: null };
    const els = {
      text: $('vsText'), template: $('vsTemplate'), palette: $('vsPalette'),
      background: $('vsBackground'), motion: $('vsMotion'), aspect: $('vsAspect'),
      duration: $('vsDuration'), durationLabel: $('vsDurationLabel'),
      sparkles: $('vsSparkles'), vignette: $('vsVignette'), grain: $('vsGrain'), glow: $('vsGlow'),
      files: $('vsFiles'), fileInfo: $('vsFileInfo'), clear: $('vsClear'),
      canvas: $('vsCanvas'), status: $('vsStatus'), progress: $('vsProgress'),
      create: $('vsCreate'), cancel: $('vsCancel'), close: $('vsClose'),
      prompt: $('vsPrompt'), letterbox: $('vsLetterbox'), aiBackdrops: $('vsAiBackdrops'),
      board: $('vsBoard'), result: $('vsResult'),
      aiPrompt: $('vsAiPrompt'), aiStyle: $('vsAiStyle'), aiQuality: $('vsAiQuality'),
      aiScenes: $('vsAiScenes'), aiScenesLabel: $('vsAiScenesLabel'), aiGrade: $('vsAiGrade'),
      aiMusic: $('vsAiMusic'), aiSfx: $('vsAiSfx'), aiSubs: $('vsAiSubs'), aiTitles: $('vsAiTitles'), aiBars: $('vsAiBars'),
      note: $('vsNote'),
    };
    const modeInputs = root.querySelectorAll('input[name="vsMode"]');
    const currentMode = () => root.querySelector('input[name="vsMode"]:checked')?.value || 'ai';
    const applyMode = () => {
      const mode = currentMode();
      root.querySelectorAll('[data-simple]').forEach((el) => { el.hidden = mode !== 'simple'; });
      root.querySelectorAll('[data-cine]').forEach((el) => { el.hidden = mode !== 'cinematic'; });
      root.querySelectorAll('[data-ai]').forEach((el) => { el.hidden = mode !== 'ai'; });
      root.querySelectorAll('[data-nonai]').forEach((el) => { el.hidden = mode === 'ai'; });
      els.board.hidden = els.board.children.length === 0 || mode === 'simple';
      els.note.hidden = mode !== 'ai';
      els.create.onclick = null;
      els.create.disabled = state.rendering;
      els.result.hidden = true;
      els.canvas.hidden = false;
      els.create.textContent = mode === 'ai' ? 'Generate AI video' : 'Create video';
      state.previewId += 1;
      if (!root.hidden) startPreview();
    };
    modeInputs.forEach((input) => input.addEventListener('change', () => { applyMode(); }));

    const livePlan = () => {
      const prompt = els.prompt.value;
      if (state.plan && state.planPrompt === prompt) return state.plan;
      if (state.fallbackPrompt !== prompt) {
        state.fallback = window.VoxCinema.normalizePlan(window.VoxCinema.fallbackPlan(prompt), prompt);
        state.fallbackPrompt = prompt;
      }
      return state.fallback;
    };

    const currentConfig = () => ({
      mode: currentMode(),
      plan: currentMode() === 'cinematic' ? livePlan() : null,
      text: els.text.value,
      images: state.images,
      template: els.template.value,
      palette: els.palette.value,
      background: els.background.value,
      motion: els.motion.value,
      aspect: els.aspect.value,
      duration: Number(els.duration.value),
      effects: {
        sparkles: els.sparkles.checked, vignette: els.vignette.checked,
        grain: els.grain.checked, glow: els.glow.checked,
        letterbox: currentMode() === 'cinematic' && els.letterbox.checked && els.aspect.value === '16:9',
      },
    });

    function startPreview() {
      const id = ++state.previewId;
      const t0 = performance.now();
      const loop = () => {
        if (id !== state.previewId || state.rendering || root.hidden) return;
        if (currentMode() === 'ai') {
          const [aw, ah] = ASPECTS[els.aspect.value];
          if (els.canvas.width !== aw || els.canvas.height !== ah) { els.canvas.width = aw; els.canvas.height = ah; }
          const c = els.canvas.getContext('2d');
          const g = c.createLinearGradient(0, 0, aw, ah);
          g.addColorStop(0, '#0b1020'); g.addColorStop(1, '#1b1140');
          c.fillStyle = g; c.fillRect(0, 0, aw, ah);
          c.fillStyle = 'rgba(255,255,255,0.75)'; c.textAlign = 'center';
          c.font = `600 ${Math.round(Math.min(aw, ah) * 0.05)}px system-ui, sans-serif`;
          c.fillText('Your AI-generated video appears here', aw / 2, ah / 2);
          return;
        }
        const config = normalizeConfig(currentConfig());
        const scenes = config.mode === 'cinematic' ? null : buildScenes(config);
        const [w, h] = ASPECTS[config.aspect];
        if (els.canvas.width !== w || els.canvas.height !== h) {
          els.canvas.width = w;
          els.canvas.height = h;
        }
        const t = ((performance.now() - t0) / 1000) % config.duration;
        drawFrame(els.canvas.getContext('2d'), w, h, t, config, scenes);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }

    els.aspect.addEventListener('change', () => { if (currentMode() === 'ai') { state.previewId += 1; startPreview(); } });
    els.aiScenes.addEventListener('input', () => { els.aiScenesLabel.textContent = els.aiScenes.value; });
    els.duration.addEventListener('input', () => {
      els.durationLabel.textContent = `${els.duration.value}s`;
    });
    els.files.addEventListener('change', async () => {
      try {
        state.images = await loadImages(els.files.files);
        els.fileInfo.textContent = state.images.length
          ? `${state.images.length} image${state.images.length === 1 ? '' : 's'} added`
          : 'No images added';
      } catch (err) {
        els.status.textContent = err.message;
      }
    });
    els.clear.addEventListener('click', () => {
      state.images = [];
      els.files.value = '';
      els.fileInfo.textContent = 'No images added';
    });

    function close() {
      if (state.rendering) state.abort?.abort();
      state.previewId += 1;
      root.hidden = true;
      document.body.classList.remove('video-studio-open');
    }
    els.close.addEventListener('click', close);
    els.cancel.addEventListener('click', close);
    root.addEventListener('click', (e) => {
      if (e.target === root) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !root.hidden) close();
    });

    const loadDataImage = (data, mimeType) =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Backdrop image could not be decoded.'));
        img.src = `data:${mimeType || 'image/png'};base64,${data}`;
      });

    async function buildCinematicPlan(prompt, notes) {
      let raw = null;
      els.status.textContent = 'Planning your scenes…';
      try {
        const response = await fetch('/api/video/plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt }),
          signal: state.abort.signal,
        });
        if (response.ok) raw = await response.json();
        else notes.push('Used the built-in storyboard (the planner was unavailable).');
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        notes.push('Used the built-in storyboard (the planner was unavailable).');
      }
      const plan = window.VoxCinema.normalizePlan(raw, prompt);
      if (state.images.length) {
        plan.scenes.forEach((scene, i) => { scene.backdrop = state.images[i % state.images.length]; });
      } else if (els.aiBackdrops.checked) {
        for (let i = 0; i < Math.min(4, plan.scenes.length); i += 1) {
          els.status.textContent = `Generating backdrop ${i + 1} of ${Math.min(4, plan.scenes.length)}…`;
          try {
            const response = await fetch('/api/media/image', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                prompt: `Cinematic wide establishing shot, dramatic lighting, highly detailed, no text: ${plan.scenes[i].imagePrompt || plan.scenes[i].caption}`,
              }),
              signal: state.abort.signal,
            });
            if (!response.ok) throw new Error('unavailable');
            const result = await response.json();
            plan.scenes[i].backdrop = await loadDataImage(result.data, result.mimeType);
          } catch (err) {
            if (err.name === 'AbortError') throw err;
            notes.push('AI backdrops were unavailable (quota or limits), so procedural scenes were used for the rest.');
            break;
          }
        }
      }
      return plan;
    }

    function showBoard(plan) {
      els.board.replaceChildren();
      plan.scenes.forEach((scene, i) => {
        const li = document.createElement('li');
        li.textContent = `${scene.title || scene.caption || scene.environment} · ${scene.environment.replace('_', ' ')} · ${scene.camera.replace('_', ' ')} → ${scene.transition}`;
        els.board.appendChild(li);
      });
      els.board.hidden = false;
    }

    const imageToJpeg = (img) => {
      const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.9).split(',')[1];
    };

    async function createAiVideo() {
      const prompt = els.aiPrompt.value.trim();
      if (!prompt) { els.status.textContent = 'Describe the video you want first.'; return; }
      state.rendering = true;
      state.abort = new AbortController();
      els.create.disabled = true;
      els.progress.hidden = false;
      els.progress.value = 0;
      els.result.hidden = true;
      els.canvas.hidden = false;
      const signal = state.abort.signal;
      try {
        const body = {
          prompt,
          options: {
            style: els.aiStyle.value, aspect: els.aspect.value, quality: els.aiQuality.value,
            sceneCount: Number(els.aiScenes.value), grade: els.aiGrade.value || null,
            music: els.aiMusic.checked, sfx: els.aiSfx.checked, subtitles: els.aiSubs.checked,
            overlays: els.aiTitles.checked, letterbox: els.aiBars.checked,
          },
        };
        if (state.images[0]) body.image = { mimeType: 'image/jpeg', data: imageToJpeg(state.images[0]) };
        const start = await fetch('/api/studio/jobs', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
        });
        const started = await start.json().catch(() => ({}));
        if (!start.ok) throw new Error(started.error || 'Could not start the video.');
        let job;
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const poll = await fetch(`/api/studio/jobs/${started.id}`, { signal });
          job = await poll.json().catch(() => ({}));
          if (!poll.ok) throw new Error(job.error || 'Lost track of the video job.');
          els.progress.value = job.progress || 0;
          els.status.textContent = job.message || '';
          if (job.storyboard) {
            els.board.replaceChildren();
            job.storyboard.scenes.forEach((scene, i) => {
              const li = document.createElement('li');
              const st = job.scenes?.[i]?.status || 'queued';
              li.textContent = `${st === 'generated' ? '✓' : st === 'generating' ? '…' : '·'} ${scene.shot.replace('_', ' ')}, ${scene.camera.replace('_', ' ')}: ${scene.description}`;
              els.board.appendChild(li);
            });
            els.board.hidden = false;
          }
          if (job.status === 'done') break;
          if (job.status === 'error') throw new Error(job.error || 'Video generation failed.');
        }
        els.status.textContent = 'Downloading your video…';
        const file = await fetch(job.url, { signal });
        if (!file.ok) throw new Error('The finished video could not be downloaded.');
        const blob = await file.blob();
        const url = URL.createObjectURL(blob);
        els.status.textContent = 'Done.';
        els.canvas.hidden = true;
        els.result.src = url;
        els.result.hidden = false;
        els.result.play?.().catch(() => {});
        const done = state.onDone;
        const label = prompt;
        // keep the studio open so the result can be previewed, then hand it to the chat
        const finish = () => { close(); done?.({ blob, ext: 'mp4', url, text: label, cinematic: 'ai' }); };
        els.create.textContent = 'Add to chat';
        els.create.disabled = false;
        els.create.onclick = finish;
        return;
      } catch (err) {
        els.status.textContent = err.name === 'AbortError' ? 'Cancelled.' : err.message || 'Video generation failed.';
      } finally {
        state.rendering = false;
        els.progress.hidden = true;
        if (!els.create.onclick) els.create.disabled = false;
      }
    }

    els.create.addEventListener('click', async () => {
      if (els.create.onclick) return;
      if (currentMode() === 'ai') return createAiVideo();
      const cine = currentMode() === 'cinematic';
      let config = currentConfig();
      if (cine ? !els.prompt.value.trim() && state.images.length === 0 : !config.text.trim() && config.images.length === 0) {
        els.status.textContent = cine
          ? 'Describe the video you want first.'
          : 'Add some text or at least one image first.';
        return;
      }
      state.rendering = true;
      state.abort = new AbortController();
      els.create.disabled = true;
      els.progress.hidden = false;
      els.progress.value = 0;
      const notes = [];
      if (cine) {
        try {
          const prompt = els.prompt.value.trim() || 'A cinematic montage of my images';
          const plan = await buildCinematicPlan(prompt, notes);
          state.plan = plan;
          state.planPrompt = els.prompt.value;
          showBoard(plan);
          config = { ...currentConfig(), plan };
        } catch (err) {
          els.status.textContent = err.name === 'AbortError' ? 'Cancelled.' : err.message || 'Planning failed.';
          state.rendering = false;
          els.create.disabled = false;
          els.progress.hidden = true;
          if (!root.hidden) startPreview();
          return;
        }
      }
      els.status.textContent = `${notes.join(' ')} Rendering in your browser. Keep this tab open…`.trim();
      try {
        const result = await render(config, {
          canvas: els.canvas,
          signal: state.abort.signal,
          onProgress: (p) => {
            els.progress.value = p;
          },
        });
        els.status.textContent = '';
        const done = state.onDone;
        close();
        done?.({ ...result, url: URL.createObjectURL(result.blob), text: cine ? els.prompt.value : config.text, cinematic: cine });
      } catch (err) {
        els.status.textContent =
          err.name === 'AbortError' ? 'Cancelled.' : err.message || 'Rendering failed.';
      } finally {
        state.rendering = false;
        els.create.disabled = false;
        els.progress.hidden = true;
        if (!root.hidden) startPreview();
      }
    });

    return {
      open({ text, onDone, mode = 'ai' } = {}) {
        state.onDone = onDone;
        els.create.onclick = null;
        els.create.disabled = false;
        const radio = root.querySelector(`input[name="vsMode"][value="${mode}"]`);
        if (radio) radio.checked = true;
        if (typeof text === 'string' && text.trim()) {
          (mode === 'ai' ? els.aiPrompt : mode === 'cinematic' ? els.prompt : els.text).value = text.trim();
        }
        applyMode();
        els.status.textContent = '';
        els.durationLabel.textContent = `${els.duration.value}s`;
        root.hidden = false;
        document.body.classList.add('video-studio-open');
        startPreview();
        (mode === 'ai' ? els.aiPrompt : mode === 'cinematic' ? els.prompt : els.text).focus();
      },
    };
  }

  window.VoxVideoMaker = {
    render,
    buildScenes,
    open(options) {
      studio = studio || buildStudio();
      if (!studio) throw new Error('Video studio is unavailable.');
      studio.open(options);
    },
  };
})();
