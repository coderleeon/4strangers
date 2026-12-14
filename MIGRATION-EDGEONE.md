# Migrating to EdgeOne Pages

This guide moves the **static frontend** to Tencent EdgeOne Pages and keeps the
realtime chat on a **self-hosted Node + `ws` backend**. It is the "path C" plan:
EdgeOne hosts files, one long-lived Node process owns the sockets and rooms.

> Why not EdgeOne Cloud Functions for the WebSocket? They cap a single execution
> at 30 s by default (120 s max via `cloudFunctions.maxDuration`) and each
> instance has its own module memory. A room roster in a `Map` would be
> unreachable from another instance and would die with the invocation, so four
> strangers could not reliably share a room. A single Node process makes the
> `Map` valid and removes the time limit.

## Architecture

```text
Browser
  │  GET /            static assets          → EdgeOne Pages
  │  GET /chat        SPA fallback            → EdgeOne Pages
  │  GET /api/config  { wsUrl }               → EdgeOne Cloud Function
  │  POST /api/verify Turnstile gate          → Node backend (CORS)
  │  WS   /ws         realtime chat           → Node backend (direct wss://)
  ▼
EdgeOne Pages (static)          Node backend (server/)
  public/                         HTTP: /api/health, /api/config, /api/verify
  edgeone.json                    WS:   /ws
  cloud-functions/api/config.js   rooms: in-process Map, bots, relay
```

EdgeOne rewrites are internal only, so `/ws` cannot be proxied from EdgeOne to
the backend. The browser connects to `PUBLIC_WS_URL` directly; that origin must
be in `ALLOWED_ORIGINS` on the backend.

## Files

Created:

| File | Purpose |
| --- | --- |
| `server/index.js` | Node HTTP + WebSocket server, `/api/*`, static serving for local dev |
| `server/rooms.js` | In-process `Map` of rooms, gather window, relay, simplified bots |
| `cloud-functions/api/config.js` | EdgeOne function returning `{ verify, siteKey, wsUrl }` |
| `edgeone.json` | SPA rewrite (`/* → /index.html`), security/cache headers |
| `.env.example` | Backend environment template |
| `Dockerfile` | Optional container image for Fly/Render/VPS |
| `MIGRATION-EDGEONE.md` | This file |

Modified:

| File | Change |
| --- | --- |
| `public/app.js` | WebSocket origin from `/api/config`; exponential-backoff auto-reconnect; `/api/verify` can be cross-origin |
| `package.json` | `ws` dependency; `dev` now runs `server/index.js`, `dev:worker` keeps Wrangler |
| `AGENTS.md` | Documents the two deployment modes and the new file map |
| `.gitignore` | Keeps `.env.example` tracked |

Deleted:

| File | Why |
| --- | --- |
| `public/_redirects` | Replaced by the `/* → /index.html` rewrite in `edgeone.json` |

The Cloudflare backend (`worker/`, `functions/`, `wrangler*.jsonc`) is untouched
and still deployable with `npm run deploy:worker`.

## 1. Run locally

```bash
npm install
npm run dev            # http://localhost:8787 — static + WebSocket, same origin
npm run test:ws        # in a second terminal
```

With no `.env`, verification is off, `/api/config` returns `wsUrl: ""`, and the
frontend connects to the same origin. Copy `.env.example` to `.env` when you
need to point the page at a remote backend or turn on Turnstile.

## 2. Deploy the backend

Any host that runs a persistent Node process works: Fly.io, Render, Railway, a
VPS, or a container.

```bash
# example: Fly.io
fly launch --no-deploy
fly secrets set ALLOWED_ORIGINS="https://your-project.edgeone.site" \
               PUBLIC_WS_URL="https://your-app.fly.dev"
fly deploy
```

```bash
# example: plain VPS
node server/index.js          # or: pm2 start server/index.js --name 4strangers
```

Requirements:

- The process must stay alive (no scale-to-zero, no per-request functions).
- Exactly **one** instance. Two instances = two separate sets of rooms.
- TLS termination in front (`wss://`). A reverse proxy must forward the
  `Upgrade` and `Connection` headers.

### When upgrades fail but `/api/health` is fine

Observed on a Render free instance at ~700 live sockets: `/api/health` answered
instantly (the proxy reuses its pooled connection) while every *new*
connection got `500`/`502` after a handshake hang, and raw `curl` WebSocket
tests failed the same way. That pattern means the process cannot accept new
connections — it is out of file descriptors or its accept queue is full — not a
WebSocket bug.

