// What the web UI reads from ore's JSON API, as Schemas. Each names only
// the fields the pages show; the API's other fields are ignored when a
// response is decoded.
//
// This file holds the schemas the bundle's queries decode (../api/base.ts)
// and what they are built from; the rest are in ./more.ts, a chunk the
// pages load. Pages import both through ../domain.ts.

import { Schema } from "effect";

export const User = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
});
export type User = typeof User.Type;

export const Me = Schema.Struct({ user: User });

// The signed-in browser's session: what forms need to write.
export const SessionInfo = Schema.Struct({
  login: Schema.String,
  scope: Schema.String,
  // The human an agent's session acts for.
  owner: Schema.optional(Schema.String),
  csrf: Schema.String,
});

export const Branch = Schema.Struct({
  name: Schema.String,
  oid: Schema.String,
  default: Schema.Boolean,
  // The tip's latest CI run; a run that never started has no id.
  ci: Schema.optional(
    Schema.Struct({
      id: Schema.NullOr(Schema.String),
      status: Schema.String,
      error: Schema.optional(Schema.String),
    }),
  ),
});
export const Branches = Schema.Struct({
  defaultBranch: Schema.String,
  branches: Schema.Array(Branch),
});

export const Repo = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  description: Schema.String,
  visibility: Schema.String,
  defaultBranch: Schema.String,
  cloneUrl: Schema.String,
  // Present while git over SSH is on.
  sshUrl: Schema.optional(Schema.String),
  // The viewer's role, after their session's scope cap.
  yourRole: Schema.optional(Schema.String),
  // active, or (shown to admins only) importing or import_failed.
  state: Schema.optional(Schema.String),
  import: Schema.optional(
    Schema.Struct({
      url: Schema.String,
      branch: Schema.NullOr(Schema.String),
      startedAt: Schema.String,
      failure: Schema.optional(Schema.String),
    }),
  ),
  // "owner/name" of the repository a fork was copied from.
  forkedFrom: Schema.optional(Schema.String),
  // A template others may generate repositories from.
  template: Schema.optional(Schema.Boolean),
  // "owner/name" of the template it was generated from, when readable.
  generatedFrom: Schema.optional(Schema.String),
  // Words it is about; each links to the explore page.
  topics: Schema.optional(Schema.Array(Schema.String)),
  // Issue numbers pinned above the issues list, in order.
  pinnedIssues: Schema.optional(Schema.Array(Schema.Number)),
  // Its static site's address, while one is served.
  site: Schema.optional(Schema.NullOr(Schema.String)),
  // Whether this install runs CI: false without ore-ci.
  ci: Schema.optional(Schema.Boolean),
  // Present while archived (read-only for everyone).
  archived: Schema.optional(
    Schema.Struct({ at: Schema.String, by: Schema.String }),
  ),
  // Set by the UI, not the API: an archived repository's yourRole reads
  // as "read" so no page offers a write, and this keeps the role the
  // viewer really has (its admins still see Settings, to unarchive).
  archivedRole: Schema.optional(Schema.String),
});
export type Repo = typeof Repo.Type;

export const TreeEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.String,
});
export type TreeEntry = typeof TreeEntry.Type;

export const Tree = Schema.Struct({
  ref: Schema.String,
  // Whether the ref is a branch (files are written only to branches).
  branch: Schema.Boolean,
  // Null for the root of a repository with nothing pushed yet.
  commit: Schema.NullOr(Schema.String),
  path: Schema.String,
  entries: Schema.Array(TreeEntry),
});
export type Tree = typeof Tree.Type;

export const Blob = Schema.Struct({
  ref: Schema.String,
  branch: Schema.Boolean,
  commit: Schema.String,
  path: Schema.String,
  // The blob's id: what an edit says it changed.
  oid: Schema.String,
  // Its git mode: only regular files (100644, 100755) are written.
  mode: Schema.String,
  type: Schema.String,
  size: Schema.NullOr(Schema.Number),
  binary: Schema.NullOr(Schema.Boolean),
  text: Schema.optional(Schema.String),
  tooLarge: Schema.optional(Schema.Boolean),
});
export type Blob = typeof Blob.Type;

