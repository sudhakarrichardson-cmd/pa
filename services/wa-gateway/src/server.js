'use strict';
/*
 * wa-gateway — WhatsApp transport for PlotFarms PA (Meta Cloud API).
 *
 * Part of the PA messaging layer, adapted from the textiles wa-gateway
 * (same transport-only design): this service NEVER touches the database
 * and holds the ONLY copy of the WhatsApp token. It normalises Meta
 * Cloud API webhooks into the PA gateway contract and POSTs them to
 * pa-web's POST /api/pa/inbound with the shared PA_INBOUND_SECRET
 * header; pa-web's router owns sessions, registration and routing to
 * the registered apps, and its returned replies are sent back here.
 *
 * Contract in : POST {PA_URL}/api/pa/inbound
 *               headers { 'x-pa-secret': PA_INBOUND_SECRET }
 *               body { channel:'whatsapp', user_ref:<phone>,
 *                      type:'text', text, context }
 * Contract out: { replies:[{type:'text', body}], close?, context? }
 * Internal    : POST /send { to:<phone>, body } or
 *               { to, document_base64, filename, caption } — used by
 *               pa-web (invoice relay / notifications) to push to a
 *               WhatsApp user. Internal Docker network only; Caddy
 *               must NOT expose /send.
 *
 * Voice messages (audio) are transcribed via STT before forwarding.
 * If no STT is configured, the customer gets a polite text request.
 *
 * Webhook setup (Meta app → WhatsApp → Configuration):
 *  - Callback URL: https://wa.plotfarms.com/wa/webhook
 *  - Verify token: WA_VERIFY_TOKEN (any secret string you choose)
 *  - Subscribe to: messages
 *  - If WA_APP_SECRET is set, the X-Hub-Signature-256 header on every
 *    webhook POST is verified against it and bad signatures are
 *    rejected (403) before any processing.
 */

const http = require('http');
const crypto = require('crypto');

const TOKEN            = process.env.WA_TOKEN            || '';
const PHONE_NUMBER_ID  = process.env.WA_PHONE_NUMBER_ID  || '';
const VERIFY_TOKEN     = process.env.WA_VERIFY_TOKEN     || '';
const APP_SECRET       = process.env.WA_APP_SECRET       || '';
const PA_URL           = (process.env.PA_URL || 'http://pa-web:8095').replace(/\/$/, '');
const INBOUND_SECRET   = process.env.PA_INBOUND_SECRET   || '';
const PORT             = Number(process.env.PORT || 8080);
const STT_LANG         = process.env.STT_LANG || 'te-IN';
const GRAPH            = 'https://graph.facebook.com/v18.0';

const sessions = new Map(); // phone → context (mirrors telegram-gateway)
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---- Meta Cloud API helpers ---- */

async function waPost(path, body) {
  const r = await fetch(`${GRAPH}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`WA POST ${path} failed (${r.status}): ${JSON.stringify(data)}`);
  return data;
}

async function sendText(to, text) {
  return waPost(`${PHONE_NUMBER_ID}/messages`, {
    messaging_product: 'whatsapp', to,
    type: 'text', text: { body: text },
  });
}

async function sendDocument(to, base64, filename, caption) {
  // Upload to WA media API first, then send with media_id
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append('file', new Blob([Buffer.from(base64, 'base64')], { type: 'application/pdf' }), filename || 'document.pdf');
  const up = await fetch(`${GRAPH}/${PHONE_NUMBER_ID}/media`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${TOKEN}` },
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const upData = await up.json().catch(() => ({}));
  if (!up.ok || !upData.id) throw new Error(`WA media upload failed (${up.status})`);
  return waPost(`${PHONE_NUMBER_ID}/messages`, {
    messaging_product: 'whatsapp', to,
    type: 'document',
    document: { id: upData.id, filename: filename || 'invoice.pdf', caption: caption || '' },
  });
}

/* ---- STT (Speech-to-Text) ---- */

