'use strict';
/*
 * PA messaging-layer gateways — tests (no DB; the gateways are
 * spawned as child processes against a stub pa-web).
 * Run: node tests/pa-gateways.test.js
 *
 * Covers:
 *  - wa-gateway: Meta webhook verify handshake (good + bad token)
 *  - wa-gateway: a signed text webhook is forwarded to
 *    POST /api/pa/inbound as {channel:'whatsapp', user_ref, text}
 *    with the x-pa-secret header; a bad signature is rejected 403
 *    and never forwarded
 *  - wa-gateway: /health shape
 *  - telegram-gateway: /health shape with polling disabled
 *  - messaging.js (pa-web outbound): a WhatsApp user is sent via the
 *    wa-gateway /send (text + document, HTML stripped); a Telegram
 *    user delegates to telegram.js; a user with no channel fails
 *    cleanly
 *
 * The gateways' sends toward Meta/Telegram use fake tokens, so those
 * legs fail and are caught inside the gateways by design — the tests
 * assert the PA-facing legs, which are the contract that matters.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WA_GW = path.join(ROOT, 'services/wa-gateway/src/server.js');
const TG_GW = path.join(ROOT, 'services/telegram-gateway/src/server.js');
const registerMessaging = require('../services/pa-web/src/messaging');

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); }
  catch (e) { failures++; console.log('FAIL  ' + name + ' — ' + e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); console.log('PASS  ' + name); }
  catch (e) { failures++; console.log('FAIL  ' + name + ' — ' + e.message); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return true; } catch { /* not up yet */ }
    await sleep(150);
  }
  return false;
}
async function get(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  return { status: r.status, text: await r.text() };
}
async function post(port, p, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, text: await r.text() };
}

