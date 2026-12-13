import { withCountryHeader } from "../worker/src/protocol";

interface Env {
  LOBBY: DurableObjectNamespace;
}

/**
 * Same-origin WebSocket entry point for Pages. Forwarding the upgrade to the
 * Lobby Durable Object through the binding keeps the browser on
 * 4strangers.pages.dev and avoids workers.dev hostnames.
 */
export const onRequest: PagesFunction<Env> = ({ request, env }) => {
  const id = env.LOBBY.idFromName("lobby");
  return env.LOBBY.get(id).fetch(withCountryHeader(request));
};
