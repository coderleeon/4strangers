# 4 strangers — Agent Guide

`4strangers` is a zero-registration, four-person anonymous chat. One tap puts a
visitor in a short waiting line; when the gather window closes, up to four real
visitors are placed in a room and any empty seats are filled by friendly bots.
Messages are relayed between the room's sockets and are never stored.

- Frontend URL: **https://4strangers-public.vercel.app** (Vercel, static `public/`)
- Backend: **https://fourstrangers.onrender.com** (self-hosted Node + `ws`)
- Backend Worker: `4strangers-realtime`
- Runtime: Cloudflare Workers + one Durable Object + native WebSockets
- Frontend: static HTML/CSS/JS (no framework, no build step)
- Persistence: **none.** No database, KV, D1, R2 or chat storage. The waiting
  line and room rosters live in Durable Object memory and WebSocket attachments.
- Visual/interaction reference: `https://twostrangers.pages.dev`. The layout and
  design tokens follow it, but branding, logo, and copy are our own; the
  original's token/community blocks are omitted, and its donation bar is
  replaced by our own small `/donate` page (see Donate below).

## Deployment modes (read this first)

The repo ships two interchangeable backends that speak the same WebSocket
protocol:

1. **Cloudflare Workers + Durable Object** — `worker/` + `functions/`. This is
   the original production shape and the one every constraint below describes.
2. **Self-hosted Node + `ws`** — `server/`, paired with the static frontend on
   **EdgeOne Pages**. One Node process owns every socket, so a module-level
   `Map` is valid and a heartbeat `setInterval` is correct. There is no
   Durable Object, no hibernation, and no edge execution limit.

`npm run dev` runs mode 2; `npm run dev:worker` runs mode 1. The rules below
(hibernation, alarms, no `setInterval`, attachments) apply **only** to
mode 1 — do not apply them to `server/`. See
[`MIGRATION-EDGEONE.md`](./MIGRATION-EDGEONE.md) for the EdgeOne runbook.

Read this file before changing the project. If a request conflicts with these
constraints, call it out instead of silently adding a database or a framework.

## Non-negotiable constraints

1. **Four-person rooms.** `ROOM_SIZE = 4`. A room holds exactly four seats:
   real visitors first, then server-side bots for the remaining seats. Never
   create a room with zero real members.
2. **Native WebSockets only.** No Socket.IO, no third-party realtime service.
3. **No database.** Messages are never written to Durable Object storage or any
   other persistent store.
4. **Hibernation is mandatory.** Use `ctx.acceptWebSocket()` and the handlers
   `webSocketMessage`, `webSocketClose`, and `webSocketError`. Never use
   `server.accept()`.
5. **No recurring server heartbeat.** Cloudflare handles protocol ping/pong
   without waking the object. Do not add `setInterval` on the server. The
   gather window uses a Durable Object alarm; short one-shot `setTimeout`s are
   used only for bot behavior, are tracked per room so they can be cleared,
   and may slightly re-schedule the next one-shot (bot chatter chain).
6. **State must survive hibernation.** Rebuild waiting/room state from
   `ws.deserializeAttachment()` and `ctx.getWebSockets()`; never rely on class
   fields for anything that must survive eviction. Attachments carry the room
   roster, never the message transcript.
7. **No user HTML.** Render messages, handles, and country labels with
   `textContent`/DOM nodes, never `innerHTML`.
8. **Same-origin only.** The browser connects to `/ws` and `/api/*` on the Pages
   origin. Pages Functions proxy through the `LOBBY` binding. Never hard-code a
   `workers.dev` URL in the frontend.

## Architecture

```text
Browser (https://4strangers.pages.dev)
  │  GET /            landing
  │  GET /chat        app route (SPA fallback)
  │  GET /donate      donate page (SPA fallback)
  │  POST /api/verify Turnstile gate
  │  WS   /ws         one socket per visitor
  ▼
Cloudflare Pages static assets + Pages Functions
  │  functions/ws.ts             → LOBBY DO fetch
  │  functions/api/[[path]].ts   → LOBBY DO fetch
  ▼
4strangers-realtime Worker
  └── Lobby DO (singleton name "lobby")
        waiting line, gather window, rooms, bots, relay, online, optional tickets
```

