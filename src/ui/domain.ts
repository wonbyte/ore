// What the web UI reads from ore's JSON API, as Schemas. Each names only
// the fields the pages show; the API's other fields are ignored when a
// response is decoded.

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

export const AuthProviders = Schema.Struct({
  github: Schema.Boolean,
  signup: Schema.Boolean,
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

export const Tag = Schema.Struct({
  name: Schema.String,
  // The commit it names (through an annotated tag object).
  target: Schema.String,
  annotated: Schema.Boolean,
});
export const Tags = Schema.Struct({ tags: Schema.Array(Tag) });

// A CI run as the repository's history records it, with its live status.
export const CiRun = Schema.Struct({
  // None for a run that never started (its error says why).
  id: Schema.NullOr(Schema.String),
  at: Schema.String,
  by: Schema.String,
  ref: Schema.String,
  sha: Schema.String,
  trigger: Schema.String,
  status: Schema.String,
  error: Schema.optional(Schema.String),
  failure: Schema.optional(Schema.String),
  inputs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  waiting: Schema.optional(Schema.String),
});
export type CiRun = typeof CiRun.Type;
// Deployment environments and their history (src/api/environments.ts).
export const Deployment = Schema.Struct({
  id: Schema.String,
  group: Schema.String,
  environment: Schema.String,
  ref: Schema.String,
  sha: Schema.String,
  by: Schema.String,
  at: Schema.String,
  state: Schema.String,
  run: Schema.optional(Schema.String),
  reviewedBy: Schema.optional(Schema.String),
  reviewedAt: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type Deployment = typeof Deployment.Type;
export const Deployments = Schema.Struct({
  deployments: Schema.Array(Deployment),
});
export const Environment = Schema.Struct({
  name: Schema.String,
  configured: Schema.Boolean,
  refs: Schema.Array(Schema.String),
  reviewers: Schema.Array(Schema.String),
  preventSelfReview: Schema.Boolean,
  secrets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        updatedAt: Schema.String,
        updatedBy: Schema.String,
      }),
    ),
  ),
  latest: Schema.optional(Deployment),
});
export type Environment = typeof Environment.Type;
export const Environments = Schema.Struct({
  environments: Schema.Array(Environment),
});
// A GitHub import of issues and pull requests (src/api/githubimport.ts).
export const GithubImport = Schema.Struct({
  id: Schema.String,
  source: Schema.String,
  by: Schema.String,
  startedAt: Schema.String,
  updatedAt: Schema.String,
  state: Schema.String,
  phase: Schema.String,
  page: Schema.Number,
  highest: Schema.Number,
  notBefore: Schema.optional(Schema.String),
  token: Schema.Boolean,
  counts: Schema.Struct({
    labels: Schema.Number,
    milestones: Schema.Number,
    issues: Schema.Number,
    pulls: Schema.Number,
    comments: Schema.Number,
    skipped: Schema.Number,
  }),
  finishedAt: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
export type GithubImport = typeof GithubImport.Type;
export const GithubImportResult = Schema.Struct({
  import: Schema.NullOr(GithubImport),
});
// A pipeline's inputs (src/ci/inputs.ts), for the form that starts a run.
export const CiInputs = Schema.Struct({
  ref: Schema.String,
  inputs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      default: Schema.String,
      options: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});
export type CiInputs = typeof CiInputs.Type;
export const CiRuns = Schema.Struct({ runs: Schema.Array(CiRun) });
export const CiStep = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.String,
  durationMs: Schema.optional(Schema.Number),
  cacheHit: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  output: Schema.optional(Schema.Struct({ bytes: Schema.Number })),
  report: Schema.optional(Schema.Struct({ bytes: Schema.Number })),
  live: Schema.optional(Schema.Boolean),
});
export const CiBisect = Schema.Struct({
  id: Schema.String,
  branch: Schema.String,
  good: Schema.String,
  bad: Schema.String,
  by: Schema.String,
  at: Schema.String,
  state: Schema.String,
  culprit: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  probe: Schema.optional(
    Schema.Struct({ sha: Schema.String, run: Schema.NullOr(Schema.String) }),
  ),
  tried: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      run: Schema.NullOr(Schema.String),
      passed: Schema.Boolean,
    }),
  ),
  remaining: Schema.optional(Schema.Number),
  stepsLeft: Schema.optional(Schema.Number),
});
export type CiBisect = typeof CiBisect.Type;
export const CiBisects = Schema.Struct({ bisects: Schema.Array(CiBisect) });
export const CiTestReport = Schema.Struct({
  step: Schema.String,
  files: Schema.Number,
  tests: Schema.Number,
  passed: Schema.Number,
  failures: Schema.Number,
  errors: Schema.Number,
  skipped: Schema.Number,
  timeMs: Schema.Number,
  failed: Schema.Array(
    Schema.Struct({
      suite: Schema.String,
      name: Schema.String,
      classname: Schema.optional(Schema.String),
      file: Schema.optional(Schema.String),
      kind: Schema.String,
      message: Schema.optional(Schema.String),
      detail: Schema.optional(Schema.String),
    }),
  ),
  truncated: Schema.Boolean,
  unreadable: Schema.Array(Schema.String),
});
export type CiTestReport = typeof CiTestReport.Type;
export const CiRunDetail = Schema.Struct({
  ...CiRun.fields,
  id: Schema.String,
  steps: Schema.Array(CiStep),
});

