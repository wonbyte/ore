// The web UI's only way to reach ore: GET requests to the JSON API, made
// with the `ApiFetch` the host provides. In the browser that is the
// page's own fetch, which sends the session cookie; on the server it
// calls the API in the same Worker, with the page request's cookie, so a
// render makes no network round trip.

import { Context, Effect, Layer, Schema } from "effect";
import { Query } from "effect/ui";
import {
  StatusReport,
  ApiError,
  AuthProviders,
  Symbols,
  Invites,
  AdminStatus,
  AdminUsers,
  EmailSettings,
  Blame,
  SearchResults,
  Blob,
  GithubLink,
  SessionInfo,
  Comment,
  Comments,
  Issue,
  Issues,
  PinnedIssues,
  Me,
  Pull,
  PullCommits,
  PullFiles,
  MergeQueue,
  Pulls,
  BranchRules,
  Branches,
  CiSecrets,
  DeployKeys,
  RepoSiteInfo,
  RepoPackages,
  Hooks,
  Releases,
  Release,
  Mirror,
  CiRunDetail,
  CiTestReport,
  CiBisects,
  CiInputs,
  CiRuns,
  Deployments,
  Environments,
  GithubImportResult,
  History,
  CommitDetail,
  Comparison,
  Stargazers,
  Contributors,
  Gist,
  GistList,
  WikiHistory,
  WikiPage,
  WikiPages,
  Forks,
  Starred,
  Subscription,
  Notifications,
  Work,
  Milestones,
  Project,
  Projects,
  CommitChecks,
  Check,
  Feed,
  Tags,
  Collaborators,
  RepoTeamAccess,
  TeamDetail,
  Teams,
  Labels,
  SecretScanning,
  DependencyAlerts,
  Templates,
  Timeline,
  Explored,
  SiteSearch,
  Reviews,
  Tokens,
  SavedReplies,
  SshKeys,
  Passkeys,
  TwoFactor,
  TotpSetup,
  SecondFactor,
  Threads,
  Thread,
  ThreadReply,
  Repo,
  Repos,
  Contributions,
  Tree,
  Org,
  OrgMembers,
  AuditLog,
  Discussions,
  Discussion,
  DiscussionComments,
} from "./domain";

export class ApiFetch extends Context.Service<
  ApiFetch,
  (path: string) => Promise<Response>
>()("ore/ui/ApiFetch") {
  // Same-origin requests carry the session cookie by default.
  static readonly browser = Layer.succeed(ApiFetch, (path: string) =>
    fetch(path),
  );
}

const segment = encodeURIComponent;

