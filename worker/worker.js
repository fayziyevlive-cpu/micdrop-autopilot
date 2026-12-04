// Tez Youtobe — boshqaruv serveri (Cloudflare Worker, bepul tarif).
// Google bilan kirish, YouTube kanallarni ulash, har bir kanalga yo'nalish berish,
// GitHub Actions uchun navbatdagi ishlarni berish. Maxfiy kalitlar faqat shu yerda saqlanadi.
//
// Kerakli sozlamalar (Cloudflare → Worker → Settings):
//   KV binding:  TY
//   Variable:    GOOGLE_CLIENT_ID
//   Secret:      GOOGLE_CLIENT_SECRET
//   Variable:    SITE_URL  (masalan https://tez-youtobe.<nom>.workers.dev)

const TZ_OFFSET_MIN = 300; // Toshkent UTC+5
const ALL_TIMES = ['09:00', '11:30', '14:00', '16:30', '19:00', '21:30'];
const PICK = { 1: [4], 2: [2, 4], 3: [0, 2, 4], 4: [0, 2, 4, 5], 5: [0, 1, 2, 4, 5], 6: [0, 1, 2, 3, 4, 5] };
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.upload';

const enc = new TextEncoder();
const rid = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8' } });
const html = h => new Response(h, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
const cookies = req => Object.fromEntries((req.headers.get('cookie') || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function kv(env, k, def) { const v = await env.TY.get(k); return v ? JSON.parse(v) : def; }
const put = (env, k, v, opt) => env.TY.put(k, JSON.stringify(v), opt);

function tashkent(ts = Date.now()) {
  const d = new Date(ts + TZ_OFFSET_MIN * 60000);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
const slotMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

async function googleToken(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Google: ' + (j.error_description || j.error));
  return j;
}
const jwtPayload = t => JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));

async function session(req, env) {
  const sid = cookies(req).sid;
  if (!sid) return null;
  const email = await env.TY.get('sess:' + sid);
  const admin = await env.TY.get('admin');
  return email && email === admin ? email : null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    const base = (env.SITE_URL || url.origin).replace(/\/$/, '');
    try {
      // ---------- GitHub Actions uchun ichki API ----------
      if (p.startsWith('/internal/')) {
        const key = await env.TY.get('workerKey');
        if (!key || req.headers.get('x-key') !== key) return json({ error: 'ruxsat yo\'q' }, 403);
        const channels = await kv(env, 'channels', []);
        if (p === '/internal/jobs') {
          const { date, min } = tashkent();
          const jobs = [];
          for (const c of channels) {
            if (!c.refreshToken) continue;
            const want = [];
            if (c.styleRequest) want.push({ type: 'style' });
            if (c.runNow) want.push({ type: 'video', slot: 'now-' + Date.now() });
            if (c.enabled && c.direction) for (const t of c.times || []) {
              const s = slotMin(t), key2 = `${date} ${t}`;
              if (min >= s - 20 && min <= s + 90 && !(c.done || {})[key2]) want.push({ type: 'video', slot: key2 });
            }
            if (!want.length) continue;
            let access;
            try { access = (await googleToken(env, { refresh_token: c.refreshToken, grant_type: 'refresh_token' })).access_token; }
            catch (e) { c.lastError = 'Kanal ruxsati eskirgan — qayta ulang'; continue; }
            for (const w of want.slice(0, 2)) jobs.push({ ...w, channel: { id: c.id, title: c.title, direction: c.direction, language: c.language || 'English', privacy: c.privacy || 'public', history: (c.history || []).slice(-80).map(h => h.title) }, accessToken: access });
            // ishni band qilish (ikki marta bajarilmasin)
            for (const w of want) { if (w.type === 'video' && !w.slot.startsWith('now')) (c.done ||= {})[w.slot] = 'working'; if (w.slot?.startsWith('now')) c.runNow = false; if (w.type === 'style') c.styleRequest = false; }
          }
          await put(env, 'channels', channels);
          return json({ jobs });
        }
        if (p === '/internal/done' && req.method === 'POST') {
          const b = await req.json();
          const c = channels.find(x => x.id === b.channelId);
          if (c) {
            if (b.slot && !b.slot.startsWith('now')) (c.done ||= {})[b.slot] = b.error ? 'error' : 'ok';
            if (b.url) (c.history ||= []).push({ title: b.title, url: b.url, at: new Date().toISOString() });
            if (b.styled) c.styled = b.styled;
            c.lastError = b.error || null;
            c.history = (c.history || []).slice(-300);
            for (const k of Object.keys(c.done || {})) if (k.slice(0, 10) < tashkent(Date.now() - 4 * 864e5).date) delete c.done[k];
            await put(env, 'channels', channels);
          }
          return json({ ok: true });
        }
        return json({ error: 'topilmadi' }, 404);
      }

      // ---------- Google bilan kirish ----------
      if (p === '/login' || p === '/connect') {
        const state = (p === '/connect' ? 'yt.' : 'in.') + rid();
        await env.TY.put('state:' + state, '1', { expirationTtl: 900 });
        const q = new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID, redirect_uri: base + '/cb', response_type: 'code', state,
          scope: p === '/connect' ? YT_SCOPE : 'openid email',
          ...(p === '/connect' ? { access_type: 'offline', prompt: 'consent select_account' } : { prompt: 'select_account' }),
        });
        return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q, 302);
      }
      if (p === '/cb') {
        const state = url.searchParams.get('state') || '';
        if (!(await env.TY.get('state:' + state))) return html(page('Xato', `<p>Kirish muddati o'tgan. <a href="/">Qayta urinish</a></p>`));
        await env.TY.delete('state:' + state);
        if (url.searchParams.get('error')) return Response.redirect(base + '/?err=' + encodeURIComponent(url.searchParams.get('error')), 302);
        const tok = await googleToken(env, { code: url.searchParams.get('code'), grant_type: 'authorization_code', redirect_uri: base + '/cb' });
        if (state.startsWith('in.')) {
          const email = jwtPayload(tok.id_token).email;
          let admin = await env.TY.get('admin');
          if (!admin) { admin = email; await env.TY.put('admin', email); await env.TY.put('workerKey', rid(24)); }
          if (email !== admin) return html(page('Ruxsat yo\'q', `<p>Bu sayt egasi boshqa akkaunt.</p>`));
          const sid = rid(24);
          await env.TY.put('sess:' + sid, email, { expirationTtl: 30 * 86400 });
          return new Response(null, { status: 302, headers: { location: base + '/', 'set-cookie': `sid=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}` } });
        }
        // YouTube kanalini ulash
        if (!(await session(req, env))) return Response.redirect(base + '/', 302);
        if (!tok.refresh_token) return Response.redirect(base + '/?err=refresh_token', 302);
        const me = await (await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { authorization: 'Bearer ' + tok.access_token } })).json();
        const ch = me.items?.[0];
        if (!ch) return Response.redirect(base + '/?err=' + encodeURIComponent('Bu akkauntda YouTube kanal yo\'q'), 302);
        const channels = await kv(env, 'channels', []);
        let c = channels.find(x => x.ytId === ch.id);
        if (!c) { c = { id: rid(8), ytId: ch.id, enabled: false, perDay: 6, times: ALL_TIMES, language: 'English', privacy: 'public', history: [] }; channels.push(c); }
        Object.assign(c, { title: ch.snippet.title, thumb: ch.snippet.thumbnails?.default?.url, refreshToken: tok.refresh_token, lastError: null });
        await put(env, 'channels', channels);
        return Response.redirect(base + '/?ch=' + c.id, 302);
      }
      if (p === '/logout') return new Response(null, { status: 302, headers: { location: base + '/', 'set-cookie': 'sid=; Path=/; Max-Age=0' } });

      // ---------- Admin API ----------
      const me = await session(req, env);
      if (p.startsWith('/api/')) {
        if (!me) return json({ error: 'Avval kiring' }, 401);
        const channels = await kv(env, 'channels', []);
        if (p === '/api/state') return json({
          me, workerKey: await env.TY.get('workerKey'),
          channels: channels.map(({ refreshToken, done, ...c }) => ({ ...c, history: (c.history || []).slice(-12).reverse() })),
        });
        const m = p.match(/^\/api\/channel\/([a-f0-9]+)(\/(\w+))?$/);
        const c = m && channels.find(x => x.id === m[1]);
        if (!c) return json({ error: 'Kanal topilmadi' }, 404);
        const act = m[3];
        if (req.method === 'POST' && !act) {
          const b = await req.json();
          if (typeof b.direction === 'string') c.direction = b.direction.slice(0, 1000);
          if (b.perDay) { const n = Math.min(6, Math.max(1, +b.perDay | 0)); c.perDay = n; c.times = PICK[n].map(i => ALL_TIMES[i]); }
          if (typeof b.enabled === 'boolean') c.enabled = b.enabled;
          if (['English', 'Uzbek', 'Russian'].includes(b.language)) c.language = b.language;
          if (['public', 'unlisted', 'private'].includes(b.privacy)) c.privacy = b.privacy;
          if (b.direction && b.restyle !== false) c.styleRequest = true;
        } else if (act === 'run') c.runNow = true;
        else if (act === 'style') c.styleRequest = true;
        else if (act === 'delete') channels.splice(channels.indexOf(c), 1);
        else return json({ error: 'noto\'g\'ri so\'rov' }, 400);
        await put(env, 'channels', channels);
        return json({ ok: true });
      }

      if (p === '/' || p === '/index.html') return html(me ? appPage() : page('Kirish', `
        <div class="card" style="max-width:380px;margin:12vh auto;text-align:center">
        <h1>Tez Youtobe</h1><p class="mut">Sun'iy intellekt YouTube kanallaringizni o'zi yuritadi.</p>
        ${url.searchParams.get('err') ? `<p class="err">${esc(url.searchParams.get('err'))}</p>` : ''}
        <a class="btn" href="/login">Google bilan kirish</a></div>`));
      if (p === '/manifest.webmanifest') return new Response(JSON.stringify({ name: 'Tez Youtobe', short_name: 'Tez Youtobe', start_url: '/', display: 'standalone', background_color: '#0f0f12', theme_color: '#0f0f12', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }] }), { headers: { 'content-type': 'application/manifest+json' } });
      if (p === '/icon.svg') return new Response(ICON, { headers: { 'content-type': 'image/svg+xml' } });
      if (p === '/sw.js') return new Response(`self.addEventListener('fetch',()=>{});`, { headers: { 'content-type': 'text/javascript' } });
      return new Response('Topilmadi', { status: 404 });
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff2d3c"/><stop offset="1" stop-color="#e1306c"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#g)"/><path d="M200 150v212l170-106z" fill="#fff"/></svg>`;

