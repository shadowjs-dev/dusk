import {
  canonicalizePathname,
  createMatcher,
  enableRedirectTargets,
  type RouteMatch,
} from "@shadow-js/router/core";
import { randomNonce } from "../internal/encoding";
import { HttpError } from "../internal/http-error";
import { assertKnownOptions } from "../internal/known-options";
import { claimOwnedResponse, markOwnedResponse } from "../internal/owned-response";
import { isRedirect, redirectStatus } from "../internal/redirect";
import type { ResolvedRouting, RouteRule } from "../shared/routing-config";
import { NO_ROUTING } from "../shared/routing-empty";
import { NAV_PATH, RPC_PREFIX } from "../shared/wire";
import { takeAfterTasks } from "./after";
import { allowedMethods, allowOf, answersMethod, bodyLimitOf } from "./api";
import { resolveClientAddress } from "./client-address";
import { type ResolvedConfig, resolveConfig } from "./config";
import { runWithEvent } from "./context";
import { buildCsp } from "./csp";
import { checkCsrf } from "./csrf";
import { attachDigest } from "./digest";
import type { ParsedEnv } from "./env";
import {
  describeError,
  errorBody,
  errorPageHtml,
  RequestTimeoutError,
  redirectResponse,
} from "./errors";
import { EventState, visibilityOf } from "./event";
import { setDirectFailureMapper } from "./failure";
import {
  type ApiHit,
  type ApiRoutesCapability,
  type Capabilities,
  type DraftCapability,
  type DuskFeature,
  type FeatureHost,
  type FeatureName,
  type ImagesCapability,
  missingFeature,
  type PagesCapability,
  type RpcCapability,
  type StreamHit,
  type StreamsCapability,
  sortFeatures,
} from "./features";
import {
  NOOP_TRACER,
  registerInstrumentation,
  resolveInstrumentation,
  type SpanLike,
} from "./instrumentation";
import {
  type BodyCap,
  boundRequest,
  checkFraming,
  createLargeBodyWatch,
  refuseDeclaredLength,
} from "./limits";
import { runMiddleware } from "./middleware-chain";
import type { Observer } from "./observe";
import { hostGeoOf } from "./platform";
import { patternOfChain, pickCandidate, type RouteCandidate } from "./precedence";
import { checkRedirectTarget, type RedirectPolicy } from "./redirect-target";
import { isLoopback, peerOf, readProcessEnv, sourceFromPlatform, wantsJson } from "./request-env";
import type { RewriteInstruction } from "./rewrite";
import { rewriteOf } from "./rewrite";
import type * as Routing from "./routing";
import type { Runtime } from "./runtime";
import { secureHeaderEntries } from "./secure-headers";
import { trailingSlashTarget } from "./trailing-slash";
import type {
  AssetDecision,
  DuskHandler,
  ErrorPhase,
  HandlerOptions,
  RequestEvent,
  RouteInfo,
} from "./types";
import { mergeVary } from "./vary";

const optSet = (names: string): ReadonlySet<string> => new Set(names.split(" "));

const ALLOW_HEADER = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const ALLOWED_METHODS: ReadonlySet<string> = /* @__PURE__ */ new Set(ALLOW_HEADER.split(", "));
const RESERVED_PREFIX = "/_dusk/";
const EMPTY_ENV: Readonly<Record<string, unknown>> = /* @__PURE__ */ Object.freeze({});
const NO_PARAMS: Readonly<Record<string, string>> = /* @__PURE__ */ Object.freeze({});
const EMPTY_RULE: RouteRule = /* @__PURE__ */ Object.freeze({});
const EMPTY_METHODS: readonly string[] = /* @__PURE__ */ Object.freeze([]);
const PAGE_METHODS: readonly string[] = /* @__PURE__ */ Object.freeze(["GET", "HEAD", "OPTIONS"]);
const IMAGE_PATH = "/_dusk/image";
const NONE_RESOLUTION: Resolution = { kind: "none" };
const HEALTH_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

/**
 * What a request resolves to, before CSRF and middleware run. Each endpoint carries the capability that
 * answers it, so the answer needs no check for a feature that is not there.
 */
type Resolution =
  | { readonly kind: "health" }
  | { readonly kind: "rpc"; readonly id: string; readonly capability: RpcCapability }
  | {
      readonly kind: "api";
      readonly hit: ApiHit;
      readonly capability: ApiRoutesCapability;
      /** Methods of the page on the same path (for `Allow`). */
      readonly extra: readonly string[];
      /** The canonical location when the trailing-slash policy redirects this request (308). */
      readonly canonical?: string;
    }
  | { readonly kind: "allow"; readonly allow: string }
  | {
      readonly kind: "page";
      readonly shell: boolean;
      readonly pages: PagesCapability;
      /** The matched route pattern, for `http.route`. */
      readonly pattern?: string;
    }
  | { readonly kind: "stream"; readonly hit: StreamHit; readonly capability: StreamsCapability }
  | { readonly kind: "image"; readonly capability: ImagesCapability }
  | { readonly kind: "nav"; readonly pages: PagesCapability }
  | { readonly kind: "draft"; readonly enable: boolean; readonly capability: DraftCapability }
  | { readonly kind: "none" };

const HANDLER_OPTIONS: ReadonlySet<string> = /* @__PURE__ */ optSet(
  "features manifest globalError notFoundPage mode middleware security env trustedOrigins base trailingSlash dev envSource onError onWarning document asyncContext renderId renderHeader maxPayloadBytes rpc healthPath cache streams images routing runMiddlewareForStaticFiles cacheLife draft instrumentation serverTiming metrics deploymentId i18n",
);
const SECURITY_OPTIONS: ReadonlySet<string> = /* @__PURE__ */ optSet(
  "allowedHosts acknowledgeNoHostCheck headers csp csrf cookieSecrets limits trustProxy nonce cors requestId methodNotAllowed defaultCacheControl",
);
const LIMIT_OPTIONS: ReadonlySet<string> = /* @__PURE__ */ optSet(
  "maxUrlLength maxBodyBytes maxRouteBodyBytes form requestTimeoutMs streamTimeoutMs",
);
const FORM_LIMIT_OPTIONS: ReadonlySet<string> = /* @__PURE__ */ optSet(
  "maxFields maxFileCount maxFileBytes maxFieldBytes maxTotalFieldBytes",
);
/** Options that only page rendering reads: given without `pages()`, they would be silently ignored. */
/** Options that require a specific feature: given without it, they would be silently ignored. */
const FEATURE_OPTIONS =
  "routing:routing cache:isr images:images streams:streams globalError:pages draft:draftMode rpc:rpc mode:pages document:pages i18n:pages renderId:pages renderHeader:pages maxPayloadBytes:pages";

