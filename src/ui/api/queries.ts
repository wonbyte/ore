// The API's queries the App does not prefetch (those are in ./base.ts):
// in a chunk the pages load, not in the bundle every page waits for.

import { Effect, Layer, Schema } from "effect";
import { Query } from "effect/ui";
import {
  StatusReport,
  ApiError,
  AuthProviders,
  Invites,
  AdminStatus,
  AdminUsers,
  EmailSettings,
  Blame,
  SearchResults,
  GithubLink,
  Comment,
  PullCommits,
  PullFiles,
  BranchRules,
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
  Comparison,
  Contributors,
  Gist,
  GistList,
  WikiHistory,
  WikiPage,
  WikiPages,
  Forks,
  Starred,
  Notifications,
  Work,
  Project,
  Projects,
  Check,
  Feed,
  Tags,
  Collaborators,
  RepoTeamAccess,
  TeamDetail,
  Teams,
  SecretScanning,
  DependencyAlerts,
  Explored,
  Featured,
  SiteSearch,
  OAuthGrants,
  Tokens,
  SavedReplies,
  SshKeys,
  Passkeys,
  TwoFactor,
  TotpSetup,
  SecondFactor,
  Thread,
  ThreadReply,
  Repos,
  Contributions,
  Org,
  OrgMembers,
  AuditLog,
  AgentActivity,
  AgentQuotas,
  Discussions,
  Discussion,
  DiscussionComments,
} from "../domain";

import { Ore, segment, query, RepoArgs, repoPath } from "./base";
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

// The apps the signed-in user connected over OAuth.
export class ListOAuthGrants extends Query.Service<ListOAuthGrants>()(
  "ore/ListOAuthGrants",
  {
    success: OAuthGrants,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/user/oauth-grants", OAuthGrants);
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

// An agent's quotas and their use (its owner, site administrators and
// the agent itself).
export class AgentQuotasQuery extends Query.Service<AgentQuotasQuery>()(
  "ore/AgentQuotas",
  {
    args: { login: Schema.String },
    success: AgentQuotas,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ login }) =>
        ore.get(`/users/${segment(login)}/quotas`, AgentQuotas);
    }),
  ).pipe(Layer.provide(Ore.layer));
}

// A page of what an agent did, newest first.
export class AgentActivityQuery extends Query.Service<AgentActivityQuery>()(
  "ore/AgentActivity",
  {
    args: { login: Schema.String, before: Schema.optional(Schema.String) },
    success: AgentActivity,
    error: ApiError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return ({ login, before }) =>
        ore.get(
          `/users/${segment(login)}/activity${query({ before })}`,
          AgentActivity,
        );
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

// The repositories the front page offers visitors.
export class ListFeatured extends Query.Service<ListFeatured>()(
  "ore/ListFeatured",
  {
    success: Featured,
    error: ApiError,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const ore = yield* Ore;
      return () => ore.get("/featured", Featured);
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
    offset: Schema.optional(Schema.String),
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
          `/search${query({ q, type, before: before?.toString(), offset })}`,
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
