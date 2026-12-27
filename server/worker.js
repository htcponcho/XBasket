// Server za spajanje dva telefona (Cloudflare Workers + Durable Objects, besplatan plan).
// Služi samo da jedan telefon drugom preda opis veze. Meč ide direktno između telefona i ovde ne prolazi.
// Soba postoji dok je domaćin ne zatvori, a najduže 6 sati. Ne čuvaju se imena, adrese ni rezultati.

const SITES = ['https://htcponcho.github.io'];   // samo igra sa ove adrese sme da koristi server
const LIFE = 6*3600*1000, MAX_MSG = 12000, MAX_COUNT = 300;

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname, m = /^\/r\/([a-z0-9]{10})$/.exec(path);
    if (!m) return new Response(path==='/' ? 'XBasket' : 'Nema', {status: path==='/' ? 200 : 404});
    if ((req.headers.get('Upgrade')||'').toLowerCase()!=='websocket') return new Response('Samo za igru', {status:426});
    if (!SITES.concat((env.DEV_SITES||'').split(' ').filter(Boolean)).includes(req.headers.get('Origin'))) return new Response('Zabranjeno', {status:403});
    return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
  }
};

// h je domaćin (poslao je link), g je gost (otvorio ga je). Svako ima svoj ključ, pa treći ne može da uđe.
export class Room {
  constructor(ctx) { this.ctx = ctx; }

  async fetch(req) {
    const q = new URL(req.url).searchParams, role = q.get('r'), key = q.get('k')||'';
    if (!/^[hg]$/.test(role) || !/^[a-z0-9]{20}$/.test(key)) return new Response('Loš zahtev', {status:400});
    const pair = new WebSocketPair(), mine = pair[1], saved = await this.ctx.storage.get(['h','g']);
    const no = role==='g'&&!saved.get('h') ? 4004 : saved.get(role)&&saved.get(role)!==key ? 4003 : 0;   // 4004 sobe nema, 4003 zauzeto
    if (no) { mine.accept(); mine.close(no, 'ne'); return new Response(null, {status:101, webSocket:pair[0]}); }
    for (const w of this.ctx.getWebSockets(role)) w.close(4000, 'nova veza');
    this.ctx.acceptWebSocket(mine, [role]);
    await this.ctx.storage.put(role, key);
    await this.ctx.storage.setAlarm(Date.now()+LIFE);
    if (this.others(role).length) { mine.send('{"t":"both"}'); this.pass(role, '{"t":"both"}'); }
    return new Response(null, {status:101, webSocket:pair[0]});
  }

  others(role) { return this.ctx.getWebSockets(role==='h' ? 'g' : 'h'); }
  pass(role, msg) { for (const w of this.others(role)) try { w.send(msg); } catch (e) {} }

  async webSocketMessage(ws, msg) {
    const role = this.ctx.getTags(ws)[0], n = (ws.deserializeAttachment()||0)+1; ws.serializeAttachment(n);
    if (typeof msg!=='string' || msg.length>MAX_MSG || n>MAX_COUNT) return ws.close(1008, 'previše');
    this.pass(role, msg);
    if (role==='h' && msg==='{"t":"end"}') await this.alarm();      // domaćin je odustao: link više ne važi
  }
  async webSocketClose(ws, code) {
    const role = this.ctx.getTags(ws)[0];
    if (code!==4000) this.pass(role, '{"t":"gone"}');
    try { ws.close(1000); } catch (e) {}
  }
  async webSocketError() {}
  async alarm() {
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    for (const w of this.ctx.getWebSockets()) try { w.close(4004, 'kraj'); } catch (e) {}
  }
}
