import type { RouteVisibility } from "@shadow-js/router/core";
import { DuskError } from "./context";
import { type CookieSigner, createCookieJar, createCookieSigner } from "./cookies";
import { type BodyCap, DEFAULT_FORM_LIMITS, DEFAULT_LIMITS, readBodyBytes } from "./limits";
import type { Observation } from "./observe";
import type { EventTiming } from "./observe-types";
import type { GeoInfo } from "./platform";
import type { ContextKey, DocumentAttributes, DuskLocals, RequestEvent, RouteInfo } from "./types";

/** Everything needed to build the event of one request. @internal */
export interface EventInit {
  readonly request: Request;
  readonly url: URL;
  readonly signal: AbortSignal | (() => AbortSignal);
  readonly id: string;
  readonly nonce: string | undefined;
  readonly signer: CookieSigner | undefined;
  readonly secureCookies: boolean;
  readonly env: Readonly<Record<string, unknown>>;
  readonly platform: unknown;
  readonly clientAddress: string | undefined;
  readonly dev: boolean;
  readonly lang: string;
  /** The body limit and form caps of the request (see `boundRequest`). Built by hand, a body has the default limit. */
  readonly bodyCap?: BodyCap;
  /** The app's mount path (`""` at the root, `/app` under a base). Default `""`. */
  readonly base?: string;
  /** The app's `trailingSlash` policy. Default `preserve`. */
  readonly trailingSlash?: "never" | "always" | "preserve";
  /** The platform's geo (see `GeoInfo`). Default: every field undefined. */
  readonly geo?: GeoInfo | undefined;
}

/** `event.timing` while nothing is observed: runs the function, records nothing. */
const NO_TIMING: EventTiming = { measure: (_name, fn) => fn(), add: () => undefined };

const NO_ROUTE: RouteInfo = Object.freeze({
  kind: "none",
  id: undefined,
  params: Object.freeze({}),
});

const EMPTY_GEO: GeoInfo = Object.freeze({
  country: undefined,
  region: undefined,
  city: undefined,
  latitude: undefined,
  longitude: undefined,
  timezone: undefined,
});

/**
 * The request event. The framework creates one per request and sets the route once it is known.
 * @internal
 */
export class EventState implements RequestEvent {
  /** Replaced by a rewrite (see `rewrite()`), which gives the target the headers the middleware set. */
  declare request: Request;
  /** Changed by a rewrite (`rewrites` of the config, or `rewrite()` in middleware). */
  declare url: URL;
  /** Set once a rewrite has moved this request; the middleware chain does not run again after it. */
  rewritten = false;
  /**
   * Set once a rewrite (`rewrite()` in middleware, or a `rewrites` rule of the config) has moved this request. Only
   * then may the route answer be a private route (a `_`-prefixed path); a request from outside never is.
   */
  internalAccess = false;
  /**
   * The pathname the client asked for, set by the first rewrite that moves `url` (`undefined` before one). The page's
   * location is this path: the browser's router sees the same one, and its routes are matched against `url` (see
   * `visiblePathOf`).
   */
  visiblePathname: string | undefined;
  /** Set only while the navigation gate runs a target's chain (see `isNavigationCheck`). */
  #nc = false;

  /** True while the navigation gate runs the chain of a client navigation's target. */
  get isNavigationCheck(): boolean {
    return this.#nc;
  }

