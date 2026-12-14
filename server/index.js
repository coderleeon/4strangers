"use strict";

/**
 * Self-hosted HTTP + WebSocket entry point.
 *
 * The static frontend is deployed to EdgeOne Pages. This process is the
 * realtime backend: it serves /ws plus the small /api/* surface (/health,
 * /config, /verify) and, in development, also serves ../../public so one
 * command runs the whole app.
 *
 * Run: node server/index.js
 *
 * Environment:
 *   PORT                 default 8787
 *   HOST                 default 0.0.0.0
 *   ALLOWED_ORIGINS      comma-separated browser origins allowed to connect
 *   PUBLIC_WS_URL        backend origin advertised by /api/config
 *   TURNSTILE_SITE_KEY   optional; verification stays off unless both keys are set
 *   TURNSTILE_SECRET     optional
 *   TICKET_SECRET        optional separate HMAC key for tickets
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { Lobby, ROOM_SIZE } from "./rooms.js";

// Optional .env next to package.json. No dependency needed on Node 20.12+.
try {
  process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
} catch {
  // No .env file: use the real environment.
}

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";

const normalizeOrigin = (entry) => entry.trim().replace(/\/+$/, "").toLowerCase();

/**
 * First-party browser origins. They are always allowed so a stale
 * `ALLOWED_ORIGINS` (for example, still naming a retired EdgeOne preview
 * domain) cannot lock visitors out of the chat with a 403 handshake.
 */
const FIRST_PARTY_ORIGINS = [
  "https://4strangers-public.vercel.app",
  "https://4strangers.pages.dev",
];

const ALLOWED_ORIGINS = new Set(
  [...(process.env.ALLOWED_ORIGINS ?? "").split(","), ...FIRST_PARTY_ORIGINS]
    .map(normalizeOrigin)
    .filter(Boolean),
);

const PUBLIC_WS_URL = (process.env.PUBLIC_WS_URL ?? "").replace(/\/+$/, "");
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY ?? "";
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET ?? "";
const TICKET_SECRET = process.env.TICKET_SECRET || TURNSTILE_SECRET;

const TICKET_TTL_MS = 120_000;
const MAX_BODY_BYTES = 16 * 1024;
const HEARTBEAT_MS = 30_000;
/**
 * Node's default accept backlog is 511. A busy lobby (hundreds of long-lived
 * sockets) can fill it during a burst, and the proxy in front then reports 502
 * for upgrades even though the process is healthy. Ask for more room; the OS
 * clamps to its own limit (net.core.somaxconn).
 */
const LISTEN_BACKLOG = 2_048;

const PUBLIC_DIR = resolve(fileURLToPath(new URL("../public", import.meta.url)));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const lobby = new Lobby();
const wss = new WebSocketServer({ noServer: true });

const verificationEnabled = () =>
  Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET);

/* ------------------------------------------------------------------- helpers */

function originAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.host === request.headers.host) return true;
    return ALLOWED_ORIGINS.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Country is only trusted when a proxy in front of this server stamps it. The
 * browser cannot set these headers on a WebSocket upgrade it does not control,
 * and EdgeOne/Cloudflare overwrite them at the edge. With no trusted header the
 * visitor simply gets the "Guest" handle and a globe flag.
 */
function countryCodeFromRequest(request) {
  const candidates = [
    request.headers["cf-ipcountry"],
    request.headers["x-country-code"],
    request.headers["x-vercel-ip-country"],
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const code = candidate.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) return code;
  }

  return "";
}

function corsHeaders(request) {
  const origin = request.headers.origin;
  if (!origin) return {};

  const parsed = (() => {
    try {
      return new URL(origin);
    } catch {
      return null;
    }
  })();

  const allowed =
    parsed !== null &&
    (parsed.host === request.headers.host ||
      ALLOWED_ORIGINS.has(parsed.origin.toLowerCase()));

  if (!allowed) return {};

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function sendJsonResponse(response, status, payload, request) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...(request ? corsHeaders(request) : {}),
  });
  response.end(body);
}

