/**
 * Returns the visitor's country as seen by Vercel's edge.
 *
 * The WebSocket connects straight to the backend host (Riven), which does not
 * stamp a country header, so the page forwards this hint with its `join`
 * frame. It is cosmetic only: the backend uses it for the flag and handle and
 * never for anything security-relevant. CommonJS because a static deployment
 * rooted at `public/` has no package.json declaring a module type.
 */
module.exports = function handler(request, response) {
  response.setHeader("Cache-Control", "no-store");
  response.status(200).json({
    country: request.headers["x-vercel-ip-country"] ?? "",
  });
};
