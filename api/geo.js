/**
 * Returns the visitor's country as seen by Vercel's edge.
 *
 * The WebSocket connects straight to the backend host (Riven), which does not
 * stamp a country header, so the page forwards this hint with its `join`
 * frame. It is cosmetic only: the backend uses it for the flag and handle and
 * never for anything security-relevant.
 *
 * Written to work on both the Node and the Edge runtime: Node passes
 * (IncomingMessage, ServerResponse), Edge passes (Request, context) and expects
 * a Response back.
 */
export default function handler(request, response) {
  const headers = request.headers;
  const country =
    (typeof headers.get === "function"
      ? headers.get("x-vercel-ip-country")
      : headers["x-vercel-ip-country"]) ?? "";

  const body = JSON.stringify({ country });
  const cacheControl = "no-store";

  if (response && typeof response.end === "function") {
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", cacheControl);
    response.end(body);
    return;
  }

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}
