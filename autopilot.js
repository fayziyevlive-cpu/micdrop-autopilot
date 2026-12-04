'use strict';
// Mic Drop Autopilot — GitHub Actions'da ishlaydi: Gemini ssenariy yozadi → Gemini ovoz beradi
// → ffmpeg vertikal Shorts yasaydi → YouTube'ga joylaydi. Hech qanday npm paket kerak emas.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const https = require('https');
const { execFile } = require('child_process');

let cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const HIST = path.join(__dirname, 'history.json');
const env = k => { const v = process.env[k]; if (!v) throw new Error(`GitHub Secret yo'q: ${k}`); return v; };
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const TEXT_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
const FONT = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'].find(f => fs.existsSync(f)) || '';
const PALETTES = [['0x0f0c29', '0x302b63', '0x24243e'], ['0x1a0000', '0x8e0e00', '0x1f1c18'], ['0x000000', '0x434343', '0x1c1c1c'],
  ['0x0b132b', '0x1c2541', '0x3a506b'], ['0x2c003e', '0x512b58', '0x150050'], ['0x16222a', '0x3a6073', '0x0f2027']];

const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { maxBuffer: 64 << 20 },
  (e, out, err) => e ? rej(new Error(`${cmd}: ${String(err || e.message).slice(-500)}`)) : res(out)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TEXT_FALLBACKS = ['gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
async function gemini(model, body, tries = 3) {
  if (model !== TEXT_MODEL) return geminiOne(model, body, tries);
  let last;
  for (const m of [TEXT_MODEL, ...TEXT_FALLBACKS]) {
    try { return await geminiOne(m, body, tries); } catch (e) { last = e; console.warn('Model band:', m); }
  }
  throw last;
}
async function geminiOne(model, body, tries = 3) {
  for (let i = 1; ; i++) {
    const r = await fetch(`${GEMINI}${model}:generateContent?key=${encodeURIComponent(env('GEMINI_API_KEY'))}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    if (i >= tries || ![429, 500, 503].includes(r.status)) throw new Error(`Gemini ${model}: ${j.error?.message || r.status}`);
    await sleep(15000 * i);
  }
}

// 1. Ssenariy
const RAP_PROMPT = history => {
  return `You write scripts for a YouTube Shorts channel.
Channel: ${cfg.channelName}. Niche: ${cfg.niche}. Video language: ${cfg.language}.
First, search the web for what is trending in hip-hop right now (new releases, viral moments, beefs, anniversaries, chart news) and what fans are talking about on YouTube this week.
Then pick ONE fresh topic about a rapper. Rotate a lot: every day cover different rappers, including newer and rising rappers, not only legends.
The video should be an honest critical take: what is great and what is weak about the rapper's music, lyrics, flow, album or career move. Present criticism clearly as opinion ("in my view", "critics argue"), keep it about the music and public career, never insult, mock appearance, or claim crimes or scandals that are not well documented. Prefer a trending angle when there is a real, well-sourced one; otherwise tell a classic, well-documented story about one of these rappers (pick a different one than recent videos): ${(cfg.rappers || []).sort(() => Math.random() - 0.5).slice(0, 12).join(', ')}.
Name the rapper clearly in the title so fans searching YouTube find it.
Do not repeat any of these recent titles:
${history.slice(-80).map(t => '- ' + t).join('\n') || '(none yet)'}
Rules: only well-documented, verifiable facts; if unsure about a story involving a real person, choose another topic. Never invent quotes, dates or numbers.
Never quote song lyrics (not even one line) — describe them in your own words. No insults, nothing sexual, no clickbait the video doesn't deliver.
About 100–130 words of narration in total, strong hook in the first sentence, 5–7 scenes.
Return ONLY JSON: {"title":"max 70 chars","description":"2-3 sentences","tags":["8-12 tags"],"artist":"main rapper name","song":"the song or album the story is about, or empty","scenes":[{"caption":"max 9 words on screen","narration":"spoken text","visual":"2-4 word generic stock-footage search query, no names, e.g. 'hip hop concert crowd', 'recording studio microphone', 'city night street'"}]}`;
};

async function writeScript(history) {
  const prompt = cfg.rappers ? RAP_PROMPT(history) : `You write scripts for a YouTube Shorts channel.
Channel: ${cfg.channelName}. Channel direction (from the owner): ${cfg.niche}. Video language: ${cfg.language}.
First, search the web for what is new and trending in this topic right now and what viewers are talking about on YouTube this week.
Then pick ONE fresh, specific, interesting topic that fits the direction. Rotate subjects a lot. Prefer a trending angle when there is a real, well-sourced one; otherwise a classic, well-documented story or set of surprising facts.
If the direction is about films, cartoons, TV shows or music: talk ABOUT them (facts, behind-the-scenes stories, reviews, comparisons) — never retell full plots, never quote dialogue or lyrics.
Do not repeat any of these recent titles:
${history.slice(-80).map(t => '- ' + t).join('\n') || '(none yet)'}
Rules: only well-documented, verifiable facts; never invent quotes, dates or numbers; opinions clearly framed as opinions; no insults, nothing sexual, no clickbait the video doesn't deliver; suitable for a general audience.
About 100–130 words of narration in total, strong hook in the first sentence, 5–7 scenes.
Return ONLY JSON: {"title":"max 70 chars","description":"2-3 sentences","tags":["8-12 tags"],"artist":"","song":"","scenes":[{"caption":"max 9 words on screen","narration":"spoken text","visual":"2-4 word generic stock-footage search query, no names or brands"}]}`;
  let j;
  try { // Google qidiruv bilan: hip-hop'da hozir nima trendda — shuni tahlil qilib mavzu tanlaydi
    j = await gemini(TEXT_MODEL, { contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 1 } }, 2);
  } catch (e) {
    console.warn('Trend qidiruvi ishlamadi, oddiy rejim:', e.message);
    j = await gemini(TEXT_MODEL, { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 1 } });
  }
  const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  const s = JSON.parse(text.match(/\{[\s\S]*\}/)[0]);
  if (!s.title || !Array.isArray(s.scenes) || s.scenes.length < 2) throw new Error("Ssenariy to'liq emas");
  s.scenes = s.scenes.slice(0, 8).map(x => ({ caption: String(x.caption || ''), narration: String(x.narration || ''), visual: String(x.visual || 'hip hop concert') }));
  return s;
}

// 2. Ovoz (bepul limit tugasa — ovozsiz davom etadi)
async function voice(text, outWav) {
  try {
    const j = await gemini(TTS_MODEL, {
      contents: [{ parts: [{ text: `Read this like an energetic, engaging storyteller: ${text}` }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice || 'Charon' } } } },
    }, 2);
    const data = j.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData?.data;
    if (!data) throw new Error('audio yo\'q');
    const pcm = outWav + '.pcm';
    await fsp.writeFile(pcm, Buffer.from(data, 'base64'));
    await run('ffmpeg', ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcm, outWav]);
    return true;
  } catch (e) { console.warn('Ovoz olinmadi, ovozsiz davom etiladi:', e.message); return false; }
}
const duration = async f => parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f])) || 0;

// 3. Video
function wrap(t, max) {
  const out = []; let cur = '';
  for (const w of String(t).split(/\s+/).filter(Boolean)) {
    if ((cur + ' ' + w).trim().length > max && cur) { out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) out.push(cur);
  return out.slice(0, 6).join('\n');
}
const esc = p => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
function lineDraws(dir, name, text, max, size, yTop, extra, font) {
  const lines = wrap(text, max).split('\n');
  const lh = Math.round(size * 1.25);
  return lines.map((ln, k) => {
    const f = path.join(dir, `${name}_${k}.txt`);
    fs.writeFileSync(f, ln);
    return `drawtext=${font}textfile='${esc(f)}':fontsize=${size}:x=(w-text_w)/2:y=${typeof yTop === 'number' ? yTop + k * lh : `(${yTop})+${k * lh}`}:${extra}`;
  });
}
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';

// Har bir sahna uchun rasm (bepul limit tugasa — rangli fon ishlatiladi)
async function sceneImage(sc, file) {
  try {
    const prompt = `Vertical 9:16 cinematic illustration for a short video about: ${cfg.niche}. Scene: ${sc.caption}. ${sc.narration}
Moody, gritty, urban, dramatic lighting, rich colors. Absolutely no text, no letters, no logos, no album covers, no recognizable real people or faces.`;
    // 1) Pollinations — bepul, kalitsiz
    for (let k = 0; k < 2; k++) {
      try {
        const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 900))}?width=1080&height=1920&nologo=true&seed=${Math.floor(Math.random() * 1e9)}`;
        const r = await fetch(url, { signal: AbortSignal.timeout(90000) });
        const buf = Buffer.from(await r.arrayBuffer());
        if (r.ok && buf.length > 20000 && /image/.test(r.headers.get('content-type') || '')) { await fsp.writeFile(file, buf); return true; }
        throw new Error('Pollinations ' + r.status);
      } catch (e) { console.warn('Pollinations:', e.message); await sleep(5000); }
    }
    // 2) Gemini (agar tarifingizda ruxsat bo'lsa)
    const j = await gemini(IMAGE_MODEL, { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'] } }, 1);
    const data = j.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData?.data;
    if (!data) throw new Error('rasm yo\'q');
    await fsp.writeFile(file, Buffer.from(data, 'base64'));
    return true;
  } catch (e) { console.warn('Rasm olinmadi:', e.message); return false; }
}

// Pixabay (yoki Pexels) — bepul, litsenziyali haqiqiy videokadrlar
async function stockClip(query, file, used) {
  const px = process.env.PIXABAY_API_KEY, pe = process.env.PEXELS_API_KEY;
  if (!px && !pe) return false;
  try {
    let cands = [];
    if (px) {
      const r = await fetch(`https://pixabay.com/api/videos/?key=${encodeURIComponent(px)}&q=${encodeURIComponent(query.slice(0, 90))}&per_page=20&safesearch=true`, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('Pixabay ' + r.status);
      cands = ((await r.json()).hits || []).map(h => {
        const v = ['large', 'medium', 'small'].map(k => h.videos?.[k]).find(x => x?.url && x.height >= 720);
        return v && { id: 'x' + h.id, url: v.url };
      }).filter(Boolean);
    } else {
      const r = await fetch(`https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=portrait&size=medium&per_page=15`, { headers: { Authorization: pe }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('Pexels ' + r.status);
      cands = ((await r.json()).videos || []).map(v => {
        const f = (v.video_files || []).filter(x => x.file_type === 'video/mp4' && x.height >= 720).sort((a, b) => a.height - b.height)[0];
        return f && { id: 'p' + v.id, url: f.link };
      }).filter(Boolean);
    }
    for (const c of cands.filter(c => !used.has(c.id)).sort(() => Math.random() - 0.5)) {
      const d = await fetch(c.url, { signal: AbortSignal.timeout(90000) });
      if (!d.ok) continue;
      await fsp.writeFile(file, Buffer.from(await d.arrayBuffer()));
      used.add(c.id);
      return true;
    }
    throw new Error('mos video topilmadi: ' + query);
  } catch (e) { console.warn('Stok video:', e.message); return false; }
}

async function render(s, out) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'v-'));
  const wav = path.join(dir, 'voice.wav');
  const narration = s.scenes.map(x => x.narration).join(' ');
  const hasVoice = await voice(narration, wav);
  const words = s.scenes.map(x => Math.max(3, x.narration.split(/\s+/).length));
  const total = hasVoice ? (await duration(wav)) + 0.6 : Math.min(58, words.reduce((a, b) => a + b, 0) / 2.6);
  const sum = words.reduce((a, b) => a + b, 0);
  const durs = words.map(w => total * w / sum);

  // fon: 1) Pexels videolari  2) AI rasmlar  3) rangli fon
  const clips = [], used = new Set();
  if (process.env.PIXABAY_API_KEY || process.env.PEXELS_API_KEY) {
    for (let i = 0; i < s.scenes.length; i++) {
      const f = path.join(dir, `clip${i}.mp4`);
      clips.push(await stockClip(s.scenes[i].visual, f, used) || await stockClip(cfg.rappers ? 'concert crowd' : 'abstract background', f, used) ? f : null);
    }
  }
  const useClips = clips.length === s.scenes.length && clips.every(Boolean);
  const imgs = [];
  if (!useClips) for (let i = 0; i < s.scenes.length; i++) {
    const f = path.join(dir, `img${i}.png`);
    const ok = await sceneImage(s.scenes[i], f);
    imgs.push(ok ? f : null);
    if (!ok) break; // limit tugagan — qolganini urinmaymiz
  }
  const useImgs = !useClips && imgs.length === s.scenes.length && imgs.every(Boolean);
  s.usedPexels = useClips;
  console.log('Fon:', useClips ? 'stok videolar' : useImgs ? 'AI rasmlar' : 'rangli fon', '| Ovoz:', hasVoice ? 'bor' : 'yo\'q');

  const args = ['-y'], fc = [];
  if (useClips) {
    clips.forEach((f, i) => args.push('-stream_loop', '-1', '-t', durs[i].toFixed(2), '-i', f));
    clips.forEach((_, i) => fc.push(`[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,trim=duration=${durs[i].toFixed(2)},setpts=PTS-STARTPTS[v${i}]`));
    fc.push(clips.map((_, i) => `[v${i}]`).join('') + `concat=n=${clips.length}:v=1:a=0,eq=brightness=-0.15:saturation=1.1[bg]`);
  } else if (useImgs) {
    imgs.forEach((f, i) => args.push('-loop', '1', '-framerate', '30', '-t', durs[i].toFixed(2), '-i', f));
    imgs.forEach((_, i) => fc.push(`[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,zoompan=z='min(zoom+0.0007,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30,setsar=1,trim=duration=${durs[i].toFixed(2)},setpts=PTS-STARTPTS[v${i}]`));
    fc.push(imgs.map((_, i) => `[v${i}]`).join('') + `concat=n=${imgs.length}:v=1:a=0,eq=brightness=-0.12:saturation=1.1[bg]`);
  } else {
    const pal = PALETTES[Math.floor(Math.random() * PALETTES.length)];
    args.push('-f', 'lavfi', '-i', `gradients=s=1080x1920:r=30:c0=${pal[0]}:c1=${pal[1]}:c2=${pal[2]}:nb_colors=3:speed=0.015:d=${total.toFixed(2)}`);
    fc.push('[0:v]null[bg]');
  }
  const A = useClips ? clips.length : useImgs ? imgs.length : 1;
  if (hasVoice) args.push('-i', wav); else args.push('-f', 'lavfi', '-t', total.toFixed(2), '-i', 'anullsrc=r=44100:cl=stereo');

  let base = '[bg]';
  if (hasVoice) {
    fc.push(`[${A}:a]asplit=2[aout][aw]`);
    fc.push(`[aw]showwaves=s=1080x240:mode=cline:rate=30:colors=0xFF2D3C|0xFFFFFF,format=rgba,colorkey=black:0.1:0[wave]`);
    fc.push(`[bg][wave]overlay=0:H-560:shortest=1[bw]`);
    base = '[bw]';
  } else fc.push(`[${A}:a]anull[aout]`);

  const font = FONT ? `fontfile='${esc(FONT)}':` : '';
  const draws = [];
  draws.push(...lineDraws(dir, 'h', s.title, 24, 54, 170, 'fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=14', font));
  let t = 0;
  s.scenes.forEach((sc, i) => {
    const a = t.toFixed(2), b = (t + durs[i]).toFixed(2);
    const n = wrap(sc.caption || sc.narration, 16).split('\n').length;
    draws.push(...lineDraws(dir, `c${i}`, sc.caption || sc.narration, 16, 80, 1000 - Math.round(n * 50), `fontcolor=white:borderw=6:bordercolor=black:enable='between(t,${a},${b})':alpha='min(1,(t-${a})*4)'`, font));
    t += durs[i];
  });
  const brand = path.join(dir, 'b.txt'); await fsp.writeFile(brand, cfg.channelName);
  draws.push(`drawtext=${font}textfile='${esc(brand)}':fontsize=40:fontcolor=white@0.85:x=(w-text_w)/2:y=h-250:box=1:boxcolor=black@0.4:boxborderw=12`);
  draws.push(`drawbox=x=0:y=ih-14:w='iw*t/${total.toFixed(2)}':h=14:color=0xff2d3c@0.9:t=fill`);
  fc.push(`${base}${draws.join(',')}[vout]`);

  args.push('-filter_complex', fc.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', total.toFixed(2),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out);
  await run('ffmpeg', args);
  await fsp.rm(dir, { recursive: true, force: true });
}

// 4. YouTube
async function legacyToken() {
  const tr = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'), refresh_token: env('YT_REFRESH_TOKEN'), grant_type: 'refresh_token' }),
  });
  const tj = await tr.json();
  if (!tr.ok) throw new Error('Google token: ' + (tj.error_description || tj.error));
  return tj.access_token;
}
async function uploadWith(file, s, token) {
  const tj = { access_token: token };
  const size = fs.statSync(file).size;
  const title = (s.title.length <= 90 ? s.title + ' #shorts' : s.title).slice(0, 100);
  const q = encodeURIComponent(`${s.artist || ''} ${s.song || ''} official video`.trim());
  const link = s.artist ? `\n\n🎬 ${s.artist}${s.song ? ' — ' + s.song : ''}: rasmiy klipni bu yerda ko'ring / watch the official video:\nhttps://www.youtube.com/results?search_query=${q}` : '';
  const desc = `${s.description}${link}${s.usedPexels ? '\n\nStock footage: Pixabay / Pexels' : ''}\n\n#shorts${cfg.rappers ? ' #hiphop #rap' : ''}`;
  const meta = { snippet: { title, description: desc, tags: [...(s.tags || []), 'shorts'].slice(0, 15), categoryId: cfg.rappers ? '10' : '24' },
    status: { privacyStatus: cfg.privacy || 'public', selfDeclaredMadeForKids: false } };
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tj.access_token, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify(meta),
  });
  if (!init.ok) throw new Error('YouTube: ' + await init.text());
  const loc = init.headers.get('location');
  const body = await new Promise((res, rej) => {
    const req = https.request(loc, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Length': size } }, r => {
      let b = ''; r.on('data', c => b += c); r.on('end', () => r.statusCode < 300 ? res(b) : rej(new Error('YouTube yuklash: ' + b.slice(0, 300))));
    });
    req.on('error', rej); fs.createReadStream(file).pipe(req);
  });
  return 'https://youtu.be/' + JSON.parse(body).id;
}

