/** @fileoverview Node preloads this transport only for the isolated compiled Eve process. */

const forward = globalThis.fetch;
const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Keep the real local Workflow, libSQL and Discord callback paths. Route model requests to the fixture. */
function offlineFetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
  const url = URL.parse(input instanceof Request ? input.url : String(input));
  if (url && localHosts.has(url.hostname)) {
    return forward(input, { ...init, redirect: "error" });
  }
  const fixture = URL.parse(process.env["BOT_URL"] ?? "");
  if (
    url?.origin === "https://ai-gateway.vercel.sh" &&
    url.pathname.endsWith("/language-model") &&
    fixture?.hostname === "127.0.0.1"
  ) {
    return forward(fixture.origin + "/model", { ...init, redirect: "error" });
  }
  return Promise.resolve(new Response("Offline test blocked an external request", { status: 403 }));
}

Object.assign(globalThis, { fetch: offlineFetch });