/**
 * Refuses a handler whose manifest or options need a feature it does not have. Runs once, after every
 * feature is installed, so a capability a feature wraps is already in place.
 */
function checkNeeds(
  options: HandlerOptions,
  config: ResolvedConfig,
  capabilities: Capabilities,
  need: (name: FeatureName, reason: string) => never,
): void {
  const { manifest } = config;
  if (manifest.routes.length > 0 && capabilities.pages === undefined) {
    need("pages", __DEV__ ? `the manifest's ${manifest.routes.length} page route(s)` : "");
  }
  if (manifest.apiRoutes.length > 0 && capabilities.apiRoutes === undefined) {
    need("apiRoutes", __DEV__ ? `the manifest's ${manifest.apiRoutes.length} API route(s)` : "");
  }
  if ((manifest.streams?.length ?? 0) > 0 && capabilities.streams === undefined) {
    need("streams", __DEV__ ? `the manifest's ${manifest.streams?.length} stream route(s)` : "");
  }
  if (Object.keys(manifest.serverFns).length > 0 && capabilities.rpc === undefined) {
    need("rpc", __DEV__ ? "the manifest's server functions" : "");
  }
  if (capabilities.pages?.revalidates === true && capabilities.isr === undefined) {
    need("isr", __DEV__ ? "a page that exports revalidate" : "");
  }
  const routing = capabilities.routing?.rules ?? NO_ROUTING;
  if (routing.routeRules.some((entry) => entry.rule.revalidate !== undefined)) {
    if (capabilities.isr === undefined) need("isr", __DEV__ ? "a route rule with revalidate" : "");
  }
  for (const pair of FEATURE_OPTIONS.split(" ")) {
    const [key, feat] = pair.split(":") as [keyof HandlerOptions, FeatureName];
    if (options[key] !== undefined && capabilities[feat] === undefined) {
      need(feat, __DEV__ ? `the option "${key}"` : "");
    }
  }
}

/**
 * Creates the request handler: the single `fetch(Request) => Response` contract that adapters,
 * the dev server, the test client and prerendering all call.
 *
 * The core pipeline is: guards (URL length, host, framing, body size, timeout) -> route resolution ->
 * CSRF -> middleware -> the endpoint (API route, server function, page, stream, image, draft or nav gate)
 * -> secure headers. The endpoints are features: a handler has only the ones in `features`, and a request
 * for an endpoint the handler lacks is a 404. Configuration errors (a bad option, a conflicting route, an
 * invalid environment, a manifest or option that needs a missing feature) throw here, at startup.
 *
 * @param options The manifest, the features and the settings. See {@link HandlerOptions}.
 * @returns The handler.
 * @throws TypeError / RangeError for invalid options or a missing feature; EnvError for an invalid environment.
 * @example
 * import { pages } from the "@shadow-js/dusk/features/pages" subpath;
 * import { rpc } from the "@shadow-js/dusk/features/rpc" subpath;
 * const handler = createHandler({
 *   manifest,
 *   features: [pages(), rpc()],
 *   security: { allowedHosts: ["example.com"], cookieSecrets: [process.env.COOKIE_SECRET] },
 * });
 * const response = await handler.fetch(new Request("https://example.com/"));
 * @since 1.0.0
 */
