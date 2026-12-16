import { z } from "zod";

export type SessionService = { fetch(request: Request): Promise<Response> };

export async function sessionActive(service: SessionService | undefined, ticket: string) {
  try {
    const response = await service?.fetch(
      new Request("https://auth.internal/api/socket-check", {
        method: "POST",
        headers: { "X-Interview-Ticket": ticket },
        signal: AbortSignal.timeout(3000),
      }),
    );

    return response?.status === 204;
  } catch {
    return false;
  }
}

// Keep both directions behind the same revocation boundary, including
// SDK state broadcasts, binary audio and completion callbacks.
const wireFrame = z.union([z.string(), z.instanceof(ArrayBuffer)]);

type Peer = Pick<WebSocket, "send" | "close" | "addEventListener">;

export function relaySession(browser: Peer, agent: Peer, active: () => Promise<boolean>) {
  let closed = false;

  // A hung service binding must not extend access indefinitely.
  let deadline = setTimeout(close, 8000);

  const interval = setInterval(() => {
    void active().then((ok) => {
      if (!ok || closed) {
        return close();
      }

      clearTimeout(deadline);
      deadline = setTimeout(close, 8000);

      return undefined;
    }, close);
  }, 5000);

  function close() {
    if (closed) {
      return;
    }

    closed = true;
    clearInterval(interval);
    clearTimeout(deadline);

    for (const socket of [agent, browser]) {
      try {
        socket.close(4001, "Session ended");
      } catch {
        continue;
      }
    }
  }

  function forward(source: Peer, target: Peer) {
    source.addEventListener("close", close);
    source.addEventListener("error", close);
    source.addEventListener("message", (event) => {
      if (closed) {
        return;
      }

      try {
        target.send(wireFrame.parse(event.data));
      } catch {
        close();
      }
    });
  }

  forward(browser, agent);
  forward(agent, browser);
}

export function guardSocket(upgrade: Response, active: () => Promise<boolean>) {
  const agent = upgrade.webSocket;

  if (!agent) {
    return upgrade;
  }

  const pair = new WebSocketPair();
  agent.binaryType = "arraybuffer";
  pair[1].binaryType = "arraybuffer";
  agent.accept();
  pair[1].accept();
  relaySession(pair[1], agent, active);

  return new Response(null, { status: 101, webSocket: pair[0], headers: upgrade.headers });
}
