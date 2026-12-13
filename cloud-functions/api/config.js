/**
 * Same-origin config endpoint for EdgeOne Pages.
 *
 * The static page cannot be built with an environment variable baked in (there
 * is no build step), so it asks this function where the realtime backend lives.
 * Set BACKEND_ORIGIN in the EdgeOne project environment, for example:
 *
 *   BACKEND_ORIGIN = https://chat-api.example.com
 *
 * The browser then connects to wss://chat-api.example.com/ws directly. EdgeOne
 * rewrites cannot proxy to an external origin, so this hop is a value lookup,
 * not a proxy.
 */
export function onRequestGet({ env }) {
  const wsUrl = String(env.BACKEND_ORIGIN ?? "").replace(/\/+$/, "");
  const siteKey = String(env.TURNSTILE_SITE_KEY ?? "");

  const body = JSON.stringify({
    verify: Boolean(siteKey),
    siteKey: siteKey || null,
    wsUrl,
  });

  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
