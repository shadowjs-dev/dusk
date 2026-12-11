import type { RequestEvent } from "./types";

/** Turns a thrown value into the response a client gets. */
type FailureMapper = (thrown: unknown) => Response;

/** Private slot carrying the handler's shared failure mapper without importing `event.ts`. */
const FAILURE_MAPPER: unique symbol = /* @__PURE__ */ Symbol("dusk.failureMapper");

/** Event-bound mapper stored directly on an event via {@link setDirectFailureMapper}. @internal */
export type DirectFailureMapper<E extends RequestEvent = RequestEvent> = (
  event: E,
  thrown: unknown,
) => Response;

interface FailureCarrier {
  [FAILURE_MAPPER]?: DirectFailureMapper | undefined;
}

/**
 * Installs a shared, event-bound failure mapper directly on `event` without allocating a
 * per-request closure or `WeakMap` entry.
 *
 * @internal
 */
export function setDirectFailureMapper<E extends RequestEvent>(
  event: E,
  map: DirectFailureMapper<E>,
): void {
  (event as FailureCarrier)[FAILURE_MAPPER] = map as DirectFailureMapper;
}

/**
 * Fallback mapper registry for hand-built non-`EventState` test events; `EventState` stores the
 * handler's mapper directly to avoid a per-request closure and WeakMap insertion.
 */
const mappers = /* @__PURE__ */ new WeakMap<object, FailureMapper>();

/**
 * Registers how failures of one request are turned into responses (redirect, JSON or HTML error,
 * RPC envelope). Called once per request by the handler.
 *
 * @param event The request event.
 * @param map The mapper.
 * @internal
 */
export function bindFailureMapper(event: RequestEvent, map: FailureMapper): void {
  mappers.set(event, map);
}

/**
 * The response for something thrown inside the middleware chain, or `undefined` when the event has
 * no mapper (an event built by hand in a unit test); the caller then rethrows.
 *
 * @param event The request event.
 * @param thrown Whatever was thrown.
 * @returns The response, or `undefined`.
 * @internal
 */
export function failureResponseFor(event: RequestEvent, thrown: unknown): Response | undefined {
  const direct = (event as FailureCarrier)[FAILURE_MAPPER];
  if (direct !== undefined) return direct(event, thrown);
  const map = mappers.get(event);
  return map === undefined ? undefined : map(thrown);
}
