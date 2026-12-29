// Server za igru udvoje (Cloudflare Workers + Durable Objects, besplatan plan).
// /r/ spajanje: jedan telefon drugom preda opis veze, a meč posle ide direktno između njih.
// /m/ meč: kad mreža ne pušta direktnu vezu (najčešće mobilni internet), isti podaci idu ovuda, samo se prosleđuju.
// /dan koliko je danas igrano preko servera, za sve igrače zajedno. Besplatan plan ima dnevnu granicu, a obnavlja se u ponoć po UTC.
// Soba postoji dok je domaćin ne zatvori, a najduže 6 sati. Ne čuvaju se imena, adrese ni rezultati, samo dnevni zbirovi.

const SITES = ['https://htcponcho.github.io'];   // samo igra sa ove adrese sme da koristi server
const LIFE = 6*3600*1000, MAX_MSG = 12000, MAX_COUNT = 300;
const PLAY_MSG = 1500, PLAY_MS = 10000;          // meč: najviše poruka po sobi za 10 sekundi, pravi ih pošalje oko 600
const REPORT = 30000, DAYS = 60;                 // soba javlja potrošnju na pola minuta, a zbirovi se čuvaju 60 dana
let fresh = {at: 0, text: ''};                   // poslednji odgovor na /dan važi 10 sekundi, da brojanje samo ne troši granicu

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname, m = /^\/[rm]\/([a-z0-9]{10})$/.exec(path), from = req.headers.get('Origin');
    const known = SITES.concat((env.DEV_SITES||'').split(' ').filter(Boolean)).includes(from);
    if (path==='/dan' && known) return day(env, from);
    if (!m) return new Response(path==='/' ? 'XBasket' : 'Nema', {status: path==='/' ? 200 : 404});
    if ((req.headers.get('Upgrade')||'').toLowerCase()!=='websocket') return new Response('Samo za igru', {status:426});
    if (!known) return new Response('Zabranjeno', {status:403});
    try { return await env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req); }
    catch (e) {                                  // 4029 potrošena je dnevna granica, 1013 druga greška, pa vredi pokušati ponovo
      const pair = new WebSocketPair(); pair[1].accept(); pair[1].close(spent(e) ? 4029 : 1013, 'ne radi');
      return new Response(null, {status:101, webSocket:pair[0]});
    }
  }
};

// Tačan tekst greške za potrošenu granicu nije dokumentovan, pa se prepoznaje po rečima. Memorija i procesor nisu dnevna granica.
const spent = e => /free tier|quota|exceed|daily/i.test(e&&e.message) && !/memory|cpu|reset/i.test(e.message);
const meter = env => env.METER.get(env.METER.idFromName('dan'));
async function day(env, from) {
  const head = {'Content-Type':'application/json', 'Access-Control-Allow-Origin':from, 'Cache-Control':'no-store'};
  try {
    if (Date.now()-fresh.at>10000) fresh = {text: await (await meter(env).fetch('https://dan/')).text(), at: Date.now()};
    return new Response(fresh.text, {headers:head});
  } catch (e) { return new Response(JSON.stringify({limit:spent(e), greska:String(e&&e.message).slice(0,200)}), {status:503, headers:head}); }
}

// Dnevni zbirovi: ms = vreme igre preko servera, n = primljene poruke, r = ostali zahtevi (ulasci u sobu i samo brojanje)
export class Meter {
  constructor(ctx) { this.ctx = ctx; }
  async fetch(req) {
    const q = new URL(req.url).searchParams, all = await this.ctx.storage.get('dani')||{}, today = new Date().toISOString().slice(0,10);
    const d = all[today] = all[today]||{ms:0, n:0, r:0}; d.r++;
    for (const k of ['ms','n','r']) d[k] += Math.max(0, Math.round(+q.get(k)||0));
    for (const k of Object.keys(all).sort().slice(0,-DAYS)) delete all[k];
    await this.ctx.storage.put('dani', all);
    return new Response(JSON.stringify({dan:today, ...d, dani:all}));
  }
}

