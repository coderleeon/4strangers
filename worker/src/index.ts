import { Lobby } from "./lobby";
import type { Env } from "./env";
import { jsonError, withCountryHeader } from "./protocol";

export { Lobby };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) {
      const id = env.LOBBY.idFromName("lobby");
      return env.LOBBY.get(id).fetch(withCountryHeader(request));
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonError(404, "Not found.");
  },
} satisfies ExportedHandler<Env>;
