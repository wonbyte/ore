// Waiting without polling (docs/how-it-works.md, "Event feed"):
//
// - GET /api/repos/:owner/:name/events/stream: a repository's events as
//   Server-Sent Events. Each event's `id` is its feed cursor (`seq`), so
//   a client that reconnects with Last-Event-ID misses none and repeats
//   none.
// - GET /api/events and GET /api/events/stream: one feed across the
//   caller's repositories, by long poll or as a stream. The cursor is
//   opaque: each followed repository's position, by generation.
//
// The wake-up is the long poll's: each followed repository's Durable
// Object holds a read until an event arrives (RepoObject.readFeed, at
// most 25 s), and a read still waiting when the stream writes a
// heartbeat is kept and awaited again, not made anew. A cross-repository
// feed holds one such read per repository, so it follows at most
// MAX_FEED_REPOS of them.
//
// Bounds: a stream ends after STREAM_LIMITS.lifetimeMs (with a `close`
// event; EventSource reconnects with Last-Event-ID), writes a heartbeat
// comment after heartbeatMs without a write, and a user holds at most
// perUser streams at once (a lease in the catalog, which ends on its own
// shortly after the lifetime if a Worker dies holding it). Streams need
// a signed-in caller, whose user the cap counts.
//
// Access is checked as the JSON API checks it, when the stream opens and
// again before anything is written: the caller's credentials are read
// again and the repository's role resolved again, so a token revoked or
// a role taken away mid-stream stops the events. A repository the caller
// can no longer read is dropped from the feed (a repository's own stream
// ends).

