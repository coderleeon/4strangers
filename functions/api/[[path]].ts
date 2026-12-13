import { withCountryHeader } from "../../worker/src/protocol";

interface Env {
  LOBBY: DurableObjectNamespace;
}

/**
 * /api/health, /api/config and /api/verify all live on the Lobby Durable
 * Object, so Pages only needs one same-origin proxy.
 */
export const onRequest: PagesFunction<Env> = ({ request, env }) => {
  const id = env.LOBBY.idFromName("lobby");
  return env.LOBBY.get(id).fetch(withCountryHeader(request));
};
