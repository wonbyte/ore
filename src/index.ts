// Worker entry point. Its triggers:
//   fetch     git smart HTTP and Git LFS (matched first), the web UI's
//             pages and the JSON API
//   queue     push events recorded into the catalog
//   scheduled every minute: pull requests waiting to auto-merge, CI
//             schedules and queues, pull mirrors
//   connect   raw TCP for the SSH gateway, off unless configured
// plus the RepoObject and SshGateway Durable Object classes, exported for
// the runtime.

import { autoMergeAfterEvents, sweepAutoMerges } from "./api/automerge";
import { runPullMirrors } from "./ci/pullmirror";
import { sweepCiQueues } from "./ci/queue";
import { runCiSchedules } from "./ci/schedule";
import { runGithubImports } from "./imports/github";
import {
  recordDependencyScans,
  rescanDependencies,
} from "./security/dependencies";
import { buildFormRouter, buildRouter } from "./api/routes";
import { Catalog } from "./catalog/catalog";
import { refreshHandles } from "./catalog/handles";
import { StrataClient, type StrataCaller } from "./catalog/stratadb";
import { consumePushEvents } from "./events/consumer";
import { deliverEvents } from "./events/hooks";
import { recordTimelines } from "./events/timeline";
import { recordWork } from "./events/work";
import { recordSearch } from "./events/search";
import { recordContributions } from "./stats/contributions";
import {
  checkRateLimit,
  countRefusedToken,
  rateLimitedPage,
  wantsPage,
  type RateCheck,
} from "./ratelimit";
import {
  isCodeIndexMessage,
  recordCodeIndex,
  requestCodeIndex,
  runCodeIndex,
} from "./events/codeindex";
import { HttpError, isHttpError } from "./errors";
import { startRunsForPushes } from "./ci/trigger";
import { snapshotsAfterPushes } from "./backup/git";
import { errorMessage } from "./artifacts/errors";
import {
  isMaintenanceMinute,
  maintenanceDue,
  runBackupMaintenance,
} from "./backup/drill";
import { isPushEvent } from "./events/push";
import { handleLfs, matchLfsRoute } from "./git/lfs";
import { handleGit, matchGitRoute } from "./git/proxy";
import { errorResponse, requestIdFrom, withHeader } from "./http";
import { requestLogger, type RequestLogger } from "./log";
import { isPagePath, pageHeaders, renderPage } from "./ui/render";
import { isVersionedAsset, serveVersionedAsset } from "./ui/assets";
import { handleConnect } from "./ssh/container";
import { siteOwner } from "./sites/host";
import { serveSite } from "./sites/serve";
import { handleOci, matchOciRoute } from "./oci/registry";
import { handleMcp, MCP_PATH } from "./mcp/endpoint";
import { mailerFor } from "./mail";
import type { MailSetup } from "./events/notify";

export { RepoObject } from "./artifacts/repo-object";
export { SshGateway } from "./ssh/container";
export { CiCallback } from "./ci/callback";

const router = buildRouter();
const formRouter = buildFormRouter();

function catalogFor(env: Env, caller: StrataCaller): Catalog {
  return new Catalog(
    new StrataClient(env.STRATADB, env.STRATADB_TOKEN, undefined, { caller }),
  );
}

interface Services {
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
}

// Answers a request from the API route table. Returns the matched
// pattern for the access line.
async function dispatch(
  request: Request,
  url: URL,
  services: Services,
): Promise<{ route: string; response: Response }> {
  let match = router.match(request.method, url.pathname);
  // A form post's path may also be a page the API router serves by GET
  // (as /settings/recovery-codes is), so a method mismatch tries it too.
  if (
    (match === null || match === "method_mismatch") &&
    request.method === "POST"
  ) {
    const form = formRouter.match(request.method, url.pathname);
    if (form !== null && form !== "method_mismatch") match = form;
  }
  if (match === null)
    throw new HttpError(
      "not_found",
      "no such route",
      {},
      undefined,
      "no_such_route",
    );
  if (match === "method_mismatch")
    throw new HttpError(
      "bad_request",
      `method ${request.method} not allowed here`,
      {},
      undefined,
      "method_not_allowed",
    );
  const response = await match.handler({
    request,
    ...services,
    params: match.params,
    url,
    route: match.pattern,
  });
  return { route: `api:${match.pattern}`, response };
}

// The API as a page render reaches it: a GET in this Worker, with the
// page request's cookie and nothing else, so a render sees exactly what
// the viewer's browser would.
function inProcessApi(page: Request, url: URL, services: Services) {
  const cookie = page.headers.get("cookie");
  return async (path: string): Promise<Response> => {
    const apiUrl = new URL(path, url.origin);
    const request = new Request(apiUrl, {
      headers: cookie === null ? {} : { cookie },
    });
    try {
      return (await dispatch(request, apiUrl, services)).response;
    } catch (error) {
      return errorResponse(error, services.logger);
    }
  };
}