  /**
   * Runs `fn` as the navigation check of `target`: `url` is the target and `isNavigationCheck` is true
   * while it runs. Both are restored in `finally`, so the request that follows (none, for the gate) sees
   * its own URL again.
   *
   * @internal
   */
  async asNavigationCheck<T>(target: URL, fn: () => Promise<T>): Promise<T> {
    const previousUrl = this.url;
    const previousFlag = this.#nc;
    this.url = target;
    this.#nc = true;
    try {
      return await fn();
    } finally {
      this.url = previousUrl;
      this.#nc = previousFlag;
    }
  }
  #sg: AbortSignal | undefined;
  #rs: (() => AbortSignal) | undefined;
  declare readonly nonce: string | undefined;
  #id: string | undefined;
  #ck: RequestEvent["cookies"] | undefined;
  readonly #cs: CookieSigner | undefined;
  readonly #sc: boolean;
  #rh: Headers | undefined;
  #lc: DuskLocals | undefined;
  /** Set once per request, after the environment is validated. */
  declare env: Readonly<Record<string, unknown>>;
  declare readonly platform: unknown;
  declare readonly clientAddress: string | undefined;
  declare readonly dev: boolean;
  /** The app's mount path (`""` at the root). Relative URLs of metadata routes resolve against it. */
  declare readonly base: string;
  /** The app's `trailingSlash` policy (see `RequestEvent`). */
  declare readonly trailingSlash: "never" | "always" | "preserve";
  /** Where the visitor is, as the platform reported it (see `RequestEvent.geo`). */
  declare readonly geo: GeoInfo;
  #dc: DocumentAttributes | undefined;
  readonly #lg: string;
  /** The body limit of this request. A route that raises it (`apiHandler({ maxBodyBytes })`) sets `limit` before reading. */
  declare readonly bodyCap: BodyCap;
  route: RouteInfo = NO_ROUTE;
  /** Draft mode is on for this request (set by the handler from the draft cookie). */
  draft = false;
  /** The app path the request asked for, before a rewrite (header rules match it). */
  sourcePath: string | undefined;
  /** Set when a route rule says the page ships no client code (`csr: false`). */
  noClient = false;
  /** The route's choice of entity-tag handling (see `RequestEvent.etag`); `undefined` leaves the framework's default. */
  etagPolicy: boolean | undefined;
  #vl: Map<ContextKey<unknown>, unknown> | undefined;
  /** The observation of this request (spans, `Server-Timing`, metrics). `undefined` when none is configured. */
  obs: Observation | undefined;

  /** Abort signal for this request; materialized lazily when the handler supplies a factory. */
  get signal(): AbortSignal {
    if (this.#sg === undefined && this.#rs !== undefined) {
      this.#sg = this.#rs();
      this.#rs = undefined;
    }
    // Either `init.signal` was an AbortSignal or the factory populated `#sg` above.
    return this.#sg as AbortSignal;
  }

  /** Unique identifier of this request; generated lazily if not supplied in `init`. */
  get id(): string {
    this.#id ??= crypto.randomUUID();
    return this.#id;
  }

