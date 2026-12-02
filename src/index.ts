// Worker entry point. Two triggers:
//   fetch   git smart HTTP (matched first) and the JSON API
//   queue   push events recorded into the catalog
// plus the RepoObject Durable Object class, exported for the runtime.

import { buildRouter } from "./api/routes";
import { Catalog } from "./catalog/catalog";
import { StrataClient } from "./catalog/stratadb";
import { consumePushEvents } from "./events/consumer";
import { HttpError } from "./errors";
import { startRunsForPushes } from "./ci/trigger";
import { handleGit, matchGitRoute } from "./git/proxy";
import { errorResponse, requestIdFrom, withHeader } from "./http";
import { requestLogger } from "./log";

export { RepoObject } from "./artifacts/repo-object";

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
        route = `api:${match.pattern}`;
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
    // The access line: the route pattern, status and duration; never the
    // concrete path, which names repositories and files.
    logger.info("request", {
      route,
      method: request.method,
      status: response.status,
      durationMs: Date.now() - started,
    });
    return response.headers.has("x-request-id")
      ? response
      : withHeader(response, "x-request-id", requestId);
  },

  async queue(batch, env, _ctx): Promise<void> {
    const catalog = catalogFor(env);
    const logger = requestLogger(crypto.randomUUID());
    await consumePushEvents(batch, catalog, (events) =>
      startRunsForPushes(env, catalog, logger, events),
    );
  },
} satisfies ExportedHandler<Env, unknown>;
