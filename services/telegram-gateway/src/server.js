'use strict';
/*
 * telegram-gateway — Telegram transport for PlotFarms PA.
 *
 * Part of the PA messaging layer, adapted from the textiles
 * telegram-gateway (the Telegram twin of wa-gateway): TRANSPORT ONLY,
 * this container NEVER touches the database. It long-polls a Telegram
 * bot and normalizes updates into the PA gateway contract, POSTing
 * them to pa-web's POST /api/pa/inbound with the shared
 * PA_INBOUND_SECRET header; pa-web's router owns sessions,
 * registration and routing, and its returned replies are sent back
 * here.
 *
 * Contract in : POST {PA_URL}/api/pa/inbound
 *               headers { 'x-pa-secret': PA_INBOUND_SECRET }
 *               body { channel:'telegram', user_ref:<chat_id>,
 *                      type:'text', text, context }
 * Contract out: { replies:[{type:'text', body}], close?, context? }
 * Internal    : POST /send { to:<chat_id>, body } or
 *               { to, document_base64, filename, caption } — used by
 *               pa-web for invoice PDFs / notifications (same shape
 *               as wa-gateway's /send). Internal network only.
 *
 * BOT TOKEN NOTE: a Telegram bot can be served by long-polling OR by
 * a webhook, never both. This gateway polls, so its token must NOT be
 * the token pa-web's built-in Telegram webhook uses (the employee
 * link/AI bot). Give the PA consumer bot its own token here; see
 * docs/design/PA-Gateways.md.
 */
const http = require('http');

const TOKEN    = process.env.TELEGRAM_BOT_TOKEN || '';
const PA_URL   = (process.env.PA_URL || 'http://pa-web:8095').replace(/\/$/, '');
const INBOUND_SECRET = process.env.PA_INBOUND_SECRET || '';
const PORT     = Number(process.env.PORT || 8082);
const API      = `https://api.telegram.org/bot${TOKEN}`;
const STT_LANG = process.env.STT_LANG || 'te-IN';
const sessions = new Map(); // chat_id -> context (mirrors wa-gateway sessions)
let offset = 0;

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function tg(method, payload) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`telegram ${method} failed: ${data.description || res.status}`);
  return data.result;
}

/* ---- STT for voice messages ---- */

async function transcribeVoice(fileId) {
  // Step 1: get file path from Telegram
  const info = await tg('getFile', { file_id: fileId });
  const filePath = info.file_path;
  // Step 2: download OGG/OPUS audio
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${filePath}`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`TG file download ${r.status}`);
  const buffer = Buffer.from(await r.arrayBuffer());

  if (process.env.SARVAM_API_KEY) {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: 'audio/ogg' }), 'voice.ogg');
    form.append('language_code', STT_LANG);
    form.append('model', 'saarika:v2');
    const sr = await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST',
      headers: { 'api-subscription-key': process.env.SARVAM_API_KEY },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (!sr.ok) throw new Error(`Sarvam STT ${sr.status}`);
    const d = await sr.json();
    return d.transcript || null;
  }
  if (process.env.GOOGLE_STT_KEY) {
    const gr = await fetch(`https://speech.googleapis.com/v1/speech:recognize?key=${process.env.GOOGLE_STT_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { encoding: 'OGG_OPUS', languageCode: STT_LANG, alternativeLanguageCodes: ['hi-IN', 'en-IN'] },
        audio: { content: buffer.toString('base64') },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const d = await gr.json();
    return d.results?.[0]?.alternatives?.[0]?.transcript || null;
  }
  return null;
}

async function handleUpdate(u) {
  const msg = u.message;
  if (!msg || !msg.chat) return;
  const chatId = String(msg.chat.id);

  // Handle voice messages via STT
  if (msg.voice && !msg.text) {
    let transcript = null;
    try { transcript = await transcribeVoice(msg.voice.file_id); } catch (e) { log('STT error', e.message); }
    if (transcript) {
      msg.text = transcript;
    } else {
      await tg('sendMessage', { chat_id: chatId, text: 'దయచేసి text లో పంపండి / Please send your order as a text message.' }).catch(() => {});
      return;
    }
  }

  if (!msg.text) {
    await tg('sendMessage', { chat_id: chatId, text: 'దయచేసి text message పంపండి / Please send a text message.' }).catch(() => {});
    return;
  }
  const res = await fetch(`${PA_URL}/api/pa/inbound`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-pa-secret': INBOUND_SECRET },
    body: JSON.stringify({ channel: 'telegram', user_ref: chatId, type: 'text', text: msg.text, context: sessions.get(chatId) || {} }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) log('PA INBOUND', res.status, JSON.stringify(data).slice(0, 200));
  for (const r of data.replies || []) {
    if (r.type === 'text') await tg('sendMessage', { chat_id: chatId, text: r.body });
  }
  if (data.close) sessions.delete(chatId);
  else if (data.context) sessions.set(chatId, data.context);
}

async function poll() {
  if (!TOKEN) { log('TELEGRAM_BOT_TOKEN not set — polling disabled'); return; }
  log('polling started');
  for (;;) {
    try {
      const res = await fetch(`${API}/getUpdates?timeout=30&offset=${offset}`);
      const data = await res.json();
      if (data.ok) {
        for (const u of data.result) {
          offset = u.update_id + 1;
          handleUpdate(u).catch(e => log('update error', e.message));
        }
      } else {
        log('getUpdates not ok:', data.description || '');
        await new Promise(r => setTimeout(r, 5000));
      }
    } catch (e) {
      log('poll error', e.message);
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, app: 'telegram-gateway', polling: !!TOKEN }));
  }
  if (req.method === 'POST' && url.pathname === '/send') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      try {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (b.document_base64) {
          const form = new FormData();
          form.append('chat_id', String(b.to));
          if (b.caption) form.append('caption', b.caption);
          form.append('document', new Blob([Buffer.from(b.document_base64, 'base64')], { type: 'application/pdf' }), b.filename || 'document.pdf');
          const r = await fetch(`${API}/sendDocument`, { method: 'POST', body: form });
          const d = await r.json().catch(() => ({}));
          if (!d.ok) throw new Error(d.description || 'sendDocument failed');
        } else {
          await tg('sendMessage', { chat_id: String(b.to), text: b.body });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        log('SEND FAILED', e.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => { log('telegram-gateway (PA) on', PORT, `(pa=${PA_URL})`); poll(); });
