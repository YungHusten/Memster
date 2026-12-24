// Memster - Meme-Partyspiel. Ein Server fuer alles: liefert die Seite aus und
// haelt die Raeume per WebSocket zusammen. Start: npm install && npm start
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const DECKS = require('./cards.js');

const PORT = process.env.PORT || 3000;
const HAND = 7;
const MAX_IMAGES = 3000;
const MAX_PLAYERS = 20;

const parse = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const FAMILY = parse(DECKS.family);
const ADULT = parse(DECKS.adult);

const rooms = new Map();

/* ---------- Hilfen ---------- */
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += abc[crypto.randomInt(abc.length)];
    if (!rooms.has(c)) return c;
  }
}
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16);
const okUrl = (u) => typeof u === 'string' && u.length < 500 && /^https:\/\/[^\s"'<>]+$/.test(u);
const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const err = (ws, msg) => send(ws, { t: 'error', msg });

/* ---------- Bilder vom Server aus laden (Ersatzweg, falls das Handy nicht darf) ---------- */
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'memster-partygame/1.0' }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function fetchImgflip() {
  const j = await getJson('https://api.imgflip.com/get_memes');
  return j.data.memes.map((m) => m.url);
}
async function fetchReddit(sub, want) {
  const out = [];
  try {
    let after = '';
    for (let page = 0; page < 8 && out.length < want; page++) {
      const j = await getJson(`https://www.reddit.com/r/${sub}/top.json?t=month&limit=100&raw_json=1&after=${after}`);
      for (const c of j.data.children) {
        const d = c.data;
        if (!d.over_18 && !d.stickied && /\.(jpe?g|png|webp)$/i.test(d.url || '')) out.push(d.url);
      }
      after = j.data.after;
      if (!after) break;
    }
  } catch (e) { /* weiter mit Ersatzquelle */ }
  if (!out.length) {
    for (const s of sub.split('+').slice(0, 5)) {
      try {
        const j = await getJson(`https://meme-api.com/gimme/${s}/50`);
        for (const m of j.memes || []) if (!m.nsfw && /\.(jpe?g|png|webp)$/i.test(m.url)) out.push(m.url);
      } catch (e) { /* naechste */ }
    }
  }
  return out.slice(0, want);
}

/* ---------- Raum ---------- */
function makeRoom() {
  const r = {
    code: newCode(), players: [], host: null, phase: 'lobby',
    set: { family: true, adult: false, goal: 7 },
    images: [], imgSet: new Set(), imgQueue: [], custom: [],
    cards: [], deck: [], discard: [],
    round: 0, judge: null, image: null, subs: new Map(), table: [], winner: null, over: false,
    idle: Date.now(),
  };
  rooms.set(r.code, r);
  return r;
}
const online = (r) => r.players.filter((p) => p.ws);
const byId = (r, id) => r.players.find((p) => p.id === id);

function view(r, p) {
  const open = r.phase === 'judge' || r.phase === 'result';
  return {
    t: 'state', code: r.code, phase: r.phase, you: p.id, host: r.host,
    players: r.players.map((q) => ({ id: q.id, name: q.name, score: q.score, on: !!q.ws, done: r.subs.has(q.id) })),
    set: r.set, imgs: r.images.length, custom: r.custom.length,
    sizes: { family: FAMILY.length, adult: ADULT.length },
    round: r.round, judge: r.judge, image: r.image,
    hand: p.hand.map((id) => ({ id, text: r.cards[id] })),
    played: r.subs.has(p.id),
    table: open ? r.table.map((s) => {
      const o = { text: r.cards[s.card] };
      if (r.phase === 'result') { const q = byId(r, s.pid); o.name = q ? q.name : '?'; o.win = s.pid === r.winner; }
      return o;
    }) : null,
    winner: r.winner, over: r.over,
  };
}
function push(r) {
  r.idle = Date.now();
  for (const p of r.players) if (p.ws) send(p.ws, view(r, p));
}
function addImages(r, urls) {
  let n = 0;
  for (const u of urls) {
    if (r.images.length >= MAX_IMAGES) break;
    if (!okUrl(u) || r.imgSet.has(u)) continue;
    r.imgSet.add(u); r.images.push(u); n++;
    if (r.phase !== 'lobby') r.imgQueue.push(u);
  }
  if (n && r.phase !== 'lobby') shuffle(r.imgQueue);
  return n;
}
function draw(r) {
  if (!r.deck.length) { r.deck = shuffle(r.discard); r.discard = []; }
  return r.deck.pop();
}
function fill(r, p) {
  while (p.hand.length < HAND) {
    const c = draw(r);
    if (c === undefined) break;
    p.hand.push(c);
  }
}
function nextImage(r) {
  if (!r.imgQueue.length) r.imgQueue = shuffle(r.images.slice());
  r.image = r.imgQueue.pop() || null;
}
function startRound(r) {
  for (const s of r.subs.values()) r.discard.push(s);
  r.subs = new Map(); r.table = []; r.winner = null;
  const on = online(r);
  if (on.length < 2) { toLobby(r); return; }
  // naechster Richter in Sitzreihenfolge, der online ist
  let i = r.players.findIndex((p) => p.id === r.judge);
  for (let k = 0; k < r.players.length; k++) {
    i = (i + 1) % r.players.length;
    if (r.players[i].ws) break;
  }
  r.judge = r.players[i].id;
  for (const p of r.players) fill(r, p);
  nextImage(r);
  r.round++;
  r.phase = 'play';
}
function waiting(r) {
  return online(r).filter((p) => p.id !== r.judge && !r.subs.has(p.id) && p.hand.length);
}
function reveal(r) {
  if (!r.subs.size) return false;
  r.table = shuffle([...r.subs].map(([pid, card]) => ({ pid, card })));
  r.phase = 'judge';
  return true;
}
function toLobby(r) {
  r.phase = 'lobby'; r.round = 0; r.judge = null; r.image = null;
  r.subs = new Map(); r.table = []; r.winner = null; r.over = false;
  for (const p of r.players) { p.score = 0; p.hand = []; }
}
function removePlayer(r, p) {
  r.players = r.players.filter((q) => q !== p);
  r.discard.push(...p.hand);
  if (r.subs.has(p.id)) { r.discard.push(r.subs.get(p.id)); r.subs.delete(p.id); }
  if (!r.players.length) { rooms.delete(r.code); return; }
  if (r.host === p.id) r.host = (online(r)[0] || r.players[0]).id;
  afterLeave(r, p.id);
}
function afterLeave(r, pid) {
  if (r.phase === 'lobby') return;
  if (online(r).length < 2) { toLobby(r); return; }
  if (r.phase === 'play' && r.judge !== pid && !waiting(r).length) reveal(r);
}

