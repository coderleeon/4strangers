/**
 * Returns the visitor's country as seen by Vercel's edge.
 *
 * The WebSocket connects straight to the backend host (Riven), which does not
 * stamp a country header, so the page forwards this hint with its `join`
 * frame. It is cosmetic only: the backend uses it for the flag and handle and
 * never for anything security-relevant.
 */
export default function handler(request, response) {
  const country = request.headers["x-vercel-ip-country"] ?? "";
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({ country }));
}
