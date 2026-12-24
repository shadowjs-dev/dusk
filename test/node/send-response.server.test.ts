import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { type ServerHandle, serve } from "../../src/node/index";
import type { Handler } from "../../src/server/types";
import { deferred } from "../support/deferred";
import { rawBytes } from "./support/raw-bytes";

const open: ServerHandle[] = [];

async function start(
  fetch: Handler["fetch"],
  options: Parameters<typeof serve>[1] = {},
): Promise<ServerHandle> {
  const handle = await serve({ fetch }, { port: 0, shutdownSignals: false, ...options });
  open.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((handle) => handle.close()));
});

const encoder = new TextEncoder();
const text = (body: BodyInit | null, headers: Record<string, string> = {}): Response =>
  new Response(body, { headers: { "content-type": "text/plain", ...headers } });

describe("how a response goes on the wire", () => {
  it("[SEND-1] a body that is complete goes out with its Content-Length, not chunked", async () => {
    const server = await start(async () => text("héllo"));
    const { head, body } = await rawBytes(server.port, "/");
    expect(head).toMatch(/^content-length: 6$/im);
    expect(head).not.toMatch(/transfer-encoding/i);
    expect(body.toString("utf8")).toBe("héllo");
  });

  it("[SEND-2] a complete body below the one-shot limit is compressed whole, one above it through the stream; both decode to the original", async () => {
    const small = "small page ".repeat(300);
    const large = Array.from({ length: 6000 }, (_, n) => `row ${n}`).join("\n");
    const server = await start(async (request) =>
      text(request.url.endsWith("/small") ? small : large),
    );
    const one = await rawBytes(server.port, "/small", "accept-encoding: gzip");
    expect(one.head).toMatch(/^content-encoding: gzip$/im);
    expect(one.head).toMatch(new RegExp(`^content-length: ${one.body.byteLength}$`, "im"));
    expect(gunzipSync(one.body).toString()).toBe(small);
    const response = await fetch(`${server.url}/large`, { headers: { "accept-encoding": "gzip" } });
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(await response.text()).toBe(large);
  });

  it("[SEND-3] the length and the strong tag of the plain body do not go out with the compressed one", async () => {
    const page = "page ".repeat(400);
    const server = await start(async () =>
      text(page, { "content-length": String(page.length), etag: '"v1"' }),
    );
    const { head, body } = await rawBytes(server.port, "/", "accept-encoding: gzip");
    expect(head).toMatch(new RegExp(`^content-length: ${body.byteLength}$`, "im"));
    expect(head.match(/content-length/gi)).toHaveLength(1);
    expect(head).toMatch(/^etag: W\/"v1"$/im);
    expect(gunzipSync(body).toString()).toBe(page);
  });

  it("[SEND-4] the headers of a body that has nothing yet arrive before its first chunk, and each chunk before the next", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const server = await start(async () =>
      text(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await first.promise;
            controller.enqueue(encoder.encode("one"));
            await second.promise;
            controller.enqueue(encoder.encode("two"));
            controller.close();
          },
        }),
      ),
    );
    // `fetch` resolves on the headers alone: nothing of the body exists at this point.
    const response = await fetch(server.url);
    expect(response.headers.get("content-length")).toBeNull();
    const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
    first.resolve();
    expect((await reader?.read())?.value).toBe("one");
    second.resolve();
    expect((await reader?.read())?.value).toBe("two");
    expect((await reader?.read())?.done).toBe(true);
  });

  it("[SEND-5] a chunk that is there is sent while the rest is still being made", async () => {
    const rest = deferred<void>();
    const server = await start(async () =>
      text(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("shell"));
            await rest.promise;
            controller.enqueue(encoder.encode("rest"));
            controller.close();
          },
        }),
      ),
    );
    const response = await fetch(server.url);
    const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader?.read())?.value).toBe("shell");
    rest.resolve();
    expect((await reader?.read())?.value).toBe("rest");
  });

  it("[SEND-6] a body that fails at once, or after a chunk, breaks the connection after the status line and is reported once", async () => {
    for (const chunks of [0, 1]) {
      const reported: unknown[] = [];
      const server = await start(
        async () => {
          let sent = 0;
          return text(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent === chunks) controller.error(new Error("the body broke"));
                else controller.enqueue(encoder.encode("part"));
                sent += 1;
              },
            }),
          );
        },
        { onError: (error) => reported.push(error) },
      );
      const response = await fetch(server.url).catch((error: unknown) => error);
      if (response instanceof Response) {
        expect(response.status).toBe(200);
        await expect(response.text()).rejects.toThrow();
      } else {
        // The reset can overtake the status line; what must never happen is a complete answer.
        expect(response).toBeInstanceOf(TypeError);
      }
      expect(reported).toHaveLength(1);
      expect(String(reported[0])).toContain("the body broke");
    }
  });

  it("[SEND-7] a streamed body that has everything ready goes out whole; more than one write of it goes out in order", async () => {
    // 200 chunks are more than the server holds back, 3 are not.
    const chunk = "0123456789";
    const server = await start(async (request) => {
      const count = request.url.endsWith("/few") ? 3 : 200;
      let sent = 0;
      return text(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === count) controller.close();
            else controller.enqueue(encoder.encode(`${sent}:${chunk}\n`));
            sent += 1;
          },
        }),
      );
    });
    const expected = (count: number): string =>
      Array.from({ length: count }, (_, n) => `${n}:${chunk}\n`).join("");
    const few = await rawBytes(server.port, "/few");
    expect(few.head).toMatch(new RegExp(`^content-length: ${expected(3).length}$`, "im"));
    expect(few.body.toString()).toBe(expected(3));
    const many = await fetch(`${server.url}/many`);
    expect(many.headers.get("content-length")).toBeNull();
    expect(await many.text()).toBe(expected(200));
  });

  it("[SEND-8] an empty body, and a body of empty chunks, end the response", async () => {
    const server = await start(async (request) =>
      text(
        request.url.endsWith("/empty")
          ? ""
          : new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(0));
                controller.enqueue(encoder.encode("x"));
                controller.enqueue(new Uint8Array(0));
                controller.close();
              },
            }),
      ),
    );
    expect(await (await fetch(`${server.url}/empty`)).text()).toBe("");
    expect(await (await fetch(`${server.url}/chunks`)).text()).toBe("x");
  });
});