import {
  MAX_FEED_PAGE,
  MAX_FEED_WAIT_MS,
  type FeedEvent,
  type FeedPage,
} from "../artifacts/repo-object";
import { authenticate, effectiveRole, type Principal } from "../auth/principal";
import { handlesReplacer } from "../catalog/handles";
import { isValidName, type RepoRecord } from "../catalog/model";
import { HttpError, unauthorized } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { intParam, parseTypes } from "./events";
import {
  loadRepo,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

// The stream's bounds. Tests shorten them.
export const STREAM_LIMITS = {
  heartbeatMs: 15_000,
  lifetimeMs: 5 * 60_000,
  perUser: 10,
};
// Repositories one cross-repository feed follows.
export const MAX_FEED_REPOS = 20;
// What EventSource waits before reconnecting after a close.
const RETRY_MS = 1_000;
// A lease outlives its stream's lifetime by this much at most.
const LEASE_SLACK_MS = 60_000;
const MAX_CURSOR_LENGTH = 4096;
const CURSOR_ENTRY = /^([A-Za-z0-9_-]{1,64}):([0-9]{1,16})$/;

// The repository `owner/name` names (of `generation`, when given), as it
// is now, when the caller may read it; null alike for one missing, being
// deleted, made again under the name, or unreadable.
async function readableRepo(
  context: ApiContext,
  principal: Principal,
  owner: string,
  name: string,
  generation?: string,
): Promise<RepoRecord | null> {
  const repo =
    generation === undefined
      ? await context.catalog.getRepo(owner, name)
      : await context.catalog.findRepo(owner, name, generation);
  if (
    repo === null ||
    repo.state !== "active" ||
    (generation !== undefined && repo.generation !== generation)
  )
    return null;
  const role = effectiveRole(
    principal,
    await context.catalog.resolveRole(repo, principal.user),
    repo,
  );
  return roleAtLeast(role, "read") ? repo : null;
}

interface Source {
  repo: RepoRecord;
  // Events after this one have not been handed out; null: start with the
  // newest.
  cursor: number | null;
  // The read in flight, kept across waits until it settles.
  read: Promise<void> | null;
  page: FeedPage | null;
  failed: { readonly error: unknown } | null;
}

export type FeedItem =
  | { readonly kind: "event"; readonly event: FeedEvent; readonly id: string }
  | { readonly kind: "gap"; readonly repository: string; readonly id: string };

// Follows the feeds of one or more repositories for one caller.
class Follower {
  readonly #context: ApiContext;
  #principal: Principal;
  #sources: Source[];
  readonly #types: ReadonlySet<string> | null;
  // A repository's own stream: the cursor is its sequence number.
  readonly #single: boolean;

  constructor(
    context: ApiContext,
    principal: Principal,
    starts: readonly { repo: RepoRecord; cursor: number | null }[],
    types: ReadonlySet<string> | null,
    single: boolean,
  ) {
    this.#context = context;
    this.#principal = principal;
    this.#sources = starts.map(({ repo, cursor }) => ({
      repo,
      cursor,
      read: null,
      page: null,
      failed: null,
    }));
    this.#types = types;
    this.#single = single;
  }

  get empty(): boolean {
    return this.#sources.length === 0;
  }

  get repositories(): string[] {
    return this.#sources.map(({ repo }) => `${repo.owner}/${repo.name}`);
  }

  get login(): string {
    return this.#principal.user.login;
  }

  // Where the feed stands: what to pass as `after` (or Last-Event-ID).
  cursor(): string {
    if (this.#single) return String(this.#sources[0]?.cursor ?? 0);
    return this.#sources
      .map(({ repo, cursor }) => `${repo.generation}:${cursor ?? 0}`)
      .join(",");
  }

  // Sources without a cursor start after the newest event: a stream
  // shows what happens from now on.
  async startAtEnd(): Promise<void> {
    await Promise.all(
      this.#sources.map(async (source) => {
        if (source.cursor !== null) return;
        source.cursor = (
          await this.#context.env.REPO_OBJECT.getByName(
            source.repo.artifactsName,
          ).readFeed(null, 1, 0)
        ).next;
      }),
    );
  }

  // Waits until a read finds something or `ms` pass (null: until every
  // read has settled), and hands out what the settled reads found, each
  // with the cursor that resumes after it. Reads wait up to `readWaitMs`.
  // Null when the caller's credentials no longer hold.
  async next(
    limit: number,
    readWaitMs: number,
    ms: number | null,
  ): Promise<FeedItem[] | null> {
    for (const source of this.#sources)
      if (source.read === null)
        source.read = this.#context.env.REPO_OBJECT.getByName(
          source.repo.artifactsName,
        )
          .readFeed(
            source.cursor,
            limit,
            source.cursor === null
              ? 0
              : Math.max(0, Math.min(MAX_FEED_WAIT_MS, readWaitMs)),
          )
          .then(
            (page) => {
              source.page = page;
            },
            (error: unknown) => {
              source.failed = { error };
            },
          );
    const reads = this.#sources.map((source) => source.read);
    if (ms === null) await Promise.all(reads);
    else {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        ...reads,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    }
    const settled = this.#sources.filter(
      (source) => source.page !== null || source.failed !== null,
    );
    for (const source of settled) {
      source.read = null;
      if (source.failed !== null) {
        const { error } = source.failed;
        source.failed = null;
        throw error;
      }
    }
    // The object is named after the repository's name, which a deleted
    // and re-created repository shares: only this incarnation's events.
    const wanted = (source: Source, event: FeedEvent) =>
      event.generation === source.repo.generation &&
      (this.#types === null || this.#types.has(event.type));
    const news = settled.some(
      (source) =>
        source.page!.gap ||
        source.page!.events.some((event) => wanted(source, event)),
    );
    if (news && !(await this.#recheckCaller())) return null;
    const items: FeedItem[] = [];
    for (const source of settled) {
      const page = source.page!;
      source.page = null;
      const events = page.events.filter((event) => wanted(source, event));
      if (events.length > 0 || page.gap) {
        const now = await readableRepo(
          this.#context,
          this.#principal,
          source.repo.owner,
          source.repo.name,
          source.repo.generation,
        );
        if (now === null) {
          this.#sources = this.#sources.filter((other) => other !== source);
          continue;
        }
        source.repo = now;
      }
      if (page.gap) {
        const first = events[0];
        source.cursor = first === undefined ? page.next : first.seq - 1;
        items.push({
          kind: "gap",
          repository: `${source.repo.owner}/${source.repo.name}`,
          id: this.cursor(),
        });
      }
      for (const event of events) {
        source.cursor = event.seq;
        items.push({ kind: "event", event, id: this.cursor() });
      }
      // Past the events the filter dropped, too.
      source.cursor = page.next;
    }
    return items;
  }

  // Reads the caller's credentials again: a token deleted, revoked or
  // expired, or a session ended, since the stream opened stops it.
  async #recheckCaller(): Promise<boolean> {
    try {
      const principal = await authenticate(
        this.#context.request,
        this.#context.catalog,
        this.#context.env.PAT_PEPPER,
      );
      if (
        principal === null ||
        principal.user.login !== this.#principal.user.login
      )
        return false;
      this.#principal = principal;
      return true;
    } catch {
      return false;
    }
  }
}