function query(params: Record<string, string | undefined>): string {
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

// Which ways of signing in are on.
export class SignInProviders extends Query.Service<SignInProviders>()(
  "ore/SignInProviders",
  { success: AuthProviders, error: ApiError, staleTime: "5 minutes" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/auth/providers", AuthProviders);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The signed-in user's linked GitHub account.
export class LinkedGithub extends Query.Service<LinkedGithub>()(
  "ore/LinkedGithub",
  { success: GithubLink, error: ApiError, staleTime: "30 seconds" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/github", GithubLink);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The signed-in user's tokens (never their secrets).
export class ListTokens extends Query.Service<ListTokens>()("ore/ListTokens", {
  success: Tokens,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/tokens", Tokens);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListSavedReplies extends Query.Service<ListSavedReplies>()(
  "ore/ListSavedReplies",
  {
    success: SavedReplies,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/replies", SavedReplies);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The admin page: refused (403) unless a site administrator's
// admin-scoped session.
export class GetAdminStatus extends Query.Service<GetAdminStatus>()(
  "ore/GetAdminStatus",
  { success: AdminStatus, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/admin/status", AdminStatus);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListAdminUsers extends Query.Service<ListAdminUsers>()(
  "ore/ListAdminUsers",
  {
    args: { after: Schema.optional(Schema.String) },
    success: AdminUsers,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ after }) =>
        ore.get(`/admin/users${query({ after })}`, AdminUsers);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The viewer's email settings.
export class GetEmail extends Query.Service<GetEmail>()("ore/GetEmail", {
  success: EmailSettings,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/email", EmailSettings);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// Every invitation, for a site administrator; refused (403) for anyone
// else, and Settings then shows no Invitations section.
export class ListInvites extends Query.Service<ListInvites>()(
  "ore/ListInvites",
  { success: Invites, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/invites", Invites);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListSshKeys extends Query.Service<ListSshKeys>()(
  "ore/ListSshKeys",
  {
    success: SshKeys,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/keys", SshKeys);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class ListPasskeys extends Query.Service<ListPasskeys>()(
  "ore/ListPasskeys",
  {
    success: Passkeys,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/passkeys", Passkeys);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetTwoFactor extends Query.Service<GetTwoFactor>()(
  "ore/GetTwoFactor",
  { success: TwoFactor, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/two-factor", TwoFactor);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A new authenticator-app secret, kept a while so the code scanned and the
// setup posted stay the same secret, but well inside the server's
// 10-minute setup lifetime (SETUP_TTL_MS in src/api/totp.ts).
export class GetTotpSetup extends Query.Service<GetTotpSetup>()(
  "ore/GetTotpSetup",
  { success: TotpSetup, error: ApiError, staleTime: "5 minutes" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/totp/setup", TotpSetup);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetSecondFactor extends Query.Service<GetSecondFactor>()(
  "ore/GetSecondFactor",
  { success: SecondFactor, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/auth/second-factor", SecondFactor);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class OwnerRepos extends Query.Service<OwnerRepos>()("ore/OwnerRepos", {
  args: { owner: Schema.String },
  success: Repos,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner }) => ore.get(`/owners/${segment(owner)}/repos`, Repos);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A user's contributions over the last year, for their profile.
export class GetContributions extends Query.Service<GetContributions>()(
  "ore/GetContributions",
  {
    args: { login: Schema.String },
    success: Contributions,
    error: ApiError,
    staleTime: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ login }) =>
        ore.get(`/users/${segment(login)}/contributions`, Contributions);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

const RepoArgs = { owner: Schema.String, name: Schema.String };
const repoPath = (owner: string, name: string) =>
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

export class GetBlame extends Query.Service<GetBlame>()("ore/GetBlame", {
  args: {
    ...RepoArgs,
    ref: Schema.optional(Schema.String),
    path: Schema.String,
  },
  success: Blame,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, ref, path }) =>
        ore.get(`${repoPath(owner, name)}/blame${query({ ref, path })}`, Blame);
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

export class SearchCode extends Query.Service<SearchCode>()("ore/SearchCode", {
  args: {
    ...RepoArgs,
    q: Schema.String,
    ref: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    case: Schema.optional(Schema.String),
  },
  success: SearchResults,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, q, ref, path, case: mode }) =>
        ore.get(
          `${repoPath(owner, name)}/search${query({ q, ref, path, case: mode })}`,
          SearchResults,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The inputs the default branch's pipeline declares (writers' run form).
export class GetCiInputs extends Query.Service<GetCiInputs>()(
  "ore/GetCiInputs",
  {
    args: RepoArgs,
    success: CiInputs,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/ci/inputs`, CiInputs);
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

// A repository's deployment environments, each with its latest deployment.
export class ListEnvironments extends Query.Service<ListEnvironments>()(
  "ore/ListEnvironments",
  {
    args: RepoArgs,
    success: Environments,
    error: ApiError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/environments`, Environments);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's GitHub import of issues and pull requests, if any.
export class GetGithubImport extends Query.Service<GetGithubImport>()(
  "ore/GetGithubImport",
  {
    args: RepoArgs,
    success: GithubImportResult,
    error: ApiError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/import/github`, GithubImportResult);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's deployments, newest first.
export class ListDeployments extends Query.Service<ListDeployments>()(
  "ore/ListDeployments",
  {
    args: RepoArgs,
    success: Deployments,
    error: ApiError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/deployments`, Deployments);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's recent CI runs, newest first.
export class ListCiRuns extends Query.Service<ListCiRuns>()("ore/ListCiRuns", {
  args: RepoArgs,
  success: CiRuns,
  error: ApiError,
  staleTime: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/ci/runs`, CiRuns);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's CI bisects, newest first.
export class ListCiBisects extends Query.Service<ListCiBisects>()(
  "ore/ListCiBisects",
  {
    args: RepoArgs,
    success: CiBisects,
    error: ApiError,
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/ci/bisects`, CiBisects);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One CI step's test reports, summarised.
export class GetCiTestReport extends Query.Service<GetCiTestReport>()(
  "ore/GetCiTestReport",
  {
    args: { ...RepoArgs, run: Schema.String, step: Schema.String },
    success: CiTestReport,
    error: ApiError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, run, step }) =>
        ore.get(
          `${repoPath(owner, name)}/ci/runs/${encodeURIComponent(run)}/steps/${encodeURIComponent(step)}/report`,
          CiTestReport,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One CI run with its steps.
export class GetCiRun extends Query.Service<GetCiRun>()("ore/GetCiRun", {
  args: { ...RepoArgs, run: Schema.String },
  success: CiRunDetail,
  error: ApiError,
  staleTime: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, run }) =>
        ore.get(
          `${repoPath(owner, name)}/ci/runs/${encodeURIComponent(run)}`,
          CiRunDetail,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's tags.
export class ListTags extends Query.Service<ListTags>()("ore/ListTags", {
  args: RepoArgs,
  success: Tags,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/tags`, Tags);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's event feed: the events after `after`, oldest first, or
// with no `after` the newest `limit`; `types` narrows it.
export class ListEvents extends Query.Service<ListEvents>()("ore/ListEvents", {
  args: {
    ...RepoArgs,
    after: Schema.optional(Schema.Number),
    limit: Schema.Number,
    types: Schema.optional(Schema.String),
  },
  success: Feed,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, after, limit, types }) =>
        ore.get(
          `${repoPath(owner, name)}/events${query({
            after: after === undefined ? undefined : String(after),
            limit: String(limit),
            types,
          })}`,
          Feed,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// First-parent history from a ref, newest first.
export class GetHistory extends Query.Service<GetHistory>()("ore/GetHistory", {
  args: {
    ...RepoArgs,
    ref: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    limit: Schema.Number,
  },
  success: History,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, ref, path, limit }) =>
        ore.get(
          `${repoPath(owner, name)}/commits${query({ ref, path, limit: String(limit) })}`,
          History,
        );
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

export class GetComparison extends Query.Service<GetComparison>()(
  "ore/GetComparison",
  {
    args: { ...RepoArgs, base: Schema.String, head: Schema.String },
    success: Comparison,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, base, head }) =>
        ore.get(
          `${repoPath(owner, name)}/compare${query({ base, head })}`,
          Comparison,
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

// A check posted on a commit, with its summary and annotations.
export class GetCheck extends Query.Service<GetCheck>()("ore/GetCheck", {
  args: {
    ...RepoArgs,
    sha: Schema.String,
    checkOwner: Schema.String,
    checkName: Schema.String,
  },
  success: Check,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, sha, checkOwner, checkName }) =>
        ore.get(
          `${repoPath(owner, name)}/commits/${segment(sha)}/checks/${segment(checkOwner)}/${segment(checkName)}`,
          Check,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A pull request's commits, oldest first.
export class GetPullCommits extends Query.Service<GetPullCommits>()(
  "ore/GetPullCommits",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: PullCommits,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(
          `${repoPath(owner, name)}/pulls/${number}/commits`,
          PullCommits,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The files a pull request changes, with their patches.
export class GetPullFiles extends Query.Service<GetPullFiles>()(
  "ore/GetPullFiles",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: PullFiles,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(`${repoPath(owner, name)}/pulls/${number}/files`, PullFiles);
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

// One review thread with all its replies, read fresh for editing.
export class GetThread extends Query.Service<GetThread>()("ore/GetThread", {
  args: { ...RepoArgs, number: Schema.Number, thread: Schema.String },
  success: Thread,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number, thread }) =>
        ore.get(
          `${repoPath(owner, name)}/pulls/${number}/threads/${encodeURIComponent(thread)}`,
          Thread,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One reply in a review thread, read fresh for editing.
export class GetThreadReply extends Query.Service<GetThreadReply>()(
  "ore/GetThreadReply",
  {
    args: {
      ...RepoArgs,
      number: Schema.Number,
      thread: Schema.String,
      comment: Schema.String,
    },
    success: ThreadReply,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number, thread, comment }) =>
        ore.get(
          `${repoPath(owner, name)}/pulls/${number}/threads/${encodeURIComponent(thread)}/comments/${encodeURIComponent(comment)}`,
          ThreadReply,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One comment on an issue.
export class GetIssueComment extends Query.Service<GetIssueComment>()(
  "ore/GetIssueComment",
  {
    args: { ...RepoArgs, number: Schema.Number, comment: Schema.String },
    success: Comment,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number, comment }) =>
        ore.get(
          `${repoPath(owner, name)}/issues/${number}/comments/${encodeURIComponent(comment)}`,
          Comment,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

const MAX_COMMENT_PAGES = 10;

// A repository's collaborators (admins only).
export class RepoCollaborators extends Query.Service<RepoCollaborators>()(
  "ore/RepoCollaborators",
  {
    args: RepoArgs,
    success: Collaborators,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/collaborators`, Collaborators);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The teams a repository grants access (admins only).
export class RepoTeams extends Query.Service<RepoTeams>()("ore/RepoTeams", {
  args: RepoArgs,
  success: RepoTeamAccess,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/teams`, RepoTeamAccess);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's branch and tag rules.
export class RepoBranchRules extends Query.Service<RepoBranchRules>()(
  "ore/RepoBranchRules",
  {
    args: RepoArgs,
    success: BranchRules,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/branch-rules`, BranchRules);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's CI secret names (admins).
export class RepoCiSecrets extends Query.Service<RepoCiSecrets>()(
  "ore/RepoCiSecrets",
  {
    args: RepoArgs,
    success: CiSecrets,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/ci/secrets`, CiSecrets);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's static site, for its admins.
export class RepoSite extends Query.Service<RepoSite>()("ore/RepoSite", {
  args: RepoArgs,
  success: RepoSiteInfo,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/site`, RepoSiteInfo);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's deploy keys, for its admins.
export class RepoDeployKeys extends Query.Service<RepoDeployKeys>()(
  "ore/RepoDeployKeys",
  {
    args: RepoArgs,
    success: DeployKeys,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/keys`, DeployKeys);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The npm packages linked to a repository.
export class RepoPackageList extends Query.Service<RepoPackageList>()(
  "ore/RepoPackageList",
  {
    args: RepoArgs,
    success: RepoPackages,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/packages`, RepoPackages);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's releases.
export class RepoReleases extends Query.Service<RepoReleases>()(
  "ore/RepoReleases",
  { args: RepoArgs, success: Releases, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/releases`, Releases);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One release.
export class GetRelease extends Query.Service<GetRelease>()("ore/GetRelease", {
  args: { ...RepoArgs, id: Schema.String },
  success: Release,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, id }) =>
        ore.get(
          `${repoPath(owner, name)}/releases/${encodeURIComponent(id)}`,
          Release,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's webhooks (admins).
export class RepoHooks extends Query.Service<RepoHooks>()("ore/RepoHooks", {
  args: RepoArgs,
  success: Hooks,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/hooks`, Hooks);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's push mirror (admins); 404 when none is set.
export class RepoMirror extends Query.Service<RepoMirror>()("ore/RepoMirror", {
  args: RepoArgs,
  success: Mirror,
  error: ApiError,
  // What the server settled stands: every change is a form post, which
  // reloads the page, and asking again only logs a 404 when none is set.
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/mirror`, Mirror);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// An organisation; a 404 for an owner that is a user.
export class GetOrg extends Query.Service<GetOrg>()("ore/GetOrg", {
  args: { org: Schema.String },
  success: Org,
  error: ApiError,
  // As the mirror: asking again only logs a 404 for a user's page.
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ org }) => ore.get(`/orgs/${segment(org)}`, Org);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// An organisation's members (members only).
export class ListOrgMembers extends Query.Service<ListOrgMembers>()(
  "ore/ListOrgMembers",
  {
    args: { org: Schema.String },
    success: OrgMembers,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ org }) => ore.get(`/orgs/${segment(org)}/members`, OrgMembers);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A page of an organisation's audit log (its admins only).
export class OrgAuditQuery extends Query.Service<OrgAuditQuery>()(
  "ore/OrgAudit",
  {
    args: {
      org: Schema.String,
      before: Schema.optional(Schema.String),
      actor: Schema.optional(Schema.String),
      action: Schema.optional(Schema.String),
    },
    success: AuditLog,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ org, before, actor, action }) =>
        ore.get(
          `/orgs/${segment(org)}/audit${query({ before, actor, action })}`,
          AuditLog,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// An organisation's teams (members only).
export class ListOrgTeams extends Query.Service<ListOrgTeams>()(
  "ore/ListOrgTeams",
  {
    args: { org: Schema.String },
    success: Teams,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ org }) => ore.get(`/orgs/${segment(org)}/teams`, Teams);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One team and its members (organisation members only).
export class GetTeam extends Query.Service<GetTeam>()("ore/GetTeam", {
  args: { org: Schema.String, team: Schema.String },
  success: TeamDetail,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ org, team }) =>
        ore.get(`/orgs/${segment(org)}/teams/${segment(team)}`, TeamDetail);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's labels.
export class RepoSecretScanning extends Query.Service<RepoSecretScanning>()(
  "ore/RepoSecretScanning",
  {
    args: RepoArgs,
    success: SecretScanning,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/secret-scanning`, SecretScanning);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's dependency alerts (writers).
export class RepoDependencyAlerts extends Query.Service<RepoDependencyAlerts>()(
  "ore/RepoDependencyAlerts",
  {
    args: RepoArgs,
    success: DependencyAlerts,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/dependency-alerts`, DependencyAlerts);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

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

// The viewer's gists, public and secret. Never cached: a save from the
// editor lands on these, which must show it.
export class ListMyGists extends Query.Service<ListMyGists>()(
  "ore/ListMyGists",
  { success: GistList, error: ApiError, staleTime: "0 millis" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/gists", GistList);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A user's gists: public ones, or all of them for the user.
export class ListUserGists extends Query.Service<ListUserGists>()(
  "ore/ListUserGists",
  {
    args: { login: Schema.String },
    success: GistList,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ login }) =>
        ore.get(`/users/${encodeURIComponent(login)}/gists`, GistList);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetGist extends Query.Service<GetGist>()("ore/GetGist", {
  args: {
    login: Schema.String,
    id: Schema.String,
    version: Schema.optional(Schema.Number),
  },
  success: Gist,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ login, id, version }) =>
        ore.get(
          `/gists/${encodeURIComponent(login)}/${encodeURIComponent(id)}${query({ version: version?.toString() })}`,
          Gist,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's wiki pages. Never cached: a save from the editor lands
// on these, which must show it.
export class ListWikiPages extends Query.Service<ListWikiPages>()(
  "ore/ListWikiPages",
  {
    args: RepoArgs,
    success: WikiPages,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name }) =>
        ore.get(`${repoPath(owner, name)}/wiki`, WikiPages);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetWikiPage extends Query.Service<GetWikiPage>()(
  "ore/GetWikiPage",
  {
    args: {
      ...RepoArgs,
      page: Schema.String,
      version: Schema.optional(Schema.Number),
    },
    success: WikiPage,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, page, version }) =>
        ore.get(
          `${repoPath(owner, name)}/wiki/${encodeURIComponent(page)}${query({ version: version?.toString() })}`,
          WikiPage,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetWikiHistory extends Query.Service<GetWikiHistory>()(
  "ore/GetWikiHistory",
  {
    args: { ...RepoArgs, page: Schema.String },
    success: WikiHistory,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, page }) =>
        ore.get(
          `${repoPath(owner, name)}/wiki/${encodeURIComponent(page)}/history`,
          WikiHistory,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's discussions, newest first.
export class ListDiscussions extends Query.Service<ListDiscussions>()(
  "ore/ListDiscussions",
  {
    args: {
      ...RepoArgs,
      category: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      answered: Schema.optional(Schema.String),
      before: Schema.optional(Schema.Number),
    },
    success: Discussions,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, category, state, answered, before }) =>
        ore.get(
          `${repoPath(owner, name)}/discussions${query({
            category,
            state,
            answered,
            before: before?.toString(),
          })}`,
          Discussions,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

export class GetDiscussion extends Query.Service<GetDiscussion>()(
  "ore/GetDiscussion",
  {
    args: { ...RepoArgs, number: Schema.Number },
    success: Discussion,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number }) =>
        ore.get(`${repoPath(owner, name)}/discussions/${number}`, Discussion);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A page of a discussion's top-level comments, each with its replies.
export class GetDiscussionComments extends Query.Service<GetDiscussionComments>()(
  "ore/GetDiscussionComments",
  {
    args: {
      ...RepoArgs,
      number: Schema.Number,
      after: Schema.optional(Schema.String),
      thread: Schema.optional(Schema.String),
    },
    success: DiscussionComments,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, number, after, thread }) =>
        ore.get(
          `${repoPath(owner, name)}/discussions/${number}/comments${query({ after, thread })}`,
          DiscussionComments,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// Who wrote a branch's commits. Cached for a minute: it changes only
// with a push, and reading it walks up to a thousand commits.
export class GetContributors extends Query.Service<GetContributors>()(
  "ore/GetContributors",
  {
    args: { ...RepoArgs, ref: Schema.optional(Schema.String) },
    success: Contributors,
    error: ApiError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, ref }) =>
        ore.get(
          `${repoPath(owner, name)}/contributors${query({ ref })}`,
          Contributors,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's forks.
export class GetForks extends Query.Service<GetForks>()("ore/GetForks", {
  args: { ...RepoArgs, before: Schema.optional(Schema.String) },
  success: Forks,
  error: ApiError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, before }) =>
        ore.get(`${repoPath(owner, name)}/forks${query({ before })}`, Forks);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// Public repositories, recently active or under a topic.
export class ListExplore extends Query.Service<ListExplore>()(
  "ore/ListExplore",
  {
    args: {
      topic: Schema.optional(Schema.String),
      page: Schema.optional(Schema.Number),
    },
    success: Explored,
    error: ApiError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ topic, page }) =>
        ore.get(
          `/explore${query({ topic, page: page?.toString() })}`,
          Explored,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// ore's status: refreshed by the page every 30 seconds while open.
export class GetStatus extends Query.Service<GetStatus>()("ore/GetStatus", {
  success: StatusReport,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/status", StatusReport);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// Search across ore: repositories, or issues and pull requests.
export class SearchSite extends Query.Service<SearchSite>()("ore/SearchSite", {
  args: {
    q: Schema.String,
    type: Schema.String,
    before: Schema.optional(Schema.Number),
    offset: Schema.optional(Schema.Number),
  },
  success: SiteSearch,
  error: ApiError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ q, type, before, offset }) =>
        ore.get(
          `/search${query({ q, type, before: before?.toString(), offset: offset?.toString() })}`,
          SiteSearch,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The signed-in viewer's starred repositories.
export class ListStarred extends Query.Service<ListStarred>()(
  "ore/ListStarred",
  {
    args: { before: Schema.optional(Schema.String) },
    success: Starred,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ before }) =>
        ore.get(`/user/starred${query({ before })}`, Starred);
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

// The signed-in viewer's notifications.
export class ListNotifications extends Query.Service<ListNotifications>()(
  "ore/ListNotifications",
  {
    success: Notifications,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/notifications", Notifications);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// The signed-in viewer's work: issues and pull requests they opened, are
// assigned to or are asked to review.
export class ListWork extends Query.Service<ListWork>()("ore/ListWork", {
  args: {
    kind: Schema.optional(Schema.String),
    role: Schema.optional(Schema.String),
    state: Schema.optional(Schema.String),
    before: Schema.optional(Schema.String),
  },
  success: Work,
  error: ApiError,
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ kind, role, state, before }) =>
        ore.get(`/user/work${query({ kind, role, state, before })}`, Work);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A repository's project boards (open, closed or all).
export class RepoProjects extends Query.Service<RepoProjects>()(
  "ore/RepoProjects",
  {
    args: { ...RepoArgs, state: Schema.String },
    success: Projects,
    error: ApiError,
    staleTime: "15 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, state }) =>
        ore.get(
          `${repoPath(owner, name)}/projects${query({ state })}`,
          Projects,
        );
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// One project board, its cards with their issues' and pull requests'
// titles and states.
export class GetProject extends Query.Service<GetProject>()("ore/GetProject", {
  args: { ...RepoArgs, id: Schema.String },
  success: Project,
  error: ApiError,
  staleTime: "5 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ owner, name, id }) =>
        ore.get(
          `${repoPath(owner, name)}/projects/${encodeURIComponent(id)}`,
          Project,
        );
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
