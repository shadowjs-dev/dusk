import { HttpError } from "../internal/http-error";
import { markOwnedResponse } from "../internal/owned-response";
import type { EventState } from "./event";
import { guardList, runGuards } from "./guard";
import { json, readJson, readJsonLimited, text } from "./json";
import { BodyTooLargeError } from "./limits";
import { runMiddleware } from "./middleware-chain";
import { type InferOutput, isStandardSchema, type StandardSchemaV1 } from "./standard-schema";
import type {
  ApiHandler,
  ApiModule,
  ApiResult,
  Guard,
  HttpMethod,
  Middleware,
  RequestEvent,
} from "./types";
import { validate } from "./validate";

const METHODS: readonly HttpMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const METHOD_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(METHODS);
/** The handler keys of a module: the methods, and `ALL` (every method the module does not export by name). */
const HANDLER_KEYS: readonly string[] = [...METHODS, "ALL"];
const MODULE_KEYS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  ...HANDLER_KEYS,
  "csrf",
  "middleware",
]);

function resolveHandler(module: ApiModule, method: string): ApiHandler | undefined {
  if (!METHOD_SET.has(method)) return undefined;
  return module[method as HttpMethod] ?? module.ALL ?? (method === "HEAD" ? module.GET : undefined);
}

/**
 * Defines an API route module. It is an identity function with validation: it checks that every
 * key is an HTTP method (or `csrf` / `middleware`) and that handlers are functions, so a typo such
 * as `Get` fails at startup instead of answering 405 in production.
 *
 * @param module The methods of the route.
 * @returns The same module, frozen.
 * @throws TypeError for an unknown key or a non-function handler.
 * @example
 * export default apiRoute({
 *   GET: (event) => json({ id: event.params.id }),
 *   POST: (event) => json({ created: true }, { status: 201 }),
 * });
 * @since 1.0.0
 */
export function apiRoute<const M extends ApiModule>(module: M): Readonly<M> {
  for (const [key, value] of Object.entries(module)) {
    if (!MODULE_KEYS.has(key)) {
      throw new TypeError(
        `apiRoute: "${key}" is not an HTTP method. Use ${HANDLER_KEYS.join(", ")}.`,
      );
    }
    if (HANDLER_KEYS.includes(key) && typeof value !== "function") {
      throw new TypeError(`apiRoute: ${key} must be a function.`);
    }
  }
  return Object.freeze({ ...module });
}

/** What a validated API handler receives. @since 1.0.0 */
export interface ApiContext<Body, Query> {
  readonly event: RequestEvent;
  /** The parsed and validated JSON body (`undefined` when no `body` schema is given). */
  readonly body: Body;
  /** The validated query (`undefined` when no `query` schema is given). */
  readonly query: Query;
}

/** Options of {@link apiHandler}. @since 1.0.0 */
export interface ApiHandlerOptions<
  B extends StandardSchemaV1 | undefined,
  Q extends StandardSchemaV1 | undefined,
> {
  /** Schema of the JSON body. A missing or malformed body gives 400/415. */
  readonly body?: B;
  /** Schema of the query string (an object of strings; repeated keys become arrays). */
  readonly query?: Q;
  /** Middleware that wraps this handler only. */
  readonly middleware?: readonly Middleware[];
  /**
   * Guards that run before the body and the query are read or validated (see `serverFn`'s `guard`): a refused
   * request gets its status and the handler does not run.
   */
  readonly guard?: Guard | readonly Guard[];
  /**
   * Largest JSON body this handler reads, in bytes; larger gives 413 and the read stops at the bound. Default: the
   * app's `limits.maxBodyBytes`. Set it on a handler whose body is small when the app allows large bodies elsewhere
   * (uploads), so the handler does not buffer up to that limit.
   */
  readonly maxBodyBytes?: number;
  /**
   * The message of the 413 answer when the handler's body is larger than its limit (`maxBodyBytes`, or the app's), whether
   * the schema read it or the handler read it with `readJsonLimited` / `readFormLimited`. The answer is a 413 with the
   * API error shape, so the app needs no mapping of its own. Default: `Payload Too Large`.
   */
  readonly bodyTooLargeMessage?: string;
}

