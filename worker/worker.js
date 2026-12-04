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

// Google loyihalari: har biri o'z YouTube kvotasiga ega. p0 — asosiy (Cloudflare sozlamalaridagi)
async function clientFor(env, pid) {
  if (!pid || pid === 'p0') return { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET };
  const pr = (await kv(env, 'projects', [])).find(x => x.id === pid);
  if (!pr) throw new Error('Google loyihasi topilmadi');
  return { id: pr.clientId, secret: pr.clientSecret };
}
async function googleToken(env, params, client) {
  client ||= { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET };
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...params }),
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
            try { access = (await googleToken(env, { refresh_token: c.refreshToken, grant_type: 'refresh_token' }, await clientFor(env, c.projectId))).access_token; }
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
        const pid = /^p[0-9a-f]+$/.test(url.searchParams.get('p') || '') ? url.searchParams.get('p') : 'p0';
        const state = (p === '/connect' ? 'yt.' + pid + '.' : 'in.') + rid();
        const cl = p === '/connect' ? await clientFor(env, pid) : { id: env.GOOGLE_CLIENT_ID };
        await env.TY.put('state:' + state, '1', { expirationTtl: 900 });
        const q = new URLSearchParams({
          client_id: cl.id, redirect_uri: base + '/cb', response_type: 'code', state,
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
        const cpid = state.startsWith('yt.') ? state.split('.')[1] : 'p0';
        const tok = await googleToken(env, { code: url.searchParams.get('code'), grant_type: 'authorization_code', redirect_uri: base + '/cb' }, await clientFor(env, cpid));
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
        Object.assign(c, { title: ch.snippet.title, thumb: ch.snippet.thumbnails?.default?.url, refreshToken: tok.refresh_token, projectId: cpid, lastError: null });
        await put(env, 'channels', channels);
        return Response.redirect(base + '/?ch=' + c.id, 302);
      }
      if (p === '/logout') return new Response(null, { status: 302, headers: { location: base + '/', 'set-cookie': 'sid=; Path=/; Max-Age=0' } });

      // ---------- Admin API ----------
      const me = await session(req, env);
      if (p.startsWith('/api/')) {
        if (!me) return json({ error: 'Avval kiring' }, 401);
        const channels = await kv(env, 'channels', []);
        if (p === '/api/projects' && req.method === 'POST') {
          const b = await req.json();
          const cid = String(b.clientId || '').trim(), sec = String(b.clientSecret || '').trim();
          if (!/\.apps\.googleusercontent\.com$/.test(cid) || !sec) return json({ error: "Client ID yoki Secret noto'g'ri" }, 400);
          const prs = await kv(env, 'projects', []);
          const ex = prs.find(x => x.clientId === cid);
          if (ex) ex.clientSecret = sec; else prs.push({ id: 'p' + rid(4), name: String(b.name || 'Loyiha ' + (prs.length + 2)).slice(0, 40), clientId: cid, clientSecret: sec });
          await put(env, 'projects', prs);
          return json({ ok: true });
        }
        if (p === '/api/state') return json({
          me, workerKey: await env.TY.get('workerKey'),
          projects: [{ id: 'p0', name: 'Asosiy loyiha' }, ...(await kv(env, 'projects', [])).map(({ clientSecret, ...x }) => x)],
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
      if (p === '/manifest.webmanifest') return new Response(JSON.stringify({ name: 'Tez Youtobe', short_name: 'Tez Youtobe', start_url: '/', display: 'standalone', background_color: '#0f0f12', theme_color: '#0f0f12', id: '/', scope: '/', orientation: 'portrait', description: 'Sun\'iy intellekt YouTube kanallaringizni o\'zi yuritadi', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] }), { headers: { 'content-type': 'application/manifest+json' } });
      if (p === '/icon-192.png' || p === '/icon-512.png') { const b = atob(p === '/icon-192.png' ? ICON192 : ICON512); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Response(u, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' } }); }
      if (p === '/icon.svg') return new Response(ICON, { headers: { 'content-type': 'image/svg+xml' } });
      if (p === '/sw.js') return new Response(`const C='ya1';self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(['/icon-192.png','/icon-512.png'])));self.skipWaiting();});self.addEventListener('activate',e=>self.clients.claim());self.addEventListener('fetch',e=>{if(e.request.method!=='GET')return;e.respondWith(fetch(e.request).catch(()=>caches.match(e.request).then(r=>r||new Response('Internet yo\\'q',{headers:{'content-type':'text/plain; charset=utf-8'}}))));});`, { headers: { 'content-type': 'text/javascript' } });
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
<link rel="apple-touch-icon" href="/icon-192.png"><style>${CSS}</style></head><body><main>${body}</main><script>if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');</script></body></html>`;

const appPage = () => `<!doctype html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tez Youtobe</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/icon-192.png"><meta name="theme-color" content="#0f0f12"><style>${CSS}</style></head><body>
<header><img src="/icon.svg" width="30"><b>Tez Youtobe</b><button id="inst" hidden style="margin:0 0 0 auto;padding:6px 10px">📱 O'rnatish</button><a href="/logout" style="margin-left:8px">Chiqish</a></header>
<main><div id="app" class="mut">Yuklanmoqda…</div></main>
<script>
const IDEAS=['Kino: filmlar ortidagi qiziq faktlar va sharhlar','Multiklar: mashhur multfilmlar haqida qiziq faktlar','Estrada: o\\'zbek va jahon estrada yulduzlari haqida hikoyalar','Rep: reperlar haqida hikoyalar va tanqidiy tahlil','Futbol: futbolchilar va o\\'yinlar haqida qiziq faktlar','Tarix: qiziqarli tarixiy faktlar'];
const E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(u,b){const r=await fetch(u,{method:b?'POST':'GET',headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const j=await r.json();if(!r.ok)throw new Error(j.error);return j;}
async function load(){const s=await api('/api/state');
app.innerHTML=\`<div class="card"><h2>📺 Kanallarim</h2><p class="mut">Yangi YouTube kanal ochsangiz, shu yerdan qo'shing. Sun'iy intellekt uni siz aytgan yo'nalishda bezaydi va har kuni video qo'yadi.</p>
<div class="row"><div><label>Qaysi Google loyihasi (kvota) bilan?</label><select id="proj">\${s.projects.map(p=>'<option value="'+p.id+'">'+E(p.name)+' — '+s.channels.filter(c=>(c.projectId||'p0')===p.id).length+' ta kanal</option>').join('')}</select></div></div>
<button onclick="location='/connect?p='+proj.value">+ Kanal qo'shish</button>
<details style="margin-top:10px"><summary class="mut">➕ Yangi Google loyihasi qo'shish (alohida kvota)</summary>
<label>Nomi</label><input id="pn" placeholder="Masalan: Kino kanali loyihasi" style="width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #2a2a33;background:#111116;color:#f1f1f4">
<label>Client ID</label><input id="pc" style="width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #2a2a33;background:#111116;color:#f1f1f4">
<label>Client secret</label><input id="ps" type="password" style="width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid #2a2a33;background:#111116;color:#f1f1f4">
<button onclick="addProj()">Saqlash</button></details></div>\`+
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
async function addProj(){try{await api('/api/projects',{name:pn.value,clientId:pc.value,clientSecret:ps.value});alert('Loyiha qo\\'shildi ✓');load();}catch(e){alert(e.message)}}
async function save(id,en){try{await api('/api/channel/'+id,{direction:document.getElementById('d_'+id).value,perDay:document.getElementById('n_'+id).value,language:document.getElementById('l_'+id).value,enabled:en});alert('Saqlandi ✓ 15 daqiqa ichida sun\\'iy intellekt ishga tushadi.');load();}catch(e){alert(e.message)}}
async function act(id,a){try{await api('/api/channel/'+id+'/'+a,{});if(a==='run')alert('Video 15 daqiqa ichida yasaladi.');load();}catch(e){alert(e.message)}}
load().catch(e=>app.textContent=e.message);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js');
let dp;addEventListener('beforeinstallprompt',e=>{e.preventDefault();dp=e;inst.hidden=false;});inst.onclick=()=>dp&&dp.prompt();
</script></body></html>`;

const ICON192 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAAABmJLR0QA/wD/AP+gvaeTAAANPElEQVR4nO2dbYxcVRnHz717Z2Z3ZndLhVBBKlQjJY0tBtCUKFiNjRDb9EtDkRIbEhPbGGn9sMYYN1a725K+4dKaNrK7lRZbWtbSFms0jZjURkEDmApBSxAsL0WsQCkzs7Pzcv0wM3fOPec5585s5+U89z7Pl937zNP/8++ZX2bvnHvOvZY7/wusElb5h8uEsMREpQzO8/WuIi/USx3helfOW0A9Jv9QPSb/FrOFalzu5XpM/qF6TP4txlgFIKzuhQNM/qF6TP6rv9qo3fMHmPxD9Zj8c7/aUEs07lGOPlSPyb+/xMbsHuHoQ/WY/Isllo3WPcLRh+ox+Zfoqf0J03c1zz3C0YfqMfmH6HH9AGFxj3D0oXpM/hX08J9AWNwjHH2oHpN/NT3iPJCkZZp7hKMP1WPyr6XHNw8kaZnmHuHoQ/WY/AfRI59Ee1qmuUc4+lA9Jv910AMDZJ57hKMP1WPyXx89jFkiQOa5Rzj6UD0m/3XTI34Cmece4ehD9Zj8N0KPDyDz3CMcfagek/8G6eEvpprmHuHoQ/WY/DdOj3cx1TT3CEcfqsfkf1r0MMZs89wjHH2oHpP/6dKjnAcielT1RI+gBgJE9MD1RI+kJs0DET2qeqJHUrN064GIHn/HAB2oqdn+m0EPU60HInr8HQN0oKZm+28SPfB6IKLH3zFAB2pqtv/m0QOsByJ6/B0DdKCmZvtvKj3ieiCix98xQAdqarb/ZtMjXAsLkCjniR4+j8l/C+hRbSwkegJ0oKZm+28NPZV5IKLH3zFAB2pqtv+W0VO+FhYgUc4TPXwek/9W0qOcBxJKiR4+j8l/i+kJ3hdG9Aj1mPy3nh5Xvy+M6BHqMflvCz26fWFEj1CPyX+76NGtByJ6+Dwm/22kRwUQ0ePLY/LfXnrg9UBED5/H5L/t9ADrgYgePo/JfyfoEeeBiB4+j8l/h+jxzQMRPXwek//O0VNbD0T08HlM/jtKT2UeiOjh85j8d5oe+WKqspTo8asZ4N8AepTzQFA/osdTM8C/GfS4+n1hfiGih5ni3xh6gu8TTfT41QzwbxI9AeuBiB6/mgH+DaNHtx6I6PGrGeDfPHqU94kmevxqBvg3kh54PRDR41czwL+p9ABf44kev5oB/g2mR75LqyRB9Gj7Rpwe33ogosevZoB/4+mRd6YSPcwU/xjoER55GU56nHuXMRv1kz3NpYe/mBpOehiz4gPf7H7sQWv+9XqdqpoB/vHQA80DhYue8g977pyevVsSg9+2UklNvRH+UdHjivNAYaSnErblLP9qz7FdztIvg9VG+MdGj/9rfBjpEdSsK2YmhtZ17xy0rrrSr2aAf4T0cABFgB4vum67JXlkZ3zN11nMMcU/Tnqq80BRoqcS3YnY6rt79m+zF9yg1yF6NPQwxuwo0lMN+/rrevY+0D28zprRq+pL9EgdfXlgPVBE6Kn+I8tZsih5eIez9EtyX6JH6ijmxfVAoaNHVe8vumJm99Danp2D9tWzpI4BfaNMjzgPFE16vOi67ebkkR3xNXezmEP0SB1hHZvo8UUiHl+9Inlga9eNc4N0iB6mus1vVOmphv2pa5OPbOoeXmtd1q/qS/SUA9tVRqi+ufRUNazYkkWpwyOxpYvk14geLy/vTCV6OK3LL+seuj85+hP7uo95OaKHzwfsC6u/Zfjo8aLrs59OHdqWWLOCxeNED5939fvC6m8ZYnoqkYjHV69ITWx3Pjdf5ceL6NATfJ9o7PSo/U8n7GuvTv78Rz3D93Mn15GmR7kvrP6W0aGn2sqKLfli77Ed8eWL5TsLRI0e3X2iiR5NWDN6uwdXp0Z/bM/xTq6jSI/yPtFETz3Rdcu83oNbE2vuYvFYNOmBASJ6GohELLH6rt5fbXcWLoggPcB9oomeaYT98atSuweTw9+xZvazKNEj70wleqYblhVbcnvf0ZH48q8wi7cRZnqEZ6YSPZca1ozensFvpUbXV0+uQ04PfzE1rPR0gCrn5nl9j2/rXnsvS8TCTY93MZXoaXY4XYn7lvVNbHMWLvC/ECp6yjtTiZ5WhT37o727f5ja8t3KyXXo6NE9LwzqR/RMJ2KLb+0/OpJY+TVmg6OBmB5XAVB46FEYa3dY/amegVW9o+u7PnGNlwwBPfDzwqB+RE8Twrnphr5Dm3vW3lM9uUZPj249ENHTknC6Evct65/YFrv1RkUFJnqU94kmeloa9uxZvbt+kNqyzvqIsOYaGT3weqBw0WPQ2bQQ8cULZxx9MLHyzurJNT56gPVARE87w+pLJQdW9Y2v7/rkbC+JiB5xPRDR05FwPjO3/+ADye+tsnoSuOgRroUFSJTzRE9LwulK3HNH/+ObY5/3Tq4R0KPaWEj0dCbsa67s+9n3+x4asGddDhaYRk9lHojoMSpit980Y2Jz98o7hJlrA+mRH3lJ9BgRVl8yOfCN/keHnHlzyhkz6Ql4XpiXJ3o6E/m8O1UwmR7GmBPYEjk9KKlyL2ayuycmD/yOlVyT6XGrAIWWHsOnpMHIn3w+PTRWeuddwz97ymoO0WNOlN54J71xPP+n0+VD8+nh/4SJpURPW6NQnDx0IrvjoJvNlRMo6FEBRPS0NQp/O5PeMFp85Q0vg4UexiwZIKKnfcGfLNeSeOiRP4GInvbF1IlnMpv2lN79gE/iokcAiOhpU5Re/0964578n08LeXT0+OaBQkqPYfNAheLkvt9kd0+4ubzwCkZ6PICInnZE4bl/pIfGiv96U34JKT2VeSCip9XhfpDOjBzIHf4DcwGzeOlhjDlET6tj6sTT6Y173Pcugq+ipkc5DwT1I3oajuLrb2eGx/NP//1ShsJkelxwHgjqR/Q0GIXi5L7jmV0TbCofYnqAeSCoH2J6OvLFvvDsS+mhseKrb4KWyhEOesR5IKgf0dNAuBc+zDz0WO7wU9WT5ZDTo1sPFBZ62vUXzXWnjp9Kb93nvu+dLIefHqZaD0T0NBSls2+nh8fyz7ygsVSOkNEDrwcieuoPN5fP7TmWHT/qTvEzy1GhB/gaT/TUH4VnX8oMjRZffWvaoy/X46JHBCiE9LQGpNL/LmR/un/q139krhtlenzrgYieusJ1p46fylRPliNOT+0TiOipJ4r/PpcZHiv85UV/U12/cNNTAYjoCQw3N5Xbcyw7dpTlC/6mun6hp4e/mEr0KKPw1xczw2PF185JTXX9okCPch5IKMVMzyXRVDr/fnZk/9STJ1s0+tjpcfX7wqB+kaGnfLK8Za974SLRA9aXpZT7wqB++OiZ3uWw4stnMxtGC6fPCLpEjyylWw8UQXqqJ8tHqifLRA9Qz/tXrgeKID35U89nNo6X3vqvrEv0QFKWcj1Q1OjhTpYBXaIHkqrkgfVA0aKn5OaeeCq7/VE3nQVbEz2QVC0vrgeKFD3FM2czQw8XTr+sak30QFK+t8A3DxRGehT/hclc7hdPcifLQD3RA0mJb4ETQXryJ5/LbBovnTuvqSd6ICngLXCkokttaTI9pfPvZUcO+E+WgXqiB5KC3wInKvSU3NwTv89u/6X/ZBmoJ3ogKdVbYMk7U0NIT/Gfr2U2PFx44RWVJakprFOtIXpqBwH7wupvaSw92S2PTB74LX8HJ1U90QNJ6ehxGbM+XLD00lsaS49Boy/VI/MP0QM/L6zRlkSP1FGng9K/gh7geWGNtiR6pI46HZT+1fSIzwtrtCXRI3XU6aD0r6VH+dx4ooerIXpqB7J/ACCih6shemoHoH8RIKKHqyF6agcq/z6AiB6uhuipHWj8889MJXq8GqKndqD37z0zlejxaoie2kGgf5vo8UsRPbWDevzbRA9XQ/TUDur0D88DET2qeqJHUAMBInrgeqJHUpPmgYgeVT3RI6lZ8p8wogeuJ3oktUoefm480SN11Omg9N8MeuD1QESP1FGng9J/k+gB1gMRPVJHnQ5K/82jR1wPRPRIHXU6KP03lR7hWliARDlP9PB5ZP6bTQ9/LSxAopwnevg8Mv8toKcyD0T0SB11Oij9t4ae8rWwAIlynujh88j8t4we5TyQUEr08Hlk/ltJT/C+MKJHqEfmv8X0uPp9YUSPUI/Mf+vp0e0LI3qEemT+20KPbj0Q0cPnkflvFz0qgIgeXx6Z/zbSA68HInr4PDL/7aUHWA9E9PB5ZP7bTo84D0T08Hlk/jtBj28eiOjh88j8d4ie2nogoofPI/PfOXoq80BED59H5r+j9MgXU5WlRI+kZoD/TtOjnAeC+hE9vJoB/g2gx9XvC/MLET3MIP9m0KPbF+YXInqYQf6NoSdgPRDRI6kZ4N8kenTrgYgeSc0A/4bRo7xPNNEjqRng3zx64PVARI+kZoB/I+kBvsYTPZKaAf5NpUe+S6skQfQE9Y0yPb71QESPpGaAf7PpkXemEj3MIP/G0+PdpVWSIHqC+hI95bCJHknNAP9I6IHmgYieoL5EDy9lEz2cmgH+UdHj/xpP9AT1JXpkKRt6FY17oqfj/m1IDY17TT0y/zjpYYzZRE9gX6IHkqrk/w/6vyT8+3v9XAAAAABJRU5ErkJggg==';
const ICON512 = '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';
