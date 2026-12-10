'use strict';
/*
 * messaging.js — channel-aware outbound sends for pa-web.
 *
 * The messaging layer owns the channels: pa-web never talks to Meta
 * or Telegram directly for PA users. To reach a user it asks the
 * gateway that serves their channel:
 *   - Telegram users → telegram.js (pa-web's built-in bot) today;
 *     the telegram-gateway /send has the same shape when that bot
 *     moves to the gateway.
 *   - WhatsApp users → POST {WA_GATEWAY_URL}/send on the PA
 *     wa-gateway (services/wa-gateway), which alone holds the
 *     WhatsApp token.
 *
 * Used by the invoice relay (server.js): after a store approves a
 * PA order, the bill must come back on the SAME channel the user
 * ordered on. Before this module the relay only knew Telegram, so a
 * WhatsApp user's invoice had nowhere to go.
 *
 * A user is reached on Telegram when they have a telegram_chat_id,
 * otherwise on WhatsApp when they have a whatsapp_ref (the router
 * stores exactly one of the two per registration). WhatsApp does not
 * render HTML, so tags are stripped from WhatsApp-bound text.
 */

module.exports = function registerMessaging(pool, telegramHandler, env = process.env) {
  const WA_URL = (env.WA_GATEWAY_URL || 'http://pa-wa-gateway:8080').replace(/\/$/, '');
  const q = (sql, params) => pool.query(sql, params);
  const stripHtml = s => String(s || '').replace(/<[^>]+>/g, '');

  async function userChannels(paUserId) {
    const r = await q(
      'SELECT telegram_chat_id, whatsapp_ref FROM pa.users WHERE id=$1 AND active=true',
      [paUserId]);
    return r.rows[0] || null;
  }

  async function gatewaySend(payload) {
    try {
      const r = await fetch(`${WA_URL}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) {
        return { ok: false, error: data.error || `wa-gateway /send ${r.status}` };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `wa-gateway unreachable: ${e.message}` };
    }
  }

  // Send a text message to a PA user by their pa.users.id, on their
  // own channel. Returns { ok: true } or { ok: false, error }.
  async function sendToUser(paUserId, text) {
    try {
      const u = await userChannels(paUserId);
      if (!u) return { ok: false, error: 'user not found' };
      if (u.telegram_chat_id) return telegramHandler.sendToUser(paUserId, text);
      if (u.whatsapp_ref) return gatewaySend({ to: u.whatsapp_ref, body: stripHtml(text) });
      return { ok: false, error: 'user has no channel' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // Send a PDF document to a PA user by their pa.users.id, on their
  // own channel. buffer is a Buffer of PDF bytes.
  async function sendDocumentToUser(paUserId, buffer, filename, caption) {
    try {
      const u = await userChannels(paUserId);
      if (!u) return { ok: false, error: 'user not found' };
      if (u.telegram_chat_id) return telegramHandler.sendDocumentToUser(paUserId, buffer, filename, caption);
      if (u.whatsapp_ref) {
        return gatewaySend({
          to: u.whatsapp_ref,
          document_base64: Buffer.from(buffer).toString('base64'),
          filename: filename || 'invoice.pdf',
          caption: stripHtml(caption),
        });
      }
      return { ok: false, error: 'user has no channel' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return { sendToUser, sendDocumentToUser };
};