// Where a name is defined and used (GET .../symbols).
export const SymbolLine = {
  path: Schema.String,
  line: Schema.Number,
  text: Schema.String,
};
export const Symbols = Schema.Struct({
  name: Schema.String,
  ref: Schema.String,
  commit: Schema.String,
  // Found in the code index, which holds this commit; false: not looked.
  indexed: Schema.Boolean,
  definitions: Schema.Array(
    Schema.Struct({ ...SymbolLine, kind: Schema.String }),
  ),
  references: Schema.Array(Schema.Struct(SymbolLine)),
  truncated: Schema.Boolean,
});
export type Symbols = typeof Symbols.Type;

export const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export const Labels = Schema.Struct({ labels: Schema.Array(Label) });

// A repository's issue and pull request templates (src/api/templates.ts).
export const Template = Schema.Struct({
  path: Schema.String,
  body: Schema.String,
});
export const Templates = Schema.Struct({
  issue: Schema.NullOr(Template),
  pull: Schema.NullOr(Template),
});

// Who reacted with each reaction (src/reactions.ts).
export const ReactionsField = Schema.Record(
  Schema.String,
  Schema.Array(Schema.String),
);

// Where a transferred issue went or came from, for readers of that
// repository.
export const IssuePlace = Schema.Struct({
  owner: Schema.String,
  name: Schema.String,
  number: Schema.Number,
});

// Where a record brought over from GitHub came from (src/imports/github.ts).
export const ImportedFrom = Schema.Struct({
  url: Schema.String,
  author: Schema.String,
  state: Schema.optional(Schema.String),
});
export type ImportedFrom = typeof ImportedFrom.Type;

// Who an agent's work was done for, and the session it named
// (src/catalog/agents.ts); absent on a person's.
export const Provenance = Schema.Struct({
  owner: Schema.String,
  session: Schema.optional(Schema.String),
});
export type Provenance = typeof Provenance.Type;

export const Issue = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
  provenance: Schema.optional(Provenance),
  // Moved to another repository: it takes no more writes.
  transferred: Schema.optional(Schema.Boolean),
  transferredTo: Schema.optional(IssuePlace),
  transferredFrom: Schema.optional(IssuePlace),
  locked: Schema.optional(
    Schema.Struct({ at: Schema.String, by: Schema.String }),
  ),
  reactions: Schema.optional(ReactionsField),
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  labels: Schema.Array(Label),
  assignees: Schema.Array(Schema.String),
  comments: Schema.Number,
  createdAt: Schema.String,
  closeReason: Schema.optional(Schema.String),
  closedByPull: Schema.optional(Schema.Number),
  milestone: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        state: Schema.String,
        dueOn: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type Issue = typeof Issue.Type;

// A repository's milestones, with their issue counts.
export const Milestone = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  dueOn: Schema.NullOr(Schema.String),
  state: Schema.String,
  open: Schema.Number,
  closed: Schema.Number,
});
export type Milestone = typeof Milestone.Type;
export const Milestones = Schema.Struct({
  milestones: Schema.Array(Milestone),
});

export const Issues = Schema.Struct({
  issues: Schema.Array(Issue),
  next: Schema.NullOr(Schema.Number),
});

export const PinnedIssues = Schema.Struct({ issues: Schema.Array(Issue) });

export const Comment = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
  provenance: Schema.optional(Provenance),
  reactions: Schema.optional(ReactionsField),
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
});
export type Comment = typeof Comment.Type;

// What happened to an issue or pull request besides its comments
// (src/events/timeline.ts).
export const TimelineEntry = Schema.Struct({
  action: Schema.String,
  by: Schema.String,
  at: Schema.String,
  labels: Schema.optional(Schema.Array(Schema.String)),
  assignees: Schema.optional(Schema.Array(Schema.String)),
  milestone: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(
    Schema.Struct({ from: Schema.String, to: Schema.String }),
  ),
  reviewers: Schema.optional(Schema.Array(Schema.String)),
  teams: Schema.optional(Schema.Array(Schema.String)),
  pull: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
});
export type TimelineEntry = typeof TimelineEntry.Type;

export const Timeline = Schema.Struct({
  events: Schema.Array(TimelineEntry),
});

export const Comments = Schema.Struct({
  comments: Schema.Array(Comment),
  next: Schema.NullOr(Schema.String),
});