A single lobby was chosen deliberately: it makes the waiting line, room
formation, bot behavior, and online count straightforward. For very large
traffic, shard the lobby by region and keep the same protocol; do not
reintroduce per-room client sockets without updating this file and the tests.

## File map

```text
4strangers/
  AGENTS.md                  this file
  README.md                  setup, local testing, deployment
  MIGRATION-EDGEONE.md       EdgeOne Pages + self-hosted backend runbook
  package.json               dev/deploy/typecheck scripts
  edgeone.json               EdgeOne Pages config (SPA rewrites, headers)
  cloud-functions/api/config.js  EdgeOne /api/config bridge (backend origin)
  bridge/
    index.html               "We moved" page for the retired Cloudflare site
    _redirects               every old path serves index.html
    _headers                 no-store so the bridge is never cached
  server/
    index.js                 self-hosted HTTP + WebSocket server, /api/*
    rooms.js                 in-process rooms Map, gather window, relay, bots
  tsconfig.json              strict TS for worker + functions
  wrangler.jsonc             Pages config (project 4strangers, LOBBY binding)
  wrangler.worker.jsonc      Worker config (name 4strangers-realtime)
  worker/src/
    index.ts                 worker router, DO export, asset fallback
    lobby.ts                 waiting line, rooms, bots, relay, online, verify
    protocol.ts              constants, validation, tickets, country helpers
    env.ts                   Env bindings/secrets
  functions/ws.ts            Pages proxy for /ws
  functions/api/[[path]].ts  Pages proxy for /api/*
  public/
    index.html               landing + chat screens
    styles.css               design tokens and responsive layout
    app.js                   routing, verification, room chat state machine
    config.json              CDN-served fallback for /api/config (EdgeOne)
    logo.svg                 brand mark
    favicon.svg
    _redirects               /chat and /donate SPA fallbacks for Pages
  test/ws.test.mjs           four-client end-to-end test
```

## WebSocket protocol

One connection per visitor: `GET /ws` (or `GET /ws?ticket=...` when Turnstile is
enabled). The socket speaks JSON with a short `t` discriminator.

Client → server:

| message | purpose |
| --- | --- |
| `{ "t": "join" }` | enter the waiting line |
| `{ "t": "next" }` | leave the room / requeue |
| `{ "t": "msg", "m": "..." }` | send a chat message |
| `{ "t": "typing" }` | this visitor started typing |
| `{ "t": "stop" }` | this visitor stopped typing |

Server → client:

| message | payload |
| --- | --- |
| `online` | `{ count }` (real socket count; UI ignores it) |
| `country` | `{ code, name }` for this visitor |
| `waiting` | show “Looking for someone…” |
| `room` | `{ id, you, members: [{ id, code, name, handle }] }` |
| `msg` | `{ from, m, code, name, handle }` |
| `typing` / `stop` | `{ from }` |
| `member-left` | `{ id, code, name, handle }` |
| `busy` | server is full (reserved; currently not emitted) |

Behavior:

- A join puts the socket in the waiting line and starts (or joins) the gather
  window (`GATHER_MS = 3200`). If four people are waiting, the room forms
  immediately. Otherwise the oldest visitor waits until the window closes.
- A room always has four seats: the waiting visitors, then bots for the rest.
  A second group is formed if more than four people are waiting.
- Real visitors are never moved into an existing room and bots are never
  replaced mid-chat. Low-traffic visitors who arrive at different times get
  separate rooms; the gather window is what groups simultaneous arrivals.
- `msg` is relayed to every other member of the room. The sender renders its own
  bubble locally. Every relayed message carries the sender's anonymous handle
  and country code.
- `next` removes the clicker from the room, sends `member-left` to the others,
  and immediately requeues the clicker. The room continues for everyone else.
