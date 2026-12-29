// Server za igru udvoje (Cloudflare Workers + Durable Objects, besplatan plan).
// /r/ spajanje: jedan telefon drugom preda opis veze, a meč posle ide direktno između njih.
// /m/ meč: kad mreža ne pušta direktnu vezu (najčešće mobilni internet), isti podaci idu ovuda, samo se prosleđuju.
// Soba postoji dok je domaćin ne zatvori, a najduže 6 sati. Ne čuvaju se imena, adrese ni rezultati.

const SITES = ['https://htcponcho.github.io'];   // samo igra sa ove adrese sme da koristi server
const LIFE = 6*3600*1000, MAX_MSG = 12000, MAX_COUNT = 300;
const PLAY_MSG = 1500, PLAY_MS = 10000;          // meč: najviše poruka po sobi za 10 sekundi, pravi ih pošalje oko 600

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname, m = /^\/[rm]\/([a-z0-9]{10})$/.exec(path);
    if (!m) return new Response(path==='/' ? 'XBasket' : 'Nema', {status: path==='/' ? 200 : 404});
    if ((req.headers.get('Upgrade')||'').toLowerCase()!=='websocket') return new Response('Samo za igru', {status:426});
    if (!SITES.concat((env.DEV_SITES||'').split(' ').filter(Boolean)).includes(req.headers.get('Origin'))) return new Response('Zabranjeno', {status:403});
    return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
  }
};

// h je domaćin (poslao je link), g je gost (otvorio ga je). Svako ima svoj ključ, pa treći ne može da uđe.
// Veza za meč nosi oznake mh ili mg i još jednu sa brojem spajanja (i), pa se posle prekida stara i nova ne pomešaju.
export class Room {
  constructor(ctx) { this.ctx = ctx; this.since = 0; this.count = 0; }

  async fetch(req) {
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
    const tag = this.ctx.getTags(ws)[0];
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
    if (code!==4000 && this.ctx.getTags(ws)[0][0]!=='m') this.pass(ws, '{"t":"gone"}');
    try { ws.close(1000); } catch (e) {}
  }
  async webSocketError() {}
  async alarm() {
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    for (const w of this.ctx.getWebSockets()) try { w.close(4004, 'kraj'); } catch (e) {}
  }
}