Cheap things that are already in place: the server asks for a 2,048-entry
accept backlog (`LISTEN_BACKLOG`), coalesces the cosmetic `online` broadcast,
and `/api/health` reports `rssMb` and `activeResources` so the next occurrence
is diagnosable. What actually raises the ceiling is a bigger instance (more
CPU and a higher file-descriptor limit) or a host/VPS sized for a few hundred
long-lived sockets. A free 0.1-CPU instance is enough for a trickle of rooms,
not for hundreds of simultaneous sockets.

Run it behind Nginx:

```nginx
location /ws {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

## 3. Deploy the frontend on EdgeOne

1. Push the repo to GitHub/GitLab and import it in the EdgeOne Makers console.
2. Build command: leave empty (there is no build step).
3. Output directory: `public` (also pinned in `edgeone.json`).
4. Add environment variables:

| Variable | Value |
| --- | --- |
| `BACKEND_ORIGIN` | Public backend origin, e.g. `https://your-app.fly.dev` |
| `TURNSTILE_SITE_KEY` | Optional; renders the widget when set |

5. Deploy, then add the generated EdgeOne domain to the backend's
   `ALLOWED_ORIGINS` and restart the backend.

`edgeone.json` also sets `nosniff`, `SAMEORIGIN`, `Referrer-Policy`, and
`Permissions-Policy`, plus a `no-cache` index and short-cache app assets.

## 4. Environment variables

Backend (`server/.env` or host dashboard):

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `8787` | |
| `HOST` | `0.0.0.0` | |
| `ALLOWED_ORIGINS` | empty | Comma-separated browser origins. EdgeOne domain required. |
| `PUBLIC_WS_URL` | empty | Advertised by `/api/config`. Must be the public `https://` origin. |
| `TURNSTILE_SITE_KEY` | empty | With the secret, enables verification. |
| `TURNSTILE_SECRET` | empty | Never expose to the browser. |
| `TICKET_SECRET` | `TURNSTILE_SECRET` | Optional separate HMAC key. |

## 5. Verification (Turnstile)

Same flow as before: the page renders the widget, POSTs the token to
`${PUBLIC_WS_URL}/api/verify`, receives a 120-second HMAC ticket, and opens
`/ws?ticket=...`. The backend checks the ticket when both Turnstile keys are
set. Cross-origin POSTs are allowed only for origins in `ALLOWED_ORIGINS`.

### `/api/config` has a static backup

`cloud-functions/api/config.js` is a Cloud Function, and Cloud Functions can
fail independently of the static site (`INTERNAL_CLOUD_FUNCTION_INVOCATION_FAILED`).
When that happened the page fell back to a same-origin socket, which EdgeOne
answers with `404`/`545`, so the chat reconnected forever with no way forward.

`public/config.json` therefore ships the same shape from the CDN, and
`loadConfig()` tries `/api/config` first, then `/config.json`. On the Node
server, `/config.json` is answered dynamically (same payload as `/api/config`),
so a self-hosted deployment never advertises the Render origin. Update both
`public/config.json` and the EdgeOne env var when the backend origin changes.

When only `TURNSTILE_SITE_KEY` is set on EdgeOne but the backend has no secret,
the widget still appears and verification passes instantly (the backend returns
`{ ok: true, ticket: "" }`). Set both keys on **both** sides for real gating.

## 6. The 30-second question

You asked whether to reconnect every 25 s or fall back to polling. With the
self-hosted backend, **neither is needed**: the process has no execution limit,
so the socket stays open until the tab closes or the network drops.

What is implemented:

- **Server heartbeat:** a 30 s WebSocket ping. Clients answer with pong
  automatically, half-open sockets are terminated, and NAT bindings stay warm.
  This never touches room state or sends UI frames.
- **Frontend backoff:** on an unexpected close, the page reconnects after
  1 s, then 2 s, 4 s, 8 s, capped at 15 s, with jitter. The attempt counter
  resets on a successful open. Clicking Retry reconnects immediately.
- **Honest connection states:** a hung proxy handshake is abandoned after 8 s
  (`CONNECT_TIMEOUT_MS`) instead of leaving the page on “Connecting…” forever.
  After a drop the hint reads “They all decided to abandon you. Reconnecting…”,
  and after two failed attempts “They’re not coming back. Retrying…” with the
  Retry button visible, so a visitor is never stuck on a message that claims a
  room is being found when no socket exists. Always “they”: the copy does not
  try to count who left.