export const Token = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  scope: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  // The token this session runs on.
  current: Schema.optional(Schema.Boolean),
});
export const Tokens = Schema.Struct({ tokens: Schema.Array(Token) });

export const SshKey = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  type: Schema.String,
  fingerprint: Schema.String,
  key: Schema.String,
  createdAt: Schema.String,
});
export const SshKeys = Schema.Struct({ keys: Schema.Array(SshKey) });

// The viewer's email address and what ore sends to it (src/api/email.ts).
export const EmailSettings = Schema.Struct({
  available: Schema.Boolean,
  address: Schema.NullOr(Schema.String),
  verifiedAt: Schema.NullOr(Schema.String),
  notify: Schema.Literals(["participating", "all", "off"]),
  pending: Schema.NullOr(
    Schema.Struct({ address: Schema.String, expiresAt: Schema.String }),
  ),
});

// The admin page (src/api/admin.ts).
export const AdminStatus = Schema.Struct({
  users: Schema.Number,
  usersMore: Schema.Boolean,
  pendingInvites: Schema.Number,
  email: Schema.NullOr(Schema.String),
  github: Schema.Boolean,
  signup: Schema.Boolean,
  ssh: Schema.NullOr(Schema.String),
  publicUrl: Schema.String,
});
export const AdminUser = Schema.Struct({
  login: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  owner: Schema.NullOr(Schema.String),
  siteAdmin: Schema.Boolean,
  createdAt: Schema.String,
  suspended: Schema.NullOr(
    Schema.Struct({ at: Schema.String, by: Schema.String }),
  ),
});
export const AdminUsers = Schema.Struct({
  users: Schema.Array(AdminUser),
  next: Schema.NullOr(Schema.String),
});

// Invitations to join ore (src/api/invites.ts), for site administrators.
export const Invite = Schema.Struct({
  id: Schema.String,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  note: Schema.NullOr(Schema.String),
  org: Schema.NullOr(
    Schema.Struct({ name: Schema.String, role: Schema.String }),
  ),
  state: Schema.Literals(["pending", "used", "expired"]),
  usedBy: Schema.NullOr(Schema.String),
  usedAt: Schema.NullOr(Schema.String),
});
export const Invites = Schema.Struct({ invites: Schema.Array(Invite) });

export const Passkey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  lastUsedAt: Schema.optional(Schema.String),
});
export const Passkeys = Schema.Struct({
  passkeys: Schema.Array(Passkey),
  required: Schema.Boolean,
});

export const TwoFactor = Schema.Struct({
  required: Schema.Boolean,
  passkeys: Schema.Number,
  totp: Schema.NullOr(Schema.Struct({ createdAt: Schema.String })),
  recoveryCodes: Schema.Number,
});
export const TotpSetup = Schema.Struct({
  secret: Schema.String,
  uri: Schema.String,
  setup: Schema.String,
});
export const SecondFactor = Schema.Struct({
  passkey: Schema.Boolean,
  code: Schema.Boolean,
});

export const SavedReply = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export const SavedReplies = Schema.Struct({
  replies: Schema.Array(SavedReply),
});

export const GithubLink = Schema.Struct({
  available: Schema.Boolean,
  account: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      login: Schema.String,
      linkedAt: Schema.String,
    }),
  ),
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