// h je domaćin (poslao je link), g je gost (otvorio ga je). Svako ima svoj ključ, pa treći ne može da uđe.
// Veza za meč nosi oznake mh ili mg i još jednu sa brojem spajanja (i), pa se posle prekida stara i nova ne pomešaju.
export class Room {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.since = this.count = this.last = 0; this.told = Date.now(); this.use = {ms:0, n:0, r:0}; }

  tally(play) {                                  // šta je prošlo kroz sobu; pauze duže od 5 sekundi se ne računaju u vreme igre
    const t = Date.now(); this.use.n++;
    if (play) { if (t-this.last<5000) this.use.ms += t-this.last; this.last = t; }
    if (t-this.told>REPORT) this.report();
  }
  report() {
    const u = this.use; if (!u.n) return; this.use = {ms:0, n:0, r:0}; this.told = Date.now();
    this.ctx.waitUntil(meter(this.env).fetch('https://dan/?'+new URLSearchParams(u)).catch(() => { for (const k in u) this.use[k] += u[k]; }));
  }

  async fetch(req) {
    this.use.r++;
    const url = new URL(req.url), q = url.searchParams, role = q.get('r'), key = q.get('k')||'', play = url.pathname[1]==='m', id = q.get('i')||'';
    if (!/^[hg]$/.test(role) || !/^[a-z0-9]{20}$/.test(key) || play&&!/^[a-z0-9]{12}$/.test(id)) return new Response('Loš zahtev', {status:400});
    const pair = new WebSocketPair(), mine = pair[1], saved = await this.ctx.storage.get(['h','g']);
    const no = (play||role==='g')&&!saved.get('h') ? 4004 : (play||saved.get(role))&&saved.get(role)!==key ? 4003 : 0;   // 4004 sobe nema, 4003 zauzeto ili nije ušao kroz spajanje
    if (no) { mine.accept(); mine.close(no, 'ne'); return new Response(null, {status:101, webSocket:pair[0]}); }
    const tag = play ? 'm'+role : role;
    for (const w of this.ctx.getWebSockets(tag)) w.close(4000, 'nova veza');
    this.ctx.acceptWebSocket(mine, play ? [tag, tag+id] : [tag]);
    if (!play) await this.ctx.storage.put(role, key);
    await this.ctx.storage.setAlarm(Date.now()+LIFE);
    if (this.others(mine).length) { mine.send('{"t":"both"}'); this.pass(mine, '{"t":"both"}'); }
    return new Response(null, {status:101, webSocket:pair[0]});
  }

  others(ws) { const t = this.ctx.getTags(ws).at(-1); return this.ctx.getWebSockets(t.replace(/^(m?)([hg])/, (_, m, r) => m+(r==='h' ? 'g' : 'h'))); }
  pass(ws, msg) { for (const w of this.others(ws)) try { w.send(msg); } catch (e) {} }

  async webSocketMessage(ws, msg) {
    const tag = this.ctx.getTags(ws)[0]; this.tally(tag[0]==='m');
    if (tag[0]==='m') {
      const t = Date.now(); if (t-this.since>PLAY_MS) { this.since = t; this.count = 0; }
      if (++this.count>PLAY_MSG || (msg.byteLength??msg.length)>MAX_MSG) return ws.close(1008, 'previše');
      return this.pass(ws, msg);
    }
    const n = (ws.deserializeAttachment()||0)+1; ws.serializeAttachment(n);
    if (typeof msg!=='string' || msg.length>MAX_MSG || n>MAX_COUNT) return ws.close(1008, 'previše');
    this.pass(ws, msg);
    if (tag==='h' && msg==='{"t":"end"}') await this.alarm();       // domaćin je odustao: link više ne važi
  }
  async webSocketClose(ws, code) {
    this.report();
    if (code!==4000 && this.ctx.getTags(ws)[0][0]!=='m') this.pass(ws, '{"t":"gone"}');
    try { ws.close(1000); } catch (e) {}
  }
  async webSocketError() {}
  async alarm() {
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    for (const w of this.ctx.getWebSockets()) try { w.close(4004, 'kraj'); } catch (e) {}
  }
}
