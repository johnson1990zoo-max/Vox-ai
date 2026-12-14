/* Vox Cinema: procedural cinematic scene renderer (canvas 2D).
   Stylized environments, camera moves, transitions, lighting and post effects.
   It is NOT photorealistic or AI-generated footage. */
(function () {
  'use strict';

  const ENVIRONMENTS = ['cyber_city', 'space', 'tech', 'ai_character', 'nature', 'tunnel'];
  const CAMERAS = ['push_in', 'pull_out', 'pan_left', 'pan_right', 'tilt_up', 'orbit', 'handheld'];
  const TRANSITIONS = ['crossfade', 'glitch', 'flash', 'wipe', 'zoom'];
  const MOODS = {
    neon: { a: '#00e5ff', b: '#ff2bd6', sky: ['#05010f', '#2a0a4a', '#ff2e88'], grade: 'rgba(120,40,200,0.10)' },
    warm: { a: '#ffd08a', b: '#ff6b3d', sky: ['#1a0f2e', '#a8431f', '#ffb36b'], grade: 'rgba(255,140,60,0.12)' },
    cold: { a: '#9cc8ff', b: '#4a6bff', sky: ['#020611', '#0a2250', '#4a7fd8'], grade: 'rgba(40,90,200,0.12)' },
    matrix: { a: '#6dffa5', b: '#14b85a', sky: ['#000a05', '#03281a', '#0d6b40'], grade: 'rgba(0,160,80,0.10)' },
    mono: { a: '#ffffff', b: '#9aa0aa', sky: ['#050505', '#26272b', '#777b84'], grade: 'rgba(0,0,0,0.05)' },
  };

  const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = (x) => { const t = clamp(x); return t * t * (3 - 2 * t); };
  const rnd = (seed) => { const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  const pick = (list, v, fallback) => (list.includes(v) ? v : fallback);

  // ---------- planning ----------
  const KEYWORDS = [
    ['ai_character', /\b(robot|android|cyborg|ai\b|a\.i\.|artificial intelligence|character|humanoid|assistant|face|droid|machine)\b/i],
    ['cyber_city', /\b(city|cyberpunk|street|neon|skyline|downtown|metropolis|rain|urban|skyscraper|night)\b/i],
    ['space', /\b(space|planet|galaxy|star|stars|nebula|cosmos|universe|orbit|astronaut|moon|mars|alien|spaceship)\b/i],
    ['tech', /\b(tech|technology|data|code|network|hologram|digital|lab|cyber|server|circuit|internet|software|futuristic)\b/i],
    ['nature', /\b(mountain|forest|sunrise|sunset|nature|ocean|sea|lake|landscape|valley|river|dawn|morning)\b/i],
    ['tunnel', /\b(tunnel|warp|hyperspace|portal|energy|speed|vortex|time travel)\b/i],
  ];
  function guessEnvironment(text, index) {
    for (const [env, re] of KEYWORDS) if (re.test(text)) return env;
    return ENVIRONMENTS[index % ENVIRONMENTS.length];
  }
  function guessMood(text, env) {
    if (/\b(sunrise|sunset|warm|golden|dawn|fire|desert)\b/i.test(text)) return 'warm';
    if (/\b(ice|cold|winter|ocean|calm|space|moon)\b/i.test(text)) return 'cold';
    if (/\b(matrix|code|hacker|green)\b/i.test(text)) return 'matrix';
    if (/\b(black and white|noir|monochrome)\b/i.test(text)) return 'mono';
    if (env === 'nature') return 'warm';
    if (env === 'space') return 'cold';
    return 'neon';
  }
  function fallbackPlan(prompt) {
    const text = String(prompt || '').replace(/\r/g, '').trim();
    let parts = text.split('\n').map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) {
      parts = (text.match(/[^.!?]+[.!?]*/g) || [text]).map((p) => p.trim()).filter(Boolean);
    }
    parts = parts.slice(0, 6);
    if (parts.length === 0) parts = ['A cinematic journey'];
    return {
      source: 'fallback',
      scenes: parts.map((part, i) => {
        const environment = guessEnvironment(part, i);
        return {
          environment,
          camera: CAMERAS[i % CAMERAS.length],
          transition: TRANSITIONS[i % TRANSITIONS.length],
          mood: guessMood(part, environment),
          seconds: 3,
          title: i === 0 ? part.split(/\s+/).slice(0, 5).join(' ') : '',
          caption: part.length > 120 ? `${part.slice(0, 117)}…` : part,
          imagePrompt: part,
        };
      }),
    };
  }
  function normalizePlan(plan, prompt) {
    const raw = plan && Array.isArray(plan.scenes) && plan.scenes.length ? plan : fallbackPlan(prompt);
    return {
      source: raw.source || 'model',
      scenes: raw.scenes.slice(0, 6).map((s, i) => {
        const environment = pick(ENVIRONMENTS, s.environment, guessEnvironment(`${s.caption || ''} ${s.imagePrompt || ''}`, i));
        return {
          environment,
          camera: pick(CAMERAS, s.camera, CAMERAS[i % CAMERAS.length]),
          transition: pick(TRANSITIONS, s.transition, TRANSITIONS[i % TRANSITIONS.length]),
          mood: pick(Object.keys(MOODS), s.mood, guessMood(`${s.caption || ''}`, environment)),
          seconds: clamp(Number(s.seconds) || 3, 1, 8),
          title: String(s.title || '').slice(0, 60),
          caption: String(s.caption || '').slice(0, 140),
          imagePrompt: String(s.imagePrompt || s.caption || '').slice(0, 400),
          backdrop: s.backdrop || null,
        };
      }),
    };
  }

  // ---------- camera ----------
  function camera(move, p, t) {
    const e = ease(p);
    const c = { zoom: 1.06, x: 0, y: 0, rot: 0 };
    switch (move) {
      case 'push_in': c.zoom = lerp(1.0, 1.32, e); break;
      case 'pull_out': c.zoom = lerp(1.34, 1.02, e); break;
      case 'pan_left': c.zoom = 1.18; c.x = lerp(0.07, -0.07, e); break;
      case 'pan_right': c.zoom = 1.18; c.x = lerp(-0.07, 0.07, e); break;
      case 'tilt_up': c.zoom = 1.18; c.y = lerp(0.07, -0.07, e); break;
      case 'orbit': c.zoom = lerp(1.08, 1.22, e); c.x = Math.sin(e * Math.PI) * 0.05 - 0.025; c.rot = lerp(-0.03, 0.03, e); break;
      case 'handheld':
        c.zoom = 1.1;
        c.x = Math.sin(t * 2.1) * 0.006 + Math.sin(t * 5.3) * 0.003;
        c.y = Math.cos(t * 1.7) * 0.006 + Math.sin(t * 6.1) * 0.003;
        c.rot = Math.sin(t * 1.3) * 0.004;
        break;
      default: break;
    }
    return c;
  }

  // ---------- environments ----------
  // Each draws a full-frame scene. `cam.x/y` are in frame fractions for parallax; `t` is scene time.
  function sky(ctx, w, h, mood, horizon = 0.7) {
    const g = ctx.createLinearGradient(0, 0, 0, h * horizon);
    g.addColorStop(0, mood.sky[0]); g.addColorStop(0.55, mood.sky[1]); g.addColorStop(1, mood.sky[2]);
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  }
  function glow(ctx, x, y, r, color, alpha = 1) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.save(); ctx.globalAlpha = alpha; ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = g; ctx.fillRect(x - r, y - r, r * 2, r * 2); ctx.restore();
  }

  function cyberCity(ctx, w, h, t, cam, mood, seed) {
    sky(ctx, w, h, mood, 0.72);
    glow(ctx, w * (0.5 - cam.x * 0.3), h * 0.58, h * 0.55, mood.b, 0.55);
    // moon / sun disc
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath(); ctx.arc(w * (0.7 - cam.x * 0.2), h * 0.28, h * 0.07, 0, Math.PI * 2); ctx.fill();
    const layers = [
      { depth: 0.08, count: 34, minH: 0.2, maxH: 0.45, shade: 0.16, win: 0.15, base: 0.72 },
      { depth: 0.22, count: 26, minH: 0.25, maxH: 0.6, shade: 0.09, win: 0.3, base: 0.76 },
      { depth: 0.5, count: 16, minH: 0.35, maxH: 0.85, shade: 0.03, win: 0.45, base: 0.82 },
    ];
    layers.forEach((L, li) => {
      const span = w * 1.5;
      const bw = span / L.count;
      const ox = -cam.x * w * L.depth * 3 - w * 0.25;
      const baseY = h * L.base;
      for (let i = 0; i < L.count; i += 1) {
        const r1 = rnd(seed + li * 100 + i);
        const bh = h * lerp(L.minH, L.maxH, rnd(seed + li * 100 + i + 40));
        const x = ox + i * bw;
        const width = bw * (0.8 + r1 * 0.5);
        const shade = Math.round(L.shade * 255 + r1 * 8);
        ctx.fillStyle = `rgb(${shade},${shade * 0.8 + 4},${shade + 12})`;
        ctx.fillRect(x, baseY - bh, width, bh + h);
        // rim light
        ctx.fillStyle = li === 2 ? mood.a : mood.b;
        ctx.globalAlpha = 0.25 + li * 0.12;
        ctx.fillRect(x, baseY - bh, 2, bh);
        ctx.globalAlpha = 1;
        // windows
        const cols = Math.max(2, Math.floor(width / (9 + li * 3)));
        const rows = Math.floor(bh / (13 + li * 4));
        const cw = width / cols;
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) {
            const k = rnd(seed + i * 31 + r * 7 + c * 13 + li);
            if (k > L.win) continue;
            const flick = k > L.win * 0.9 ? 0.5 + 0.5 * Math.sin(t * 3 + k * 40) : 1;
            ctx.fillStyle = k < L.win * 0.4 ? mood.a : k < L.win * 0.7 ? '#ffe9b0' : mood.b;
            ctx.globalAlpha = (0.35 + li * 0.2) * flick;
            ctx.fillRect(x + c * cw + 2, baseY - bh + r * (13 + li * 4) + 3, cw - 4, 5 + li);
          }
        }
        ctx.globalAlpha = 1;
        // neon sign on near layer
        if (li === 2 && r1 > 0.62) {
          ctx.fillStyle = r1 > 0.8 ? mood.a : mood.b;
          ctx.globalAlpha = 0.8 + 0.2 * Math.sin(t * 6 + i);
          ctx.fillRect(x + width * 0.15, baseY - bh * (0.4 + r1 * 0.3), width * 0.7, 6);
          glow(ctx, x + width / 2, baseY - bh * (0.4 + r1 * 0.3) + 3, width * 0.9, ctx.fillStyle, 0.4);
          ctx.globalAlpha = 1;
        }
      }
    });
    // wet street
    const sy = h * 0.84;
    const g = ctx.createLinearGradient(0, sy, 0, h);
    g.addColorStop(0, '#0a0814'); g.addColorStop(1, '#020208');
    ctx.fillStyle = g; ctx.fillRect(0, sy, w, h - sy);
    const vx = w * (0.5 - cam.x * 0.4);
    ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = 2;
    for (let i = -8; i <= 8; i += 1) { ctx.beginPath(); ctx.moveTo(vx, sy); ctx.lineTo(vx + i * w * 0.28, h); ctx.stroke(); }
    // car light streaks + reflections
    for (let i = 0; i < 9; i += 1) {
      const sp = 0.25 + rnd(seed + i) * 0.5;
      const prog = (t * sp + rnd(seed + i + 9)) % 1;
      const lane = (rnd(seed + i + 3) - 0.5) * 2;
      const y = lerp(sy, h, prog * prog);
      const x = vx + lane * w * 0.28 * prog * 1.5;
      const len = 30 + prog * 160;
      const red = i % 2 === 0;
      const gg = ctx.createLinearGradient(x - len, y, x, y);
      gg.addColorStop(0, 'rgba(0,0,0,0)'); gg.addColorStop(1, red ? 'rgba(255,50,80,0.9)' : 'rgba(255,255,255,0.9)');
      ctx.fillStyle = gg; ctx.fillRect(x - len, y, len, 2 + prog * 4);
      glow(ctx, x, y + 2, 30 + prog * 40, red ? '#ff3050' : '#ffffff', 0.35);
    }
    // fog
    const fog = ctx.createLinearGradient(0, h * 0.55, 0, h * 0.9);
    fog.addColorStop(0, 'rgba(0,0,0,0)'); fog.addColorStop(0.6, `${mood.b}33`); fog.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = fog; ctx.fillRect(0, h * 0.55, w, h * 0.35);
    // rain
    ctx.strokeStyle = 'rgba(180,210,255,0.35)'; ctx.lineWidth = 1.2; ctx.beginPath();
    for (let i = 0; i < 170; i += 1) {
      const x = (rnd(seed + i * 3) * w * 1.2 + t * 90) % (w * 1.2) - w * 0.1;
      const y = ((rnd(seed + i * 3 + 1) * h + t * (900 + rnd(i) * 500)) % (h * 1.1)) - h * 0.05;
      ctx.moveTo(x, y); ctx.lineTo(x - 7, y + 26);
    }
    ctx.stroke();
  }

  function space(ctx, w, h, t, cam, mood, seed) {
    ctx.fillStyle = '#01020a'; ctx.fillRect(0, 0, w, h);
    [[0.25, 0.3, 0.6, mood.b], [0.75, 0.65, 0.7, mood.a], [0.5, 0.5, 0.5, '#6a2cff']].forEach(([x, y, r, c], i) => {
      glow(ctx, w * (x + Math.sin(t * 0.1 + i) * 0.03 - cam.x * 0.15), h * y, h * r, c, 0.32);
    });
    for (let layer = 0; layer < 3; layer += 1) {
      const depth = 0.1 + layer * 0.3;
      for (let i = 0; i < 90; i += 1) {
        const x = ((rnd(seed + layer * 300 + i) * w * 1.3 - cam.x * w * depth * 3 + w * 2) % (w * 1.3)) - w * 0.15;
        const y = rnd(seed + layer * 300 + i + 100) * h - cam.y * h * depth * 3;
        const tw = 0.5 + 0.5 * Math.sin(t * (1 + rnd(i)) * 2 + i);
        ctx.fillStyle = `rgba(255,255,255,${(0.3 + layer * 0.25) * tw})`;
        const s = 0.8 + layer * 0.9 * rnd(seed + i);
        ctx.fillRect(x, y, s, s);
      }
    }
    // planet
    const px = w * (0.68 - cam.x * 0.5), py = h * 0.5, pr = h * 0.3;
    glow(ctx, px, py, pr * 1.8, mood.a, 0.22);
    ctx.save();
    ctx.beginPath(); ctx.arc(px, py, pr, 0, Math.PI * 2); ctx.clip();
    const pg = ctx.createRadialGradient(px - pr * 0.45, py - pr * 0.4, pr * 0.1, px, py, pr * 1.05);
    pg.addColorStop(0, mood.sky[2]); pg.addColorStop(0.5, mood.sky[1]); pg.addColorStop(1, '#000');
    ctx.fillStyle = pg; ctx.fillRect(px - pr, py - pr, pr * 2, pr * 2);
    ctx.globalAlpha = 0.18; ctx.strokeStyle = '#fff'; ctx.lineWidth = pr * 0.05;
    for (let b = 0; b < 7; b += 1) { ctx.beginPath(); ctx.ellipse(px + Math.sin(t * 0.2 + b) * 8, py - pr + b * pr * 0.3, pr, pr * 0.06, 0, 0, Math.PI * 2); ctx.stroke(); }
    ctx.restore();
    ctx.save(); ctx.strokeStyle = mood.a; ctx.globalAlpha = 0.6; ctx.lineWidth = 3;
    ctx.shadowColor = mood.a; ctx.shadowBlur = 24;
    ctx.beginPath(); ctx.arc(px, py, pr, -2.4, -0.6); ctx.stroke(); ctx.restore();
    // ring
    ctx.save(); ctx.translate(px, py); ctx.rotate(-0.35);
    for (let k = 0; k < 4; k += 1) {
      ctx.strokeStyle = `rgba(255,255,255,${0.22 - k * 0.04})`; ctx.lineWidth = 3 + k * 2;
      ctx.beginPath(); ctx.ellipse(0, 0, pr * (1.45 + k * 0.12), pr * (0.34 + k * 0.03), 0, Math.PI, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
    // asteroids
    for (let i = 0; i < 14; i += 1) {
      const sp = 0.03 + rnd(seed + i) * 0.06;
      const x = ((rnd(seed + i + 50) + t * sp) % 1.2 - 0.1) * w - cam.x * w * 0.8;
      const y = rnd(seed + i + 70) * h * 0.9;
      const r = 3 + rnd(seed + i + 90) * 10;
      ctx.fillStyle = '#20222c'; ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.7, t + i, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.15)'; ctx.fillRect(x - r * 0.5, y - r * 0.5, r * 0.4, r * 0.2);
    }
    glow(ctx, w * 0.12, h * 0.15, h * 0.4, '#ffffff', 0.25);
  }

  function tech(ctx, w, h, t, cam, mood, seed) {
    const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, '#01040c'); g.addColorStop(1, mood.sky[1]);
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    const hy = h * (0.58 + cam.y * 0.2);
    // data streams
    ctx.font = `${Math.max(12, h * 0.022)}px monospace`;
    for (let i = 0; i < 38; i += 1) {
      const x = (i / 38) * w * 1.1 - cam.x * w * 0.2;
      const speed = 40 + rnd(seed + i) * 120;
      for (let k = 0; k < 9; k += 1) {
        const y = ((t * speed + rnd(seed + i + 50) * h + k * h * 0.045) % (hy));
        ctx.fillStyle = k === 0 ? '#fff' : mood.a;
        ctx.globalAlpha = (1 - k / 9) * 0.5;
        ctx.fillText(String.fromCharCode(0x30a0 + Math.floor(rnd(seed + i + k + Math.floor(t * 4)) * 60)), x, y);
      }
    }
    ctx.globalAlpha = 1;
    // perspective floor grid
    const vx = w * (0.5 - cam.x * 0.5);
    ctx.strokeStyle = mood.a; ctx.lineWidth = 1.4; ctx.globalAlpha = 0.45;
    for (let i = -14; i <= 14; i += 1) { ctx.beginPath(); ctx.moveTo(vx, hy); ctx.lineTo(vx + i * w * 0.18, h); ctx.stroke(); }
    for (let i = 0; i < 14; i += 1) {
      const f = ((i + (t * 0.6) % 1) / 14); const y = hy + (h - hy) * f * f;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    glow(ctx, vx, hy, w * 0.5, mood.b, 0.25);
    // holographic globe
    const cx = w * (0.5 - cam.x * 0.25), cy = h * 0.42, r = h * 0.24;
    glow(ctx, cx, cy, r * 2.2, mood.a, 0.35);
    ctx.save(); ctx.strokeStyle = mood.a; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    for (let k = 0; k < 6; k += 1) {
      const a = t * 0.6 + (k * Math.PI) / 6;
      ctx.beginPath(); ctx.ellipse(cx, cy, Math.abs(Math.cos(a)) * r, r, 0, 0, Math.PI * 2); ctx.globalAlpha = 0.65; ctx.stroke();
    }
    for (let k = -2; k <= 2; k += 1) {
      const lat = (k / 3) * 1.1; const rr = Math.cos(lat) * r;
      ctx.beginPath(); ctx.ellipse(cx, cy + Math.sin(lat) * r, rr, rr * 0.22, 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (let k = 0; k < 2; k += 1) {
      ctx.strokeStyle = mood.b; ctx.beginPath();
      ctx.ellipse(cx, cy, r * 1.35, r * 0.3, t * (k ? -0.5 : 0.4) + k, 0, Math.PI * 1.4); ctx.stroke();
    }
    // node markers
    for (let k = 0; k < 7; k += 1) {
      const a = t * 0.6 + k * 0.9; const px = cx + Math.sin(a) * r * 0.9 * Math.cos(k), py = cy + Math.cos(k * 1.7) * r * 0.7;
      if (Math.cos(a) > -0.2) { ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(px, py, 3, 0, Math.PI * 2); ctx.fill(); }
    }
    ctx.restore();
    // floating UI panels
    [[0.12, 0.3, 0.2, 0.28, 0.4], [0.72, 0.22, 0.17, 0.22, 0.8], [0.76, 0.55, 0.15, 0.2, 1.3]].forEach(([x, y, pw, ph, ph0], i) => {
      const px = w * (x - cam.x * (0.3 + i * 0.1)), py = h * (y + Math.sin(t + ph0) * 0.01);
      ctx.save(); ctx.globalAlpha = 0.85;
      ctx.fillStyle = 'rgba(10,30,60,0.55)'; ctx.strokeStyle = mood.a; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.roundRect(px, py, w * pw, h * ph, 10); ctx.fill(); ctx.stroke();
      for (let b = 0; b < 6; b += 1) {
        const bw = (0.3 + 0.6 * Math.abs(Math.sin(t * 0.8 + b + ph0))) * w * pw * 0.8;
        ctx.fillStyle = b % 3 === 0 ? mood.b : mood.a; ctx.globalAlpha = 0.7;
        ctx.fillRect(px + 12, py + 16 + b * (h * ph - 30) / 6, bw, 5);
      }
      ctx.restore();
    });
  }

  function neuralBackdrop(ctx, w, h, t, cam, mood, seed) {
    const g = ctx.createRadialGradient(w / 2, h * 0.45, 0, w / 2, h * 0.45, h);
    g.addColorStop(0, mood.sky[1]); g.addColorStop(1, '#010208');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    const nodes = [];
    for (let i = 0; i < 46; i += 1) {
      nodes.push([
        (rnd(seed + i) + Math.sin(t * 0.2 + i) * 0.02) * w * 1.1 - cam.x * w * 0.15,
        (rnd(seed + i + 80) + Math.cos(t * 0.25 + i) * 0.02) * h,
      ]);
    }
    ctx.lineWidth = 1;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const d = Math.hypot(nodes[i][0] - nodes[j][0], nodes[i][1] - nodes[j][1]);
        if (d < h * 0.22) {
          ctx.strokeStyle = mood.a; ctx.globalAlpha = (1 - d / (h * 0.22)) * 0.35;
          ctx.beginPath(); ctx.moveTo(nodes[i][0], nodes[i][1]); ctx.lineTo(nodes[j][0], nodes[j][1]); ctx.stroke();
          const pp = (t * 0.6 + i * 0.13) % 1;
          ctx.globalAlpha = 0.9; ctx.fillStyle = '#fff';
          ctx.fillRect(lerp(nodes[i][0], nodes[j][0], pp) - 1.5, lerp(nodes[i][1], nodes[j][1], pp) - 1.5, 3, 3);
        }
      }
    }
    ctx.globalAlpha = 1;
    nodes.forEach(([x, y], i) => { ctx.fillStyle = i % 4 === 0 ? mood.b : mood.a; ctx.beginPath(); ctx.arc(x, y, 2.4, 0, Math.PI * 2); ctx.fill(); });
  }

  function aiCharacter(ctx, w, h, t, cam, mood, seed) {
    neuralBackdrop(ctx, w, h, t, cam, mood, seed);
    const cx = w * (0.5 - cam.x * 0.35), cy = h * 0.46, u = h;
    glow(ctx, cx, cy, u * 0.7, mood.a, 0.35);
    // halo rings
    ctx.save(); ctx.translate(cx, cy); ctx.strokeStyle = mood.a;
    for (let k = 0; k < 3; k += 1) {
      ctx.globalAlpha = 0.5 - k * 0.12; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.ellipse(0, 0, u * (0.36 + k * 0.07), u * (0.36 + k * 0.07), t * (0.2 + k * 0.1), 0.3, Math.PI * (1.2 + k * 0.2)); ctx.stroke();
    }
    ctx.restore();
    // shoulders
    const sg = ctx.createLinearGradient(0, cy + u * 0.2, 0, h);
    sg.addColorStop(0, '#2a3040'); sg.addColorStop(1, '#06070c');
    ctx.fillStyle = sg;
    ctx.beginPath();
    ctx.moveTo(cx - u * 0.62, h); ctx.quadraticCurveTo(cx - u * 0.6, cy + u * 0.3, cx - u * 0.2, cy + u * 0.26);
    ctx.lineTo(cx + u * 0.2, cy + u * 0.26); ctx.quadraticCurveTo(cx + u * 0.6, cy + u * 0.3, cx + u * 0.62, h); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = mood.a; ctx.globalAlpha = 0.7; ctx.lineWidth = 2; ctx.stroke(); ctx.globalAlpha = 1;
    // chest core
    glow(ctx, cx, cy + u * 0.46, u * 0.12, mood.b, 0.9);
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(cx, cy + u * 0.46, u * 0.014, 0, Math.PI * 2); ctx.fill();
    // neck
    ctx.fillStyle = '#121620'; ctx.fillRect(cx - u * 0.06, cy + u * 0.14, u * 0.12, u * 0.14);
    ctx.strokeStyle = 'rgba(120,200,255,0.25)'; ctx.lineWidth = 2;
    for (let k = 0; k < 4; k += 1) { ctx.beginPath(); ctx.moveTo(cx - u * 0.06, cy + u * (0.16 + k * 0.03)); ctx.lineTo(cx + u * 0.06, cy + u * (0.16 + k * 0.03)); ctx.stroke(); }
    // head
    const hw = u * 0.3, hh = u * 0.38, hx = cx - hw / 2, hy = cy - hh * 0.62;
    const hg = ctx.createLinearGradient(hx, hy, hx + hw, hy + hh);
    hg.addColorStop(0, '#5b6577'); hg.addColorStop(0.45, '#1b2130'); hg.addColorStop(1, '#0a0c14');
    ctx.fillStyle = hg; ctx.beginPath(); ctx.roundRect(hx, hy, hw, hh, u * 0.11); ctx.fill();
    ctx.strokeStyle = mood.a; ctx.globalAlpha = 0.6; ctx.lineWidth = 2; ctx.stroke(); ctx.globalAlpha = 1;
    // ears
    [-1, 1].forEach((s) => {
      ctx.fillStyle = '#0e121c'; ctx.beginPath(); ctx.roundRect(cx + s * hw * 0.5 - (s < 0 ? u * 0.03 : 0), cy - u * 0.04, u * 0.03, u * 0.09, 6); ctx.fill();
      glow(ctx, cx + s * hw * 0.52, cy, u * 0.05, mood.b, 0.7);
    });
    // visor
    const vx = hx + hw * 0.1, vy = hy + hh * 0.3, vw = hw * 0.8, vh = hh * 0.26;
    ctx.fillStyle = '#02040a'; ctx.beginPath(); ctx.roundRect(vx, vy, vw, vh, vh / 2); ctx.fill();
    const look = Math.sin(t * 0.7) * vw * 0.05;
    const blink = (t % 4.2) < 0.12 ? 0.15 : 1;
    [-1, 1].forEach((s) => {
      const ex = cx + s * vw * 0.22 + look, ey = vy + vh / 2;
      glow(ctx, ex, ey, vh * 1.3, mood.a, 0.9);
      ctx.fillStyle = '#eaffff'; ctx.beginPath(); ctx.ellipse(ex, ey, vw * 0.06, vh * 0.28 * blink, 0, 0, Math.PI * 2); ctx.fill();
    });
    // speaking equalizer mouth
    const my = hy + hh * 0.72;
    for (let k = -5; k <= 5; k += 1) {
      const bh = u * 0.008 + Math.abs(Math.sin(t * 9 + k * 1.3)) * u * 0.028 * (1 - Math.abs(k) / 7);
      ctx.fillStyle = mood.a; ctx.globalAlpha = 0.85; ctx.fillRect(cx + k * u * 0.014 - 2, my - bh / 2, 4, bh);
    }
    ctx.globalAlpha = 1;
    // forehead circuit traces
    ctx.strokeStyle = mood.b; ctx.lineWidth = 1.5; ctx.globalAlpha = 0.6 + 0.3 * Math.sin(t * 3);
    ctx.beginPath(); ctx.moveTo(cx - hw * 0.3, hy + hh * 0.18); ctx.lineTo(cx - hw * 0.1, hy + hh * 0.18); ctx.lineTo(cx, hy + hh * 0.1); ctx.lineTo(cx + hw * 0.3, hy + hh * 0.1); ctx.stroke();
    ctx.globalAlpha = 1;
    // specular rim from the left
    const rim = ctx.createLinearGradient(hx, 0, hx + hw * 0.25, 0);
    rim.addColorStop(0, 'rgba(255,255,255,0.28)'); rim.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = rim; ctx.beginPath(); ctx.roundRect(hx, hy, hw * 0.25, hh, u * 0.11); ctx.fill();
  }

  function nature(ctx, w, h, t, cam, mood, seed) {
    sky(ctx, w, h, mood, 0.66);
    const sx = w * (0.62 - cam.x * 0.2), sy = h * 0.4;
    glow(ctx, sx, sy, h * 0.7, mood.sky[2], 0.85);
    ctx.fillStyle = '#fff6dd'; ctx.beginPath(); ctx.arc(sx, sy, h * 0.045, 0, Math.PI * 2); ctx.fill();
    // god rays
    ctx.save(); ctx.translate(sx, sy); ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 9; i += 1) {
      const a = -Math.PI * 0.95 + i * 0.22 + Math.sin(t * 0.2 + i) * 0.03;
      ctx.fillStyle = 'rgba(255,220,160,0.07)'; ctx.beginPath(); ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(a - 0.04) * w * 1.4, Math.sin(a - 0.04) * w * 1.4);
      ctx.lineTo(Math.cos(a + 0.04) * w * 1.4, Math.sin(a + 0.04) * w * 1.4); ctx.fill();
    }
    ctx.restore();
    // clouds
    for (let i = 0; i < 6; i += 1) {
      const x = ((rnd(seed + i) + t * 0.01 * (1 + i * 0.2)) % 1.3 - 0.15) * w;
      ctx.fillStyle = 'rgba(255,255,255,0.08)'; ctx.beginPath(); ctx.ellipse(x, h * (0.12 + rnd(seed + i + 5) * 0.25), w * 0.14, h * 0.025, 0, 0, Math.PI * 2); ctx.fill();
    }
    const shades = ['#6b4f6e', '#4a3b5e', '#33294c', '#201c3a', '#0f0e24'];
    shades.forEach((col, li) => {
      const depth = 0.05 + li * 0.14;
      const base = h * (0.5 + li * 0.07);
      const amp = h * (0.12 - li * 0.012);
      ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(0, h);
      for (let x = 0; x <= w; x += 8) {
        const xx = x + cam.x * w * depth * 3 + seed * 37 + li * 400;
        const y = base - (Math.sin(xx / (170 - li * 14)) * 0.5 + Math.sin(xx / (63 + li * 9)) * 0.28 + Math.sin(xx / 29) * 0.08) * amp;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h); ctx.closePath(); ctx.fill();
      const mg = ctx.createLinearGradient(0, base - amp, 0, base + amp * 0.4);
      mg.addColorStop(0, 'rgba(0,0,0,0)'); mg.addColorStop(1, `${mood.sky[2]}44`);
      ctx.fillStyle = mg; ctx.fill();
    });
    // lake
    const ly = h * 0.8;
    const lg = ctx.createLinearGradient(0, ly, 0, h); lg.addColorStop(0, mood.sky[2]); lg.addColorStop(1, '#050310');
    ctx.fillStyle = lg; ctx.fillRect(0, ly, w, h - ly);
    ctx.strokeStyle = 'rgba(255,240,210,0.35)'; ctx.lineWidth = 2;
    for (let i = 0; i < 26; i += 1) {
      const y = ly + ((i * 0.04 + t * 0.03) % 1) * (h - ly);
      const wd = 20 + rnd(seed + i) * 120 * ((y - ly) / (h - ly) + 0.2);
      ctx.beginPath(); ctx.moveTo(sx - wd + Math.sin(t * 2 + i) * 6, y); ctx.lineTo(sx + wd + Math.sin(t * 2 + i) * 6, y); ctx.stroke();
    }
    // birds
    ctx.strokeStyle = 'rgba(15,10,30,0.8)'; ctx.lineWidth = 2;
    for (let i = 0; i < 5; i += 1) {
      const x = ((rnd(seed + i + 20) + t * 0.04) % 1.2 - 0.1) * w, y = h * (0.2 + rnd(seed + i + 30) * 0.15 + Math.sin(t + i) * 0.01);
      const flap = Math.sin(t * 8 + i) * 6;
      ctx.beginPath(); ctx.moveTo(x - 12, y - flap); ctx.quadraticCurveTo(x - 5, y - 6, x, y); ctx.quadraticCurveTo(x + 5, y - 6, x + 12, y - flap); ctx.stroke();
    }
    // mist
    const mist = ctx.createLinearGradient(0, h * 0.62, 0, h * 0.82);
    mist.addColorStop(0, 'rgba(255,255,255,0)'); mist.addColorStop(0.5, 'rgba(255,230,210,0.16)'); mist.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = mist; ctx.fillRect(0, h * 0.62, w, h * 0.2);
  }

  function tunnel(ctx, w, h, t, cam, mood, seed) {
    ctx.fillStyle = '#01010a'; ctx.fillRect(0, 0, w, h);
    const cx = w * (0.5 - cam.x * 0.4), cy = h * (0.5 - cam.y * 0.4);
    glow(ctx, cx, cy, h * 0.9, mood.b, 0.5);
    const n = 26;
    for (let i = n; i >= 0; i -= 1) {
      const f = ((i + (t * 1.6) % 1) / n);
      const r = Math.pow(f, 2.4) * Math.hypot(w, h) * 0.75 + 4;
      ctx.save(); ctx.translate(cx, cy); ctx.rotate(t * 0.25 + f * 1.8);
      ctx.strokeStyle = i % 3 === 0 ? mood.b : mood.a; ctx.globalAlpha = Math.min(1, f * 1.8) * 0.9;
      ctx.lineWidth = 1 + f * 5;
      ctx.beginPath();
      for (let k = 0; k < 6; k += 1) { const a = (k / 6) * Math.PI * 2; ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r); }
      ctx.closePath(); ctx.stroke();
      ctx.lineWidth = (1 + f * 5) * 3; ctx.globalAlpha *= 0.18; ctx.stroke(); ctx.restore();
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1.2;
    for (let i = 0; i < 70; i += 1) {
      const a = rnd(seed + i) * Math.PI * 2; const f = (t * (0.5 + rnd(i + 9)) + rnd(seed + i + 33)) % 1;
      const r0 = f * f * h * 0.6, r1 = (f + 0.08) * (f + 0.08) * h * 0.9;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); ctx.stroke();
    }
    glow(ctx, cx, cy, h * 0.18, '#ffffff', 0.9);
  }

  function backdrop(ctx, w, h, t, cam, mood, seed, img) {
    const s = Math.max(w / img.width, h / img.height) * 1.12;
    const dw = img.width * s, dh = img.height * s;
    ctx.drawImage(img, (w - dw) / 2 - cam.x * w * 0.5, (h - dh) / 2 - cam.y * h * 0.5, dw, dh);
    // atmospheric light leak + dust
    glow(ctx, w * (0.2 + Math.sin(t * 0.3) * 0.1), h * 0.2, h * 0.7, mood.b, 0.22);
    for (let i = 0; i < 50; i += 1) {
      const x = (rnd(seed + i) * w + Math.sin(t * 0.5 + i) * 30 + w) % w, y = h - ((rnd(seed + i + 9) * h + t * (15 + rnd(i) * 25)) % h);
      ctx.fillStyle = `rgba(255,255,255,${0.1 + 0.25 * Math.abs(Math.sin(t + i))})`; ctx.fillRect(x, y, 2, 2);
    }
  }

  const ENV_DRAW = { cyber_city: cyberCity, space, tech, ai_character: aiCharacter, nature, tunnel };

  // ---------- scene composition ----------
  function drawScene(ctx, w, h, scene, local, len, index, post) {
    const mood = MOODS[scene.mood] || MOODS.neon;
    const t = Math.max(0, local);
    const p = clamp(local / len);
    const cam = camera(scene.camera, p, t);
    const seed = index * 17 + 3;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(cam.rot);
    ctx.scale(cam.zoom, cam.zoom);
    ctx.translate(-w / 2, -h / 2);
    if (scene.backdrop) backdrop(ctx, w, h, t, cam, mood, seed, scene.backdrop);
    else (ENV_DRAW[scene.environment] || tunnel)(ctx, w, h, t, cam, mood, seed);
    ctx.restore();

    // lighting: sweeping light + color grade
    glow(ctx, w * (0.15 + 0.7 * ((t * 0.08 + index * 0.3) % 1)), h * 0.1, h * 0.8, mood.a, 0.08);
    ctx.fillStyle = mood.grade; ctx.fillRect(0, 0, w, h);
    if (post.flare) {
      const fx = w * (0.8 - p * 0.15), fy = h * 0.25;
      glow(ctx, fx, fy, h * 0.18, '#ffffff', 0.35);
      ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = `${mood.a}55`;
      ctx.fillRect(0, fy - 1.5, w, 3); ctx.restore();
    }
    drawTitles(ctx, w, h, scene, local, len, mood);
  }

  function drawTitles(ctx, w, h, scene, local, len, mood) {
    const unit = Math.min(w, h);
    const fade = clamp(Math.min(local / 0.7, (len - local) / 0.5));
    if (scene.title) {
      const k = ease(clamp(local / 1.1));
      ctx.save(); ctx.globalAlpha = fade; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `800 ${unit * 0.085}px "Inter", Arial, sans-serif`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${unit * (0.03 - 0.02 * k)}px`;
      ctx.shadowColor = mood.a; ctx.shadowBlur = unit * 0.04; ctx.fillStyle = '#fff';
      const lines = wrapLines(ctx, scene.title.toUpperCase(), w * 0.86);
      lines.forEach((l, i) => ctx.fillText(l, w / 2, h * 0.4 + (i - (lines.length - 1) / 2) * unit * 0.1 + (1 - k) * 18));
      ctx.shadowBlur = 0; ctx.fillStyle = mood.a;
      const bar = k * unit * 0.4; ctx.fillRect(w / 2 - bar / 2, h * 0.4 + (lines.length / 2) * unit * 0.1 + 8, bar, 3);
      ctx.restore();
    }
    if (scene.caption) {
      const k = ease(clamp((local - 0.3) / 0.8));
      ctx.save(); ctx.globalAlpha = fade * k; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `500 ${unit * 0.034}px "Inter", Arial, sans-serif`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = '1px';
      const lines = wrapLines(ctx, scene.caption, w * 0.8);
      const y0 = h * 0.86 - (lines.length - 1) * unit * 0.022;
      ctx.shadowColor = 'rgba(0,0,0,0.9)'; ctx.shadowBlur = 10; ctx.fillStyle = '#f4f7ff';
      lines.forEach((l, i) => ctx.fillText(l, w / 2, y0 + i * unit * 0.045));
      ctx.restore();
    }
  }
  function wrapLines(ctx, text, maxWidth) {
    const words = text.split(/\s+/); const lines = []; let line = '';
    words.forEach((word) => {
      const test = line ? `${line} ${word}` : word;
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = word; } else line = test;
    });
    if (line) lines.push(line);
    return lines.slice(0, 3);
  }

  // ---------- transitions + post ----------
  let bufA = null; let bufB = null; let bloomBuf = null;
  function buffers(w, h) {
    if (!bufA || bufA.width !== w || bufA.height !== h) {
      bufA = document.createElement('canvas'); bufB = document.createElement('canvas');
      bufA.width = bufB.width = w; bufA.height = bufB.height = h;
      bloomBuf = document.createElement('canvas'); bloomBuf.width = Math.ceil(w / 5); bloomBuf.height = Math.ceil(h / 5);
    }
  }

  function transition(ctx, w, h, A, B, kind, e, t) {
    ctx.globalAlpha = 1;
    if (kind === 'flash') {
      ctx.drawImage(e < 0.5 ? A : B, 0, 0);
      ctx.fillStyle = `rgba(255,255,255,${1 - Math.abs(e - 0.5) * 2})`; ctx.fillRect(0, 0, w, h);
    } else if (kind === 'wipe') {
      ctx.drawImage(A, 0, 0);
      const x = w * e; ctx.save(); ctx.beginPath(); ctx.rect(0, 0, x, h); ctx.clip(); ctx.drawImage(B, 0, 0); ctx.restore();
      const g = ctx.createLinearGradient(x - 30, 0, x + 30, 0);
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.5, 'rgba(255,255,255,0.8)'); g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g; ctx.fillRect(x - 30, 0, 60, h);
    } else if (kind === 'zoom') {
      const sa = 1 + e * 0.6; ctx.globalAlpha = 1 - e;
      ctx.drawImage(A, -(sa - 1) * w / 2, -(sa - 1) * h / 2, w * sa, h * sa);
      const sb = 1.4 - e * 0.4; ctx.globalAlpha = e;
      ctx.drawImage(B, -(sb - 1) * w / 2, -(sb - 1) * h / 2, w * sb, h * sb);
      ctx.globalAlpha = 1;
    } else if (kind === 'glitch') {
      const slices = 22; const sh = h / slices; const seed = Math.floor(t * 24);
      for (let i = 0; i < slices; i += 1) {
        const useB = rnd(seed * 7 + i) < e;
        const off = (rnd(seed * 3 + i) - 0.5) * w * 0.12 * Math.sin(e * Math.PI);
        ctx.drawImage(useB ? B : A, 0, i * sh, w, sh, off, i * sh, w, sh);
      }
      ctx.save(); ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 5; i += 1) {
        ctx.fillStyle = i % 2 ? 'rgba(255,0,120,0.25)' : 'rgba(0,255,255,0.25)';
        ctx.fillRect(rnd(seed + i) * w * 0.5, rnd(seed + i + 9) * h, w * (0.2 + rnd(i) * 0.5), 4 + rnd(seed * 2 + i) * 14);
      }
      ctx.restore();
    } else {
      ctx.drawImage(A, 0, 0); ctx.globalAlpha = e; ctx.drawImage(B, 0, 0); ctx.globalAlpha = 1;
    }
  }

  function postProcess(ctx, w, h, t, opts) {
    // bloom: blur by down/up-scaling and add back
    const b = bloomBuf.getContext('2d');
    b.clearRect(0, 0, bloomBuf.width, bloomBuf.height);
    b.drawImage(ctx.canvas, 0, 0, bloomBuf.width, bloomBuf.height);
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 0.45; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bloomBuf, 0, 0, w, h); ctx.restore();
    // chromatic edge tint
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    const ca = ctx.createLinearGradient(0, 0, w, 0);
    ca.addColorStop(0, 'rgba(255,0,80,0.05)'); ca.addColorStop(0.15, 'rgba(0,0,0,0)'); ca.addColorStop(0.85, 'rgba(0,0,0,0)'); ca.addColorStop(1, 'rgba(0,160,255,0.05)');
    ctx.fillStyle = ca; ctx.fillRect(0, 0, w, h); ctx.restore();
    if (opts.vignette !== false) {
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.8);
      g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,0.65)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    }
    if (opts.grain) {
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      for (let i = 0; i < 420; i += 1) ctx.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
    }
    if (opts.letterbox) {
      const bar = Math.max(0, (h - w / 2.39) / 2);
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, bar); ctx.fillRect(0, h - bar, w, bar);
    }
  }

  function renderFrame(ctx, w, h, t, config) {
    buffers(w, h);
    const scenes = config.plan.scenes;
    const total = config.duration;
    const weightSum = scenes.reduce((s, x) => s + x.seconds, 0);
    let start = 0; let index = scenes.length - 1; const bounds = [];
    scenes.forEach((s) => { const len = (s.seconds / weightSum) * total; bounds.push([start, len]); start += len; });
    for (let i = 0; i < bounds.length; i += 1) { if (t < bounds[i][0] + bounds[i][1]) { index = i; break; } }
    const [s0, len] = bounds[index];
    const local = t - s0;
    const scene = scenes[index];
    const post = { flare: true };
    const next = scenes[index + 1];
    const tr = next ? Math.min(0.9, len * 0.3, bounds[index + 1][1] * 0.4) : 0;

    if (next && local > len - tr) {
      const e = ease((local - (len - tr)) / tr);
      drawScene(bufA.getContext('2d'), w, h, scene, local, len, index, post);
      drawScene(bufB.getContext('2d'), w, h, next, local - len, bounds[index + 1][1], index + 1, post);
      transition(ctx, w, h, bufA, bufB, scene.transition, e, t);
    } else {
      drawScene(ctx, w, h, scene, local, len, index, post);
    }
    postProcess(ctx, w, h, t, config.effects || {});
    const fade = Math.min(clamp(t / 0.5), clamp((total - t) / 0.6));
    if (fade < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - fade})`; ctx.fillRect(0, 0, w, h); }
  }

  window.VoxCinema = { renderFrame, fallbackPlan, normalizePlan, ENVIRONMENTS, CAMERAS, TRANSITIONS };
})();
