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
 * Cyber Battle Pro, White Cell console (2.0)
 * The White Cell is a small server on the exercise network. Each IC connects their HQ to it
 * from the Section panel of the app (address shown on this screen plus the exercise code).
 * The HQ opens the connection, so the White Cell never has to search the network for teams.
 *
 * One port (8450) serves both:
 *   - http://localhost:8450  the White Cell console, this laptop only
 *   - wss://<this laptop>:8450/link  the HQ link, TLS with a self signed certificate
 *     that HQs pin by fingerprint (the fingerprint is shown on the console to compare)
 *
 * The White Cell sees a summary of each team and the RFIs and RFCs addressed to WC.
 * It answers RFIs, decides RFCs and sends injects. The console state is checkpointed to the
 * sessions folder so an exercise paused overnight resumes with its teams, answers and injects.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const SVC = '_cbp-wc._tcp.local';
const MDNS_HOST = 'white-cell.local';

exports.start = async function start({ args, openBrowser, genCode, VERSION, store, DATA_DIR, resume, onStop }) {
  const str = v => (v && v !== true ? String(v) : '');
  const NOSAVE = !!args['no-save'];
  const SAVE = { file: '', pass: '', dirty: false, timer: null, busy: false, at: 0, error: '', startedAt: new Date().toISOString() };
  // No questions at start: the exercise code is generated (or given with --wc-code) and the passphrase is set from the console
  const CODE = (resume ? resume.payload.code : str(args['wc-code']).toUpperCase().trim()) || genCode();
  // Command view: read only, on https://<this laptop>:8450/view, with its own code so it never reveals the exercise code
  let OBS = (resume && resume.payload.obsCode) || str(args['view-code']).toUpperCase().trim() || genCode();
  while (OBS === CODE) OBS = genCode();
  if (resume) { SAVE.file = resume.file; SAVE.pass = resume.pass || ''; SAVE.startedAt = resume.payload.startedAt || SAVE.startedAt; }
  else if (!NOSAVE) { SAVE.pass = str(args.passphrase); SAVE.file = store.newFile(DATA_DIR, 'wc', 'white-cell'); }
  const PORT = Number(args.port) || 8450;
  const hqs = new Map();            // serverId of the HQ -> hq
  const injects = [];               // {id, text, prec, keys, at, sentAt, status}
  const refused = [];               // last refused link attempts, shown on the console
  const failures = new Map();       // ip -> timestamps of wrong codes
  const uiClients = new Set(), viewers = new Set();
  let uiTimer = null, FINGERPRINT = '';
  const short = k => crypto.createHash('sha1').update(k).digest('hex').slice(0, 6);
  const log = s => console.log(`  [${new Date().toISOString().slice(11, 16)}Z] ${s}`);
  const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  /* ---------- HQ links (the HQ connects to us) ---------- */
  function onLink(ws, req) {
    const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
    const now = Date.now(), fails = (failures.get(ip) || []).filter(t => now - t < 600000);
    const deny = reason => { try { ws.send(JSON.stringify({ t: 'denied', reason })); } catch (e) {} setTimeout(() => ws.close(4001, 'Denied'), 50); };
    if (fails.length >= 10) return deny('Too many wrong codes from this laptop. Wait a few minutes.');
    let h = null;
    const helloTimer = setTimeout(() => { if (!h) ws.close(4001, 'No hello'); }, 10000);
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (!h) {
        if (m.t !== 'hqhello') return;
        clearTimeout(helloTimer);
        const team = String(m.team || '').slice(0, 40), sid = String(m.serverId || '').slice(0, 40);
        if (!safeEqual(String(m.code || '').toUpperCase().trim(), CODE)) {
          fails.push(now); failures.set(ip, fails);
          note({ ip, team, reason: 'Wrong exercise code' }); log(`Refused ${team || 'an HQ'} from ${ip}: wrong exercise code`);
          return deny('Wrong exercise code. Check the code shown on the White Cell screen.');
        }
        if (!/^[\w-]{4,40}$/.test(sid)) return deny('This HQ is too old for this White Cell. Update every laptop to the same version.');
        h = hqs.get(sid);
        if (!h) { h = { key: sid, serverId: sid, team: '', address: '', summary: null, items: new Map(), pending: [], ws: null, status: 'offline' }; hqs.set(sid, h); }
        if (h.ws && h.ws !== ws) { try { h.ws.terminate(); } catch (e) {} }     // the same HQ came back on a new connection
        h.ws = ws; h.team = team || h.team; h.address = ip; h.summary = m.summary || h.summary; h.status = 'online'; h.paused = false; h.ended = false;
        ws.send(JSON.stringify({ t: 'accepted', version: VERSION }));
        log(`${h.team || 'HQ'} connected from ${ip}`);
        flushPending(h); pushUi(); markDirty();
        return;
      }
      if (m.t === 'wcsummary') { h.summary = m.summary; pushUi(); markDirty(); return; }
      if (m.t === 'hqpaused') { h.paused = true; log(`${h.team} paused the exercise`); pushUi(); markDirty(); return; }
      if (m.t === 'hqended') { h.ended = true; log(`${h.team} ended its session`); pushUi(); markDirty(); return; }
      if (m.t === 'bye') { h.left = true; return; }
      if (m.t === 'entries') { for (const it of (m.items || []).slice(0, 500)) if (it && it.kind && it.id) h.items.set(it.kind + ':' + it.id, it); pushUi(); markDirty(); }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (!h || h.ws !== ws) return;
      h.ws = null; h.status = h.ended ? 'ended' : h.paused ? 'paused' : h.left ? 'left' : 'offline'; h.left = false;
      log(`${h.team || 'HQ'} ${h.status === 'offline' ? 'connection lost' : h.status}`);
      pushUi();
    });
    ws.on('error', () => {});
  }
  function onViewer(ws, req) {
    const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
    const now = Date.now(), fails = (failures.get(ip) || []).filter(t => now - t < 600000);
    const deny = reason => { try { ws.send(JSON.stringify({ t: 'denied', reason })); } catch (e) {} setTimeout(() => ws.close(4001, 'Denied'), 50); };
    if (fails.length >= 10) return deny('Too many wrong codes from this computer. Wait a few minutes.');
    const t = setTimeout(() => { if (!viewers.has(ws)) ws.close(4001, 'No hello'); }, 10000);
    ws.on('message', raw => {
      if (viewers.has(ws)) return;           // read only: nothing a viewer sends is used
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (m.t !== 'hello') return;
      clearTimeout(t);
      if (!safeEqual(String(m.code || '').toUpperCase().trim(), OBS)) { fails.push(now); failures.set(ip, fails); note({ ip, team: 'Command view', reason: 'Wrong observer code' }); return deny('Wrong code. Use the command view code shown on the White Cell console.'); }
      viewers.add(ws); ws.send(JSON.stringify(viewState())); log(`Command view opened from ${ip}`); pushUi();
    });
    ws.on('close', () => { clearTimeout(t); if (viewers.delete(ws)) pushUi(); });
    ws.on('error', () => {});
  }
  function note(x) { refused.unshift({ ...x, at: new Date().toISOString() }); refused.length = Math.min(refused.length, 8); pushUi(); }
  setInterval(() => linkWss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; try { ws.ping(); } catch (e) {} }), 25000);
  function sendTo(h, items) {
    markDirty();
    if (h.ws && h.ws.readyState === 1 && h.status === 'online') { h.ws.send(JSON.stringify({ t: 'wcpush', items })); return true; }
    h.pending.push(...items); return false;     // delivered when the HQ reconnects
  }
  function flushPending(h) { if (h.pending.length) { const p = h.pending; h.pending = []; sendTo(h, p); } }

  /* ---------- Saved session ---------- */
  function snapshot() {
    return { v: 2, app: VERSION, code: CODE, obsCode: OBS, startedAt: SAVE.startedAt,
      hqs: [...hqs.values()].map(h => ({ key: h.key, serverId: h.serverId, address: h.address, team: h.team, summary: h.summary, pending: h.pending, status: h.status, items: [...h.items.values()] })),
      injects: injects.map(({ timer, ...x }) => x) };
  }
  const meta = () => ({ kind: 'wc', team: 'White Cell', incident: CODE });
  function markDirty() {
    if (!SAVE.file) return;
    SAVE.dirty = true;
    if (SAVE.timer || SAVE.busy) return;
    SAVE.timer = setTimeout(checkpoint, Math.max(5000, SAVE.at + 15000 - Date.now()));
  }
  async function checkpoint() {
    SAVE.timer = null; if (!SAVE.dirty || !SAVE.file) return;
    SAVE.dirty = false; SAVE.busy = true;
    try { await store.saveAsync(SAVE.file, snapshot(), SAVE.pass, meta()); SAVE.at = Date.now(); SAVE.error = ''; }
    catch (e) { SAVE.dirty = true; SAVE.error = e.message; log('Could not save the White Cell session: ' + e.message); }
    SAVE.busy = false; if (SAVE.dirty) markDirty();
  }
  function saveNow() {
    if (!SAVE.file) return false;
    clearTimeout(SAVE.timer); SAVE.timer = null;
    try { store.save(SAVE.file, snapshot(), SAVE.pass, meta()); SAVE.at = Date.now(); SAVE.dirty = false; SAVE.error = ''; return true; }
    catch (e) { SAVE.error = e.message; console.log('  Could not save: ' + e.message); return false; }
  }
  if (onStop) onStop(() => {
    for (const h of hqs.values()) if (h.ws) { try { h.ws.send(JSON.stringify({ t: 'wcpaused' })); } catch (e) {} }
    return saveNow() ? 'White Cell stopped. The session is saved: start CBP-HQ again and choose it to resume.' : '';
  });
  if (resume) {
    const d = resume.payload;
    const rekey = new Map();
    for (const x of d.hqs || []) {
      // 1.9 files keyed teams by address; 2.0 keys them by the HQ's server ID, which survives a new IP overnight
      const sid = x.serverId || x.key;
      rekey.set(x.key, sid);
      const h = { key: sid, serverId: sid, address: String(x.address || '').replace(/:\d+$/, ''), team: x.team || '', summary: x.summary || null,
        items: new Map((x.items || []).map(it => [it.kind + ':' + it.id, it])), pending: x.pending || [], ws: null, status: x.status === 'ended' ? 'ended' : 'paused', ended: x.status === 'ended' };
      hqs.set(sid, h);
    }
    for (const inj of d.injects || []) {
      inj.keys = (inj.keys || []).map(k => rekey.get(k) || k);
      // A scheduled inject whose time passed during the pause is held for the White Cell to send or cancel
      if (inj.status === 'scheduled') {
        const at = new Date(inj.at).getTime();
        if (at > Date.now() + 1000) inj.timer = setTimeout(() => sendInject(inj), at - Date.now()); else inj.status = 'held';
      }
      injects.push(inj);
    }
  }

  /* ---------- Actions from the console ---------- */
  function sendInject(inj) {
    inj.sentAt = new Date().toISOString(); inj.status = 'sent';
    for (const key of inj.keys) {
      const h = hqs.get(key); if (!h) continue;
      sendTo(h, [{ kind: 'wcmsg', id: `${inj.id}.${short(key)}`, data: { type: 'inject', inject: inj.id, text: inj.text, prec: inj.prec, ts: inj.sentAt } }]);
    }
    log(`Inject sent to ${inj.keys.length} team(s)`);
    pushUi();
  }
  function onUi(m) {
    if (m.t === 'remove') {
      const h = hqs.get(m.key); if (!h) return;
      if (h.ws) { try { h.ws.send(JSON.stringify({ t: 'denied', reason: 'Removed by the White Cell.' })); } catch (e) {} setTimeout(() => { try { h.ws && h.ws.close(4001, 'Removed'); } catch (e) {} }, 50); }
      hqs.delete(m.key); pushUi(); markDirty(); return;
    }
    if (m.t === 'passphrase') {
      if (!SAVE.file) return uiNotice('This White Cell was started with --no-save: nothing is saved to disk.');
      const p = String(m.pass || '');
      if (p && p.length < 6) return uiNotice('Use at least 6 characters.');
      SAVE.pass = p; uiNotice(saveNow() ? (p ? 'The saved session is now protected with this passphrase.' : 'Passphrase removed: the session is saved without one.') : 'Could not save: ' + SAVE.error);
      pushUi(); return;
    }
    if (m.t === 'answer') {
      const h = hqs.get(m.key); const text = String(m.text || '').trim().slice(0, 4000);
      const on = m.on === 'rfc' ? 'rfc' : 'rfi';
      const decision = on === 'rfc' && ['Approved', 'Rejected', 'More information required'].includes(m.decision) ? m.decision : '';
      if (!h || (!text && !decision)) return;
      const id = 'ans.' + crypto.randomBytes(5).toString('hex');
      sendTo(h, [{ kind: 'wcmsg', id, data: { type: 'answer', on, ref: m.ref, decision, text, ts: new Date().toISOString() } }]);
      log(`${on.toUpperCase()} ${decision ? decision.toLowerCase() : 'answered'} for ${h.team}`); pushUi(); return;
    }
    if (m.t === 'inject') {
      markDirty();
      const text = String(m.text || '').trim().slice(0, 4000);
      const keys = (m.keys || []).filter(k => hqs.has(k));
      if (!text || !keys.length) return uiNotice('Write the inject and pick at least one team.');
      const inj = { id: 'inj.' + crypto.randomBytes(5).toString('hex'), text, prec: ['FLASH', 'IMMEDIATE', 'PRIORITY', 'ROUTINE'].includes(m.prec) ? m.prec : 'PRIORITY', keys, at: null, sentAt: null, status: 'scheduled' };
      const at = Number(m.at) || 0;
      injects.push(inj);
      if (at > Date.now() + 1000) { inj.at = new Date(at).toISOString(); inj.timer = setTimeout(() => sendInject(inj), at - Date.now()); pushUi(); }
      else sendInject(inj);
      return;
    }
    if (m.t === 'cancel') { const inj = injects.find(x => x.id === m.id && ['scheduled', 'held'].includes(x.status)); if (inj) { clearTimeout(inj.timer); inj.status = 'cancelled'; pushUi(); markDirty(); } return; }
    if (m.t === 'sendnow') { const inj = injects.find(x => x.id === m.id && ['scheduled', 'held'].includes(x.status)); if (inj) { clearTimeout(inj.timer); sendInject(inj); } return; }
    if (m.t === 'endex') {
      for (const h of hqs.values()) if (h.ws) { try { h.ws.send(JSON.stringify({ t: 'denied', reason: 'The White Cell ended the exercise.' })); } catch (e) {} }
      if (SAVE.file) store.remove(SAVE.file);
      SAVE.file = '';
      log('Exercise ended by the White Cell. The saved session was deleted.');
      uiNotice('Exercise ended. You can close this tab.');
      setTimeout(() => process.exit(0), 800);
    }
  }

  /* ---------- Network: addresses, certificate, mDNS ---------- */
  const VIRTUAL = /(vethernet|hyper-v|wsl|virtualbox|vbox|vmware|vmnet|docker|br-|veth|loopback|bluetooth|tailscale|zerotier|utun|tun|tap|vpn|npcap)/i;
  function addresses() {
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) {
      if (!(a.family === 'IPv4' || a.family === 4) || a.internal || a.address.startsWith('169.254.')) continue;
      out.push({ ip: a.address, name, virtual: VIRTUAL.test(name) || /^192\.168\.56\./.test(a.address) });
    }
    const real = out.filter(x => !x.virtual);
    return args['all-interfaces'] || !real.length ? out : real;
  }
  // The HQs pin this certificate by fingerprint, so it does not name any IP address and survives a new address overnight
  async function certificate() {
    const dir = path.join(DATA_DIR, 'certs'), cf = path.join(dir, 'wc-cert.pem'), kf = path.join(dir, 'wc-key.pem');
    if (args.cert && args.key) { const cert = fs.readFileSync(args.cert), key = fs.readFileSync(args.key); return { cert, key, fp: new crypto.X509Certificate(cert).fingerprint256 }; }
    try {
      const cert = fs.readFileSync(cf), key = fs.readFileSync(kf), x = new crypto.X509Certificate(cert);
      if (new Date(x.validTo) > new Date(Date.now() + 7 * 86400000)) return { cert, key, fp: x.fingerprint256 };
    } catch (e) { /* create below */ }
    const pems = await require('selfsigned').generate([{ name: 'commonName', value: 'Cyber Battle Pro White Cell' }, { name: 'organizationName', value: 'Cyber Battle Pro' }], {
      keySize: 2048, algorithm: 'sha256', notAfterDate: new Date(Date.now() + 365 * 86400000),
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 2, value: MDNS_HOST }] }]
    });
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(cf, pems.cert); fs.writeFileSync(kf, pems.private, { mode: 0o600 }); } catch (e) { /* read only location: keep in memory */ }
    return { cert: pems.cert, key: pems.private, fp: new crypto.X509Certificate(pems.cert).fingerprint256 };
  }
  function startMdns() {
    if (args['no-mdns']) return;
    try {
      const mdns = require('multicast-dns')();
      const INST = 'White Cell.' + SVC;
      mdns.on('query', q => {
        const qs = q.questions || [];
        const a = () => addresses().map(i => ({ name: MDNS_HOST, type: 'A', ttl: 120, data: i.ip }));
        if (qs.some(x => x.name && x.name.toLowerCase() === SVC && (x.type === 'PTR' || x.type === 'ANY')))
          mdns.respond({ answers: [{ name: SVC, type: 'PTR', ttl: 120, data: INST }],
            additionals: [{ name: INST, type: 'SRV', ttl: 120, data: { port: PORT, target: MDNS_HOST, priority: 0, weight: 0 } },
              { name: INST, type: 'TXT', ttl: 120, data: ['v=' + VERSION, 'fp=' + FINGERPRINT.slice(0, 23)] }, ...a()] });
        if (qs.some(x => x.name && x.name.toLowerCase() === MDNS_HOST && (x.type === 'A' || x.type === 'ANY'))) { const ans = a(); if (ans.length) mdns.respond({ answers: ans }); }
      });
      mdns.on('error', () => {});
    } catch (e) { console.log('  Local name ' + MDNS_HOST + ' unavailable: ' + e.message); }
  }
  function linkInfo() {
    return { port: PORT, host: args['no-mdns'] ? '' : MDNS_HOST, fingerprint: FINGERPRINT, addresses: addresses().map(i => ({ ip: i.ip, name: i.name, label: `${i.ip}:${PORT}` })) };
  }

  /* ---------- Console state ---------- */
  function state() {
    return {
      t: 'state', code: CODE, version: VERSION, now: Date.now(), link: linkInfo(), refused, view: { code: OBS, watching: viewers.size },
      save: SAVE.file ? { on: true, encrypted: !!SAVE.pass, at: SAVE.at || null, error: SAVE.error || '', resumed: !!resume } : { on: false },
      hqs: [...hqs.values()].map(h => ({ key: h.key, address: h.address, team: h.team, status: h.status, summary: h.summary,
        pending: h.pending.length, items: [...h.items.values()].map(it => ({ kind: it.kind, id: it.id, data: it.data, from: it.from })) })),
      injects: injects.map(({ timer, ...x }) => x)
    };
  }
  function pushUi() {
    if (uiTimer) return;
    uiTimer = setTimeout(() => {
      uiTimer = null; const st = state(), s = JSON.stringify(st);
      uiClients.forEach(c => c.readyState === 1 && c.send(s));
      if (viewers.size) { const v = JSON.stringify(viewState(st)); viewers.forEach(c => c.readyState === 1 && c.send(v)); }
    }, 150);
  }
  // What the command view gets: everything the White Cell sees, without the codes, addresses and settings
  function viewState(st) { const { code, link, refused, save, view, ...rest } = st || state(); return { ...rest, view: true }; }
  function uiNotice(text) { const s = JSON.stringify({ t: 'notice', text }); uiClients.forEach(c => c.readyState === 1 && c.send(s)); }

  /* ---------- One port: console on localhost (http), HQ link on the network (https/wss) ---------- */
  const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' }); res.end(body); };
  const PUBLIC = path.join(__dirname, 'public'), BRAND = path.join(PUBLIC, 'brand');
  const consoleHttp = http.createServer((req, res) => {
    if (!isLocal(req)) return send(res, 403, 'text/plain', 'The White Cell console is only available on the White Cell laptop.');
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/' || p === '/index.html') return fs.readFile(path.join(PUBLIC, 'wc.html'), (e, b) => e ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, 'text/html; charset=utf-8', b));
    const brandFile = p === '/favicon.ico' ? 'favicon.ico' : (/^\/brand\/([\w-]+\.(svg|png|ico))$/.exec(p) || [])[1];
    if (brandFile) return fs.readFile(path.join(BRAND, brandFile), (e, b) => e ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, { svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' }[brandFile.split('.').pop()], b));
    send(res, 404, 'text/plain', 'Not found');
  });
  const uiWss = new WebSocketServer({ noServer: true });
  consoleHttp.on('upgrade', (req, sock, head) => {
    if (!isLocal(req) || new URL(req.url, 'http://x').pathname !== '/ui') return sock.destroy();
    try { if (new URL(req.headers.origin).host !== req.headers.host) return sock.destroy(); } catch (e) { return sock.destroy(); }
    uiWss.handleUpgrade(req, sock, head, ws => {
      uiClients.add(ws); ws.send(JSON.stringify(state()));
      ws.on('message', raw => { try { onUi(JSON.parse(raw)); } catch (e) {} });
      ws.on('close', () => uiClients.delete(ws));
    });
  });
  const tls = await certificate();
  FINGERPRINT = tls.fp;
  const linkHttps = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/cbp/wcinfo') return send(res, 200, 'application/json', JSON.stringify({ app: 'cbp-wc', version: VERSION }));
    if (p === '/view' || p === '/view/') return fs.readFile(path.join(PUBLIC, 'wc.html'), (e, b) => e ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, 'text/html; charset=utf-8', b));
    const brandFile = p === '/favicon.ico' ? 'favicon.ico' : (/^\/brand\/([\w-]+\.(svg|png|ico))$/.exec(p) || [])[1];
    if (brandFile) return fs.readFile(path.join(BRAND, brandFile), (e, b) => e ? send(res, 404, 'text/plain', 'Not found') : send(res, 200, { svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' }[brandFile.split('.').pop()], b));
    send(res, 200, 'text/plain', 'Cyber Battle Pro White Cell. Connect your HQ from the Section panel of the app. Command view: open /view on this address.');
  });
  const linkWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  linkWss.on('connection', onLink);
  const viewWss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  viewWss.on('connection', onViewer);
  linkHttps.on('upgrade', (req, sock, head) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/link') return linkWss.handleUpgrade(req, sock, head, ws => linkWss.emit('connection', ws, req));
    if (p === '/viewws') {
      try { if (new URL(req.headers.origin).host !== req.headers.host) return sock.destroy(); } catch (e) { return sock.destroy(); }
      return viewWss.handleUpgrade(req, sock, head, ws => viewWss.emit('connection', ws, req));
    }
    sock.destroy();
  });
  const front = net.createServer(sock => {
    sock.once('data', buf => {
      sock.pause(); sock.unshift(buf);
      (buf[0] === 22 ? linkHttps : consoleHttp).emit('connection', sock);
      process.nextTick(() => sock.resume());
    });
    sock.on('error', () => {});
  });
  front.on('error', err => {
    console.log(err.code === 'EADDRINUSE' ? `\n  Port ${PORT} is already in use. Is another White Cell running? Close it or start with --port 8451.\n` : '\n  Could not start: ' + err.message + '\n');
    process.exit(1);
  });
  front.listen(PORT, args.host && args.host !== true ? args.host : '0.0.0.0', () => {
    startMdns();
    const L = s => console.log('  ' + s);
    console.log('');
    L('CYBER BATTLE PRO  ·  WHITE CELL  v' + VERSION);
    L('─'.repeat(52));
    L('Exercise code  ' + CODE);
    L('');
    L('ICs connect from the Section panel of their app: Connect to White Cell,');
    L('then this address and the exercise code.');
    if (!args['no-mdns']) L('  ' + MDNS_HOST + ':' + PORT);
    addresses().forEach(i => L('  ' + (i.ip + ':' + PORT).padEnd(22) + i.name));
    if (!addresses().length) L('  (no Wi-Fi or Ethernet connection found)');
    L('');
    L('Certificate  ' + FINGERPRINT.slice(0, 23) + '…');
    L('');
    L('Command view (read only): https://' + ((addresses()[0] || {}).ip || 'this-laptop') + ':' + PORT + '/view   code ' + OBS);
    if (resume) L(`Resumed      ${hqs.size} team(s) and ${injects.length} inject(s) restored. Teams reconnect by themselves when their HQ is back.`);
    L('Saved to     ' + (SAVE.file ? 'sessions' + path.sep + path.basename(SAVE.file) + (SAVE.pass ? ' (encrypted)' : ' (no passphrase yet, set one in the console)') : 'nothing (--no-save)'));
    if (injects.some(i => i.status === 'held')) L('Some scheduled injects came due during the pause: they are held in the console until you send or cancel them.');
    L('');
    L('Console: http://localhost:' + PORT + '   (keep this window open)');
    console.log('');
    if (!args['no-browser']) openBrowser(`http://localhost:${PORT}/`);
  });
  setInterval(() => { if (uiClients.size) pushUi(); }, 15000);
  if (SAVE.file) { saveNow(); setInterval(() => { if (SAVE.dirty && !SAVE.timer && !SAVE.busy) checkpoint(); }, 60000); }
};
