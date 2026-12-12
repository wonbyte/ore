// The web UI's pages. The union has its own module because pages build
// links from it and App imports the pages. Paths the Worker answers
// itself (/api, /admin, /health, git's /<owner>/<name>.git/...) never
// reach the UI, and owner names that would clash with these paths are
// reserved (RESERVED_OWNER_NAMES).

import { Schema } from "effect";
import { Route } from "effect/ui";
import { DISCUSSION_CATEGORIES } from "../catalog/limits";

const repo = { owner: Schema.String, name: Schema.String };
const numbered = {
  ...repo,
  number: Schema.FiniteFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 999_999_999 }),
  ),
};
// A state the API does not accept decodes as absent, and the Router drops
// it from the URL.
// `before` pages a list back from a number, as the API does.
const before = {
  before: Schema.optional(
    Schema.FiniteFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: 999_999_999 }),
    ),
  ),
};
const pullState = {
  state: Schema.optional(Schema.Literals(["open", "closed", "merged", "all"])),
  ...before,
  // Filters, as the API takes them: an author's login and a base branch.
  author: Schema.optional(Schema.String),
  base: Schema.optional(Schema.String),
};
const issueState = {
  state: Schema.optional(Schema.Literals(["open", "closed", "all"])),
  ...before,
  // Filters, as the API takes them: label names (all of them, separated
  // by commas), an assignee's login, an author's and a milestone's title.
  labels: Schema.optional(Schema.String),
  assignee: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  milestone: Schema.optional(Schema.String),
};

// A refused form comes back with an error code (src/api/forms.ts).
const formResult = { error: Schema.optional(Schema.String) };