export const Repos = Schema.Struct({ repos: Schema.Array(Repo) });

// A person's contributions over the last year (GET
// /api/users/:login/contributions): days with any, from `from` to `to`.
export const Contributions = Schema.Struct({
  login: Schema.String,
  from: Schema.String,
  to: Schema.String,
  total: Schema.Number,
  kinds: Schema.Struct({
    commits: Schema.Number,
    issues: Schema.Number,
    pulls: Schema.Number,
    reviews: Schema.Number,
  }),
  days: Schema.Array(
    Schema.Struct({ date: Schema.String, count: Schema.Number }),
  ),
  repos: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      count: Schema.Number,
    }),
  ),
  complete: Schema.Boolean,
});
export type Contributions = typeof Contributions.Type;

export const Collaborators = Schema.Struct({
  collaborators: Schema.Array(
    Schema.Struct({ login: Schema.String, role: Schema.String }),
  ),
});

// Branch and tag rules, shown and edited as the API's JSON.
// A branch rule as the API stores it (src/git/policy.ts BranchRule).
export const BranchRule = Schema.Struct({
  pattern: Schema.String,
  requiredRole: Schema.optional(Schema.Literals(["write", "admin"])),
  allowDelete: Schema.optional(Schema.Boolean),
  allowForcePush: Schema.optional(Schema.Boolean),
  requireCiPass: Schema.optional(Schema.Boolean),
  requiredChecks: Schema.optional(Schema.Array(Schema.String)),
  requiredApprovals: Schema.optional(
    Schema.Struct({
      humans: Schema.optional(Schema.Number),
      agents: Schema.optional(Schema.Number),
    }),
  ),
  requireResolvedThreads: Schema.optional(Schema.Boolean),
  dismissStaleApprovals: Schema.optional(Schema.Boolean),
  requireCodeOwnerReview: Schema.optional(Schema.Boolean),
  requireUpToDate: Schema.optional(Schema.Boolean),
  mergeQueue: Schema.optional(Schema.Boolean),
});
export type BranchRule = typeof BranchRule.Type;

export const BranchRules = Schema.Struct({
  rules: Schema.Array(BranchRule),
  tagRules: Schema.optional(Schema.Array(Schema.Unknown)),
});

// The npm packages linked to a repository.
export const RepoPackages = Schema.Struct({
  registry: Schema.String,
  // The host `docker pull` names, and the repository's images.
  containerRegistry: Schema.String,
  containers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tags: Schema.Array(
        Schema.Struct({
          tag: Schema.String,
          digest: Schema.String,
          pushedAt: Schema.String,
        }),
      ),
      latest: Schema.NullOr(Schema.String),
      tagCount: Schema.Number,
      manifestCount: Schema.Number,
      updatedAt: Schema.String,
    }),
  ),
  packages: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.optional(Schema.String),
      distTags: Schema.Record(Schema.String, Schema.String),
      versionCount: Schema.Number,
      versions: Schema.Array(
        Schema.Struct({
          version: Schema.String,
          publishedAt: Schema.String,
          by: Schema.String,
          size: Schema.Number,
        }),
      ),
      updatedAt: Schema.String,
    }),
  ),
});

// A repository's deploy keys (admins).
export const DeployKeys = Schema.Struct({
  keys: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      type: Schema.String,
      fingerprint: Schema.String,
      write: Schema.Boolean,
      addedBy: Schema.String,
      createdAt: Schema.String,
      live: Schema.Boolean,
    }),
  ),
});

// A repository's static site: where it would be served, and from what.
export const RepoSiteInfo = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  site: Schema.NullOr(
    Schema.Struct({
      branch: Schema.String,
      dir: Schema.String,
      by: Schema.String,
      at: Schema.String,
      live: Schema.Boolean,
    }),
  ),
});

// A repository's CI secrets: names and who set them, never a value.
export const CiSecrets = Schema.Struct({
  secrets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      updatedAt: Schema.String,
      updatedBy: Schema.String,
    }),
  ),
});