function sendText(response, status, text, request) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...(request ? corsHeaders(request) : {}),
  });
  response.end(text);
}

function readJsonBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];

    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectBody(new Error("payload too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (chunks.length === 0) {
        resolveBody(null);
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectBody(new Error("invalid json"));
      }
    });

    request.on("error", rejectBody);
  });
}

/* ------------------------------------------------------------- verification */

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function createTicket() {
  const body = base64Url(
    JSON.stringify({ exp: Date.now() + TICKET_TTL_MS, jti: randomUUID() }),
  );
  const signature = createHmac("sha256", TICKET_SECRET)
    .update(body)
    .digest("base64url");

  return `${body}.${signature}`;
}

function verifyTicket(ticket) {
  if (!TICKET_SECRET) return false;

  const separator = ticket.indexOf(".");
  if (separator <= 0 || separator === ticket.length - 1) return false;

  const body = ticket.slice(0, separator);
  const provided = Buffer.from(ticket.slice(separator + 1));
  const expected = Buffer.from(
    createHmac("sha256", TICKET_SECRET).update(body).digest("base64url"),
  );

  if (provided.length !== expected.length) return false;
  if (!timingSafeEqual(provided, expected)) return false;

  try {
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    );
    return typeof payload.exp === "number" && payload.exp > Date.now();
  } catch {
    return false;
  }
}

async function checkTurnstile(token, remoteIp) {
  const body = new URLSearchParams({
    secret: TURNSTILE_SECRET,
    response: token,
  });
  if (remoteIp) body.set("remoteip", remoteIp);

  const response = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    { method: "POST", body },
  );

  if (!response.ok) return false;

  const result = await response.json();
  return result?.success === true;
}

/* --------------------------------------------------------------------- static */

async function serveStatic(request, response, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendText(response, 405, "Method not allowed", request);
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendText(response, 400, "Bad request", request);
    return;
  }

  const isSpaRoute =
    pathname === "/" ||
    pathname === "/chat" ||
    pathname === "/chat/" ||
    pathname === "/donate" ||
    pathname === "/donate/";

  const target = isSpaRoute ? "/index.html" : pathname;
  const filePath = resolve(PUBLIC_DIR, `.${target}`);

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
    sendText(response, 404, "Not found", request);
    return;
  }

  let info;
  try {
    info = await stat(filePath);
  } catch {
    sendText(response, 404, "Not found", request);
    return;
  }

  if (!info.isFile()) {
    sendText(response, 404, "Not found", request);
    return;
  }

  response.writeHead(200, {
    "Content-Type":
      MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": isSpaRoute ? "no-cache" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders(request),
  });

  if (request.method === "HEAD") {
    response.end();
    return;
  }

  createReadStream(filePath).pipe(response);
}

/* ----------------------------------------------------------------------- http */

