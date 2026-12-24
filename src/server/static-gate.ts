import { HttpError } from "../internal/http-error";
import type { ResolvedConfig } from "./config";
import { runWithEvent } from "./context";
import { RequestTimeoutError } from "./errors";
import type { EventState } from "./event";
import { setDirectFailureMapper } from "./failure";
import type { BodyCap } from "./limits";
import { runMiddleware } from "./middleware-chain";
import type { RewriteInstruction } from "./rewrite";
import { rewriteOf } from "./rewrite";
import type { AssetDecision } from "./types";
import { mergeVary } from "./vary";

/** The marker the middleware's `next()` answers with in the static-file gate: the request is not answered by the app. */
const GATE_PASS = "x-dusk-asset-pass";

/** The headers a file answer keeps for itself: the framing and validators the static server computes. */
const FILE_OWNED: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "content-length",
  "content-type",
  "content-encoding",
  "content-range",
  "transfer-encoding",
  "accept-ranges",
  "etag",
  "last-modified",
  "connection",
  "keep-alive",
]);

const NO_PARAMS: Readonly<Record<string, string>> = /* @__PURE__ */ Object.freeze({});

/** Host callbacks from `createHandler` needed by the static-file middleware gate. @internal */
export interface StaticGateHost {
  readonly config: ResolvedConfig;
  newEvent(
    request: Request,
    bounded: Request,
    url: URL,
    signal: AbortSignal,
    platform: unknown,
    bodyCap: BodyCap,
  ): EventState;
  stripBase(pathname: string): string | undefined;
  failureResponse(event: EventState, thrown: unknown): Response;
  finalize(event: EventState, response: Response): Promise<Response>;
  envFor(platform: unknown): Readonly<Record<string, unknown>>;
  rewriteTo(event: EventState, moved: RewriteInstruction): Promise<Response>;
}

/** The headers of a file the middleware let through: its own headers and cookies, without the framing the file owns. */
function fileHeaders(event: EventState, outcome: Response): Headers {
  const headers = new Headers();
  for (const [name, value] of outcome.headers) {
    if (name === GATE_PASS || name === "set-cookie" || FILE_OWNED.has(name)) continue;
    headers.set(name, value);
  }
  for (const [name, value] of event.responseHeaders) {
    if (name === "set-cookie" || FILE_OWNED.has(name)) continue;
    if (name === "vary") mergeVary(headers, value);
    else headers.set(name, value);
  }
  for (const cookie of outcome.headers.getSetCookie()) headers.append("set-cookie", cookie);
  for (const cookie of event.responseHeaders.getSetCookie()) headers.append("set-cookie", cookie);
  for (const cookie of event.cookies.serialized()) headers.append("set-cookie", cookie);
  return headers;
}

/**
 * The static-file gate (`runMiddlewareForStaticFiles`): runs global middleware for a request naming
 * a static file. Loaded lazily on first use so handlers without `runMiddlewareForStaticFiles` never
 * ship this code in their initial chunk.
 *
 * @internal
 */
export async function runStaticGate(
  host: StaticGateHost,
  request: Request,
  platform: unknown,
): Promise<AssetDecision> {
  const { config } = host;
  const url = new URL(request.url);
  if (url.hash.length > 0) url.hash = "";
  const event = host.newEvent(request, request, url, request.signal, platform, {
    limit: config.limits.maxBodyBytes,
    form: config.limits.form,
    dev: config.dev,
  });
  event.route = { kind: "none", id: undefined, params: NO_PARAMS };
  event.sourcePath = host.stripBase(url.pathname);
  setDirectFailureMapper(event, host.failureResponse);
  const answer = async (response: Response): Promise<AssetDecision> => ({
    kind: "answer",
    response: await host.finalize(event, response),
  });
  if (
    request.url.length > config.limits.maxUrlLength ||
    (config.hostAllowed !== undefined && !config.hostAllowed(url.host))
  ) {
    return answer(host.failureResponse(event, new HttpError(400, "Bad Request")));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new RequestTimeoutError(config.limits.requestTimeoutMs));
    }, config.limits.requestTimeoutMs);
  });
  try {
    return await Promise.race([
      runWithEvent(
        event,
        async (): Promise<AssetDecision> => {
          event.env = host.envFor(platform);
          const passed = new Response(null, { status: 204, headers: { [GATE_PASS]: "1" } });
          const outcome = await runMiddleware(config.middleware, event, async () => passed);
          if (outcome.headers.get(GATE_PASS) === null) {
            const moved = rewriteOf(outcome);
            return answer(moved === undefined ? outcome : await host.rewriteTo(event, moved));
          }
          return { kind: "serve", headers: fileHeaders(event, outcome) };
        },
        config.asyncContext,
      ),
      timedOut,
    ]);
  } catch (error) {
    return answer(host.failureResponse(event, error));
  } finally {
    clearTimeout(timer);
  }
}
