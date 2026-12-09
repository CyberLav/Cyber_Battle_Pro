#!/usr/bin/env node
/*
 * Cyber Battle Pro
 * Copyright (C) 2026 Alexander Lavrinenko <https://cyberlav.io>
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Free software under the GNU Affero General Public License version 3, with the
 * additional terms in NOTICE (author credit, marking of modified versions, name and logo).
 * It comes with NO WARRANTY. See LICENSE and NOTICE, or <https://www.gnu.org/licenses/>.
 */
'use strict';
/*
 * Cyber Battle Pro, Field HQ server
 * Runs on the Incident Commander's laptop. Serves the app to the section over the local network
 * and relays the shared session log over WebSocket. The session is checkpointed to disk so an
 * exercise can be paused and resumed. Since 2.0 the HQ connects to the White Cell itself, when
 * the IC presses Connect to White Cell in the Section panel.
 */
const https = require('https');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const QRCode = require('qrcode');

const VERSION = '2.0.0';
const args = parseArgs(process.argv.slice(2));
if (args.help) { printHelp(); process.exit(0); }

/* Where we can write: next to the .exe when packaged, else next to this file */
const APP_DIR = __dirname;
const DATA_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;
const CERT_DIR = path.join(DATA_DIR, 'certs');
const PUBLIC = path.join(APP_DIR, 'public');
const BRAND = path.join(PUBLIC, 'brand');   // logo set shared with cyberbattlepro.ca
const PPTX_BUNDLE = path.join(APP_DIR, 'node_modules', 'pptxgenjs', 'dist', 'pptxgen.bundle.js');
const PDFLIB_BUNDLE = path.join(APP_DIR, 'node_modules', 'pdf-lib', 'dist', 'pdf-lib.min.js');

