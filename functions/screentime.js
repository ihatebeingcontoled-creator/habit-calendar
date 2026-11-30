// functions/screentime.js  ->  https://<your site>/screentime   (an API only: the Screen Time screen itself lives inside index.html)
// ONE server file for the whole Screen Time feature:
//   * the page's data     POST /screentime?api=data | set | script   (behind the code gate, uses your cookie)
//   * the PC program      POST /screentime?api=push   (the PC sends its seconds)
//                         GET  /screentime?api=conf   (the PC reads your settings)
//                         both need "Authorization: Bearer <SCREENTIME_TOKEN>" and are let through the gate by one line in _middleware.js
//   * the iPhone          POST /screentime?api=phone&app=<name>&e=open|close   (e=close may leave app out: it then ends whatever is open)   (an iOS Shortcuts automation calls this when an app is opened / closed;
//                         same Bearer token, same gate line. The time between open and close is stored under the device "iphone", app name "<name> (iphone)")
//   * the PC program itself (an AutoHotkey v1.1 script) is the SCRIPT text at the bottom; the "Download PC script" button in the
//     Screen Time screen hands it out with your site address and token already filled in.
//
// Needs in Cloudflare Pages -> Settings -> Variables and Secrets:
//   SCREENTIME_TOKEN  (secret) — any long random text; it is baked into the downloaded PC script
// Uses the same D1 binding as the rest of the site: DB   (tables are created automatically, no sql to run)
//
// What is stored (all of it here in D1; the PC program keeps nothing on disk)
//   runtime   how long the PC was on each day (the number the PC shows in the corner of its screen)
//   adjust    time you subtract (or add) by hand on a day, e.g. the PC was on but you were AFK
//   usage     seconds per program per day (chrome.exe ...), only while you were really using it
//   settings  idle minutes, which apps count, overlay on/off, overlay only on an empty desktop, overlay corner, overlay strength, break reminder on/off + minutes
//   break     when the PC reports N minutes of non-stop use, a phone notification is sent through the site's existing push system
//             (this file only raises the alert; the gate in _middleware.js sends it, see the X-Screentime-Alert header)
// POSTs are used for everything the page asks for on purpose: sw.js caches GETs, and these must never be cached.

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const text = (t, s = 200) => new Response(t, { status: s, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CORNERS = ['bl', 'br', 'tl', 'tr'];

let ready = null;
function ensure(db) {
  if (ready) return ready;
  ready = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_usage (day TEXT NOT NULL, device TEXT NOT NULL, app TEXT NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, device, app))'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_apps (app TEXT PRIMARY KEY, counts INTEGER NOT NULL DEFAULT 1, alive INTEGER NOT NULL DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_conf (k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_devices (device TEXT PRIMARY KEY, last_seen INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_runtime (day TEXT NOT NULL, device TEXT NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, device))'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_hourly (day TEXT NOT NULL, device TEXT NOT NULL, hour INTEGER NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, device, hour))'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_adjust (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, seconds INTEGER NOT NULL, created INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS screentime_hourly_app (day TEXT NOT NULL, device TEXT NOT NULL, hour INTEGER NOT NULL, app TEXT NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, device, hour, app))'),
  ])
    .then(() => db.prepare('ALTER TABLE screentime_adjust ADD COLUMN app TEXT').run().catch(() => {}))   // which program an adjustment belongs to (ignored if the column already exists)
    .then(() => db.prepare('ALTER TABLE screentime_apps ADD COLUMN kind TEXT').run().catch(() => {}))     // your own app-type choice (messaging, browser, video ...)
    .then(() => db.prepare('ALTER TABLE screentime_apps ADD COLUMN cat TEXT').run().catch(() => {}))      // your own productive / unproductive / other choice for a program
    .catch((e) => { ready = null; throw e; });
  return ready;
}