/* ---------- Nachrichten ---------- */
const H = {
  create(ws, m) {
    const name = cleanName(m.name);
    if (!name) return err(ws, 'Bitte einen Namen eingeben.');
    const r = makeRoom();
    join(ws, r, name);
  },
  join(ws, m) {
    const name = cleanName(m.name);
    const r = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!name) return err(ws, 'Bitte einen Namen eingeben.');
    if (!r) return err(ws, 'Diesen Raum gibt es nicht (mehr).');
    if (r.players.length >= MAX_PLAYERS) return err(ws, 'Der Raum ist voll.');
    join(ws, r, name);
  },
  rejoin(ws, m) {
    const r = rooms.get(String(m.code || ''));
    const p = r && r.players.find((q) => q.id === m.pid && q.key === m.key);
    if (!p) return send(ws, { t: 'gone' });
    if (p.ws && p.ws !== ws) { p.ws.room = null; p.ws.close(); }
    p.ws = ws; ws.room = r; ws.player = p;
    push(r);
  },
  leave(ws) {
    const { room: r, player: p } = ws;
    if (!r) return;
    ws.room = ws.player = null;
    removePlayer(r, p);
    send(ws, { t: 'gone' });
    if (rooms.has(r.code)) push(r);
  },
  settings(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    r.set.family = !!m.family; r.set.adult = !!m.adult;
    const g = parseInt(m.goal, 10);
    if (g >= 3 && g <= 20) r.set.goal = g;
    push(r);
  },
  customCards(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby' || !Array.isArray(m.cards)) return;
    r.custom = m.cards.map((c) => String(c).replace(/\s+/g, ' ').trim().slice(0, 140)).filter(Boolean).slice(0, 500);
    push(r);
  },
  addImages(ws, m, r, p) {
    if (p.id !== r.host || !Array.isArray(m.urls)) return;
    const n = addImages(r, m.urls.slice(0, MAX_IMAGES));
    send(ws, { t: 'info', msg: n ? `${n} neue Bilder geladen.` : 'Keine neuen Bilder dabei.' });
    push(r);
  },
  async fetchImages(ws, m, r, p) {
    if (p.id !== r.host) return;
    try {
      let urls;
      if (m.source === 'imgflip') urls = await fetchImgflip();
      else {
        const sub = String(m.sub || '');
        if (!/^[A-Za-z0-9_+]{2,120}$/.test(sub)) return err(ws, 'Ungültiger Subreddit-Name.');
        urls = await fetchReddit(sub, Math.min(parseInt(m.want, 10) || 100, 800));
      }
      const n = addImages(r, urls);
      send(ws, { t: 'info', msg: n ? `${n} neue Bilder geladen.` : 'Keine neuen Bilder gefunden.' });
      push(r);
    } catch (e) {
      err(ws, 'Bilder konnten nicht geladen werden. Später noch mal versuchen.');
    }
  },
  clearImages(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    r.images = []; r.imgSet = new Set(); r.imgQueue = [];
    push(r);
  },
  start(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    const n = online(r).length;
    if (n < 3) return err(ws, 'Es braucht mindestens 3 Spieler.');
    if (!r.images.length) return err(ws, 'Erst Bilder laden.');
    r.cards = [...(r.set.family ? FAMILY : []), ...(r.set.adult ? ADULT : []), ...r.custom];
    if (r.cards.length < n * HAND + 10) return err(ws, 'Zu wenig Textkarten. Bitte ein Kartendeck einschalten.');
    r.deck = shuffle(r.cards.map((_, i) => i)); r.discard = [];
    r.imgQueue = shuffle(r.images.slice());
    for (const q of r.players) { q.score = 0; q.hand = []; }
    r.round = 0; r.over = false; r.subs = new Map();
    r.judge = r.players[crypto.randomInt(r.players.length)].id;
    startRound(r);
    push(r);
  },
  play(ws, m, r, p) {
    if (r.phase !== 'play' || p.id === r.judge || r.subs.has(p.id)) return;
    const i = p.hand.indexOf(m.card);
    if (i < 0) return;
    p.hand.splice(i, 1);
    r.subs.set(p.id, m.card);
    if (!waiting(r).length) reveal(r);
    push(r);
  },
  reveal(ws, m, r, p) {
    if (r.phase !== 'play' || (p.id !== r.judge && p.id !== r.host)) return;
    if (!reveal(r)) return err(ws, 'Es liegt noch keine Karte.');
    push(r);
  },
  skipImage(ws, m, r, p) {
    if (r.phase !== 'play' || (p.id !== r.judge && p.id !== r.host)) return;
    if (r.subs.size) return err(ws, 'Es wurden schon Karten gelegt.');
    nextImage(r);
    push(r);
  },
  pick(ws, m, r, p) {
    if (r.phase !== 'judge' || p.id !== r.judge) return;
    const s = r.table[m.idx];
    if (!s) return;
    r.winner = s.pid;
    const w = byId(r, s.pid);
    if (w) { w.score++; if (w.score >= r.set.goal) r.over = true; }
    r.phase = 'result';
    push(r);
  },
  next(ws, m, r, p) {
    if (r.phase === 'lobby' || r.over) return;
    const boss = p.id === r.host;
    if (r.phase === 'result' ? !(boss || p.id === r.judge) : !boss) return;
    if (r.phase === 'play') for (const [pid, c] of r.subs) { const q = byId(r, pid); if (q) q.hand.push(c); r.subs.delete(pid); }
    startRound(r);
    push(r);
  },
  toLobby(ws, m, r, p) {
    if (p.id !== r.host) return;
    toLobby(r);
    push(r);
  },
  kick(ws, m, r, p) {
    if (p.id !== r.host) return;
    const q = byId(r, m.pid);
    if (!q || q === p) return;
    if (q.ws) { send(q.ws, { t: 'gone' }); q.ws.room = q.ws.player = null; }
    removePlayer(r, q);
    push(r);
  },
};
function join(ws, r, name) {
  let n = name, k = 2;
  while (r.players.some((q) => q.name.toLowerCase() === n.toLowerCase())) n = `${name} ${k++}`;
  const p = { id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(12).toString('hex'), name: n, score: 0, hand: [], ws };
  r.players.push(p);
  if (!r.host) r.host = p.id;
  ws.room = r; ws.player = p;
  if (r.phase !== 'lobby') fill(r, p);
  send(ws, { t: 'joined', code: r.code, pid: p.id, key: p.key });
  push(r);
}

