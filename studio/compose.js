// Professional editing with FFmpeg: camera moves, color grade, motion blur, beat-snapped
// transitions, subtitles/titles (ASS), synthesized music and sound effects, final export.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';
import { CAMERAS } from './storyboard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg';
const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FPS = 30;

export const OUTPUT_SIZES = {
  '1080p': { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [720, 720] },
};

export function run(args, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`)));
    if (input) child.stdin.end(input);
  });
}

export function probeDuration(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-i', file]);
    let out = '';
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => {
      const m = out.match(/Duration: (\d+):(\d+):(\d+\.?\d*)/);
      if (!m) return reject(new Error('Could not read clip duration.'));
      resolve(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
  });
}

export async function extractLastFrame(clip, destination) {
  await run(['-sseof', '-0.15', '-i', clip, '-frames:v', '1', '-update', '1', destination]);
}

export const GRADES = {
  teal_orange: 'eq=contrast=1.08:saturation=1.14:gamma=0.97,colorbalance=rs=-0.05:bs=0.06:rh=0.08:gh=0.02:bh=-0.07,curves=preset=medium_contrast',
  natural: 'eq=contrast=1.04:saturation=1.05,curves=preset=medium_contrast',
  warm: 'eq=contrast=1.06:saturation=1.1,colorbalance=rs=0.05:rm=0.04:rh=0.06:bs=-0.06:bh=-0.05,curves=preset=medium_contrast',
  cold: 'eq=contrast=1.08:saturation=0.95,colorbalance=rs=-0.06:bs=0.08:bm=0.04:bh=0.05:rh=-0.03,curves=preset=medium_contrast',
  anime: 'eq=contrast=1.06:saturation=1.3:brightness=0.01,unsharp=5:5:0.7:5:5:0',
  noir: 'hue=s=0.12,eq=contrast=1.25:brightness=-0.03,curves=preset=strong_contrast',
  none: 'null',
};

function cameraFilter(move, frames, [W, H]) {
  const N = Math.max(2, frames);
  const p = `(on/${N})`;
  const e = `(${p}*${p}*(3-2*${p}))`; // smoothstep easing
  const centered = "x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'";
  switch (move) {
    case 'zoom_in': return `zoompan=z='1.0+0.14*${e}':${centered}:d=1:s=${W}x${H}:fps=${FPS}`;
    case 'zoom_out': return `zoompan=z='1.14-0.14*${e}':${centered}:d=1:s=${W}x${H}:fps=${FPS}`;
    case 'pan_left': return `zoompan=z='1.12':x='(iw-iw/zoom)*(1-${e})':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${FPS}`;
    case 'pan_right': return `zoompan=z='1.12':x='(iw-iw/zoom)*${e}':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${FPS}`;
    default: return `zoompan=z='1.0':${centered}:d=1:s=${W}x${H}:fps=${FPS}`;
  }
}

// Stage 1: one clip -> camera move + framing + grade + motion blur + sharpen + grain, at output size.
export async function processClip({ input, output, scene, size, grade, duration, letterbox, fast = false }) {
  const [W, H] = size;
  const frames = Math.round(duration * FPS);
  const move = CAMERAS[scene.camera]?.post || 'none';
  const big = fast ? 1.5 : 2; // work above output size so the digital move stays smooth
  const bw = Math.round((W * big) / 2) * 2;
  const bh = Math.round((H * big) / 2) * 2;
  const chain = [
    `fps=${FPS}`,
    `scale=${bw}:${bh}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${bw}:${bh}`,
    'setsar=1',
    cameraFilter(move, frames, [W, H]),
    scene.action ? 'tmix=frames=2:weights=1 1' : 'tmix=frames=2:weights=2 1', // motion blur (frame blending)
    GRADES[grade] || GRADES.none,
    'unsharp=5:5:0.5:5:5:0',
    'vignette=angle=PI/5:mode=backward',
    'noise=alls=3:allf=t',
  ];
  if (letterbox) chain.push(`drawbox=x=0:y=0:w=iw:h=ih*0.11:color=black:t=fill`, `drawbox=x=0:y=ih*0.89:w=iw:h=ih*0.11:color=black:t=fill`);
  chain.push('format=yuv420p');
  await run([
    '-i', input, '-t', String(duration), '-vf', chain.join(','), '-an',
    '-c:v', 'libx264', '-preset', fast ? 'veryfast' : 'medium', '-crf', '16', '-r', String(FPS), output,
  ]);
}

const MOOD = {
  epic: { bpm: 96, minor: true, kick: true, root: 55 },
  calm: { bpm: 72, minor: false, kick: false, root: 65.41 },
  dark: { bpm: 90, minor: true, kick: true, root: 49 },
  uplifting: { bpm: 110, minor: false, kick: true, root: 65.41 },
  tense: { bpm: 100, minor: true, kick: true, root: 58.27 },
  mystic: { bpm: 80, minor: true, kick: false, root: 73.42 },
};
export const beatLength = (mood) => 60 / (MOOD[mood] || MOOD.epic).bpm;

const f2 = (n) => Number(n).toFixed(4);
const semis = (root, st) => root * Math.pow(2, st / 12);

// Chord progression (semitones above root), one chord every 4 beats.
function chordSets(mood) {
  const m = MOOD[mood] || MOOD.epic;
  const prog = m.minor
    ? [[0, 3, 7, 12], [-4, 0, 3, 8], [3, 7, 10, 15], [-2, 2, 5, 10]]
    : [[0, 4, 7, 12], [7, 11, 14, 19], [9, 12, 16, 21], [5, 9, 12, 17]];
  return { m, prog };
}

function musicSource(mood, T, label) {
  const { m, prog } = chordSets(mood);
  const B = 60 / m.bpm;
  const CL = B * 4;
  const voices = [0, 1, 2, 3].map((v) => {
    // frequency of voice v for the current chord index
    let expr = f2(semis(m.root * 2, prog[3][v]));
    for (let c = 2; c >= 0; c -= 1) expr = `if(lt(mod(floor(t/${f2(CL)}),4),${c + 1}),${f2(semis(m.root * 2, prog[c][v]))},${expr})`;
    return `(sin(2*PI*${expr}*t)+0.35*sin(4*PI*${expr}*t)+0.15*sin(6*PI*${expr}*t))`;
  });
  const swell = `pow(sin(PI*mod(t,${f2(CL)})/${f2(CL)}),0.6)`;
  const pad = `(${voices.join('+')})*${swell}*0.11`;
  // bass note follows chord root
  let bass = f2(semis(m.root, prog[3][0]));
  for (let c = 2; c >= 0; c -= 1) bass = `if(lt(mod(floor(t/${f2(CL)}),4),${c + 1}),${f2(semis(m.root, prog[c][0]))},${bass})`;
  const bassExpr = `sin(2*PI*${bass}*t)*0.2*${swell}`;
  const parts = [
    `aevalsrc='${pad}':d=${f2(T)}:s=44100,lowpass=f=2400,aecho=0.8:0.7:70|140:0.35|0.2[${label}pad]`,
    `aevalsrc='${bassExpr}':d=${f2(T)}:s=44100[${label}bass]`,
  ];
  const mix = [`[${label}pad]`, `[${label}bass]`];
  if (m.kick) {
    const k = `sin(2*PI*(48+90*exp(-28*mod(t,${f2(B)})))*mod(t,${f2(B)}))*exp(-8*mod(t,${f2(B)}))*0.5`;
    const h = `random(0)*exp(-45*mod(t+${f2(B / 2)},${f2(B)}))*0.22`;
    parts.push(`aevalsrc='${k}':d=${f2(T)}:s=44100[${label}kick]`);
    parts.push(`aevalsrc='${h}':d=${f2(T)}:s=44100,highpass=f=6500[${label}hat]`);
    mix.push(`[${label}kick]`, `[${label}hat]`);
  }
  parts.push(`${mix.join('')}amix=inputs=${mix.length}:normalize=0,volume=0.8,afade=t=in:d=1.5,afade=t=out:st=${f2(Math.max(0, T - 2.5))}:d=2.5[${label}]`);
  return parts;
}

function sfxSource(kind, start, transition, idx) {
  const ms = Math.max(0, Math.round(start * 1000));
  const label = `sfx${idx}`;
  const D = f2(transition);
  switch (kind) {
    case 'whoosh': {
      // noise that swells into the cut and decays (sound of the camera whip/transition)
      const d = transition + 0.4;
      return [`aevalsrc='(random(0)*2-1)*pow(sin(PI*min(t/${f2(d)},1)),2)*0.55':d=${f2(d)}:s=44100,bandpass=f=1400:w=900,aecho=0.7:0.5:90:0.25,adelay=${ms}|${ms}[${label}]`, label];
    }
    case 'impact': {
      const at = Math.round((start + transition) * 1000);
      return [`aevalsrc='(sin(2*PI*(42+90*exp(-9*t))*t)*exp(-3.2*t)*0.9)+((random(0)*2-1)*exp(-14*t)*0.4)':d=1.8:s=44100,lowpass=f=5000,aecho=0.7:0.6:120:0.3,adelay=${at}|${at}[${label}]`, label];
    }
    case 'rise': {
      const d = transition + 0.9;
      return [`aevalsrc='(random(0)*2-1)*pow(min(t/${f2(d)},1),2.2)*0.4+sin(2*PI*(180+520*pow(min(t/${f2(d)},1),2))*t)*pow(min(t/${f2(d)},1),2)*0.12':d=${f2(d)}:s=44100,highpass=f=300,adelay=${ms}|${ms}[${label}]`, label];
    }
    default: return null;
  }
}

export async function renderAudio({ output, mood, duration, transitions, music, sfx }) {
  const parts = [];
  const labels = [];
  if (music) { parts.push(...musicSource(mood, duration, 'music')); labels.push('[music]'); }
  if (sfx) {
    transitions.forEach((t, i) => {
      const built = t.sfx && sfxSource(t.sfx, t.start, t.length, i);
      if (built) { parts.push(built[0]); labels.push(`[${built[1]}]`); }
    });
  }
  if (!labels.length) return false;
  parts.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0:duration=longest,alimiter=limit=0.92,atrim=0:${f2(duration)},afade=t=out:st=${f2(Math.max(0, duration - 1.2))}:d=1.2[aout]`);
  await run(['-filter_complex', parts.join(';'), '-map', '[aout]', '-ar', '44100', '-ac', '2', output]);
  return true;
}

