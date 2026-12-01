// Worker entry point. Two triggers:
//   fetch   git smart HTTP (matched first) and the JSON API
//   queue   push events recorded into the catalog
// plus the RepoTokenCache Durable Object class, exported for the runtime.

import { buildRouter } from "./api/routes";
import { Catalog } from "./catalog/catalog";
import { StrataClient } from "./catalog/stratadb";
import { consumePushEvents } from "./events/consumer";
import { HttpError } from "./errors";
import { handleGit, matchGitRoute } from "./git/proxy";
import { errorResponse, requestIdFrom } from "./http";
import { requestLogger } from "./log";

export { RepoTokenCache } from "./artifacts/token-cache";

const router = buildRouter();

function catalogFor(env: Env): Catalog {
  return new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const requestId = requestIdFrom(request);
    const logger = requestLogger(requestId);
    const started = Date.now();
    const url = new URL(request.url);
    const catalog = catalogFor(env);
    let response: Response;
    let route = "none";
    try {
      const git = matchGitRoute(url.pathname);
      if (git !== null) {
        route = `git:${git.endpoint}`;
        response = await handleGit(request, git, { env, ctx, catalog, logger });
      } else {
        const match = router.match(request.method, url.pathname);
        if (match === null) throw new HttpError("not_found", "no such route");
        if (match === "method_mismatch")
          throw new HttpError(
            "bad_request",
            `method ${request.method} not allowed here`,
          );
        route = `api:${request.method} ${url.pathname.split("/").slice(1, 3).join("/")}`;
        response = await match.handler({
          request,
          env,
          ctx,
          catalog,
          logger,
          params: match.params,
          url,
        });
      }
    } catch (error) {
      response = errorResponse(error, logger);
    }
    // The access line: route, status and duration, never the path itself.
    logger.info("request", {
      route,
      method: request.method,
      status: response.status,
      durationMs: Date.now() - started,
    });
    if (!response.headers.has("x-request-id")) {
      response = new Response(response.body, response);
      response.headers.set("x-request-id", requestId);
    }
    return response;
  },

  async queue(batch, env, _ctx): Promise<void> {
    await consumePushEvents(batch, catalogFor(env));
  },
} satisfies ExportedHandler<Env, unknown>;