/* ---------- HTTP + WebSocket ---------- */
const page = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/health')) { res.writeHead(200); return res.end('ok'); }
  fs.readFile(page, (e, buf) => {
    if (e) { res.writeHead(500); return res.end('index.html fehlt'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 512 * 1024 });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'ping') return send(ws, { t: 'pong' });
    const fn = Object.prototype.hasOwnProperty.call(H, m.t) && H[m.t];
    if (!fn) return;
    const pre = ['create', 'join', 'rejoin', 'leave'].includes(m.t);
    if (!pre && (!ws.room || !rooms.has(ws.room.code))) return;
    if ((m.t === 'create' || m.t === 'join') && ws.room) return;
    try {
      const out = pre ? fn(ws, m) : fn(ws, m, ws.room, ws.player);
      if (out && out.catch) out.catch(() => {});
    } catch (e) { console.error(e); }
  });
  ws.on('close', () => {
    const { room: r, player: p } = ws;
    if (!r || !p || p.ws !== ws) return;
    p.ws = null;
    if (r.host === p.id && online(r).length) r.host = online(r)[0].id;
    // im Spiel bleibt der Platz erhalten, damit man wieder reinkommt
    if (r.phase === 'play' && r.judge !== p.id && !waiting(r).length && r.subs.size) reveal(r);
    push(r);
  });
});
// leere Raeume nach 30 Minuten wegraeumen
setInterval(() => {
  for (const r of rooms.values()) if (!online(r).length && Date.now() - r.idle > 30 * 60000) rooms.delete(r.code);
}, 60000);

server.listen(PORT, () => console.log('Memster läuft auf Port ' + PORT));
