// X1 ONLINE — servidor autoritativo (Node 18+, sem dependências).
// Salas, lista pública em tempo real (SSE), matchmaking, detecção de desconexão,
// validação de pontos no servidor e entrega do próprio jogo (game.html).
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DUR = +process.env.X1_DUR || 60000;          // duração da partida (ms) — igual para os dois
const COUNT = 3000;         // contagem regressiva (ms)
const GRACE = 8000;         // tolerância de reconexão (ms)
const PTS = [10, 15, 25, 40, 80, 200];
const MAX_TARGET = 66;      // índices 0..66, um alvo a cada 900ms, vida de 2400ms
const MAX_ROOMS = 500, MAX_ROOMS_IP = 8;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ---- gerador determinístico dos alvos (idêntico ao do cliente) ----
function rn(sd, i, k) {
  let t = (sd + Math.imul(i + 1, 0x9e3779b1) + Math.imul(k + 1, 0x85ebca6b)) | 0;
  t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61);
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
}
function rarity(seed, i) { const q = rn(seed, i, 0) * 100; return q < 50 ? 0 : q < 75 ? 1 : q < 90 ? 2 : q < 97 ? 3 : q < 99.5 ? 4 : 5; }

// ---- estado ----
const rooms = new Map();     // code -> room
const cidRoom = new Map();   // cid  -> code   (um jogador = uma sala/partida)
const queue = [];            // matchmaking
const lobbyClients = new Set();
let lobbyDirty = false;

const now = () => Date.now();
const rid = n => crypto.randomBytes(n).toString('hex');
const clean = (s, n, d) => (String(s == null ? '' : s).replace(/[^\p{L}\p{N} _.!-]/gu, '').trim().slice(0, n)) || d;