/**
 * Builds an API handler with validated input and a typed context.
 *
 * @param options Schemas and middleware.
 * @param handler Receives `{ event, body, query }`, all validated.
 * @returns An {@link ApiHandler} to use as `GET`, `POST`, ...
 * @throws ValidationError (status 400) from the handler call when input fails its schema.
 * @example
 * export const POST = apiHandler({ body: z.object({ title: z.string() }) }, ({ body }) => json(body, { status: 201 }));
 * @since 1.0.0
 */
export function apiHandler<
  B extends StandardSchemaV1 | undefined = undefined,
  Q extends StandardSchemaV1 | undefined = undefined,
>(
  options: ApiHandlerOptions<B, Q>,
  handler: (
    context: ApiContext<
      B extends StandardSchemaV1 ? InferOutput<B> : undefined,
      Q extends StandardSchemaV1 ? InferOutput<Q> : undefined
    >,
  ) => ApiResult | Promise<ApiResult>,
): ApiHandler {
  if (options.body !== undefined && !isStandardSchema(options.body)) {
    throw new TypeError("apiHandler: `body` must be a Standard Schema.");
  }
  if (options.query !== undefined && !isStandardSchema(options.query)) {
    throw new TypeError("apiHandler: `query` must be a Standard Schema.");
  }
  if (
    options.maxBodyBytes !== undefined &&
    !(Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes >= 0)
  ) {
    throw new TypeError("apiHandler: `maxBodyBytes` must be a finite number of at least 0.");
  }
  if (
    options.bodyTooLargeMessage !== undefined &&
    (typeof options.bodyTooLargeMessage !== "string" || options.bodyTooLargeMessage.trim() === "")
  ) {
    throw new TypeError("apiHandler: `bodyTooLargeMessage` must be a non-empty string.");
  }
  const tooLargeMessage = options.bodyTooLargeMessage;
  const guards = guardList(options.guard, "apiHandler({ guard })");
  const run = async (event: RequestEvent): Promise<ApiResult> => {
    if (guards.length > 0) await runGuards(guards, event);
    const body =
      options.body === undefined
        ? undefined
        : await validate(
            options.body,
            options.maxBodyBytes === undefined
              ? await readJson(event.request)
              : await readJsonLimited(event.request, options.maxBodyBytes),
          );
    const query =
      options.query === undefined
        ? undefined
        : await validate(options.query, queryObject(event.url));
    // The conditional types above resolve to the schema output or `undefined`, exactly what was computed.
    return handler({ event, body, query } as Parameters<typeof handler>[0]);
  };
  const inner: ApiHandler = async (event) => {
    try {
      return await run(event);
    } catch (error) {
      // A body over the limit, read by the schema or by the handler: the configured 413 (the default is the framework's).
      if (tooLargeMessage !== undefined && error instanceof BodyTooLargeError) {
        throw new HttpError(413, tooLargeMessage, { cause: error });
      }
      throw error;
    }
  };
  const middleware = options.middleware ?? [];
  const answer: ApiHandler =
    middleware.length === 0
      ? inner
      : async (event) => {
          const response = await runMiddleware(middleware, event, async () =>
            toResponse(await inner(event)),
          );
          return response;
        };
  if (options.maxBodyBytes !== undefined) bodyLimits.set(answer, options.maxBodyBytes);
  return answer;
}

/** The `maxBodyBytes` each `apiHandler` was built with, keyed by the handler. @internal */
const bodyLimits = new WeakMap<ApiHandler, number>();

/**
 * The body limit a route declares for a method: the `maxBodyBytes` of the handler that would answer it (its own, `ALL`,
 * or `GET` for `HEAD`), or `undefined` when that handler does not declare one. Used by the handler before the route runs.
 *
 * @internal
 */