// A repository's webhooks (admins), each with its latest delivery.
export const Hooks = Schema.Struct({
  hooks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      url: Schema.String,
      events: Schema.Array(Schema.String),
      active: Schema.Boolean,
      hasSecret: Schema.Boolean,
      createdAt: Schema.String,
      lastDelivery: Schema.NullOr(
        Schema.Struct({
          event: Schema.String,
          at: Schema.String,
          status: Schema.Number,
          ok: Schema.Boolean,
          error: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

// An organisation, with the viewer's membership (null for none).
export const Org = Schema.Struct({
  name: Schema.String,
  createdAt: Schema.String,
  yourRole: Schema.NullOr(Schema.Literals(["member", "admin"])),
  // Whether you may manage its members: its admins, and site admins.
  mayManage: Schema.Boolean,
  // Whether it requires two-factor sign-in, and whether that holds your
  // access back (you are a member without it).
  twoFactorRequired: Schema.Boolean,
  twoFactorBlocked: Schema.Boolean,
});

export const OrgMembers = Schema.Struct({
  members: Schema.Array(
    Schema.Struct({
      login: Schema.String,
      role: Schema.Literals(["member", "admin"]),
      // For its admins: whether their sign-ins take a second factor.
      twoFactor: Schema.optional(Schema.Boolean),
    }),
  ),
});

// A page of an organisation's audit log (src/api/audit.ts), newest
// first.
export const AuditEntry = Schema.Struct({
  id: Schema.String,
  at: Schema.String,
  actor: Schema.String,
  action: Schema.String,
  subject: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type AuditEntry = typeof AuditEntry.Type;
export const AuditLog = Schema.Struct({
  entries: Schema.Array(AuditEntry),
  next: Schema.NullOr(Schema.String),
});

// An organisation's team (src/api/teams.ts).
export const Team = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  description: Schema.String,
  members: Schema.Number,
  createdAt: Schema.String,
  createdBy: Schema.String,
});
export type Team = typeof Team.Type;

export const Teams = Schema.Struct({ teams: Schema.Array(Team) });

export const TeamDetail = Schema.Struct({
  ...Team.fields,
  memberLogins: Schema.Array(Schema.String),
  mayManage: Schema.Boolean,
});

// The teams a repository grants access, and those it could.
export const RepoTeamAccess = Schema.Struct({
  org: Schema.Boolean,
  teams: Schema.Array(Schema.Struct({ ...Team.fields, role: Schema.String })),
  available: Schema.Array(Team),
  // Whether the viewer may grant teams (a member of the organisation).
  mayGrant: Schema.Boolean,
});

// Where pushes are copied, with the secret holding its token.
export const Mirror = Schema.Struct({
  url: Schema.String,
  tokenSecret: Schema.String,
  updatedAt: Schema.String,
  updatedBy: Schema.String,
});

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

// Who last changed each line of a file (GET .../blame).
export const Blame = Schema.Struct({
  ref: Schema.String,
  commit: Schema.String,
  path: Schema.String,
  complete: Schema.Boolean,
  lines: Schema.Array(Schema.String),
  ranges: Schema.Array(
    Schema.Struct({
      start: Schema.Number,
      count: Schema.Number,
      commit: Schema.String,
    }),
  ),
  commits: Schema.Record(
    Schema.String,
    Schema.Struct({
      hash: Schema.String,
      author: Schema.Struct({ name: Schema.String, email: Schema.String }),
      authoredAt: Schema.Number,
      summary: Schema.String,
    }),
  ),
});
export type Blame = typeof Blame.Type;

// Where a name is defined and used (GET .../symbols).
const SymbolLine = {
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

// A search of a repository's files (GET .../search).
export const SearchResults = Schema.Struct({
  ref: Schema.String,
  // Null for a repository with nothing pushed yet.
  commit: Schema.NullOr(Schema.String),
  query: Schema.String,
  path: Schema.String,
  caseSensitive: Schema.Boolean,
  results: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      pathMatch: Schema.Boolean,
      lines: Schema.Array(
        Schema.Struct({ line: Schema.Number, text: Schema.String }),
      ),
      count: Schema.Number,
      lineCount: Schema.optional(Schema.Number),
    }),
  ),
  truncated: Schema.Boolean,
  skipped: Schema.Number,
  read: Schema.Number,
  // Answered from the code index rather than by reading files.
  indexed: Schema.optional(Schema.Boolean),
});
export type SearchResults = typeof SearchResults.Type;

export const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export const Labels = Schema.Struct({ labels: Schema.Array(Label) });

// Secret scanning's settings (src/api/secretscanning.ts).
export const SecretScanning = Schema.Struct({
  enabled: Schema.Boolean,
  disabledBy: Schema.optional(Schema.String),
  disabledAt: Schema.optional(Schema.String),
  allowed: Schema.Array(
    Schema.Struct({
      fingerprint: Schema.String,
      kind: Schema.String,
      path: Schema.String,
      by: Schema.String,
      at: Schema.String,
      reason: Schema.String,
    }),
  ),
  admin: Schema.Boolean,
  detectors: Schema.Array(
    Schema.Struct({ kind: Schema.String, label: Schema.String }),
  ),
});

// A repository's dependency alerts (src/api/dependencyalerts.ts).
export const DependencyAlerts = Schema.Struct({
  path: Schema.String,
  scan: Schema.NullOr(
    Schema.Struct({
      scannedAt: Schema.String,
      sha: Schema.String,
      found: Schema.Boolean,
      packages: Schema.Number,
      omitted: Schema.Number,
      error: Schema.optional(Schema.String),
    }),
  ),
  alerts: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      id: Schema.String,
      package: Schema.String,
      version: Schema.String,
      severity: Schema.Literals([
        "critical",
        "high",
        "moderate",
        "low",
        "unknown",
      ]),
      summary: Schema.String,
      fixed: Schema.optional(Schema.String),
      aliases: Schema.optional(Schema.Array(Schema.String)),
      dev: Schema.optional(Schema.Boolean),
      dismissed: Schema.optional(
        Schema.Struct({
          by: Schema.String,
          at: Schema.String,
          reason: Schema.String,
          comment: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

// A repository's issue and pull request templates (src/api/templates.ts).
const Template = Schema.Struct({ path: Schema.String, body: Schema.String });
export const Templates = Schema.Struct({
  issue: Schema.NullOr(Template),
  pull: Schema.NullOr(Template),
});

// Who reacted with each reaction (src/reactions.ts).
const ReactionsField = Schema.Record(
  Schema.String,
  Schema.Array(Schema.String),
);

// Where a transferred issue went or came from, for readers of that
// repository.
const IssuePlace = Schema.Struct({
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
export const Issue = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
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
const ReleaseSummary = Schema.Struct({
  id: Schema.String,
  tag: Schema.String,
  name: Schema.String,
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  author: Schema.String,
  createdAt: Schema.String,
  publishedAt: Schema.NullOr(Schema.String),
});

// A repository's releases, newest first (drafts only for writers).
export const Releases = Schema.Struct({
  releases: Schema.Array(ReleaseSummary),
});

// One release, with its notes and files.
export const Release = Schema.Struct({
  ...ReleaseSummary.fields,
  body: Schema.String,
  target: Schema.NullOr(Schema.String),
  assets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      size: Schema.Number,
      contentType: Schema.String,
      uploadedAt: Schema.String,
      uploader: Schema.String,
      // The CI run that built it, for a release step's outputs.
      run: Schema.optional(Schema.String),
      url: Schema.String,
    }),
  ),
});
export type Release = typeof Release.Type;

export const Milestones = Schema.Struct({
  milestones: Schema.Array(Milestone),
});

// A repository's project boards: each with its count of columns and
// cards on the list, and its columns of cards on its own page.
const ProjectSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  state: Schema.String,
  createdAt: Schema.String,
  createdBy: Schema.String,
  closedAt: Schema.optional(Schema.String),
});

export const Projects = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      ...ProjectSummary.fields,
      columns: Schema.Number,
      cards: Schema.Number,
    }),
  ),
});
export type ProjectListing = (typeof Projects.Type)["projects"][number];