// The API as an MCP tool reaches it (src/mcp/api.ts): the request the
// tool built, through the same router and handlers as any API request.
function mcpApi(services: Services) {
  return async (request: Request): Promise<Response> => {
    try {
      return (await dispatch(request, new URL(request.url), services)).response;
    } catch (error) {
      return errorResponse(error, services.logger);
    }
  };
}

// Email for notifications, when sending is set up (src/mail.ts).
function mailSetup(env: Env): MailSetup | null {
  const mailer = mailerFor(env);
  return mailer === null ? null : { mailer, base: env.PUBLIC_URL };
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const requestId = requestIdFrom(request);
    const logger = requestLogger(requestId);
    const started = Date.now();
    const url = new URL(request.url);
    const catalog = catalogFor(env, "web");
    await refreshHandles(() => catalog.loadHandles());
    let response: Response;
    let route = "none";
    let limited: RateCheck | null = null;
    let refusedForRate = false;
    try {
      try {
        limited = await checkRateLimit(
          request,
          url,
          env,
          siteOwner(url, env) !== null,
        );
      } catch (error) {
        refusedForRate = true;
        throw error;
      }
      // A static site's host answers with its files and nothing else
      // (src/sites/serve.ts): none of ore's routes answer there.
      const site = siteOwner(url, env);
      // The container registry's /v2/ (src/oci/registry.ts).
      const oci = site === null ? matchOciRoute(url.pathname) : null;
      const git =
        site === null && oci === null ? matchGitRoute(url.pathname) : null;
      const lfs =
        site === null && oci === null && git === null
          ? matchLfsRoute(url.pathname)
          : null;
      if (site === null && isVersionedAsset(url.pathname)) {
        // The UI's bundle and stylesheet under their version (src/ui/assets.ts).
        route = "asset";
        response = await serveVersionedAsset(request, url, env.ASSETS);
      } else if (site !== null) {
        route = "site";
        response = await serveSite(request, url, site.owner, {
          env,
          ctx,
          catalog,
          logger,
        });
      } else if (oci !== null) {
        route = `oci:${oci.endpoint}`;
        response = await handleOci(request, oci, { env, ctx, catalog, logger });
      } else if (lfs !== null) {
        route = `lfs:${lfs.endpoint}`;
        response = await handleLfs(request, lfs, { env, ctx, catalog, logger });
      } else if (git !== null) {
        route = `git:${git.endpoint}`;
        response = await handleGit(request, git, { env, ctx, catalog, logger });
      } else if (url.pathname === MCP_PATH) {
        // ore as a remote MCP server (src/mcp/endpoint.ts).
        route = "mcp";
        const services = { env, ctx, catalog, logger };
        response = await handleMcp(request, url, services, mcpApi(services));
      } else if (isPagePath(request.method, url.pathname)) {
        route = "ui";
        const services = { env, ctx, catalog, logger };
        response = await renderPage(
          request,
          url,
          inProcessApi(request, url, services),
          env.ASSETS,
        );
      } else {
        ({ route, response } = await dispatch(request, url, {
          env,
          ctx,
          catalog,
          logger,
        }));
      }
    } catch (error) {
      if (
        refusedForRate &&
        isHttpError(error) &&
        wantsPage(request, url, isPagePath(request.method, url.pathname))
      ) {
        logger.warn("request.refused", {
          code: error.code,
          reason: error.message,
          detail: error.detail,
        });
        response = rateLimitedPage(pageHeaders());
      } else response = errorResponse(error, logger);
    }
    // A token refused: a sign-in attempt, for the limits.
    if (limited !== null && response.status === 401)
      ctx.waitUntil(countRefusedToken(env, limited));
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

  // Raw TCP from Spectrum: git over SSH, when the gateway is on
  // (src/ssh/container.ts); closed at once otherwise.
  async connect(socket, env, _ctx): Promise<void> {
    await handleConnect(socket, env);
  },

  async queue(batch, env, ctx): Promise<void> {
    const catalog = catalogFor(env, "queue");
    await refreshHandles(() => catalog.loadHandles());
    const logger = requestLogger(crypto.randomUUID());
    // The code index's own messages (src/events/codeindex.ts), by
    // repository. One sync runs per invocation, after the events, and its
    // messages are acknowledged only once it ends, so one killed for its
    // limits is delivered again; the other repositories go back on the
    // queue as fresh messages.
    const syncs = new Map<
      string,
      {
        target: { owner: string; repo: string; generation: string };
        messages: Message<unknown>[];
      }
    >();
    const others: Message<unknown>[] = [];
    for (const message of batch.messages) {
      if (!isCodeIndexMessage(message.body)) {
        others.push(message);
        continue;
      }
      const { owner, repo, generation } = message.body;
      const entry = syncs.get(generation) ?? {
        target: { owner, repo, generation },
        messages: [],
      };
      entry.messages.push(message);
      syncs.set(generation, entry);
    }
    if (others.length > 0)
      await consumePushEvents(
        {
          queue: batch.queue,
          metadata: batch.metadata,
          messages: others,
          ackAll: () => others.forEach((message) => message.ack()),
          retryAll: (options) =>
            others.forEach((message) => message.retry(options)),
        },
        catalog,
        (events) => startRunsForPushes(env, catalog, logger, events),
        async (events) => {
          await recordTimelines(catalog, events);
          await recordWork(catalog, events);
          await recordSearch(env.SEARCH, catalog, events);
          await recordCodeIndex(env, catalog, events);
          await recordContributions(env, catalog, events);
          await recordDependencyScans(catalog, logger, events);
          await deliverEvents(env, catalog, events);
          await autoMergeAfterEvents(env, catalog, logger, ctx, events);
          await snapshotsAfterPushes(
            env.ARTIFACTS,
            // semguard: -repo-access-checked -- the queue's own push events, no caller; only the storage name is read
            (owner, name) => catalog.getRepo(owner, name),
            events.filter(isPushEvent),
            logger,
          );
        },
        mailSetup(env),
      );
    // After the events, which wait on nobody's index.
    const [first, ...rest] = [...syncs.values()];
    for (const entry of rest) {
      try {
        await requestCodeIndex(env, {
          owner: entry.target.owner,
          name: entry.target.repo,
          generation: entry.target.generation,
        });
        entry.messages.forEach((message) => message.ack());
      } catch {
        // Delivered again by the queue.
        entry.messages.forEach((message) => message.retry());
      }
    }
    if (first !== undefined) {
      await runCodeIndex(env, ctx, catalog, first.target);
      first.messages.forEach((message) => message.ack());
    }
  },

  // Every minute (wrangler.jsonc): pull requests waiting to auto-merge,
  // CI schedules and queues, pull mirrors and imports, and once a day the
  // backup maintenance (src/backup/drill.ts).
  async scheduled(controller, env, ctx): Promise<void> {
    const catalog = catalogFor(env, "cron");
    await refreshHandles(() => catalog.loadHandles());
    const logger = requestLogger(crypto.randomUUID());
    try {
      await sweepAutoMerges(env, catalog, logger, ctx);
    } catch (error) {
      logger.error("automerge.sweep_failed", { message: errorMessage(error) });
    }
    // Pipelines' cron schedules (src/ci/schedule.ts).
    try {
      await runCiSchedules(
        env,
        catalog,
        logger,
        new Date(controller.scheduledTime),
      );
    } catch (error) {
      logger.error("ci.schedules_failed", { message: errorMessage(error) });
    }
    // Each user's CI queue, for a place a lost callback or a stopped
    // Worker left free (src/ci/queue.ts). After the schedules, so a run
    // they queued may start in the same minute.
    try {
      await sweepCiQueues(env, catalog, logger);
    } catch (error) {
      logger.error("ci.queue_failed", { message: errorMessage(error) });
    }
    // Pull mirrors, each at its minute of the hour (src/ci/pullmirror.ts).
    try {
      await runPullMirrors(
        env,
        catalog,
        logger,
        new Date(controller.scheduledTime),
      );
    } catch (error) {
      logger.error("ci.pull_mirrors_failed", { message: errorMessage(error) });
    }
    // GitHub imports of issues and pull requests (src/imports/github.ts).
    try {
      await runGithubImports(
        env,
        catalog,
        logger,
        new Date(controller.scheduledTime),
      );
    } catch (error) {
      logger.error("github_import.sweep_failed", {
        message: errorMessage(error),
      });
    }
    // Daily dependency rescans (src/security/dependencies.ts).
    try {
      await rescanDependencies(
        env,
        catalog,
        logger,
        new Date(controller.scheduledTime),
      );
    } catch (error) {
      logger.error("dependencies.sweep_failed", {
        message: errorMessage(error),
      });
    }
    // Once a day: old snapshots go and a restore drill runs. Its own
    // failure never stops the minute's other work, nor theirs it.
    const now = new Date(controller.scheduledTime);
    if (isMaintenanceMinute(now)) {
      try {
        if (maintenanceDue(now, await catalog.getDrillReport()))
          await runBackupMaintenance({ env, ctx, logger }, catalog, now);
      } catch (error) {
        logger.error("backup.maintenance_failed", {
          message: errorMessage(error),
        });
      }
    }
  },
} satisfies ExportedHandler<Env, unknown>;