async function downloadWaMedia(mediaId) {
  // Step 1: get media URL
  const r = await fetch(`${GRAPH}/${mediaId}`, {
    headers: { 'Authorization': `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(10000),
  });
  const meta = await r.json();
  if (!meta.url) throw new Error('no media URL');
  // Step 2: download audio
  const audio = await fetch(meta.url, {
    headers: { 'Authorization': `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(20000),
  });
  return { buffer: Buffer.from(await audio.arrayBuffer()), mime: meta.mime_type || 'audio/ogg' };
}

async function transcribe(audioBuffer, mime) {
  if (process.env.SARVAM_API_KEY) {
    const form = new FormData();
    form.append('file', new Blob([audioBuffer], { type: mime }), 'voice.ogg');
    form.append('language_code', STT_LANG);
    form.append('model', 'saarika:v2');
    const r = await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST',
      headers: { 'api-subscription-key': process.env.SARVAM_API_KEY },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`Sarvam STT ${r.status}`);
    const d = await r.json();
    return d.transcript || null;
  }
  if (process.env.GOOGLE_STT_KEY) {
    const encoding = mime.includes('ogg') ? 'OGG_OPUS' : 'WEBM_OPUS';
    const r = await fetch(`https://speech.googleapis.com/v1/speech:recognize?key=${process.env.GOOGLE_STT_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { encoding, languageCode: STT_LANG, alternativeLanguageCodes: ['hi-IN', 'en-IN'] },
        audio: { content: audioBuffer.toString('base64') },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const d = await r.json();
    return d.results?.[0]?.alternatives?.[0]?.transcript || null;
  }
  return null; // No STT configured
}

/* ---- Inbound message handler ---- */

async function handleMessage(phone, text) {
  const context = sessions.get(phone) || {};
  const r = await fetch(`${PA_URL}/api/pa/inbound`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-pa-secret': INBOUND_SECRET },
    body: JSON.stringify({ channel: 'whatsapp', user_ref: phone, type: 'text', text, context }),
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) log('PA INBOUND', r.status, JSON.stringify(data).slice(0, 200));
  for (const reply of data.replies || []) {
    if (reply.type === 'text') await sendText(phone, reply.body).catch(e => log('SEND ERR', e.message));
  }
  if (data.close) sessions.delete(phone);
  else if (data.context) sessions.set(phone, data.context);
}

async function processWebhookEntry(entry) {
  for (const change of entry.changes || []) {
    const val = change.value;
    if (!val || !val.messages) continue;
    for (const msg of val.messages) {
      const phone = msg.from;
      try {
        if (msg.type === 'text' && msg.text?.body) {
          await handleMessage(phone, msg.text.body);
        } else if (msg.type === 'audio' && msg.audio?.id) {
          let transcript = null;
          try {
            const { buffer, mime } = await downloadWaMedia(msg.audio.id);
            transcript = await transcribe(buffer, mime);
          } catch (e) {
            log('STT error', e.message);
          }
          if (transcript) {
            await handleMessage(phone, transcript);
          } else {
            await sendText(phone, 'దయచేసి మీ order text లో పంపండి / Please send your order as a text message.').catch(() => {});
          }
        } else if (msg.type === 'button' && msg.button?.text) {
          // Template quick-reply tap — the button title is the message.
          await handleMessage(phone, msg.button.text);
        } else if (msg.type === 'interactive' &&
                   (msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title)) {
          await handleMessage(phone, msg.interactive.button_reply?.title || msg.interactive.list_reply.title);
        } else {
          // Sticker, image, reaction, etc.
          await sendText(phone, 'దయచేసి text message పంపండి / Please send a text message.').catch(() => {});
        }
      } catch (e) {
        log('MESSAGE ERROR', phone, e.message);
      }
    }
  }
}

/* ---- HTTP server ---- */

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function signatureOk(rawBody, header) {
  if (!APP_SECRET) return true; // check disabled until the secret is set
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex');
  const given = header.slice('sha256='.length);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // Webhook verification (GET) — handle both /wa/webhook and /whatsapp/webhook
  if (req.method === 'GET' && (url.pathname === '/wa/webhook' || url.pathname.startsWith('/whatsapp/webhook'))) {
    const mode      = url.searchParams.get('hub.mode');
    const token     = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    log(`VERIFY mode=${mode} token_match=${token === VERIFY_TOKEN} has_challenge=${!!challenge}`);
    if (!mode) {
      // Meta probe GET (no hub params) — acknowledge so Meta proceeds to real verification
      res.writeHead(200); return res.end('ok');
    }
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      res.writeHead(200); return res.end(challenge || '');
    }
    res.writeHead(403); return res.end('forbidden');
  }

  // Incoming messages (POST)
  if (req.method === 'POST' && (url.pathname === '/wa/webhook' || url.pathname.startsWith('/whatsapp/webhook'))) {
    const raw = await readBody(req).catch(() => Buffer.alloc(0));
    if (!signatureOk(raw, req.headers['x-hub-signature-256'])) {
      log('WEBHOOK SIGNATURE REJECTED');
      res.writeHead(403); return res.end('bad signature');
    }
    // Acknowledge immediately (Meta requires 200 within 20 s)
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    try {
      const body = JSON.parse(raw.toString('utf8'));
      for (const entry of body.entry || []) {
        processWebhookEntry(entry).catch(e => log('ENTRY ERROR', e.message));
      }
    } catch (e) {
      log('WEBHOOK PARSE ERROR', e.message);
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, app: 'wa-gateway', phone_number_id: PHONE_NUMBER_ID || 'not-set' }));
  }

  // Internal /send endpoint — used by pa-web (invoice relay, notifications)
  if (req.method === 'POST' && url.pathname === '/send') {
    const raw = await readBody(req).catch(() => Buffer.alloc(0));
    try {
      const b = JSON.parse(raw.toString('utf8'));
      if (b.document_base64) {
        await sendDocument(b.to, b.document_base64, b.filename, b.caption);
      } else {
        await sendText(b.to, b.body);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      log('SEND FAILED', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => log(`wa-gateway (PA) on ${PORT} (phone_id=${PHONE_NUMBER_ID || 'not-set'}, pa=${PA_URL}, signature=${APP_SECRET ? 'on' : 'off'})`));
