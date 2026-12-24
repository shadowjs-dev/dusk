import { describe, expect, it, vi } from "vitest";
import {
  createKeyValueCacheStore,
  createMemoryCacheStore,
  type KeyValueClient,
} from "../src/server/cache-store";
import { runWithEvent } from "../src/server/context";
import { adoptDataCache, cacheData, createDataCache } from "../src/server/data-cache";
import type { EventState } from "../src/server/event";
import {
  createHandler,
  type DuskRuntimeManifest,
  type HandlerOptions,
  revalidateTag,
  rewrite,
} from "../src/server/index";
import { createMemoryKVStore } from "../src/server/kv-store";
import { createTestEvent } from "../src/testing/index";
import { load } from "./support/compile";
import { allFeatures } from "./support/features";

/** What concurrent visitors, purges and rewrites may and may not share through the page cache and the data cache. */

const SOURCE = `
import { defineRoute, useLoaderData, useLocation } from "@shadow-js/router";
import { cacheData, cacheTags, getRequestEvent } from "@start/server";

export const control = { runs: 0, hold: undefined, value: "old" };
const show = () => { const data = useLoaderData(); return <p>{data()}</p>; };
const visit = async (text) => {
  control.runs += 1;
  const run = control.runs;
  if (control.hold !== undefined) await control.hold;
  return text(run);
};
const session = defineRoute("/session", {
  id: "session", revalidate: 60, component: show,
  loader: () => visit((run) => { getRequestEvent().cookies.set("sid", "visitor-" + run); return "visitor " + run; }),
});
const locale = defineRoute("/locale", {
  id: "locale", revalidate: 60, component: show,
  loader: () => {
    const event = getRequestEvent();
    const language = event.request.headers.get("accept-language");
    event.responseHeaders.set("vary", "accept-language");
    return visit(() => "language " + language);
  },
});
const same = defineRoute("/same", { id: "same", revalidate: 60, component: show, loader: () => visit((run) => "run " + run) });
const tagged = defineRoute("/tagged", {
  id: "tagged", revalidate: 60, component: show,
  loader: () => { cacheTags("post"); const value = control.value; return visit(() => value); },
});
const inner = defineRoute("/_inner", {
  id: "inner", revalidate: 60,
  component: () => { const location = useLocation(); return <p>{"at " + location.pathname}</p>; },
});
export const routes = [session, locale, same, tagged, inner];
export function App(props) { return <main>{props.children}</main>; }
`;

interface Fixture {
  readonly routes: DuskRuntimeManifest["routes"];
  readonly App: DuskRuntimeManifest["App"];
  readonly control: { runs: number; hold: Promise<void> | undefined; value: string };
}

async function boot(options: Partial<HandlerOptions> = {}) {
  const app = await load<Fixture>(SOURCE);
  const handler = createHandler({
    features: allFeatures(),
    manifest: {
      routes: app.routes,
      apiRoutes: [],
      serverFns: {},
      assets: { entry: "/app.js", css: [], preloads: {}, base: "" },
      App: app.App,
    },
    dev: true,
    security: { allowedHosts: ["example.com"] },
    onWarning: () => undefined,
    ...options,
  });
  const get = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    handler.fetch(new Request(`https://example.com${path}`, { headers }));
  return { get, control: app.control };
}