const CSS = `body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#0f0f12;color:#f1f1f4}a{color:#7ab7ff}
header{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid #2a2a33;position:sticky;top:0;background:#0f0f12;z-index:2}
header b{font-size:18px}header a{margin-left:auto;color:#9a9aa8;text-decoration:none}main{max-width:760px;margin:0 auto;padding:16px}
.card{background:#1a1a20;border:1px solid #2a2a33;border-radius:14px;padding:16px;margin-bottom:14px}h1{font-size:22px}h2{font-size:17px;margin:0}
.btn,button{display:inline-block;padding:10px 14px;border-radius:10px;border:0;background:linear-gradient(135deg,#ff2d3c,#e1306c);color:#fff;font:600 14px system-ui;cursor:pointer;text-decoration:none;margin:4px 4px 0 0}
button.sec{background:#2a2a33}textarea,select{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #2a2a33;background:#111116;color:#f1f1f4;font:inherit}
textarea{min-height:80px}label{display:block;margin:10px 0 4px;color:#9a9aa8;font-size:13px}.mut{color:#9a9aa8;font-size:13px}.err{color:#ff5c5c}.ok{color:#2ecc71}
.row{display:flex;gap:8px;flex-wrap:wrap}.row>*{flex:1;min-width:120px}.top{display:flex;align-items:center;gap:10px}.top img{width:40px;height:40px;border-radius:50%}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.chip{padding:5px 10px;border-radius:99px;background:#2a2a33;font-size:13px;cursor:pointer}
.v{font-size:13px;padding:4px 0;border-top:1px solid #2a2a33}code{background:#111;padding:2px 6px;border-radius:6px;word-break:break-all}`;