(async () => {
  // ---------- stub pa-web: records inbound, records /send ----------
  const inbound = [];
  const sends = [];
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/api/pa/inbound') {
        inbound.push({ headers: req.headers, body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ replies: [{ type: 'text', body: 'stub reply' }] }));
      } else if (req.url === '/send') {
        sends.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const STUB = stub.address().port;

  // ---------- wa-gateway ----------
  const WA_PORT = 18080;
  const waEnv = {
    ...process.env,
    PORT: String(WA_PORT),
    WA_TOKEN: 'fake-token', WA_PHONE_NUMBER_ID: '1401004616433789',
    WA_VERIFY_TOKEN: 'verify123', WA_APP_SECRET: 'appsecret',
    PA_URL: `http://127.0.0.1:${STUB}`, PA_INBOUND_SECRET: 'test-secret',
  };
  const wa = spawn('node', [WA_GW], { env: waEnv, stdio: 'ignore' });
  try {
    await checkAsync('wa-gateway boots and /health answers', async () => {
      assert.ok(await waitFor(async () => (await get(WA_PORT, '/health')).status === 200), 'no health');
      const h = JSON.parse((await get(WA_PORT, '/health')).text);
      assert.strictEqual(h.app, 'wa-gateway');
      assert.strictEqual(h.phone_number_id, '1401004616433789');
    });
    await checkAsync('webhook verify: correct token returns the challenge', async () => {
      const r = await get(WA_PORT, '/wa/webhook?hub.mode=subscribe&hub.verify_token=verify123&hub.challenge=CH42');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.text, 'CH42');
    });
    await checkAsync('webhook verify: wrong token is 403', async () => {
      const r = await get(WA_PORT, '/wa/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=CH42');
      assert.strictEqual(r.status, 403);
    });

    const waBody = JSON.stringify({
      entry: [{ changes: [{ value: { messages: [{
        from: '919812345678', type: 'text', text: { body: '2 kg mirchi' },
      }] } }] }],
    });
    const sign = raw => 'sha256=' + crypto.createHmac('sha256', 'appsecret').update(raw).digest('hex');

    await checkAsync('signed text webhook is forwarded to PA inbound (whatsapp contract)', async () => {
      const before = inbound.length;
      const r = await post(WA_PORT, '/wa/webhook', waBody, { 'x-hub-signature-256': sign(waBody) });
      assert.strictEqual(r.status, 200);
      assert.ok(await waitFor(() => inbound.length > before), 'nothing forwarded');
      const got = inbound[inbound.length - 1];
      assert.strictEqual(got.headers['x-pa-secret'], 'test-secret');
      assert.strictEqual(got.body.channel, 'whatsapp');
      assert.strictEqual(got.body.user_ref, '919812345678');
      assert.strictEqual(got.body.text, '2 kg mirchi');
    });
    await checkAsync('bad signature is rejected 403 and never forwarded', async () => {
      const before = inbound.length;
      const r = await post(WA_PORT, '/wa/webhook', waBody, { 'x-hub-signature-256': 'sha256=deadbeef' });
      assert.strictEqual(r.status, 403);
      await sleep(400);
      assert.strictEqual(inbound.length, before);
    });
  } finally { wa.kill(); }

  // ---------- telegram-gateway ----------
  const TG_PORT = 18082;
  const tg = spawn('node', [TG_GW], {
    env: { ...process.env, PORT: String(TG_PORT), TELEGRAM_BOT_TOKEN: '',
           PA_URL: `http://127.0.0.1:${STUB}`, PA_INBOUND_SECRET: 'test-secret' },
    stdio: 'ignore',
  });
  try {
    await checkAsync('telegram-gateway boots; /health reports polling off without a token', async () => {
      assert.ok(await waitFor(async () => (await get(TG_PORT, '/health')).status === 200), 'no health');
      const h = JSON.parse((await get(TG_PORT, '/health')).text);
      assert.strictEqual(h.app, 'telegram-gateway');
      assert.strictEqual(h.polling, false);
    });
  } finally { tg.kill(); }

  // ---------- messaging.js outbound (pa-web → user, channel-aware) ----------
  const users = {
    1: { telegram_chat_id: 555, whatsapp_ref: null },
    2: { telegram_chat_id: null, whatsapp_ref: '919812345678' },
    3: { telegram_chat_id: null, whatsapp_ref: null },
  };
  const fakePool = { query: async (sql, [id]) => ({ rows: users[id] ? [users[id]] : [] }) };
  const tgCalls = [];
  const fakeTelegram = {
    sendToUser: async (id, text) => { tgCalls.push(['text', id, text]); return { ok: true }; },
    sendDocumentToUser: async (id, buf, fn, cap) => { tgCalls.push(['doc', id, fn]); return { ok: true }; },
  };
  const messaging = registerMessaging(fakePool, fakeTelegram,
    { WA_GATEWAY_URL: `http://127.0.0.1:${STUB}` });

  await checkAsync('messaging: WhatsApp user text goes via wa-gateway /send, HTML stripped', async () => {
    const before = sends.length;
    const r = await messaging.sendToUser(2, 'Your bill from <b>Kavya</b> is ready');
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(sends.length, before + 1);
    assert.deepStrictEqual(sends[sends.length - 1],
      { to: '919812345678', body: 'Your bill from Kavya is ready' });
  });
  await checkAsync('messaging: WhatsApp user document goes via wa-gateway /send as base64', async () => {
    const before = sends.length;
    const r = await messaging.sendDocumentToUser(2, Buffer.from('%PDF-fake'), 'inv.pdf', 'Bill from <b>Kavya</b>');
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const s = sends[sends.length - 1];
    assert.strictEqual(sends.length, before + 1);
    assert.strictEqual(s.to, '919812345678');
    assert.strictEqual(s.filename, 'inv.pdf');
    assert.strictEqual(s.caption, 'Bill from Kavya');
    assert.strictEqual(Buffer.from(s.document_base64, 'base64').toString(), '%PDF-fake');
  });
  await checkAsync('messaging: Telegram user still delegates to telegram.js', async () => {
    const r = await messaging.sendToUser(1, 'hello');
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(tgCalls[tgCalls.length - 1], ['text', 1, 'hello']);
  });
  await checkAsync('messaging: user with no channel fails cleanly (no throw)', async () => {
    const r = await messaging.sendToUser(3, 'hello');
    assert.strictEqual(r.ok, false);
    assert.ok(/no channel/.test(r.error), r.error);
  });

  stub.close();
  console.log(failures ? `\n${failures} FAILURES` : '\nALL GATEWAY TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(1); });
