// The web UI's only way to reach ore: GET requests to the JSON API, made
// with the `ApiFetch` the host provides. In the browser that is the
// page's own fetch, which sends the session cookie; on the server it
// calls the API in the same Worker, with the page request's cookie, so a
// render makes no network round trip.
//
// This file holds what the bundle needs (the queries the App prefetches)
// and the helpers the rest share; the other queries are in ./queries.ts,
// a chunk the pages load. Pages import both through ../api.ts.

import { Context, Effect, Layer, Schema } from "effect";
import { Query } from "effect/ui";
import {
  ApiError,
  Symbols,
  Blob,
  SessionInfo,
  Comment,
  Comments,
  Issue,
  Issues,
  PinnedIssues,
  Me,
  Pull,
  MergeQueue,
  Pulls,
  Branches,
  CommitDetail,
  Stargazers,
  Subscription,
  Milestones,
  CommitChecks,
  Labels,
  Templates,
  Timeline,
  Reviews,
  Threads,
  Repo,
  Tree,
} from "../domain/base";

export class ApiFetch extends Context.Service<
  ApiFetch,
  (path: string) => Promise<Response>
>()("ore/ui/ApiFetch") {
  // Same-origin requests carry the session cookie by default.
  static readonly browser = Layer.succeed(ApiFetch, (path: string) =>
    fetch(path),
  );
}

export const segment = encodeURIComponent;

export function query(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) search.set(key, value);
  const text = search.toString();
  return text === "" ? "" : `?${text}`;
}

export class Ore extends Context.Service<
  Ore,
  {
    get<S extends Schema.Top>(
      path: string,
      schema: S,
    ): Effect.Effect<S["Type"], ApiError, S["DecodingServices"]>;
  }
>()("ore/ui/Ore") {
  static readonly layer = Layer.effect(
    Ore,
    Effect.gen(function* () {
      const apiFetch = yield* ApiFetch;
      return Ore.of({
        get: <S extends Schema.Top>(path: string, schema: S) =>
          Effect.gen(function* () {
            const response = yield* Effect.tryPromise({
              try: () => apiFetch(`/api${path}`),
              catch: (cause) =>
                new ApiError({ status: 0, message: String(cause) }),
            });
            const body = yield* Effect.tryPromise({
              try: () => response.json() as Promise<unknown>,
              catch: () =>
                new ApiError({
                  status: response.status,
                  message: "the answer was not JSON",
                }),
            });
            if (!response.ok) {
              const reason =
                typeof body === "object" &&
                body !== null &&
                typeof (body as { reason?: unknown }).reason === "string"
                  ? (body as { reason: string }).reason
                  : response.statusText;
              return yield* new ApiError({
                status: response.status,
                message: reason,
              });
            }
            return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
              Effect.mapError(
                (error) =>
                  new ApiError({
                    status: response.status,
                    message: error.message,
                  }),
              ),
            );
          }),
      });
    }),
  );
}

// ---- queries -----------------------------------------------------------------