async function handleHttp(request, response) {
  const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);

  if (request.method === "OPTIONS") {
    response.writeHead(204, corsHeaders(request));
    response.end();
    return;
  }

  if (url.pathname === "/api/health") {
    sendJsonResponse(
      response,
      200,
      {
        ok: true,
        service: "4strangers",
        roomSize: ROOM_SIZE,
        verification: verificationEnabled(),
        botEngine: "roast-v1",
        rooms: lobby.rooms.size,
        online: lobby.onlineCount(),
        rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
        uptimeSec: Math.round(process.uptime()),
        activeResources: process.getActiveResourcesInfo().length,
        now: Date.now(),
      },
      request,
    );
    return;
  }

  if (url.pathname === "/api/config" || url.pathname === "/config.json") {
    // The static /config.json also ships in public/ as the EdgeOne fallback for
    // when the Cloud Function that serves /api/config is unavailable. Locally
    // the dynamic answer wins, so the fallback never points a dev at production.
    sendJsonResponse(
      response,
      200,
      {
        verify: verificationEnabled(),
        siteKey: verificationEnabled() ? TURNSTILE_SITE_KEY : null,
        wsUrl: PUBLIC_WS_URL,
      },
      request,
    );
    return;
  }

  if (url.pathname === "/api/verify") {
    if (request.method !== "POST") {
      sendJsonResponse(response, 405, { error: "Use POST to verify." }, request);
      return;
    }

    if (!verificationEnabled()) {
      sendJsonResponse(response, 200, { ok: true, ticket: "" }, request);
      return;
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch {
      sendJsonResponse(response, 400, { error: "Invalid request body." }, request);
      return;
    }

    const token =
      body && typeof body === "object" && typeof body.token === "string"
        ? body.token
        : "";

    if (!token) {
      sendJsonResponse(response, 400, { error: "Missing verification token." }, request);
      return;
    }

    let passed = false;
    try {
      passed = await checkTurnstile(token, request.socket.remoteAddress);
    } catch {
      passed = false;
    }

    if (!passed) {
      sendJsonResponse(response, 403, { error: "Verification failed." }, request);
      return;
    }

    sendJsonResponse(response, 200, { ok: true, ticket: createTicket() }, request);
    return;
  }

  if (url.pathname === "/ws") {
    // A normal GET on this path is a mistake the test suite pins down.
    sendJsonResponse(
      response,
      426,
      { error: "This endpoint expects a WebSocket upgrade." },
      request,
    );
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    sendJsonResponse(response, 404, { error: "Unknown endpoint." }, request);
    return;
  }

  await serveStatic(request, response, url);
}

/* ------------------------------------------------------------------ websocket */

function rejectUpgrade(socket, status, message) {
  const body = JSON.stringify({ error: message });
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: application/json; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body,
  );
  socket.destroy();
}

const server = createServer((request, response) => {
  handleHttp(request, response).catch((error) => {
    console.error("HTTP handler failed:", error);
    if (!response.headersSent) sendText(response, 500, "Server error", request);
    else response.destroy();
  });
});

server.on("error", (error) => {
  // EMFILE/ENFILE here means the process is out of file descriptors; surfacing
  // it in the logs is the difference between "mystery 502s" and a diagnosis.
  console.error("HTTP server error:", error);
});

server.on("upgrade", (request, socket, head) => {
  void (async () => {
    const url = new URL(
      request.url,
      `http://${request.headers.host ?? "localhost"}`,
    );

    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (!originAllowed(request)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    if (verificationEnabled()) {
      const ticket = url.searchParams.get("ticket") ?? "";
      if (!ticket || !verifyTicket(ticket)) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  })();
});

wss.on("connection", (ws, request) => {
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  lobby.connect(ws, { code: countryCodeFromRequest(request) });

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    lobby.handleMessage(ws, data.toString("utf8"));
  });

  ws.on("close", () => lobby.handleClose(ws));
  ws.on("error", () => lobby.handleClose(ws));
});

/**
 * Node does not answer protocol pings on its own. A 30-second ping detects
 * half-open mobile sockets and keeps NAT bindings alive; it never renders
 * anything and does not touch room state.
 */
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

server.on("close", () => clearInterval(heartbeat));

server.listen({ port: PORT, host: HOST, backlog: LISTEN_BACKLOG }, () => {
  const shown = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log(
    `4strangers backend on http://${shown}:${PORT} — rooms: ${lobby.rooms.size}, verification: ${
      verificationEnabled() ? "on" : "off"
    }`,
  );
  if (PUBLIC_WS_URL) console.log(`advertising WebSocket origin ${PUBLIC_WS_URL}`);
  console.log(`allowed browser origins: ${[...ALLOWED_ORIGINS].join(", ")}`);
});

function shutdown(signal) {
  console.log(`\n${signal} received — closing ${wss.clients.size} socket(s).`);
  clearInterval(heartbeat);
  for (const ws of wss.clients) {
    try {
      ws.close(1001, "server shutting down");
    } catch {
      // Already closed.
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