  /** Lazily parsed cookie jar: routes that never touch cookies pay zero parsing or Map cost. */
  get cookies(): RequestEvent["cookies"] {
    if (this.#ck === undefined) {
      this.#ck = createCookieJar({
        header: this.request.headers.get("cookie"),
        signer: this.#cs,
        secure: this.#sc,
      });
    }
    return this.#ck;
  }

  /** True when `event.cookies` was accessed (so `finalize` only serializes cookies when needed). @internal */
  get hasCookies(): boolean {
    return this.#ck !== undefined;
  }

  /** Lazily created response headers: routes that return a Response directly allocate no extra Headers. */
  get responseHeaders(): Headers {
    this.#rh ??= new Headers();
    return this.#rh;
  }

  /** True when `event.responseHeaders` was accessed. @internal */
  get hasResponseHeaders(): boolean {
    return this.#rh !== undefined;
  }

  /** Request-scoped values (see {@link DuskLocals}). Lazily allocated null-prototype object. */
  get locals(): DuskLocals {
    this.#lc ??= Object.create(null) as DuskLocals;
    return this.#lc;
  }

  /** Document attributes for HTML responses; lazily allocated so API routes skip it. */
  get document(): DocumentAttributes {
    this.#dc ??= { lang: this.#lg, dir: undefined };
    return this.#dc;
  }

  /** `event.timing`: the observation of the request when there is one, else a stand-in that records nothing. */
  get timing(): EventTiming {
    return this.obs ?? NO_TIMING;
  }

  constructor(init: EventInit) {
    this.request = init.request;
    this.url = init.url;
    if (typeof init.signal === "function") this.#rs = init.signal;
    else this.#sg = init.signal;
    this.#id = init.id === "" ? undefined : init.id;
    this.nonce = init.nonce;
    this.#cs = init.signer;
    this.#sc = init.secureCookies;
    this.env = init.env;
    this.platform = init.platform;
    this.clientAddress = init.clientAddress;
    this.dev = init.dev;
    this.base = init.base ?? "";
    this.trailingSlash = init.trailingSlash ?? "preserve";
    this.geo = init.geo ?? EMPTY_GEO;
    this.#lg = init.lang;
    this.bodyCap = init.bodyCap ?? {
      limit: DEFAULT_LIMITS.maxBodyBytes,
      form: DEFAULT_FORM_LIMITS,
    };
  }

  get method(): string {
    return this.request.method;
  }

  etag(enabled: boolean): void {
    if (typeof enabled !== "boolean")
      throw new TypeError(__DEV__ ? "event.etag(enabled) takes a boolean." : "DUSK_ETAG");
    this.etagPolicy = enabled;
  }

  get params(): Readonly<Record<string, string>> {
    return this.route.params;
  }

  /**
   * The request body as bytes, exactly as sent: a UTF-8 byte order mark and invalid UTF-8 included. It is the same read
   * the framework's readers use, so `readJson` after it sees the same bytes (a webhook verifies the signature over
   * these bytes, not over re-encoded text). Bounded by the body limit of the route (`apiHandler({ maxBodyBytes })`) or
   * the app's `limits.maxBodyBytes`: a larger body gives 413.
   */
  rawBody(): Promise<Uint8Array<ArrayBuffer>> {
    return readBodyBytes(this.request);
  }

  /**
   * Takes over what the middleware that already ran for `source` stored on it: the `locals` and the values set with
   * `set`. A single-flight answer runs the loaders of a page under an event of its own; this gives that event the
   * identity the app-wide middleware worked out for the mutation (the page's own middleware then runs on top of it, as it
   * does for a page request).
   *
   * @param source The event of the request the middleware ran for.
   * @internal
   */
  inheritFrom(source: EventState): void {
    // One jar for both: what this event sets for the browser goes out with the answer of `source`.
    this.#ck = source.cookies;
    if (source.#lc !== undefined) Object.assign(this.locals, source.#lc);
    if (source.#vl !== undefined) {
      this.#vl ??= new Map();
      for (const [key, value] of source.#vl) this.#vl.set(key, value);
    }
  }

  set<T>(key: ContextKey<T>, value: T): void {
    this.#vl ??= new Map();
    this.#vl.set(key, value);
  }

  get<T>(key: ContextKey<T>): T {
    if (this.#vl === undefined || !this.#vl.has(key)) {
      throw new DuskError(
        "CONTEXT_KEY_UNSET",
        __DEV__ ? `the context key "${key.name}" was never set.` : key.name,
      );
    }
    return this.#vl.get(key) as T;
  }

  tryGet<T>(key: ContextKey<T>): T | undefined {
    return this.#vl?.get(key) as T | undefined;
  }
}

/** A signer for the configured secrets, or `undefined` when none are configured. @internal */
export function signerFor(secrets: readonly string[] | undefined): CookieSigner | undefined {
  return secrets === undefined || secrets.length === 0 ? undefined : createCookieSigner(secrets);
}

/**
 * The visibility of routes for a request: a private route (a `_`-prefixed path) answers only a request a rewrite moved
 * inside the app. Every route match of the server asks through this function, so the rule is in one place.
 *
 * @param event The request event.
 * @returns `"all"` for a rewritten request, else `"public"`.
 * @internal
 */
export function visibilityOf(event: Pick<EventState, "internalAccess">): RouteVisibility {
  return event.internalAccess ? "all" : "public";
}

/**
 * The pathname of the page's location: the one the client asked for, which a rewrite (`rewrite()`, or a `rewrites` rule)
 * does not change. `event.url` is the route that answers; the router's location, the canonical redirect and the
 * metadata's page path use this one, so the server's page and the browser's page see the same address.
 *
 * @param event The request event.
 * @returns The asked pathname (with the mount base), or the URL's own when nothing rewrote it.
 * @internal
 */
export function visiblePathOf(event: Pick<EventState, "url" | "visiblePathname">): string {
  return event.visiblePathname ?? event.url.pathname;
}
