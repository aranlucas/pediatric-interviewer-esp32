// Keeps the verify skill's servers on this machine. The Cloudflare plugin has no option for
// Miniflare's outboundService, so this replaces the runtime's own fetch and WebSocket.

const loopback = /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/;

function check(address: string | URL, allowed: string[]) {
  const url = new URL(address);

  if (!loopback.test(url.hostname) && !allowed.includes(url.hostname)) {
    // The path and query can hold a token.
    const message = `verify: refused a call to ${url.origin}`;
    console.error(message);
    throw new TypeError(message);
  }
}

/** Makes fetch and WebSocket refuse every host outside this machine, except the allowed ones. */
export function loopbackOnly(...allowed: string[]) {
  const send = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    check(request.url, allowed);

    if (request.redirect !== "follow") {
      return send(request);
    }

    // The runtime would follow a redirect to another host without asking.
    const response = await send(new Request(request, { redirect: "manual" }));
    const location = response.headers.get("Location");

    if (response.status < 300 || response.status > 399 || !location) {
      return response;
    }

    const target = new URL(location, request.url);
    const headers = new Headers(request.headers);

    if (target.origin !== new URL(request.url).origin) {
      headers.delete("Authorization");
    }

    return globalThis.fetch(target, { headers });
  };

  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(target, args: ConstructorParameters<typeof WebSocket>) {
      check(args[0], allowed);

      return new target(...args);
    },
  });
}

/** Tries to leave this machine. `.invalid` never resolves, so nothing leaves even without the guard. */
export async function tryOutside() {
  try {
    await fetch("https://outside.invalid/");
  } catch (error) {
    return new Response(error instanceof Error ? error.message : "unknown error");
  }

  return new Response("sent");
}