const USE_HTTP = !!args.http;
const PORT = Number(args.port) || (USE_HTTP ? 8080 : 8443);
const HOST = args.host && args.host !== true ? args.host : '0.0.0.0';
const MAX_CLIENTS = Number(args['max-clients']) || 25;
const MAX_STORE_BYTES = 512 * 1024 * 1024;
const KINDS = new Set(['log', 'finding', 'rfi', 'rfc', 'sitrep', 'frago', 'backbrief', 'doc', 'blob', 'state', 'aar', 'wcmsg', 'hoststat', 'chat']);
let SERVER_ID = crypto.randomBytes(6).toString('hex');   // restored on resume so devices keep their place in the log
const store = require('./store.js');
const stopHooks = [];          // White Cell mode saves its own session on Ctrl+C
const slug = v => String(v || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
const str = v => (v && v !== true ? String(v) : '');

let TEAM = '', HQ_NAME = 'cbp-hq', MDNS_HOST = '', INCIDENT = '', CODE = '', FINGERPRINT = '';
let ICINFO = null;           // QR codes and addresses for the IC panel
let ending = null;
let TWO_IC = '';             // name|callsign of the member designated 2IC by the IC
const opKey = op => (op.name || '').trim().toLowerCase() + '|' + (op.call || '').trim().toLowerCase();
let INTEL = '';              // name|callsign of the member designated Intel by the IC
const hqRole = ws => { if (ws.meta.local) return 'IC'; const k = opKey(ws.meta.op || {}); return TWO_IC && k === TWO_IC ? '2IC' : INTEL && k === INTEL ? 'Intel' : 'member'; };
const isCommand = ws => ['IC', '2IC'].includes(hqRole(ws));
const COMMAND_DOCS = new Set(['wngo', 'orders', 'frago', 'bb', 'stand']);
const COMMAND_STATE = new Set(['incident', 'roster', 'incid']);           // {at} while the end of session countdown runs

/* ---------------- Session store (memory, checkpointed to disk) ---------------- */
let SEQ = 0, storeBytes = 0;
const NOSAVE = !!args['no-save'];
const SAVE = { file: '', pass: '', dirty: false, timer: null, busy: false, at: 0, error: '', startedAt: new Date().toISOString(), resumed: null };
const items = [], known = new Map(), clients = new Set(), failures = new Map();

function storeItem(kind, id, data, from) {
  const key = kind + ':' + id;
  const size = Buffer.byteLength(JSON.stringify(data));
  if (kind === 'state') {
    const prev = known.get(key);
    if (prev) { const i = items.indexOf(prev); if (i >= 0) items.splice(i, 1); storeBytes -= prev.size; }
  } else if (known.has(key)) return null;
  if (storeBytes + size > MAX_STORE_BYTES) return 'full';
  const it = { seq: ++SEQ, kind, id, data, from, size };
  items.push(it); known.set(key, it); storeBytes += size;
  markDirty();
  return it;
}
const pub = it => ({ seq: it.seq, kind: it.kind, id: it.id, data: it.data, from: it.from });

/* ---------------- Start ---------------- */
async function main() {
  const tty = process.stdin.isTTY && !args['no-prompt'];
  const resumed = await pickSaved(tty);
  if (resumed && resumed.wc) return require('./wc.js').start({ args, ask, openBrowser, genCode, VERSION, store, DATA_DIR, resume: resumed, onStop: f => stopHooks.push(f) });
  if (resumed) return startHq(resumed);
  TEAM = str(args.team) || str(args.name) || '';
  if (!TEAM && !args.team && process.stdin.isTTY && !args['no-prompt']) TEAM = await ask((SAVE.header ? '\n' : '\n  CYBER BATTLE PRO FIELD HQ\n\n') + '  Team for this session (e.g. CPT 1), then press Enter: ');
  TEAM = TEAM.trim().slice(0, 40);
  if (args['white-cell'] || /^(wc|white\s*cell)$/i.test(TEAM)) return require('./wc.js').start({ args, ask, openBrowser, genCode, VERSION, store, DATA_DIR, onStop: f => stopHooks.push(f) });
  HQ_NAME = slug(args.name) || slug(TEAM) || 'cbp-hq';
  INCIDENT = str(args.incident) || genIncident();
  CODE = (str(args.code) || genCode()).toUpperCase();
  if (!NOSAVE) {
    SAVE.pass = str(args.passphrase);     // since 2.0 the IC sets the passphrase from the Section panel
    SAVE.file = store.newFile(DATA_DIR, 'hq', TEAM || HQ_NAME);
  }
  return startHq(null);
}

/* ---------------- Saved sessions ---------------- */
// At start: offer the sessions paused on this laptop. Returns the decoded session, or null for a new one.
async function pickSaved(tty) {
  if (NOSAVE) return null;
  let list = store.list(DATA_DIR), pick = null;
  const want = str(args.resume);
  if (want) {
    if (want === 'latest') pick = list.find(x => x.kind === (args['white-cell'] ? 'wc' : 'hq'));
    else pick = list.find(x => x.file === path.resolve(want) || path.basename(x.file) === path.basename(want)) || (fs.existsSync(want) ? { file: path.resolve(want), kind: want.endsWith(store.EXT_WC) ? 'wc' : 'hq', encrypted: true } : null);
    if (!pick) { console.log('\n  No saved session found for --resume ' + want + '\n'); pauseThenExit(1); return new Promise(() => {}); }
  } else if (tty && list.length) {
    console.log('\n  CYBER BATTLE PRO FIELD HQ\n\n  Saved sessions on this laptop:'); SAVE.header = true;
    list.forEach((x, i) => console.log(`    ${String(i + 1).padStart(2)}  ${x.kind === 'wc' ? 'White Cell' : (x.team || 'HQ')}${x.incident ? '  ' + x.incident : ''}  saved ${store.when(x.savedAt)}${x.encrypted ? '  (passphrase)' : ''}`));
    const a = (await ask('\n  Type a number to resume, or press Enter for a new session: ')).trim();
    const n = Number(a);
    if (a && n >= 1 && n <= list.length) pick = list[n - 1];
    else if (a) console.log('  Starting a new session.');
  }
  if (!pick) return null;
  let pass = str(args.passphrase), got = null;
  for (let tries = 0; tries < 3 && !got; tries++) {
    try { got = store.decode(pick.file, pass); }
    catch (e) {
      if (e.code === 'BADPASS' && tries > 0 || (e.code === 'BADPASS' && pass)) console.log('  Wrong passphrase.');
      else if (e.code !== 'NEEDPASS' && e.code !== 'BADPASS') { console.log('\n  Could not read the saved session: ' + e.message + '\n'); pauseThenExit(1); return new Promise(() => {}); }
      if (!tty) { console.log('\n  The saved session needs its passphrase: add --passphrase.\n'); pauseThenExit(1); return new Promise(() => {}); }
      pass = await store.askHidden('  Passphrase for this session: ');
    }
  }
  if (!got) { console.log('\n  Three wrong passphrases. The saved session was left untouched.\n'); pauseThenExit(1); return new Promise(() => {}); }
  return { file: pick.file, pass, wc: got.head.kind === 'wc', payload: got.payload, head: got.head };
}
function restore(r) {
  const d = r.payload;
  SAVE.file = r.file; SAVE.pass = r.pass || ''; SAVE.startedAt = d.startedAt || SAVE.startedAt;
  TEAM = d.team || ''; HQ_NAME = d.hqName || slug(TEAM) || 'cbp-hq'; INCIDENT = d.incident; CODE = d.code;
  SERVER_ID = d.serverId || SERVER_ID; TWO_IC = d.twoIc || ''; INTEL = d.intel || '';
  for (const x of d.items || []) {
    const it = { seq: x.seq, kind: x.kind, id: x.id, data: x.data, from: x.from, size: Buffer.byteLength(JSON.stringify(x.data)) };
    items.push(it); known.set(x.kind + ':' + x.id, it); storeBytes += it.size;
  }
  SEQ = Math.max(d.seq || 0, ...items.map(i => i.seq), 0);
  SAVE.resumed = { pausedAt: d.pausedAt || null, savedAt: r.head.savedAt };
  if (d.wc && d.wc.addr) Object.assign(WC, { addr: d.wc.addr, code: d.wc.code || '', fp: d.wc.fp || '', wanted: !!d.wc.wanted });
}
function snapshot(extra) {
  return { v: 2, app: VERSION, team: TEAM, hqName: HQ_NAME, incident: INCIDENT, code: CODE, serverId: SERVER_ID, seq: SEQ,
    wc: WC.addr ? { addr: WC.addr, code: WC.code, fp: WC.fp, wanted: WC.wanted } : null,
    twoIc: TWO_IC, intel: INTEL, startedAt: SAVE.startedAt, items: items.map(i => ({ seq: i.seq, kind: i.kind, id: i.id, data: i.data, from: i.from })), ...extra };
}
const saveMeta = () => ({ kind: 'hq', team: TEAM || HQ_NAME, incident: INCIDENT });
function markDirty() {
  if (NOSAVE || !SAVE.file) return;
  SAVE.dirty = true;
  if (SAVE.timer || SAVE.busy) return;
  // At most one checkpoint every 15 s, and never more than 5 s after a change
  SAVE.timer = setTimeout(checkpoint, Math.max(5000, SAVE.at + 15000 - Date.now()));
}
async function checkpoint() {
  SAVE.timer = null;
  if (!SAVE.dirty || ending) return;
  SAVE.dirty = false; SAVE.busy = true;
  try { await store.saveAsync(SAVE.file, snapshot(), SAVE.pass, saveMeta()); SAVE.at = Date.now(); SAVE.error = ''; }
  catch (e) { SAVE.error = e.message; SAVE.dirty = true; log('Could not save the session: ' + e.message); }
  SAVE.busy = false;
  if (SAVE.dirty) markDirty();
}
function saveNow(extra) {
  if (NOSAVE || !SAVE.file) return false;
  clearTimeout(SAVE.timer); SAVE.timer = null;
  try { store.save(SAVE.file, snapshot(extra), SAVE.pass, saveMeta()); SAVE.at = Date.now(); SAVE.dirty = false; SAVE.error = ''; return true; }
  catch (e) { SAVE.error = e.message; console.log('  Could not save the session: ' + e.message); return false; }
}
function hqLog(text) {
  const ts = new Date().toISOString(), id = 'hq-' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const it = storeItem('log', id, { id, ts, type: 'command', text, src: 'Field HQ', by: 'Field HQ', call: 'HQ', origin: 'hq' }, { name: 'Field HQ', call: 'HQ', client: 'hq' });
  if (it && it !== 'full') broadcast({ t: 'entries', items: [pub(it)] });
}
const dtgLocal = d => { const p = n => String(n).padStart(2, '0'), M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${p(d.getUTCHours())}${p(d.getUTCMinutes())}Z ${p(d.getUTCDate())} ${M[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`; };

async function startHq(resumed) {
  if (resumed) restore(resumed);
  milestonesAtStart();
  MDNS_HOST = args['no-mdns'] ? '' : await freeMdnsName(HQ_NAME);
  if (resumed) {
    const p = SAVE.resumed.pausedAt;
    hqLog(`Exercise resumed at ${dtgLocal(new Date())}${p ? `, paused since ${dtgLocal(new Date(p))}` : ' after an unplanned stop'}. Same incident, access code and log.`);
    saveNow();
  } else if (SAVE.file) saveNow();

  const handler = (req, res) => route(req, res).catch(err => { console.error(err); send(res, 500, 'text/plain', 'Server error'); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  wss.on('connection', onSocket);
  const upgrade = (srv, plainOnly) => srv.on('upgrade', (req, sock, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return sock.destroy();
    if (plainOnly && !USE_HTTP && !isLocal(req)) return sock.destroy(); // section devices must use wss
    wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req));
  });

  // The IC uses http://localhost (a secure context in every browser, so no certificate warning).
  // Section devices use https. Plain http from another device is redirected to https.
  const plain = http.createServer((req, res) => {
    if (USE_HTTP || isLocal(req)) return handler(req, res);
    const host = (req.headers.host || ('localhost:' + PORT)).replace(/[^\w.:\[\]-]/g, '');
    res.writeHead(301, { Location: 'https://' + host + (req.url || '/'), 'Cache-Control': 'no-store' }); res.end();
  });
  upgrade(plain, true);
  let secure = null;
  if (!USE_HTTP) {
    const tls = await loadOrCreateCert();
    FINGERPRINT = tls.fingerprint;
    secure = https.createServer({ key: tls.key, cert: tls.cert }, handler);
    upgrade(secure);
  }
  const front = net.createServer(sock => {
    sock.once('data', buf => {
      sock.pause(); sock.unshift(buf);
      ((secure && buf[0] === 22) ? secure : plain).emit('connection', sock);
      process.nextTick(() => sock.resume());
    });
    sock.on('error', () => {});
  });
  front.on('error', err => {
    if (err.code === 'EADDRINUSE') console.log(`\n  Port ${PORT} is already in use. Is another HQ running on this laptop? Close it or start with --port 9443.\n`);
    else console.log('\n  Could not start: ' + err.message + '\n');
    pauseThenExit(1);
  });
  front.listen(PORT, HOST, async () => {
    startMdns();
    setInterval(() => wss.clients.forEach(ws => {
      if (!ws.meta) return; if (!ws.meta.alive) return ws.terminate();
      ws.meta.alive = false; try { ws.ping(); } catch (e) {}
    }), 25000);
    ICINFO = await buildIcInfo();
    const wcArg = str(args.wc);
    if (wcArg) { const a = wcAddr(wcArg); if (a) Object.assign(WC, { addr: a, code: str(args['wc-code']).toUpperCase().trim(), wanted: true }); }
    printBanner();
    if (WC.wanted) wcConnect();
    if (SAVE.file) setInterval(() => { if (SAVE.dirty && !SAVE.timer && !SAVE.busy) checkpoint(); }, 60000);
    if (!args['no-browser']) openBrowser(`http://localhost:${PORT}/`);
    // Network check runs in the background; it can take several seconds on Windows
    preflight().then(pf => {
      if (pf.issues.some(i => i.level === 'error')) {
        console.log('  ! Pre-flight found problems that will stop analysts from connecting:');
        pf.issues.forEach(i => console.log('    - ' + i.text));
        console.log('    Use "Fix it" in the Section panel of the app.\n');
      } else if (pf.checked) console.log('  Network check: ready.\n');
    }).catch(() => {});
  });
}

function printBanner() {
  const L = s => console.log('  ' + s);
  console.log('');
  L('CYBER BATTLE PRO  ·  FIELD HQ  v' + VERSION);
  L('─'.repeat(52));
  if (TEAM) L('Team         ' + TEAM);
  L('Incident     ' + INCIDENT);
  L('Access code  ' + CODE);
  L('White Cell   ' + (WC.wanted ? 'connecting to ' + WC.addr : 'not connected (Connect to White Cell in the Section panel)'));
  L('');
  L('Section joins at:');
  if (MDNS_HOST) L('  ' + MDNS_HOST + ':' + PORT);
  shownInterfaces().forEach(i => L('  ' + (i.ip + ':' + PORT).padEnd(22) + i.name));
  if (!shownInterfaces().length) L('  (no Wi-Fi or Ethernet connection found)');
  if (FINGERPRINT) { L(''); L('Certificate  ' + FINGERPRINT.slice(0, 23) + '…'); }
  L('');
  if (SAVE.resumed) L('Resumed      ' + items.length + ' entries restored from ' + path.basename(SAVE.file));
  L('Saved to     ' + (SAVE.file ? 'sessions' + path.sep + path.basename(SAVE.file) + (SAVE.pass ? ' (encrypted)' : ' (no passphrase yet, set one in the Section panel)') : 'nothing (--no-save)'));
  L('');
  L('IC: the app opens in your browser. If it does not, open  http://localhost:' + PORT);
  L('Pause session in the Section panel saves everything for tomorrow.');
  L('End session closes the exercise and deletes the saved file.');
  L('Free software under the GNU AGPL v3, see LICENSE and NOTICE.');
  console.log('');
}

/* ---------------- HTTP routes ---------------- */
async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const local = isLocal(req);
  if (req.method === 'POST' && p.startsWith('/hq/')) {
    if (!local || req.headers['x-cbp'] !== '1') return send(res, 403, 'text/plain', 'Forbidden');
    if (p === '/hq/fix') return send(res, 200, 'application/json', JSON.stringify(await fixNetwork()));
    if (p === '/hq/end') { startEnding(Number(url.searchParams.get('s')) || 60, 'end'); return send(res, 200, 'application/json', '{"ok":true}'); }
    if (p === '/hq/pause') { if (NOSAVE) return send(res, 400, 'application/json', '{"ok":false,"text":"This HQ was started with --no-save."}'); startEnding(Number(url.searchParams.get('s')) || 30, 'pause'); return send(res, 200, 'application/json', '{"ok":true}'); }
    if (p === '/hq/cancel-end') { cancelEnding(); return send(res, 200, 'application/json', '{"ok":true}'); }
    if (p === '/hq/wc/connect') {
      const b = await readJson(req), a = wcAddr(b.addr), code = String(b.code || '').toUpperCase().trim().slice(0, 40);
      if (!a) return send(res, 200, 'application/json', JSON.stringify({ ok: false, text: 'Type the address shown on the White Cell screen, e.g. 192.168.1.50:8450 or white-cell.local:8450.', link: wcPublic() }));
      if (!code) return send(res, 200, 'application/json', JSON.stringify({ ok: false, text: 'Type the exercise code shown on the White Cell screen.', link: wcPublic() }));
      if (a !== WC.addr) WC.fp = '';          // another White Cell: trust its certificate on first connection
      wcStop(); Object.assign(WC, { addr: a, code, wanted: true, retry: 0, newFp: '', reason: '' });
      markDirty(); wcConnect();
      return send(res, 200, 'application/json', JSON.stringify({ ok: true, link: await wcSettled() }));
    }
    if (p === '/hq/wc/trust') {
      if (!WC.newFp) return send(res, 200, 'application/json', JSON.stringify({ ok: false, link: wcPublic() }));
      WC.fp = WC.newFp; WC.newFp = ''; WC.wanted = true; WC.retry = 0; WC.status = 'connecting'; markDirty();
      log('IC accepted the new White Cell certificate ' + WC.fp.slice(0, 23) + '…'); wcConnect();
      return send(res, 200, 'application/json', JSON.stringify({ ok: true, link: await wcSettled() }));
    }
    if (p === '/hq/wc/disconnect') { wcStop(true); markDirty(); return send(res, 200, 'application/json', JSON.stringify({ ok: true, link: wcPublic() })); }
    if (p === '/hq/passphrase') {
      if (NOSAVE || !SAVE.file) return send(res, 200, 'application/json', '{"ok":false,"text":"This HQ was started with --no-save: nothing is saved to disk."}');
      const b = await readJson(req), pass = String(b.pass || '');
      if (pass && pass.length < 6) return send(res, 200, 'application/json', '{"ok":false,"text":"Use at least 6 characters."}');
      SAVE.pass = pass;
      const ok = saveNow();
      log(pass ? 'The saved session is now protected with a passphrase.' : 'Passphrase removed from the saved session.');
      return send(res, 200, 'application/json', JSON.stringify({ ok, text: !ok ? 'Could not save: ' + SAVE.error : pass ? 'Saved session protected. You need this passphrase to resume it.' : 'Passphrase removed.' }));
    }
    if (p === '/hq/role') {
      const c = [...clients].find(x => x.meta.id === url.searchParams.get('client'));
      if (!c || c.meta.local) return send(res, 400, 'application/json', '{"ok":false}');
      const k = opKey(c.meta.op), want = url.searchParams.get('role');
      if (want === '2IC') { TWO_IC = k; if (INTEL === k) INTEL = ''; }
      else if (want === 'Intel') { INTEL = k; if (TWO_IC === k) TWO_IC = ''; }
      else { if (TWO_IC === k) TWO_IC = ''; if (INTEL === k) INTEL = ''; }
      clients.forEach(x => out(x, { t: 'role', role: hqRole(x) }));
      sendPresence();
      log(`${label(c)} is now ${hqRole(c) === 'member' ? 'a section member' : hqRole(c)}`);
      markDirty();
      return send(res, 200, 'application/json', '{"ok":true}');
    }
    return send(res, 404, 'text/plain', 'Not found');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (p === '/' || p === '/index.html') return sendFile(res, path.join(PUBLIC, 'index.html'), 'text/html; charset=utf-8');
  if (p === '/vendor/pptxgen.bundle.js') return sendFile(res, PPTX_BUNDLE, 'text/javascript; charset=utf-8');
  if (p === '/vendor/pdf-lib.min.js') return sendFile(res, PDFLIB_BUNDLE, 'text/javascript; charset=utf-8');
  if (p === '/cbp/info') {
    const info = { app: 'cbp', wc: WC.status === 'online', version: VERSION, incident: INCIDENT, serverId: SERVER_ID, secure: !USE_HTTP, hq: TEAM || HQ_NAME, host: MDNS_HOST, port: PORT };
    if (local) { info.code = CODE; info.ic = ICINFO; }
    return send(res, 200, 'application/json', JSON.stringify(info));
  }
  if (p.startsWith('/hq')) {
    if (!local) return send(res, 403, 'text/plain', 'The IC panel is only available on the HQ laptop.');
    if (p === '/hq/status') return send(res, 200, 'application/json', JSON.stringify(status()));
    if (p === '/hq/preflight') return send(res, 200, 'application/json', JSON.stringify(await preflight()));
    if (p === '/hq/wc') return send(res, 200, 'application/json', JSON.stringify(wcPublic()));
    if (p === '/hq/wc/find') return send(res, 200, 'application/json', JSON.stringify(await wcFind()));
    if (p === '/hq') return send(res, 200, 'text/html; charset=utf-8', hqPage());
  }
  if (p === '/favicon.ico') return sendFile(res, path.join(BRAND, 'favicon.ico'), 'image/x-icon');
  if (p === '/apple-touch-icon.png') return sendFile(res, path.join(BRAND, 'apple-touch-icon.png'), 'image/png');
  const bm = /^\/brand\/([\w-]+\.(svg|png|ico))$/.exec(p);
  if (bm) return sendFile(res, path.join(BRAND, bm[1]), { svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' }[bm[2]]);
  return send(res, 404, 'text/plain', 'Not found');
}
function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
  res.end(body);
}
function readJson(req, limit = 4096) {
  return new Promise(res => {
    let b = '', done = false; const end = v => { if (!done) { done = true; res(v); } };
    req.on('data', d => { b += d; if (b.length > limit) { end({}); req.destroy(); } });
    req.on('end', () => { try { end(JSON.parse(b || '{}')); } catch (e) { end({}); } });
    req.on('error', () => end({}));
  });
}
function sendFile(res, file, type) { fs.readFile(file, (err, buf) => err ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, type, buf)); }
function isLocal(req) { const a = req.socket.remoteAddress || ''; return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'; }

/* ---------------- WebSocket hub ---------------- */
function onSocket(ws, req) {
  const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  try { if (new URL(req.headers.origin || '').host !== req.headers.host) return ws.close(4003, 'Bad origin'); } catch (e) { return ws.close(4003, 'Bad origin'); }
  if (blocked(ip)) return deny(ws, 'Too many wrong codes from this device. Wait a few minutes.');
  ws.meta = { ip, authed: false, alive: true, id: crypto.randomBytes(4).toString('hex'), local: isLocal(req) };
  const helloTimer = setTimeout(() => { if (!ws.meta.authed) ws.close(4001, 'No hello'); }, 10000);
  ws.on('pong', () => { ws.meta.alive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!ws.meta.authed) {
      if (m.t === 'wchello') {   // a 1.x White Cell looking for HQs
        clearTimeout(helloTimer); log(`An older White Cell (1.x) tried to connect from ${ip}. Update it to ${VERSION}.`);
        return deny(ws, `This HQ is version ${VERSION}: the IC connects to the White Cell from the Section panel. Update the White Cell to ${VERSION}.`);
      }
      if (m.t !== 'hello') return;
      clearTimeout(helloTimer);
      if (!safeEqual(String(m.code || '').toUpperCase().trim(), CODE)) {
        fail(ip); deny(ws, 'Wrong access code for this HQ.'); log(`Join refused from ${ip}`); return;
      }
      if (clients.size >= MAX_CLIENTS) return deny(ws, 'This HQ is full.');
      ws.meta.authed = true; ws.meta.op = cleanOp(m.op); clients.add(ws);
      const have = m.sid === SERVER_ID ? Number(m.have) || 0 : 0;
      out(ws, { t: 'welcome', serverId: SERVER_ID, incident: INCIDENT, seq: SEQ, members: members(), you: ws.meta.id, role: hqRole(ws) });
      const backlog = items.filter(it => it.seq > have).map(pub);
      for (let i = 0; i < backlog.length; i += 200) out(ws, { t: 'entries', items: backlog.slice(i, i + 200) });
      out(ws, { t: 'synced', seq: SEQ });
      if (ending) out(ws, { t: 'ending', at: ending.at, mode: ending.mode });
      if (ws.meta.local) out(ws, { t: 'wclink', link: wcPublic() });
      sendPresence();
      log(`${label(ws)} joined (${clients.size} connected)`);
      return;
    }
    if (m.t === 'op') { ws.meta.op = cleanOp(m.op); out(ws, { t: 'role', role: hqRole(ws) }); sendPresence(); return; }
    if (m.t === 'push' && Array.isArray(m.items)) {
      const fresh = [], command = isCommand(ws);
      let refused = 0;
      for (const x of m.items.slice(0, 500)) {
        if (!x || !KINDS.has(x.kind) || typeof x.id !== 'string' || !x.id || x.id.length > 200) continue;
        const restricted = (x.kind === 'doc' && x.data && COMMAND_DOCS.has(x.data.type)) || (x.kind === 'state' && COMMAND_STATE.has(x.id));
        if (restricted && !command) { refused++; continue; }
        if (x.kind === 'wcmsg' && !(x.data && x.data.type === 'ack' && command)) { refused++; continue; }   // only the IC or 2IC acknowledges an inject for the team
        if (x.kind === 'chat') { x.data = cleanChat(x.data, ws); if (!x.data) continue; }
        const it = storeItem(x.kind, x.id, x.data, { name: ws.meta.op.name, call: ws.meta.op.call, client: ws.meta.id });
        if (it === 'full') { out(ws, { t: 'notice', text: 'HQ memory limit reached: large artifacts were not stored.' }); continue; }
        if (it) fresh.push(pub(it));
        if (it && x.kind === 'state' && x.id === 'incident' && x.data) milestones(x.data.value);
        if (it && x.kind === 'state' && x.id === 'incid' && x.data && typeof x.data.value === 'string' && x.data.value.trim()) {
          const v = x.data.value.trim().slice(0, 60);
          if (v !== INCIDENT) { INCIDENT = v; log('Incident ID changed to ' + INCIDENT); }
        }
      }
      if (fresh.length) {
        broadcast({ t: 'entries', items: fresh });
        const vis = fresh.filter(wcVisible); if (vis.length) wcSend({ t: 'entries', items: vis });
        if (fresh.some(f => f.kind === 'state')) wcSummarySoon();
      }
      if (refused) out(ws, { t: 'notice', text: 'Only the IC or 2IC can issue orders or change the incident.' });
    }
  });
  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (clients.delete(ws)) { sendPresence(); log(`${label(ws)} left (${clients.size} connected)`); }
  });
}
function sendPresence() { broadcast({ t: 'presence', members: members(), wc: WC.status === 'online' ? 1 : 0 }); wcSummarySoon(); }
/* ---------------- White Cell link ---------------- */
// Since 2.0 the HQ connects to the White Cell (outbound wss), when the IC presses Connect to White Cell.
// The White Cell (WC) sees a summary and the RFIs and RFCs addressed to WC, and nothing else.
// Its certificate is pinned on first connection; a changed certificate stops the link until the IC accepts it.
const WC = { addr: '', code: '', fp: '', newFp: '', wanted: false, status: 'off', reason: '', ws: null, timer: null, retry: 0, since: null, lastErr: null, wcPaused: false };
// Since 2.0 the White Cell also gets every SITREP, the AAR recorded by the IC and the incident milestones (declared, phase, severity, stand down)
const wcVisible = it => it.kind === 'wcmsg' || it.kind === 'sitrep' || it.kind === 'mile' || (it.kind === 'aar' && it.data && it.data.kind === 'full')
  || ((it.kind === 'rfi' || it.kind === 'rfc') && it.data && /^(WC|1UP)$/i.test(String(it.data.to || '')));
