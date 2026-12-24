import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ServerHandle, serve } from "../../src/node/index";
import { createHandler, type Middleware, type WebSocketHandlers } from "../../src/server/index";
import type { Handler } from "../../src/server/types";
import { allFeatures } from "../support/features";

/** Connections as the clients that misbehave see them: half-closed, left early, or with a body nobody read. */

const servers: ServerHandle[] = [];
const clients: Socket[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) client.destroy();
  for (const server of servers.splice(0)) await server.close();
});

async function start(handler: Handler, options: Parameters<typeof serve>[1] = {}): Promise<number> {
  const handle = await serve(handler, {
    port: 0,
    host: "127.0.0.1",
    compress: false,
    shutdownSignals: false,
    onError: () => undefined,
    ...options,
  });
  servers.push(handle);
  return handle.port;
}

/** A raw client that collects what arrives. `allowHalfOpen` keeps its side open when the server closes its own. */
async function dial(port: number, lines: readonly string[]) {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  clients.push(socket);
  const state = { text: "", ended: false, closed: false };
  socket.on("data", (chunk: Buffer) => {
    state.text += chunk.toString("latin1");
  });
  socket.on("end", () => {
    state.ended = true;
  });
  socket.on("close", () => {
    state.closed = true;
  });
  socket.on("error", () => undefined);
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  socket.write([...lines, "", ""].join("\r\n"));
  return { socket, state };
}

const upgradeLines = (port: number, path: string): string[] => [
  `GET ${path} HTTP/1.1`,
  `Host: 127.0.0.1:${port}`,
  "Upgrade: websocket",
  "Connection: Upgrade",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version: 13",
  `Origin: http://127.0.0.1:${port}`,
];

function socketsApp(handlers: WebSocketHandlers, middleware: Middleware[] = []): Handler {
  return createHandler({
    features: allFeatures(),
    manifest: {
      routes: [],
      apiRoutes: [],
      serverFns: {},
      assets: { entry: "/app.js", css: [], preloads: {}, base: "" },
      App: (props: { children?: unknown }) => props.children,
      streams: [
        { id: "/chat", path: "/chat", kinds: ["WS"], load: async () => ({ WS: handlers }) },
      ],
    },
    dev: true,
    middleware,
    onError: () => undefined,
    onWarning: () => undefined,
  });
}

describe("WebSocket connections", () => {
  it("[DUSK-AUD-20] cookies the middleware and the upgrade hook set go out with the 101, one line each", async () => {
    const port = await start(
      socketsApp(
        {
          upgrade(event) {
            event.cookies.set("room", "7");
            return undefined;
          },
          message: () => undefined,
        },
        [
          (event, next) => {
            event.cookies.set("sid", "renewed");
            event.responseHeaders.append("set-cookie", "raw=1; Path=/");
            return next();
          },
        ],
      ),
    );
    const { state } = await dial(port, upgradeLines(port, "/chat"));
    await vi.waitFor(() => expect(state.text).toContain("\r\n\r\n"));
    expect(state.text).toMatch(/^HTTP\/1\.1 101 /);
    const lines = state.text.split("\r\n").filter((line) => /^set-cookie:/i.test(line));
    expect(lines.map((line) => /: (\w+)=/.exec(line)?.[1]).sort()).toEqual(["raw", "room", "sid"]);
  });

  it("[DUSK-AUD-21] a client that never closes its side after a refusal or a close is disconnected", async () => {
    const port = await start(
      socketsApp({
        upgrade: (event) =>
          event.url.search === "?no" ? new Response("no", { status: 401 }) : undefined,
        open: (ws) => ws.close(1000, "bye"),
        message: () => undefined,
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const refused = await dial(port, upgradeLines(port, "/chat?no"));
    const accepted = await dial(port, upgradeLines(port, "/chat"));
    const until = async (done: () => boolean): Promise<void> => {
      while (!done()) await new Promise((resolve) => setImmediate(resolve));
    };
    await until(() => refused.state.ended);
    expect(refused.state.text).toMatch(/^HTTP\/1\.1 401 /);
    expect(refused.state.closed).toBe(false);
    await until(() => accepted.state.text.includes("bye"));
    // Longer than the close handshake and the grace after it.
    await vi.advanceTimersByTimeAsync(60_000);
    // The server's side is gone: what the client writes now is answered with a reset.
    await until(() => {
      if (!refused.state.closed) refused.socket.write("x");
      if (!accepted.state.closed) accepted.socket.write("x");
      return refused.state.closed && accepted.state.closed;
    });
  });
});

describe("requests whose client or body is out of step", () => {
  it("[DUSK-AUD-22] the body of an answer made after the client left is canceled", async () => {
    let answer: (response: Response) => void = () => undefined;
    let canceled = 0;
    let left = false;
    const port = await start({
      fetch: (request) => {
        request.signal.addEventListener("abort", () => {
          left = true;
        });
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
    });
    const { socket } = await dial(port, ["GET / HTTP/1.1", "Host: a"]);
    await vi.waitFor(() => expect(answer.length).toBe(1));
    socket.destroy();
    await vi.waitFor(() => expect(left).toBe(true));
    answer(
      new Response(
        new ReadableStream({
          cancel() {
            canceled += 1;
          },
        }),
      ),
    );
    await vi.waitFor(() => expect(canceled).toBe(1));
  });

  it("[DUSK-AUD-23] a request body the handler did not read does not block the next request of the connection", async () => {
    const port = await start({
      fetch: async (request) => new Response(new URL(request.url).pathname),
    });
    const size = 4 * 1024 * 1024;
    const { socket, state } = await dial(port, [
      "POST /first HTTP/1.1",
      "Host: a",
      `Content-Length: ${size}`,
    ]);
    socket.write(Buffer.alloc(size, 97));
    socket.write("GET /second HTTP/1.1\r\nHost: a\r\n\r\n");
    await vi.waitFor(() => expect(state.text).toContain("/second"), { timeout: 5_000 });
    expect(state.text).toContain("/first");
  });
});