- **Reconnect is a re-join.** The new socket enters the gather window again.
  The old room continues for everyone else and shows a `member-left` notice,
  exactly like the Cloudflare build. Preserving the seat across a reconnect
  would need a session token plus a grace period; it is deliberately not
  implemented yet because it changes the disconnect semantics the test suite
  pins down.

A 25 s reconnect would be actively harmful: every cycle would requeue all four
people and wipe their local transcript. Polling would need strongly consistent
shared state, which EdgeOne KV does not provide.

## 7. Differences from the Cloudflare build

| Area | Cloudflare | Self-hosted Node |
| --- | --- | --- |
| Room state | One Durable Object per lobby, hibernation-safe | One `Map` in one process |
| Socket limit | Edge limit | OS/file-descriptor limit of the host |
| Restart | Object rehydrates from attachments | Rooms are lost; clients reconnect |
| Country | `request.cf.country` | `cf-ipcountry` / `x-country-code` header, else "Stranger" |
| Bots | 191 countries, multilingual templates | 33 countries, short English roast burst, unique lines |
| 60 s solo cap | Yes | Yes |
| Scale | Horizontal | Vertical only (one instance) |

If traffic ever outgrows one process, shard by room code into multiple
instances with sticky routing; do not put the rooms in KV.

## 8. Retiring the old Cloudflare Pages site

The old site (`https://4strangers.pages.dev`) is not connected to GitHub — its
`Git Provider` is `No` and deployments come from `wrangler pages deploy`. A
`git push` therefore does **not** update it. Deploy the bridge explicitly:

```bash
npx wrangler pages deploy bridge --project-name 4strangers --branch main
```

`bridge/` is intentionally separate from `public/` because EdgeOne serves that
same `public/` folder. Editing `public/index.html` would replace the new site's
homepage and, if it contained a redirect, point EdgeOne at itself.

The bridge shows "We moved!" and sends visitors to the live frontend URL after
five seconds. `bridge/_redirects` makes every old path (`/chat`, `/donate`, deep
links) show it too. Change the `TARGET` constant in `bridge/index.html` if the
frontend domain changes.

## 9. Frontend on Vercel (current)

EdgeOne suspended the `4strangers` project for a content violation, so the
static frontend moved to Vercel. The Render backend is unchanged.

- Import the repo in Vercel, set **Root Directory** to `public`, framework
  preset **Other**, no build command.
- `public/vercel.json` holds the SPA rewrites (`/chat`, `/donate` →
  `/index.html`), security headers and cache policy. It only applies when the
  Root Directory is `public`; if you deploy from the repo root instead, move
  it there and add `"outputDirectory": "public"`.
- `/api/config` does not exist on Vercel. `loadConfig()` falls back to
  `public/config.json`, which must keep the current backend origin (Riven).
- Add the Vercel origin to `ALLOWED_ORIGINS` on the backend host, or the
  WebSocket upgrade is rejected with 403 (it is also in
  `FIRST_PARTY_ORIGINS`, so it works even without the env var).
- `bridge/index.html` now points the old Cloudflare site at the Vercel URL
  (`https://4strangers-public.vercel.app` placeholder until the real domain exists).

## 10. Backend on Riven (current)

The Node backend also runs on **Riven Deploy** (Udaan plan). The code needs no
Riven-specific changes:

- `server/index.js` reads `PORT` from the environment (Riven injects it) and
  binds `HOST`, which defaults to `0.0.0.0`. The 8787 fallback is for local runs.
- `package.json` has `"start": "node server/index.js"` and `"engines": { "node": ">=20" }`.
- `Dockerfile` is optional; if Riven builds a Docker image it will use it.
- The Vercel origin is always allowed (`FIRST_PARTY_ORIGINS`), and
  `ALLOWED_ORIGINS` adds any extra origins from the environment.

Environment variables on Riven:

| Variable | Value |
| --- | --- |
| `ALLOWED_ORIGINS` | `https://4strangers-public.vercel.app` |
| `PUBLIC_WS_URL` | the Riven public URL, e.g. `https://4strangers-xxxx.rivendeploy.com` |
| `NODE_ENV` | `production` |
| `PORT` | do not set; Riven injects it |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `TICKET_SECRET` | only for verification |

After the first Riven deploy, put the Riven URL in `public/config.json`
(`wsUrl`) and push so Vercel redeploys the frontend.

## 11. Rollback
The Cloudflare deployment is untouched. To go back, point the frontend at its
own origin (`PUBLIC_WS_URL`/`wsUrl` empty) and serve `public/` from the Pages
project with `wrangler pages deploy --branch main`.
