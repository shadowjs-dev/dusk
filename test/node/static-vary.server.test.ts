import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ServerHandle, serve } from "../../src/node/index";
import { createHandler, type Middleware } from "../../src/server/index";
import { allFeatures } from "../support/features";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

/** A server of one text file and one image behind the middleware, which decides about files too. */
async function start(middleware: Middleware): Promise<ServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), "dusk-vary-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "notes.txt"), "notes");
  writeFileSync(join(dir, "dot.png"), "png");
  const handler = createHandler({
    features: allFeatures(),
    manifest: {
      routes: [],
      apiRoutes: [],
      serverFns: {},
      assets: { entry: "", css: [], preloads: {}, base: "/" },
      App: () => null,
    },
    middleware: [middleware],
    runMiddlewareForStaticFiles: true,
    onError: () => undefined,
  });
  const server = await serve(handler, {
    port: 0,
    shutdownSignals: false,
    static: { dir },
  });
  cleanups.unshift(() => server.close());
  return server;
}

const varyOf = async (server: ServerHandle, path: string): Promise<string[]> => {
  const response = await fetch(`${server.url}${path}`);
  expect(response.status).toBe(200);
  await response.arrayBuffer();
  return (response.headers.get("vary") ?? "")
    .toLowerCase()
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
    .sort();
};

describe("Vary of a file that middleware decided about", () => {
  it("[STATIC-VARY-1] keeps what the middleware varies on next to Accept-Encoding", async () => {
    const server = await start(async (event, next) => {
      event.responseHeaders.set("vary", "Cookie");
      return next();
    });
    expect(await varyOf(server, "/notes.txt")).toEqual(["accept-encoding", "cookie"]);
    expect(await varyOf(server, "/dot.png")).toEqual(["cookie"]);
  });

  it("[STATIC-VARY-2] keeps the names of the response and of the event's headers", async () => {
    const server = await start(async (event, next) => {
      event.responseHeaders.set("vary", "Cookie");
      const response = await next();
      const headers = new Headers(response.headers);
      headers.set("vary", "Origin");
      return new Response(response.body, { status: response.status, headers });
    });
    expect(await varyOf(server, "/notes.txt")).toEqual(["accept-encoding", "cookie", "origin"]);
  });
});
