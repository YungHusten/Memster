// Memster - Meme-Partyspiel. Ein Server fuer alles: liefert die Seite aus und
// haelt die Raeume per WebSocket zusammen. Start: npm install && npm start
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const DECKS = require('./cards.js');

const PORT = process.env.PORT || 3000;
const HAND = 5; // Meme-Bilder auf der Hand
const MAX_IMAGES = 20000;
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
async function fetchMemegen() {
  const j = await getJson('https://api.memegen.link/templates');
  return j.map((t) => t.blank).filter(Boolean);
}
// Reddit: jede Anfrage nimmt zufaellig gemischte Listen und merkt sich pro Raum, wie weit sie
// schon gelesen wurden. So kommt bei jedem Nachladen etwas Neues.
const BIG = ['top|t=all', 'top|t=year', 'top|t=month', 'new|', 'hot|', 'controversial|t=all', 'controversial|t=year'];
const SMALL = ['top|t=week', 'top|t=day', 'rising|'];
// In Vorlagen-Subreddits gezielt nur Beitraege mit der Markierung "Template" suchen
const SEARCH = ['new', 'top', 'relevance', 'comments'].map((x) => 'search|q=flair%3ATemplate&restrict_sr=1&t=all&sort=' + x);
// Bilder eines Beitrags: direktes Bild oder alle Bilder einer Galerie
function picsOf(d) {
  const out = [];
  if (!d || d.over_18 || d.stickied) return out;
  // Beitraege, die nur nach einer Vorlage fragen, sind selbst fertige Memes: auslassen
  if (/request|anfrage/i.test((d.link_flair_text || '') + ' ' + (d.title || ''))) return out;
  if (/\.(jpe?g|png|webp)$/i.test(d.url || '')) out.push(d.url);
  else if (d.is_gallery && d.media_metadata) {
    for (const k of Object.keys(d.media_metadata)) {
      const m = d.media_metadata[k];
      const x = m && m.status === 'valid' && m.e === 'Image' && /^image\/(jpe?g|png|webp)$/.exec(m.m || '');
      if (x && /^[A-Za-z0-9]+$/.test(k)) out.push('https://i.redd.it/' + k + '.' + x[1]);
    }
  }
  return out;
}
// Pro Abruf wird ein zufaelliger Subreddit und eine zufaellige Liste gewaehlt.
// Ergebnis: Map Subreddit -> neue Bild-Adressen.
async function fetchReddit(r, subs, want) {
  const out = new Map();
  let total = 0, errors = 0;
  const listsFor = (sub) => [...(/template/i.test(sub) ? SEARCH : []), ...BIG, ...BIG, ...SMALL]
    .filter((l) => r.cursors[sub + '|' + l] !== null);
  for (let reqs = 0; reqs < 14 && total < want && errors < 3; reqs++) {
    const live = subs.filter((x) => !r.deadSub[x] && listsFor(x).length);
    if (!live.length) break;
    const sub = live[crypto.randomInt(live.length)], ls = listsFor(sub);
    const l = ls[crypto.randomInt(ls.length)], key = sub + '|' + l, [p, q] = l.split('|');
    try {
      const j = await getJson(`https://www.reddit.com/r/${sub}/${p}.json?limit=100&raw_json=1&${q}&after=${r.cursors[key] || ''}`);
      for (const c of j.data.children) for (const u of picsOf(c.data)) {
        if (r.imgSet.has(u)) continue;
        if (!out.has(sub)) out.set(sub, new Set());
        if (!out.get(sub).has(u)) { out.get(sub).add(u); total++; }
      }
      r.cursors[key] = j.data.after || null;
      errors = 0;
    } catch (e) {
      errors++;
      if (/HTTP 40[34]/.test(e.message)) r.deadSub[sub] = 1;
    }
  }
  if (!total) {
    for (const sub of shuffle(subs.slice()).slice(0, 6)) {
      try {
        const j = await getJson(`https://meme-api.com/gimme/${sub}/50`);
        for (const m of j.memes || []) {
          if (m.nsfw || !/\.(jpe?g|png|webp)$/i.test(m.url) || /request/i.test(m.title || '')) continue;
          if (!out.has(sub)) out.set(sub, new Set());
          out.get(sub).add(m.url);
        }
      } catch (e) { /* naechster */ }
    }
  }
  return out;
}