export function createHandler(options: HandlerOptions): DuskHandler {
  assertKnownOptions("createHandler", options, HANDLER_OPTIONS);
  enableRedirectTargets();
  assertKnownOptions("createHandler({ security })", options.security, SECURITY_OPTIONS);
  assertKnownOptions(
    "createHandler({ security: { limits } })",
    options.security?.limits,
    LIMIT_OPTIONS,
  );
  assertKnownOptions(
    "createHandler({ security: { limits: { form } } })",
    options.security?.limits?.form,
    FORM_LIMIT_OPTIONS,
  );
  if (
    options.runMiddlewareForStaticFiles !== undefined &&
    typeof options.runMiddlewareForStaticFiles !== "boolean"
  ) {
    throw new TypeError(
      __DEV__ ? "runMiddlewareForStaticFiles must be true or false." : "DUSK_STATIC_MW",
    );
  }
  const config: ResolvedConfig = resolveConfig(options);
  let hostNoteSent = false;
  // Development only: warns when an API route reads a body in full under a limit above 10 MiB (see `limits.ts`).
  // Behind `__DEV__` so a production build of the handler does not carry it.
  const watchLargeBody = __DEV__
    ? createLargeBodyWatch({
        dev: config.dev,
        maxBodyBytes: config.limits.maxBodyBytes,
        warn: config.warn,
      })
    : undefined;
  const instrumentation = resolveInstrumentation(options.instrumentation);

  // The declarative routing is the `routing()` feature's validated rules (installed below). They are evaluated by
  // `./routing`, loaded on the first request of a handler that declares a rule. A handler without rules never loads it:
  // every lookup then answers "no rule", which is what it would answer anyway.
  let routing: ResolvedRouting = NO_ROUTING;
  let routingModule: typeof Routing | undefined;
  /** The merged route rule of a path (`EMPTY_RULE` when the handler declares none). */
  const ruleOf = (path: string): RouteRule =>
    routingModule === undefined ? EMPTY_RULE : routingModule.effectiveRule(routing, path);

  // An error can pass several places (the loader wrapper, then the page, then the response
  // mapping); the sink should hear about it once.
  const reported = new WeakSet<object>();
  /** Hands an error to `instrumentation.onRequestError`; a failing hook is logged, never thrown. */
  const notifyError = (
    error: unknown,
    phase: ErrorPhase,
    event: RequestEvent | undefined,
  ): void => {
    const hook = instrumentation.onRequestError;
    if (hook === undefined) return;
    const logHookError = (hookError: unknown): void =>
      console.error("[dusk] instrumentation.onRequestError failed", hookError);
    try {
      const outcome = hook(error, event?.request, {
        phase,
        routeKind: event?.route.kind,
        routeId: event?.route.id,
        requestId: event?.id,
      });
      if (outcome instanceof Promise) outcome.catch(logHookError);
    } catch (hookError) {
      logHookError(hookError);
    }
  };

  const report = (error: unknown, phase: ErrorPhase, event: RequestEvent | undefined): void => {
    if (typeof error === "object" && error !== null) {
      if (reported.has(error)) return;
      reported.add(error);
    }
    // The page shows this digest (see `attachDigest`): the dev server's log line reads it from the error.
    if (__DEV__ && config.dev) attachDigest(error);
    try {
      config.report(error, { phase, event });
    } catch (sinkError) {
      // The sink itself failed: last resort, so the original error is not lost with it.
      console.error("[dusk] the error sink threw", sinkError, "while reporting", error);
    }
    notifyError(error, phase, event);
    (event as EventState | undefined)?.obs?.error(error);
  };

  const policyFor = (event: RequestEvent): RedirectPolicy => ({
    origin: event.url.origin,
    trustedOrigins: config.trustedOrigins,
  });
  const runtime: Runtime = {
    config,
    policyFor,
    report,
    markReported: (value: unknown): void => {
      if (typeof value === "object" && value !== null) reported.add(value);
    },
  };

  // Observability (child spans, `Server-Timing`, metrics) lives in `observe.ts`, loaded only when one is configured: a
  // tracer, `serverTiming`, `metrics`, or development mode. A bad option is reported, never thrown: it must not stop the app.
  // A configured one is waited for, so no request runs unobserved; the development default is not (it never delays a request).
  let observer: Observer | undefined;
  let observing: Promise<void> | undefined;
  const tracer = instrumentation.tracer === NOOP_TRACER ? undefined : instrumentation.tracer;
  const wanted =
    tracer !== undefined || options.serverTiming !== undefined || options.metrics !== undefined;
  if (wanted || (__DEV__ && config.dev)) {
    const loading = import("./observe")
      .then((module) => {
        observer = module.createObserver(options, tracer, config.dev, report, describeError);
      })
      .catch((error: unknown) => report(error, "instrumentation", undefined))
      .then(() => {
        observing = undefined;
      });
    if (!__DEV__ || wanted) observing = loading;
  }

  // Environment: validated now when a source exists, otherwise on the first request (Workers).
  let parsedEnv: ParsedEnv | undefined;
  if (options.env !== undefined) {
    const source =
      options.envSource === false ? undefined : (options.envSource ?? readProcessEnv());
    if (source !== undefined) parsedEnv = options.env.parse(source);
  }
  const envFor = (platform: unknown): Readonly<Record<string, unknown>> => {
    if (options.env === undefined) return EMPTY_ENV;
    parsedEnv ??= options.env.parse(sourceFromPlatform(platform));
    return parsedEnv.all;
  };

  /**
   * A path target is an app path: the mount base goes in front of it and the trailing-slash policy shapes it, as the
   * router does for a page redirect. Anything else (an absolute URL, a relative reference) is unchanged.
   */
  const withBase = (target: string): string => {
    if (config.base === "" || !target.startsWith("/")) return target;
    // No query or fragment: `-1 >>> 0` is past the end, so the path is the whole target and the rest is empty.
    const cut = target.search(/[?#]/) >>> 0;
    const path = `${config.base}${target.slice(0, cut)}`;
    return `${canonicalizePathname(path, config.trailingSlash) ?? path}${target.slice(cut)}`;
  };

  /** Maps anything thrown to a response: redirect, JSON error or HTML error page. */
  const failureResponse = (event: EventState, thrown: unknown): Response => {
    if (event.route.kind === "rpc" && capabilities.rpc !== undefined) {
      return capabilities.rpc.failure(event, thrown);
    }
    let error = thrown;
    if (isRedirect(thrown)) {
      const target = checkRedirectTarget(thrown.to, runtime.policyFor(event));
      if (typeof target === "string") {
        return redirectResponse(withBase(target), redirectStatus(thrown));
      }
      error = target;
    }
    const description = describeError(error, event);
    const phase: ErrorPhase = event.route.kind === "api" ? "api" : "request";
    if (description.report) report(error, phase, event);
    const headers = new Headers(description.headers);
    // `security.methodNotAllowed: "empty"`: an unsupported method answers an empty 405 (no error body). `Allow`
    // is sent in both shapes, so a client can see the methods the route accepts.
    if (description.status === 405 && !headers.has("allow")) headers.set("allow", ALLOW_HEADER);
    if (description.status === 405 && config.methodNotAllowed === "empty") {
      return markOwnedResponse(new Response(null, { status: 405, headers }), event);
    }
    const json = event.route.kind === "api" || wantsJson(event.request);
    headers.set(
      "content-type",
      json ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
    );
    const body = json
      ? JSON.stringify({ error: errorBody(description, event.id) })
      : errorPageHtml(description.status, description.message, event.id, event.document.lang);
    return markOwnedResponse(
      new Response(event.method === "HEAD" ? null : body, {
        status: description.status,
        headers,
      }),
      event,
    );
  };

  // Precomputed once per handler: avoids allocating a fresh header tuple list on every request.
  const secureHeaders =
    config.headers === false
      ? undefined
      : ([
          secureHeaderEntries(config.headers, false),
          secureHeaderEntries(config.headers, true),
        ] as const);
  let finishModule: typeof import("./finish") | undefined;
  let apiMiddleware: typeof import("./api-middleware") | undefined;

  const noEtag = (event: EventState, h: Headers): boolean =>
    !h.has("etag") && !(config.cacheEtag && event.route.kind === "page" && h.has("content-length"));

  /**
   * Adds cookies, secure headers, CSP, the cache-control default and the request id, then finishes
   * the answer. Mutates freshly-created request-owned responses in place when possible to avoid
   * cloning `Headers` and `Response`, and returns synchronously whenever `finish.ts` is not needed.
   */
  const finalizeFast = (event: EventState, response: Response): Response | Promise<Response> => {
    const canFinishSync =
      event.method !== "HEAD" &&
      event.etagPolicy !== true &&
      !event.hasCookies &&
      !event.hasResponseHeaders;
    const inPlace =
      canFinishSync && noEtag(event, response.headers) && claimOwnedResponse(response, event);
    const headers = inPlace ? response.headers : new Headers(response.headers);
    if (event.hasResponseHeaders) {
      for (const [name, value] of event.responseHeaders) {
        if (name === "set-cookie") continue;
        // `Vary` is a list both sides add to (CORS adds `Origin`): the route's own names do not drop the framework's.
        if (name === "vary") mergeVary(headers, value);
        else if (!headers.has(name)) headers.set(name, value);
      }
      for (const value of event.responseHeaders.getSetCookie()) headers.append("set-cookie", value);
    }
    // An origin that is not listed (or none) gets a different answer from a listed one (it has no grant): a shared cache
    // must key on `Origin` for every answer of an API route, or it hands one the other's. Added here, after the route ran,
    // because a route that sets `event.responseHeaders` `Vary` replaces whatever was put there before it.
    if (config.cors !== undefined && event.route.kind === "api") mergeVary(headers, "origin");
    if (event.hasCookies) {
      for (const cookie of event.cookies.serialized()) headers.append("set-cookie", cookie);
    }
    if (secureHeaders !== undefined) {
      for (const [name, value] of secureHeaders[event.url.protocol === "https:" ? 1 : 0]) {
        if (!headers.has(name)) headers.set(name, value);
      }
    }
    if (config.csp !== undefined) {
      const contentType = headers.get("content-type");
      if (contentType?.toLowerCase().startsWith("text/html")) {
        const name =
          config.csp.reportOnly === true
            ? "content-security-policy-report-only"
            : "content-security-policy";
        if (!headers.has(name)) headers.set(name, buildCsp(config.csp, event.nonce));
      }
    }
    // Header rules (`headers` in the config and the `headers` of route rules) match the path asked for. They run after
    // the secure headers and the CSP above, and only fill a name that is still absent (a header the handler or those
    // defaults already set wins); a config rule with `override: true` replaces it.
    const asked = event.sourcePath;
    const routeRule =
      asked !== undefined && routingModule !== undefined
        ? routingModule.effectiveRule(routing, asked)
        : undefined;
    if (asked !== undefined && routingModule !== undefined) {
      // A config rule yields to the route's header for the same name, unless it sets `override: true`.
      for (const [name, value, override] of routingModule.headersFor(
        routing,
        asked,
        event.request,
        event.url,
      )) {
        if (override || !headers.has(name)) headers.set(name, value);
      }
      if (routeRule?.headers !== undefined) {
        for (const [name, value] of Object.entries(routeRule.headers)) {
          if (!headers.has(name)) headers.set(name, value);
        }
      }
    }
    // The cache-control default: a route rule's `cacheControl` for its path, else `security.defaultCacheControl`.
    // `false` (either one) leaves the response without the header.
    if (!headers.has("cache-control")) {
      const value = routeRule?.cacheControl ?? config.defaultCacheControl;
      if (value !== false) headers.set("cache-control", value);
    }
    // A request id the route or the handler set (an app can echo the client's `X-Request-Id`) is kept.
    // `security.requestId: false` omits it on every answer; a function names the id.
    if (config.requestId !== false && !headers.has("x-request-id")) {
      try {
        headers.set("x-request-id", config.requestId(event));
      } catch (error) {
        // The app's function failed (or its id is no header value): the answer goes out with the request's own id.
        report(error, "request", event);
        headers.set("x-request-id", event.id);
      }
    }
    if (canFinishSync && noEtag(event, headers)) {
      const answered = inPlace
        ? response
        : new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
      return event.obs?.done(answered) ?? answered;
    }
    return (async (): Promise<Response> => {
      finishModule ??= await import("./finish");
      const answered = await finishModule.finishAnswer(
        event,
        response,
        headers,
        config.cacheEtag,
        (error) => report(error, "request", event),
      );
      return event.obs?.done(answered) ?? answered;
    })();
  };

  /** Async view of `finalizeFast`, matching `FeatureHost.finalize`. */
  const finalize = (event: EventState, response: Response): Promise<Response> =>
    Promise.resolve(finalizeFast(event, response));

  const capabilities: Capabilities = {};
  const host: FeatureHost = {
    options,
    config,
    runtime,
    capabilities,
    need: (name, reason) => {
      throw missingFeature(name, reason);
    },
    finalize,
    failureResponse,
    envFor,
  };

  // The features, in their fixed order. Each fills its capability; none runs for a feature not listed.
  const installed: DuskFeature[] = sortFeatures(options.features);
  for (const feature of installed) feature.install(host);
  routing = capabilities.routing?.rules ?? NO_ROUTING;
  checkNeeds(options, config, capabilities, host.need);
  const { redirects, rewrites, headers: headerRules, routeRules } = routing;
  const declaresRouting =
    redirects.length +
      headerRules.length +
      routeRules.length +
      rewrites.beforeFiles.length +
      rewrites.afterFiles.length +
      rewrites.fallback.length >
    0;

  /** The app path of a request path (without the base), or undefined when it is outside the base. */
  const stripBase: (pathname: string) => string | undefined =
    config.base === ""
      ? (pathname) => pathname
      : createMatcher([], {
          basePath: config.base,
          caseSensitive: config.manifest.caseSensitive === true,
        }).stripBase;
  const matchesPage = (event: EventState): boolean =>
    (capabilities.pages?.match(event.url.pathname, visibilityOf(event)).length ?? 0) > 0;

  /** Chooses the winning candidate from the matched stream, API and page routes. */
  const resolveCandidates = (
    event: EventState,
    pathname: string,
    appPath: string,
    visibility: "public" | "all",
    streamHit: StreamHit | undefined,
    apiHit: ApiHit | undefined,
  ): Resolution => {
    const chain: readonly RouteMatch[] = capabilities.pages?.match(pathname, visibility) ?? [];
    let winnerKind: "stream" | "api" | "page" | undefined;
    if (streamHit === undefined && chain.length === 0) {
      if (apiHit !== undefined) winnerKind = "api";
    } else if (streamHit === undefined && apiHit === undefined) {
      winnerKind = "page";
    } else {
      const candidates: RouteCandidate[] = [];
      if (streamHit !== undefined) {
        candidates.push({ kind: "stream", pattern: streamHit.pattern, claims: true });
      }
      if (apiHit !== undefined) {
        candidates.push({
          kind: "api",
          pattern: apiHit.pattern,
          claims: answersMethod(apiHit.module, event.method),
        });
      }
      if (chain.length > 0) {
        const claims =
          event.method === "GET" || event.method === "HEAD" || event.method === "OPTIONS";
        candidates.push({ kind: "page", pattern: patternOfChain(chain), claims });
      }
      winnerKind = pickCandidate(candidates)?.kind;
    }
    if (winnerKind === "stream" && capabilities.streams !== undefined && streamHit !== undefined) {
      return { kind: "stream", hit: streamHit, capability: capabilities.streams };
    }
    // Every method the candidates on this path answer, for `Allow`: a refusal lists the union, not one route's list.
    const pageMethods: readonly string[] = chain.length > 0 ? PAGE_METHODS : EMPTY_METHODS;
    if (winnerKind === "api" && capabilities.apiRoutes !== undefined && apiHit !== undefined) {
      const canonical =
        event.rewritten || config.trailingSlash === "preserve"
          ? undefined
          : trailingSlashTarget(
              config.base === "" ? pathname : pathname.slice(config.base.length),
              config.trailingSlash,
            );
      return {
        kind: "api",
        hit: apiHit,
        capability: capabilities.apiRoutes,
        extra: pageMethods,
        ...(canonical === undefined ? {} : { canonical: `${config.base}${canonical}` }),
      };
    }
    // A page answers GET and HEAD. For another method on a path an API route also matches, the refusal (405) or the
    // OPTIONS answer lists the methods of both.
    if (
      winnerKind === "page" &&
      apiHit !== undefined &&
      capabilities.apiRoutes !== undefined &&
      event.method !== "GET" &&
      event.method !== "HEAD"
    ) {
      return { kind: "allow", allow: allowOf([...allowedMethods(apiHit.module), ...pageMethods]) };
    }
    if (capabilities.pages === undefined) return NONE_RESOLUTION;
    // A route rule with `ssr: false` answers the shell, like `defineRoute({ ssr: false })`.
    return {
      kind: "page",
      shell: ruleOf(appPath).ssr === false,
      pages: capabilities.pages,
      ...(chain.length > 0 ? { pattern: patternOfChain(chain) } : {}),
    };
  };

  /** Resolves a request to what will answer it. Returns synchronously when no async module load is needed. */
  const resolve = (event: EventState, shell: boolean): Resolution | Promise<Resolution> => {
    const pathname = event.url.pathname;
    if (config.healthPath !== undefined && pathname === config.healthPath)
      return { kind: "health" };
    const appPath = stripBase(pathname);
    if (appPath === undefined) return NONE_RESOLUTION;
    const draft = capabilities.draftMode?.match(appPath);
    if (draft !== undefined && capabilities.draftMode !== undefined) {
      return { kind: "draft", enable: draft.enable, capability: capabilities.draftMode };
    }
    if (appPath.startsWith(RESERVED_PREFIX)) {
      if (appPath === IMAGE_PATH && capabilities.images !== undefined) {
        return { kind: "image", capability: capabilities.images };
      }
      if (appPath === NAV_PATH && capabilities.pages !== undefined) {
        return { kind: "nav", pages: capabilities.pages };
      }
      if (appPath.startsWith(RPC_PREFIX) && capabilities.rpc !== undefined) {
        const id = appPath.slice(RPC_PREFIX.length);
        return id.includes("/")
          ? NONE_RESOLUTION
          : { kind: "rpc", id, capability: capabilities.rpc };
      }
      return NONE_RESOLUTION;
    }
    if (shell) {
      return capabilities.pages === undefined
        ? NONE_RESOLUTION
        : { kind: "page", shell: true, pages: capabilities.pages };
    }
    // Stream routes, API routes and pages are candidates; the most specific pattern answers (see `precedence.ts`).
    const visibility = visibilityOf(event);
    if (capabilities.streams !== undefined) {
      return (async (): Promise<Resolution> => {
        const streamHit = await capabilities.streams?.match(pathname, visibility);
        const apiHit =
          capabilities.apiRoutes === undefined
            ? undefined
            : await capabilities.apiRoutes.match(pathname, visibility);
        return resolveCandidates(event, pathname, appPath, visibility, streamHit, apiHit);
      })();
    }
    const apiMatch = capabilities.apiRoutes?.match(pathname, visibility);
    if (apiMatch instanceof Promise) {
      return apiMatch.then((apiHit) =>
        resolveCandidates(event, pathname, appPath, visibility, undefined, apiHit),
      );
    }
    return resolveCandidates(event, pathname, appPath, visibility, undefined, apiMatch);
  };

  /** Runs one resolved request through CSRF and the middleware onion. */
  const answer = (event: EventState, resolution: Resolution): Response | Promise<Response> => {
    if (resolution.kind === "health") {
      return markOwnedResponse(
        new Response(event.method === "HEAD" ? null : '{"status":"ok"}', {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
        event,
      );
    }
    const kind = resolution.kind;
    const route: RouteInfo = {
      kind:
        kind === "allow"
          ? "page"
          : kind === "stream" || kind === "api" || kind === "rpc" || kind === "page"
            ? kind
            : "none",
      id:
        kind === "stream" || kind === "api"
          ? resolution.hit.id
          : kind === "rpc"
            ? resolution.id
            : undefined,
      params: kind === "api" ? resolution.hit.params : NO_PARAMS,
    };
    event.route = route;
    event.obs?.routed(resolution);
    // The body limit of this request: the route's own `maxBodyBytes` when its handler declares one (clamped to the
    // ceiling), else the app's. A declared length over it is refused here, before the middleware and before a byte is read.
    const routeLimit =
      kind === "api" ? bodyLimitOf(resolution.hit.module, event.method) : undefined;
    event.bodyCap.limit =
      routeLimit === undefined
        ? config.limits.maxBodyBytes
        : Math.min(routeLimit, config.limits.maxRouteBodyBytes);
    // A server function's own limit is applied by its handler (rpc.ts), once the function is loaded.
    if (kind !== "rpc") refuseDeclaredLength(event.request.headers, event.bodyCap.limit);
    // Synchronous fast path for API routes without CORS, middleware, folder middleware or observation.
    const reqMethod = event.method;
    const isSafeMethod = reqMethod === "GET" || reqMethod === "HEAD" || reqMethod === "OPTIONS";
    if (
      kind === "api" &&
      config.cors === undefined &&
      config.manifest.middleware === undefined &&
      (event.rewritten || config.middleware.length === 0) &&
      event.obs === undefined &&
      watchLargeBody === undefined &&
      (isSafeMethod || !config.csrf.enabled || resolution.hit.module.csrf === false)
    ) {
      if (resolution.canonical !== undefined) {
        return redirectResponse(`${resolution.canonical}${event.url.search}`, 308);
      }
      const outcome = resolution.capability.dispatch(event, resolution.hit, resolution.extra);
      const after = (res: Response): Response | Promise<Response> => {
        const moved = rewriteOf(res);
        return moved !== undefined ? rewriteTo(event, moved) : res;
      };
      return outcome instanceof Promise ? outcome.then(after) : after(outcome);
    }
    return answerAsync(event, resolution, route);
  };

  /** Full async dispatch path (CORS, CSRF, middleware onion, pages, streams, RPC, observability). */
  const answerAsync = async (
    event: EventState,
    resolution: Resolution,
    route: RouteInfo,
  ): Promise<Response> => {
    // CORS for listed origins (`security.cors`): a preflight is answered here, before the route runs.
    // The runtime loads only for a handler that sets `security.cors` (see `cors-headers.ts`).
    // An origin the rule lists, for a method it allows, is trusted by the CSRF check below: the preflight just agreed to
    // the request, and the check would refuse it.
    let trusted: ReadonlySet<string> = config.csrf.trusted;
    if (resolution.kind === "api" && config.cors !== undefined) {
      const { corsHeadersFor } = await import("./cors-headers");
      const preflight =
        event.method === "OPTIONS" && event.request.headers.has("access-control-request-method");
      const origin = event.request.headers.get("origin");
      const cors = corsHeadersFor(config.cors, origin, preflight);
      if (cors !== undefined) {
        if (preflight) return new Response(null, { status: 204, headers: cors });
        if (origin !== null && config.cors.methods.split(", ").includes(event.method))
          trusted = new Set([...trusted, origin]);
        for (const [name, value] of Object.entries(cors)) {
          if (name !== "vary") event.responseHeaders.set(name, value);
        }
      }
    }
    const csrfApplies = resolution.kind !== "api" || resolution.hit.module.csrf !== false;
    // A refusal that waits for the app-wide middleware (see below).
    let refusal: HttpError | undefined;
    const reqMethod = event.method;
    if (
      config.csrf.enabled &&
      csrfApplies &&
      reqMethod !== "GET" &&
      reqMethod !== "HEAD" &&
      reqMethod !== "OPTIONS"
    ) {
      const decision = checkCsrf(event.request, {
        origin: event.url.origin,
        trustedOrigins: trusted,
        allowMissingOrigin: config.csrf.allowMissingOrigin,
      });
      if (!decision.ok) {
        const refused = new HttpError(
          403,
          event.dev ? `CSRF check failed: ${decision.reason}` : "Forbidden",
          { expose: true },
        );
        // A host listed in `security.csrf.rewriteHosts` may have its request rewritten to a route that decides about CSRF
        // itself (an API route that sets `csrf = false`), and this check saw only the path asked for. For that host the
        // middleware runs first, and the refusal stands for every answer except a rewrite, which is checked again against
        // its target. Anywhere else, and for a request a rewrite already moved, the middleware never sees a request the
        // check refuses: refuse now.
        const waits =
          !event.rewritten &&
          config.middleware.length > 0 &&
          config.csrf.rewriteHosts?.(event.url.host) === true;
        if (!waits) throw refused;
        refusal = refused;
      }
    }
    if (watchLargeBody !== undefined && resolution.kind === "api") {
      watchLargeBody(
        event.request,
        `${event.method} ${resolution.hit.id}`,
        `${event.method} ${event.url.pathname}`,
      );
    }
    // A request a rewrite already moved skips the app-wide middleware: the rewrite answer is the middleware's
    // decision for this request, and running the chain again on the target could rewrite it forever.
    const endpoint = async (): Promise<Response> => {
      if (refusal !== undefined) throw refusal;
      switch (resolution.kind) {
        case "rpc":
          return resolution.capability.handle(event, resolution.id);
        case "stream":
          return resolution.capability.answer(event, resolution.hit);
        case "image":
          return resolution.capability.handle(event);
        case "nav":
          return resolution.pages.gate(event);
        case "draft":
          return resolution.capability.endpoint(event, resolution.enable);
        case "api": {
          if (resolution.canonical !== undefined) {
            return redirectResponse(`${resolution.canonical}${event.url.search}`, 308);
          }
          const dispatch = (): Response | Promise<Response> =>
            resolution.capability.dispatch(event, resolution.hit, resolution.extra);
          if (config.manifest.middleware === undefined) return dispatch();
          apiMiddleware ??= await import("./api-middleware");
          return apiMiddleware.runApiMiddleware(config, resolution.hit.id, event, dispatch);
        }
        case "allow":
          // A path two routes share, and a method neither answers by name: the refusal lists both routes' methods.
          if (event.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: { allow: resolution.allow } });
          }
          throw new HttpError(405, "Method Not Allowed", {
            headers: { allow: resolution.allow },
          });
        case "page":
          // The SPA shell (`renderShell`) carries no route content, so no route middleware runs for it.
          return resolution.shell ? resolution.pages.shell(event) : resolution.pages.serve(event);
        default:
          throw new HttpError(404, "Not Found");
      }
    };
    const obs = event.obs;
    const target =
      obs === undefined ? endpoint : () => obs.endpoint(resolution.kind, route.id, endpoint);
    let outcome: Response;
    try {
      outcome =
        event.rewritten || config.middleware.length === 0
          ? await target()
          : await runMiddleware(config.middleware, event, target);
    } catch (error) {
      // The middleware's own failure does not replace the refusal it was run under.
      throw refusal ?? error;
    }
    const moved = rewriteOf(outcome);
    if (moved !== undefined) return rewriteTo(event, moved);
    // Whatever the middleware answered, a refused request gets the refusal.
    if (refusal !== undefined) throw refusal;
    return outcome;
  };

  /**
   * Serves a request a middleware rewrote (see `rewrite()`): the URL and the request move to the target, the target
   * is resolved and answered, and the app-wide middleware does not run again. A second rewrite is an error.
   */
  const rewriteTo = async (event: EventState, moved: RewriteInstruction): Promise<Response> =>
    (await import("./middleware-rewrite")).rewriteTarget(event, moved, {
      move: rewriteEvent,
      answer: async (event) => answer(event, await resolve(event, false)),
    });

  /** Moves the request to the rewritten path; `event.sourcePath` keeps the path asked for. */
  const rewriteEvent = (
    event: EventState,
    hit: { readonly path: string; readonly search: string },
  ): void => {
    event.visiblePathname ??= event.url.pathname;
    event.url = new URL(`${config.base}${hit.path}${hit.search}`, event.url.origin);
    // The target of a rewrite may be a private route: a request the client sent cannot be (see `visibilityOf`).
    event.internalAccess = true;
  };

  /**
   * The rules that run before the route is matched: the config redirects and route-rule redirects (which
   * answer), then the `beforeFiles` rewrites (which change the path). A redirect to the same place is ignored.
   */
  // The steps the early rules call back into (see `answerEarly`); a config without rules never reaches them.
  const earlyHost: Routing.EarlyHost = {
    base: config.base,
    routing,
    redirect: (event, hit) => {
      const location = hit.target.startsWith("/") ? `${config.base}${hit.target}` : hit.target;
      const checked = checkRedirectTarget(location, runtime.policyFor(event));
      if (typeof checked !== "string") return failureResponse(event, checked);
      return redirectResponse(checked, hit.status);
    },
    rewrite: rewriteEvent,
  };
  // No rule declared: nothing redirects or rewrites (see `declaresRouting`), so the routing module is not needed.
  const routeEarly = (event: EventState): Response | undefined =>
    routingModule === undefined ? undefined : routingModule.answerEarly(event, earlyHost);

  /** The `afterFiles` and `fallback` rewrites: only when no page matches the path. */
  const late: Routing.LateHost<Resolution> = {
    routing,
    stripBase,
    rewrite: rewriteEvent,
    resolveAgain: (event) => Promise.resolve(resolve(event, false)),
    matchesPage,
  };
  const rewriteLate = async (event: EventState, resolution: Resolution): Promise<Resolution> =>
    routingModule === undefined ? resolution : routingModule.answerLate(event, resolution, late);

  /** `instrumentation.onRequest`: called before routing; a failure is reported and the request goes on. */
  const notifyRequest = async (event: EventState): Promise<void> => {
    const hook = instrumentation.onRequest;
    if (hook === undefined) return;
    try {
      await hook(event.request, { requestId: event.id, routeKind: "unresolved" });
    } catch (error) {
      report(error, "instrumentation", event);
    }
  };

  /**
   * Starts the `after()` tasks of a request once its response has been sent (see `after-run.ts`, loaded when a request
   * queued a task): on the platform's `waitUntil` when it has one, otherwise when the response body ends.
   */
  const scheduleAfter = (event: EventState, response: Response): Response | Promise<Response> => {
    const tasks = takeAfterTasks(event);
    if (tasks.length === 0) return response;
    return import("./after-run").then((mod) =>
      mod.scheduleAfter(tasks, (error) => report(error, "after", event), event.platform, response),
    );
  };

  /** Every request: a span around it (the tracer of `instrumentation`), then the request itself. */
  const handle = (request: Request, platform: unknown, shell: boolean): Promise<Response> => {
    if (config.productionHostUnset && !hostNoteSent) {
      // The first request waits for the note, so the warning is out before its response. Then it runs as usual.
      hostNoteSent = true;
      return import("./production-host-note").then(({ productionHostNote }) => {
        config.warn(productionHostNote());
        return handle(request, platform, shell);
      });
    }
    if (tracer === undefined) return handleRequest(request, platform, shell);
    const attributes = {
      "http.request.method": request.method,
      "url.path": new URL(request.url).pathname,
    };
    return tracer.startActiveSpan("dusk.request", { attributes }, async (span) => {
      try {
        const response = await handleRequest(request, platform, shell, span);
        if (response.status >= 500) span.setStatus({ code: 2, message: String(response.status) });
        return response;
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: 2, message: error instanceof Error ? error.message : "error" });
        throw error;
      } finally {
        span.end();
      }
    });
  };

  /**
   * The route a framing rejection answers for, before routing ran: an API route or a server function keeps its JSON
   * error shape. Any other path has no route (`none`), so the Accept header decides, as for every other error.
   */
  const routeOfRejection = async (url: URL): Promise<RouteInfo> => {
    const appPath = stripBase(url.pathname);
    if (appPath?.startsWith(RPC_PREFIX) && capabilities.rpc !== undefined) {
      return { kind: "rpc", id: appPath.slice(RPC_PREFIX.length), params: NO_PARAMS };
    }
    const hit =
      appPath === undefined || capabilities.apiRoutes === undefined
        ? undefined
        : await capabilities.apiRoutes.match(url.pathname, "public");
    return hit === undefined
      ? { kind: "none", id: undefined, params: NO_PARAMS }
      : { kind: "api", id: hit.id, params: hit.params };
  };

  /** The state of one request; `bounded` is `request` as the body limit wraps it, and the address reads the original headers. */
  const newEvent = (
    request: Request,
    bounded: Request,
    url: URL,
    signal: AbortSignal | (() => AbortSignal),
    platform: unknown,
    bodyCap: BodyCap,
  ): EventState =>
    new EventState({
      request: bounded,
      url,
      signal,
      id: "",
      nonce: config.nonce ? randomNonce() : undefined,
      signer: config.signer,
      // Browsers accept Secure cookies from localhost over http; in development that is the default.
      secureCookies: !(config.dev && url.protocol === "http:" && isLoopback(url.hostname)),
      env: EMPTY_ENV,
      platform,
      clientAddress:
        platform === undefined && config.trustProxy === undefined
          ? undefined
          : resolveClientAddress(peerOf(platform), request.headers, config.trustProxy),
      dev: config.dev,
      base: config.base,
      trailingSlash: config.trailingSlash,
      geo: platform === undefined ? undefined : hostGeoOf(platform),
      lang: config.document.lang,
      bodyCap,
    });

  const finishResponse = (event: EventState, response: Response): Response | Promise<Response> => {
    const finalized = finalizeFast(event, response);
    return finalized instanceof Promise
      ? finalized.then((done) => scheduleAfter(event, done))
      : scheduleAfter(event, finalized);
  };

  const finishResolution = (
    event: EventState,
    resolution: Resolution,
  ): Response | Promise<Response> => {
    if (routingModule !== undefined) {
      event.noClient =
        ruleOf(event.rewritten ? (stripBase(event.url.pathname) ?? "/") : (event.sourcePath ?? "/"))
          .csr === false;
    }
    return answer(event, resolution);
  };

  const continueWork = (event: EventState, shell: boolean): Response | Promise<Response> => {
    const early = shell ? undefined : routeEarly(event);
    if (early !== undefined) return early;
    const afterResolve = (resolution: Resolution): Response | Promise<Response> =>
      !shell &&
      routingModule !== undefined &&
      resolution.kind === "page" &&
      !resolution.shell &&
      !matchesPage(event)
        ? rewriteLate(event, resolution).then((res) => finishResolution(event, res))
        : finishResolution(event, resolution);
    const resolved = resolve(event, shell);
    return resolved instanceof Promise ? resolved.then(afterResolve) : afterResolve(resolved);
  };

  const runWorkSyncOrAsync = (
    event: EventState,
    platform: unknown,
    shell: boolean,
  ): Response | Promise<Response> => {
    event.env = envFor(platform);
    event.sourcePath = stripBase(event.url.pathname);
    if (instrumentation.onRequest !== undefined || capabilities.draftMode !== undefined) {
      return (async (): Promise<Response> => {
        if (instrumentation.onRequest !== undefined) await notifyRequest(event);
        if (capabilities.draftMode !== undefined) {
          event.draft = await capabilities.draftMode.enabledFor(event.request, platform);
        }
        return continueWork(event, shell);
      })();
    }
    return continueWork(event, shell);
  };

  const handleRequest = (
    request: Request,
    platform: unknown,
    shell: boolean,
    span?: SpanLike,
  ): Promise<Response> => {
    if (observing !== undefined || (declaresRouting && routingModule === undefined)) {
      return (async (): Promise<Response> => {
        if (observing !== undefined) await observing;
        if (declaresRouting && routingModule === undefined)
          routingModule = await import("./routing");
        return handleRequest(request, platform, shell, span);
      })();
    }
    // A fragment is never sent by a browser; a caller that builds a Request with one must not
    // change routing or the event's hash, so the server URL carries none (G-C4).
    const url = new URL(request.url);
    if (url.hash.length > 0) url.hash = "";

    // Guards that need nothing but the request line and headers.
    let rejected: HttpError | undefined;
    if (request.url.length > config.limits.maxUrlLength)
      rejected = new HttpError(414, "URI Too Long");
    else if (!ALLOWED_METHODS.has(request.method)) {
      // A token Dusk does not know (TRACE, PURGE) is not implemented: 501. A known method a route lacks is a 405.
      rejected = new HttpError(501, "Not Implemented", { headers: { allow: ALLOW_HEADER } });
    } else if (
      config.hostAllowed !== undefined &&
      url.pathname !== config.healthPath &&
      !config.hostAllowed(url.host)
    ) {
      rejected = new HttpError(400, "Bad Request");
    } else {
      // The ceiling of a route's own limit: the route is not known yet, so a declared length up to it is allowed here
      // and `answer` refuses it against the route's limit.
      const framing = checkFraming(request.headers, config.limits.maxRouteBodyBytes);
      if (framing !== undefined) rejected = new HttpError(framing.status, framing.message);
    }

    // One lazy controller per request follows the connection (`request.signal`) and the request timeout.
    // Requests that never read `event.signal` and carry no body skip creating an AbortController and cloning `Request`.
    // The `{ once: true }` listener stays attached after the headers are sent so streamed pages and SSE still observe
    // mid-stream client disconnects.
    let requestController: AbortController | undefined;
    let timeoutReason: RequestTimeoutError | undefined;
    const ensureSignal = (): AbortSignal => {
      if (requestController === undefined) {
        requestController = new AbortController();
        if (timeoutReason !== undefined) requestController.abort(timeoutReason);
        else if (request.signal.aborted) requestController.abort(request.signal.reason);
        else {
          const controller = requestController;
          request.signal.addEventListener("abort", () => controller.abort(request.signal.reason), {
            once: true,
          });
        }
      }
      return requestController.signal;
    };

    // Bounded by the app's limit; `answer` raises it to the route's own limit before the body is read.
    const bodyCap: BodyCap = {
      limit: config.limits.maxBodyBytes,
      form: config.limits.form,
      dev: config.dev,
    };
    const needsBound = rejected === undefined && (request.body !== null || (__DEV__ && config.dev));
    const bounded = needsBound ? boundRequest(request, bodyCap, ensureSignal()) : request;
    const event = newEvent(
      request,
      bounded,
      url,
      requestController === undefined ? ensureSignal : requestController.signal,
      platform,
      bodyCap,
    );

    observer?.begin(event, span);
    // Revalidation (revalidatePath, revalidateTag) called in this request reaches the cache of this handler.
    capabilities.isr?.adopt(event);
    capabilities.dataCache?.adopt(event);
    // Middleware sees route failures as responses (see `runMiddleware`).
    setDirectFailureMapper(event, failureResponse);
    if (rejected !== undefined) {
      return routeOfRejection(url).then((route) => {
        event.route = route;
        return finalizeFast(event, failureResponse(event, rejected));
      });
    }
    if (request.signal.aborted) {
      return Promise.resolve(
        finalizeFast(event, markOwnedResponse(new Response(null, { status: 499 }), event)),
      );
    }

    let work: Response | Promise<Response>;
    try {
      work = runWithEvent(
        event,
        () => runWorkSyncOrAsync(event, platform, shell),
        config.asyncContext,
      );
    } catch (error) {
      return Promise.resolve(finishResponse(event, failureResponse(event, error)));
    }
    // Synchronous completion fast path: avoids `setTimeout`, `clearTimeout`, `Promise.race` and extra microtasks.
    if (!(work instanceof Promise)) {
      return Promise.resolve(finishResponse(event, work));
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new RequestTimeoutError(config.limits.requestTimeoutMs);
        timeoutReason = error;
        requestController?.abort(error);
        reject(error);
      }, config.limits.requestTimeoutMs);
    });
    return Promise.race([work, timedOut]).then(
      (response) => {
        clearTimeout(timer);
        return finishResponse(event, response);
      },
      (error: unknown) => {
        clearTimeout(timer);
        // The race already answered: a late response is released, and a later failure of the abandoned work is reported.
        void work
          .then((late) => late.body?.cancel())
          .catch((late: unknown) => {
            if (late !== error) report(late, "request", event);
          });
        return finishResponse(event, failureResponse(event, error));
      },
    );
  };

  /**
   * The static-file gate (`runMiddlewareForStaticFiles`), loaded lazily on first use (see `static-gate.ts`).
   */
  const gateAsset = async (request: Request, platform: unknown): Promise<AssetDecision> =>
    (await import("./static-gate")).runStaticGate(
      { config, newEvent, stripBase, failureResponse, finalize, envFor, rewriteTo },
      request,
      platform,
    );

  registerInstrumentation(instrumentation, (error) => report(error, "instrumentation", undefined));
  const fetchHandler: DuskHandler["fetch"] = (request, platform) =>
    handle(request, platform, false);
  const streams = capabilities.streams;
  return {
    get env() {
      return parsedEnv;
    },
    // An empty list is no host check, which the type reports as `undefined` (see DuskHandler).
    allowedHosts:
      options.security?.allowedHosts?.length === 0 ? undefined : options.security?.allowedHosts,
    fetch: fetchHandler,
    // The shell needs the pages feature; without it the promise rejects with the factory to add.
    renderShell: (request = new Request("http://localhost/")) =>
      capabilities.pages === undefined
        ? Promise.reject(missingFeature("pages", "renderShell()"))
        : handle(request, undefined, true),
    // Only a handler with the streams feature takes WebSocket upgrades (a transport checks for the member).
    ...(streams === undefined
      ? {}
      : {
          webSocketLimits: streams.limits,
          upgrade: (request: Request, platform?: unknown) => streams.upgrade(request, platform),
        }),
    // Only a handler that runs its middleware for files is asked about them (see `runMiddlewareForStaticFiles`).
    ...(options.runMiddlewareForStaticFiles === true ? { gateAsset } : {}),
  };
}
