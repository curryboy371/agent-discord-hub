// discord/discord-fetch.ts
// fetch for the Discord REST client that gets rid of dead connections.
//
// After a network change (VPN, Wi-Fi switch, sleep/resume) a kept-alive connection can stay
// "established" while nothing comes back. Deno keeps sending new requests over it, so every call
// runs into its timeout until the process restarts. Here each request goes through an HTTP client
// of our own, and a failed request replaces that client: the next request (the REST client's own
// retry included) opens a new connection.

import type { RESTOptions } from "discord.js";

/** Requests still running on the replaced client get this long to finish (the REST timeout is 15s). */
const OLD_CLIENT_CLOSE_MS = 30_000;

export function createRecoveringFetch(): RESTOptions["makeRequest"] {
  let client = Deno.createHttpClient({});
  const recoveringFetch = async (url: string, init: RequestInit): Promise<Response> => {
    const used = client;
    try {
      return await fetch(url, { ...init, client: used });
    } catch (err) {
      // fetch rejects only when no response came: timeout (abort) or a connection error
      if (used === client) {
        client = Deno.createHttpClient({});
        Deno.unrefTimer(setTimeout(() => used.close(), OLD_CLIENT_CLOSE_MS));
      }
      throw err;
    }
  };
  // On Deno the REST client's default request function is the global fetch; its types describe undici's.
  return recoveringFetch as unknown as RESTOptions["makeRequest"];
}