/* ---------- Raum ---------- */
const EMOJI = ['😂', '💀', '🤨', '🔥', '😬', '👏'];
const TIMERS = [0, 20, 30, 45, 60, 90, 120];
const newStats = () => ({ first: 0, last: 0, slow: 0, toss: 0, given: 0, got: {}, jokerWin: 0, jokerFail: 0, streak: 0, skips: 0 });
function makeRoom() {
  const r = {
    code: newCode(), players: [], host: null, phase: 'lobby',
    set: { family: true, adult: false, goal: 7, tv: false, timer: 0, twist: true, special: true }, tvs: new Set(),
    images: [], src: [], gone: new Set(), packs: new Map(), cursors: {}, deadSub: {},
    imgSet: new Set(), imgQueue: [], imgDiscard: [],
    cards: [], deck: [], discard: [],
    round: 0, judge: null, caption: null, tossed: new Set(), subs: new Map(), table: [], winner: null, over: false,
    mode: 'img', center: null, jokers: new Set(), shown: 0, open: new Set(), last: -1, history: [], titles: null,
    force: null, lastText: false, special: null, steal: new Map(), streakPid: null, streakN: 0, timerH: null, deadline: 0,
    idle: Date.now(),
  };
  rooms.set(r.code, r);
  return r;
}
const online = (r) => r.players.filter((p) => p.ws);
// allein im Raum (zum Testen): der einzige Spieler legt und richtet selbst
const solo = (r) => online(r).length === 1;
const byId = (r, id) => r.players.find((p) => p.id === id);
const cleanText = (c, max) => String(c == null ? '' : c).replace(/\s+/g, ' ').trim().slice(0, max);
// Finale: wer einen Punkt vor dem Sieg steht, bekommt ein Bild weniger
const handSize = (r, p) => HAND - (r.set.goal > 1 && p.score >= r.set.goal - 1 ? 1 : 0);

/* Zeitschaltung: Startzaehler und Zeitlimit pro Runde */
function clearTimer(r) {
  if (r.timerH) clearTimeout(r.timerH);
  r.timerH = null; r.deadline = 0;
}
function setTimer(r, ms, fn) {
  clearTimer(r);
  r.deadline = Date.now() + ms;
  r.timerH = setTimeout(() => {
    r.timerH = null; r.deadline = 0;
    if (!rooms.has(r.code)) return;
    try { fn(); } catch (e) { console.error(e); }
    if (rooms.has(r.code)) push(r);
  }, ms);
}