// A check on a commit: ore's own CI (ore/ci) or one posted through the
// checks API (<login>/<name>).
export const CheckSummary = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  conclusion: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
  // False for a required check whose poster can no longer write.
  counted: Schema.optional(Schema.Boolean),
});
export type CheckSummary = typeof CheckSummary.Type;

// A pull request in a stack, as the stack strip names it.
export const StackPull = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  base: Schema.String,
  draft: Schema.optional(Schema.Boolean),
});

export const Pull = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
  provenance: Schema.optional(Provenance),
  locked: Schema.optional(
    Schema.Struct({ at: Schema.String, by: Schema.String }),
  ),
  reactions: Schema.optional(ReactionsField),
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.String,
  author: Schema.String,
  base: Schema.String,
  head: Schema.String,
  // "owner/name" of the fork the head branch is in, if it is in one.
  headRepo: Schema.optional(Schema.String),
  // Not ready for review: it cannot merge until it is marked ready.
  draft: Schema.optional(Schema.Boolean),
  // Set to merge on its own once nothing blocks it.
  autoMerge: Schema.optional(
    Schema.Struct({ by: Schema.String, method: Schema.String }),
  ),
  // The base merges through a queue: the pull request's place in line
  // (1 is first) once it joined, and whether its test is running.
  mergeQueue: Schema.optional(
    Schema.Struct({
      position: Schema.optional(Schema.Number),
      testing: Schema.optional(Schema.Boolean),
    }),
  ),
  // Stacked pull requests: those it is stacked on (the bottom of the
  // stack first) and those stacked on it, while it is open.
  stack: Schema.optional(
    Schema.Struct({
      below: Schema.Array(StackPull),
      above: Schema.Array(StackPull),
    }),
  ),
  createdAt: Schema.String,
  commits: Schema.optional(Schema.Number),
  // Users asked to review it who have not reviewed since.
  reviewers: Schema.optional(Schema.Array(Schema.String)),
  // The owning organisation's teams (slugs) asked to review.
  teamReviewers: Schema.optional(Schema.Array(Schema.String)),
  // How many commits of the base the head lacks, and where they forked.
  behindBy: Schema.optional(Schema.Number),
  mergeBase: Schema.optional(Schema.NullOr(Schema.String)),
  mergeable: Schema.optional(Schema.Struct({ state: Schema.String })),
  // The head branch's commit now, which a merge form names so a push
  // since the page loaded is not merged unseen; null when it is gone.
  headSha: Schema.optional(Schema.NullOr(Schema.String)),
  // The human who owns an agent author.
  authorOwner: Schema.optional(Schema.String),
  reviewDecision: Schema.optional(Schema.String),
  // Each blocker is described with src/api/blockers.ts's describeBlocker.
  blockers: Schema.optional(Schema.Array(Schema.Unknown)),
  // The head branch's latest CI run (no id for one that never started).
  ci: Schema.optional(
    Schema.Struct({ id: Schema.NullOr(Schema.String), status: Schema.String }),
  ),
  // The latest merge preview: CI on the merge of the head into the base.
  preview: Schema.optional(
    Schema.Struct({
      at: Schema.String,
      by: Schema.String,
      stale: Schema.Boolean,
      commit: Schema.optional(Schema.String),
      conflicts: Schema.optional(Schema.Array(Schema.String)),
      error: Schema.optional(Schema.String),
      ci: Schema.optional(
        Schema.Struct({
          id: Schema.NullOr(Schema.String),
          status: Schema.String,
        }),
      ),
    }),
  ),
  // The head commit's checks, and which the base branch's rules require.
  checks: Schema.optional(Schema.Array(CheckSummary)),
  requirements: Schema.optional(
    Schema.Struct({ checks: Schema.Array(Schema.String) }),
  ),
});
export type Pull = typeof Pull.Type;

// What a commit's signature shows (src/api/signatures.ts): absent for an
// unsigned commit, and in a list for one not yet read.
export const Verification = Schema.Struct({
  verified: Schema.Boolean,
  reason: Schema.String,
  format: Schema.String,
  signer: Schema.optional(Schema.String),
  keyType: Schema.optional(Schema.String),
  fingerprint: Schema.optional(Schema.String),
});
export type Verification = typeof Verification.Type;