async function upload(file, s) { return uploadWith(file, s, await legacyToken()); }

async function legacyMain() {
  const history = JSON.parse(fs.readFileSync(HIST, 'utf8'));
  const s = await writeScript(history.map(h => h.title));
  console.log('Mavzu:', s.title);
  const out = path.join(os.tmpdir(), 'short.mp4');
  await render(s, out);
  if (process.env.DRY_RUN) { console.log('DRY_RUN: video tayyor', out); return; }
  const url = await upload(out, s);
  console.log('Joylandi:', url);
  history.push({ title: s.title, url, at: new Date().toISOString() });
  fs.writeFileSync(HIST, JSON.stringify(history.slice(-300), null, 2));
  const pub = path.join(__dirname, 'docs', 'history.json');
  let shown = []; try { shown = JSON.parse(fs.readFileSync(pub, 'utf8')); } catch {}
  shown.push(history[history.length - 1]);
  fs.writeFileSync(pub, JSON.stringify(shown.slice(-300), null, 2));
}

module.exports = { writeScript, render, uploadWith, gemini, run, wrap, esc, FONT, setCfg: c => { cfg = { ...cfg, ...c }; }, getCfg: () => cfg };
if (require.main === module) legacyMain().catch(e => { console.error('XATO:', e.message); process.exit(1); });