function view(r, p) {
  const open = r.phase === 'judge' || r.phase === 'result';
  const text = r.mode === 'text';
  return {
    t: 'state', code: r.code, phase: r.phase, you: p ? p.id : null, host: r.host, tvs: r.tvs.size,
    players: r.players.map((q) => ({ id: q.id, name: q.name, score: q.score, on: !!q.ws, done: r.subs.has(q.id), ready: !!q.ready })),
    set: r.set, imgs: live(r), packs: [...r.packs], custom: r.players.reduce((n, q) => n + q.sentences.length, 0),
    sizes: { family: FAMILY.length, adult: ADULT.length }, emoji: EMOJI, timers: TIMERS,
    left: r.deadline ? Math.max(0, r.deadline - Date.now()) : 0,
    round: r.round, judge: r.judge, solo: solo(r), mode: r.mode,
    // Blindflug: der Satz bleibt verdeckt, bis alle gelegt haben
    caption: text || r.caption === null || (r.special === 'blind' && r.phase === 'play') ? null : r.cards[r.caption],
    special: r.special, stolen: p && r.steal.get(p.id) || null,
    center: text && r.center !== null ? r.images[r.center] : null,
    tossed: p ? r.tossed.has(p.id) : false, hand_size: HAND,
    hand: p ? p.hand.map((id) => ({ id, url: r.images[id] })) : [],
    stolenId: p && r.steal.get(p.id) ? r.steal.get(p.id).got : null,
    played: p ? r.subs.has(p.id) : false,
    joker: p ? !!p.joker : false, jokerSet: p ? r.jokers.has(p.id) : false,
    finale: p ? r.phase !== 'lobby' && handSize(r, p) < HAND : false,
    sentences: p ? p.sentences : [],
    shown: r.open.size, last: r.last,
    table: open ? r.table.map((s, i) => {
      // noch nicht aufgedeckte Karten verraten nichts
      if (r.phase === 'judge' && !r.open.has(i)) return { hidden: true };
      const o = text ? { text: s.card } : { url: r.images[s.card] };
      if (r.jokers.has(s.pid)) o.joker = true;
      if (r.phase === 'result') { const q = byId(r, s.pid); o.name = q ? q.name : '?'; o.win = s.pid === r.winner; }
      return o;
    }) : null,
    winner: r.winner, over: r.over,
    history: r.over ? r.history : null, titles: r.over ? r.titles : null,
  };
}
function push(r) {
  r.idle = Date.now();
  for (const p of r.players) if (p.ws) send(p.ws, view(r, p));
  if (r.tvs.size) { const v = view(r, null); for (const t of r.tvs) send(t, v); }
}
function bcast(r, o) {
  for (const p of r.players) if (p.ws) send(p.ws, o);
  for (const t of r.tvs) send(t, o);
}
function dropRoom(r) {
  clearTimer(r);
  for (const t of r.tvs) { send(t, { t: 'gone' }); t.tvRoom = null; }
  rooms.delete(r.code);
}
const live = (r) => r.images.length - r.gone.size;
function addImages(r, urls, source) {
  const name = String(source || '').replace(/[^\w+/ .\-äöüÄÖÜß]/g, '').trim().slice(0, 40) || 'Sonstige';
  let n = 0;
  for (const u of urls) {
    if (live(r) >= MAX_IMAGES) break;
    if (!okUrl(u) || r.imgSet.has(u)) continue;
    r.imgSet.add(u); r.images.push(u); r.src.push(name); n++;
    if (r.phase !== 'lobby') r.imgQueue.push(r.images.length - 1);
  }
  if (n) r.packs.set(name, (r.packs.get(name) || 0) + n);
  if (n && r.phase !== 'lobby') shuffle(r.imgQueue);
  return n;
}
// Bilder entfernen: die Nummer bleibt vergeben, das Bild wird nur nie mehr gezogen
function dropImages(r, ids) {
  let n = 0;
  for (const id of ids) {
    if (r.gone.has(id) || r.images[id] === undefined) continue;
    r.gone.add(id); r.imgSet.delete(r.images[id]); n++;
    const c = r.packs.get(r.src[id]) - 1;
    if (c > 0) r.packs.set(r.src[id], c); else r.packs.delete(r.src[id]);
  }
  if (n && r.phase !== 'lobby') {
    for (const p of r.players) {
      const keep = p.hand.filter((id) => !r.gone.has(id));
      let lost = p.hand.length - keep.length;
      p.hand = keep;
      while (lost-- > 0) { const c = drawImg(r); if (c === undefined) break; p.hand.push(c); }
    }
    if (r.center !== null && r.gone.has(r.center) && r.phase === 'play') { const c = drawImg(r); r.center = c === undefined ? null : c; }
  }
  return n;
}
function canDrop(ws, r, count) {
  if (r.phase === 'lobby') return true;
  if (live(r) - count >= online(r).length * (HAND + 2)) return true;
  err(ws, 'Im laufenden Spiel müssen genug Bilder übrig bleiben. Erst neue laden.');
  return false;
}
function drawImg(r) {
  for (;;) {
    if (!r.imgQueue.length) {
      if (!r.imgDiscard.length) return undefined;
      r.imgQueue = shuffle(r.imgDiscard); r.imgDiscard = [];
    }
    const c = r.imgQueue.pop();
    if (!r.gone.has(c)) return c;
  }
}
function fill(r, p) {
  const want = handSize(r, p);
  while (p.hand.length < want) {
    const c = drawImg(r);
    if (c === undefined) break;
    p.hand.push(c);
  }
}
function nextCaption(r) {
  if (r.caption !== null) r.discard.push(r.caption);
  if (!r.deck.length) { r.deck = shuffle(r.discard); r.discard = []; }
  const c = r.deck.pop();
  r.caption = c === undefined ? null : c;
}
function armTimer(r) {
  if (r.set.timer > 0) setTimer(r, r.set.timer * 1000 * (r.mode === 'text' ? 2 : 1), () => timeUp(r));
  else clearTimer(r);
}
// Zeit abgelaufen: wer noch nichts gelegt hat, bekommt ein zufaelliges Bild von der Hand gelegt
function timeUp(r) {
  if (r.phase !== 'play') return;
  for (const p of waiting(r)) {
    p.st.slow++;
    if (r.mode === 'img' && p.hand.length) r.subs.set(p.id, p.hand.splice(crypto.randomInt(p.hand.length), 1)[0]);
  }
  if (!reveal(r)) startRound(r);
}
function startRound(r) {
  clearTimer(r);
  for (const s of r.subs.values()) if (typeof s === 'number') r.imgDiscard.push(s);
  if (r.center !== null) { r.imgDiscard.push(r.center); r.center = null; }
  r.subs = new Map(); r.table = []; r.winner = null; r.tossed = new Set(); r.jokers = new Set(); r.shown = 0;
  const on = online(r);
  if (on.length < 1) { toLobby(r); return; }
  // naechster Richter in Sitzreihenfolge, der online ist
  let i = r.players.findIndex((p) => p.id === r.judge);
  for (let k = 0; k < r.players.length; k++) {
    i = (i + 1) % r.players.length;
    if (r.players[i].ws) break;
  }
  r.judge = r.players[i].id;
  for (const p of r.players) fill(r, p);
  // Umgedrehte Runde: ein Bild liegt in der Mitte, alle tippen einen Satz dazu.
  // Ab und zu von selbst (nie zweimal hintereinander) oder vom Gastgeber angesetzt.
  // Sonderrunden: Blindflug (Satz verdeckt) und Diebstahl (jeder klaut dem Nachbarn ein Bild).
  let kind = r.force;
  if (!kind && r.round >= 2 && !r.lastText) {
    const opts = [...(r.set.twist ? ['text'] : []), ...(r.set.special ? ['blind', 'steal'] : [])];
    if (opts.length && crypto.randomInt(4) === 0) kind = opts[crypto.randomInt(opts.length)];
  }
  let text = kind === 'text';
  if (text) { const c = drawImg(r); if (c === undefined) text = false; else r.center = c; }
  r.force = null; r.mode = text ? 'text' : 'img';
  r.special = !text && (kind === 'blind' || kind === 'steal') ? kind : null;
  r.steal = new Map();
  if (r.special === 'steal' && !doSteal(r)) r.special = null;
  r.lastText = text || !!r.special;
  if (!text) nextCaption(r);
  r.round++;
  r.phase = 'play';
  armTimer(r);
}
// Diebstahl: jeder Mitspieler zieht gleichzeitig ein zufaelliges Bild aus der Hand seines linken Nachbarn
function doSteal(r) {
  const alone = solo(r);
  const ps = r.players.filter((p) => p.ws && (alone || p.id !== r.judge) && p.hand.length);
  if (ps.length < 2) return false;
  const taken = ps.map((p) => p.hand.splice(crypto.randomInt(p.hand.length), 1)[0]);
  ps.forEach((p, i) => {
    const from = (i + ps.length - 1) % ps.length, to = (i + 1) % ps.length;
    p.hand.push(taken[from]);
    r.steal.set(p.id, { got: taken[from], from: ps[from].name, lost: r.images[taken[i]], to: ps[to].name });
  });
  return true;
}
function waiting(r) {
  const alone = solo(r);
  return online(r).filter((p) => (alone || p.id !== r.judge) && !r.subs.has(p.id) && (r.mode === 'text' || p.hand.length));
}
function reveal(r) {
  if (!r.subs.size) return false;
  clearTimer(r);
  r.table = shuffle([...r.subs].map(([pid, card]) => ({ pid, card })));
  r.open = new Set(); r.last = -1; // der Richter deckt einzeln auf, in beliebiger Reihenfolge
  r.phase = 'judge';
  return true;
}
function toLobby(r) {
  clearTimer(r);
  r.phase = 'lobby'; r.round = 0; r.judge = null; r.caption = null; r.tossed = new Set();
  r.subs = new Map(); r.table = []; r.winner = null; r.over = false;
  r.mode = 'img'; r.center = null; r.jokers = new Set(); r.shown = 0; r.force = null; r.lastText = false; r.special = null; r.steal = new Map();
  for (const p of r.players) { p.score = 0; p.hand = []; p.ready = false; }
}
function removePlayer(r, p) {
  r.players = r.players.filter((q) => q !== p);
  r.imgDiscard.push(...p.hand);
  if (r.subs.has(p.id)) { const s = r.subs.get(p.id); if (typeof s === 'number') r.imgDiscard.push(s); r.subs.delete(p.id); }
  if (!r.players.length) { dropRoom(r); return; }
  if (r.host === p.id) r.host = (online(r)[0] || r.players[0]).id;
  afterLeave(r, p.id);
}
function afterLeave(r, pid) {
  if (r.phase === 'lobby') return;
  if (online(r).length < 1) { toLobby(r); return; }
  if (r.phase === 'countdown') { checkReady(r); return; }
  if (r.phase === 'play' && r.judge !== pid && !waiting(r).length && r.subs.size) reveal(r);
}
// Spielstart: nach dem Startzaehler oder sobald alle "Fertig" gedrueckt haben
function checkReady(r) {
  if (r.phase === 'countdown' && online(r).every((q) => q.ready)) { clearTimer(r); begin(r); }
}
function begin(r) {
  const own = [];
  for (const q of r.players) own.push(...q.sentences);
  r.cards = [...(r.set.family ? FAMILY : []), ...(r.set.adult ? ADULT : []), ...new Set(own)];
  const n = online(r).length, host = byId(r, r.host);
  let problem = '';
  if (r.cards.length < 10) problem = 'Zu wenig Sätze. Bitte ein Kartendeck einschalten.';
  else if (live(r) < n * (HAND + 2)) problem = 'Zu wenig Bilder. Bitte Bilder laden.';
  if (problem || !n) { toLobby(r); if (host) err(host.ws, problem); return; }
  r.deck = shuffle(r.cards.map((_, i) => i)); r.discard = []; r.caption = null;
  r.imgQueue = shuffle(r.images.map((_, i) => i).filter((i) => !r.gone.has(i))); r.imgDiscard = [];
  for (const q of r.players) { q.score = 0; q.hand = []; q.joker = true; q.st = newStats(); q.ready = false; }
  r.round = 0; r.over = false; r.subs = new Map(); r.center = null; r.history = []; r.titles = null;
  r.streakPid = null; r.streakN = 0; r.lastText = false;
  r.judge = r.players[crypto.randomInt(r.players.length)].id;
  startRound(r);
}
// Zwoelf Titel fuer die Siegerehrung; vergeben wird nur, was jemand wirklich geschafft hat
function makeTitles(r) {
  const out = [];
  const top = (fn) => { let best = null, bv = 0; for (const p of r.players) { const v = fn(p); if (v > bv) { bv = v; best = p; } } return best && { p: best, v: bv }; };
  const add = (title, desc, x) => { if (x) out.push({ title, desc: desc(x.v), name: x.p.name }); };
  add('Meme-Gottheit', (v) => `${v} Punkte und der Sieg`, top((p) => p.score));
  add('Lachmuskel-Terrorist', (v) => `${v}× 😂 kassiert`, top((p) => p.st.got['😂'] || 0));
  add('Totengräber', (v) => `${v}× 💀 kassiert`, top((p) => p.st.got['💀'] || 0));
  add('Brandstifter', (v) => `${v}× 🔥 kassiert`, top((p) => p.st.got['🔥'] || 0));
  add('Schnellschuss', (v) => `${v}× als Erster gelegt`, top((p) => p.st.first));
  add('Zeitlupe', () => 'hat am häufigsten alle warten lassen', top((p) => p.st.last + 2 * p.st.slow));
  add('Mülltonne', (v) => `${v} Bilder weggeworfen`, top((p) => p.st.toss));
  add('Zocker', () => 'Joker gesetzt und abgeräumt', top((p) => p.st.jokerWin));
  add('Verzockt', () => 'Joker gesetzt und versenkt', top((p) => p.st.jokerFail));
  add('Applaus-Maschine', (v) => `${v} Reaktionen verteilt`, top((p) => p.st.given));
  add('Serientäter', (v) => `${v} Runden in Folge gewonnen`, top((p) => (p.st.streak >= 2 ? p.st.streak : 0)));
  add('Dabei sein ist alles', () => 'null Punkte, volle Würde', top((p) => (p.score === 0 ? 1 : 0)));
  return out;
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
  // Fernseher: schaut nur zu, belegt keinen Spielerplatz
  tv(ws, m) {
    const r = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!r) { err(ws, 'Diesen Raum gibt es nicht (mehr).'); return send(ws, { t: 'gone' }); }
    if (ws.tvRoom) ws.tvRoom.tvs.delete(ws);
    ws.tvRoom = r; r.tvs.add(ws);
    push(r);
  },
  tvOff(ws) {
    const r = ws.tvRoom;
    if (!r) return;
    r.tvs.delete(ws); ws.tvRoom = null;
    send(ws, { t: 'gone' });
    if (rooms.has(r.code)) push(r);
  },
  tvMode(ws, m, r, p) {
    if (p.id !== r.host) return;
    r.set.tv = !!m.on;
    push(r);
  },
  settings(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    r.set.family = !!m.family; r.set.adult = !!m.adult; r.set.twist = !!m.twist; r.set.special = !!m.special;
    const g = parseInt(m.goal, 10);
    if (g >= 3 && g <= 20) r.set.goal = g;
    const t = parseInt(m.timer, 10);
    if (TIMERS.includes(t)) r.set.timer = t;
    push(r);
  },
  // eigene Saetze: jeder Spieler, in der Lobby und waehrend des Startzaehlers.
  // Bewusst ohne Rundruf, damit beim Tippen niemandem die Anzeige neu aufgebaut wird.
  mySentences(ws, m, r, p) {
    if ((r.phase !== 'lobby' && r.phase !== 'countdown') || !Array.isArray(m.cards)) return;
    p.sentences = m.cards.slice(0, 30).map((c) => cleanText(c, 140)).filter(Boolean).slice(0, 10);
  },
  ready(ws, m, r, p) {
    if (r.phase !== 'countdown') return;
    if (Array.isArray(m.cards)) H.mySentences(ws, m, r, p);
    p.ready = true;
    checkReady(r);
    push(r);
  },
  addImages(ws, m, r, p) {
    if (p.id !== r.host || !Array.isArray(m.urls)) return;
    const n = addImages(r, m.urls.slice(0, 2000), m.source);
    if (!m.quiet) send(ws, { t: 'info', msg: n ? `${n} neue Bilder geladen.` : 'Keine neuen Bilder dabei.' });
    push(r);
  },
  async fetchImages(ws, m, r, p) {
    if (p.id !== r.host) return;
    try {
      let n = 0;
      if (m.source === 'imgflip') { const u = await fetchImgflip(); if (rooms.has(r.code)) n = addImages(r, u, 'Vorlagen'); }
      else if (m.source === 'memegen') { const u = await fetchMemegen(); if (rooms.has(r.code)) n = addImages(r, u, 'Vorlagen'); }
      else {
        const subs = [...new Set(String(m.sub || '').split('+').filter((x) => /^[A-Za-z0-9_]{2,30}$/.test(x)))].slice(0, 80);
        if (!subs.length) return err(ws, 'Ungültiger Subreddit-Name.');
        const got = await fetchReddit(r, subs, Math.min(parseInt(m.want, 10) || 100, 800));
        if (!rooms.has(r.code)) return;
        for (const [sub, set] of got) n += addImages(r, shuffle([...set]), 'r/' + sub);
      }
      if (!rooms.has(r.code)) return;
      send(ws, { t: 'info', msg: n ? `${n} neue Bilder geladen.` : 'Keine neuen Bilder gefunden.' });
      push(r);
    } catch (e) {
      err(ws, 'Bilder konnten nicht geladen werden. Später noch mal versuchen.');
    }
  },
  // Bilder verwalten (nur Gastgeber)
  listImages(ws, m, r, p) {
    if (p.id !== r.host) return;
    const pack = String(m.pack || ''), items = [];
    let i = Number.isInteger(m.after) ? m.after + 1 : 0, more = false;
    for (; i < r.images.length; i++) {
      if (r.src[i] !== pack || r.gone.has(i)) continue;
      if (items.length >= 40) { more = true; break; }
      items.push({ id: i, url: r.images[i] });
    }
    send(ws, { t: 'images', pack, first: !Number.isInteger(m.after), items, more });
  },
  delImage(ws, m, r, p) {
    if (p.id !== r.host || !Number.isInteger(m.id) || !canDrop(ws, r, 1)) return;
    if (dropImages(r, [m.id])) push(r);
  },
  delPack(ws, m, r, p) {
    if (p.id !== r.host) return;
    const ids = [];
    for (let i = 0; i < r.images.length; i++) if (r.src[i] === m.pack && !r.gone.has(i)) ids.push(i);
    if (!ids.length || !canDrop(ws, r, ids.length)) return;
    dropImages(r, ids);
    push(r);
  },
  clearImages(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    r.images = []; r.src = []; r.gone = new Set(); r.packs = new Map(); r.cursors = {}; r.deadSub = {};
    r.imgSet = new Set(); r.imgQueue = []; r.imgDiscard = [];
    push(r);
  },
  // Start: die anderen bekommen 15 Sekunden, um ihre Saetze fertig zu tippen oder "Fertig" zu druecken
  start(ws, m, r, p) {
    if (p.id !== r.host || r.phase !== 'lobby') return;
    const n = online(r).length;
    const need = n * (HAND + 2);
    if (live(r) < need) return err(ws, `Zu wenig Bilder: mindestens ${need} nötig. Bitte Bilder laden.`);
    if (Array.isArray(m.cards)) H.mySentences(ws, m, r, p);
    for (const q of r.players) q.ready = false;
    p.ready = true;
    if (n < 2) begin(r);
    else { r.phase = 'countdown'; setTimer(r, 15000, () => begin(r)); }
    push(r);
  },
  play(ws, m, r, p) {
    if (r.phase !== 'play' || (p.id === r.judge && !solo(r)) || r.subs.has(p.id)) return;
    let val;
    if (r.mode === 'text') {
      val = cleanText(m.text, 120);
      if (!val) return;
    } else {
      const i = p.hand.indexOf(m.card);
      if (i < 0) return;
      p.hand.splice(i, 1);
      val = m.card;
    }
    if (!r.subs.size) p.st.first++;
    r.subs.set(p.id, val);
    // Joker: einmal pro Spiel, zaehlt doppelt, wenn die Karte gewinnt
    if (m.joker && p.joker) { p.joker = false; r.jokers.add(p.id); }
    if (!waiting(r).length) { if (r.subs.size > 1) p.st.last++; reveal(r); }
    push(r);
  },
  // ein Bild pro Runde wegwerfen, das neue gibt es zur naechsten Runde
  toss(ws, m, r, p) {
    if (r.phase !== 'play' || r.tossed.has(p.id)) return;
    const i = p.hand.indexOf(m.card);
    if (i < 0) return;
    r.imgDiscard.push(p.hand.splice(i, 1)[0]);
    r.tossed.add(p.id); // Ersatz kommt erst beim Auffuellen zur naechsten Runde
    p.st.toss++;
    push(r);
  },
  reveal(ws, m, r, p) {
    if (r.phase !== 'play' || (p.id !== r.judge && p.id !== r.host)) return;
    if (!reveal(r)) return err(ws, 'Es liegt noch nichts.');
    push(r);
  },
  // Richter tauscht die Mitte: neuer Satz bzw. in der umgedrehten Runde ein neues Bild
  skipCard(ws, m, r, p) {
    if (r.phase !== 'play' || (p.id !== r.judge && p.id !== r.host)) return;
    if (r.subs.size) return err(ws, 'Es wurde schon gelegt.');
    if (r.mode === 'text') {
      const c = drawImg(r);
      if (c !== undefined) { if (r.center !== null) r.imgDiscard.push(r.center); r.center = c; }
    } else nextCaption(r);
    p.st.skips++;
    armTimer(r);
    push(r);
  },
  force(ws, m, r, p) {
    const names = { text: 'umgedreht', blind: 'ein Blindflug', steal: 'ein Diebstahl' };
    if (p.id !== r.host || r.phase === 'lobby' || r.phase === 'countdown' || !names[m.kind]) return;
    r.force = m.kind;
    send(ws, { t: 'info', msg: 'Die nächste Runde wird ' + names[m.kind] + '.' });
  },
  flip(ws, m, r, p) {
    if (r.phase !== 'judge' || p.id !== r.judge) return;
    if (!Number.isInteger(m.idx) || !r.table[m.idx] || r.open.has(m.idx)) return;
    r.open.add(m.idx); r.last = m.idx;
    push(r);
  },
  // Reaktionen auf aufgedeckte Karten: fliegen bei allen und am Fernseher ueber das Bild
  react(ws, m, r, p) {
    if (r.phase !== 'judge' && r.phase !== 'result') return;
    const s = Number.isInteger(m.idx) ? r.table[m.idx] : null;
    if (!s || (r.phase === 'judge' && !r.open.has(m.idx)) || !EMOJI.includes(m.e)) return;
    const now = Date.now();
    if (now - (p.lastReact || 0) < 300) return;
    p.lastReact = now;
    p.st.given++;
    const o = byId(r, s.pid);
    if (o && o !== p) o.st.got[m.e] = (o.st.got[m.e] || 0) + 1;
    bcast(r, { t: 'react', idx: m.idx, e: m.e, name: p.name });
  },
  pick(ws, m, r, p) {
    if (r.phase !== 'judge' || p.id !== r.judge || r.open.size < r.table.length) return;
    const s = r.table[m.idx];
    if (!s) return;
    r.winner = s.pid;
    const w = byId(r, s.pid), joker = r.jokers.has(s.pid);
    if (w) {
      w.score += joker ? 2 : 1;
      r.streakN = r.streakPid === w.id ? r.streakN + 1 : 1; r.streakPid = w.id;
      w.st.streak = Math.max(w.st.streak, r.streakN);
      if (w.score >= r.set.goal) r.over = true;
    }
    for (const pid of r.jokers) { const q = byId(r, pid); if (q) { if (pid === s.pid) q.st.jokerWin++; else q.st.jokerFail++; } }
    // Bestenliste: Satz und Bild jeder gewonnenen Runde
    const text = r.mode === 'text';
    r.history.push({
      round: r.round, name: w ? w.name : '?', joker, rev: text,
      text: text ? s.card : (r.caption === null ? '' : r.cards[r.caption]),
      url: text ? (r.center === null ? null : r.images[r.center]) : r.images[s.card],
    });
    if (r.history.length > 80) r.history.shift();
    if (r.over) r.titles = makeTitles(r);
    r.phase = 'result';
    push(r);
  },
  next(ws, m, r, p) {
    if (r.phase === 'lobby' || r.phase === 'countdown' || r.over) return;
    const boss = p.id === r.host;
    if (r.phase === 'result' ? !(boss || p.id === r.judge) : !boss) return;
    if (r.phase === 'play') {
      // abgebrochene Runde: gelegte Bilder und Joker gehen zurueck
      for (const [pid, c] of r.subs) {
        const q = byId(r, pid);
        if (q && typeof c === 'number') q.hand.push(c);
        if (q && r.jokers.has(pid)) q.joker = true;
        r.subs.delete(pid);
      }
    }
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
  const p = { id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(12).toString('hex'), name: n, score: 0, hand: [], ws,
    sentences: [], ready: false, joker: true, st: newStats() };
  r.players.push(p);
  if (!r.host) r.host = p.id;
  ws.room = r; ws.player = p;
  if (r.phase !== 'lobby' && r.phase !== 'countdown') fill(r, p);
  send(ws, { t: 'joined', code: r.code, pid: p.id, key: p.key });
  push(r);
}