export const Commit = Schema.Struct({
  hash: Schema.String,
  message: Schema.String,
  author: Schema.Struct({ name: Schema.String }),
  authoredAt: Schema.Number,
  parents: Schema.Array(Schema.String),
  verification: Schema.optional(Verification),
});
export type Commit = typeof Commit.Type;
export const PullFile = Schema.Struct({
  path: Schema.String,
  status: Schema.String,
  additions: Schema.optional(Schema.Number),
  deletions: Schema.optional(Schema.Number),
  patch: Schema.optional(Schema.String),
  // too_large, binary, submodule or unavailable.
  patchOmitted: Schema.optional(Schema.String),
  // Its blobs before and after (absent on the side where it does not
  // exist): what an image diff shows.
  oldOid: Schema.optional(Schema.String),
  newOid: Schema.optional(Schema.String),
  // Its code owners under the base branch's CODEOWNERS (pull requests).
  owners: Schema.optional(Schema.Array(Schema.String)),
});
export type PullFile = typeof PullFile.Type;
// One commit with the changes it made to its first parent.
export const CommitDetail = Schema.Struct({
  commit: Schema.Struct({
    ...Commit.fields,
    committer: Schema.Struct({ name: Schema.String }),
  }),
  files: Schema.Array(PullFile),
  truncated: Schema.Boolean,
  verification: Schema.optional(Verification),
  // Its first parent is not stored (a shallow history's oldest commit).
  parentMissing: Schema.optional(Schema.Boolean),
  // Its ore/ci run (no id for one that never started).
  ci: Schema.optional(
    Schema.Struct({ id: Schema.NullOr(Schema.String), status: Schema.String }),
  ),
});
export const CommitChecks = Schema.Struct({
  sha: Schema.String,
  checks: Schema.Array(CheckSummary),
});

export const Review = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  provenance: Schema.optional(Provenance),
  verdict: Schema.String,
  commit: Schema.String,
  at: Schema.String,
  body: Schema.String,
  // Set when an admin dismissed it: it no longer counts.
  dismissal: Schema.optional(
    Schema.Struct({
      by: Schema.String,
      at: Schema.String,
      reason: Schema.String,
    }),
  ),
});
export const Reviews = Schema.Struct({ reviews: Schema.Array(Review) });

export const ThreadReply = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  provenance: Schema.optional(Provenance),
  body: Schema.String,
  at: Schema.String,
});

export const Thread = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
  provenance: Schema.optional(Provenance),
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  at: Schema.String,
  // The head commit it was written against.
  commit: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  side: Schema.optional(Schema.String),
  // Set once its suggestion was committed to the head branch.
  applied: Schema.optional(Schema.Struct({ commit: Schema.String })),
  severity: Schema.optional(Schema.String),
  suggestion: Schema.optional(Schema.String),
  resolved: Schema.Boolean,
  resolvedBy: Schema.optional(Schema.String),
  replies: Schema.Array(ThreadReply),
  // Earlier replies the listing left out.
  repliesOmitted: Schema.optional(Schema.Number),
});
export type Thread = typeof Thread.Type;
export const Threads = Schema.Struct({ threads: Schema.Array(Thread) });

export const Pulls = Schema.Struct({
  pulls: Schema.Array(Pull),
  next: Schema.NullOr(Schema.Number),
});

// A failed API call: its status (0 when the call did not complete) and
// the API's reason.
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

// Who starred a repository, newest first, and whether the viewer did.
export const Stargazers = Schema.Struct({
  count: Schema.Number,
  starred: Schema.Boolean,
  stargazers: Schema.Array(Schema.String),
  next: Schema.NullOr(Schema.String),
});
export type Stargazers = typeof Stargazers.Type;

// Whether the viewer watches a repository, and how many do.
export const Subscription = Schema.Struct({
  watching: Schema.Boolean,
  watchers: Schema.Number,
});
export type Subscription = typeof Subscription.Type;

// A branch's merge queue, in order (src/api/queue.ts).
export const MergeQueue = Schema.Struct({
  branch: Schema.String,
  enabled: Schema.Boolean,
  entries: Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      title: Schema.String,
      by: Schema.String,
      at: Schema.String,
      method: Schema.String,
      state: Schema.String,
      commit: Schema.optional(Schema.String),
    }),
  ),
});
