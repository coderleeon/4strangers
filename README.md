# 4 strangers

Talk to someone new. An anonymous, text-only chat that drops you into a room of
**four people** — you plus three strangers. Empty seats are filled by friendly
bots so a new room never feels dead.

Built on **Cloudflare Workers + Durable Objects + native WebSockets**. The
frontend is a static page. There is no database and no message persistence: the
waiting line and room rosters live in Durable Object memory (backed by
hibernatable WebSocket attachments), and messages are relayed between browsers.

- Production: `https://4strangers.pages.dev`
- Backend Worker: `4strangers-realtime`
- Room size: **4**
- No accounts. No history. No Socket.IO. No frameworks.

The layout and interaction follow `twostrangers.pages.dev`; the branding, logo,
copy, and code are our own. The original’s token card and Discord/Telegram
links are intentionally omitted; its donation bar is replaced by a small
`/donate` page (top “☕ Donate” pill → BuyMeACoffee).

See [`AGENTS.md`](./AGENTS.md) for architecture, protocol, and constraints.

> **Deploying to EdgeOne Pages?** The static frontend runs on EdgeOne and the
> realtime backend moves to a self-hosted Node + `ws` process. See
> [`MIGRATION-EDGEONE.md`](./MIGRATION-EDGEONE.md) for the runbook, the file
> list, and why Durable Objects cannot be replaced by an in-memory `Map` in a
> serverless function.

## Why this deployment shape?

Cloudflare Pages **cannot define** Durable Object classes, but Pages Functions
can bind to Durable Objects exported by a separate Worker. The browser connects
to same-origin `wss://4strangers.pages.dev/ws`; a Pages Function forwards the
upgrade through the `LOBBY` binding. The browser never contacts `*.workers.dev`,
which avoids regional workers.dev connectivity problems and needs no custom
domain.

```text
browser
  │  wss://4strangers.pages.dev/ws
  ▼
Pages static assets + Pages Functions
  │  functions/ws.ts
  │  functions/api/[[path]].ts
  ▼
4strangers-realtime Worker
  └── Lobby DO (singleton "lobby")
        waiting line, four-seat rooms, bots, relay, online, optional tickets
```

## Run locally

Requirements: Node 20+; a Cloudflare or EdgeOne account only for deployment.

```bash
npm install
npm run dev            # self-hosted Node backend + public/ on :8787
# or:
npm run dev:worker     # original Cloudflare Worker/DO mode on :8787
```

Open <http://localhost:8787>. Both modes serve the UI and the WebSocket from one
origin, so the frontend connects to `/ws` with no configuration.

In a second terminal:

```bash
npm run test:ws
```

The test opens four sockets, joins them into one room, relays messages and
typing events, exercises Next and disconnect notices, and checks the HTTP
boundary. Close extra browser tabs first so they cannot share the test room.

To try the UI by hand, open one tab and click **Start Chatting**: after a short
gather pause you get a four-seat room with bots. Open a second tab within a few
seconds to be grouped with a real person instead.

## Deploy

> Deployment needs `wrangler login` and a Cloudflare account that can claim the
> `4strangers` Pages project name.

Deploy the Durable Object Worker first, then the Pages site:

```bash
npx wrangler login
npx wrangler pages project create 4strangers --production-branch main  # first time only
npm run deploy:worker
npm run deploy:pages
```

Or both in order after the project exists:

```bash
npm run deploy
```

`wrangler.worker.jsonc` deploys `4strangers-realtime`; `wrangler.jsonc` deploys the
Pages project `4strangers`, producing `https://4strangers.pages.dev`. `deploy:pages`
passes `--branch main` because the Pages production branch is `main` even though
the repo may be checked out on another branch; without it, deployments land on a
preview alias instead of production. The Pages `LOBBY` binding points at
`4strangers-realtime`, so keep the two configs in sync.
If `4strangers.pages.dev` is unavailable, choose another project name and update
both configs, the docs, and the footer.

### Human verification (Cloudflare Turnstile)

Verification is **on in production**. The landing page renders Cloudflare’s
“Verify you are human” widget immediately (managed mode); passing it exchanges
a token at `POST /api/verify` for a short-lived HMAC ticket, and `/ws` rejects
unticketed sockets with 401.

The widget (`4strangers`, domains `4strangers.pages.dev`, `localhost`,
`127.0.0.1`) was created on the account and its keys live in Worker secrets —
never in the repo:

```bash
npx wrangler secret put TURNSTILE_SITE_KEY -c wrangler.worker.jsonc
npx wrangler secret put TURNSTILE_SECRET -c wrangler.worker.jsonc
# optional: keep tickets on a separate HMAC key
npx wrangler secret put TICKET_SECRET -c wrangler.worker.jsonc
```

Locally, copy the same two values into `.dev.vars` (gitignored) to test the
gate; without them `npm run dev` runs with verification off, which is what
`npm run test:ws` uses for its full socket steps. Against a verification-on
server the test checks the HTTP endpoints (including that a bogus token gets
403) and skips the live socket steps unless you pass a fresh ticket as
`WS_TICKET` (tickets live for 120 seconds).