export function bodyLimitOf(module: ApiModule, method: string): number | undefined {
  const handler = resolveHandler(module, method);
  return handler === undefined ? undefined : bodyLimits.get(handler);
}

function queryObject(url: URL): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const existing = result[key];
    if (existing === undefined) result[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else result[key] = [existing, value];
  }
  return result;
}

/** Turns a handler result into a response. @internal */
export function toResponse(result: ApiResult, owner?: RequestEvent): Response {
  if (result instanceof Response) return result;
  if (result === undefined || result === null) {
    return markOwnedResponse(new Response(null, { status: 204 }), owner);
  }
  if (typeof result === "string") return markOwnedResponse(text(result), owner);
  // A stream is sent chunk by chunk, not serialized as JSON (use a Response to set its status or headers).
  if (result instanceof ReadableStream) return markOwnedResponse(new Response(result), owner);
  return markOwnedResponse(json(result), owner);
}

/**
 * True when an API module answers the method: its own handler, `HEAD` through `GET`, or `OPTIONS` (always). The
 * handler's precedence rule uses it to tell two routes of one path apart by the method.
 *
 * @internal
 */
export function answersMethod(module: ApiModule, method: string): boolean {
  return method === "OPTIONS" || typeof resolveHandler(module, method) === "function";
}

/**
 * The methods a module answers, with the implied `HEAD` and `OPTIONS`. A module with `ALL` answers every method (the
 * explicit exports win over it, but the set is the same).
 *
 * @internal
 */
export function allowedMethods(module: ApiModule): HttpMethod[] {
  if (typeof module.ALL === "function") return [...METHODS];
  const allowed = new Set<HttpMethod>();
  for (const method of METHODS) {
    if (typeof module[method] === "function") allowed.add(method);
  }
  if (allowed.has("GET")) allowed.add("HEAD");
  allowed.add("OPTIONS");
  return METHODS.filter((method) => allowed.has(method));
}

/**
 * The `Allow` value of a set of methods: the canonical order, each once.
 *
 * @example allowOf(["OPTIONS", "GET", "HEAD"]); // "GET, HEAD, OPTIONS"
 * @internal
 */
export function allowOf(methods: readonly string[]): string {
  return METHODS.filter((method) => methods.includes(method)).join(", ");
}

/**
 * Dispatches a request to an API module: the method's handler, then `ALL` (when the module has it), `HEAD` answered by
 * `GET` without a body, `OPTIONS` answered with `Allow` when not handled, anything else 405 with `Allow`. The `Allow`
 * list is the module's methods plus `extra` (the methods of the other routes on the same path).
 *
 * @param event The request event.
 * @param module The route module.
 * @param extra Methods of the other candidates on the path, added to `Allow`.
 * @returns The response.
 * @internal
 */
export function dispatchApi(
  event: EventState,
  module: ApiModule,
  extra: readonly string[] = [],
): Response | Promise<Response> {
  const method = event.method;
  const handler = resolveHandler(module, method);
  if (handler === undefined) {
    const allow = allowOf([...allowedMethods(module), ...extra]);
    if (method === "OPTIONS") {
      return markOwnedResponse(new Response(null, { status: 204, headers: { allow } }), event);
    }
    throw new HttpError(405, "Method Not Allowed", { headers: { allow } });
  }
  const finish = (response: Response): Response | Promise<Response> => {
    if (method !== "HEAD") return response;
    const canceled = response.body?.cancel();
    const head = markOwnedResponse(
      new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
      event,
    );
    return canceled === undefined ? head : canceled.then(() => head);
  };
  const middlewares = module.middleware;
  if (middlewares === undefined || middlewares.length === 0) {
    const raw = handler(event);
    return raw instanceof Promise
      ? raw.then((result) => finish(toResponse(result, event)))
      : finish(toResponse(raw, event));
  }
  return runMiddleware(middlewares, event, async () =>
    toResponse(await handler(event), event),
  ).then(finish);
}
