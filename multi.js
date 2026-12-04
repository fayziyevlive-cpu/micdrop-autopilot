'use strict';
// Ko'p kanalli avtopilot: Tez Youtobe serveridan (Cloudflare Worker) navbatdagi ishlarni oladi,
// har bir kanal uchun o'z yo'nalishida video yasaydi yoki kanalni bezaydi (tavsif, kalit so'zlar, banner).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const ap = require('./autopilot');

const W = (process.env.WORKER_URL || '').replace(/\/$/, '');
const KEY = process.env.WORKER_KEY;

async function worker(p, body) {
  const r = await fetch(W + p, { method: body ? 'POST' : 'GET', headers: { 'x-key': KEY, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Server: ' + (j.error || r.status));
  return j;
}

async function yt(token, url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('YouTube: ' + (j.error?.message || r.status));
  return j;
}

// Kanalni bezash: AI tavsif + kalit so'zlar + banner yasab o'rnatadi
async function style(job) {
  const c = job.channel;
  const prompt = `You are a YouTube channel branding expert. The owner wants the channel "${c.title}" to be about: ${c.direction}.
Channel language: ${c.language}. Return ONLY JSON:
{"description":"channel description, 3-5 sentences, in ${c.language}, mentions what viewers get and how often (new Shorts every day)",
"keywords":["10-15 short keywords"],
"bannerTitle":"short catchy banner headline (max 28 chars)","bannerSubtitle":"max 45 chars, e.g. what the channel posts",
"colors":["#hex dark","#hex mid","#hex accent"],
"nameIdeas":["3 channel name ideas"]}`;
  const j = await ap.gemini(process.env.GEMINI_MODEL || 'gemini-flash-latest', { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } });
  const b = JSON.parse(((j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('')).match(/\{[\s\S]*\}/)[0]);
  const col = (b.colors || []).map(x => '0x' + String(x).replace('#', '')).concat(['0x0f0c29', '0x302b63', '0xff2d3c']).slice(0, 3);

  // banner 2560x1440 (YouTube xavfsiz zonasi markazda 1546x423)
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b-'));
  const t1 = path.join(dir, 't1.txt'), t2 = path.join(dir, 't2.txt'), out = path.join(dir, 'banner.png');
  await fsp.writeFile(t1, String(b.bannerTitle || c.title).slice(0, 40));
  await fsp.writeFile(t2, String(b.bannerSubtitle || '').slice(0, 60));
  const font = ap.FONT ? `fontfile='${ap.esc(ap.FONT)}':` : '';
  await ap.run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `gradients=s=2560x1440:c0=${col[0]}:c1=${col[1]}:c2=${col[0]}:nb_colors=3:x0=0:y0=0:x1=2560:y1=1440:d=1`,
    '-vf', [`drawbox=x=507:y=780:w=1546:h=8:color=${col[2]}@0.9:t=fill`,
      `drawtext=${font}textfile='${ap.esc(t1)}':fontsize=120:fontcolor=white:x=(w-text_w)/2:y=600:borderw=4:bordercolor=black@0.5`,
      `drawtext=${font}textfile='${ap.esc(t2)}':fontsize=56:fontcolor=white@0.9:x=(w-text_w)/2:y=820`].join(','),
    '-frames:v', '1', out]);

  const up = await fetch('https://www.googleapis.com/upload/youtube/v3/channelBanners/insert?uploadType=media', {
    method: 'POST', headers: { authorization: 'Bearer ' + job.accessToken, 'content-type': 'image/png' }, body: await fsp.readFile(out),
  });
  const uj = await up.json().catch(() => ({}));
  if (!up.ok) throw new Error('Banner: ' + (uj.error?.message || up.status));

  const ch = (await yt(job.accessToken, 'https://www.googleapis.com/youtube/v3/channels?part=brandingSettings&mine=true')).items[0];
  const bs = ch.brandingSettings || {};
  bs.channel = { ...(bs.channel || {}), description: String(b.description || '').slice(0, 1000), keywords: (b.keywords || []).map(k => /\s/.test(k) ? `"${k}"` : k).join(' ').slice(0, 500) };
  bs.image = { ...(bs.image || {}), bannerExternalUrl: uj.url };
  delete bs.channel.title;
  await yt(job.accessToken, 'https://www.googleapis.com/youtube/v3/channels?part=brandingSettings', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: ch.id, brandingSettings: bs }),
  });
  await fsp.rm(dir, { recursive: true, force: true });
  return `Tavsif, kalit so'zlar va banner o'rnatildi. Nom g'oyalari: ${(b.nameIdeas || []).join(', ')}`;
}

async function video(job) {
  const c = job.channel;
  ap.setCfg({ channelName: c.title, niche: c.direction, language: c.language, privacy: c.privacy, rappers: /\b(rap|rep|reper|hip-?hop)\b/i.test(c.direction) ? ap.getCfg().rappers : undefined });
  const s = await ap.writeScript(c.history || []);
  console.log(`[${c.title}] Mavzu:`, s.title);
  const out = path.join(os.tmpdir(), `short-${c.id}.mp4`);
  await ap.render(s, out);
  const url = await ap.uploadWith(out, s, job.accessToken);
  console.log(`[${c.title}] Joylandi:`, url);
  return { title: s.title, url };
}

(async () => {
  if (!W || !KEY) { console.log('WORKER_URL/WORKER_KEY sozlanmagan — ko\'p kanalli rejim o\'tkazib yuborildi'); return; }
  const { jobs } = await worker('/internal/jobs');
  console.log('Ishlar:', jobs.map(j => `${j.channel.title}:${j.type}`).join(', ') || 'yo\'q');
  for (const job of jobs) {
    const res = { channelId: job.channel.id, slot: job.slot };
    try {
      if (job.type === 'style') res.styled = await style(job);
      else Object.assign(res, await video(job));
    } catch (e) { res.error = String(e.message || e).slice(0, 300); console.error(`[${job.channel.title}] XATO:`, res.error); }
    await worker('/internal/done', res);
  }
})().catch(e => { console.error('XATO:', e.message); process.exit(1); });