function lastEventId(request: Request): string | null {
  const value = request.headers.get("last-event-id");
  return value === null || value.trim() === "" ? null : value.trim();
}

function seqCursor(raw: string): number {
  const value = /^[0-9]{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value))
    throw new HttpError(
      "unprocessable",
      "after (or Last-Event-ID) must be an event's cursor",
    );
  return value;
}

// A cross-repository cursor: each repository's position by generation.
function feedCursor(raw: string): Map<string, number> {
  const refused = new HttpError(
    "unprocessable",
    "after (or Last-Event-ID) must be a cursor this feed handed out",
  );
  if (raw.length > MAX_CURSOR_LENGTH) throw refused;
  const positions = new Map<string, number>();
  if (raw === "") return positions;
  for (const entry of raw.split(",")) {
    const match = CURSOR_ENTRY.exec(entry);
    const seq = match === null ? NaN : Number(match[2]);
    if (match === null || !Number.isSafeInteger(seq)) throw refused;
    positions.set(match[1]!, seq);
  }
  return positions;
}

// The repositories a cross-repository feed follows: those `repos=` names
// (each must be readable, or the call is refused as for a missing one),
// else a restricted token's list, else the caller's own repositories.
async function followedRepos(
  context: ApiContext,
  principal: Principal,
): Promise<RepoRecord[]> {
  const named = context.url.searchParams.get("repos");
  let repos: (RepoRecord | null)[];
  if (named !== null) {
    const names = [...new Set(named.split(",").filter((name) => name !== ""))];
    if (names.length === 0 || names.length > MAX_FEED_REPOS)
      throw new HttpError(
        "unprocessable",
        `repos lists 1 to ${MAX_FEED_REPOS} repositories as owner/name`,
      );
    repos = await Promise.all(
      names.map(async (full) => {
        const [owner, name, ...rest] = full.split("/");
        if (rest.length > 0 || !isValidName(owner) || !isValidName(name))
          throw new HttpError(
            "unprocessable",
            `repos lists 1 to ${MAX_FEED_REPOS} repositories as owner/name`,
          );
        const repo = await readableRepo(context, principal, owner, name);
        if (repo === null)
          throw new HttpError("not_found", `repository not found: ${full}`);
        return repo;
      }),
    );
  } else if (principal.pat.repositories !== undefined) {
    repos = await Promise.all(
      principal.pat.repositories.map(({ name: full, generation }) => {
        const [owner = "", name = ""] = full.split("/");
        return readableRepo(context, principal, owner, name, generation);
      }),
    );
  } else {
    const names = await context.catalog.listRepos(principal.user.login);
    if (names.length > MAX_FEED_REPOS)
      throw new HttpError(
        "unprocessable",
        `you have more than ${MAX_FEED_REPOS} repositories: name up to ${MAX_FEED_REPOS} with repos=`,
      );
    repos = await Promise.all(
      names.map((name) =>
        readableRepo(context, principal, principal.user.login, name),
      ),
    );
  }
  // One entry per repository, whatever names reached it.
  const unique = new Map<string, RepoRecord>();
  for (const repo of repos)
    if (repo !== null) unique.set(repo.generation, repo);
  if (unique.size === 0)
    throw new HttpError(
      "unprocessable",
      "no repositories to follow: name them with repos=",
    );
  return [...unique.values()];
}

function frame(event: string | null, id: string | null, data: unknown): string {
  return `${event === null ? "" : `event: ${event}\n`}${id === null ? "" : `id: ${id}\n`}data: ${JSON.stringify(data, handlesReplacer())}\n\n`;
}

