import type { Lobby } from "./lobby";

export interface Env {
  LOBBY: DurableObjectNamespace<Lobby>;
  ASSETS?: Fetcher;
  /** Optional comma-separated exact origins allowed to open sockets. */
  ALLOWED_ORIGINS?: string;
  /** Set both keys to turn Cloudflare Turnstile on before chat. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  /** Optional separate HMAC key for short-lived chat tickets. */
  TICKET_SECRET?: string;
}