// A card: an issue or pull request by number, with its title and state
// now (or `missing` once it is gone), or a note.
export const ProjectCard = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["issue", "pull", "note"]),
  number: Schema.optional(Schema.Number),
  note: Schema.optional(Schema.String),
  addedBy: Schema.String,
  addedAt: Schema.String,
  title: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  draft: Schema.optional(Schema.Boolean),
  missing: Schema.optional(Schema.Boolean),
});
export type ProjectCard = typeof ProjectCard.Type;

export const ProjectColumn = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  cards: Schema.Array(ProjectCard),
});
export type ProjectColumn = typeof ProjectColumn.Type;

export const Project = Schema.Struct({
  ...ProjectSummary.fields,
  columns: Schema.Array(ProjectColumn),
});
export type Project = typeof Project.Type;

export const Issues = Schema.Struct({
  issues: Schema.Array(Issue),
  next: Schema.NullOr(Schema.Number),
});

export const PinnedIssues = Schema.Struct({ issues: Schema.Array(Issue) });

export const Comment = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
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

export const CheckAnnotation = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  endLine: Schema.optional(Schema.Number),
  level: Schema.String,
  message: Schema.String,
  title: Schema.optional(Schema.String),
});

// A posted check in full.
export const Check = Schema.Struct({
  ...CheckSummary.fields,
  sha: Schema.String,
  // ore/ci answers with its outcome alone.
  by: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  detailsUrl: Schema.optional(Schema.String),
  annotations: Schema.optional(Schema.Array(CheckAnnotation)),
  startedAt: Schema.optional(Schema.String),
  completedAt: Schema.optional(Schema.String),
});
export type Check = typeof Check.Type;