export const AppRoute = Route.union({
  Home: Route.make("/", {
    search: { ...formResult, done: Schema.optional(Schema.String) },
  }),
  Login: Route.make("/login", {
    search: {
      error: Schema.optional(Schema.String),
      next: Schema.optional(Schema.String),
    },
  }),
  // Joining with an invitation, or with GitHub when sign-up is open.
  Join: Route.make("/join", {
    search: { error: Schema.optional(Schema.String) },
  }),
  // The second factor of a sign-in, when two-factor is on.
  LoginVerify: Route.make("/login/verify", {
    search: {
      error: Schema.optional(Schema.String),
      next: Schema.optional(Schema.String),
    },
  }),
  Settings: Route.make("/settings", {
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  OrgMembers: Route.make("/settings/orgs/:org", {
    params: { org: Schema.String },
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  // An organisation's audit log (its admins only).
  OrgAudit: Route.make("/settings/orgs/:org/audit", {
    params: { org: Schema.String },
    search: {
      // An opaque cursor: the previous page's `next`.
      before: Schema.optional(Schema.String),
      actor: Schema.optional(Schema.String),
      action: Schema.optional(Schema.String),
    },
  }),
  // An agent's quotas and what it did (its owner, site administrators
  // and the agent itself).
  Agent: Route.make("/settings/agents/:login", {
    params: { login: Schema.String },
    search: {
      // An opaque cursor: the previous page's `next`.
      before: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  OrgTeam: Route.make("/settings/orgs/:org/teams/:team", {
    params: { org: Schema.String, team: Schema.String },
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  // Site administration: status and users (site administrators only).
  Admin: Route.make("/settings/admin", {
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
      after: Schema.optional(Schema.String),
    },
  }),
  // The viewer's saved replies.
  SavedReplies: Route.make("/settings/replies", {
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  // The viewer's starred repositories, newest first.
  Stars: Route.make("/settings/stars", {
    // An opaque cursor: the previous page's `next`.
    search: { before: Schema.optional(Schema.String) },
  }),
  // The viewer's notifications.
  Notifications: Route.make("/settings/notifications"),
  // The viewer's issues and pull requests across repositories.
  Work: Route.make("/work", {
    search: {
      kind: Schema.optional(Schema.Literals(["issue", "pull"])),
      role: Schema.optional(
        Schema.Literals(["author", "assignee", "reviewer"]),
      ),
      state: Schema.optional(Schema.Literals(["open", "closed"])),
      before: Schema.optional(Schema.String),
    },
  }),
  // Public repositories: recently active, or under a topic.
  Explore: Route.make("/explore", {
    search: {
      topic: Schema.optional(Schema.String),
      page: Schema.optional(
        Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
      ),
    },
  }),
  // ore's status (src/status.ts).
  Status: Route.make("/status"),
  // Search across ore (src/api/sitesearch.ts).
  SiteSearch: Route.make("/search", {
    search: {
      q: Schema.optional(Schema.String),
      type: Schema.optional(
        Schema.Literals(["repositories", "issues", "code"]),
      ),
      before: Schema.optional(
        Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
      ),
      // Where a page of indexed results starts: the cursor the page
      // before gave.
      offset: Schema.optional(Schema.String),
    },
  }),
  // Gists (src/api/gists.ts): the viewer's, a new one, a user's, one
  // gist (now or at a kept version), its editor and its revisions.
  Gists: Route.make("/gists", {
    search: { done: Schema.optional(Schema.String) },
  }),
  GistNew: Route.make("/gists/new", { search: formResult }),
  UserGists: Route.make("/gists/:login", {
    params: { login: Schema.String },
    search: { done: Schema.optional(Schema.String) },
  }),
  Gist: Route.make("/gists/:login/:id", {
    params: { login: Schema.String, id: Schema.String },
    search: {
      version: Schema.optional(
        Schema.FiniteFromString.check(
          Schema.isInt(),
          Schema.isBetween({ minimum: 1, maximum: 999_999_999 }),
        ),
      ),
      ...formResult,
    },
  }),
  GistEdit: Route.make("/gists/:login/:id/edit", {
    params: { login: Schema.String, id: Schema.String },
    search: formResult,
  }),
  GistRevisions: Route.make("/gists/:login/:id/revisions", {
    params: { login: Schema.String, id: Schema.String },
  }),
  Owner: Route.make("/:owner", { params: { owner: Schema.String } }),
  Repo: Route.make("/:owner/:name", { params: repo }),
  Tree: Route.make("/:owner/:name/tree", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
    },
  }),
  Blob: Route.make("/:owner/:name/blob", {
    params: repo,
    // `error` is a refused delete; `symbol` a name whose definitions and
    // uses to show (code navigation).
    search: {
      ref: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      symbol: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  // Searching a repository's files.
  Search: Route.make("/:owner/:name/search", {
    params: repo,
    search: {
      q: Schema.optional(Schema.String),
      ref: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      case: Schema.optional(Schema.String),
    },
  }),
  // Who last changed each line of a file.
  Blame: Route.make("/:owner/:name/blame", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
    },
  }),
  // Editing a file on a branch (`ref`, the default branch when absent),
  // or writing a new one under `dir`; `error` is a refused save.
  FileEdit: Route.make("/:owner/:name/edit", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  // The browser workspace on a branch (`ref`): `dir` listed, `path` open;
  // `done` is the commit just made.
  Workspace: Route.make("/:owner/:name/workspace", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      dir: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      new: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  FileNew: Route.make("/:owner/:name/new", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      dir: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  // Uploading files to a directory (`dir`) of a branch (`ref`, the
  // default branch when absent); `error` is a refused upload.
  FileUpload: Route.make("/:owner/:name/upload", {
    params: repo,
    search: {
      ref: Schema.optional(Schema.String),
      dir: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  Stargazers: Route.make("/:owner/:name/stargazers", {
    params: repo,
    // An opaque cursor: the previous page's `next`.
    search: { before: Schema.optional(Schema.String) },
  }),
  Packages: Route.make("/:owner/:name/packages", { params: repo }),
  Insights: Route.make("/:owner/:name/insights", {
    params: repo,
    search: { ref: Schema.optional(Schema.String) },
  }),
  // Discussions: the list (by category, state, answered), a new one, one
  // discussion (`after` pages its comments) and its editor.
  Discussions: Route.make("/:owner/:name/discussions", {
    params: repo,
    search: {
      category: Schema.optional(Schema.Literals(DISCUSSION_CATEGORIES)),
      state: Schema.optional(Schema.Literals(["open", "closed"])),
      answered: Schema.optional(Schema.Literals(["true", "false"])),
      ...before,
    },
  }),
  DiscussionNew: Route.make("/:owner/:name/discussions/new", {
    params: repo,
    search: {
      ...formResult,
      category: Schema.optional(Schema.Literals(DISCUSSION_CATEGORIES)),
      title: Schema.optional(Schema.String),
    },
  }),
  Discussion: Route.make("/:owner/:name/discussions/:number", {
    params: numbered,
    search: {
      ...formResult,
      after: Schema.optional(Schema.String),
      // One thread with all its replies.
      thread: Schema.optional(Schema.String),
    },
  }),
  DiscussionEdit: Route.make("/:owner/:name/discussions/:number/edit", {
    params: numbered,
    search: formResult,
  }),
  // The wiki: its home page (or its list of pages), a new page, a page
  // (now or at a kept version), its editor and its history.
  Wiki: Route.make("/:owner/:name/wiki", {
    params: repo,
    search: { done: Schema.optional(Schema.String) },
  }),
  WikiNew: Route.make("/:owner/:name/wiki/new", {
    params: repo,
    search: { ...formResult, title: Schema.optional(Schema.String) },
  }),
  WikiPage: Route.make("/:owner/:name/wiki/:page", {
    params: { ...repo, page: Schema.String },
    search: {
      version: Schema.optional(
        Schema.FiniteFromString.check(
          Schema.isInt(),
          Schema.isBetween({ minimum: 1, maximum: 999_999_999 }),
        ),
      ),
      ...formResult,
    },
  }),
  WikiEdit: Route.make("/:owner/:name/wiki/:page/edit", {
    params: { ...repo, page: Schema.String },
    search: formResult,
  }),
  WikiHistory: Route.make("/:owner/:name/wiki/:page/history", {
    params: { ...repo, page: Schema.String },
  }),
  Forks: Route.make("/:owner/:name/forks", {
    params: repo,
    // An opaque cursor: the previous page's `next`.
    search: { before: Schema.optional(Schema.String) },
  }),
  // Forking the repository; `error` is a refused fork.
  RepoFork: Route.make("/:owner/:name/fork", {
    params: repo,
    search: { error: Schema.optional(Schema.String) },
  }),
  // A new repository from this template; `error` is a refused one.
  RepoGenerate: Route.make("/:owner/:name/generate", {
    params: repo,
    search: { error: Schema.optional(Schema.String) },
  }),
  Commits: Route.make("/:owner/:name/commits", {
    params: repo,
    // `from` names the ref an older page started from.
    search: {
      ref: Schema.optional(Schema.String),
      from: Schema.optional(Schema.String),
      // Only the commits that changed this file or directory.
      path: Schema.optional(Schema.String),
    },
  }),
  Compare: Route.make("/:owner/:name/compare", {
    params: repo,
    // Branch or tag names, or full commit ids; `error` is a refused
    // pull request opened from the page.
    search: {
      base: Schema.optional(Schema.String),
      head: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    },
  }),
  // `sha` is a full commit id; the API answers 404 for anything else.
  Commit: Route.make("/:owner/:name/commit/:sha", {
    params: { ...repo, sha: Schema.String },
  }),
  Check: Route.make(
    "/:owner/:name/commits/:sha/checks/:checkOwner/:checkName",
    {
      params: {
        ...repo,
        sha: Schema.String,
        checkOwner: Schema.String,
        checkName: Schema.String,
      },
    },
  ),
  Branches: Route.make("/:owner/:name/branches", {
    params: repo,
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  // `before` pages back from a feed sequence number; `type` narrows it.
  Activity: Route.make("/:owner/:name/activity", {
    params: repo,
    search: {
      ...before,
      type: Schema.optional(
        Schema.Literals(["push", "pull_request", "issue", "check"]),
      ),
    },
  }),
  CiRuns: Route.make("/:owner/:name/ci", { params: repo, search: formResult }),
  Environments: Route.make("/:owner/:name/environments", {
    params: repo,
    search: { ...formResult, done: Schema.optional(Schema.String) },
  }),
  CiBisect: Route.make("/:owner/:name/ci/bisect", {
    params: repo,
    search: formResult,
  }),
  CiRun: Route.make("/:owner/:name/ci/:run", {
    params: { ...repo, run: Schema.String },
    search: formResult,
  }),
  CiTests: Route.make("/:owner/:name/ci/:run/tests/:step", {
    params: { ...repo, run: Schema.String, step: Schema.String },
    search: {},
  }),
  Pulls: Route.make("/:owner/:name/pulls", {
    params: repo,
    search: { ...pullState, ...formResult },
  }),
  Pull: Route.make("/:owner/:name/pulls/:number", {
    params: numbered,
    search: formResult,
  }),
  PullEdit: Route.make("/:owner/:name/pulls/:number/edit", {
    params: numbered,
    search: formResult,
  }),
  ThreadEdit: Route.make("/:owner/:name/pulls/:number/threads/:thread/edit", {
    params: { ...numbered, thread: Schema.String },
    search: formResult,
  }),
  ThreadReplyEdit: Route.make(
    "/:owner/:name/pulls/:number/threads/:thread/comments/:comment/edit",
    {
      params: { ...numbered, thread: Schema.String, comment: Schema.String },
      search: formResult,
    },
  ),
  PullCommits: Route.make("/:owner/:name/pulls/:number/commits", {
    params: numbered,
  }),
  // `path`, `line` and `side` pick the line a new thread goes on.
  PullFiles: Route.make("/:owner/:name/pulls/:number/files", {
    params: numbered,
    search: {
      path: Schema.optional(Schema.String),
      line: Schema.optional(
        Schema.FiniteFromString.check(
          Schema.isInt(),
          Schema.isBetween({ minimum: 1, maximum: 10_000_000 }),
        ),
      ),
      side: Schema.optional(Schema.Literals(["new", "old"])),
      ...formResult,
    },
  }),
  Issues: Route.make("/:owner/:name/issues", {
    params: repo,
    search: { ...issueState, ...formResult },
  }),
  Releases: Route.make("/:owner/:name/releases", {
    params: repo,
    search: { ...formResult, done: Schema.optional(Schema.String) },
  }),
  // Before Release, which would take "new" for an id.
  NewRelease: Route.make("/:owner/:name/releases/new", {
    params: repo,
    search: formResult,
  }),
  Release: Route.make("/:owner/:name/releases/:id", {
    params: { ...repo, id: Schema.String },
    search: { ...formResult, done: Schema.optional(Schema.String) },
  }),
  // Project boards, open or closed, and one board; `error` and `done`
  // are from their forms.
  Projects: Route.make("/:owner/:name/projects", {
    params: repo,
    search: {
      state: Schema.optional(Schema.Literals(["open", "closed"])),
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  Project: Route.make("/:owner/:name/projects/:id", {
    params: { ...repo, id: Schema.String },
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  // Milestones, open or closed; `error` and `done` are from its forms.
  Milestones: Route.make("/:owner/:name/milestones", {
    params: repo,
    search: {
      state: Schema.optional(Schema.Literals(["open", "closed"])),
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  Labels: Route.make("/:owner/:name/labels", {
    params: repo,
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  Issue: Route.make("/:owner/:name/issues/:number", {
    params: numbered,
    search: formResult,
  }),
  IssueEdit: Route.make("/:owner/:name/issues/:number/edit", {
    params: numbered,
    search: formResult,
  }),
  IssueCommentEdit: Route.make(
    "/:owner/:name/issues/:number/comments/:comment/edit",
    { params: { ...numbered, comment: Schema.String }, search: formResult },
  ),
  // Secret scanning: `allow` is the fingerprint a refused push linked.
  Security: Route.make("/:owner/:name/security", {
    params: repo,
    search: {
      allow: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  RepoSettings: Route.make("/:owner/:name/settings", {
    params: repo,
    search: {
      error: Schema.optional(Schema.String),
      done: Schema.optional(Schema.String),
    },
  }),
  GithubImport: Route.make("/:owner/:name/settings/import", {
    params: repo,
    search: { ...formResult, done: Schema.optional(Schema.String) },
  }),
  RepoDelete: Route.make("/:owner/:name/delete", {
    params: repo,
    search: formResult,
  }),
  NotFound: Route.make("/*"),
});
export type AppRoute = typeof AppRoute.Type;