// Milestones are written by the HQ itself when the incident state changes, so the White Cell timeline is right
// even if it connected late or the link dropped for a while. They are kept with the session.
let MILE = null;
function milestones(v) {
  if (!v) return;
  const prev = MILE || {}, now = new Date().toISOString(), out = [];
  if (v.hHour && v.hHour !== prev.hHour) out.push({ type: 'declared', ts: v.hHour, sev: v.sev || '', phase: v.phase || 'Identification' });
  else if (prev.hHour) {
    if (v.phase && v.phase !== prev.phase) out.push({ type: 'phase', ts: now, phase: v.phase, from: prev.phase || '' });
    if (v.sev && v.sev !== prev.sev) out.push({ type: 'sev', ts: now, sev: v.sev, from: prev.sev || '' });
  }
  if (v.endHour && v.endHour !== prev.endHour) out.push({ type: 'stand', ts: v.endHour });
  MILE = { sev: v.sev, phase: v.phase, hHour: v.hHour, endHour: v.endHour };
  const fresh = [];
  for (const m of out) {
    const it = storeItem('mile', `m-${m.type}-${Date.parse(m.ts)}-${m.phase || m.sev || ''}`, m, { name: 'Field HQ', call: 'HQ', client: 'hq' });
    if (it && it !== 'full') fresh.push(pub(it));
  }
  if (fresh.length) wcSend({ t: 'entries', items: fresh });
}
function milestonesAtStart() {
  const st = (known.get('state:incident') || {}).data, v = st && st.value;
  if (!v || !v.hHour) return;
  if (items.some(i => i.kind === 'mile')) MILE = { sev: v.sev, phase: v.phase, hHour: v.hHour, endHour: v.endHour };
  else milestones(v);      // a 1.9 session: at least the declaration and the stand down
}
const wcPublic = () => ({ status: WC.status, addr: WC.addr, code: WC.code, reason: WC.reason, fp: WC.fp, newFp: WC.newFp, since: WC.since });
function wcAddr(v) {
  let a = String(v || '').trim().replace(/^(https?|wss?):\/\//i, '').replace(/\/.*$/, '');
  if (!a) return '';
  if (!/:\d+$/.test(a)) a += ':8450';
  return /^[\w.-]+:\d{2,5}$/.test(a) ? a.toLowerCase() : '';
}
function wcSet(status, reason) {
  const was = WC.status;
  WC.status = status; WC.reason = reason || '';
  clients.forEach(c => { if (c.meta.local) out(c, { t: 'wclink', link: wcPublic() }); });
  if ((was === 'online') !== (status === 'online')) sendPresence();
}
function wcExplain(e) {
  const c = e && (e.code || '') || '', msg = e && e.message || '';
  if (c === 'ECONNREFUSED') return 'Nothing answers on that port. Is the White Cell started, and is this the address shown on its screen?';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'This name is not known on the network. Use the IP address shown on the White Cell screen.';
  if (['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(c) || /timed out/i.test(msg)) return 'The White Cell laptop does not answer. Check that both laptops are on the same network and that the White Cell allows port 8450 in its firewall.';
  if (/Unexpected server response|EPROTO|wrong version|packet length|ECONNRESET|socket hang up/i.test(c + ' ' + msg)) return 'Something answers at that address, but it is not a White Cell 2.0. Check the address and the port (8450).';
  return msg ? 'Connection failed: ' + msg : 'Connection lost.';
}
function wcConnect() {
  clearTimeout(WC.timer); WC.timer = null;
  if (!WC.wanted || !WC.addr) return;
  if (WC.ws) { const old = WC.ws; WC.ws = null; try { old.terminate(); } catch (e) {} }
  WC.lastErr = null;
  wcSet(WC.status === 'online' || WC.status === 'retrying' ? 'retrying' : 'connecting', WC.reason);
  const attempt = WC.attempt = (WC.attempt || 0) + 1;
  // Windows and macOS usually resolve .local names themselves; ask the network directly in case they do not
  const [host, port] = WC.addr.split(':');
  (/\.local$/i.test(host) ? resolveLocal(host) : Promise.resolve('')).then(ip => {
    if (attempt !== WC.attempt || !WC.wanted) return;
    wcOpen(ip ? `${ip}:${port}` : WC.addr);
  });
}
function resolveLocal(name, ms = 1500) {
  return new Promise(res => {
    let mdns; try { mdns = require('multicast-dns')(); } catch (e) { return res(''); }
    const done = ip => { clearTimeout(t); try { mdns.destroy(); } catch (e) {} res(ip || ''); };
    mdns.on('response', r => { const a = [...(r.answers || []), ...(r.additionals || [])].find(x => x.type === 'A' && String(x.name).toLowerCase() === name.toLowerCase()); if (a) done(a.data); });
    mdns.on('error', () => {});
    const t = setTimeout(() => done(''), ms);
    try { mdns.query({ questions: [{ name, type: 'A' }] }); } catch (e) { done(''); }
  });
}
function wcOpen(target) {
  let ws, seenFp = '';
  try { ws = new WebSocket(`wss://${target}/link`, { rejectUnauthorized: false, handshakeTimeout: 8000 }); }
  catch (e) { WC.lastErr = e; return wcLost(); }
  WC.ws = ws;
  ws.on('upgrade', res => {
    try { seenFp = res.socket.getPeerCertificate().fingerprint256 || ''; } catch (e) {}
    if (WC.fp && seenFp && seenFp !== WC.fp) {
      WC.newFp = seenFp; WC.wanted = false;
      wcSet('certchanged', 'The White Cell certificate is not the one this HQ connected to before. Compare the fingerprint with the White Cell screen before accepting it.');
      log('White Cell certificate changed: link stopped until the IC accepts it');
      ws.terminate();
    }
  });
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hqhello', code: WC.code, serverId: SERVER_ID, team: TEAM || HQ_NAME, version: VERSION, summary: wcSummary() })));
  ws.on('message', raw => {
    if (WC.ws !== ws) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'accepted') {
      if (!WC.fp && seenFp) { WC.fp = seenFp; markDirty(); }
      WC.retry = 0; WC.since = new Date().toISOString(); WC.wcPaused = false;
      wcSet('online', '');
      const vis = items.filter(wcVisible).map(pub);
      for (let i = 0; i < vis.length; i += 200) wcSend({ t: 'entries', items: vis.slice(i, i + 200) });
      log(`Connected to the White Cell at ${WC.addr}`);
      return;
    }
    if (m.t === 'denied') { WC.wanted = false; wcSet('refused', m.reason || 'Refused by the White Cell.'); log('White Cell refused the link: ' + (m.reason || '')); markDirty(); return; }
    if (m.t === 'wcpaused') { WC.wcPaused = true; return; }
    if (m.t === 'wcpush') onWhiteCell(m);
  });
  ws.on('error', e => { WC.lastErr = e; });
  ws.on('close', () => {
    if (WC.ws !== ws) return;
    WC.ws = null;
    if (WC.wanted) { if (WC.status === 'online') log('White Cell link lost, reconnecting'); wcLost(); }
  });
}
function wcLost() {
  const reason = WC.wcPaused ? 'The White Cell is paused. This HQ reconnects by itself when it is back.' : wcExplain(WC.lastErr);
  wcSet(WC.status === 'connecting' ? 'unreachable' : 'retrying', reason);
  WC.timer = setTimeout(wcConnect, WC.wcPaused ? 10000 : Math.min(15000, 1000 * 2 ** Math.min(WC.retry++, 4)));
}
// Stop the link. With bye, the White Cell shows the team as disconnected by the IC rather than lost.
function wcStop(bye) {
  clearTimeout(WC.timer); WC.timer = null; WC.wanted = false; WC.attempt = (WC.attempt || 0) + 1;
  const ws = WC.ws; WC.ws = null;
  if (ws) { try { if (bye && ws.readyState === 1) ws.send(JSON.stringify({ t: 'bye' })); } catch (e) {} setTimeout(() => { try { ws.close(1000); } catch (e) {} }, 50); }
  if (bye && WC.status !== 'off') log('White Cell link closed by the IC');
  wcSet('off', '');
}
// Resolves once the first attempt has an outcome, so the Connect button can show it straight away
function wcSettled(ms = 9000) {
  return new Promise(res => {
    const t0 = Date.now();
    const check = () => (WC.status !== 'connecting' || Date.now() - t0 > ms) ? res(wcPublic()) : setTimeout(check, 150);
    check();
  });
}
// White Cells announce themselves as _cbp-wc._tcp. One short query, used by the Connect dialog.
function wcFind(ms = 1500) {
  return new Promise(res => {
    let mdns; try { mdns = require('multicast-dns')(); } catch (e) { return res([]); }
    const found = new Map(), SVC = '_cbp-wc._tcp.local';
    mdns.on('response', r => {
      const all = [...(r.answers || []), ...(r.additionals || [])];
      for (const p of all.filter(x => x.type === 'PTR' && String(x.name).toLowerCase() === SVC)) {
        const srv = all.find(x => x.type === 'SRV' && x.name === p.data); if (!srv) continue;
        const txt = all.find(x => x.type === 'TXT' && x.name === p.data);
        let v = '', fp = '';
        if (txt) for (const b of [].concat(txt.data)) { const t = String(b); if (t.startsWith('v=')) v = t.slice(2); if (t.startsWith('fp=')) fp = t.slice(3); }
        for (const a of all.filter(x => x.type === 'A' && String(x.name).toLowerCase() === String(srv.data.target).toLowerCase())) {
          const addr = `${a.data}:${srv.data.port}`;
          found.set(addr, { addr, host: `${srv.data.target}:${srv.data.port}`, version: v, fp });
        }
      }
    });
    mdns.on('error', () => {});
    try { mdns.query({ questions: [{ name: SVC, type: 'PTR' }] }); } catch (e) {}
    setTimeout(() => { try { mdns.query({ questions: [{ name: SVC, type: 'PTR' }] }); } catch (e) {} }, 500);
    setTimeout(() => { try { mdns.destroy(); } catch (e) {} res([...found.values()]); }, ms);
  });
}
function wcSend(m) { if (WC.ws && WC.ws.readyState === 1 && WC.status === 'online') WC.ws.send(JSON.stringify(m)); }
function wcSummary() {
  const st = (known.get('state:incident') || {}).data, v = st && st.value || {};
  return { team: TEAM || HQ_NAME, incident: INCIDENT, sev: v.sev || '', phase: v.phase || '', hHour: v.hHour || null, endHour: v.endHour || null,
    onNet: clients.size };
}
let wcTimer = null;
function wcSummarySoon() { if (WC.status !== 'online' || wcTimer) return; wcTimer = setTimeout(() => { wcTimer = null; wcSend({ t: 'wcsummary', summary: wcSummary() }); }, 400); }
function onWhiteCell(m) {
  if (!Array.isArray(m.items)) return;
  const fresh = [];
  for (const x of m.items.slice(0, 100)) {
    if (!x || x.kind !== 'wcmsg' || typeof x.id !== 'string' || !x.data || !['inject', 'answer'].includes(x.data.type)) continue;
    const it = storeItem('wcmsg', x.id, { ...x.data, by: 'White Cell' }, { name: 'White Cell', call: 'WC', client: 'wc' });
    if (it && it !== 'full') { fresh.push(pub(it)); log(`White Cell ${x.data.type === 'inject' ? 'inject' : 'answer'} received`); }
  }
  if (fresh.length) { broadcast({ t: 'entries', items: fresh }); wcSend({ t: 'entries', items: fresh }); }
}
function out(ws, m) { if (ws.readyState === 1) ws.send(JSON.stringify(m)); }
function broadcast(m) { const s = JSON.stringify(m); clients.forEach(c => { if (c.readyState === 1) c.send(s); }); }
function deny(ws, reason) { try { ws.send(JSON.stringify({ t: 'denied', reason })); } catch (e) {} setTimeout(() => ws.close(4001, 'Denied'), 50); }
function members() { return [...clients].map(c => ({ ...c.meta.op, client: c.meta.id, ip: c.meta.ip, hq: hqRole(c) })); }
// Section net: the author and command flag come from the connection, never from the message
function cleanChat(d, ws) {
  if (!d || !['msg', 'ack'].includes(d.type)) return null;
  const t = Date.parse(d.ts), c = (v, n) => String(v || '').slice(0, n);
  const out = { id: c(d.id, 200), type: d.type, ts: isNaN(t) ? new Date().toISOString() : new Date(t).toISOString(),
    by: ws.meta.op.name, call: ws.meta.op.call, cmd: isCommand(ws), origin: c(d.origin, 40) };
  if (d.type === 'ack') { out.ref = c(d.ref, 200); return out.ref ? out : null; }
  out.text = c(d.text, 2000).trim(); if (!out.text) return null;
  out.prec = ['ROUTINE', 'PRIORITY', 'FLASH'].includes(d.prec) ? d.prec : 'ROUTINE';
  if (d.re && d.re.id) out.re = { id: c(d.re.id, 200), call: c(d.re.call, 80), text: c(d.re.text, 80) };
  return out;
}
function cleanOp(op) { op = op || {}; const c = v => String(v || '').slice(0, 80); return { name: c(op.name), call: c(op.call), role: c(op.role) }; }
function label(ws) { const o = ws.meta.op || {}; return (o.call ? o.call + ' ' : '') + (o.name || 'Unnamed'); }
function fail(ip) { const now = Date.now(); const a = (failures.get(ip) || []).filter(t => now - t < 600000); a.push(now); failures.set(ip, a); }
function blocked(ip) { const now = Date.now(); return (failures.get(ip) || []).filter(t => now - t < 600000).length >= 10; }
function safeEqual(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function log(s) { console.log(`  [${new Date().toISOString().slice(11, 16)}Z] ${s}`); }
function status() {
  const count = k => items.filter(i => i.kind === k).length;
  return { incident: INCIDENT, team: TEAM, members: members(), whiteCell: WC.status === 'online' ? 1 : 0, wc: wcPublic(), ending: ending ? ending.at : null,
    counts: { log: count('log'), finding: count('finding'), rfi: count('rfi'), rfc: count('rfc'), artifacts: count('blob') },
    memoryMB: +(storeBytes / 1048576).toFixed(1), paused: ending && ending.mode === 'pause',
    save: NOSAVE ? { on: false } : { on: true, file: path.basename(SAVE.file), encrypted: !!SAVE.pass, at: SAVE.at || null, error: SAVE.error || '', resumed: SAVE.resumed } };
}

/* ---------------- End of session ---------------- */
// mode 'end': the exercise is over, the saved file is deleted. mode 'pause': everything is saved and the HQ closes until it is started again.
function startEnding(seconds, mode) {
  if (ending) return;
  seconds = Math.max(10, Math.min(600, seconds));
  if (mode === 'pause') hqLog(`Exercise paused by the IC at ${dtgLocal(new Date())}. The HQ closes in ${seconds} s and resumes with the same code and log.`);
  ending = { at: Date.now() + seconds * 1000, mode };
  ending.timer = setTimeout(() => {
    if (mode === 'pause') {
      const ok = saveNow({ pausedAt: new Date().toISOString() });
      broadcast({ t: 'ended', mode: ok ? 'pause' : 'end' });
      if (ok) { wcSend({ t: 'wcsummary', summary: wcSummary() }); wcSend({ t: 'hqpaused' }); }
      log(ok ? `Session paused and saved to sessions${path.sep}${path.basename(SAVE.file)}` : 'Pause failed: the session could not be saved.');
      if (ok) console.log('\n  Start CBP-HQ again and choose this session to resume.\n');
    } else {
      broadcast({ t: 'ended' });
      wcSend({ t: 'hqended' });
      if (SAVE.file) store.remove(SAVE.file);
      log('Session ended by the IC. Memory cleared' + (SAVE.file ? ' and the saved file deleted.' : '.'));
    }
    SAVE.file = '';
    setTimeout(() => process.exit(0), 800);
  }, seconds * 1000);
  broadcast({ t: 'ending', at: ending.at, mode });
  log(`${mode === 'pause' ? 'Pause' : 'End of session'} in ${seconds} s.`);
}
function cancelEnding() {
  if (!ending) return; clearTimeout(ending.timer); const m = ending.mode; ending = null;
  if (m === 'pause') hqLog('Pause cancelled by the IC.');
  broadcast({ t: 'ending-cancelled', mode: m }); log((m === 'pause' ? 'Pause' : 'End of session') + ' cancelled.');
}

/* ---------------- IC panel data ---------------- */
async function buildIcInfo() {
  const proto = USE_HTTP ? 'http' : 'https';
  const addrs = [];
  if (MDNS_HOST) addrs.push({ label: MDNS_HOST + ':' + PORT, note: 'name', url: `${proto}://${MDNS_HOST}:${PORT}/` });
  shownInterfaces().forEach(i => addrs.push({ label: i.ip + ':' + PORT, note: i.name, url: `${proto}://${i.ip}:${PORT}/` }));
  for (const a of addrs) {
    a.join = a.url + '#join=' + encodeURIComponent(CODE);
    if (a.note !== 'name') a.qr = await QRCode.toDataURL(a.join, { margin: 1, width: 300 });
  }
  return { team: TEAM, code: CODE, fingerprint: FINGERPRINT, addresses: addrs, hidden: lanInterfaces().length - shownInterfaces().length };
}
function hqPage() {
  // Large display for a projector during the briefing
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const a = ICINFO.addresses, q = a.find(x => x.qr);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(TEAM || 'Field HQ')}</title><link rel="icon" href="/favicon.ico">
<style>body{margin:0;font:18px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#16202B;color:#fff;display:grid;place-items:center;min-height:100vh}
.w{display:grid;grid-template-columns:auto 1fr;gap:48px;align-items:center;padding:32px}img.qr{width:340px;height:340px;background:#fff;border-radius:8px;padding:8px}
.brand{position:fixed;top:20px;left:28px;display:flex;align-items:center;gap:12px;font:700 22px system-ui,sans-serif;color:#E4E9EE}.brand img{width:56px;height:42px}
h1{margin:0 0 4px;font-size:40px}.m{color:#95A2AF}.c{font:700 64px ui-monospace,Consolas,monospace;letter-spacing:.06em;margin:6px 0 18px}
code{display:block;font:600 28px ui-monospace,Consolas,monospace;margin:4px 0}@media(max-width:800px){.w{grid-template-columns:1fr}}</style></head><body>
<div class="brand"><img src="/brand/logo-dark.svg" alt="">Cyber Battle Pro</div>
<div class="w">${q ? `<img class="qr" src="${q.qr}" alt="Join QR code">` : ''}<div><h1>${esc(TEAM || 'Field HQ')}</h1><div class="m">Incident ${esc(INCIDENT)}</div>
<p class="m" style="margin-top:24px">Phone: scan the code. Computer: open</p>${a.map(x => `<code>${esc(x.label)}</code>`).join('')}
<p class="m" style="margin-top:20px">Access code</p><div class="c">${esc(CODE)}</div>${FINGERPRINT ? `<div class="m">Certificate ${esc(FINGERPRINT.slice(0, 23))}…</div>` : ''}</div></div></body></html>`;
}

/* ---------------- Pre-flight (Windows) ---------------- */
let lastPreflight = null;
function ps(script, timeoutMs = 20000) {
  return new Promise(resolve => {
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    let outp = '', done = false;
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true });
    const t = setTimeout(() => { if (!done) { done = true; try { p.kill(); } catch (e) {} resolve({ ok: false, out: '' }); } }, timeoutMs);
    p.stdout.on('data', d => outp += d);
    p.on('error', () => { if (!done) { done = true; clearTimeout(t); resolve({ ok: false, out: '' }); } });
    p.on('close', code => { if (!done) { done = true; clearTimeout(t); resolve({ ok: code === 0, out: outp.trim() }); } });
  });
}
const psq = s => "'" + String(s).replace(/'/g, "''") + "'";
async function preflight() {
  const issues = [];
  const real = lanInterfaces().filter(i => !i.virtual);
  if (!real.length) issues.push({ id: 'nonet', level: 'error', text: 'No Wi-Fi or Ethernet connection found. Connect this laptop to the section network.' });
  if (process.platform !== 'win32') { lastPreflight = { platform: process.platform, checked: true, issues }; return lastPreflight; }
  const exe = process.execPath;
  const r = await ps(`
$ErrorActionPreference='SilentlyContinue'
$p = @(Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ alias = $_.InterfaceAlias; cat = "$($_.NetworkCategory)" } })
$b = @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq ${psq(exe)} -or $_.Program -like '*\\node.exe' } | Get-NetFirewallRule | Where-Object { "$($_.Direction)" -eq 'Inbound' -and "$($_.Action)" -eq 'Block' -and "$($_.Enabled)" -eq 'True' } | ForEach-Object { $_.DisplayName })
$a = @(Get-NetFirewallRule -DisplayName 'CBP Field HQ' | ForEach-Object { $_.DisplayName })
[pscustomobject]@{ profiles = $p; blocks = $b; allow = $a } | ConvertTo-Json -Depth 4 -Compress`);
  if (!r.ok || !r.out) { issues.push({ id: 'nocheck', level: 'info', text: 'Network checks could not run on this laptop. If analysts cannot connect, see the troubleshooting guide.' }); lastPreflight = { platform: 'win32', checked: false, issues }; return lastPreflight; }
  let d = {}; try { d = JSON.parse(r.out); } catch (e) {}
  const arr = v => Array.isArray(v) ? v : (v ? [v] : []);
  const names = new Set(real.map(i => i.name));
  const pub = arr(d.profiles).filter(x => x && x.cat === 'Public' && (names.has(x.alias) || !names.size));
  pub.forEach(x => issues.push({ id: 'public', level: 'error', alias: x.alias, text: `The network "${x.alias}" is set to Public: Windows blocks analysts from connecting.` }));
  if (arr(d.blocks).length) issues.push({ id: 'block', level: 'error', text: 'Windows Firewall has a rule blocking this HQ (often created when the firewall prompt was dismissed).' });
  if (!arr(d.allow).length && !pub.length && !arr(d.blocks).length) issues.push({ id: 'norule', level: 'info', text: 'No firewall rule yet. If Windows asks, choose Allow, or use Fix it to add the rule now.' });
  lastPreflight = { platform: 'win32', checked: true, issues, publicAliases: pub.map(x => x.alias) };
  return lastPreflight;
}
async function fixNetwork() {
  if (process.platform !== 'win32') return { ok: false, text: 'Automatic fix is only available on Windows.' };
  const pf = lastPreflight || await preflight();
  const aliases = pf.publicAliases || [];
  const exe = process.execPath;
  const inner = `
$ErrorActionPreference='SilentlyContinue'
${aliases.map(a => `Set-NetConnectionProfile -InterfaceAlias ${psq(a)} -NetworkCategory Private`).join('\n')}
Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq ${psq(exe)} -or $_.Program -like '*\\node.exe' } | Get-NetFirewallRule | Where-Object { "$($_.Direction)" -eq 'Inbound' -and "$($_.Action)" -eq 'Block' } | Remove-NetFirewallRule
Remove-NetFirewallRule -DisplayName 'CBP Field HQ'
Remove-NetFirewallRule -DisplayName 'CBP Field HQ mDNS'
New-NetFirewallRule -DisplayName 'CBP Field HQ' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${PORT} -Profile Private,Domain | Out-Null
New-NetFirewallRule -DisplayName 'CBP Field HQ mDNS' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 5353 -Profile Private,Domain | Out-Null`;
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  const r = await ps(`try { $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { exit 5 }`, 120000);
  const after = await preflight();
  const left = after.issues.filter(i => i.level === 'error');
  if (!r.ok && left.length) return { ok: false, text: 'The fix was cancelled or not allowed. It needs administrator approval; on a managed work laptop, IT may have to do it.', preflight: after };
  return { ok: !left.length, text: left.length ? 'Some problems remain. On a managed work laptop, IT may have to change these settings.' : 'Fixed. Analysts can connect now.', preflight: after };
}

/* ---------------- Local name (mDNS): cpt1.local ---------------- */
async function freeMdnsName(base) {
  let mdns; try { mdns = require('multicast-dns')(); } catch (e) { return base + '.local'; }
  const mine = new Set(lanAddresses());
  const taken = name => new Promise(res => {
    const done = v => { clearTimeout(t); mdns.removeListener('response', on); res(v); };
    const on = r => { if ((r.answers || []).some(a => a.type === 'A' && a.name && a.name.toLowerCase() === name && !mine.has(a.data))) done(true); };
    mdns.on('response', on);
    const t = setTimeout(() => done(false), 1200);
    try { mdns.query({ questions: [{ name, type: 'A' }] }); } catch (e) { done(false); }
  });
  let name = base + '.local';
  for (let n = 2; n <= 9 && await taken(name); n++) { console.log('  ' + name + ' is already used by another HQ on this network.'); name = base + '-' + n + '.local'; }
  try { mdns.destroy(); } catch (e) {}
  return name;
}
function startMdns() {
  if (!MDNS_HOST) return;
  try {
    const mdns = require('multicast-dns')();
    const SVC = '_cbp-hq._tcp.local', INST = HQ_NAME + '.' + SVC;
    mdns.on('query', q => {
      const qs = q.questions || [];
      if (qs.some(x => x.name && x.name.toLowerCase() === SVC && (x.type === 'PTR' || x.type === 'ANY'))) {
        const a = shownInterfaces().map(i => ({ name: MDNS_HOST, type: 'A', ttl: 120, data: i.ip }));
        mdns.respond({ answers: [{ name: SVC, type: 'PTR', ttl: 120, data: INST }],
          additionals: [{ name: INST, type: 'SRV', ttl: 120, data: { port: PORT, target: MDNS_HOST, priority: 0, weight: 0 } },
            { name: INST, type: 'TXT', ttl: 120, data: ['team=' + (TEAM || HQ_NAME), 'v=' + VERSION] }, ...a] });
      }
      if (!qs.some(x => x.name && x.name.toLowerCase() === MDNS_HOST && (x.type === 'A' || x.type === 'ANY'))) return;
      const answers = shownInterfaces().map(i => ({ name: MDNS_HOST, type: 'A', ttl: 120, flush: true, data: i.ip }));
      if (answers.length) mdns.respond({ answers });
    });
    mdns.on('error', () => {});
  } catch (e) { console.log('  Local name ' + MDNS_HOST + ' unavailable: ' + e.message); }
}

/* ---------------- Certificates ---------------- */
async function loadOrCreateCert() {
  if (args.cert && args.key) {
    const cert = fs.readFileSync(args.cert), key = fs.readFileSync(args.key);
    return { cert, key, fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
  }
  const ips = ['127.0.0.1', ...lanAddresses()];
  const certFile = path.join(CERT_DIR, 'hq-cert.pem'), keyFile = path.join(CERT_DIR, 'hq-key.pem');
  try {
    const cert = fs.readFileSync(certFile), key = fs.readFileSync(keyFile);
    const x = new crypto.X509Certificate(cert), sans = x.subjectAltName || '';
    const valid = new Date(x.validTo) > new Date(Date.now() + 86400000) && ips.every(ip => sans.includes('IP Address:' + ip)) && (!MDNS_HOST || sans.includes('DNS:' + MDNS_HOST));
    if (valid) return { cert, key, fingerprint: x.fingerprint256 };
  } catch (e) { /* create below */ }
  const selfsigned = require('selfsigned');
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Cyber Battle Pro Field HQ' }, { name: 'organizationName', value: 'Cyber Battle Pro' }], {
    keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 30 * 86400000),
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, ...(MDNS_HOST ? [{ type: 2, value: MDNS_HOST }] : []), ...ips.map(ip => ({ type: 7, ip }))] }]
  });
  try { fs.mkdirSync(CERT_DIR, { recursive: true }); fs.writeFileSync(certFile, pems.cert); fs.writeFileSync(keyFile, pems.private, { mode: 0o600 }); } catch (e) { /* read only location: keep in memory */ }
  return { cert: pems.cert, key: pems.private, fingerprint: new crypto.X509Certificate(pems.cert).fingerprint256 };
}

/* ---------------- Network helpers ---------------- */
function lanAddresses() { return lanInterfaces().map(i => i.ip); }
function shownInterfaces() { const all = lanInterfaces(); if (args['all-interfaces']) return all; const real = all.filter(i => !i.virtual); return real.length ? real : all; }
function lanInterfaces() {
  if (HOST !== '0.0.0.0') return [{ ip: HOST, name: 'selected', score: 0, virtual: false }];
  const VIRTUAL = /(vethernet|hyper-v|wsl|virtualbox|vbox|vmware|vmnet|docker|br-|veth|loopback|bluetooth|tailscale|zerotier|utun|tun|tap|vpn|npcap)/i;
  const PREFER = /(wi-?fi|wlan|wireless|ethernet|^en\d|^eth\d|^wl)/i;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) {
    if (!(a.family === 'IPv4' || a.family === 4) || a.internal || a.address.startsWith('169.254.')) continue;
    let score = 50;
    if (PREFER.test(name)) score -= 30;
    if (VIRTUAL.test(name)) score += 40;
    if (/^192\.168\.56\./.test(a.address)) score += 30;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 10;
    if (a.address === '192.168.137.1') score -= 20;
    out.push({ ip: a.address, name, score, virtual: VIRTUAL.test(name) || /^192\.168\.56\./.test(a.address) });
  }
  return out.sort((x, y) => x.score - y.score);
}

/* ---------------- Misc ---------------- */
const WORDS = ['ALPHA', 'ANVIL', 'ARROW', 'ATLAS', 'BADGER', 'BEACON', 'BISON', 'BRAVO', 'CANYON', 'CEDAR', 'COBALT', 'COMET', 'CONDOR', 'COYOTE', 'DELTA', 'EAGLE',
  'EMBER', 'FALCON', 'FOXTROT', 'GRANITE', 'HARBOR', 'HAWK', 'HUNTER', 'INDIGO', 'JAGUAR', 'KESTREL', 'LANCER', 'LYNX', 'MAPLE', 'MARLIN', 'MESA', 'NOMAD',
  'OSPREY', 'OTTER', 'PANTHER', 'PILOT', 'QUARTZ', 'RANGER', 'RAVEN', 'RIDGE', 'SABER', 'SHADOW', 'SIERRA', 'SPARTAN', 'STORM', 'TALON', 'TANGO', 'THUNDER',
  'TIGER', 'TITAN', 'VECTOR', 'VIPER', 'WALRUS', 'WOLF', 'ZULU', 'BOREAL', 'CARIBOU', 'GLACIER', 'HUSKY', 'MOOSE', 'NORTH', 'PRAIRIE', 'TUNDRA', 'YUKON'];
function genCode() { return WORDS[crypto.randomInt(WORDS.length)] + '-' + crypto.randomInt(1000, 10000); }
function genIncident() { const d = new Date(), p = n => String(n).padStart(2, '0'); return 'INC-' + String(d.getUTCFullYear()).slice(2) + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + '-' + p(crypto.randomInt(10, 100)); }
function ask(q) { return new Promise(res => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, a => { rl.close(); res(a || ''); }); }); }
function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, windowsHide: true, stdio: 'ignore' }).on('error', () => {}).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch (e) {}
}
function pauseThenExit(code) { if (process.pkg && process.platform === 'win32' && process.stdin.isTTY) { console.log('  Press Enter to close.'); process.stdin.once('data', () => process.exit(code)); } else process.exit(code); }
function parseArgs(a) { const o = {}; for (let i = 0; i < a.length; i++) { if (!a[i].startsWith('--')) continue; const k = a[i].slice(2), v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; o[k] = v; } return o; }
function printHelp() {
  console.log(`
Cyber Battle Pro Field HQ ${VERSION}

Double click CBP-HQ to start. The first time it asks for the team label and remembers it.

Options:
  --team LABEL       Team label shown to analysts, e.g. "CPT 1"
  --wc ADDRESS       Connect to the White Cell at start, e.g. 192.168.1.50:8450
                     (otherwise use Connect to White Cell in the Section panel)
  --wc-code CODE     Exercise code shown on the White Cell screen. With --white-cell: the code to use
  --white-cell       Run as the White Cell console instead of a team HQ (or type WC as the team)
  --view-code CODE   With --white-cell: code of the read only command view (default: generated)
  --incident ID      Incident ID for this session (default: generated)
  --code CODE        Access code (default: readable random code, e.g. RAVEN-4721)
  --port N           Port (default 8443)
  --name NAME        Local network name, reachable as NAME.local (default: from the team label)
  --host IP          Listen only on this address
  --cert FILE --key FILE   TLS certificate and key (PEM), e.g. from a training CA or your PKI
  --no-browser       Do not open the app at start
  --no-mdns          Do not announce the .local name
  --all-interfaces   Also list virtual adapters (VMware, Hyper-V, WSL, Docker, VPN)
  --http             No TLS at all. Testing only
  --max-clients N    Maximum connected devices (default 25)

Saved sessions (sessions folder next to CBP-HQ):
  --resume FILE      Resume a saved session (a file name, or "latest")
  --passphrase TEXT  Passphrase for the saved session (or set it from the Section panel)
  --no-save          Keep everything in memory only, as before 1.9
`);
}
process.on('uncaughtException', err => {
  console.log('\n  The HQ stopped because of an error:\n  ' + (err && err.stack || err) + '\n');
  if (SAVE.file && saveNow()) console.log('  The session was saved. Start CBP-HQ again and choose it to resume.\n');
  pauseThenExit(1);
});
// Ctrl+C, closing the window, shutdown: keep the session so it can be resumed
function stopped() {
  if (stopHooks.length) { const msg = stopHooks.map(f => f()).filter(Boolean).join('\n  '); console.log('\n  ' + (msg || 'White Cell stopped.') + '\n'); process.exit(0); }
  wcSend({ t: 'hqpaused' });
  if (SAVE.file && saveNow({ pausedAt: new Date().toISOString() })) console.log('\n  Field HQ stopped. The session is saved: start CBP-HQ again and choose it to resume.\n');
  else console.log('\n  Field HQ stopped. Session data held in memory has been cleared.\n');
  process.exit(0);
}
['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].forEach(sig => { try { process.on(sig, stopped); } catch (e) {} });

main();