/* ---------- HTTP + WebSocket ---------- */
const page = path.join(__dirname, 'index.html');
// App-Icons und Manifest stecken direkt hier drin, damit keine Extra-Dateien noetig sind
const ICON192 = Buffer.from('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', 'base64');
const ICON512 = Buffer.from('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', 'base64');
const MANIFEST = JSON.stringify({
  name: 'Memster', short_name: 'Memster', description: 'Meme-Partyspiel mit Raumcode',
  start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: '#14121f', theme_color: '#14121f', lang: 'de',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
  ],
});
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/health') { res.writeHead(200); return res.end('ok'); }
  if (url === '/manifest.json') { res.writeHead(200, { 'Content-Type': 'application/manifest+json' }); return res.end(MANIFEST); }
  if (url === '/icon-192.png' || url === '/icon-512.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(url === '/icon-192.png' ? ICON192 : ICON512);
  }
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
    const pre = ['create', 'join', 'rejoin', 'leave', 'tv', 'tvOff'].includes(m.t);
    if (!pre && (!ws.room || !rooms.has(ws.room.code))) return;
    if ((m.t === 'create' || m.t === 'join') && ws.room) return;
    try {
      const out = pre ? fn(ws, m) : fn(ws, m, ws.room, ws.player);
      if (out && out.catch) out.catch(() => {});
    } catch (e) { console.error(e); }
  });
  ws.on('close', () => {
    if (ws.tvRoom) { const t = ws.tvRoom; t.tvs.delete(ws); if (rooms.has(t.code)) push(t); }
    const { room: r, player: p } = ws;
    if (!r || !p || p.ws !== ws) return;
    p.ws = null;
    if (r.host === p.id && online(r).length) r.host = online(r)[0].id;
    // im Spiel bleibt der Platz erhalten, damit man wieder reinkommt
    if (r.phase === 'countdown') checkReady(r);
    else if (r.phase === 'play' && r.judge !== p.id && !waiting(r).length && r.subs.size) reveal(r);
    if (rooms.has(r.code)) push(r);
  });
});
// leere Raeume nach 30 Minuten wegraeumen
setInterval(() => {
  for (const r of rooms.values()) if (!online(r).length && Date.now() - r.idle > 30 * 60000) dropRoom(r);
}, 60000);

server.listen(PORT, () => console.log('Memster läuft auf Port ' + PORT));