function newCode() {
  for (let k = 0; k < 50; k++) {
    let c = ''; for (let i = 0; i < 4; i++) c += ALPHA[crypto.randomInt(ALPHA.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const status = r => r.state === 'play' ? 'em partida' : r.players.length >= 2 ? 'cheia' : 'aguardando';

function snap(r, msg) {
  return {
    now: now(), code: r.code, name: r.name, pub: r.pub, host: r.host, state: r.state, status: status(r),
    seed: r.seed, start: r.start, dur: r.dur, win: r.win, msg: msg || r.msg || '',
    players: r.players.map(p => ({ pid: p.pid, name: p.name, skin: p.skin, ready: p.ready, score: p.score, shots: p.shots, hits: p.hits, conn: p.conn > 0 }))
  };
}
function sse(res, data) { try { res.write('data: ' + JSON.stringify(data) + '\n\n'); } catch (e) { } }
function bcast(r, msg) { const s = snap(r, msg); for (const p of r.players) for (const res of p.res) sse(res, s); lobbyDirty = true; }
function listRooms() {
  return [...rooms.values()].filter(r => r.pub && r.state !== 'closed').map(r => ({
    code: r.code, name: r.name, n: r.players.length, players: r.players.map(p => p.name), status: status(r), joinable: r.state !== 'play' && r.players.length < 2
  })).sort((a, b) => (b.joinable - a.joinable) || a.name.localeCompare(b.name));
}

// ---- ciclo de vida da sala ----
function mkPlayer(b, ip) {
  return { pid: rid(4), tok: rid(12), cid: String(b.cid || rid(6)).slice(0, 40), ip, name: clean(b.name, 12, 'JOGADOR'), skin: Math.max(0, Math.min(255, b.skin | 0)), ready: false, score: 0, shots: 0, hits: [], lastShot: 0, conn: 0, dcAt: now(), res: new Set() };
}
function busy(cid) { // já está em partida ativa?
  const c = cidRoom.get(cid); if (!c) return false;
  const r = rooms.get(c); if (!r) { cidRoom.delete(cid); return false; }
  if (r.state === 'play') return true;
  const p = r.players.find(q => q.cid === cid); if (p) removePlayer(r, p, 'Jogador entrou em outra sala.');
  return false;
}
function addPlayer(r, p) { r.players.push(p); cidRoom.set(p.cid, r.code); }
function closeRoom(r, msg) {
  r.state = 'closed'; bcast(r, msg || 'Sala fechada.');
  for (const p of r.players) { cidRoom.delete(p.cid); for (const res of p.res) try { res.end(); } catch (e) { } }
  rooms.delete(r.code); lobbyDirty = true;
}
function removePlayer(r, p, msg) {
  r.players = r.players.filter(q => q !== p); cidRoom.delete(p.cid);
  for (const res of p.res) try { res.end(); } catch (e) { } p.res.clear();
  if (!r.players.length) { r.state = 'closed'; rooms.delete(r.code); lobbyDirty = true; return; }
  if (r.state === 'play') { finish(r, r.players[0].pid, msg || 'O rival saiu. Você venceu!'); }
  else { r.state = 'wait'; r.autostart = 0; r.players.forEach(q => q.ready = false); r.win = ''; }
  if (r.host === p.pid) r.host = r.players[0].pid;
  bcast(r, msg || 'O rival saiu da sala.');
}
function startMatch(r) {
  if (r.players.length < 2 || r.state === 'play') return;   // evita partida duplicada
  r.state = 'play'; r.autostart = 0; r.seed = crypto.randomInt(1, 2147483647); r.start = now() + COUNT; r.dur = DUR; r.win = ''; r.msg = '';
  for (const p of r.players) { p.ready = false; p.score = 0; p.shots = 0; p.hits = []; p.lastShot = 0; }
  bcast(r);
}
function finish(r, forced, msg) {
  if (r.state !== 'play') return;
  r.state = 'done';
  const [a, b] = r.players;
  r.win = forced || (!b ? (a ? a.pid : '') : a.score === b.score ? 'draw' : a.score > b.score ? a.pid : b.pid);
  r.players.forEach(p => p.ready = false);
  bcast(r, msg || '');
}

// ---- validação de ações (servidor é a fonte da verdade) ----
function act(r, p, type, b) {
  const t = now();
  if (type === 'ready') {
    if (b.skin != null) p.skin = Math.max(0, Math.min(255, b.skin | 0));
    if (r.state === 'play') return { err: 'Partida em andamento.' };
    if (r.players.length < 2) return { err: 'Aguardando o segundo jogador.' };
    p.ready = true; if (r.players.every(q => q.ready)) startMatch(r); else bcast(r);
    return { ok: 1 };
  }
  if (r.state !== 'play') return { ok: 0 };
  const e = t - r.start;
  if (type === 'shot') {
    if (e < 0 || e > r.dur + 300 || t - p.lastShot < 150) return { ok: 0 };   // cadência impossível = ignorado
    p.lastShot = t; p.shots++; return { ok: 1 };
  }
  if (type === 'hit') {
    const i = b.tid;
    if (!Number.isInteger(i) || i < 0 || i > MAX_TARGET) return { ok: 0 };
    if (e < i * 900 || e > i * 900 + 2400 + 800 || e > r.dur + 300) return { ok: 0 };  // alvo precisa estar na tela
    if (p.hits.includes(i) || p.hits.length >= p.shots) return { ok: 0 };                // sem acerto duplicado / sem tiro
    p.hits.push(i); p.score += PTS[rarity(r.seed, i)];                                   // pontos calculados aqui
    bcast(r); return { ok: 1 };
  }
  return { err: 'Ação inválida.' };
}

// ---- matchmaking ----
function tryMatch(me) {
  const i = queue.findIndex(q => q !== me && q.cid !== me.cid && !q.res && now() - q.seen < 6000);
  if (i < 0) return;
  const o = queue[i];
  const code = newCode(); if (!code) return;
  const r = { code, name: 'Partida rápida', pub: false, host: '', state: 'wait', players: [], seed: 0, start: 0, dur: DUR, win: '', msg: '', created: now(), autostart: now() + 6000 };
  for (const q of [o, me]) { const p = mkPlayer(q, q.ip); addPlayer(r, p); q.res = { code, pid: p.pid, tok: p.tok }; }
  r.host = r.players[0].pid; rooms.set(code, r);
}

// ---- HTTP ----
const HTML = path.join(__dirname, 'game.html');
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function sseOpen(res) { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.write('retry: 1500\n\n'); }

const ipRooms = ip => [...rooms.values()].filter(r => r.ip === ip).length;
function handle(a, b, ip, res) {
  if (a === 'queue') {
    if (busy(b.cid)) return send(res, 200, { err: 'Você já está em uma partida.' });
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].cid === b.cid) queue.splice(i, 1);
    const q = { ticket: rid(8), cid: String(b.cid || '').slice(0, 40), ip, name: b.name, skin: b.skin, seen: now(), res: null };
    if (!q.cid) return send(res, 200, { err: 'Identificação inválida.' });
    queue.push(q); tryMatch(q); return send(res, 200, { ticket: q.ticket });
  }
  if (a === 'qstatus' || a === 'dequeue') {
    const q = queue.find(x => x.ticket === b.ticket) || null;
    if (a === 'dequeue') { const i = queue.indexOf(q); if (i >= 0) queue.splice(i, 1); return send(res, 200, { ok: 1 }); }
    if (!q) return send(res, 200, { err: 'Busca expirada.' });
    q.seen = now(); if (!q.res) tryMatch(q);
    if (q.res) { queue.splice(queue.indexOf(q), 1); return send(res, 200, Object.assign({ found: 1 }, q.res)); }
    return send(res, 200, { found: 0, waiting: queue.length });
  }
  if (a === 'create') {
    if (rooms.size >= MAX_ROOMS || ipRooms(ip) >= MAX_ROOMS_IP) return send(res, 200, { err: 'Servidor cheio, tente mais tarde.' });
    if (busy(b.cid)) return send(res, 200, { err: 'Você já está em uma partida.' });
    const code = newCode(); if (!code) return send(res, 200, { err: 'Sem códigos livres.' });
    const p = mkPlayer(b, ip);
    const r = { code, ip, name: clean(b.room, 20, 'Sala de ' + p.name), pub: !!b.pub, host: p.pid, state: 'wait', players: [], seed: 0, start: 0, dur: DUR, win: '', msg: '', created: now() };
    addPlayer(r, p); rooms.set(code, r); lobbyDirty = true;
    return send(res, 200, { code, pid: p.pid, tok: p.tok, name: r.name });
  }
  if (a === 'join') {
    const r = rooms.get(String(b.code || '').toUpperCase().trim());
    if (!r || r.state === 'closed') return send(res, 200, { err: 'Sala não encontrada.' });
    if (r.state === 'play') return send(res, 200, { err: 'Partida em andamento.' });
    if (r.players.length >= 2) return send(res, 200, { err: 'Sala cheia.' });
    if (busy(b.cid)) return send(res, 200, { err: 'Você já está em uma partida.' });
    const p = mkPlayer(b, ip); addPlayer(r, p); r.state = 'wait'; bcast(r);
    return send(res, 200, { code: r.code, pid: p.pid, tok: p.tok, name: r.name });
  }
  const r = rooms.get(String(b.code || '').toUpperCase());
  const p = r && r.players.find(q => q.pid === b.pid && q.tok === b.tok);
  if (!r || !p) return send(res, 200, { err: 'Sala encerrada.', gone: 1 });
  if (a === 'leave') { removePlayer(r, p, p.name + ' saiu da sala.'); return send(res, 200, { ok: 1 }); }
  if (a === 'close') {
    if (r.host !== p.pid) return send(res, 200, { err: 'Só o dono pode fechar a sala.' });
    closeRoom(r, 'O dono fechou a sala.'); return send(res, 200, { ok: 1 });
  }
  if (a === 'ready' || a === 'shot' || a === 'hit') return send(res, 200, act(r, p, a, b));
  send(res, 404, { err: 'Rota inválida.' });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const u = new URL(req.url, 'http://x'), route = u.pathname.replace(/^\/api\//, '');
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html' || u.pathname === '/game.html')) {
    return fs.readFile(HTML, (e, d) => { if (e) { res.writeHead(404); return res.end('game.html não encontrado'); } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(d); });
  }
  if (req.method === 'GET' && u.pathname === '/api/health') return send(res, 200, { ok: 1, rooms: rooms.size, queue: queue.length });
  if (req.method === 'GET' && u.pathname === '/api/rooms') return send(res, 200, { rooms: listRooms() });
  if (req.method === 'GET' && u.pathname === '/api/lobby') {
    sseOpen(res); lobbyClients.add(res); sse(res, { rooms: listRooms() }); req.on('close', () => lobbyClients.delete(res)); return;
  }
  if (req.method === 'GET' && u.pathname === '/api/events') {
    const r = rooms.get(String(u.searchParams.get('code') || '').toUpperCase());
    const p = r && r.players.find(q => q.pid === u.searchParams.get('pid') && q.tok === u.searchParams.get('tok'));
    if (!p) { sseOpen(res); sse(res, { state: 'closed', msg: 'Sala encerrada.', players: [], now: now() }); return res.end(); }
    sseOpen(res); p.res.add(res); p.conn++; p.dcAt = 0; sse(res, snap(r));
    req.on('close', () => { p.res.delete(res); p.conn = Math.max(0, p.conn - 1); if (!p.conn) { p.dcAt = now(); if (r.players.includes(p)) bcast(r); } });
    if (r.autostart && r.players.every(q => q.conn > 0)) startMatch(r);
    else if (r.players.includes(p)) bcast(r);
    return;
  }
  if (req.method === 'POST' && route) {
    let body = ''; req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => { let b = {}; try { b = JSON.parse(body || '{}'); } catch (e) { } try { handle(route, b, ip, res); } catch (e) { console.error(e); send(res, 500, { err: 'Erro interno.' }); } });
    return;
  }
  res.writeHead(404); res.end();
});