- A close or socket error sends `member-left` to the remaining members.
- `online` is sent only to the socket that just connected; it is not broadcast.
  The frame is cosmetic — the frontend deliberately ignores the real count and
  shows a simulated figure between 20,001 and 98,999 that re-rolls every 3–6.5
  seconds. Broadcasting it to every socket on every connect/disconnect wasted
  outbound bandwidth.
- Handles are country names (`India`, `Brazil`); duplicates in the same room get
  a numeric suffix (`India 2`). They are anonymous and not user-chosen.
- The peer flags are `flagcdn.com` PNGs (the emoji flag is the fallback) because
  Windows does not render flag emoji.
- Country comes from `request.cf.country`; the Worker/Pages Function overwrites
  `x-country-code` before forwarding, so a browser cannot spoof it.

## Bots

Bots exist so a new room never feels empty. They are server-side members in the
same room roster, with a random country (from a 191-country pool that includes
India and its neighbours) and handle.

- **Every bot greets.** When a room forms, each bot seat greets on a staggered
  schedule after a short typing indicator, so all four seats visibly
  participate.
- **Bot-to-bot conversation (solo rooms only).** When a room has exactly one
  real visitor, the bots then talk to *each other* in turns: one opens a topic,
  another responds (often naming the previous bot by handle), sometimes a
  question back. When that visitor sends a message, a bot may answer it or may
  pointedly carry on chatting with the other bots — but never twice in a row:
  after two ignored messages the next one always gets an answer.
- **No bot theatre with real people.** Rooms with 2+ real visitors get none of
  the above: bots greet and reply to real messages with about 35% probability
  (at most once per bot every 4.5 seconds), and never leave on their own.
- **One-minute cap.** A solo bot conversation is hard-capped at
  `BOT_ROOM_LIMIT_MS = 60_000` from room creation. At the limit one bot says
  goodbye, the bots leave one by one, and the lone visitor is requeued with a
  ~900 ms gather so they switch to a fresh room ASAP. The room start time is
  kept in the socket attachment (deadline only) so the cap survives
  hibernation.
- **Languages.** A bot speaks its country's language sometimes (about 1 in 3
  lines, greetings a little more often — Spain→Spanish, France→French,
  Germany→German, India→Hinglish, etc.) and English otherwise. Lines are
  generated from templates + slots (topic/activity/food/addressee/ending),
  and the lobby keeps an in-memory registry of every bot line already sent,
  regenerating until fresh — so a bot never says the exact same text twice.
  Bots are not marked in the UI; their messages
  have the same shape as real messages.
- Bot timers are in-memory, one-shot `setTimeout`s tracked on the room runtime.
  If the object hibernates, pending bot lines are dropped; the room roster is
  rebuilt from attachments and remains usable, and the conversation chain
  restarts when the next real message arrives. This is acceptable because chat
  history is not stored anywhere.

### Self-hosted bot engine (`server/rooms.js`)

The EdgeOne/Node build deliberately uses a smaller, English-only engine:

- **Short burst, then silence.** Each bot greets once, then a solo room gets
  exactly three roast lines (bot → bot, bot → bot comeback, bot → the real
  visitor). After roughly ten seconds the bots stop talking on their own and
  only speak again when a real message arrives. The 60 s solo cap still ends
  the room with a goodbye and a requeue.
- **No repeated lines.** Every line is generated from templates + slots and
  recorded in a process-wide set; the generator retries until the exact line
  has never been sent. This guarantees no repeated line (and therefore no
  repeated bot conversation) for the life of the process. A process restart
  clears the set.
- **Playful roasts.** Bots insult each other and the joining visitor. The copy
  is intentionally sharp but must never use slurs, threats, sexual content, or
  references to protected traits.
- **No outbound model calls.** This engine is local string generation. It makes
  no API or model requests, so bot chatter consumes no provider request quota;
  the cost is a handful of timers and strings per room.

## Games (self-hosted backend only)

Two opt-in games live in chat rooms, started from the 🎮 button:
**Tic-Tac-Toe** (two real players; bots spectate) and **Rock-Paper-Scissors**
(best of three; a bot takes the second seat when the visitor is alone).
Anyone in the room can start one, everyone else watches, and one game runs per
room at a time.