// A pull request in a stack, as the stack strip names it.
const StackPull = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  base: Schema.String,
  draft: Schema.optional(Schema.Boolean),
});

export const Pull = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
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
export const PullCommits = Schema.Struct({
  commits: Schema.Array(Commit),
  truncated: Schema.Boolean,
});
// With a path: only the commits that changed it, and the commit to go on
// from.
export const History = Schema.Struct({
  ref: Schema.String,
  commits: Schema.Array(Commit),
  path: Schema.optional(Schema.String),
  next: Schema.optional(Schema.NullOr(Schema.String)),
});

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
// What a head adds since it forked from a base (GET .../compare).
export const Comparison = Schema.Struct({
  // Full ref names; null for a side given as a commit id.
  baseRef: Schema.NullOr(Schema.String),
  headRef: Schema.NullOr(Schema.String),
  baseSha: Schema.String,
  headSha: Schema.String,
  mergeBase: Schema.NullOr(Schema.String),
  aheadBy: Schema.Number,
  behindBy: Schema.Number,
  commits: Schema.Array(Commit),
  commitsTruncated: Schema.Boolean,
  files: Schema.Array(PullFile),
  truncated: Schema.Boolean,
});
export const CommitChecks = Schema.Struct({
  sha: Schema.String,
  checks: Schema.Array(CheckSummary),
});

export const PullFiles = Schema.Struct({
  headSha: Schema.String,
  files: Schema.Array(PullFile),
  truncated: Schema.Boolean,
  // The CODEOWNERS file the owners come from, and its problems.
  codeOwners: Schema.optional(
    Schema.Struct({
      path: Schema.NullOr(Schema.String),
      errors: Schema.Array(
        Schema.Struct({ line: Schema.Number, message: Schema.String }),
      ),
    }),
  ),
});

export const Review = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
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
  body: Schema.String,
  at: Schema.String,
});

export const Thread = Schema.Struct({
  importedFrom: Schema.optional(ImportedFrom),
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

// One event of a repository's feed (src/api/events.ts). Which fields are
// set depends on its type: push, pull_request, issue or check.
export const FeedEvent = Schema.Struct({
  seq: Schema.Number,
  type: Schema.String,
  by: Schema.String,
  at: Schema.String,
  action: Schema.optional(Schema.String),
  number: Schema.optional(Schema.Number),
  // Push events.
  ref: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  before: Schema.optional(Schema.String),
  after: Schema.optional(Schema.String),
  // Check events.
  sha: Schema.optional(Schema.String),
  check: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  conclusion: Schema.optional(Schema.String),
  // An issue closed by a merged pull request.
  pull: Schema.optional(Schema.Number),
});
export type FeedEvent = typeof FeedEvent.Type;
export const Feed = Schema.Struct({
  events: Schema.Array(FeedEvent),
  next: Schema.Number,
  gap: Schema.Boolean,
  // This repository's first event the feed keeps.
  earliest: Schema.NullOr(Schema.Number),
});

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

// A repository's wiki (src/api/wiki.ts): its pages by title, one page
// (now, or at a kept version), and a page's changes, newest first.
const WikiEntry = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  version: Schema.Number,
  updatedAt: Schema.String,
  updatedBy: Schema.String,
});
export const GistEntry = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  description: Schema.String,
  public: Schema.Boolean,
  // The first file's name, and how many files there are.
  file: Schema.String,
  files: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type GistEntry = typeof GistEntry.Type;
