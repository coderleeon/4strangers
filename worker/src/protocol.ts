export const ROOM_SIZE = 4;
export const MAX_MESSAGE_LENGTH = 1_000;
export const MAX_CLIENT_MESSAGE_BYTES = 8_192;
export const TICKET_TTL_MS = 120_000;

export type MemberState = "idle" | "waiting" | "in-room";

export interface CountryInfo {
  code: string;
  name: string;
}

export interface RoomMember {
  id: string;
  code: string;
  name: string;
  /** Anonymous, country-based handle such as "India" or "India 2". */
  handle: string;
  bot: boolean;
}

export interface MemberAttachment {
  state: MemberState;
  memberId: string;
  joinedAt: number;
  code: string;
  name: string;
  roomId: string | null;
  /**
   * Roster snapshot so a hibernated room can be rebuilt from attachments.
   * Messages are never stored, here or anywhere else.
   */
  roomMembers?: RoomMember[];
  /**
   * When the current room started (epoch ms). Stored only so the one-minute
   * bot-conversation limit still applies after a hibernation wake-up. No
   * message content is ever stored.
   */
  roomStartedAt?: number;
}

export function normalizeMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;

  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();

  if (!cleaned) return null;

  return Array.from(cleaned).slice(0, MAX_MESSAGE_LENGTH).join("");
}

export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

/**
 * WebSocket handshakes are not protected by the browser's CORS rules, so check
 * that a browser page on another origin cannot open our sockets. Native clients
 * (and our integration test) may omit Origin.
 */
export function isAllowedOrigin(
  request: Request,
  allowedOrigins = "",
): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  const requestUrl = new URL(request.url);
  if (originUrl.host === requestUrl.host) return true;

  const allowlist = allowedOrigins
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return allowlist.includes(originUrl.origin);
}

export function parseClientMessage(
  raw: string | ArrayBuffer,
): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw.length > MAX_CLIENT_MESSAGE_BYTES) {
    return null;
  }

  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === 2 || ws.readyState === 3) return;

  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // The socket can close between the readyState check and send().
  }
}

export function closeSocket(
  ws: WebSocket,
  code?: number,
  reason?: string,
): void {
  if (ws.readyState === 2 || ws.readyState === 3) return;

  try {
    if (code === undefined) {
      ws.close();
    } else {
      ws.close(code, reason?.slice(0, 120));
    }
  } catch {
    try {
      ws.close();
    } catch {
      // Already closed.
    }
  }
}

export function replyToClose(
  ws: WebSocket,
  code: number,
  reason: string,
): void {
  if (
    code >= 1000 &&
    code < 5000 &&
    ![1004, 1005, 1006, 1015].includes(code)
  ) {
    closeSocket(ws, code, reason);
  } else {
    closeSocket(ws);
  }
}

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

export function countryInfoFromCode(raw: string | null | undefined): CountryInfo {
  const code = (raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) {
    return { code: "", name: "" };
  }

  let name = code;
  try {
    name = regionNames?.of(code) ?? code;
  } catch {
    name = code;
  }

  return { code, name };
}

/**
 * Country is stamped by the Worker/Pages Function from `request.cf`. The DO
 * never trusts a browser-supplied header because every entry point overwrites
 * it before forwarding the request.
 */
export function withCountryHeader(request: Request): Request {
  const cf = (request as Request & { cf?: { country?: string } }).cf;
  const headers = new Headers(request.headers);

  if (cf?.country) {
    headers.set("x-country-code", cf.country);
  } else {
    headers.delete("x-country-code");
  }

  return new Request(request, { headers });
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function createTicket(secret: string): Promise<string> {
  const body = bytesToBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        exp: Date.now() + TICKET_TTL_MS,
        jti: crypto.randomUUID(),
      }),
    ),
  );
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );

  return `${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

export async function verifyTicket(
  ticket: string,
  secret: string,
): Promise<boolean> {
  const separator = ticket.indexOf(".");
  if (separator <= 0 || separator === ticket.length - 1) return false;

  const body = ticket.slice(0, separator);
  const signature = base64UrlToBytes(ticket.slice(separator + 1));
  if (!signature) return false;

  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    new TextEncoder().encode(body),
  );
  if (!valid) return false;

  const payload = base64UrlToBytes(body);
  if (!payload) return false;

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const exp = (parsed as { exp?: unknown }).exp;
    return typeof exp === "number" && exp > Date.now();
  } catch {
    return false;
  }
}

export function jsonResponse(
  payload: unknown,
  status = 200,
): Response {
  return Response.json(payload, {
    status,
    headers: {
      "cache-control": "no-store",
    },
  });
}

export function jsonError(status: number, message: string): Response {
  return jsonResponse({ error: message }, status);
}
