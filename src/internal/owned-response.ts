/**
 * Lightweight ownership tagging for responses created during a request. Kept in a zero-dependency
 * leaf module so standalone `json()`, `text()`, and `html()` helpers never pull in
 * `AsyncLocalStorage` or `request-context`.
 */

const RESPONSE_OWNER: unique symbol = /* @__PURE__ */ Symbol("dusk.responseOwner");

interface OwnedResponse extends Response {
  [RESPONSE_OWNER]?: object | undefined;
}

let readCurrentOwner: (() => object | undefined) | undefined;

/**
 * Installs the reader that returns the current request event from `AsyncLocalStorage`. Called
 * lazily on the first `runWithEvent` so importing `owned-response` has no side effects.
 *
 * @internal
 */
export function setOwnerReader(reader: () => object | undefined): void {
  readCurrentOwner = reader;
}

/**
 * Tags a freshly created `Response` with the request event that created it so `finalize` can add
 * framework headers in place without cloning `Headers` and `Response`. Outside a request, no tag
 * is attached so shared responses are never mutated.
 *
 * @internal
 */
export function markOwnedResponse(
  response: Response,
  owner: object | undefined = readCurrentOwner?.(),
): Response {
  if (owner !== undefined) (response as OwnedResponse)[RESPONSE_OWNER] = owner;
  return response;
}

/**
 * Claims in-place header ownership of `response` for `event` at most once.
 *
 * @internal
 */
export function claimOwnedResponse(response: Response, event: object): boolean {
  const owned = response as OwnedResponse;
  if (owned[RESPONSE_OWNER] !== event) return false;
  owned[RESPONSE_OWNER] = undefined;
  return true;
}