export const GistList = Schema.Struct({ gists: Schema.Array(GistEntry) });
export type GistList = typeof GistList.Type;
export const Gist = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  description: Schema.String,
  public: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      content: Schema.String,
      size: Schema.Number,
    }),
  ),
  // The version shown, and the gist's latest.
  version: Schema.Number,
  latest: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  // Newest first.
  history: Schema.Array(
    Schema.Struct({
      version: Schema.Number,
      at: Schema.String,
      added: Schema.Number,
      changed: Schema.Number,
      removed: Schema.Number,
    }),
  ),
});
export type Gist = typeof Gist.Type;

export const WikiPages = Schema.Struct({ pages: Schema.Array(WikiEntry) });
export type WikiPages = typeof WikiPages.Type;
export const WikiPage = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  body: Schema.String,
  version: Schema.Number,
  updatedAt: Schema.optional(Schema.String),
  updatedBy: Schema.optional(Schema.String),
  // Only for a version asked for: whether it is the page as it is now.
  current: Schema.optional(Schema.Boolean),
});
export type WikiPage = typeof WikiPage.Type;
export const WikiHistory = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  version: Schema.Number,
  deleted: Schema.Boolean,
  history: Schema.Array(
    Schema.Struct({
      version: Schema.Number,
      title: Schema.String,
      at: Schema.String,
      by: Schema.String,
      message: Schema.String,
      deleted: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type WikiHistory = typeof WikiHistory.Type;

// Discussions (src/api/discussions.ts).
const Stamp = Schema.Struct({ at: Schema.String, by: Schema.String });
const discussionFields = {
  number: Schema.Number,
  title: Schema.String,
  category: Schema.String,
  author: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  comments: Schema.Number,
  upvotes: Schema.Number,
  answer: Schema.optional(
    Schema.Struct({ id: Schema.String, by: Schema.String, at: Schema.String }),
  ),
  closed: Schema.optional(Stamp),
  locked: Schema.optional(Stamp),
  editedAt: Schema.optional(Schema.String),
};
export const Discussions = Schema.Struct({
  discussions: Schema.Array(Schema.Struct(discussionFields)),
  next: Schema.NullOr(Schema.Number),
});
export type Discussions = typeof Discussions.Type;
// Where a comment shows: its page of comments, or its thread's view.
const CommentPlace = Schema.Struct({
  after: Schema.NullOr(Schema.String),
  thread: Schema.optional(Schema.String),
});
export const Discussion = Schema.Struct({
  ...discussionFields,
  body: Schema.String,
  upvoted: Schema.Boolean,
  answerAt: Schema.optional(CommentPlace),
});
export type Discussion = typeof Discussion.Type;
const commentFields = {
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.optional(Schema.String),
  replyTo: Schema.optional(Schema.String),
  deleted: Schema.optional(Stamp),
};
export const DiscussionReply = Schema.Struct(commentFields);
export type DiscussionReply = typeof DiscussionReply.Type;
export const DiscussionThread = Schema.Struct({
  ...commentFields,
  // All its replies; a page shows the first few.
  replyCount: Schema.Number,
  replies: Schema.Array(DiscussionReply),
});
export type DiscussionThread = typeof DiscussionThread.Type;
export const DiscussionComments = Schema.Struct({
  comments: Schema.Array(DiscussionThread),
  next: Schema.NullOr(Schema.String),
});
export type DiscussionComments = typeof DiscussionComments.Type;

// Who wrote a branch's commits, and its commits by week (src/api/insights.ts).
export const Contributors = Schema.Struct({
  ref: Schema.String,
  commits: Schema.Number,
  contributorCount: Schema.Number,
  contributors: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      commits: Schema.Number,
      firstAt: Schema.String,
      lastAt: Schema.String,
    }),
  ),
  weeks: Schema.Array(
    Schema.Struct({
      start: Schema.String,
      commits: Schema.Number,
      counted: Schema.Boolean,
    }),
  ),
  complete: Schema.Boolean,
});
export type Contributors = typeof Contributors.Type;

// A page of a repository's forks the viewer can read, newest first.
export const Forks = Schema.Struct({
  forks: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      fullName: Schema.String,
      description: Schema.String,
      visibility: Schema.String,
      forkedAt: Schema.String,
    }),
  ),
  next: Schema.NullOr(Schema.String),
});
export type Forks = typeof Forks.Type;