function shiftDay(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const cleanApp = (a) => String(a || '').replace(/[\t\r\n|]/g, '').trim().toLowerCase().slice(0, 80);
const cleanDevice = (d) => String(d || 'pc').replace(/[^\w.\- ]/g, '').slice(0, 40) || 'pc';
const tokenOk = (request, env) => Boolean(env.SCREENTIME_TOKEN) && (request.headers.get('Authorization') || '') === 'Bearer ' + env.SCREENTIME_TOKEN;

async function getConf(db) {
  const { results } = await db.prepare('SELECT k, v FROM screentime_conf').all();
  const m = {};
  for (const r of results) m[r.k] = r.v;
  const idle = parseInt(m.idle, 10), op = parseInt(m.opacity, 10), bm = parseInt(m.breakmin, 10);
  return {
    idle: idle >= 30 ? idle : 300,                                   // seconds
    overlay: m.overlay === '0' ? 0 : 1,
    corner: CORNERS.includes(m.corner) ? m.corner : 'bl',
    opacity: op >= 10 && op <= 100 ? op : 55,                        // percent
    desk: m.desk === '0' ? 0 : 1,                                    // 1 = show the counter only when no program window is open
    idleCounts: m.idlecounts === '0' ? 0 : 1,                        // 1 = PC idle time counts toward the PC on-time
    colors: m.colors === '0' ? 0 : 1,                                // colour the days by how they compare with the average
    progColors: m.progcolors === '0' ? 0 : 1,                        // colour the bars by productive (green) / unproductive (red) / other (brown)
    breakOn: m.breakon === '0' ? 0 : 1,
    breakMin: bm >= 15 && bm <= 480 ? bm : 120,                      // minutes of non-stop use before the reminder
    lastBreak: parseInt(m.lastbreak, 10) || 0,
    tz: m.tz || 'UTC',                                               // the page sends your time zone; the iPhone events are cut into days/hours with it
    phoneOpen: m.phoneopen && m.phoneopen.includes('|') ? { app: m.phoneopen.slice(0, m.phoneopen.lastIndexOf('|')), t: parseInt(m.phoneopen.slice(m.phoneopen.lastIndexOf('|') + 1), 10) || 0 } : null,
  };
}
const setConf = (db, k, v) => db.prepare('INSERT INTO screentime_conf (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, String(v)).run();

// Productive (p) / unproductive (u) / other (o). This is only the starting guess; you can change any program on the Screen Time page.
const CAT_U = /youtube|tiktok|instagram|snapchat|facebook|netflix|twitch|reddit|roblox|steam|epicgames|chess|\bgames?\b/;
const CAT_P = /^(chrome|safari|firefox|msedge|brave|opera|vivaldi|claude|google ads|calculator|calendar|notes|reminders|books|files|mail|gmail|journal|translate|preview|code|cursor|notepad|notepad\+\+|devenv|pycharm|excel|winword|powerpnt|onenote|windowsterminal|powershell|cmd|github desktop|figma|capcut)(\.exe)?$/;
function defaultCat(app) {
  const b = String(app).replace(/ \(iphone\)$/, '');
  if (b === 'tv' || CAT_U.test(b)) return 'u';
  return CAT_P.test(b) ? 'p' : 'o';
}

const tzOk = (z) => { try { new Intl.DateTimeFormat('en-CA', { timeZone: z }); return true; } catch (e) { return false; } };
// local day, hour and seconds left in that hour, for a moment in time
function dayHour(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tzOk(tz) ? tz : 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(ms)) o[p.type] = p.value;
  return { day: o.year + '-' + o.month + '-' + o.day, hour: parseInt(o.hour, 10) % 24, left: 3600 - (parseInt(o.minute, 10) * 60 + parseInt(o.second, 10)) };
}
const PHONE_MAX = 2 * 3600;   // an open that never got its close (iOS skipped it) is counted for at most this long

// ───────── PC remote: the "PC" screen under Settings  <->  the PC program ─────────
// One row in D1 is the whole mailbox. The phone leaves ONE command in it (a new number each time), the PC picks it up.
// Nothing is sent while the PC screen is closed: the PC only asks "is the phone screen open?" every 5 s (a tiny request); only while it IS open
// does the PC send temperature / CPU numbers (once a second) and ask for commands every 0.25 s.
//   POST ?api=pcsync   (PC, token)   body lines:  tele=<json>  ack=<seq>  ackms=<ms>     -> viewer=0|1 / seq / sent / now / cmd
//   POST ?api=pcstate  (page)        the PC screen asks for the numbers (also the "I am looking" signal)
//   POST ?api=pccmd    (page)        the PC screen leaves a command {a:apply|emergency|safe, co, c, f, t, b, k}
let pcReady = null;
function ensurePc(db) {
  if (pcReady) return pcReady;
  pcReady = db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS pc_relay (id INTEGER PRIMARY KEY, viewer_at INTEGER NOT NULL DEFAULT 0, tele TEXT NOT NULL DEFAULT '', tele_at INTEGER NOT NULL DEFAULT 0, cmd TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL DEFAULT 0, ack INTEGER NOT NULL DEFAULT 0, ack_at INTEGER NOT NULL DEFAULT 0, ack_ms INTEGER NOT NULL DEFAULT 0)"),
    db.prepare('INSERT OR IGNORE INTO pc_relay (id) VALUES (1)'),
  ]).catch((e) => { pcReady = null; throw e; });
  return pcReady;
}
const PC_VIEWER_MS = 15000;                       // the phone screen counts as "open" for this long after its last signal
const PC_KEYS = ['F1', 'F2', 'F3'];               // the only keys the PC program may press for the Fisch bot
function pcClean(b) {
  if (!b || !['apply', 'emergency', 'safe', 'scan', 'keep'].includes(b.a)) return null;
  const num = (v, lo, hi, d) => { const n = Math.round(Number(v)); return n >= lo && n <= hi ? n : d; };
  return {
    a: b.a,
    co: b.co ? 1 : 0,                             // CPU limit on
    c: num(b.c, 1, 100, 100),                     // CPU limit (percent)
    f: b.f ? 1 : 0,                               // fans off
    t: num(b.t, 65, 85, 70),                      // fans stay off until this temperature
    b: num(b.b, -1, 1, -1),                       // black screen (Fisch bot F3): -1 = leave, 0 = off, 1 = on
    fm: b.fm ? 1 : 0,                             // manual fan speed on
    fs: num(b.fs, 0, 100, 50),                    // manual fan speed (percent)
    bm: num(b.bm, -1, 1, -1),                     // black mode (all screens black, no mouse): -1 = leave, 0 = off, 1 = on
    mc: typeof b.mc === 'string' && /^[0-9]{1,2}=[0-9]{1,3}(,[0-9]{1,2}=[0-9]{1,3}){0,7}$/.test(b.mc) ? b.mc : '',   // contrast of single screens: '2=40'
    mb: typeof b.mb === 'string' && /^[0-9]{1,2}=[0-9]{1,3}(,[0-9]{1,2}=[0-9]{1,3}){0,7}$/.test(b.mb) ? b.mb : '',   // screen brightness: '1=30,2=0' (screen number = percent)
    e: num(b.e, 1, 100, 100),                      // EMERGENCY: CPU limit (percent)
    es: b.es === 0 ? 0 : 1,                       // EMERGENCY: sound to 0
    ek: b.ek === 0 ? 0 : 1,                       // EMERGENCY: black overlay
    eg: b.eg === 0 ? 0 : 1,                       // EMERGENCY: lock GPU clocks
    ec: num(b.ec, -1, 100, -1),                   // EMERGENCY: contrast of the external monitors (-1 = leave it)
    ef: b.ef === 0 ? 0 : 1,                       // EMERGENCY: fans off
    k: Array.isArray(b.k) ? [...new Set(b.k.filter((x) => PC_KEYS.includes(x)))] : [],   // keys to press once
  };
}
const pcLine = (c) => 'a:' + c.a + ';co:' + c.co + ';c:' + c.c + ';f:' + c.f + ';t:' + c.t + ';b:' + c.b + ';fm:' + c.fm + ';fs:' + c.fs + ';bm:' + c.bm + ';mb:' + c.mb + ';mc:' + c.mc + ';es:' + c.es + ';ek:' + c.ek + ';e:' + c.e + ';ec:' + c.ec + ';eg:' + c.eg + ';ef:' + c.ef + ';k:' + c.k.join(',');

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const api = url.searchParams.get('api');

  // the screen lives inside the calendar now: anyone who opens this address directly is sent there
  if (!api) return Response.redirect(url.origin + '/', 302);

  const db = env.DB;
  if (!db) return json({ error: 'no database (binding DB)' }, 500);

  try {
    await ensure(db);

    // ───────── from the PC (token) ─────────
    if (api === 'push') {
      if (request.method !== 'POST') return text('Method not allowed', 405);
      if (!tokenOk(request, env)) return text('Unauthorized', 401);
      const device = cleanDevice(url.searchParams.get('device'));
      const lines = (await request.text()).split('\n').slice(0, 600);
      const st = [];
      let breakMins = 0;
      for (const line of lines) {
        const f = line.replace(/\r$/, '').split('\t');
        if (f[0] === 'B') {                                           // B <tab> minutes   = "I have been used non-stop for this long"
          const mins = parseInt(f[1], 10);
          if (mins >= 1 && mins <= 1440) breakMins = mins;
          continue;
        }
        if (f[0] === 'H') {                                           // H <tab> day <tab> hour <tab> seconds   = PC-on time inside one hour of the day
          const hr = parseInt(f[2], 10), secs = parseInt(f[3], 10);
          if (DAY.test(f[1] || '') && hr >= 0 && hr <= 23 && secs >= 1)
            st.push(db.prepare('INSERT INTO screentime_hourly (day, device, hour, seconds) VALUES (?, ?, ?, ?) ON CONFLICT(day, device, hour) DO UPDATE SET seconds = seconds + excluded.seconds').bind(f[1], device, hr, Math.min(secs, 3600)));
          continue;
        }
        if (f[0] === 'G') {                                           // G <tab> day <tab> hour <tab> program <tab> seconds   = time in one program inside one hour
          const hr = parseInt(f[2], 10), secs = parseInt(f[4], 10), gapp = cleanApp(f[3]);
          if (DAY.test(f[1] || '') && hr >= 0 && hr <= 23 && gapp && !gapp.startsWith('(') && secs >= 1)
            st.push(db.prepare('INSERT INTO screentime_hourly_app (day, device, hour, app, seconds) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, device, hour, app) DO UPDATE SET seconds = seconds + excluded.seconds').bind(f[1], device, hr, gapp, Math.min(secs, 3600)));
          continue;
        }
        if (f[0] === 'R') {                                           // R <tab> day <tab> seconds   = PC-on time
          const secs = parseInt(f[2], 10);
          if (DAY.test(f[1] || '') && secs >= 1)
            st.push(db.prepare('INSERT INTO screentime_runtime (day, device, seconds) VALUES (?, ?, ?) ON CONFLICT(day, device) DO UPDATE SET seconds = seconds + excluded.seconds').bind(f[1], device, Math.min(secs, 86400)));
          continue;
        }
        const app = cleanApp(f[1]);                                   // day <tab> app <tab> seconds   = time in a program
        const secs = parseInt(f[2], 10);
        if (!DAY.test(f[0] || '') || !app || !(secs >= 1)) continue;
        if (!app.startsWith('(')) st.push(db.prepare('INSERT OR IGNORE INTO screentime_apps (app) VALUES (?)').bind(app));   // names in brackets, like (idle), are not programs: no Counts switch
        st.push(db.prepare('INSERT INTO screentime_usage (day, device, app, seconds) VALUES (?, ?, ?, ?) ON CONFLICT(day, device, app) DO UPDATE SET seconds = seconds + excluded.seconds')
          .bind(f[0], device, app, Math.min(secs, 86400)));
      }
      st.push(db.prepare('INSERT INTO screentime_devices (device, last_seen) VALUES (?, ?) ON CONFLICT(device) DO UPDATE SET last_seen = excluded.last_seen').bind(device, Date.now()));
      await db.batch(st);
      const res = text('ok');
      if (breakMins) {
        const c = await getConf(db);
        if (c.breakOn && Date.now() - c.lastBreak > 10 * 60 * 1000) {     // never twice within 10 minutes, even if the PC resends
          await setConf(db, 'lastbreak', Date.now());
          const h = Math.floor(breakMins / 60), m = breakMins % 60;
          const t = h ? h + 'h ' + (m < 10 ? '0' : '') + m + 'm' : m + ' min';
          res.headers.set('X-Screentime-Alert', encodeURIComponent(JSON.stringify({
            title: 'Time for a break',
            body: 'You have been on the PC for ' + t + ' straight. Stand up, stretch, drink some water.',
          })));
        }
      }
      return res;
    }

    // ───────── from the iPhone (token): an app was opened / closed ─────────
    if (api === 'phone') {
      if (!tokenOk(request, env)) return text('Unauthorized', 401);
      let appRaw = url.searchParams.get('app');
      if (!appRaw) {                                                    // the Shortcuts "Request Body" can carry it instead: a JSON or Form field named app
        try {
          const ct = request.headers.get('Content-Type') || '';
          if (ct.includes('json')) appRaw = (await request.json()).app;
          else if (ct.includes('form')) appRaw = (await request.formData()).get('app');
        } catch (e) {}
      }
      const base = cleanApp(typeof appRaw === 'string' ? appRaw : '').replace(/[()]/g, '').trim();
      const ev = url.searchParams.get('e');
      if ((ev !== 'open' && ev !== 'close') || (ev === 'open' && !base)) return text('need e=open with app=<name>, or e=close (app is optional for close)', 400);
      const name = base ? base + ' (iphone)' : '', now = Date.now(), c = await getConf(db), cur = c.phoneOpen;
      // a close with no app name (the "all apps" Shortcuts setup) ends whatever is open, unless an app was opened in the last 2 seconds:
      // when you switch from app A to app B, iOS can send B's open before A's close, and that close must not end B
      const anyClose = ev === 'close' && !base;
      let keep = false;
      const st = [db.prepare('INSERT INTO screentime_devices (device, last_seen) VALUES (?, ?) ON CONFLICT(device) DO UPDATE SET last_seen = excluded.last_seen').bind('iphone', now)];
      // only one app is in front at a time: opening any app ends whatever was still "open" (e.g. a close iOS never sent), closing ends the matching one
      if (anyClose && cur && cur.t && now - cur.t < 2000) keep = true;
      if (cur && cur.t && !keep && (ev === 'open' || anyClose || cur.app === name)) {
        let secs = Math.min(Math.round((now - cur.t) / 1000), PHONE_MAX);
        const row = await db.prepare('SELECT counts FROM screentime_apps WHERE app = ?').bind(cur.app).first();
        if (row && !row.counts) secs = 0;                              // you switched "Counts" off for it on the site
        if (secs >= 2) {
          st.push(db.prepare('INSERT OR IGNORE INTO screentime_apps (app) VALUES (?)').bind(cur.app));
          let t = cur.t, left = secs;
          while (left >= 1) {                                          // cut at the hour limits of your local time
            const p = dayHour(t, c.tz), n = Math.min(left, p.left);
            st.push(db.prepare('INSERT INTO screentime_usage (day, device, app, seconds) VALUES (?, ?, ?, ?) ON CONFLICT(day, device, app) DO UPDATE SET seconds = seconds + excluded.seconds').bind(p.day, 'iphone', cur.app, n));
            st.push(db.prepare('INSERT INTO screentime_hourly (day, device, hour, seconds) VALUES (?, ?, ?, ?) ON CONFLICT(day, device, hour) DO UPDATE SET seconds = seconds + excluded.seconds').bind(p.day, 'iphone', p.hour, n));
            st.push(db.prepare('INSERT INTO screentime_runtime (day, device, seconds) VALUES (?, ?, ?) ON CONFLICT(day, device) DO UPDATE SET seconds = seconds + excluded.seconds').bind(p.day, 'iphone', n));
            st.push(db.prepare('INSERT INTO screentime_hourly_app (day, device, hour, app, seconds) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, device, hour, app) DO UPDATE SET seconds = seconds + excluded.seconds').bind(p.day, 'iphone', p.hour, cur.app, n));
            t += n * 1000; left -= n;
          }
        }
      }
      await db.batch(st);
      if (ev === 'open') await setConf(db, 'phoneopen', name + '|' + now);
      else if (!keep && cur && (anyClose || cur.app === name)) await setConf(db, 'phoneopen', '');
      return text('ok');
    }

    if (api === 'conf') {
      if (request.method !== 'GET') return text('Method not allowed', 405);
      if (!tokenOk(request, env)) return text('Unauthorized', 401);
      const c = await getConf(db);
      let out = 'idle=' + c.idle + '\noverlay=' + c.overlay + '\ncorner=' + c.corner + '\nopacity=' + c.opacity + '\ndesk=' + c.desk + '\nbreakon=' + c.breakOn + '\nbreakmin=' + c.breakMin + '\n';
      const day = url.searchParams.get('day') || '';
      if (DAY.test(day)) {
        const device = cleanDevice(url.searchParams.get('device'));
        const rt = await db.prepare('SELECT seconds FROM screentime_runtime WHERE day = ? AND device = ?').bind(day, device).first();
        const adj = await db.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM screentime_adjust WHERE day = ?').bind(day).first();
        const dv = await db.prepare('SELECT last_seen FROM screentime_devices WHERE device = ?').bind(device).first();
        out += 'runtime=' + (rt ? rt.seconds : 0) + '\nadjust=' + (adj ? adj.s : 0) + '\nlastseenago=' + (dv ? Math.max(0, Math.round((Date.now() - dv.last_seen) / 1000)) : -1) + '\n';
      }
      const { results } = await db.prepare('SELECT app, counts, alive FROM screentime_apps WHERE counts = 0 OR alive = 1').all();
      for (const r of results) {
        if (!r.counts) out += 'ignore=' + r.app + '\n';
        else if (r.alive) out += 'alive=' + r.app + '\n';
      }
      return text(out);
    }

    // ───────── from the PC program: one request does everything (token) ─────────
    if (api === 'pcsync') {
      if (request.method !== 'POST') return text('Method not allowed', 405);
      if (!tokenOk(request, env)) return text('Unauthorized', 401);
      await ensurePc(db);
      const now = Date.now();
      const raw = (await request.text()).slice(0, 2000);
      const row = (await db.prepare('SELECT viewer_at, seq, sent_at, cmd, ack FROM pc_relay WHERE id = 1').first()) || { viewer_at: 0, seq: 0, sent_at: 0, cmd: '', ack: 0 };
      let tele = '', ack = 0, ackms = 0, teleRes = 'none';          // teleRes: what happened to the numbers the PC sent (ok / bad = not valid JSON / long = too long / none = it sent none)
      for (const ln of raw.split('\n')) {
        const i = ln.indexOf('=');
        if (i < 1) continue;
        const k = ln.slice(0, i), v = ln.slice(i + 1).replace(/\r$/, '');
        if (k === 'tele') {
          if (v.length > 1800) teleRes = 'long';
          else { teleRes = 'bad'; try { const o = JSON.parse(v); if (o && typeof o === 'object') { tele = v; teleRes = 'ok'; } } catch (e) {} }
        }
        else if (k === 'ack') ack = parseInt(v, 10) || 0;
        else if (k === 'ackms') ackms = parseInt(v, 10) || 0;
      }
      const sets = [], vals = [];
      if (tele) { sets.push('tele = ?', 'tele_at = ?'); vals.push(tele, now); }
      if (ack > row.ack && ack <= row.seq) { sets.push('ack = ?', 'ack_at = ?', 'ack_ms = ?'); vals.push(ack, now, Math.max(0, Math.min(ackms, 600000))); }
      if (sets.length) await db.prepare('UPDATE pc_relay SET ' + sets.join(', ') + ' WHERE id = 1').bind(...vals).run();
      let cmd = '';
      try { const c = pcClean(JSON.parse(row.cmd || 'null')); if (c) cmd = pcLine(c); } catch (e) {}
      return text('viewer=' + (now - row.viewer_at < PC_VIEWER_MS ? 1 : 0) + '\nseq=' + row.seq + '\nsent=' + row.sent_at + '\nnow=' + now + '\ntele=' + teleRes + '\ncmd=' + cmd + '\n');
    }

    // ───────── from the page (cookie, already checked by the gate) ─────────
    if (request.method !== 'POST') return text('Method not allowed', 405);

    if (api === 'data') {
      const b = await request.json().catch(() => ({}));
      const today = String(b.today || '');
      if (!DAY.test(today)) return json({ error: 'bad day' }, 400);
      const bars = Math.min(Math.max(parseInt(b.bars, 10) || 7, 1), 90);
      const range = Math.min(Math.max(parseInt(b.range, 10) || 7, 1), bars);
      const dev = ['pc', 'phone'].includes(b.dev) ? b.dev : 'all';       // which device(s) to show: both, only the PC, only the iPhone
      const dq = dev === 'phone' ? " AND device = 'iphone'" : dev === 'pc' ? " AND device != 'iphone'" : '';
      if (typeof b.tz === 'string' && b.tz.length < 60 && tzOk(b.tz)) {
        const old = await db.prepare('SELECT v FROM screentime_conf WHERE k = ?').bind('tz').first();
        if (!old || old.v !== b.tz) await setConf(db, 'tz', b.tz);
      }
      const barsFrom = shiftDay(today, -(bars - 1));
      const rangeFrom = shiftDay(today, -(range - 1));

      const rt = await db.prepare('SELECT day, SUM(seconds) AS seconds FROM screentime_runtime WHERE day >= ? AND day <= ?' + dq + ' GROUP BY day ORDER BY day').bind(barsFrom, today).all();
      const adj = dev === 'phone' ? { results: [] } : await db.prepare('SELECT id, day, seconds, app FROM screentime_adjust WHERE day >= ? AND day <= ? ORDER BY id').bind(barsFrom, today).all();   // adjustments are about the PC (AFK)
      const used = await db.prepare('SELECT app, SUM(seconds) AS seconds FROM screentime_usage WHERE day >= ? AND day <= ?' + dq + ' GROUP BY app').bind(rangeFrom, today).all();
      const days = await db.prepare('SELECT day, SUM(seconds) AS tracked, SUM(CASE WHEN app = ? THEN seconds ELSE 0 END) AS idle FROM screentime_usage WHERE day >= ? AND day <= ?' + dq + ' GROUP BY day').bind('(idle)', barsFrom, today).all();
      const dayApps = (await db.prepare('SELECT day, app, SUM(seconds) AS seconds FROM screentime_usage WHERE day >= ? AND day <= ?' + dq + " AND app NOT LIKE '(%' GROUP BY day, app").bind(barsFrom, today).all()).results;   // per day per program, so the page can colour each day by productive / unproductive / other
      const apps = await db.prepare('SELECT app, counts, alive, cat, kind FROM screentime_apps').all();
      const devices = await db.prepare('SELECT device, last_seen FROM screentime_devices ORDER BY last_seen DESC').all();
      const hours = range === 1 ? (await db.prepare('SELECT hour, SUM(seconds) AS seconds FROM screentime_hourly WHERE day = ?' + dq + ' GROUP BY hour ORDER BY hour').bind(today).all()).results : [];
      const hoursApp = range === 1 ? (await db.prepare('SELECT hour, app, SUM(seconds) AS seconds FROM screentime_hourly_app WHERE day = ?' + dq + ' GROUP BY hour, app').bind(today).all()).results : [];
      const c = await getConf(db);

      // "Counts" switched off = the time disappears from the bars and totals, also what was recorded before (the list below still shows it, greyed out)
      const uncSet = new Set(apps.results.filter((a) => !a.counts && !String(a.app).startsWith('(')).map((a) => a.app));
      if (uncSet.size) {
        const unc = [...uncSet], ph = unc.map(() => '?').join(',');
        const ud = await db.prepare('SELECT day, SUM(seconds) AS s FROM screentime_usage WHERE day >= ? AND day <= ?' + dq + ' AND app IN (' + ph + ') GROUP BY day').bind(barsFrom, today, ...unc).all();
        const uDay = {}; for (const r of ud.results) uDay[r.day] = r.s || 0;
        for (const r of rt.results) r.seconds = Math.max(0, r.seconds - (uDay[r.day] || 0));
        for (const r of days.results) r.tracked = Math.max(0, r.tracked - (uDay[r.day] || 0));
        for (let i = dayApps.length - 1; i >= 0; i--) if (uncSet.has(dayApps[i].app)) dayApps.splice(i, 1);
        if (range === 1) {
          const uh = await db.prepare('SELECT hour, SUM(seconds) AS s FROM screentime_hourly_app WHERE day = ?' + dq + ' AND app IN (' + ph + ') GROUP BY hour').bind(today, ...unc).all();
          for (const r of uh.results) { const h = hours.find((x) => x.hour === r.hour); if (h) h.seconds = Math.max(0, h.seconds - r.s); }
          for (let i = hoursApp.length - 1; i >= 0; i--) if (uncSet.has(hoursApp[i].app)) hoursApp.splice(i, 1);
        }
      }

      const secs = {};
      for (const r of used.results) secs[r.app] = r.seconds;
      const list = apps.results
        .map((a) => ({ app: a.app, seconds: secs[a.app] || 0, counts: a.counts ? 1 : 0, alive: a.alive ? 1 : 0, cat: a.cat || defaultCat(a.app) }))
        .filter((a) => a.seconds > 0 || !a.counts || a.alive)
        .sort((x, y) => y.seconds - x.seconds || x.app.localeCompare(y.app))
        .slice(0, 150);

      const stored = {}, kinds = {};
      for (const a of apps.results) { stored[a.app] = a.cat; if (a.kind) kinds[a.app] = a.kind; }
      const cats = {};                                                  // productive / unproductive / other for every program the page may meet (your own choice wins over the guess)
      for (const n of new Set([...list.map((a) => a.app), ...dayApps.map((r) => r.app), ...hoursApp.map((r) => r.app)])) cats[n] = stored[n] || defaultCat(n);

      return json({
        rt: rt.results, days: days.results, dayApps, cats, kinds, hours, hoursApp, adj: adj.results, apps: list, pseudo: used.results.filter((r) => r.app.startsWith('(')), devices: devices.results, now: Date.now(),
        conf: { idle: Math.round(c.idle / 60), overlay: c.overlay, corner: c.corner, opacity: c.opacity, desk: c.desk, idleCounts: c.idleCounts, breakOn: c.breakOn, breakMin: c.breakMin, colors: c.colors, progColors: c.progColors },
      });
    }

    if (api === 'set') {
      const b = await request.json().catch(() => ({}));

      if (b.idle !== undefined) {
        const m = Math.round(Number(b.idle));
        if (!(m >= 1 && m <= 240)) return json({ error: 'idle must be 1-240 minutes' }, 400);
        await setConf(db, 'idle', m * 60);
        return json({ ok: 1 });
      }
      if (b.overlay !== undefined) { await setConf(db, 'overlay', b.overlay ? 1 : 0); return json({ ok: 1 }); }
      if (b.desk !== undefined) { await setConf(db, 'desk', b.desk ? 1 : 0); return json({ ok: 1 }); }
      if (b.idleCounts !== undefined) { await setConf(db, 'idlecounts', b.idleCounts ? 1 : 0); return json({ ok: 1 }); }
      if (b.progColors !== undefined) { await setConf(db, 'progcolors', b.progColors ? 1 : 0); return json({ ok: 1 }); }
      if (b.colors !== undefined) { await setConf(db, 'colors', b.colors ? 1 : 0); return json({ ok: 1 }); }
      if (b.breakOn !== undefined) { await setConf(db, 'breakon', b.breakOn ? 1 : 0); return json({ ok: 1 }); }
      if (b.breakMin !== undefined) {
        const m = Math.round(Number(b.breakMin));
        if (!(m >= 15 && m <= 480)) return json({ error: 'break must be 15-480 minutes' }, 400);
        await setConf(db, 'breakmin', m);
        return json({ ok: 1 });
      }
      if (b.corner !== undefined) {
        if (!CORNERS.includes(b.corner)) return json({ error: 'bad corner' }, 400);
        await setConf(db, 'corner', b.corner);
        return json({ ok: 1 });
      }
      if (b.opacity !== undefined) {
        const o = Math.round(Number(b.opacity));
        if (!(o >= 10 && o <= 100)) return json({ error: 'opacity must be 10-100' }, 400);
        await setConf(db, 'opacity', o);
        return json({ ok: 1 });
      }

      // subtract (negative minutes) or add (positive) time on one day
      if (b.adjDay !== undefined) {
        const m = Math.round(Number(b.adjMin));
        if (!DAY.test(String(b.adjDay)) || !m || Math.abs(m) > 1440) return json({ error: 'bad adjustment' }, 400);
        const adjApp = b.adjApp ? cleanApp(b.adjApp) : null;            // the program this time belongs to (empty = just the whole day)
        await db.prepare('INSERT INTO screentime_adjust (day, seconds, created, app) VALUES (?, ?, ?, ?)').bind(String(b.adjDay), m * 60, Date.now(), adjApp || null).run();
        return json({ ok: 1 });
      }
      if (b.delAdj !== undefined) {
        const id = parseInt(b.delAdj, 10);
        if (!(id >= 1)) return json({ error: 'bad id' }, 400);
        await db.prepare('DELETE FROM screentime_adjust WHERE id = ?').bind(id).run();
        return json({ ok: 1 });
      }

      const app = cleanApp(b.app);
      if (!app) return json({ error: 'no app' }, 400);
      const st = [db.prepare('INSERT OR IGNORE INTO screentime_apps (app) VALUES (?)').bind(app)];
      if (b.counts !== undefined) st.push(db.prepare('UPDATE screentime_apps SET counts = ? WHERE app = ?').bind(b.counts ? 1 : 0, app));
      if (b.alive !== undefined) st.push(db.prepare('UPDATE screentime_apps SET alive = ? WHERE app = ?').bind(b.alive ? 1 : 0, app));
      if (b.kind !== undefined) st.push(db.prepare('UPDATE screentime_apps SET kind = ? WHERE app = ?').bind(['msg', 'web', 'video', 'social', 'game', 'work', 'claude', 'music', 'sys', 'other'].includes(b.kind) ? b.kind : null, app));
      if (b.cat !== undefined) st.push(db.prepare('UPDATE screentime_apps SET cat = ? WHERE app = ?').bind(['p', 'u', 'o'].includes(b.cat) ? b.cat : null, app));
      await db.batch(st);
      return json({ ok: 1 });
    }

    if (api === 'pcstate') {                                          // the PC screen asks for the numbers (this is also the "someone is looking" signal)
      await ensurePc(db);
      const now = Date.now();
      const r = (await db.prepare('SELECT viewer_at, tele, tele_at, seq, sent_at, ack, ack_at, ack_ms FROM pc_relay WHERE id = 1').first()) || { viewer_at: 0, tele: '', tele_at: 0, seq: 0, sent_at: 0, ack: 0, ack_at: 0, ack_ms: 0 };
      if (now - r.viewer_at > 4000) await db.prepare('UPDATE pc_relay SET viewer_at = ? WHERE id = 1').bind(now).run();   // at most one write every 4 s
      let tele = null;
      try { tele = r.tele ? JSON.parse(r.tele) : null; } catch (e) {}
      return json({ now, tele, teleAge: r.tele_at ? now - r.tele_at : null, seq: r.seq, sentAt: r.sent_at, ack: r.ack, ackAt: r.ack_at, ackMs: r.ack_ms });
    }

    if (api === 'pccmd') {                                            // the PC screen leaves a command for the PC
      await ensurePc(db);
      const c = pcClean(await request.json().catch(() => null));
      if (!c) return json({ error: 'bad command' }, 400);
      const now = Date.now();
      const r = await db.prepare('UPDATE pc_relay SET cmd = ?, seq = seq + 1, sent_at = ?, viewer_at = ? WHERE id = 1 RETURNING seq').bind(JSON.stringify(c), now, now).first();
      return json({ ok: 1, seq: r ? r.seq : 0, now });
    }

    if (api === 'key') {                                              // the phone setup sheet copies this into the Shortcuts "Authorization" header
      if (!env.SCREENTIME_TOKEN) return text('Add the secret SCREENTIME_TOKEN in Cloudflare Pages (Settings -> Variables and Secrets), redeploy, then try again.', 503);
      return text('Bearer ' + env.SCREENTIME_TOKEN);
    }

    if (api === 'script') {
      if (!env.SCREENTIME_TOKEN) return text('Add the secret SCREENTIME_TOKEN in Cloudflare Pages (Settings -> Variables and Secrets), redeploy, then try again.', 503);
      const body = SCRIPT.split('__SERVER__').join(url.origin).split('__TOKEN__').join(env.SCREENTIME_TOKEN).replace(/\n/g, '\r\n');
      return text(body);
    }

    return json({ error: 'unknown' }, 404);
  } catch (e) {
    return json({ error: 'screen time unavailable' }, 500);
  }
}