// The signed-in user, or null when signed out.
export class CurrentUser extends Query.Service<CurrentUser>()(
  "ore/CurrentUser",
  {
    success: Schema.NullOr(Me),
    error: ApiError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () =>
        ore.get("/user", Me).pipe(
          Effect.catchIf(
            (error) => error.status === 401,
            () => Effect.succeed(null),
          ),
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The browser's session (its CSRF token for forms), or null when signed
// out.
export class CurrentSession extends Query.Service<CurrentSession>()(
  "ore/CurrentSession",
  {
    success: Schema.NullOr(SessionInfo),
    error: ApiError,
    // Never cached: signing in again (in another tab) starts a new
    // session, whose CSRF token is different.
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () =>
        ore.get("/session", SessionInfo).pipe(
          Effect.catchIf(
            (error) => error.status === 401,
            () => Effect.succeed(null),
          ),
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export const RepoArgs = { owner: Schema.String, name: Schema.String };
export const repoPath = (owner: string, name: string) =>
  `/repos/${segment(owner)}/${segment(name)}`;

export class GetRepo extends Query.Service<GetRepo>()("ore/GetRepo", {
  args: RepoArgs,
  success: Repo,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore
          .get(repoPath(owner, name), Repo)
          .pipe(
            Effect.map((repo) =>
              repo.archived === undefined
                ? repo
                : { ...repo, yourRole: "read", archivedRole: repo.yourRole },
            ),
          );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetTree extends Query.Service<GetTree>()("ore/GetTree", {
  args: {
    ...RepoArgs,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
  },
  success: Tree,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, ref, path }) =>
        ore.get(`${repoPath(owner, name)}/tree${query({ ref, path })}`, Tree);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetBlob extends Query.Service<GetBlob>()("ore/GetBlob", {
  args: {
    ...RepoArgs,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
  },
  success: Blob,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, ref, path }) =>
        ore.get(`${repoPath(owner, name)}/blob${query({ ref, path })}`, Blob);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class RepoSymbols extends Query.Service<RepoSymbols>()(
  "ore/RepoSymbols",
  {
    args: {
      ...RepoArgs,
      symbol: Schema.String,
      ref: Schema.optional(Schema.String),
    },
    success: Symbols,
    error: ApiError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, symbol, ref }) =>
        ore.get(
          `${repoPath(owner, name)}/symbols${query({ name: symbol, ref })}`,
          Symbols,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's branches, for choosing what a pull request merges.
export class ListBranches extends Query.Service<ListBranches>()(
  "ore/ListBranches",
  {
    args: RepoArgs,
    success: Branches,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/branches`, Branches);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A branch's merge queue.
export class GetMergeQueue extends Query.Service<GetMergeQueue>()(
  "ore/GetMergeQueue",
  {
    args: { ...RepoArgs, branch: Schema.String },
    success: MergeQueue,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, branch }) =>
        ore.get(
          `${repoPath(owner, name)}/merge-queue${query({ branch })}`,
          MergeQueue,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListPulls extends Query.Service<ListPulls>()("ore/ListPulls", {
  args: {
    ...RepoArgs,
    state: Schema.String,
    before: Schema.optional(Schema.Number),
    author: Schema.optional(Schema.String),
    base: Schema.optional(Schema.String),
  },
  success: Pulls,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, state, before, author, base }) =>
        ore.get(
          `${repoPath(owner, name)}/pulls${query({
            state,
            before: before?.toString(),
            author,
            base,
          })}`,
          Pulls,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetPull extends Query.Service<GetPull>()("ore/GetPull", {
  args: { ...RepoArgs, number: Schema.Number },
  success: Pull,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(`${repoPath(owner, name)}/pulls/${number}`, Pull);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One commit and its diff against its first parent.
export class GetCommit extends Query.Service<GetCommit>()("ore/GetCommit", {
  args: { ...RepoArgs, sha: Schema.String },
  success: CommitDetail,
  error: ApiError,
  // A commit never changes.
  staleTime: "1 hour",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, sha }) =>
        ore.get(
          `${repoPath(owner, name)}/commits/${segment(sha)}`,
          CommitDetail,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The checks on a commit, ore's CI first.
export class CommitChecksQuery extends Query.Service<CommitChecksQuery>()(
  "ore/CommitChecks",
  {
    args: { ...RepoArgs, sha: Schema.String },
    success: CommitChecks,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, sha }) =>
        ore.get(
          `${repoPath(owner, name)}/commits/${segment(sha)}/checks`,
          CommitChecks,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A pull request's reviews, oldest first.
export class PullReviews extends Query.Service<PullReviews>()(
  "ore/PullReviews",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: Reviews,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(`${repoPath(owner, name)}/pulls/${number}/reviews`, Reviews);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A pull request's threads, with their replies.
export class PullThreads extends Query.Service<PullThreads>()(
  "ore/PullThreads",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: Threads,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(
          `${repoPath(owner, name)}/pulls/${number}/threads?replies=true`,
          Threads,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListIssues extends Query.Service<ListIssues>()("ore/ListIssues", {
  args: {
    ...RepoArgs,
    state: Schema.String,
    before: Schema.optional(Schema.Number),
    labels: Schema.optional(Schema.String),
    assignee: Schema.optional(Schema.String),
    author: Schema.optional(Schema.String),
    milestone: Schema.optional(Schema.String),
  },
  success: Issues,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({
        owner,
        name,
        state,
        before,
        labels,
        assignee,
        author,
        milestone,
      }) =>
        ore.get(
          `${repoPath(owner, name)}/issues${query({
            state,
            before: before?.toString(),
            labels,
            assignee,
            author,
            milestone,
          })}`,
          Issues,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The issues pinned above a repository's list.
export class ListPinnedIssues extends Query.Service<ListPinnedIssues>()(
  "ore/ListPinnedIssues",
  {
    args: RepoArgs,
    success: PinnedIssues,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/pinned-issues`, PinnedIssues);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetIssue extends Query.Service<GetIssue>()("ore/GetIssue", {
  args: { ...RepoArgs, number: Schema.Number },
  success: Issue,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(`${repoPath(owner, name)}/issues/${number}`, Issue);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export const MAX_COMMENT_PAGES = 10;

export class RepoLabels extends Query.Service<RepoLabels>()("ore/RepoLabels", {
  args: RepoArgs,
  success: Labels,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/labels`, Labels);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's issue and pull request templates.
export class RepoTemplates extends Query.Service<RepoTemplates>()(
  "ore/RepoTemplates",
  {
    args: RepoArgs,
    success: Templates,
    error: ApiError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/templates`, Templates);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// What happened to an issue or pull request besides its comments.
export class ItemTimeline extends Query.Service<ItemTimeline>()(
  "ore/ItemTimeline",
  {
    args: {
      ...RepoArgs,
      kind: Schema.Literals(["issues", "pulls"]),
      number: Schema.Number,
    },
    success: Timeline,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, kind, number }) =>
        ore.get(
          `${repoPath(owner, name)}/${kind}/${number}/timeline`,
          Timeline,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class IssueComments extends Query.Service<IssueComments>()(
  "ore/IssueComments",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: Comments,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      // Every page, up to MAX_COMMENT_PAGES; `next` is left set when more
      // remain past those.
      return ({ owner, name, number }) =>
        Effect.gen(function* () {
          const path = `${repoPath(owner, name)}/issues/${number}/comments`;
          const comments: Comment[] = [];
          let next: string | null = null;
          for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
            const got: typeof Comments.Type = yield* ore.get(
              `${path}${query({ limit: "100", after: next ?? undefined })}`,
              Comments,
            );
            comments.push(...got.comments);
            next = got.next;
            if (next === null) break;
          }
          return { comments, next };
        });
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's stargazers. Never cached: a star from the page reloads
// it, and the count must show the change.
export class GetStargazers extends Query.Service<GetStargazers>()(
  "ore/GetStargazers",
  {
    args: { ...RepoArgs, before: Schema.optional(Schema.String) },
    success: Stargazers,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, before }) =>
        ore.get(
          `${repoPath(owner, name)}/stargazers${query({ before })}`,
          Stargazers,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// Whether the signed-in viewer watches a repository. Never cached: the
// watch form reloads it.
export class GetSubscription extends Query.Service<GetSubscription>()(
  "ore/GetSubscription",
  {
    args: RepoArgs,
    success: Subscription,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/subscription`, Subscription);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's milestones (open, closed or all), with issue counts.
export class RepoMilestones extends Query.Service<RepoMilestones>()(
  "ore/RepoMilestones",
  {
    args: { ...RepoArgs, state: Schema.String },
    success: Milestones,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, state }) =>
        ore.get(
          `${repoPath(owner, name)}/milestones${query({ state })}`,
          Milestones,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}
