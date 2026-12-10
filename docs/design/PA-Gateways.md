# PA Messaging-Layer Gateways — WhatsApp + Telegram

Status: built 2026-12-09. Owner direction: *"WhatsApp/Telegram or
messaging should be handled in messaging layer"* — channels belong to
the messaging layer, not to individual apps and not to pa-web.

## What was built

Two transport-only gateway services in this repo, adapted from the
textiles gateway implementations (which proved the pattern live for
Padmavathi Textiles):

| Service | Path | Port | Talks to |
|---|---|---|---|
| wa-gateway | `services/wa-gateway` | 8080 | Meta Cloud API ⇄ pa-web |
| telegram-gateway | `services/telegram-gateway` | 8082 | Telegram Bot API ⇄ pa-web |

Plus, in pa-web:

- `src/messaging.js` — channel-aware outbound. The invoice relay no
  longer assumes Telegram: a WhatsApp user's bill goes out through
  the wa-gateway's `/send`; a Telegram user's through telegram.js.
- Home page WhatsApp link — `https://wa.me/15551641703` (Meta test
  number +1 555-164-1703) beside every Telegram link (nav, hero,
  chat section, final CTA, footer).

## The contract (same as textiles, retargeted)

```
customer ──► gateway ──► POST {PA_URL}/api/pa/inbound
                          header x-pa-secret: PA_INBOUND_SECRET
                          { channel:'whatsapp'|'telegram',
                            user_ref:<phone|chat_id>, type:'text',
                            text, context }
pa-web router ──► { replies:[{type:'text', body}], close?, context? }
gateway ──► sends the replies on the channel
```

And the reverse leg, for app-initiated messages (invoice relay,
notifications):

```
pa-web ──► POST {WA_GATEWAY_URL}/send
           { to, body }  or  { to, document_base64, filename, caption }
```

## Rules that carry over from textiles

- **Transport only.** Gateways never touch the database; pa-web's
  router is the single writer for every channel.
- **The WhatsApp token lives only in the wa-gateway.** Apps and
  pa-web never hold it.
- **Voice notes** are transcribed in the gateway (Sarvam primary,
  Google STT fallback, `STT_LANG=te-IN`) and forwarded as text; with
  no STT configured the customer is politely asked to type.
- **`/send` is internal** (Docker network only) — Caddy must never
  expose it.
- Sessions/context are held by the gateway per user exactly as in
  textiles; the router's own Postgres sessions remain authoritative.

## What differs from the textiles versions

1. **Target**: `PA_URL` (default `http://pa-web:8095`) +
   `/api/pa/inbound`, with the `x-pa-secret` header pa-web requires.
   (Textiles posts to its app `/inbound` with no secret.)
2. **Webhook signature check**: when `WA_APP_SECRET` is set, the
   wa-gateway verifies `X-Hub-Signature-256` (HMAC-SHA256,
   timing-safe compare) and rejects bad signatures with 403 before
   processing. The textiles live build does not verify; PA's does.
3. **Button/list replies** on WhatsApp are forwarded as their title
   text (a quick-reply tap is a message).
4. **Container names** are `pa-wa-gateway` / `pa-telegram-gateway`,
   so PA's gateways can sit beside the textiles ones on one host.

## Decisions to know

- **One WhatsApp number = one webhook.** PA's POC uses the Meta
  test number +1 (555) 164-1703 — that is what the home-page link
  opens. Test numbers only reach recipients added in the Meta app
  (max 5). A production PA number needs its own webhook pointing at
  this gateway, on its own hostname (DEPLOY.md §4c recommends
  `pa-wa.plotfarms.com`, leaving the textiles route untouched).
- **Telegram bot tokens**: a bot is either polled or webhook-served,
  never both. The telegram-gateway therefore needs a dedicated
  consumer bot token; pa-web's built-in Telegram keeps its own bot
  (employee link + AI chat) until/unless that bot is migrated.
- **Router readiness**: the router already keys users by channel —
  `pa.users.whatsapp_ref` for WhatsApp, `telegram_chat_id` for
  Telegram — so no migration was needed for WhatsApp users.

## Tests

`tests/pa-gateways.test.js` (10 checks, offline): webhook verify
handshake (good/bad token), signed text webhook forwarded to PA
inbound in the exact contract with the secret header, bad signature
rejected and never forwarded, telegram-gateway health, and the
messaging.js outbound split (WhatsApp via gateway /send with HTML
stripped, Telegram delegated, no-channel fails cleanly).
`tests/run.sh` additionally asserts the home page carries the
WhatsApp link.