// ======================================== THE PC PROGRAM (AutoHotkey v1.1) ========================================
// __SERVER__ and __TOKEN__ are filled in when the Screen Time screen's "Download PC script" button is used.
// Keep this text free of backticks and dollar-brace pairs (it sits inside a JS template string).
const SCRIPT = `; Screen Time tracker - AutoHotkey v1.1
; Put this file in the Windows Startup folder (Win+R, type shell:startup) so it starts with the PC.
; It writes NOTHING to your disk. When it starts it reads today's numbers and your settings from the site once,
; then it only sends:
;  - how long the PC has been on today (shown faintly in a screen corner; if the script is opened later than Windows
;    started, it catches up on the time it missed)
;  - every 5 seconds the program in front gets those seconds (program names like chrome.exe only, never titles or keys).
;    The one exception is a yes/no: when a browser window in front is showing YouTube, the seconds go to "youtube.com" instead of
;    "chrome.exe", so watching videos is kept apart from other browsing. The page title is only checked on this PC, never sent.
;  - after a long non-stop stretch (you choose how long on the site) the site sends a break reminder to your phone
; Totals go to the site once a minute. Your settings (overlay, idle time, which programs count ...) are checked on the
; site every 30 seconds, so everything is controlled from the Screen Time screen and nothing here needs editing.
;
; PC REMOTE (Settings -> PC on the site): the bottom half of this file lets your phone watch the PC temperature / CPU usage and change the CPU
; limit, fans and (if the Fisch bot script is running) press its F1 / F2 / F3. It asks the site once every 5 s whether the phone screen is open and
; only while it IS open does it send numbers and listen closely. For the fan / CPU controls run this script as Administrator.

#NoEnv
#SingleInstance Force
#Persistent
#KeyHistory 0
ListLines Off
Process, Priority, , High        ; was Low: a Low script (and every program it starts, like powercfg) gets starved when the PC is limited or busy

; Needed for the PC controls (fans / CPU limit): restart this script as Administrator. Windows asks "Yes?" once each time.
if (!A_IsAdmin) {
    Run, *RunAs "%A_AhkPath%" "%A_ScriptFullPath%"
    ExitApp
}

SERVER := "__SERVER__"
TOKEN := "__TOKEN__"
DEVICE := A_ComputerName
FISCH_MATCH := "Full_black_screen|Full black screen"   ; file name(s) of your Fisch bot script (part of the name is enough); the phone can only press its keys while it runs
idleLimit := 300
ignore := "|lockapp.exe|logonui.exe|"
alive := "|"
showOverlay := 0
corner := "bl"
opacity := 55
deskOnly := 1
deskClear := 1
adjust := 0
breakOn := 1
breakMin := 120
ovShown := 0
ovLast := ""
usage := {}
streak := 0
idleRun := 0
warned := 0
breakPending := 0
rt := 0
rtSent := 0
hrs := {}
grp := {}
synced := 0
confTries := 0
lastTick := A_TickCount
today := A_YYYY . "-" . A_MM . "-" . A_DD

; close any other copy of this tracker that is still running (an old download such as "screentime (1).ahk" would keep counting the browser as chrome.exe)
KillOthers()

; the on-screen counter: plain white numbers, a little see-through, never takes clicks or focus, hidden from Alt-Tab.
; It is shown once the site says so, and (unless you turn that off on the site) only while no program window is open.
Gui, ST:New, -Caption +ToolWindow +E0x20 +E0x80 +HwndovHwnd
Gui, ST:Margin, 0, 0
Gui, ST:Color, FEFEFE
Gui, ST:Font, s10 w600, Segoe UI
Gui, ST:Add, Text, vovTxt cFFFFFF +BackgroundTrans Center w76 h20, 0h 00m
; make the window see-through BEFORE it is ever shown, so a plain box can never appear: only the white numbers are visible
Gui, ST:Show, Hide x0 y0 w76 h20 NoActivate
WinSet, TransColor, FEFEFE 140, ahk_id %ovHwnd%

Menu, Tray, Tip, Screen Time
Menu, Tray, NoStandard
Menu, Tray, Add, Send now, SendNow
Menu, Tray, Add, Test YouTube (5 s), TestYT
Menu, Tray, Add, PC - restore everything, PcSafeMenu
Menu, Tray, Add, Quit, QuitApp
OnExit, ExitSub
PcInit()

SetTimer, Tick, 5000
SetTimer, FlushTimer, 60000
SetTimer, ConfTimer, 30000
SetTimer, FirstConf, -300
SetTimer, DeskTimer, 1000
return

Tick:
Critical
now := A_TickCount
gap := (now - lastTick) / 1000
lastTick := now
d := A_YYYY . "-" . A_MM . "-" . A_DD
if (d != today)
    NewDay(d)
if (gap > 30) {
    if (gap >= 300) {
        streak := 0
        idleRun := 0
        warned := 0
    }
    return
}
rt += gap
hk := d . "|" . (A_Hour + 0)
hrs[hk] := (hrs.HasKey(hk) ? hrs[hk] : 0) + gap
WinGet, exe, ProcessName, A
StringLower, exe, exe
exe := SiteName(exe)
TrackApp(gap, exe)
Streak(gap, exe)
UpdateOverlay()
return

DeskTimer:
if (showOverlay && deskOnly) {
    c := DesktopClear()
    if (c != deskClear) {
        deskClear := c
        ApplyOverlay()
    }
}
return

FlushTimer:
SendNow:
DoFlush()
return

ConfTimer:
GetConf()
return

FirstConf:
if (GetConf()) {
    DoFlush()
} else {
    confTries += 1
    if (confTries < 12)
        SetTimer, FirstConf, -5000
}
return

QuitApp:
; FORCE quit: no waiting for anything (the cursor and the sound are given back first, that is instant).
PcBlackOff()
PcMuteOff()
if (PcMonDimmed()) {
    SetTimer, HardKill, -4000, 100
    PcMonRestore()
}
;  If a limit is on, a hidden command (not waited for) puts the CPU / GPU back first.
if (pcCapOn || pcFans || pcEm || pcGpu || pcFanMan)
    Run, %ComSpec% /c powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100 & powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100 & powercfg /setactive SCHEME_CURRENT,, Hide
Process, Close, % DllCall("GetCurrentProcessId")
ExitApp
return

ExitSub:
; stop every timer first so nothing can interrupt the shutdown, and make sure the script ENDS even if something below hangs
SetTimer, Tick, Off
SetTimer, FlushTimer, Off
SetTimer, ConfTimer, Off
SetTimer, FirstConf, Off
SetTimer, DeskTimer, Off
SetTimer, PcTimer, Off
SetTimer, PcBarHide, Off
SetTimer, HardKill, -6000, 100
PcCleanup()
DoFlush()
ExitApp
return

HardKill:
Process, Close, % DllCall("GetCurrentProcessId")
return

; tray -> "Test YouTube": click the browser window within 5 seconds, then it shows what the script sees there
TestYT:
ToolTip, Click the browser window now - checking in 5 seconds
SetTimer, DoTestYT, -5000
return

DoTestYT:
ToolTip
WinGet, tp, ProcessName, A
StringLower, tp, tp
WinGetTitle, tt, A
tr := SiteName(tp)
MsgBox, 0, Screen Time test, % "program: " . tp . Chr(10) . "title: " . tt . Chr(10) . "counted as: " . tr
return

; ends every other running copy of this tracker (any AutoHotkey process whose command line mentions screentime)
KillOthers() {
    me := DllCall("GetCurrentProcessId")
    try {
        for proc in ComObjGet("winmgmts:").ExecQuery("Select ProcessId, CommandLine from Win32_Process where Name like 'AutoHotkey%'") {
            if (proc.ProcessId = me)
                continue
            if InStr(proc.CommandLine, "screentime")
                Process, Close, % proc.ProcessId
        }
    } catch e {
    }
}

; a browser window showing a well-known site counts as that site (youtube.com, claude.ai ...), every other browser window keeps its program name.
; To add a site: put  TitleWord=name  in the list below (the word as it shows at the end of the browser tab title), separated by |
SiteName(exe) {
    if (exe != "chrome.exe" && exe != "msedge.exe" && exe != "firefox.exe" && exe != "brave.exe" && exe != "opera.exe" && exe != "vivaldi.exe")
        return exe
    WinGetTitle, ttl, A
    sites := "YouTube Studio=youtube studio|YouTube=youtube.com|Claude=claude.ai|ChatGPT=chatgpt.com|Instagram=instagram.com|Facebook=facebook.com|Reddit=reddit.com|TikTok=tiktok.com|Netflix=netflix.com|Twitch=twitch.tv|Discord=discord.com|WhatsApp=whatsapp web|Gmail=gmail.com|Google Docs=google docs|Google Sheets=google sheets|Google Slides=google slides|GitHub=github.com|Spotify=spotify web|LinkedIn=linkedin.com|Pinterest=pinterest.com|Canva=canva.com|Notion=notion.so|Cloudflare=cloudflare.com|Roblox=roblox.com|Wikipedia=wikipedia.org|TradingView=tradingview.com|Forex Factory=forexfactory.com|Maven=maventrading.com|Mark The Trade=markthetrade.com|Stripe=stripe.com|Rekvizitai=rekvizitai.vz.lt|Google Ads=google ads|Google Meet=google meet|Mano dienynas=manodienynas.lt|Manus=manus.im|NotebookLM=notebooklm|Airtable=airtable.com|Make=make.com|Kick=kick.com|Doversus=doversus|Tascentvo=tascentvo|Furlota=furlota.lt|OneDrive=onedrive|PowerPoint=powerpoint web"
    Loop, Parse, sites, |
    {
        p := InStr(A_LoopField, "=")
        if RegExMatch(ttl, "(^|[^A-Za-z0-9 ] )" . SubStr(A_LoopField, 1, p - 1) . "( and [0-9]+ more pages?)?( ?[^A-Za-z0-9 ]|$)")
            return SubStr(A_LoopField, p + 1)
    }
    ; any other site: the tab title usually ends with the site name ("Headline - Delfi", "Query - Google Search"), so that last part is used as the name.
    ; Tabs whose title has no such ending (New Tab, a plain page title) stay under the browser's name.
    tt := RegExReplace(ttl, "( and [0-9]+ more pages?)? - (Google Chrome|Microsoft.*Edge|Mozilla Firefox|Brave|Opera|Vivaldi).*$")
    if RegExMatch(tt, "^.* (-|[|]) ([^-|]{2,25})$", m) {
        s := Trim(StrReplace(m2, A_Tab, ""))
        if (s != "" && !RegExMatch(s, "^[(0-9]"))
            return s
    }
    return exe
}

IsInt(v) {
    return RegExMatch(v, "^-?[0-9]+$")
}

; non-stop use: counts while you are really using the PC; 5 minutes without that is a break and starts over.
; When the streak reaches the limit set on the site, the site is told once (then again after each further limit).
Streak(gap, exe) {
    global streak, idleRun, warned, breakOn, breakMin, breakPending, idleLimit, alive
    act := (A_TimeIdlePhysical <= idleLimit * 1000) || (exe != "" && InStr(alive, "|" . exe . "|"))
    if (act) {
        streak += gap
        idleRun := 0
        if (breakOn && streak >= (warned + 1) * breakMin * 60) {
            warned += 1
            breakPending := Round(streak / 60)
            DoFlush()
        }
    } else {
        idleRun += gap
        if (idleRun >= 300) {
            streak := 0
            warned := 0
        }
    }
}

; every 5 seconds the seconds go to the program in front, or to "(idle)" when nobody has used the PC for longer than the idle limit
TrackApp(gap, exe) {
    global ignore, alive, idleLimit
    if (A_TimeIdlePhysical > idleLimit * 1000 && !InStr(alive, "|" . exe . "|")) {
        Bump("(idle)", gap)
        return
    }
    if (exe = "")
        return
    if InStr(ignore, "|" . exe . "|")
        return
    Bump(exe, gap)
}

Bump(name, gap) {
    global usage, grp
    key := A_YYYY . "-" . A_MM . "-" . A_DD . "|" . name
    usage[key] := (usage.HasKey(key) ? usage[key] : 0) + gap
    ; per hour and per program, so the site can colour every hour by productive / unproductive / other
    if (SubStr(name, 1, 1) != "(") {
        gk := A_YYYY . "-" . A_MM . "-" . A_DD . "|" . (A_Hour + 0) . "|" . name
        grp[gk] := (grp.HasKey(gk) ? grp[gk] : 0) + gap
    }
}

; the PC stayed on past midnight: a new day starts at zero
NewDay(d) {
    global today, rt, rtSent, adjust
    DoFlush()
    today := d
    rt := 0
    rtSent := 0
    adjust := 0
}

; seconds since this Windows session started (log-in time; falls back to Windows' own uptime)
SessionSecs() {
    secs := A_TickCount / 1000
    best := 0
    try {
        for proc in ComObjGet("winmgmts:").ExecQuery("Select CreationDate from Win32_Process where Name='explorer.exe'") {
            cd := SubStr(proc.CreationDate, 1, 14)
            d := A_Now
            EnvSub, d, %cd%, Seconds
            if (d > best)
                best := d
        }
    } catch e {
    }
    if (best > 0)
        secs := best
    return secs
}

UpdateOverlay() {
    global rt, adjust, ovLast
    total := rt + adjust
    if (total < 0)
        total := 0
    s := Floor(total)
    m := Mod(s // 60, 60)
    txt := (s // 3600) . "h " . SubStr("00" . m, -1) . "m"
    if (txt != ovLast) {
        GuiControl, ST:, ovTxt, %txt%
        ovLast := txt
    }
}

; true when no program window is showing (everything closed or minimised): only the desktop and taskbar are left
DesktopClear() {
    global ovHwnd
    SysGet, pm, Monitor
    WinGet, ids, List
    Loop, %ids% {
        id := ids%A_Index%
        if (id = ovHwnd)
            continue
        WinGet, mm, MinMax, ahk_id %id%
        if (mm = -1)
            continue
        WinGet, st, Style, ahk_id %id%
        if !(st & 0x10000000)
            continue
        WinGet, ex, ExStyle, ahk_id %id%
        if (ex & 0x80 || ex & 0x20 || ex & 0x08000000)
            continue
        WinGetClass, cls, ahk_id %id%
        if (cls = "Progman" || cls = "WorkerW" || cls = "Shell_TrayWnd" || cls = "Shell_SecondaryTrayWnd")
            continue
        WinGetPos, wx, wy, w, h, ahk_id %id%
        if (w < 40 || h < 40)
            continue
        ; only windows on the screen where the counter sits matter (the main monitor); other monitors are ignored
        cx := wx + w // 2
        cy := wy + h // 2
        if (cx < pmL || cx >= pmR || cy < pmT || cy >= pmB)
            continue
        cloaked := 0
        DllCall("dwmapi\\DwmGetWindowAttribute", "Ptr", id, "UInt", 14, "UInt*", cloaked, "UInt", 4)
        if (cloaked)
            continue
        return 0
    }
    return 1
}

ApplyOverlay() {
    global showOverlay, corner, opacity, ovHwnd, ovShown, deskOnly, deskClear
    if (!showOverlay || (deskOnly && !deskClear)) {
        if (ovShown)
            Gui, ST:Hide
        ovShown := 0
        return
    }
    SysGet, wa, MonitorWorkArea
    w := 76
    h := 20
    x := (corner = "bl" || corner = "tl") ? waLeft + 8 : waRight - w - 8
    y := (corner = "bl" || corner = "br") ? waBottom - h - 6 : waTop + 6
    a := Round(opacity * 2.55)
    Gui, ST:Show, x%x% y%y% w%w% h%h% NoActivate
    WinSet, TransColor, FEFEFE %a%, ahk_id %ovHwnd%
    ovShown := 1
}

DoFlush() {
    global usage, rt, rtSent, today, DEVICE, breakPending, synced, hrs, grp
    Critical
    body := ""
    sent := {}
    hsent := {}
    gsent := {}
    for gkey, gsecs in grp {
        gw := Floor(gsecs)
        if (gw < 1)
            continue
        gp := StrSplit(gkey, "|")
        body .= "G" . Chr(9) . gp[1] . Chr(9) . gp[2] . Chr(9) . gp[3] . Chr(9) . gw . Chr(10)
        gsent[gkey] := gw
    }
    if (synced) {
        for hkey, hsecs in hrs {
            hw := Floor(hsecs)
            if (hw < 1)
                continue
            hp := StrSplit(hkey, "|")
            body .= "H" . Chr(9) . hp[1] . Chr(9) . hp[2] . Chr(9) . hw . Chr(10)
            hsent[hkey] := hw
        }
    }
    rtWhole := 0
    if (synced)
        rtWhole := Floor(rt - rtSent)
    if (rtWhole >= 1)
        body .= "R" . Chr(9) . today . Chr(9) . rtWhole . Chr(10)
    if (breakPending > 0)
        body .= "B" . Chr(9) . breakPending . Chr(10)
    for key, secs in usage {
        whole := Floor(secs)
        if (whole < 1)
            continue
        parts := StrSplit(key, "|")
        body .= parts[1] . Chr(9) . parts[2] . Chr(9) . whole . Chr(10)
        sent[key] := whole
    }
    if (body = "")
        return
    r := Http("POST", "/screentime?api=push&device=" . DEVICE, body)
    if (r != "ok")
        return
    if (rtWhole >= 1)
        rtSent += rtWhole
    for hkey, hw in hsent
        hrs[hkey] := hrs[hkey] - hw
    for gkey, gw in gsent {
        grp[gkey] := grp[gkey] - gw
        if (grp[gkey] < 1)
            grp.Remove(gkey)
    }
    breakPending := 0
    nowDay := A_YYYY . "-" . A_MM . "-" . A_DD
    for key, whole in sent {
        usage[key] := usage[key] - whole
        if (usage[key] < 1 && SubStr(key, 1, 10) != nowDay)
            usage.Remove(key)
    }
}

; reads your settings and today's numbers from the site. The first successful read also does the catch-up for the counter.
GetConf() {
    global idleLimit, ignore, alive, showOverlay, corner, opacity, adjust, rt, rtSent, synced, today, DEVICE, breakOn, breakMin, deskOnly, hrs
    Critical
    r := Http("GET", "/screentime?api=conf&day=" . today . "&device=" . DEVICE)
    if (r = "")
        return 0
    newIgnore := "|lockapp.exe|logonui.exe|"
    newAlive := "|"
    serverRt := 0
    ago := -1
    for i, line in StrSplit(r, Chr(10), Chr(13)) {
        p := InStr(line, "=")
        if (p < 2)
            continue
        k := SubStr(line, 1, p - 1)
        v := SubStr(line, p + 1)
        if (k = "ignore") {
            newIgnore .= v . "|"
        } else if (k = "alive") {
            newAlive .= v . "|"
        } else if (IsInt(v)) {
            n := v + 0
            if (k = "idle" && n >= 30 && n <= 14400)
                idleLimit := n
            else if (k = "overlay")
                showOverlay := (n ? 1 : 0)
            else if (k = "opacity" && n >= 10 && n <= 100)
                opacity := n
            else if (k = "desk")
                deskOnly := (n ? 1 : 0)
            else if (k = "breakon")
                breakOn := (n ? 1 : 0)
            else if (k = "breakmin" && n >= 15 && n <= 480)
                breakMin := n
            else if (k = "adjust")
                adjust := n
            else if (k = "runtime")
                serverRt := n
            else if (k = "lastseenago")
                ago := n
        } else if (k = "corner" && (v = "bl" || v = "br" || v = "tl" || v = "tr")) {
            corner := v
        }
    }
    ignore := newIgnore
    alive := newAlive
    if (!synced) {
        ; today so far = what the site already has + the time since the site last heard from this PC.
        ; If the site last heard from it before this Windows session began, it is the whole session so far instead.
        sinceMid := A_Hour * 3600 + A_Min * 60 + A_Sec
        sessSecs := SessionSecs()
        cover := (sessSecs < sinceMid) ? sessSecs : sinceMid
        add := cover
        if (ago >= 0 && ago <= sessSecs && ago < add)
            add := ago
        rt := serverRt + add
        rtSent := serverRt
        ; spread the caught-up time backwards over the hours it belongs to
        left := add
        hh := A_Hour + 0
        avail := A_Min * 60 + A_Sec
        while (left > 0 && hh >= 0) {
            take := (left < avail) ? left : avail
            hk := today . "|" . hh
            hrs[hk] := (hrs.HasKey(hk) ? hrs[hk] : 0) + take
            left -= take
            hh -= 1
            avail := 3600
        }
        synced := 1
    }
    ApplyOverlay()
    UpdateOverlay()
    return 1
}

Http(method, path, body := "") {
    global SERVER, TOKEN, pcPause
    if (pcPause)                                  ; a reset to normal is running: send nothing
        return ""
    try {
        req := ComObjCreate("WinHttp.WinHttpRequest.5.1")
        req.SetTimeouts(2000, 2000, 3000, 3000)
        req.Open(method, SERVER . path, false)
        req.SetRequestHeader("Authorization", "Bearer " . TOKEN)
        req.SetRequestHeader("Content-Type", "text/plain")
        req.Send(body)
        if (req.Status = 200)
            return req.ResponseText
    } catch e {
    }
    return ""
}
; ============================================================================================================
;  PC REMOTE  -  controlled from the "PC" screen under Settings on the site
; ------------------------------------------------------------------------------------------------------------
;  Screen closed: the PC only asks the site "is the phone screen open?" once every 5 seconds (one tiny request).
;  Screen open:   it asks for your actions every 0.25 s and sends the temperature + CPU usage once a second.
;  What it can do: CPU limit (max processor state), fans off / normal, EMERGENCY (CPU 1%, GPU clocks lowest, fans off),
;  SAFE (everything back to normal), and - if the Fisch bot script is running - press F1 / F2 / F3 for it.
;  After every action a bar appears at the bottom of the screen: "Data sent - received in N ms" and what the PC does.
;  Fan / CPU / GPU control needs this script to run as Administrator. Temperature, CPU usage and the Fisch keys do not.
;  The tray menu has "PC - restore everything" in case the phone is not at hand. Quitting the script restores everything too.
; ============================================================================================================

PcInit() {
    global pcAdmin, pcOk, hAcpi, pcOrigMode, pcViewer, pcPeriod, pcSeqInit, pcSeq, pcAckSeq, pcAckMs, pcTeleAt
    global pcCapOn, pcCap, pcFans, pcThresh, pcEm, pcGpu, pcBusy, pcReq, pcWmiT, pcWmiAt, pcBarHwnd, PcBarTxt
    global pcMons, pcMonOrig, pcMonJson, pcMonScanAt, pcSafeDone, pcSafeSeq, pcMonGen, pcMonBusy, pcMonFail, pcMonCov, pcMonCtOrig, pcCurHid
    pcMons := []
    pcMonOrig := {}
    pcMonFail := {}
    pcMonCov := {}
    pcCurHid := 0
    pcMonCtOrig := {}
    pcMonGen := 0
    pcMonBusy := 0
    pcMonJson := "[]"
    pcMonScanAt := 0
    pcSafeDone := 0
    pcSafeSeq := 0
    pcAdmin := A_IsAdmin ? 1 : 0
    hAcpi := 0
    pcOk := 0
    pcOrigMode := 0
    pcViewer := 0
    pcPeriod := 1000
    pcSeqInit := 0
    pcSeq := 0
    pcAckSeq := 0
    pcAckMs := 0
    pcTeleAt := 0
    pcCapOn := 0
    pcCap := 100
    pcFans := 0
    pcThresh := 70
    pcEm := 0
    pcGpu := 0
    pcBusy := 0
    pcReq := ""
    pcWmiT := -1
    pcWmiAt := 0
    if (PcAcpiOpen()) {
        pcOk := 1
        pcOrigMode := PcGetMode()
    }
    bw := Min(1000, A_ScreenWidth - 80)
    tw := bw - 28
    Gui, PB:New, -Caption +ToolWindow +AlwaysOnTop +E0x20 +E0x08000000 +HwndpcBarHwnd
    Gui, PB:Margin, 14, 8
    Gui, PB:Color, 1B1B1F
    Gui, PB:Font, s11 w600 cFFFFFF, Segoe UI
    Gui, PB:Add, Text, vPcBarTxt w%tw% h44, .
    SetTimer, PcTimer, 1000
    SetTimer, PcMonTimer, 5000
    SetTimer, PcMonBootL, -5000                   ; a screen left dark by an earlier crash gets its brightness back
}

PcCleanup() {
    global pcCapOn, pcFans, pcEm, pcGpu, hAcpi, pcFanMan, pcBlack, pcMuted, pcBotStopped
    pcBotStopped := 0                             ; this script is closing: the Fisch bot is not started on the way out
    PcBlackOff()
    PcMuteOff()
    PcMonRestore()
    PcCursorShow()
    if (pcCapOn || pcFans || pcEm || pcGpu || pcFanMan)
        PcSafe()
    if (hAcpi)
        DllCall("CloseHandle", "Ptr", hAcpi)
    hAcpi := 0
}

; one round trip: send what is new (numbers, confirmation), get back whether the phone screen is open + the newest command.
; returns 0 = no answer, 1 = fine, 2 = a command was just carried out (the caller syncs again at once to confirm it)
PcSync() {
    global pcViewer, pcSeqInit, pcSeq, pcAckSeq, pcAckMs, pcTeleAt
    body := ""
    if (pcViewer && (pcAckSeq || A_TickCount - pcTeleAt >= 200)) {
        body .= "tele=" . PcTele() . Chr(10)
        pcTeleAt := A_TickCount
    }
    sentAck := pcAckSeq
    sentMs := pcAckMs
    if (sentAck) {
        body .= "ack=" . sentAck . Chr(10) . "ackms=" . sentMs . Chr(10)
    }
    t0 := A_TickCount
    r := PcHttp(body)
    rtt := A_TickCount - t0
    if (r = "")
        return 0
    if (sentAck && pcAckSeq = sentAck)
        pcAckSeq := 0
    viewer := 0
    seq := 0
    sent := 0
    srvNow := 0
    cmd := ""
    for i, line in StrSplit(r, Chr(10), Chr(13)) {
        p := InStr(line, "=")
        if (p < 2)
            continue
        k := SubStr(line, 1, p - 1)
        v := SubStr(line, p + 1)
        if (k = "viewer")
            viewer := v + 0
        else if (k = "seq")
            seq := v + 0
        else if (k = "sent")
            sent := v + 0
        else if (k = "now")
            srvNow := v + 0
        else if (k = "cmd")
            cmd := v
    }
    pcViewer := viewer
    if (!pcSeqInit || seq < pcSeq) {          ; first answer after the script started: whatever is waiting is old, do not replay it
        pcSeq := seq
        pcSeqInit := 1
        return 1
    }
    if (seq > pcSeq) {
        pcSeq := seq
        recv := (srvNow - sent) + rtt // 2    ; how long the data took from the moment the site had it until it reached this PC
        if (recv < 0)
            recv := 0
        if (recv > 90000 && !InStr(cmd, "a:safe")) {
            ; SAFETY: a command that waited more than 90 seconds (the PC was asleep or offline) is NOT run any more, it could surprise you. SAFE always runs.
            pcAckSeq := seq
            pcAckMs := recv
            PcShow("Old command ignored", "It was sent " . (recv // 1000) . " seconds ago, so it was NOT run", "7A4B00")
            return 2
        }
        PcApply(cmd, recv)
        pcAckSeq := seq
        pcAckMs := recv
        return 2
    }
    return 1
}

PcTick() {
    global pcBusy, pcViewer, pcPeriod, pcCapOn, pcFans, pcGpu, pcEm, pcLimSince, pcFanMan, pcBlack, pcMuted, pcMonScanAt
    if (pcBusy)
        return
    pcBusy := 1
    ; SAFETY: nothing stays limited longer than 5 minutes (CPU limit, fans off, GPU lock or EMERGENCY) - it goes back to normal by itself
    if (pcCapOn || pcFans || pcGpu || pcEm || pcFanMan || pcBlack || pcMuted || PcMonDimmed()) {
        if (!pcLimSince)
            pcLimSince := A_TickCount
        else if (A_TickCount - pcLimSince >= 300000) {
            PcShow("5 minute limit reached", "SAFE:  putting everything back automatically ...", "14532D")
            PcSafeTwice()
            pcLimSince := 0
        }
    } else
        pcLimSince := 0
    res := PcSync()
    if (res = 2)
        PcSync()
    pcBusy := 0
    if (pcViewer && !pcMonScanAt)
        SetTimer, PcMonTimer, -100
    want := pcViewer ? 250 : 5000
    if (want != pcPeriod) {
        pcPeriod := want
        SetTimer, PcTimer, %want%
    }
}

PcHttp(body) {
    global SERVER, TOKEN, DEVICE, pcReq, pcPause
    if (pcPause)
        return ""
    try {
        if (!IsObject(pcReq))
            pcReq := ComObjCreate("WinHttp.WinHttpRequest.5.1")
        pcReq.SetTimeouts(3000, 3000, 5000, 5000)
        pcReq.Open("POST", SERVER . "/screentime?api=pcsync&device=" . DEVICE, false)
        pcReq.SetRequestHeader("Authorization", "Bearer " . TOKEN)
        pcReq.SetRequestHeader("Content-Type", "text/plain")
        pcReq.Send(body)
        if (pcReq.Status = 200)
            return pcReq.ResponseText
    } catch e {
        pcReq := ""
    }
    return ""
}

PcTele() {
    global pcCapOn, pcCap, pcFans, pcEm, pcAdmin, pcOk, pcGpu, pcThresh, pcSeq, pcFanMan, pcFanSpd, pcBlack, pcMuted, pcSafeDone, pcMonJson
    t := PcGetTemp()
    u := PcCpuLoad()
    fh := FischFind()
    bl := 0
    if (fh)
        bl := FischBlack(fh)
    fi := fh ? 1 : 0
    VarSetCapacity(ms, 64, 0)
    NumPut(64, ms, 0, "UInt")
    DllCall("GlobalMemoryStatusEx", "Ptr", &ms)
    ramP := NumGet(ms, 4, "UInt")
    ramT := Round(NumGet(ms, 8, "UInt64") / 1073741824, 1)
    ramU := Round((NumGet(ms, 8, "UInt64") - NumGet(ms, 16, "UInt64")) / 1073741824, 1)
    return "{""t"":" . t . ",""u"":" . u . ",""r"":" . ramP . ",""ru"":" . ramU . ",""rt"":" . ramT . ",""co"":" . pcCapOn . ",""c"":" . pcCap . ",""fc"":" . PcFanRpm(0x00110013) . ",""fg"":" . PcFanRpm(0x00110014) . ",""f"":" . pcFans . ",""fm"":" . (pcFanMan + 0) . ",""fs"":" . (pcFanSpd + 0) . ",""th"":" . pcThresh . ",""em"":" . pcEm . ",""gp"":" . pcGpu . ",""ad"":" . pcAdmin . ",""ok"":" . pcOk . ",""fi"":" . fi . ",""bk"":" . bl . ",""bl"":" . (pcBlack + 0) . ",""mu"":" . (pcMuted + 0) . ",""lm"":" . PcLimLeft() . ",""sd"":" . (pcSafeDone + 0) . ",""mo"":" . ((pcMonJson != "") ? pcMonJson : "[]") . ",""sq"":" . pcSeq . "}"
}

; carries out one command from the phone and shows the bar at the bottom of the screen
PcApply(cmd, recv) {
    global pcCapOn, pcCap, pcFans, pcThresh, pcEm, pcFanMan, pcFanSpd, pcBlack, pcSeq, pcSafeSeq, pcMonScanAt, pcMons, pcEmCt, pcMonBusy
    o := {}
    for i, part in StrSplit(cmd, ";") {
        p := InStr(part, ":")
        if (p > 1)
            o[SubStr(part, 1, p - 1)] := SubStr(part, p + 1)
    }
    head := "Data sent  -  received in " . recv . " ms"
    act := o.a
    if (act = "emergency") {
        ec := o.e + 0
        if (ec < 1 || ec > 100)
            ec := 100
        ecc := o.ec + 0
        pcEmCt := (o.ec != "" && ecc >= 0 && ecc <= 100) ? ecc : -1      ; contrast of every external monitor (SAFE puts it back)
        waiting := PcEmergency(ec, (o.eg = "1") ? 1 : 0, (o.ef = "0") ? 0 : 1, 0, (o.ek = "0") ? 0 : 1)
        if (!waiting && pcEmCt >= 0)
            PcEmContrast(pcEmCt)
        if (o.es != "0")
            PcMuteOn()                            ; 5) everything else: sound to 0
        else
            PcMuteOff()                           ; "do not touch the sound": a mute left over from an earlier EMERGENCY is given back, the sound stays as it is
        if (!waiting && o.ef != "0")
            PcEmFanStart()                        ; 6) the whole procedure is done: for 10 s the fan settings are sent again every second
        PcShow(head, "EMERGENCY:  " . (o.ek = "0" ? "" : "black screen  /  ") . (o.es = "0" ? "" : "sound 0  /  ") . (o.ef = "0" ? "" : "fan speed 0  /  ") . (ec < 100 ? "CPU " . ec . "%  /  " : "") . (o.eg = "1" ? "GPU lowest" : ""), "8B1A1A")
        return
    }
    if (act = "safe") {
        ; the phone shows "normal" at once; the reset itself runs TWICE in its own thread, in this order: fans, black screen, CPU + GPU, brightness, everything else
        PcFlagsNormal()
        PcShow(head, "SAFE:  resetting now (it runs twice, to be sure) ...", "14532D")
        pcSafeSeq := pcSeq
        SetTimer, PcDoSafe, -50, 5
        return
    }
    if (act = "scan") {                           ; the phone asked to look for the screens again: look now and say what was found
        pcMonScanAt := 0
        PcMonScan()
        SysGet, mcAll, MonitorCount
        SysGet, mcDesk, 80
        info := ""
        if (IsObject(pcMons)) {
            for idx, mo in pcMons {
                kd := (mo.k = "l") ? "laptop screen" : ((mo.k = "x") ? "external, brightness " . mo.b . "%" : "no brightness control")
                info .= "   [screen " . mo.i . ": " . kd . ", " . mo.w . "x" . mo.h . "]"
            }
        }
        tl := PcTele()
        rep := PcHttp("tele=" . tl . Chr(10))              ; send the new list to the site right now and see what the site did with it
        nScr := IsObject(pcMons) ? pcMons.MaxIndex() : 0
        if (rep = "")
            rpt := "Reported back: NO - the site did not answer, the list was NOT sent"
        else if (!InStr(rep, "tele="))
            rpt := "Reported back: unknown - the site file is old, upload the new screentime.js"
        else if (InStr(rep, "tele=ok"))
            rpt := "Reported back: YES - the site STORED the list (" . nScr . " screens)" . (InStr(rep, "viewer=1") ? ", phone page is open" : ", but the phone page does not look open")
        else {
            Clipboard := tl
            rpt := "Reported back: the site REJECTED the data (" . (InStr(rep, "tele=long") ? "too long" : "not valid") . ") - it is in your clipboard, paste it to Claude"
        }
        PcShow(head . "   |   " . rpt, "Windows reports " . mcAll . " screen(s) (" . mcDesk . " on the desktop)" . info . (pcMonBusy ? "   (a brightness change was still running)" : ""), "1F3A5F")
        return
    }
    todo := ""
    if (pcEm) {                                   ; you took control by hand after an emergency: the emergency is over
        PcGpuLock(0)
        pcEm := 0
        todo .= "emergency cleared   "
    }
    co := o.co + 0
    c := o.c + 0
    if (c < 1 || c > 100)
        c := 100
    if (co) {
        if (!pcCapOn || c != pcCap) {
            PcSetCpuMax(c)
            todo .= "CPU limit " . c . "%   "
        }
        pcCapOn := 1
    } else if (pcCapOn) {
        PcSetCpuMax(100)
        pcCapOn := 0
        todo .= "CPU limit OFF   "
    }
    pcCap := c
    th := o.t + 0
    if (th < 65 || th > 85)
        th := 70
    fm := o.fm + 0
    if (fm) {                                     ; manual fan speed (wins over "fans off")
        fs := o.fs + 0
        if (fs < 0 || fs > 100)
            fs := 50
        if (!pcFanMan || fs != pcFanSpd) {
            PcFanSpeed(fs)
            todo .= "fan speed " . fs . "%   "
        }
        pcFanMan := 1
        pcFanSpd := fs
        pcFans := 0
    } else if (pcFanMan) {
        PcFansRestore()
        pcFanMan := 0
        todo .= "fan speed back to normal   "
    }
    if (fm) {
    } else if (o.f + 0) {
        if (!pcFans || th != pcThresh) {
            PcFansOff(th)
            todo .= "fans OFF (until " . th . " C)   "
        }
        pcFans := 1
    } else if (pcFans) {
        PcFansRestore()
        pcFans := 0
        todo .= "fans ON   "
    }
    pcThresh := th
    bm := o.bm + 0                                ; black mode from the phone: 1 = on, 0 = off, -1 / empty = leave it
    if (o.bm != "" && bm >= 0) {
        if (bm && !pcBlack) {
            PcBlackOn()
            todo .= "black screen ON   "
        } else if (!bm && pcBlack) {
            PcBlackOff()
            todo .= "black screen OFF   "
        }
    }
    if (o.bm != "" && bm = 0) {                  ; "All normal": every darkened screen and every single-screen cover goes back to normal (also when the whole-PC black mode was already off)
        PcMonRestore()
        todo .= "all screens back to normal   "
    }
    if (o.mb != "") {                             ; brightness of single screens: "1=30,2=0"
        for ix, pair in StrSplit(o.mb, ",") {
            qq := InStr(pair, "=")
            if (qq > 1) {
                mi := SubStr(pair, 1, qq - 1) + 0
                mv := SubStr(pair, qq + 1) + 0
                if (PcMonSet(mi, mv))
                    todo .= "screen " . mi . " brightness " . mv . "%   "
                else
                    todo .= "screen " . mi . ": brightness not available   "
            }
        }
    }
    if (o.mc != "") {                             ; contrast of single screens: "2=40"
        for ix, pair in StrSplit(o.mc, ",") {
            qq := InStr(pair, "=")
            if (qq > 1) {
                mi := SubStr(pair, 1, qq - 1) + 0
                mv := SubStr(pair, qq + 1) + 0
                if (PcMonSetCt(mi, mv))
                    todo .= "screen " . mi . " contrast " . mv . "%   "
                else
                    todo .= "screen " . mi . ": contrast not available   "
            }
        }
    }
    fh := FischFind()
    bk := o.b + 0
    if (o.b != "" && bk >= 0) {
        if (fh) {
            if (FischBlack(fh) != bk) {
                FischPress("F3")
                todo .= "black screen " . (bk ? "ON" : "OFF") . " (F3)   "
            }
        } else {
            todo .= "black screen: Fisch script not running   "
        }
    }
    if (o.k != "") {
        if (fh) {
            for i, key in StrSplit(o.k, ",") {
                if (key = "F1" || key = "F2" || key = "F3") {
                    FischPress(key)
                    todo .= "press " . key . "   "
                    Sleep, 30
                }
            }
        } else {
            todo .= "keys: Fisch script not running   "
        }
    }
    if (todo = "")
        todo := "(nothing to change)"
    PcShow(head, todo, "1B1B1F")
}

PcEmergency(ec := 100, eg := 0, ef := 1, es := 1, ek := 1) {
    global pcCapOn, pcCap, pcFans, pcThresh, pcEm, pcFanMan, pcFanSpd, pcMons, pcEmAt, pcEmEk, pcEmEc, pcEmEg, pcEmEf, pcBotStopped
    ; with an extra monitor plugged in, the graphics card (not the CPU) is the main heat source and the ASUS fan control reacts to it - so the GPU lock is then always part of Emergency
    if (IsObject(pcMons)) {
        for idx, mo in pcMons {
            if (mo.k = "x")
                eg := 1
        }
    }
    ; the Fisch bot is running: it must NOT lose its fish. Anything that can make the game stutter (the ASUS mode switch, brightness / contrast changes, the cover, the CPU and GPU limits)
    ; waits until the catch is over. Right now only F10 is pressed (the bot pauses itself right after the catch) - no F3 - and the sound is muted by the caller.
    ; As soon as the bot says "paused" (checked every 0.2 s in the background) everything goes on, in this order: fans, cover, CPU, GPU, brightness, contrast.
    ; pcBotStopped remembers that EMERGENCY paused the bot, so SAFE starts it again.
    fh := FischFind()
    if (fh) {
        st := FischState(fh)                      ; 2 = the bot is running, 1 = already paused, 0 = cannot tell (older bot file)
        if (st != 1) {
            FischPress("F10")
            if (st = 2)
                pcBotStopped := 1
            pcEmAt := A_TickCount
            pcEmEk := ek
            pcEmEc := ec
            pcEmEg := eg
            pcEmEf := ef
            pcEm := 1
            SetTimer, PcEmFan, Off
            SetTimer, PcEmWait, 200
            return 1                              ; the rest follows in the background
        }
    }
    SetTimer, PcEmFan, Off
    Process, Priority, , Realtime
    if (ef) {                                     ; 1) fan speed 0 (the fans still start by themselves when it gets hot)
        PcSetMode(2)                              ; ASUS "Silent" mode first: the firmware itself then runs cooler and quieter and keeps lower power limits, so the fans have less reason to wake up
        PcFanSpeed(0)
        pcFanMan := 1
        pcFanSpd := 0
        pcFans := 0
    }
    if (ek)
        PcBlackOn()                               ; 2) black over every screen + cursor hidden, instantly
    if (ec < 100) {                               ; 3) optional: CPU limit
        PcSetCpuMax(ec)
        pcCapOn := 1
        pcCap := ec
    }
    if (eg)
        PcGpuLock(1)
    pcEm := 1
    Process, Priority, , High
    if (ek)
        PcMonDimAll()                             ; 4) every screen to its lowest brightness (a dark screen already looks switched off)
    return 0
}

; contrast of every external monitor (DDC) while EMERGENCY is on
PcEmContrast(v) {
    global pcMons
    ctl := []
    if (IsObject(pcMons)) {
        for idx, mo in pcMons {
            if (mo.k = "x")
                ctl.Push(mo.i)
        }
    }
    for idx, mi in ctl
        PcMonSetCt(mi, v)
}

; EMERGENCY fans: once everything else is done, the fan settings are sent AGAIN once a second for 10 seconds (the laptop's fan controller likes to take them back).
; "fans off" and "fan speed 0" are the same fan curve in the ASUS interface, so this sends the lowest one (speed 0) together with the Silent mode.
PcEmFanStart() {
    global pcEmFanN
    pcEmFanN := 0
    SetTimer, PcEmFan, 1000, 3
}
PcEmFanTick() {
    global pcEm, pcFanMan, pcEmFanN
    Critical                                      ; a tick is short and must never be cut in half by SAFE
    if (!pcEm || !pcFanMan || pcEmFanN >= 10) {   ; SAFE, or you took the fans over by hand: stop
        SetTimer, PcEmFan, Off
        return
    }
    pcEmFanN += 1
    if (PcGetMode() != 2)
        PcSetMode(2)
    PcFanSpeed(0)
    if (pcEmFanN >= 10)
        SetTimer, PcEmFan, Off
}

; runs in the background after EMERGENCY while the Fisch bot finishes its catch: when the bot has paused (or after 2 minutes) the cover, the CPU limit and the GPU lock go on
PcEmWaitTick() {
    global pcEmAt, pcEmEk, pcEmEc, pcEmEg, pcEmEf, pcEmCt, pcCapOn, pcCap, pcEm, pcFanMan, pcFanSpd, pcFans
    if (!pcEm) {
        SetTimer, PcEmWait, Off
        return
    }
    fh := FischFind()
    if (fh && A_TickCount - pcEmAt < 125000) {     ; the bot gives up waiting for a bite after 2 minutes, so this waits a little longer than that
        if (FischState(fh) != 1)
            return                                 ; still catching (or no answer yet): keep waiting
    }
    SetTimer, PcEmWait, Off
    Process, Priority, , Realtime
    if (pcEmEf) {                                  ; 1) fans
        PcSetMode(2)
        PcFanSpeed(0)
        pcFanMan := 1
        pcFanSpd := 0
        pcFans := 0
    }
    if (pcEmEk)
        PcBlackOn()                                ; 2) cover + cursor
    if (pcEmEc < 100) {                            ; 3) CPU limit
        PcSetCpuMax(pcEmEc)
        pcCapOn := 1
        pcCap := pcEmEc
    }
    if (pcEmEg)
        PcGpuLock(1)
    Process, Priority, , High
    if (pcEmEk)
        PcMonDimAll()                              ; 4) brightness
    if (pcEmCt >= 0)
        PcEmContrast(pcEmCt)                       ; 5) contrast of the external monitors
    if (pcEmEf)
        PcEmFanStart()                             ; everything is on now: 10 s of fan pings
}

; ---------- black overlay on every screen + hidden mouse cursor (same as BLACK_F2.ahk) ----------
PcBlackOn() {
    global pcBlack
    if (pcBlack)
        return
    DllCall("SetProcessDPIAware")
    SysGet, vx, 76
    SysGet, vy, 77
    SysGet, vw, 78
    SysGet, vh, 79
    Gui, EB:Destroy
    Gui, EB:+AlwaysOnTop -Caption +ToolWindow +E0x20 +E0x08000000
    Gui, EB:Color, 000000
    Gui, EB:Show, x%vx% y%vy% w%vw% h%vh% NoActivate
    PcCursorHide()
    pcBlack := 1
}
; the mouse cursor: hidden (system cursors replaced by empty ones) or back to normal
PcCursorHide() {
    global pcCurHid
    if (pcCurHid)
        return
    VarSetCapacity(andMask, 128, 0xFF)
    VarSetCapacity(xorMask, 128, 0)
    for i, id in [32512, 32513, 32514, 32515, 32516, 32640, 32641, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651] {
        hc := DllCall("CreateCursor", "Ptr", 0, "Int", 0, "Int", 0, "Int", 32, "Int", 32, "Ptr", &andMask, "Ptr", &xorMask, "Ptr")
        DllCall("SetSystemCursor", "Ptr", hc, "UInt", id)
    }
    pcCurHid := 1
}
PcCursorShow() {
    global pcCurHid
    if (!pcCurHid)
        return
    DllCall("SystemParametersInfo", "UInt", 0x57, "UInt", 0, "Ptr", 0, "UInt", 0)     ; the normal cursors come back
    pcCurHid := 0
}
; while a single screen is covered black the mouse is hidden whenever it is on that screen (and shown on the others)
PcCovTick() {
    global pcMonCov, pcBlack
    if (pcBlack)
        return
    any := 0
    inCov := 0
    CoordMode, Mouse, Screen
    MouseGetPos, mx, my
    if (IsObject(pcMonCov)) {
        for key, v in pcMonCov {
            if (v) {
                any := 1
                mi := SubStr(key, 2) + 0
                SysGet, cm, Monitor, %mi%
                if (mx >= cmLeft && mx < cmRight && my >= cmTop && my < cmBottom)
                    inCov := 1
            }
        }
    }
    if (inCov)
        PcCursorHide()
    else
        PcCursorShow()
    if (!any)
        SetTimer, PcCovTimer, Off
}
PcBlackOff() {
    global pcBlack
    if (!pcBlack)
        return
    Gui, EB:Destroy
    PcCursorShow()
    pcBlack := 0
}

; ============================================================================================================
;  SCREENS: the list of monitors and the brightness of each one (the phone can set every monitor on its own)
;   "l" = the laptop's own screen (Windows brightness)       "x" = an external monitor (DDC/CI: must be switched ON in the
;   monitor's own menu)       "-" = this screen can not be dimmed from here (it can still be covered black)
;   The normal brightness of a screen is remembered the moment it is made darker. It is also written to a tiny file in
;   %AppData% (only while a screen is dark), so even if this script is closed or crashes, the next start puts it back.
; ============================================================================================================

; DDC/CI: pct < 0 reads the brightness of monitor number i (0-100, or -1 when the monitor does not answer); pct >= 0 sets it
PcDdc(i, pct := -1) {
    static loaded := 0
    if (!loaded) {
        DllCall("LoadLibrary", "Str", "dxva2.dll")
        loaded := 1
    }
    dx := "dxva2" . Chr(92)
    SysGet, m, Monitor, %i%
    cx := (mLeft + mRight) // 2
    cy := (mTop + mBottom) // 2
    hm := DllCall("MonitorFromPoint", "Int64", (cy << 32) | (cx & 0xFFFFFFFF), "UInt", 2, "Ptr")
    res := -1
    n := 0
    if (hm && DllCall(dx . "GetNumberOfPhysicalMonitorsFromHMONITOR", "Ptr", hm, "UInt*", n) && n > 0) {
        VarSetCapacity(pm, n * (A_PtrSize + 256), 0)
        if (DllCall(dx . "GetPhysicalMonitorsFromHMONITOR", "Ptr", hm, "UInt", n, "Ptr", &pm)) {
            hp := NumGet(pm, 0, "Ptr")
            mn := 0
            cur := 0
            mx := 0
            if (DllCall(dx . "GetMonitorBrightness", "Ptr", hp, "UInt*", mn, "UInt*", cur, "UInt*", mx)) {
                if (pct < 0) {
                    res := (mx > mn) ? Round((cur - mn) * 100 / (mx - mn)) : cur
                } else {
                    DllCall(dx . "SetMonitorBrightness", "Ptr", hp, "UInt", mn + Round((mx - mn) * pct / 100))
                    res := pct
                }
            }
            DllCall(dx . "DestroyPhysicalMonitors", "UInt", n, "Ptr", &pm)
        }
    }
    return res
}

; DDC/CI contrast of monitor number i: pct < 0 reads (0-100 or -1), pct >= 0 sets it
PcDdcCt(i, pct := -1) {
    dx := "dxva2" . Chr(92)
    SysGet, m, Monitor, %i%
    cx := (mLeft + mRight) // 2
    cy := (mTop + mBottom) // 2
    VarSetCapacity(pt, 8, 0)
    NumPut(cx, pt, 0, "Int")
    NumPut(cy, pt, 4, "Int")
    hm := DllCall("MonitorFromPoint", "Int64", NumGet(pt, 0, "Int64"), "UInt", 2, "Ptr")
    res := -1
    n := 0
    if (hm && DllCall(dx . "GetNumberOfPhysicalMonitorsFromHMONITOR", "Ptr", hm, "UInt*", n) && n > 0) {
        VarSetCapacity(pm, n * (A_PtrSize + 256), 0)
        if (DllCall(dx . "GetPhysicalMonitorsFromHMONITOR", "Ptr", hm, "UInt", n, "Ptr", &pm)) {
            hp := NumGet(pm, 0, "Ptr")
            mn := 0
            cur := 0
            mx := 0
            if (DllCall(dx . "GetMonitorContrast", "Ptr", hp, "UInt*", mn, "UInt*", cur, "UInt*", mx)) {
                if (pct < 0) {
                    res := (mx > mn) ? Round((cur - mn) * 100 / (mx - mn)) : cur
                } else {
                    DllCall(dx . "SetMonitorContrast", "Ptr", hp, "UInt", mn + Round((mx - mn) * pct / 100))
                    res := pct
                }
            }
            DllCall(dx . "DestroyPhysicalMonitors", "UInt", n, "Ptr", &pm)
        }
    }
    return res
}

; the laptop's own screen through Windows: pct < 0 reads the brightness (0-100 or -1), pct >= 0 sets it
PcWmiBr(pct := -1) {
    try {
        if (pct < 0) {
            for o in ComObjGet("winmgmts:root/wmi").ExecQuery("SELECT CurrentBrightness FROM WmiMonitorBrightness", , 48)
                return o.CurrentBrightness
            return -1
        }
        for o in ComObjGet("winmgmts:root/wmi").ExecQuery("SELECT * FROM WmiMonitorBrightnessMethods", , 48)
            o.WmiSetBrightness(1, pct)
        return 1
    } catch e {
        return -1
    }
}

; the PnP id of the display that is plugged into monitor number i (for example AUO3D1D), used to find the laptop's own screen
PcMonPnp(i) {
    SysGet, nm, MonitorName, %i%
    VarSetCapacity(dd, 840, 0)
    NumPut(840, dd, 0, "UInt")
    if (!DllCall("EnumDisplayDevicesW", "WStr", nm, "UInt", 0, "Ptr", &dd, "UInt", 0))
        return ""
    id := StrGet(&dd + 328, 128, "UTF-16")
    parts := StrSplit(id, Chr(92))
    p := parts[2]
    StringUpper, p, p
    return p
}

; looks at every monitor (this can take a second or two, so it only runs while the phone screen is open, then once a minute)
PcMonScan() {
    global pcMons, pcMonScanAt, pcMonGen, pcMonBusy
    static intern := "", internN := -1
    if (pcMonBusy)                                ; a brightness change is running right now: look again a bit later
        return
    gen0 := pcMonGen
    pcMonScanAt := A_TickCount
    if (internN < 0) {
        intern := {}
        internN := 0
        try {
            for o in ComObjGet("winmgmts:root/wmi").ExecQuery("SELECT InstanceName FROM WmiMonitorBrightness", , 48) {
                ps := StrSplit(o.InstanceName, Chr(92))
                pn := ps[2]
                StringUpper, pn, pn
                intern[pn] := 1
                internN += 1
            }
        } catch e {
        }
    }
    SysGet, mc, MonitorCount
    list := []
    wmiBr := -2
    anyPnp := 0
    gotLap := 0
    Loop, %mc% {
        i := A_Index
        SysGet, m, Monitor, %i%
        pnp := PcMonPnp(i)
        if (pnp != "")
            anyPnp := 1
        k := "-"
        b := -1
        if (internN > 0 && pnp != "" && intern.HasKey(pnp)) {
            if (wmiBr = -2)
                wmiBr := PcWmiBr()
            if (wmiBr >= 0) {
                k := "l"
                b := wmiBr
                gotLap := 1
            }
        } else {
            d := PcDdc(i)
            if (d >= 0) {
                k := "x"
                b := d
            }
        }
        ctv := -1
        if (k = "x")
            ctv := PcDdcCt(i)
        list[i] := {i: i, k: k, b: b, ct: ctv, w: mRight - mLeft, h: mBottom - mTop}
    }
    if (internN > 0 && !anyPnp && !gotLap) {          ; no way to tell the screens apart: the first one that has no DDC/CI is the laptop's
        for idx, mo in list {
            if (mo.k = "-") {
                if (wmiBr = -2)
                    wmiBr := PcWmiBr()
                if (wmiBr >= 0) {
                    mo.k := "l"
                    mo.b := wmiBr
                }
                break
            }
        }
    }
    if (gen0 != pcMonGen || pcMonBusy) {          ; a brightness was changed while we were looking: these numbers are old, look again soon
        pcMonScanAt := A_TickCount - 50000
        return
    }
    pcMons := list
    PcMonMakeJson()
}

; the list as JSON for the phone: i = number, k = kind, b = brightness now, o = the normal brightness it will go back to (or -1), w x h = size, p = main screen
PcMonMakeJson() {
    global pcMons, pcMonOrig, pcMonJson, pcMonCov
    q := Chr(34)
    SysGet, prim, MonitorPrimary
    js := ""
    if (IsObject(pcMons)) {
        for idx, mo in pcMons {
            o := -1
            key := "m" . mo.i
            if (IsObject(pcMonOrig) && pcMonOrig.HasKey(key))
                o := PcN(pcMonOrig[key], -1)
            if (js != "")
                js .= ","
            js .= "{" . q . "i" . q . ":" . mo.i . "," . q . "k" . q . ":" . q . mo.k . q . "," . q . "b" . q . ":" . PcN(mo.b, -1) . "," . q . "o" . q . ":" . o . "," . q . "w" . q . ":" . PcN(mo.w, 0) . "," . q . "h" . q . ":" . PcN(mo.h, 0) . "," . q . "p" . q . ":" . (mo.i = prim ? 1 : 0) . "," . q . "c" . q . ":" . (pcMonCov["m" . mo.i] ? 1 : 0) . "," . q . "ct" . q . ":" . PcN(mo.ct, -1) . "}"
        }
    }
    pcMonJson := "[" . js . "]"
}

; a black cover on ONE screen (night mode of that screen). The mouse still works through it.
PcMonCover(i, on) {
    global pcMonCov
    key := "m" . i
    if (on) {
        if (pcMonCov[key])
            return
        DllCall("SetProcessDPIAware")
        SysGet, m, Monitor, %i%
        mw := mRight - mLeft
        mh := mBottom - mTop
        if (mw < 10 || mh < 10)
            return
        gn := "MC" . i
        Gui, %gn%:Destroy
        Gui, %gn%:+AlwaysOnTop -Caption +ToolWindow -DPIScale +E0x20 +E0x08000000 +LastFound
        Gui, %gn%:Color, 000000
        Gui, %gn%:Show, x%mLeft% y%mTop% w%mw% h%mh% NoActivate
        hw := WinExist()
        DllCall("SetWindowPos", "Ptr", hw, "Ptr", -1, "Int", mLeft, "Int", mTop, "Int", mw, "Int", mh, "UInt", 0x0010)    ; exactly this screen's rectangle, above everything (no focus)
        pcMonCov[key] := 1
        SetTimer, PcCovTimer, 150
    } else if (pcMonCov[key]) {
        gn := "MC" . i
        Gui, %gn%:Destroy
        pcMonCov[key] := 0
        SetTimer, PcCovTimer, 150
    }
}
PcMonUncoverAll() {
    global pcMonCov
    Loop, 8
        PcMonCover(A_Index, 0)
    PcMonMakeJson()
}

; sets the brightness of monitor number i (0-100). The first time a screen goes darker its normal brightness is remembered, SAFE puts it back
PcMonSet(i, pct, remember := 1) {
    global pcMons, pcMonOrig, pcMonGen, pcMonBusy, pcMonCov
    pct := Round(pct)
    if (pct < 0)
        pct := 0
    if (pct > 100)
        pct := 100
    if (!IsObject(pcMons))
        return 0
    kind := ""
    cur := -1
    for idx, mo in pcMons {
        if (mo.i = i) {
            kind := mo.k
            cur := mo.b
        }
    }
    if (kind = "" || kind = "-")
        return 0
    key := "m" . i
    if (remember && !pcMonOrig.HasKey(key) && cur >= 0 && pct < cur) {
        pcMonOrig[key] := cur
        PcMonSave()
    }
    pcMonBusy += 1
    if (kind = "l")
        ok := (PcWmiBr(pct) >= 0)
    else
        ok := (PcDdc(i, pct) >= 0)
    pcMonBusy -= 1
    pcMonGen += 1
    if (ok) {
        for idx, mo in pcMons {
            if (mo.i = i)
                mo.b := pct
        }
    }
    PcMonCover(i, (pct = 0 && remember != 2) ? 1 : 0)
    PcMonMakeJson()
    return ok ? 1 : 0
}

; contrast of monitor number i (0-100, external monitors only). The first change is remembered, SAFE puts it back
PcMonSetCt(i, pct) {
    global pcMons, pcMonCtOrig, pcMonGen, pcMonBusy
    pct := Round(pct)
    if (pct < 0)
        pct := 0
    if (pct > 100)
        pct := 100
    if (!IsObject(pcMons))
        return 0
    cur := -1
    kind := ""
    for idx, mo in pcMons {
        if (mo.i = i) {
            kind := mo.k
            cur := mo.ct
        }
    }
    if (kind != "x")
        return 0
    key := "m" . i
    if (!pcMonCtOrig.HasKey(key) && cur >= 0 && pct != cur) {
        pcMonCtOrig[key] := cur
        PcMonSave()
    }
    pcMonBusy += 1
    ok := (PcDdcCt(i, pct) >= 0)
    pcMonBusy -= 1
    pcMonGen += 1
    if (ok) {
        for idx, mo in pcMons {
            if (mo.i = i)
                mo.ct := pct
        }
    }
    PcMonMakeJson()
    return ok ? 1 : 0
}

; the normal brightness of the screens that were made darker is kept in a tiny file, so a crash can not leave a screen dark for good
PcMonSave() {
    global pcMonOrig, pcMonCtOrig
    ini := A_AppData . Chr(92) . "screentime_screens.ini"
    FileDelete, %ini%
    if (IsObject(pcMonOrig)) {
        for key, v in pcMonOrig
            IniWrite, %v%, %ini%, orig, %key%
    }
    if (IsObject(pcMonCtOrig)) {
        for key, v in pcMonCtOrig
            IniWrite, %v%, %ini%, contrast, %key%
    }
}

; at the start of the script: when it was closed or crashed while a screen was dark, put the normal brightness back
PcMonBoot() {
    ini := A_AppData . Chr(92) . "screentime_screens.ini"
    if (!FileExist(ini))
        return
    PcMonScan()
    Loop, 8 {
        IniRead, v, %ini%, orig, m%A_Index%, none
        if (v != "none" && v != "ERROR" && v != "")
            PcMonSet(A_Index, v + 0, 0)
    }
    Loop, 8 {
        IniRead, v, %ini%, contrast, m%A_Index%, none
        if (v != "none" && v != "ERROR" && v != "")
            PcDdcCt(A_Index, v + 0)
    }
    FileDelete, %ini%
}

; EMERGENCY: every screen that can be dimmed goes to its lowest brightness
PcMonDimAll() {
    global pcMons
    if (!IsObject(pcMons) || !pcMons.MaxIndex())
        PcMonScan()
    if (!IsObject(pcMons))
        return
    for idx, mo in pcMons {
        if (mo.k != "-")
            PcMonSet(mo.i, 0)
    }
}

; SAFE: every screen that was made darker goes back to its normal brightness. One that does not answer is tried again at the next SAFE (3 times at most)
PcMonRestore() {
    global pcMonOrig, pcMonFail, pcMonCtOrig
    PcMonUncoverAll()
    if (IsObject(pcMonCtOrig)) {
        ctk := {}
        for key, v in pcMonCtOrig {
            if (!PcMonSetCt(SubStr(key, 2) + 0, v))
                ctk[key] := v
        }
        pcMonCtOrig := ctk
        PcMonSave()
    }
    if (!IsObject(pcMonOrig))
        return
    keep := {}
    for key, v in pcMonOrig {
        if (PcMonSet(SubStr(key, 2) + 0, v, 0)) {
            pcMonFail[key] := 0
        } else {
            n := pcMonFail[key] + 1
            pcMonFail[key] := n
            if (n < 4)
                keep[key] := v
        }
    }
    pcMonOrig := keep
    PcMonSave()
    PcMonMakeJson()
}

; 1 while at least one screen is darker than normal
PcMonDimmed() {
    global pcMonOrig, pcMonCov
    if (IsObject(pcMonCov)) {
        for key, v in pcMonCov {
            if (v)
                return 1
        }
    }
    if (IsObject(pcMonOrig)) {
        for key, v in pcMonOrig
            return 1
    }
    return 0
}

; a number for the JSON that goes to the phone: anything that is not a number (empty, text) becomes the default, so one bad value can never make the whole data unreadable
PcN(v, d) {
    if v is number
        return v + 0
    return d
}
PcMonTick() {
    global pcViewer, pcMonScanAt
    if (pcViewer && (!pcMonScanAt || A_TickCount - pcMonScanAt > 60000))
        PcMonScan()
    SetTimer, PcMonTimer, 5000
}

; seconds left until the 5-minute safety puts everything back (0 = nothing is limited)
PcLimLeft() {
    global pcLimSince
    if (!pcLimSince)
        return 0
    left := 300 - (A_TickCount - pcLimSince) // 1000
    return (left > 0) ? left : 0
}

PcMuteOn() {
    global pcMuted, pcVolSaved
    if (pcMuted)
        return
    SoundGet, v
    pcVolSaved := v
    SoundSet, 0
    pcMuted := 1
}
PcMuteOff() {
    global pcMuted, pcVolSaved
    if (!pcMuted)
        return
    SoundSet, %pcVolSaved%
    pcMuted := 0
}
; the instant part of "back to normal": black off, cursor back, sound back (the Fisch bot's own black screen is never touched)
PcInstantSafe() {
    PcBlackOff()
    PcMuteOff()
}

; full path of nvidia-smi (quoted), or "" when this PC has none - then the GPU step is simply skipped, no error window
NvPath() {
    bs := Chr(92)
    q := Chr(34)
    for i, f in [A_WinDir . bs . "System32" . bs . "nvidia-smi.exe", A_ProgramFiles . bs . "NVIDIA Corporation" . bs . "NVSMI" . bs . "nvidia-smi.exe"] {
        if (FileExist(f))
            return q . f . q
    }
    return ""
}

; the fans come FIRST: on this laptop the CPU and GPU limits follow the fan mode, so the fan mode has to be normal before anything else is reset (same ASUS calls as PC_NORMAL.ahk, own handle)
PcFanNormalAcpi() {
    bs := Chr(92)
    path := bs . bs . "." . bs . "ATKACPI"
    h := DllCall("CreateFile", "Str", path, "UInt", 0xC0000000, "UInt", 3, "Ptr", 0, "UInt", 3, "UInt", 0x80, "Ptr", 0, "Ptr")
    if (h != -1 && h != 0) {
        PcNAcpi(h, 0x00120075, 0, 4)
        t := [30, 40, 50, 60, 70, 80, 90, 100]
        s := [10, 20, 30, 40, 55, 70, 85, 100]
        VarSetCapacity(c, 16, 0)
        Loop, 8 {
            NumPut(t[A_Index], c, A_Index - 1, "UChar")
            NumPut(s[A_Index], c, 8 + A_Index - 1, "UChar")
        }
        for i, dev in [0x00110024, 0x00110025, 0x00110032]
            PcNAcpi(h, dev, c, 16)
        PcNAcpi(h, 0x00120075, 0, 4)
        DllCall("CloseHandle", "Ptr", h)
    }
}

; the CPU limit (powercfg) and the GPU clocks (nvidia-smi), exactly like PC_NORMAL.ahk
PcCpuGpuNormal() {
    cmds := "powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100"
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100"
    cmds .= "|powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setactive SCHEME_CURRENT"
    nv := NvPath()
    if (nv != "") {
        cmds .= "|" . nv . " -rgc"
        cmds .= "|" . nv . " -rmc"
    }
    Loop, Parse, cmds, |
        RunWait, %ComSpec% /c start "" /b /wait /realtime %A_LoopField%, , Hide
}
PcNAcpi(h, dev, ByRef val, len) {
    if (len = 4) {
        VarSetCapacity(p, 4, 0)
        NumPut(val, p, 0, "UInt")
    } else {
        p := val
    }
    argLen := 4 + len
    sz := 8 + argLen
    VarSetCapacity(buf, sz, 0)
    NumPut(0x53564544, buf, 0, "UInt")
    NumPut(argLen, buf, 4, "UInt")
    NumPut(dev, buf, 8, "UInt")
    Loop, %len%
        NumPut(NumGet(p, A_Index - 1, "UChar"), buf, 12 + A_Index - 1, "UChar")
    VarSetCapacity(out, 16, 0)
    DllCall("DeviceIoControl", "Ptr", h, "UInt", 0x0022240C, "Ptr", &buf, "UInt", sz, "Ptr", &out, "UInt", 16, "UInt*", ret, "Ptr", 0)
}

; SAFE runs TWICE: the second pass checks everything again in case something did not take the first time
PcSafeTwice() {
    global pcSafeDone, pcSafeSeq
    PcSafe(1)
    Sleep, 300
    PcSafe(2)
    pcSafeDone := pcSafeSeq
    PcShow("SAFE", "Done twice (checked 2 of 2):  black screen, sound, screens, CPU, GPU and fans are back to normal", "14532D")
}

; the phone sees "normal" at once (the real reset follows)
PcFlagsNormal() {
    global pcCapOn, pcCap, pcFans, pcThresh, pcEm, pcGpu, pcLimSince, pcFanMan
    SetTimer, PcEmWait, Off                       ; an EMERGENCY that was still waiting for the Fisch bot is cancelled
    SetTimer, PcEmFan, Off                        ; and so are its fan pings
    pcFanMan := 0
    pcGpu := 0
    pcCapOn := 0
    pcCap := 100
    pcFans := 0
    pcThresh := 70
    pcEm := 0
    pcLimSince := 0
}

PcSafe(pass := 1) {
    global pcPause
    PcFlagsNormal()
    pcPause := 1                                  ; nothing is sent to the site until the reset is finished
    Process, Priority, , Realtime                 ; only for these few seconds, so this reset can never be starved
    PcFanNormalAcpi()                             ; 1) FANS first (the CPU / GPU limits follow the fan mode)
    PcBlackOff()                                  ; 2) black screen off + mouse back
    PcCpuGpuNormal()                              ; 3) CPU limit and GPU clocks
    Process, Priority, , High
    pcPause := 0
    if (pass = 1)
        PcShow("SAFE", "Fans, black screen, CPU and GPU are back to normal - now the brightness ...", "14532D")
    if (pass = 1 || PcMonDimmed())
        PcMonRestore()                            ; 4) brightness (and contrast): every screen that was made darker gets its normal back
    PcMuteOff()                                   ; 5) everything else: sound
    if (pass = 1)
        PcBotResume()                             ; ... and the Fisch bot runs again if EMERGENCY had paused it (a message, no key press; F3 is never touched)
}

; SAFE: the Fisch bot that EMERGENCY paused starts again (it also forgets a "pause after the catch" that was still waiting for its fish)
PcBotResume() {
    global pcBotStopped
    if (!pcBotStopped)
        return
    pcBotStopped := 0
    fh := FischFind()
    if (fh)
        FischResume(fh)
}

PcShow(l1, l2, col) {
    Gui, PB:Color, %col%
    GuiControl, PB:, PcBarTxt, % l1 . Chr(10) . l2
    SysGet, wa, MonitorWorkArea
    bw := Min(1000, A_ScreenWidth - 80)
    x := waLeft + (waRight - waLeft - bw) // 2
    y := waBottom - 70
    if (FischFind())
        y := waTop + 10                           ; the Fisch minigame sits at the bottom of the screen: while the bot runs this bar must never cover it
    Gui, PB:Show, x%x% y%y% w%bw% h60 NoActivate
    SetTimer, PcBarHide, -6000
}

; ---------- CPU limit = "maximum processor state" of the active power plan ----------
PcSetCpuMax(pct) {
    pw := "powrprof" . Chr(92)
    VarSetCapacity(sub, 16, 0)                    ; GUID 54533251-82BE-4824-96C1-47B60B740D00 (processor settings)
    NumPut(0x54533251, sub, 0, "UInt")
    NumPut(0x82BE, sub, 4, "UShort")
    NumPut(0x4824, sub, 6, "UShort")
    NumPut(0xB647C196, sub, 8, "UInt")
    NumPut(0x000D740B, sub, 12, "UInt")
    VarSetCapacity(setg, 16, 0)                   ; GUID BC5038F7-23E0-4960-96DA-33ABAF5935EC (maximum processor state)
    NumPut(0xBC5038F7, setg, 0, "UInt")
    NumPut(0x23E0, setg, 4, "UShort")
    NumPut(0x4960, setg, 6, "UShort")
    NumPut(0xAB33DA96, setg, 8, "UInt")
    NumPut(0xEC3559AF, setg, 12, "UInt")
    pScheme := 0
    done := 0
    if (DllCall(pw . "PowerGetActiveScheme", "Ptr", 0, "Ptr*", pScheme) = 0 && pScheme) {
        a := DllCall(pw . "PowerWriteACValueIndex", "Ptr", 0, "Ptr", pScheme, "Ptr", &sub, "Ptr", &setg, "UInt", pct)
        b := DllCall(pw . "PowerWriteDCValueIndex", "Ptr", 0, "Ptr", pScheme, "Ptr", &sub, "Ptr", &setg, "UInt", pct)
        c := DllCall(pw . "PowerSetActiveScheme", "Ptr", 0, "Ptr", pScheme)
        DllCall("LocalFree", "Ptr", pScheme)
        if (a = 0 && c = 0)
            done := 1
    }
    ; always also go through the powercfg program and wait for it: this is the sure way, so SAFE really puts the CPU back
    ; (the same commands, one by one, that PC_NORMAL.ahk uses)
    cmds := "powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX " . pct
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX " . pct
    cmds .= "|powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setactive SCHEME_CURRENT"
    Loop, Parse, cmds, |
        RunWait, %ComSpec% /c start "" /b /wait /realtime %A_LoopField%, , Hide
}

; best effort: lock / unlock the NVIDIA GPU clocks (ignored when nvidia-smi is missing or the driver says no)
PcGpuLock(on) {
    global pcGpu
    nv := NvPath()
    if (nv != "") {
        q := Chr(34)
        pre := ComSpec . " /c start " . q . q . " /b /wait /realtime "
        if (on)
            cmd := pre . nv . " -lgc 210,300"
        else
            cmd := pre . nv . " -rgc"
        RunWait, %cmd%,, Hide
        if (!on) {
            cmd2 := pre . nv . " -rmc"
            RunWait, %cmd2%,, Hide
        }
    }
    pcGpu := on ? 1 : 0
}

; ---------- fans (ASUS ACPI interface, the same one G-Helper uses) ----------
PcAcpiOpen() {
    global hAcpi
    bs := Chr(92)
    path := bs . bs . "." . bs . "ATKACPI"
    hAcpi := DllCall("CreateFile", "Str", path, "UInt", 0xC0000000, "UInt", 3, "Ptr", 0, "UInt", 3, "UInt", 0x80, "Ptr", 0, "Ptr")
    if (hAcpi = -1 || hAcpi = 0) {
        hAcpi := 0
        return false
    }
    return true
}

PcAcpi(method, devId, ByRef params, plen) {
    global hAcpi
    if (!hAcpi)
        return 0
    argLen := 4 + plen
    sz := 8 + argLen
    VarSetCapacity(buf, sz, 0)
    NumPut(method, buf, 0, "UInt")
    NumPut(argLen, buf, 4, "UInt")
    NumPut(devId, buf, 8, "UInt")
    if (plen > 0) {
        Loop, %plen%
            NumPut(NumGet(params, A_Index - 1, "UChar"), buf, 12 + A_Index - 1, "UChar")
    }
    VarSetCapacity(out, 16, 0)
    DllCall("DeviceIoControl", "Ptr", hAcpi, "UInt", 0x0022240C, "Ptr", &buf, "UInt", sz, "Ptr", &out, "UInt", 16, "UInt*", ret, "Ptr", 0)
    return NumGet(out, 0, "UInt")
}

PcGetMode() {
    VarSetCapacity(p, 4, 0)
    r := PcAcpi(0x53545344, 0x00120075, p, 0)
    m := r & 0xFF
    if (m > 2)
        m := 0
    return m
}

PcSetMode(m) {
    VarSetCapacity(p, 4, 0)
    NumPut(m, p, 0, "UInt")
    PcAcpi(0x53564544, 0x00120075, p, 4)
}

PcSetCurve(temps, speeds) {
    VarSetCapacity(c, 16, 0)
    Loop, 8 {
        NumPut(temps[A_Index], c, A_Index - 1, "UChar")
        NumPut(speeds[A_Index], c, 8 + A_Index - 1, "UChar")
    }
    PcAcpi(0x53564544, 0x00110024, c, 16)
    PcAcpi(0x53564544, 0x00110025, c, 16)
    PcAcpi(0x53564544, 0x00110032, c, 16)
}

; fixed fan speed (percent) with a safety floor: when it gets hot the fans speed up by themselves, whatever you set
PcFanSpeed(s) {
    PcSetCurve([30, 40, 50, 60, 70, 78, 84, 90], [s, s, s, s, s, Max(s, 60), Max(s, 85), 100])
}
PcFansOff(th) {
    if (th < 65)
        th := 65
    if (th > 85)
        th := 85
    PcSetCurve([30, 40, 50, 60, th, th + 5, th + 10, th + 15], [0, 0, 0, 0, 0, 40, 70, 100])
}

PcFansRestore() {
    PcSetMode(0)                                  ; Balanced, exactly like PC_NORMAL.ahk (the mode read at start-up could be a low one)
    PcSetCurve([30, 40, 50, 60, 70, 80, 90, 100], [10, 20, 30, 40, 55, 70, 85, 100])
    PcSetMode(0)
}

; ---------- numbers ----------
; current fan speed in RPM from the ASUS interface (-1 = this laptop does not report it)
PcFanRpm(dev) {
    global hAcpi
    if (!hAcpi)
        return -1
    VarSetCapacity(p, 4, 0)
    r := PcAcpi(0x53545344, dev, p, 0)
    v := r - 65536
    if (v >= 0 && v < 200)
        return v * 100
    return -1
}
PcGetTemp() {
    global hAcpi, pcWmiT, pcWmiAt
    t := -1
    if (hAcpi) {
        VarSetCapacity(p, 4, 0)
        r := PcAcpi(0x53545344, 0x00120094, p, 0)
        v := r - 65536
        if (v > 0 && v < 130)
            t := v
    }
    if (t < 0) {
        if (A_TickCount - pcWmiAt > 10000) {
            pcWmiAt := A_TickCount
            pcWmiT := -1
            try {
                for obj in ComObjGet("winmgmts:root/wmi").ExecQuery("SELECT CurrentTemperature FROM MSAcpi_ThermalZoneTemperature") {
                    w := Round(obj.CurrentTemperature / 10 - 273.15)
                    if (w > 0 && w < 130) {
                        pcWmiT := w
                        break
                    }
                }
            } catch e {
            }
        }
        t := pcWmiT
    }
    return t
}

PcCpuLoad() {
    static pIdle := 0, pKernel := 0, pUser := 0
    DllCall("GetSystemTimes", "Int64*", idle, "Int64*", kernel, "Int64*", user)
    dI := idle - pIdle
    dK := kernel - pKernel
    dU := user - pUser
    pIdle := idle
    pKernel := kernel
    pUser := user
    tot := dK + dU
    if (tot <= 0)
        return 0
    return Round((tot - dI) * 100 / tot)
}

; ---------- the Fisch bot script (only if it is running): detect it, see whether its black screen is on, press its keys ----------
FischFind() {
    global FISCH_MATCH
    dh := A_DetectHiddenWindows
    tm := A_TitleMatchMode
    DetectHiddenWindows, On
    SetTitleMatchMode, 2
    h := 0
    for i, nm in StrSplit(FISCH_MATCH, "|") {
        h := WinExist(nm . " ahk_class AutoHotkey")
        if (h)
            break
    }
    DetectHiddenWindows, %dh%
    SetTitleMatchMode, %tm%
    return h
}

; the bot's black screen is one of its own windows that covers (nearly) the whole screen
FischBlack(h) {
    WinGet, pid, PID, ahk_id %h%
    WinGet, ids, List, ahk_pid %pid%
    r := 0
    Loop, %ids% {
        id := ids%A_Index%
        WinGetPos, wx, wy, ww, wh, ahk_id %id%
        if (ww >= A_ScreenWidth * 0.8 && wh >= A_ScreenHeight * 0.8) {
            r := 1
            break
        }
    }
    return r
}

FischPress(key) {
    SendLevel, 1
    SendInput, {%key%}
    SendLevel, 0
}

; the bot answers two private messages (no key presses): 0x5A51 = "are you running?"  ->  2 = running, 1 = paused
;                                                          0x5A52 = "run again"  (SAFE)  -> the bot starts again and forgets a pending "pause after the catch"
; FischState returns 2 / 1, or 0 = no answer (an older bot file, or it was too busy to answer within 0.15 s)
FischState(h) {
    dh := A_DetectHiddenWindows
    DetectHiddenWindows, On
    SendMessage, 0x5A51, 0, 0, , ahk_id %h%, , , , 150
    r := ErrorLevel
    DetectHiddenWindows, %dh%
    if (r = 1 || r = 2)
        return r + 0
    return 0
}
FischResume(h) {
    dh := A_DetectHiddenWindows
    DetectHiddenWindows, On
    PostMessage, 0x5A52, 0, 0, , ahk_id %h%
    DetectHiddenWindows, %dh%
}

PcTimer:
PcTick()
return

PcDoSafe:
PcSafeTwice()
return

PcEmWait:
PcEmWaitTick()
return

PcEmFan:
PcEmFanTick()
return

PcMonTimer:
PcMonTick()
return
PcCovTimer:
PcCovTick()
return

PcMonBootL:
PcMonBoot()
return

PcBarHide:
Gui, PB:Hide
return

PcSafeMenu:
PcSafeTwice()
return

; ============================================================================================================
;  SHIFT + F8  -  puts everything back to normal. It runs the exact code of PC_NORMAL.ahk (the one that always works).
;  A banner at the top-left shows the key was DETECTED the moment you press it, before anything slow runs.
; ============================================================================================================
#MaxThreadsPerHotkey 1
$+F8::
    PcInstantSafe()                               ; FIRST and instantly: black screen off, cursor + sound back, Fisch black off
    ShPresses += 1
    ShBanner("DETECTED Shift+F8  (#" . ShPresses . ")  -  resetting the PC...", "8B1A1A")
    SoundBeep, 1500, 80
    PcMonRestore()                                ; screens that were made darker get their normal brightness back
    ShNormal()
    pcCapOn := 0, pcCap := 100, pcFans := 0, pcThresh := 70, pcEm := 0, pcGpu := 0, pcLimSince := 0, pcFanMan := 0   ; the phone screen now shows "normal" too
    ShBanner("DONE  -  PC is back to normal  (#" . ShPresses . ")", "14532D")
    SetTimer, ShHide, -3000
    KeyWait, F8                                   ; holding the key down still counts as ONE press: wait until it is released
return

ShHide:
    Gui, Det:Hide
return

ShBanner(txt, col) {
    global DetTxt
    static made := 0
    if (!made) {
        Gui, Det:+AlwaysOnTop -Caption +ToolWindow +E0x20
        Gui, Det:Font, s20 w700 cFFFFFF, Segoe UI
        Gui, Det:Add, Text, vDetTxt w640 Center, .
        made := 1
    }
    Gui, Det:Color, %col%
    GuiControl, Det:, DetTxt, %txt%
    Gui, Det:Show, x20 y20 NoActivate
}

ShNormal() {
    global pcPause
    pcPause := 1
    Process, Priority, , Realtime                 ; only for these few seconds: this reset code (and powercfg, started as realtime too) can never be starved
    cmds := "powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100"
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMAX 100"
    cmds .= "|powercfg /setacvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setdcvalueindex SCHEME_CURRENT SUB_PROCESSOR PROCTHROTTLEMIN 5"
    cmds .= "|powercfg /setactive SCHEME_CURRENT"
    nv := NvPath()
    if (nv != "") {
        cmds .= "|" . nv . " -rgc"
        cmds .= "|" . nv . " -rmc"
    }
    Loop, Parse, cmds, |
        RunWait, %ComSpec% /c start "" /b /wait /realtime %A_LoopField%, , Hide
    PcNormalFans()
    Process, Priority, , High
    pcPause := 0
}

; fans / ASUS performance mode back to Balanced with the normal curve (own handle, same as PC_NORMAL.ahk)
PcNormalFans() {
    bs := Chr(92)
    path := bs . bs . "." . bs . "ATKACPI"
    h := DllCall("CreateFile", "Str", path, "UInt", 0xC0000000, "UInt", 3, "Ptr", 0, "UInt", 3, "UInt", 0x80, "Ptr", 0, "Ptr")
    if (h != -1 && h != 0) {
        PcNAcpi(h, 0x00120075, 0, 4)
        t := [30, 40, 50, 60, 70, 80, 90, 100]
        s := [10, 20, 30, 40, 55, 70, 85, 100]
        VarSetCapacity(c, 16, 0)
        Loop, 8 {
            NumPut(t[A_Index], c, A_Index - 1, "UChar")
            NumPut(s[A_Index], c, 8 + A_Index - 1, "UChar")
        }
        for i, dev in [0x00110024, 0x00110025, 0x00110032]
            PcNAcpi(h, dev, c, 16)
        PcNAcpi(h, 0x00120075, 0, 4)
        DllCall("CloseHandle", "Ptr", h)
    }
}
`;