// Whether the viewer watches a repository, and how many do.
export const Subscription = Schema.Struct({
  watching: Schema.Boolean,
  watchers: Schema.Number,
});
export type Subscription = typeof Subscription.Type;

// The viewer's inbox, newest first.
export const Notifications = Schema.Struct({
  unread: Schema.Number,
  notifications: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      repo: Schema.String,
      owner: Schema.String,
      name: Schema.String,
      kind: Schema.String,
      number: Schema.Number,
      title: Schema.String,
      action: Schema.String,
      by: Schema.String,
      at: Schema.String,
      reason: Schema.String,
      unread: Schema.Boolean,
    }),
  ),
});
export type Notifications = typeof Notifications.Type;

// The viewer's issues and pull requests across repositories
// (src/api/work.ts), newest activity first.
export const Work = Schema.Struct({
  counts: Schema.Struct({ open: Schema.Number, closed: Schema.Number }),
  items: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      repo: Schema.String,
      kind: Schema.String,
      number: Schema.Number,
      title: Schema.String,
      state: Schema.String,
      draft: Schema.Boolean,
      roles: Schema.Array(Schema.String),
      at: Schema.String,
    }),
  ),
  next: Schema.NullOr(Schema.String),
});
export type Work = typeof Work.Type;

// Search across ore (src/api/sitesearch.ts): repositories, or issues
// and pull requests.
export const SiteSearch = Schema.Struct({
  type: Schema.String,
  scope: Schema.String,
  repositories: Schema.optional(
    Schema.Array(
      Schema.Struct({
        owner: Schema.String,
        name: Schema.String,
        description: Schema.String,
        visibility: Schema.String,
        topics: Schema.Array(Schema.String),
        lastPushAt: Schema.NullOr(Schema.String),
        fork: Schema.Boolean,
        archived: Schema.Boolean,
      }),
    ),
  ),
  complete: Schema.optional(Schema.Boolean),
  items: Schema.optional(
    Schema.Array(
      Schema.Struct({
        owner: Schema.String,
        name: Schema.String,
        kind: Schema.String,
        number: Schema.Number,
        title: Schema.String,
        state: Schema.String,
        draft: Schema.Boolean,
        author: Schema.NullOr(Schema.String),
        at: Schema.String,
        // Indexed results: the matched passage, plain and matched text
        // alternating.
        snippet: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
  // Code: files of default branches, from the code index.
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        owner: Schema.String,
        name: Schema.String,
        path: Schema.String,
        pathMatch: Schema.Boolean,
        lines: Schema.Array(
          Schema.Struct({ line: Schema.Number, text: Schema.String }),
        ),
        count: Schema.Number,
        lineCount: Schema.optional(Schema.Number),
      }),
    ),
  ),
  next: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type SiteSearch = typeof SiteSearch.Type;

// The explore page's repositories (src/api/explore.ts).
export const Explored = Schema.Struct({
  topic: Schema.NullOr(Schema.String),
  repos: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      description: Schema.String,
      topics: Schema.Array(Schema.String),
      lastPushAt: Schema.NullOr(Schema.String),
      fork: Schema.Boolean,
      archived: Schema.Boolean,
    }),
  ),
  next: Schema.NullOr(Schema.Number),
});

// The viewer's starred repositories, newest first; `next` pages back.
export const Starred = Schema.Struct({
  repos: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      fullName: Schema.String,
      description: Schema.String,
      visibility: Schema.String,
      starredAt: Schema.String,
    }),
  ),
  next: Schema.NullOr(Schema.String),
});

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

// ore's status (src/status.ts): each part checked live, and backups.
const PartState = Schema.Literals(["operational", "degraded", "down"]);
export const StatusReport = Schema.Struct({
  state: PartState,
  checkedAt: Schema.String,
  parts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.String,
      state: PartState,
      ms: Schema.NullOr(Schema.Number),
    }),
  ),
  backups: Schema.Struct({
    state: Schema.Literals(["operational", "degraded", "down", "pending"]),
    lastDrillAt: Schema.NullOr(Schema.String),
    checked: Schema.NullOr(Schema.Number),
    failures: Schema.NullOr(Schema.Number),
  }),
});
export type StatusReport = typeof StatusReport.Type;