// Opens the stream: takes one of the user's leases (429 past the cap),
// answers at once and writes from the background until the stream ends.
async function openStream(
  context: ApiContext,
  follower: Follower,
): Promise<Response> {
  await follower.startAtEnd();
  const login = follower.login;
  const { heartbeatMs, lifetimeMs, perUser } = STREAM_LIMITS;
  const lease = await context.catalog.takeStreamLease(
    login,
    perUser,
    Date.now() + lifetimeMs + LEASE_SLACK_MS,
  );
  if (lease === null)
    throw new HttpError(
      "rate_limited",
      `at most ${perUser} event streams may be open at once`,
      { "retry-after": "60" },
    );
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const started = Date.now();
  const until = started + lifetimeMs;
  let lastWrite = started;
  let sent = 0;
  let gone = false;
  const write = async (text: string) => {
    try {
      await writer.write(encoder.encode(text));
    } catch (error) {
      gone = true;
      throw error;
    }
    lastWrite = Date.now();
  };
  const pump = async () => {
    let reason = "lifetime";
    try {
      await write(
        `retry: ${RETRY_MS}\n${frame("ready", follower.cursor(), {
          next: follower.cursor(),
          repositories: follower.repositories,
        })}`,
      );
      for (;;) {
        const now = Date.now();
        if (now >= until) break;
        const items = await follower.next(
          MAX_FEED_PAGE,
          until - now,
          Math.max(0, Math.min(lastWrite + heartbeatMs, until) - now),
        );
        if (items === null) {
          reason = "access";
          break;
        }
        for (const item of items) {
          if (item.kind === "event") {
            await write(frame(null, item.id, item.event));
            sent++;
          } else
            await write(
              frame("gap", item.id, {
                repository: item.repository,
                next: item.id,
              }),
            );
        }
        if (follower.empty) {
          reason = "access";
          break;
        }
        if (Date.now() - lastWrite >= heartbeatMs)
          await write(": heartbeat\n\n");
      }
      await write(frame("close", null, { reason }));
      await writer.close();
    } catch (error) {
      reason = gone ? "disconnected" : "error";
      if (!gone)
        context.logger.error("events.stream_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      await writer.abort(error).catch(() => undefined);
    } finally {
      try {
        await context.catalog.dropStreamLease(login, lease);
      } catch (error) {
        // It ends on its own at its time.
        context.logger.warn("events.lease_not_dropped", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
      context.logger.info("events.stream_closed", {
        reason,
        sent,
        durationMs: Date.now() - started,
      });
    }
  };
  context.ctx.waitUntil(pump());
  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export const streamRepoEvents: ApiHandler = async (context) => {
  const { principal, repo } = await loadRepo(context, "read");
  if (principal === null)
    throw unauthorized("a stream needs a signed-in caller");
  const types = parseTypes(context.url);
  const resume =
    lastEventId(context.request) ?? context.url.searchParams.get("after");
  const follower = new Follower(
    context,
    principal,
    [{ repo, cursor: resume === null ? null : seqCursor(resume) }],
    types,
    true,
  );
  return openStream(context, follower);
};

async function crossFollower(
  context: ApiContext,
  resume: string | null,
): Promise<Follower> {
  const principal = await requirePrincipal(context);
  const types = parseTypes(context.url);
  const positions = resume === null ? null : feedCursor(resume);
  const repos = await followedRepos(context, principal);
  return new Follower(
    context,
    principal,
    repos.map((repo) => ({
      repo,
      cursor: positions?.get(repo.generation) ?? null,
    })),
    types,
    false,
  );
}

export const streamAllEvents: ApiHandler = async (context) => {
  const resume =
    lastEventId(context.request) ?? context.url.searchParams.get("after");
  return openStream(context, await crossFollower(context, resume));
};

export const listAllEvents: ApiHandler = async (context) => {
  const after = context.url.searchParams.get("after");
  const limit = intParam(context.url, "limit", 1, MAX_FEED_PAGE) ?? 50;
  const waitSeconds =
    intParam(context.url, "wait", 0, MAX_FEED_WAIT_MS / 1000) ?? 0;
  if (waitSeconds > 0 && after === null)
    throw new HttpError("unprocessable", "wait needs an after cursor");
  const follower = await crossFollower(context, after);
  // Held until a read finds an event the filter keeps, or the wait ends.
  const deadline = Date.now() + waitSeconds * 1000;
  const items: FeedItem[] = [];
  for (;;) {
    const left = Math.max(0, deadline - Date.now());
    const found = await follower.next(
      limit,
      left,
      waitSeconds === 0 ? null : left,
    );
    if (found === null) throw unauthorized();
    items.push(...found);
    if (
      items.length > 0 ||
      waitSeconds === 0 ||
      follower.empty ||
      Date.now() >= deadline
    )
      break;
  }
  return json({
    events: items.flatMap((item) =>
      item.kind === "event" ? [item.event] : [],
    ),
    gaps: items.flatMap((item) =>
      item.kind === "gap" ? [item.repository] : [],
    ),
    next: follower.cursor(),
    repositories: follower.repositories,
  });
};
