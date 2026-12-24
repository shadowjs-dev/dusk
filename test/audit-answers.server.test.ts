import { defineRoute } from "@shadow-js/router";
import { deserialize, serialize } from "@shadow-js/web/server";
import { describe, expect, it } from "vitest";
import {
  apiRoute,
  createHandler,
  type DuskHandler,
  type DuskRuntimeManifest,
  getRequestEvent,
  type HandlerOptions,
  type Next,
  type RequestEvent,
  type RouteMiddlewareManifest,
  serverFn,
} from "../src/server/index";
import { allFeatures } from "./support/features";

/** What the handler answers and reports when an app's code fails late, aborts, or sets cookies on the way. */

const ORIGIN = "https://example.com";

function boot(
  apis: Record<string, () => Response | Promise<Response>>,
  options: Partial<HandlerOptions> = {},
  manifest: Partial<DuskRuntimeManifest> = {},
) {
  const errors: unknown[] = [];
  const handler = createHandler({
    features: allFeatures(),
    manifest: {
      routes: [],
      apiRoutes: Object.entries(apis).map(([path, answer]) => ({
        id: path,
        path,
        load: async () => apiRoute({ GET: () => answer() }) as never,
      })),
      serverFns: {},
      assets: { entry: "/app.js", css: [], preloads: {}, base: "" },
      App: (props: { children?: unknown }) => props.children as never,
      ...manifest,
    },
    dev: false,
    security: { allowedHosts: ["example.com"] },
    onError: (error) => void errors.push(error),
    onWarning: () => undefined,
    ...options,
  });
  return { handler, errors };
}

const messages = (errors: readonly unknown[]): string[] =>
  errors.map((error) => (error instanceof Error ? error.message : String(error)));

/** A body whose release fails, as a proxied stream's can. */
const stubborn = (): ReadableStream<Uint8Array> =>
  new ReadableStream({
    cancel() {
      throw new Error("release failed");
    },
  });

describe("bodies nobody reads", () => {
  it("[DUSK-AUD-10] a body that fails while it is released unread (HEAD, 304) is reported, not left unhandled", async () => {
    const unhandled: unknown[] = [];
    const listener = (error: unknown): void => void unhandled.push(error);
    process.on("unhandledRejection", listener);
    try {
      const { handler, errors } = boot({
        "/api/body": () => new Response(stubborn(), { headers: { etag: '"v1"' } }),
      });
      const head = await handler.fetch(new Request(`${ORIGIN}/api/body`, { method: "HEAD" }));
      expect(head.status).toBe(200);
      const cached = await handler.fetch(
        new Request(`${ORIGIN}/api/body`, { headers: { "if-none-match": '"v1"' } }),
      );
      expect(cached.status).toBe(304);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(messages(errors)).toEqual(["release failed", "release failed"]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("[DUSK-AUD-11] the body of a route that answers after its time limit is canceled", async () => {
    let canceled = 0;
    let answer: (response: Response) => void = () => undefined;
    const { handler } = boot(
      {
        "/api/slow": () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      },
      { security: { allowedHosts: ["example.com"], limits: { requestTimeoutMs: 20 } } },
    );
    const response = await handler.fetch(new Request(`${ORIGIN}/api/slow`));
    expect(response.status).toBeGreaterThanOrEqual(500);
    answer(
      new Response(
        new ReadableStream({
          cancel() {
            canceled += 1;
          },
        }),
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(canceled).toBe(1);
  });
});

describe("errors", () => {
  it("[DUSK-AUD-12] an abort of the app's own (a time limit on a fetch) is a reported 500; a request that was canceled is a 499", async () => {
    const abort = () => Promise.reject(new DOMException("upstream took too long", "AbortError"));
    const own = boot({ "/api/abort": abort });
    const response = await own.handler.fetch(new Request(`${ORIGIN}/api/abort`));
    expect(response.status).toBe(500);
    expect(messages(own.errors)).toEqual(["upstream took too long"]);

    const controller = new AbortController();
    const left = boot({
      "/api/abort": () => {
        controller.abort();
        return abort();
      },
    });
    const canceled = await left.handler.fetch(
      new Request(`${ORIGIN}/api/abort`, { signal: controller.signal }),
    );
    expect(canceled.status).toBe(499);
    expect(left.errors).toEqual([]);
  });

  it("[DUSK-AUD-13] a request id function that throws is reported, and the answer keeps the request's own id", async () => {
    const { handler, errors } = boot(
      { "/api/ok": () => new Response("ok") },
      {
        security: {
          allowedHosts: ["example.com"],
          requestId: () => {
            throw new Error("no id today");
          },
        },
      },
    );
    const response = await handler.fetch(new Request(`${ORIGIN}/api/ok`));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(messages(errors)).toEqual(["no id today"]);
  });
});

describe("single flight", () => {
  const seen: unknown[] = [];
  const middleware: RouteMiddlewareManifest = {
    routes: {},
    directories: {
      board: {
        load: async () => [
          (event: RequestEvent, next: Next) => {
            event.cookies.set("seen", "board");
            event.responseHeaders.append("set-cookie", "raw=1; Path=/");
            return next();
          },
        ],
      },
    },
    pages: { board: ["board"] },
    apis: {},
  };
  const board = defineRoute("/board", {
    id: "board",
    loader: () => {
      const event = getRequestEvent();
      seen.push(event.url.pathname, event.cookies.get("theme"), event.cookies.get("seen"));
      event.cookies.set("loaded", "yes");
      return { ok: true };
    },
  });
  const save = serverFn({ singleFlight: true }, () => {
    getRequestEvent().cookies.set("theme", "dark");
    return "saved";
  });

  it("[DUSK-AUD-14] the page's loaders run in the page's own event, and the cookies they set reach the browser with the mutation's", async () => {
    seen.length = 0;
    const { handler, errors }: { handler: DuskHandler; errors: unknown[] } = boot(
      {},
      {},
      { routes: [board], serverFns: { save: { load: async () => save as never } }, middleware },
    );
    const response = await handler.fetch(
      new Request(`${ORIGIN}/_dusk/fn/save`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-dusk-fn": "1",
          "x-dusk-location": "/board",
        },
        body: serialize([{}]),
      }),
    );
    const answer = deserialize(await response.text()) as { revalidated?: unknown };
    expect(errors).toEqual([]);
    expect(answer.revalidated).toBeDefined();
    expect(seen).toEqual(["/board", "dark", "board"]);
    const names = response.headers.getSetCookie().map((line) => line.split("=")[0]);
    expect([...names].sort()).toEqual(["loaded", "raw", "seen", "theme"]);
  });
});