const assTime = (s) => {
  const cs = Math.round(Math.max(0, s) * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const sec = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const assText = (s) => String(s).replace(/[{}\\]/g, '').replace(/\s*\n\s*/g, '\\N');

export function buildAss({ size, captions, titles }) {
  const [W, H] = size;
  const base = Math.min(W, H);
  const capSize = Math.round(base * 0.05);
  const titleSize = Math.round(base * 0.105);
  const side = Math.round(W * 0.08);
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    `Style: Caption,FreeSans,${capSize},&H00FFFFFF,&H000000FF,&H00000000,&H88000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(capSize * 0.07))},1,2,${side},${side},${Math.round(H * 0.09)},1`,
    `Style: Title,FreeSans,${titleSize},&H00FFFFFF,&H000000FF,&H00000000,&H99000000,-1,0,0,0,100,100,6,0,1,${Math.max(3, Math.round(titleSize * 0.05))},3,5,${side},${side},0,1`,
    '', '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
  ];
  for (const c of captions) lines.push(`Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Caption,,0,0,0,,{\\fad(300,300)}${assText(c.text)}`);
  for (const t of titles) lines.push(`Dialogue: 1,${assTime(t.start)},${assTime(t.end)},Title,,0,0,0,,{\\fad(600,600)\\blur1\\t(0,${Math.round((t.end - t.start) * 1000)},\\fscx106\\fscy106)}${assText(t.text)}`);
  return lines.join('\n') + '\n';
}

// Stage 2: beat-snapped crossfades, titles/subtitles, audio, final encode.
export async function assemble({ dir, clips, storyboard, size, output, options, onProgress = () => {} }) {
  const B = beatLength(storyboard.mood);
  const TD = B;
  const lengths = clips.map((c) => Math.max(2 * B, Math.floor((c.duration + 1e-6) / B) * B));
  const n = clips.length;
  const offsets = []; // start of the transition INTO clip i
  let sum = 0;
  for (let i = 0; i < n; i += 1) { offsets.push(i === 0 ? 0 : sum - i * TD); sum += lengths[i]; }
  const total = sum - (n - 1) * TD;

  // stage 1 happens in caller with `lengths`; here the already-processed clips are joined
  const inputs = clips.flatMap((c) => ['-i', c.processed]);
  const filters = [];
  clips.forEach((_, i) => filters.push(`[${i}:v]settb=AVTB,fps=${FPS},setsar=1,format=yuv420p[v${i}]`));
  let last = 'v0';
  for (let i = 1; i < n; i += 1) {
    const kind = storyboard.scenes[i].transition || 'dissolve';
    filters.push(`[${last}][v${i}]xfade=transition=${kind}:duration=${f2(TD)}:offset=${f2(offsets[i])}[x${i}]`);
    last = `x${i}`;
  }

  const captions = [];
  const titles = [];
  storyboard.scenes.forEach((s, i) => {
    const start = (i === 0 ? 0 : offsets[i] + TD) + 0.25;
    const end = (i === n - 1 ? total : offsets[i + 1]) - 0.25;
    if (end - start < 0.6) return;
    if (options.subtitles && s.caption) captions.push({ start, end, text: s.caption });
    if (options.overlays && s.overlay) titles.push({ start: i === 0 ? 0.5 : start, end: Math.min(end, (i === 0 ? 0.5 : start) + 3), text: s.overlay });
  });
  const hasText = captions.length || titles.length;
  if (hasText) {
    await writeFile(path.join(dir, 'subs.ass'), buildAss({ size, captions, titles }));
    const fonts = FONTS_DIR.replace(/[\\:']/g, (c) => `\\${c}`);
    filters.push(`[${last}]ass=subs.ass:fontsdir=${fonts}[vt]`);
    last = 'vt';
  }

  const transitions = storyboard.scenes.slice(1).map((s, i) => ({ start: offsets[i + 1], length: TD, sfx: s.sfx }));
  const audioFile = path.join(dir, 'audio.wav');
  const hasAudio = await renderAudio({ output: audioFile, mood: storyboard.mood, duration: total, transitions, music: options.music, sfx: options.sfx });
  onProgress(0.5);

  const args = [...inputs, ...(hasAudio ? ['-i', audioFile] : []), '-filter_complex', filters.join(';'), '-map', `[${last}]`];
  if (hasAudio) args.push('-map', `${n}:a`, '-c:a', 'aac', '-b:a', '192k');
  args.push('-c:v', 'libx264', '-preset', options.fast ? 'veryfast' : 'slow', '-crf', '21', '-maxrate', '14M', '-bufsize', '28M', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart', '-t', f2(total), output);
  await run(args, { cwd: dir });
  return { duration: total, lengths, beat: B, hasAudio, captions: captions.length, titles: titles.length };
}

export function snapLengths(durations, mood) {
  const B = beatLength(mood);
  return durations.map((d) => Math.max(2 * B, Math.floor((d + 1e-6) / B) * B));
}