- State lives on `room.game` (`server/rooms.js`) and is never persisted. All
  timers are tracked on `game.timers`, and every callback checks
  `room.game === game`, so a stop, a player disconnect or the 60 s solo cap can
  never leave a stray timer running.
- Frames reuse the `t` discriminator: client
  `{ t: "game", a: "start" | "join" | "move" | "pick" | "stop" }`, server
  `{ t: "game", a: "state", view }` plus `stop` and `error`. The view is a full
  snapshot; RPS picks are omitted until the round is revealed.
- RPS rounds resolve when both players picked or at the 10 s deadline (missing
  picks get a random choice); bots pick in 0.8–2.4 s. TTT validates player,
  turn and empty cell server-side and reports the winning line.
- The Cloudflare Worker backend does not implement games; this is mode 2 only.

## Donate

The landing page starts with a slim expense strip — “I'm a solo dev, not a
millionaire. Your support pays the server bills and keeps 4Strangers from
going offline.” plus a yellow **Donate here** button — and the chat top bar
also carries a “☕ Donate” pill. Both open
the internal `/donate` screen (SPA fallback like `/chat`). That page has
playful begging copy and one outbound CTA:
`https://buymeacoffee.com/leeonjohnwc` (new tab, `rel="noopener noreferrer"`).
It is the only external purchase link; there is no paywall and no token card.
Do not copy the reference site’s token card or branding.

## Verification (Turnstile — on in production)

Turnstile is enabled unless both secrets are absent. Production keys are set
as Worker secrets (a managed widget named `4strangers` for the domains
`4strangers.pages.dev`, `localhost`, `127.0.0.1`); never commit them — locally
they live in the gitignored `.dev.vars`.

- `TURNSTILE_SITE_KEY` — public site key, returned by `/api/config`
- `TURNSTILE_SECRET` — secret used for `siteverify` and (by default) ticket HMAC
- `TICKET_SECRET` — optional separate HMAC secret for tickets

When enabled, the landing page renders the “Verify you are human” widget
immediately (the Start button is hidden until verified), POSTs the token to
`/api/verify`, receives a short-lived HMAC ticket, and opens `/ws?ticket=...`.
Tickets expire after 120 seconds and are validated in the Lobby DO; unticketed
sockets get 401. When the secrets are absent (plain `npm run dev` without
`.dev.vars`), `/api/verify` returns `{ ok: true, ticket: "" }` and `/ws` accepts
unticketed sockets. Do not put the secret in `public/`.

## Conventions

- Strict TypeScript, no `any` unless unavoidable at a runtime boundary.
- Keep protocol strings/constants in `worker/src/protocol.ts`; mirror only the
  documented shape in `public/app.js`.
- Validate at the boundary: JSON frame size, message length (1–1000 Unicode code
  points), WebSocket upgrade header, same-origin `Origin` (missing Origin is
  allowed for native test clients), ticket signature/expiry.
- Use `crypto.randomUUID()` for member IDs and room IDs, and HMAC-SHA-256 for
  tickets.
- The UI should make no network requests other than its own assets, `/api/*`,
  `/ws`, the Satoshi font from Fontshare, country flag PNGs from `flagcdn.com`,
  and (only when verification is on) the Turnstile script/iframe from
  `challenges.cloudflare.com`. No analytics, cookies, or fingerprinting. Flag
  images fall back to the emoji glyph if they fail to load.
- Keep the design tokens in `styles.css` in sync with the reference:
  cream `#fdf6e6`, ink `#3b2b21`, yellow `#f6c445`, line `#e8dcc4`.
- Accessibility: `aria-live` for messages/online/typing, labels on controls,
  visible focus, reduced-motion support.

## Commands

```bash
npm install
npm run dev              # node server/index.js (self-hosted UI + WS, :8787)
npm run dev:worker       # wrangler dev -c wrangler.worker.jsonc (Cloudflare mode)
npm run typecheck        # tsc --noEmit
npm run test:ws          # integration test against a running dev server
npm run deploy:worker    # wrangler deploy -c wrangler.worker.jsonc
npm run deploy:pages     # wrangler pages deploy (project 4strangers)
npm run deploy           # both, worker first
```