// ---- relógio do servidor: fim de partida, desconexões, salas abandonadas ----
setInterval(() => {
  const t = now();
  for (const r of [...rooms.values()]) {
    if (r.state === 'play' && t >= r.start + r.dur + 700) finish(r);
    if (r.autostart && (t > r.autostart || r.players.every(q => q.conn > 0)) && r.players.length === 2) startMatch(r);
    for (const p of [...r.players]) if (!p.conn && p.dcAt && t - p.dcAt > (r.state === 'play' ? GRACE : 60000)) removePlayer(r, p, p.name + ' desconectou.');
    if (rooms.has(r.code) && t - r.created > 6 * 3600e3) closeRoom(r, 'Sala expirada.');
  }
  for (let i = queue.length - 1; i >= 0; i--) if (t - queue[i].seen > (queue[i].res ? 30000 : 6000)) queue.splice(i, 1);
  if (t % 15000 < 250) for (const res of lobbyClients) try { res.write(': ping\n\n'); } catch (e) { }
  for (const r of rooms.values()) if (t % 15000 < 250) for (const p of r.players) for (const res of p.res) try { res.write(': ping\n\n'); } catch (e) { }
}, 250);
setInterval(() => { if (lobbyDirty) { lobbyDirty = false; const d = { rooms: listRooms() }; for (const res of lobbyClients) sse(res, d); } }, 400);

if (require.main === module) server.listen(PORT, () => console.log('X1 server em http://localhost:' + PORT));
module.exports = { server, rarity, PTS };
