import { runMiddleware } from "./middleware-chain";
import { folderChain } from "./route-middleware";
import type { RequestEvent, RouteMiddlewareManifest } from "./types";

/**
 * Runs the `_middleware` folders above an API route (outermost first) around the route. The handler loads this module
 * only when the app has a `_middleware` file, so an app without one does not carry the folder chain for its API routes.
 *
 * @param config The handler's configuration: the middleware manifest, if any, and whether it runs in dev (where modules
 *   are loaded for every request).
 * @param id The API route id.
 * @param event The request event.
 * @param final Runs the route, with the route module's own middleware.
 * @returns What the chain answered.
 * @internal
 */
export async function runApiMiddleware(
  config: {
    readonly dev: boolean;
    readonly manifest: { readonly middleware?: RouteMiddlewareManifest };
  },
  id: string,
  event: RequestEvent,
  final: () => Response | Promise<Response>,
): Promise<Response> {
  const manifest = config.manifest.middleware;
  const chain =
    manifest === undefined ? [] : await folderChain(manifest, manifest.apis[id] ?? [], config.dev);
  return runMiddleware(chain, event, final);
}