Deploy order matters: the Pages Functions bind to `4strangers-realtime`, so
deploy the Worker (and its migration) before Pages.

## Local integration test

Start `npm run dev`, then run `npm run test:ws` in another terminal. The test
checks health/config/verify, connects **four** sockets, confirms they form one
four-seat room, relays a message and typing events to the other three, exercises
`next` and the shrinking room roster, confirms a solo requeue becomes a
bot-filled room after the gather pause, checks the disconnect notice, and
verifies that `GET /ws` without an upgrade returns 426. Against a
verification-on server it asserts a bogus token gets 403 and then skips the
socket steps unless `WS_TICKET` holds a fresh ticket.

If extra browser tabs are connected, the four-client test can be grouped with
them or made to wait. Close stray tabs/sockets before running it.

## Manual UI checks

1. Open `http://localhost:8787`; the landing page should start with the expense
   strip (server-cost sentence + yellow **Donate here**), then the hero with
   cream background and yellow CTA, and no token/community blocks. Clicking
   Donate (strip or in chat) opens `/donate` with the BuyMeACoffee CTA. With
   verification on (`.dev.vars` keys present), the landing shows the
   “Verify you are human” widget instead of the Start button; ticking it
   enters chat. Without keys, Start Chatting enters directly.
2. Click Start Chatting (or pass verification); the chat screen shows
   “Looking for someone…” and a live online count.
3. After the gather pause, a solo visitor gets a room with three bots: the top
   banner reads “You + 3 strangers” with flags and country handles, all three
   bots greet after a short typing pause, then they start talking to *each
   other* (occasionally in their own language, often naming each other).
4. Open a second tab within a few seconds and click Start Chatting; both tabs are
   grouped into the same room (bots fill the rest but do no bot-to-bot
   conversation). Send from each tab; messages appear once, on the correct
   side, with the sender's flag and handle above incoming bubbles.
5. Press Esc (or click Skip) once; the button becomes “Skip?” for 3 seconds.
   Press again; the other tabs show “<handle> left the chat.” and the clicker
   waits for a new room.
6. In a solo bot room, send messages: bots may answer or ignore you and keep
   chatting among themselves, but after two ignored messages the next must get
   an answer. At ~60 seconds from room formation a bot says goodbye, the bots
   leave, and you are switched into a fresh room within a couple of seconds.
7. Close a tab while in a room; the other members see “<handle> left the chat.”
8. Reload `/chat` and `/donate` directly; both must load (verification off:
   chat reconnects; verification on: chat returns to landing verification).
9. Resize to 360 px: no horizontal scroll, 44 px composer controls, safe-area
   padding at the bottom, and the room banner wraps cleanly.
10. Check the console/network panel: only same-origin assets, `/api/config`,
    `/ws`, the Fontshare font, `flagcdn.com` flag images, and (verification on)
    `challenges.cloudflare.com`; no workers.dev requests.

## Deployment notes

- `wrangler.jsonc` is the Pages project config and must keep
  `pages_build_output_dir = "./public"`, the `LOBBY` binding, and
  `script_name = "4strangers-realtime"`.
- The Pages project `4strangers` exists with production branch `main`; its live URL
  is `https://4strangers.pages.dev`. `npm run deploy:pages` passes `--branch main`
  so deploys always reach production even when the local git branch differs.
- `wrangler.worker.jsonc` is the Worker config. Its migration must keep
  `new_sqlite_classes: ["Lobby"]`.
- `public/_redirects` serves `index.html` for `/chat` and `/donate` on Pages;
  locally, `assets.not_found_handling = "single-page-application"` does the
  same.
- The project name `4strangers` produces `4strangers.pages.dev`. If that subdomain
  is unavailable, choose another name and update this file, the README, and the
  page copy.
- The browser never contacts the Worker directly. Keep it that way; add a custom
  domain rather than hard-coding a workers.dev URL.
