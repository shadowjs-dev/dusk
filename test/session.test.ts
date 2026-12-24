import { describe, expect, it } from "vitest";
import {
  apiRoute,
  createHandler,
  createMemorySessionStore,
  createSessionManager,
  HttpError,
  json,
  type Middleware,
  type SessionRecord,
} from "../src/server/index";
import { createTestClient } from "../src/testing/index";
import { allFeatures } from "./support/features";

const SECRET = "0123456789abcdef0123456789abcdef";
const record = (data: Record<string, unknown> = {}): SessionRecord => ({
  data,
  createdAt: 0,
  rotatedAt: 0,
  lastSeenAt: 0,
});

/** A handler with a session manager and routes to read and change the session. */
function setup(
  options: Partial<Parameters<typeof createSessionManager>[0]> & { now?: () => number } = {},
) {
  const sessions = createSessionManager({ secrets: [SECRET], ...options });
  const routes = apiRoute({
    GET: async (event) => {
      const session = await sessions.get(event);
      return json({ id: session.id, isNew: session.isNew, user: session.get("user") ?? null });
    },
    POST: async (event) => {
      const session = await sessions.get(event);
      session.set("user", "ada");
      session.regenerate();
      return json({ id: session.id });
    },
    DELETE: async (event) => {
      (await sessions.get(event)).destroy();
      return json({});
    },
    PUT: async (event) => {
      (await sessions.get(event)).set("touch", 1);
      return json({});
    },
    PATCH: async (event) => {
      (await sessions.get(event)).set("attempts", 1);
      throw new HttpError(409, "try again");
    },
  });
  const handler = createHandler({
    features: allFeatures(),
    manifest: {
      routes: [],
      apiRoutes: [{ id: "s", path: "/s", load: async () => routes }],
      serverFns: {},
      assets: { entry: "", css: [], preloads: {}, base: "/" },
      App: () => null,
    },
    dev: true,
    middleware: [sessions.middleware() as Middleware],
    onError: () => undefined,
  });
  const client = createTestClient(handler, {
    origin: "https://app.test",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { client, sessions };
}

describe("sessions", () => {
  it("[SSES-01] a new session gets no cookie until it holds data", async () => {
    const { client } = setup();
    const first = await client.get("/s");
    expect(first.headers.getSetCookie()).toEqual([]);
    expect((await first.json()).isNew).toBe(true);
  });

  it("[SSES-02] regenerate() at sign-in issues a new id and cookie, and the data follows the user", async () => {
    const { client } = setup();
    const anonymous = (await (await client.get("/s")).json()).id;
    const login = await client.post("/s");
    const { id } = await login.json();
    expect(id).not.toBe(anonymous);
    expect(login.headers.getSetCookie()[0]).toMatch(
      /^__Host-shadow_session=.+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/,
    );
    const again = await (await client.get("/s")).json();
    expect(again).toMatchObject({ id, isNew: false, user: "ada" });
  });

  it("[SSES-13] after regenerate() the pre-login id is dead: a fixated cookie never reaches the signed-in data", async () => {
    const store = createMemorySessionStore();
    const victim = setup({ store });
    await victim.client.put("/s");
    const url = new URL("https://app.test/s");
    const fixated = victim.client.cookies.get("__Host-shadow_session", url) ?? "";
    expect(fixated).not.toBe("");
    await victim.client.post("/s");
    // The attacker planted `fixated` before the login and replays it afterward.
    const attacker = setup({ store });
    attacker.client.cookies.set(url, "__Host-shadow_session", fixated, { secure: true });
    const body = await (await attacker.client.get("/s")).json();
    expect(body).toMatchObject({ isNew: true, user: null });
  });

  it("[SSES-14] the middleware saves the session when the route fails: next() returns the error response", async () => {
    const { client } = setup();
    const failed = await client.patch("/s");
    expect(failed.status).toBe(409);
    expect(failed.headers.getSetCookie()[0]).toMatch(/^__Host-shadow_session=/);
    const next = await (await client.get("/s")).json();
    expect(next.isNew).toBe(false);
  });

  it("[SSES-03] the cookie carries a signed id, never data", async () => {
    const { client } = setup();
    await client.post("/s");
    const cookie = client.cookies.all()[0]?.value ?? "";
    expect(cookie).not.toContain("ada");
    expect(cookie.split(".")).toHaveLength(2);
  });

  it("[SSES-04] a tampered, truncated or foreign cookie is treated as no session", async () => {
    const { client } = setup();
    await client.post("/s");
    const url = new URL("https://app.test/s");
    const good = client.cookies.get("__Host-shadow_session", url) ?? "";
    expect(good).not.toBe("");
    const tampered = `${good[0] === "Z" ? "Y" : "Z"}${good.slice(1)}`;
    expect(tampered).not.toBe(good);
    for (const bad of [`${good}x`, good.slice(0, -3), tampered, "forged.sig", ""]) {
      client.cookies.set(url, "__Host-shadow_session", bad, { secure: true });
      const body = await (await client.get("/s")).json();
      expect(body.isNew, bad).toBe(true);
      expect(body.user).toBeNull();
    }
  });

  it("[SSES-05] a cookie signed with another secret is rejected", async () => {
    const a = setup({ store: createMemorySessionStore() });
    await a.client.post("/s");
    const cookie =
      a.client.cookies.get("__Host-shadow_session", new URL("https://app.test/s")) ?? "";
    const b = setup({ secrets: ["z".repeat(40)] });
    b.client.cookies.set(new URL("https://app.test/s"), "__Host-shadow_session", cookie, {
      secure: true,
    });
    expect((await (await b.client.get("/s")).json()).isNew).toBe(true);
  });

  it("[SSES-06] destroy() deletes the record and the cookie", async () => {
    const { client } = setup();
    await client.post("/s");
    const del = await client.delete("/s");
    expect(del.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect(client.cookies.all()).toHaveLength(0);
    expect((await (await client.get("/s")).json()).user).toBeNull();
  });

  it("[SSES-06b] a request that was running when the session was destroyed does not bring it back", async () => {
    const store = createMemorySessionStore();
    const sessions = createSessionManager({ secrets: [SECRET], store });
    let arrived = (): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const routes = apiRoute({
      POST: async (event) => {
        const session = await sessions.get(event);
        session.regenerate();
        session.set("user", "ada");
        return json({ id: session.id });
      },
      PUT: async (event) => {
        (await sessions.get(event)).set("seen", 1);
        arrived();
        await held;
        return json({});
      },
      DELETE: async (event) => {
        (await sessions.get(event)).destroy();
        return json({});
      },
    });
    const handler = createHandler({
      features: allFeatures(),
      manifest: {
        routes: [],
        apiRoutes: [{ id: "s", path: "/s", load: async () => routes }],
        serverFns: {},
        assets: { entry: "", css: [], preloads: {}, base: "/" },
        App: () => null,
      },
      dev: true,
      middleware: [sessions.middleware() as Middleware],
      onError: () => undefined,
    });
    const client = createTestClient(handler, { origin: "https://app.test" });
    const { id } = (await (await client.post("/s")).json()) as { id: string };
    const slow = client.put("/s");
    await reached;
    await client.delete("/s");
    release();
    const late = await slow;
    expect(await store.get(id)).toBeUndefined();
    expect(store.size).toBe(0);
    expect(late.headers.getSetCookie()).toEqual([]);
  });

  /** A session whose id was just rotated, with a second client that still sends the cookie from before. */
  async function rotated(): Promise<{
    store: ReturnType<typeof createMemorySessionStore>;
    client: ReturnType<typeof setup>["client"];
    late: ReturnType<typeof setup>["client"];
    headers: { cookie: string };
    oldId: string;
    newId: string;
    advance(ms: number): void;
  }> {
    let time = 1_000_000;
    const now = (): number => time;
    const store = createMemorySessionStore({ now });
    const options = { store, rotateAfterSeconds: 60, now };
    const { client } = setup(options);
    const { id: oldId } = (await (await client.post("/s")).json()) as { id: string };
    const cookie = client.cookies
      .all()
      .map((one) => `${one.name}=${one.value}`)
      .join("; ");
    time += 61_000;
    const { id: newId } = (await (await client.get("/s")).json()) as { id: string };
    expect(newId).not.toBe(oldId);
    expect(await store.get(newId)).toBeDefined();
    const advance = (ms: number): void => {
      time += ms;
    };
    return {
      store,
      client,
      late: setup(options).client,
      headers: { cookie },
      oldId,
      newId,
      advance,
    };
  }

  it("[SSES-06c] a sign-out by a request that still holds the id before a rotation ends the session under the new id too", async () => {
    const { store, client, late, headers, oldId, newId } = await rotated();
    await late.delete("/s", { headers });
    expect(await store.get(oldId)).toBeUndefined();
    expect(await store.get(newId)).toBeUndefined();
    expect((await (await client.get("/s")).json()).user).toBeNull();
  });

  it("[SSES-06d] writes under the id before a rotation do not make that id outlive its grace period", async () => {
    const { store, client, late, headers, oldId, advance } = await rotated();
    for (let i = 0; i < 2; i++) {
      advance(4000);
      expect((await late.put("/s", { headers })).status).toBe(200);
      expect(await store.get(oldId)).toBeDefined();
    }
    advance(3000);
    expect(await store.get(oldId)).toBeUndefined();
    expect((await (await client.get("/s")).json()).user).toBe("ada");
  });

  it("[SSES-06h] a request that began before the rotation and ends after it does not extend the old id's grace period", async () => {
    let time = 1_000_000;
    const now = (): number => time;
    const store = createMemorySessionStore({ now });
    const sessions = createSessionManager({
      secrets: [SECRET],
      store,
      rotateAfterSeconds: 60,
      now,
    });
    let run = async (): Promise<void> => undefined;
    const routes = apiRoute({
      POST: async (event) => {
        const session = await sessions.get(event);
        session.set("theme", "dark");
        return json({ id: session.id });
      },
      PUT: async (event) => {
        (await sessions.get(event)).set("seen", 1);
        await run();
        return json({});
      },
      GET: async (event) => json({ id: (await sessions.get(event)).id }),
    });
    const handler = createHandler({
      features: allFeatures(),
      manifest: {
        routes: [],
        apiRoutes: [{ id: "s", path: "/s", load: async () => routes }],
        serverFns: {},
        assets: { entry: "", css: [], preloads: {}, base: "/" },
        App: () => null,
      },
      middleware: [sessions.middleware() as Middleware],
      onError: () => undefined,
    });
    const client = createTestClient(handler, { origin: "https://app.test", now });
    const { id } = (await (await client.post("/s")).json()) as { id: string };
    time += 50_000;
    run = async () => {
      time += 20_000;
      await client.get("/s");
      time += 5000;
    };
    expect((await client.put("/s")).status).toBe(200);
    expect((await store.get(id))?.data).toEqual({ theme: "dark", seen: 1 });
    time += 6000;
    expect(await store.get(id)).toBeUndefined();
  });

  it("[SSES-06e] a sign-out under the new id ends the id before the rotation too, inside its grace period", async () => {
    const { store, client, late, headers } = await rotated();
    await client.delete("/s");
    expect((await (await late.get("/s", { headers })).json()).user).toBeNull();
    expect(store.size).toBe(0);
  });

  it("[SSES-06f] regenerate() under the id before a rotation retires the new id too", async () => {
    const { store, late, headers, oldId, newId } = await rotated();
    await late.post("/s", { headers });
    expect(await store.get(oldId)).toBeUndefined();
    expect(await store.get(newId)).toBeUndefined();
    expect(store.size).toBe(1);
  });

  it("[SSES-06g] two requests that are due to rotate at once end up with one new id, and the write of either stays", async () => {
    let time = 1_000_000;
    const now = (): number => time;
    const store = createMemorySessionStore({ now });
    const sessions = createSessionManager({
      secrets: [SECRET],
      store,
      rotateAfterSeconds: 60,
      now,
    });
    let waiting: (() => void) | undefined;
    const routes = apiRoute({
      POST: async (event) => {
        (await sessions.get(event)).set("theme", "dark");
        return json({});
      },
      PUT: async (event) => {
        (await sessions.get(event)).set("first", 1);
        return json({});
      },
      GET: async (event) => {
        await sessions.get(event);
        await new Promise<void>((resolve) => {
          waiting = resolve;
          arrived();
        });
        return json({});
      },
    });
    let arrived = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const handler = createHandler({
      features: allFeatures(),
      manifest: {
        routes: [],
        apiRoutes: [{ id: "s", path: "/s", load: async () => routes }],
        serverFns: {},
        assets: { entry: "", css: [], preloads: {}, base: "/" },
        App: () => null,
      },
      middleware: [sessions.middleware() as Middleware],
      onError: () => undefined,
    });
    const client = createTestClient(handler, { origin: "https://app.test", now });
    await client.post("/s");
    time += 61_000;
    const slow = client.get("/s");
    await reached;
    const quick = await client.put("/s");
    waiting?.();
    const late = await slow;
    const value = (response: Response): string | undefined =>
      response.headers.getSetCookie()[0]?.split(";")[0];
    expect(value(quick)).toBeDefined();
    expect(value(late)).toBe(value(quick));
    // The session and the copy under the old id; no third record is left behind.
    expect(store.size).toBe(2);
    const id = value(late)?.split("=")[1]?.split(".")[0] ?? "";
    expect((await store.get(id))?.data).toEqual({ theme: "dark", first: 1 });
  });

  it("[SSES-07] the idle timeout ends a session; activity within it keeps it", async () => {
    let now = 1_000_000;
    const { client } = setup({
      idleTimeoutSeconds: 60,
      absoluteTimeoutSeconds: 3600,
      now: () => now,
    });
    await client.post("/s");
    now += 50_000;
    expect((await (await client.get("/s")).json()).user).toBe("ada");
    now += 50_000;
    expect((await (await client.get("/s")).json()).user).toBe("ada");
    now += 61_000;
    expect((await (await client.get("/s")).json()).user).toBeNull();
  });

  it("[SSES-08] the absolute timeout ends a session however active", async () => {
    let now = 1_000_000;
    const { client } = setup({
      idleTimeoutSeconds: 60,
      absoluteTimeoutSeconds: 120,
      rotateAfterSeconds: 1000,
      now: () => now,
    });
    await client.post("/s");
    for (let step = 0; step < 3; step += 1) {
      now += 40_000;
      await client.put("/s");
    }
    expect((await (await client.get("/s")).json()).user).toBeNull();
  });

  it("[SSES-09] the id rotates after rotateAfterSeconds; the old id keeps working for the grace period", async () => {
    let now = 1_000_000;
    const { client } = setup({
      rotateAfterSeconds: 100,
      rotationGraceSeconds: 5,
      idleTimeoutSeconds: 1000,
      now: () => now,
    });
    const first = (await (await client.post("/s")).json()).id;
    const url = new URL("https://app.test/s");
    const oldCookie = client.cookies.get("__Host-shadow_session", url) ?? "";
    now += 101_000;
    const rotated = await client.get("/s");
    const body = await rotated.json();
    expect(body.id).not.toBe(first);
    expect(body.user).toBe("ada");
    expect(rotated.headers.getSetCookie()).toHaveLength(1);
    // A request already in flight with the old cookie still finds the session within the grace.
    client.cookies.set(url, "__Host-shadow_session", oldCookie, { secure: true });
    now += 3000;
    expect((await (await client.get("/s")).json()).user).toBe("ada");
    client.cookies.set(url, "__Host-shadow_session", oldCookie, { secure: true });
    now += 10_000;
    expect((await (await client.get("/s")).json()).user).toBeNull();
  });

  it("[SSES-10] bound: the memory store keeps at most maxEntries sessions, least recently used first", async () => {
    const store = createMemorySessionStore({ maxEntries: 3 });
    for (const id of ["a", "b", "c"]) await store.set(id, record({ id }), 100);
    await store.get("a");
    await store.set("d", record(), 100);
    expect(store.size).toBe(3);
    expect(await store.get("b")).toBeUndefined();
    expect(await store.get("a")).toBeDefined();
    for (let n = 0; n < 50; n += 1) await store.set(`k${String(n)}`, record(), 100);
    expect(store.size).toBe(3);
  });

  it("[SSES-11] the memory store expires records, copies on the way in and out", async () => {
    let now = 0;
    const store = createMemorySessionStore({ now: () => now });
    const original = record({ list: [1] });
    await store.set("x", original, 10);
    (original.data["list"] as number[]).push(2);
    const read = await store.get("x");
    expect(read?.data["list"]).toEqual([1]);
    now += 11_000;
    expect(await store.get("x")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("[SSES-12] invalid lifetimes and secrets are refused", () => {
    expect(() => createSessionManager({ secrets: [SECRET], idleTimeoutSeconds: 0 })).toThrow(
      RangeError,
    );
    expect(() => createSessionManager({ secrets: ["short"] })).toThrow(/COOKIE_SECRET_WEAK/);
    expect(() => createMemorySessionStore({ maxEntries: 0 })).toThrow(RangeError);
  });
});