const page = (t, body) => `<!doctype html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t} · Tez Youtobe</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"><meta name="theme-color" content="#0f0f12">
<style>${CSS}</style></head><body><main>${body}</main></body></html>`;

const appPage = () => `<!doctype html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tez Youtobe</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"><meta name="theme-color" content="#0f0f12"><style>${CSS}</style></head><body>
<header><img src="/icon.svg" width="30"><b>Tez Youtobe</b><a href="/logout">Chiqish</a></header>
<main><div id="app" class="mut">Yuklanmoqda…</div></main>
<script>
const IDEAS=['Kino: filmlar ortidagi qiziq faktlar va sharhlar','Multiklar: mashhur multfilmlar haqida qiziq faktlar','Estrada: o\\'zbek va jahon estrada yulduzlari haqida hikoyalar','Rep: reperlar haqida hikoyalar va tanqidiy tahlil','Futbol: futbolchilar va o\\'yinlar haqida qiziq faktlar','Tarix: qiziqarli tarixiy faktlar'];
const E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(u,b){const r=await fetch(u,{method:b?'POST':'GET',headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const j=await r.json();if(!r.ok)throw new Error(j.error);return j;}
async function load(){const s=await api('/api/state');
app.innerHTML=\`<div class="card"><h2>📺 Kanallarim</h2><p class="mut">Yangi YouTube kanal ochsangiz, shu yerdan qo'shing. Sun'iy intellekt uni siz aytgan yo'nalishda bezaydi va har kuni video qo'yadi.</p>
<a class="btn" href="/connect">+ Kanal qo'shish</a></div>\`+
(s.channels.length?'':'<p class="mut">Hali kanal qo\\'shilmagan.</p>')+
s.channels.map(c=>\`<div class="card" id="c_\${c.id}"><div class="top">\${c.thumb?'<img src="'+E(c.thumb)+'">':''}<div><h2>\${E(c.title)}</h2>
<div class="mut">\${c.enabled?'<span class="ok">● ishlayapti</span> — kuniga '+c.perDay+' ta: '+E((c.times||[]).join(', ')):'<span class="err">● o\\'chiq</span>'}</div></div></div>
\${c.lastError?'<p class="err">⚠ '+E(c.lastError)+'</p>':''}
<label>🤖 Sun'iy intellektga ayting: kanal nima haqida bo'lsin?</label>
<textarea id="d_\${c.id}" placeholder="Masalan: Multiklar haqida qiziq faktlar, bolalar va kattalar uchun">\${E(c.direction||'')}</textarea>
<div class="chips">\${IDEAS.map(i=>'<span class="chip" onclick="d_'+c.id+'.value=this.textContent">'+E(i)+'</span>').join('')}</div>
<div class="row"><div><label>Kuniga video</label><select id="n_\${c.id}">\${[1,2,3,4,5,6].map(n=>'<option'+(n==c.perDay?' selected':'')+'>'+n+'</option>').join('')}</select></div>
<div><label>Til</label><select id="l_\${c.id}">\${['English','Uzbek','Russian'].map(n=>'<option'+(n==c.language?' selected':'')+'>'+n+'</option>').join('')}</select></div></div>
<button onclick="save('\${c.id}',true)">✨ Saqlash va kanalni bezash</button>
<button class="sec" onclick="save('\${c.id}',\${!c.enabled})">\${c.enabled?'⏸ To\\'xtatish':'▶ Yoqish'}</button>
<button class="sec" onclick="act('\${c.id}','run')">🎬 Hozir video</button>
<button class="sec" onclick="if(confirm('Kanal saytdan olib tashlansinmi? (YouTube\\'dagi kanal o\\'chmaydi)'))act('\${c.id}','delete')">🗑</button>
\${c.styled?'<p class="mut">Bezash: '+E(c.styled)+'</p>':''}
<details><summary class="mut">Oxirgi videolar (\${c.history.length})</summary>\${c.history.map(v=>'<div class="v"><a href="'+E(v.url)+'" target="_blank">'+E(v.title)+'</a></div>').join('')||'<p class="mut">Hali yo\\'q</p>'}</details></div>\`).join('')+
\`<div class="card"><details><summary class="mut">⚙️ Texnik: GitHub uchun kalit</summary><p class="mut">GitHub Secrets'ga <b>WORKER_KEY</b> nomi bilan qo'yiladi:</p><code>\${E(s.workerKey)}</code></details></div>\`;}
async function save(id,en){try{await api('/api/channel/'+id,{direction:document.getElementById('d_'+id).value,perDay:document.getElementById('n_'+id).value,language:document.getElementById('l_'+id).value,enabled:en});alert('Saqlandi ✓ 15 daqiqa ichida sun\\'iy intellekt ishga tushadi.');load();}catch(e){alert(e.message)}}
async function act(id,a){try{await api('/api/channel/'+id+'/'+a,{});if(a==='run')alert('Video 15 daqiqa ichida yasaladi.');load();}catch(e){alert(e.message)}}
load().catch(e=>app.textContent=e.message);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');
</script></body></html>`;