/** A promise that stays pending until `release` is called. */
function latch(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("requests that wait for one render", () => {
  it("[DUSK-AUD-01] a page that sets a cookie for its visitor is never given to another visitor", async () => {
    const { get, control } = await boot();
    const held = latch();
    control.hold = held.promise;
    const pending = [get("/session"), get("/session"), get("/session")];
    await vi.waitFor(() => expect(control.runs).toBe(1));
    held.release();
    const answers = await Promise.all(pending);
    const cookies = answers.map((answer) => answer.headers.getSetCookie().join());
    expect(new Set(cookies).size).toBe(3);
    for (const [index, answer] of answers.entries()) {
      const visitor = /visitor-(\d)/.exec(cookies[index] ?? "")?.[1];
      expect(visitor).toBeDefined();
      expect(await answer.text()).toContain(`visitor ${visitor}`);
    }
  });

  it("[DUSK-AUD-02] a page that varies on a header answers only the visitors with the same value, and each value renders once", async () => {
    const { get, control } = await boot();
    const held = latch();
    control.hold = held.promise;
    const languages = ["en", "ar", "ar", "en", "fr"];
    const pending = languages.map((value) => get("/locale", { "accept-language": value }));
    await vi.waitFor(() => expect(control.runs).toBe(1));
    held.release();
    const answers = await Promise.all(pending);
    for (const [index, answer] of answers.entries()) {
      expect(await answer.text()).toContain(`language ${languages[index]}<`);
    }
    expect(control.runs).toBe(3);
  });

  it("[DUSK-AUD-03] a page that depends on its URL alone is still rendered once for everyone", async () => {
    const { get, control } = await boot();
    const held = latch();
    control.hold = held.promise;
    const pending = Array.from({ length: 20 }, () => get("/same"));
    await vi.waitFor(() => expect(control.runs).toBe(1));
    held.release();
    for (const answer of await Promise.all(pending)) expect(await answer.text()).toContain("run 1");
    expect(control.runs).toBe(1);
  });
});

describe("purges and the renders around them", () => {
  it("[DUSK-AUD-04] a request that comes after a purge does not get the page a render from before it made", async () => {
    const { get, control } = await boot({
      middleware: [
        async (event, next) => {
          if (event.url.pathname !== "/purge") return next();
          await revalidateTag("post");
          return new Response("purged");
        },
      ],
    });
    const held = latch();
    control.hold = held.promise;
    const before = get("/tagged");
    await vi.waitFor(() => expect(control.runs).toBe(1));
    control.value = "new";
    await get("/purge");
    const after = get("/tagged");
    held.release();
    expect(await (await before).text()).toContain("old");
    expect(await (await after).text()).toContain("new");
    expect(await (await get("/tagged")).text()).toContain("new");
  });

  it("[DUSK-AUD-05] an entry whose tag is purged while it is being written is not kept", async () => {
    const memory = createMemoryCacheStore({ maxEntries: 50 });
    const writing = latch();
    const written = latch();
    let slow = true;
    const { get, control } = await boot({
      cache: {
        store: {
          get: (key) => memory.get(key),
          delete: (key) => memory.delete(key),
          tags: (tag) => memory.tags(tag),
          async set(key, entry) {
            if (slow) {
              slow = false;
              writing.release();
              await written.promise;
            }
            await memory.set(key, entry);
          },
        },
      },
      middleware: [
        async (event, next) => {
          if (event.url.pathname !== "/purge") return next();
          await revalidateTag("post");
          return new Response("purged");
        },
      ],
    });
    const first = get("/tagged");
    await writing.promise;
    control.value = "new";
    await get("/purge");
    written.release();
    expect(await (await first).text()).toContain("old");
    expect(await (await get("/tagged")).text()).toContain("new");
  });

  it("[DUSK-AUD-06] the key-value store lists an entry under its tag even when a purge drops the key before the entry is there", async () => {
    const sets = new Map<string, Set<string>>();
    const values = new Map<string, string>();
    let beforeWrite: (() => Promise<void>) | undefined;
    const client: KeyValueClient = {
      get: async (key: string) => values.get(key) ?? null,
      async set(key: string, value: string) {
        const run = beforeWrite;
        beforeWrite = undefined;
        await run?.();
        values.set(key, value);
      },
      del: async (key: string) => (values.delete(key) ? 1 : 0),
      async sAdd(key: string, member: string) {
        const set = sets.get(key) ?? new Set<string>();
        set.add(member);
        sets.set(key, set);
        return 1;
      },
      sRem: async (key: string, member: string) => (sets.get(key)?.delete(member) === true ? 1 : 0),
      sMembers: async (key: string) => [...(sets.get(key) ?? [])],
    };
    const store = createKeyValueCacheStore(client);
    beforeWrite = async () => {
      for (const set of sets.values()) set.clear();
    };
    await store.set("page", {
      status: 200,
      headers: [],
      body: "x",
      etag: '"x"',
      nonce: undefined,
      storedAt: 0,
      freshUntil: null,
      staleUntil: null,
      tags: ["post"],
    });
    expect([...sets.values()].some((set) => set.has("page"))).toBe(true);
  });
});

describe("a cached page behind a rewrite", () => {
  it("[DUSK-AUD-07] a rewrite reaches a private cached page, which shows the path the visitor asked for", async () => {
    const { get } = await boot({
      middleware: [
        (event, next) => (event.url.pathname.startsWith("/shop") ? rewrite("/_inner") : next()),
      ],
    });
    const first = await get("/shop-a");
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("at /shop-a");
    expect(await (await get("/shop-b")).text()).toContain("at /shop-b");
    const again = await get("/shop-a");
    expect(again.headers.get("x-dusk-cache")).toBe("HIT");
    expect(await again.text()).toContain("at /shop-a");
    expect((await get("/_inner")).status).toBe(404);
  });
});

describe("the data cache", () => {
  /** Runs each callback in a request of its own; every request shares one data cache. */
  function requests(): <T>(callback: () => Promise<T>) => Promise<T> {
    const cache = createDataCache({ kv: createMemoryKVStore() });
    return (callback) => {
      const event = createTestEvent() as EventState;
      adoptDataCache(event, cache);
      return runWithEvent(event, callback);
    };
  }

  it("[DUSK-AUD-08] a key longer than a store takes is cached under its digest, and two long keys stay apart", async () => {
    const run = requests();
    let runs = 0;
    const read = (key: string) =>
      run(() => cacheData(async () => `${key.slice(-1)}${++runs}`, { key: [key], revalidate: 60 }));
    const long = "k".repeat(2_000);
    expect(await read(`${long}a`)).toBe("a1");
    expect(await read(`${long}a`)).toBe("a1");
    expect(await read(`${long}b`)).toBe("b2");
  });

  it("[DUSK-AUD-09] a call that comes after a purge does not share a run that began before it", async () => {
    const run = requests();
    const held = latch();
    let source = "old";
    let runs = 0;
    const read = () =>
      run(() =>
        cacheData(
          async () => {
            runs += 1;
            const value = source;
            if (runs === 1) await held.promise;
            return value;
          },
          { key: ["post"], revalidate: 60, tags: ["post"] },
        ),
      );
    const before = read();
    await vi.waitFor(() => expect(runs).toBe(1));
    source = "new";
    await run(() => revalidateTag("post"));
    const after = read();
    held.release();
    expect(await before).toBe("old");
    expect(await after).toBe("new");
    expect(await read()).toBe("new");
  });
});
