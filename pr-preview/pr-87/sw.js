// Service worker: turns requests under ./app/<tab-id>/ into calls to Django running in a web worker.
//
// Pyodide can't live in the service worker (browsers stop idle service workers after ~30s and its
// state would be lost), so each request is relayed to the page that owns <tab-id>, which forwards
// it to its web worker and sends the response back over a MessageChannel.
//
// Only paths under this site's own ./app/ are intercepted. A PR preview deployed under
// ./pr-preview/pr-<n>/ registers its own service worker, and since its app paths don't start
// with this site's ./app/, this worker never handles them.

const SCOPE = new URL(self.registration.scope);
const APP_PREFIX = new URL("app/", SCOPE).pathname;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    !url.pathname.startsWith(APP_PREFIX)
  ) {
    return; // Let the browser handle it: shell page, Pyodide CDN, Swagger UI assets...
  }
  const rest = url.pathname.slice(APP_PREFIX.length); // "<tab-id>/api/v1/..."
  const slash = rest.indexOf("/");
  const tabId = slash === -1 ? rest : rest.slice(0, slash);
  const pathInfo = slash === -1 ? "/" : rest.slice(slash);

  if (pathInfo.startsWith("/static/")) {
    // Collected static files are plain files on GitHub Pages.
    event.respondWith(fetch(new URL(pathInfo.slice(1), SCOPE)));
    return;
  }
  event.respondWith(forward(event.request, url, tabId, pathInfo));
});

async function forward(request, url, tabId, pathInfo) {
  const hasBody = !["GET", "HEAD"].includes(request.method);
  const headers = [...request.headers];
  if (request.referrer && !request.headers.has("referer")) {
    headers.push(["referer", request.referrer]); // Django's CSRF check needs it over HTTPS
  }
  const message = {
    type: "request",
    tabId,
    method: request.method,
    scriptName: APP_PREFIX + tabId,
    path: decodeURIComponent(pathInfo),
    query: url.search.slice(1),
    headers,
    body: hasBody ? new Uint8Array(await request.arrayBuffer()) : null,
    scheme: url.protocol.slice(0, -1),
    host: url.host,
  };

  const reply = await askOwner(message);
  if (!reply) {
    return new Response(
      "This tab's Django instance is no longer running. Reload the playground to start a new one.",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  const responseHeaders = new Headers(reply.headers);
  if (REDIRECTS.has(reply.status) && responseHeaders.has("location")) {
    return Response.redirect(
      new URL(responseHeaders.get("location"), url),
      reply.status,
    );
  }
  const noBody =
    request.method === "HEAD" || [204, 205, 304].includes(reply.status);
  return new Response(noBody ? null : reply.body, {
    status: reply.status,
    headers: responseHeaders,
  });
}

// Ask every open playground page; the one that owns tabId answers with handled: true, the others with
// handled: false. Only top-level windows are asked: the app's own iframes are clients too, but never answer.
async function askOwner(message) {
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const pages = clients.filter((client) => client.frameType === "top-level");
  return new Promise((resolve) => {
    let pending = pages.length;
    const declined = () => {
      if (--pending === 0) resolve(null);
    };
    if (pending === 0) resolve(null);
    for (const page of pages) {
      const channel = new MessageChannel();
      // A page that isn't a playground shell (e.g. the app opened in its own tab) never answers.
      const timeout = setTimeout(declined, 60_000);
      channel.port1.onmessage = (event) => {
        clearTimeout(timeout);
        if (event.data.handled) resolve(event.data);
        else declined();
      };
      page.postMessage(message, [channel.port2]);
    }
  });
}