## How matching works

1. A client opens `/ws` and sends `{ "t": "join" }`.
2. The `Lobby` Durable Object adds the socket to the waiting line and starts a
   gather window (3.2 seconds), or joins one already running.
3. When four people are waiting, the room forms immediately. Otherwise the
   oldest visitor waits for the window to close.
4. A room always has four seats: real visitors first, then server-side bots for
   the empty seats. If more than four people are waiting, another room forms.
5. Every member gets an anonymous handle based on their country (`India`,
   `Brazil`, `India 2`). `room` carries the roster to each client.
6. Messages and typing events are relayed to the other three members. The
   sender renders its own bubble locally.
7. `next` sends `member-left` to the room and puts the clicker back in the line;
   the room continues for everyone else. A disconnect does the same.

The waiting line and room rosters are rebuilt from `ctx.getWebSockets()` and
attachments after every wake, so hibernation cannot lose a room. No message is
ever written to storage.

### Bots

Bots keep the room alive at launch. Bot countries are drawn from a
191-country pool (India and its neighbours included), and a bot sometimes
speaks its country's language (Spanish for Spain, French for France, German
for Germany, Hinglish for India, …) and English the rest of the time:

- A solo visitor gets three bots after the gather pause. Every bot greets
  after a short typing indicator, so all four seats visibly participate.
- **Solo rooms:** the bots then talk to *each other* in turns — openers,
  responses naming the previous bot, follow-up questions. When you message,
  a bot may answer you or ignore you and keep chatting with the other bots,
  but never twice in a row (the third message always gets an answer).
- **One-minute cap:** solo bot banter stops at 60 seconds. A bot says goodbye,
  the bots leave, and you are switched into a fresh room within a couple of
  seconds.
- **Rooms with 2+ real people:** no bot-to-bot conversation and no ignoring —
  bots just greet and occasionally reply (35%) like normal members, and they
  never leave on their own.
- **Never the same line twice:** bot lines are generated from templates +
  slots (topic, activity, food, who they're answering, endings), and the lobby
  keeps an in-memory registry of every bot line already sent, regenerating
  until the line is brand new. The conversation is always different.

Bots are not labelled in the UI; that is deliberate for the launch experience.
Bot timers are in-memory and one-shot; after a hibernation the roster
(including the room start time used for the one-minute cap) survives but any
pending bot line is dropped and the conversation chain restarts on the next
real message.

### Donate

A “☕ Donate” pill at the top of the landing page and chat top bar opens
`/donate`: playful begging copy plus one button to
<https://buymeacoffee.com/leeonjohnwc>. No paywall, no token card.

## Hibernation

The Lobby uses the Hibernation WebSocket API:

- `ctx.acceptWebSocket(server)` instead of `server.accept()`
- `webSocketMessage` / `webSocketClose` / `webSocketError`
- `serializeAttachment` / `deserializeAttachment` for per-socket state
- no server `setInterval` or heartbeat timers

Cloudflare answers protocol ping/pong frames automatically without waking the
object. The gather window uses a Durable Object alarm (only the deadline is
stored); one-shot `setTimeout`s are used only for bot lines.

## Limits and privacy

- Chat message: 1–1000 Unicode code points; 8 KiB JSON frame cap.
- Client transcript: last 400 messages, in memory only.
- Online counter: simulated client-side, fluctuates between 20,001 and 98,999;
  it is not a real headcount.
- Country flags: small PNGs from `flagcdn.com`, with the emoji flag as a
  fallback. No IP address or user identity is sent — just the country code of
  each room member.
- Ticket: HMAC-SHA-256, 120-second expiry (when Turnstile is enabled).
- Country: `request.cf.country`, overwritten at the edge; no geolocation API.
- No analytics, cookies, or fingerprinting. The only third-party requests are
  the Satoshi font from Fontshare and country flag images from `flagcdn.com`.
- WebSocket `Origin` is checked; missing `Origin` is allowed for native clients.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Serve UI + WebSockets locally on `:8787` |
| `npm run typecheck` | Strict TypeScript check for Worker + Pages Functions |
| `npm run test:ws` | End-to-end four-client test against a running dev server |
| `npm run deploy:worker` | Deploy `4strangers-realtime` and its migration |
| `npm run deploy:pages` | Deploy static site + Pages Functions |
| `npm run deploy` | Deploy Worker, then Pages |

## Layout

```text
wrangler.worker.jsonc   DO Worker config (also serves public/ locally)
wrangler.jsonc          Pages config (Pages Functions + LOBBY binding)
worker/src/             Worker router, Lobby DO, protocol helpers
functions/              Same-origin Pages proxies for /ws and /api/*
public/                 Static UI (index.html, styles.css, app.js, logo)
test/ws.test.mjs        Four-client end-to-end test
```
