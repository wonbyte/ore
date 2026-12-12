// The schemas only ../api/queries.ts decodes: in a chunk the pages load,
// not in the bundle every page waits for.

import { Schema } from "effect";
import { CheckSummary, Commit, PullFile, Provenance, Repo } from "./base";

export const AuthProviders = Schema.Struct({
  github: Schema.Boolean,
  signup: Schema.Boolean,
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
  // Waiting in its user's CI queue for a place: the queued run's id.
  queued: Schema.optional(Schema.String),
  provenance: Schema.optional(Provenance),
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
    updated: Schema.optional(Schema.Number),
  }),
  // Set on an update of an earlier import.
  from: Schema.optional(Schema.String),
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
  // A run with a failed step (src/api/ci.ts getRun): the page shows its
  // message; the rest is for agents.
  failure: Schema.optional(
    Schema.Struct({ error: Schema.optional(Schema.String) }),
  ),
  steps: Schema.Array(CiStep),
});

export const Token = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  scope: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  // Restrictions (null: none). Optional for an older server's answer.
  repositories: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  actions: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  // The token this session runs on.
  current: Schema.optional(Schema.Boolean),
});
export const Tokens = Schema.Struct({ tokens: Schema.Array(Token) });

// An app connected over OAuth to ore's MCP server (src/api/oauthserver.ts).
export const OAuthGrant = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  clientName: Schema.String,
  redirectHost: Schema.String,
  verifiedHost: Schema.NullOr(Schema.String),
  scope: Schema.String,
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  actions: Schema.NullOr(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  refreshedAt: Schema.NullOr(Schema.String),
  expiresAt: Schema.String,
});
export const OAuthGrants = Schema.Struct({ grants: Schema.Array(OAuthGrant) });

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
  // The owner of an agent (null: a person, or an agent with none).
  agentOf: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Contributions = typeof Contributions.Type;

// An agent's quotas and their use (src/api/agents.ts).
export const AgentQuotas = Schema.Struct({
  login: Schema.String,
  owner: Schema.NullOr(Schema.String),
  quotas: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  usage: Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Struct({ used: Schema.Number, resetsAt: Schema.String }),
    ),
  ),
  ciPlaces: Schema.Number,
});
export type AgentQuotas = typeof AgentQuotas.Type;

// One thing an agent did, in its activity log.
export const AgentActivityEntry = Schema.Struct({
  id: Schema.String,
  at: Schema.String,
  type: Schema.String,
  action: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  number: Schema.optional(Schema.Number),
  ref: Schema.optional(Schema.String),
  sha: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  provenance: Schema.Struct({
    owner: Schema.String,
    session: Schema.optional(Schema.String),
  }),
});
export type AgentActivityEntry = typeof AgentActivityEntry.Type;
export const AgentActivity = Schema.Struct({
  login: Schema.String,
  owner: Schema.NullOr(Schema.String),
  entries: Schema.Array(AgentActivityEntry),
  next: Schema.NullOr(Schema.String),
  dropped: Schema.Number,
});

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
  mergeQueueBatch: Schema.optional(Schema.Number),
  queueRole: Schema.optional(Schema.Literal("write")),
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

export const ReleaseSummary = Schema.Struct({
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

// A repository's project boards: each with its count of columns and
// cards on the list, and its columns of cards on its own page.
export const ProjectSummary = Schema.Struct({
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

// A repository's wiki (src/api/wiki.ts): its pages by title, one page
// (now, or at a kept version), and a page's changes, newest first.
export const WikiEntry = Schema.Struct({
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
export const Stamp = Schema.Struct({ at: Schema.String, by: Schema.String });
export const discussionFields = {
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
export const CommentPlace = Schema.Struct({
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
export const commentFields = {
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
  // Indexed results: a cursor, given back as `offset`; the scan of one
  // repository: the number to give as `before`.
  next: Schema.optional(
    Schema.NullOr(Schema.Union([Schema.Number, Schema.String])),
  ),
});
export type SiteSearch = typeof SiteSearch.Type;

// The repositories the front page offers visitors (src/api/explore.ts,
// FEATURED_REPOS).
export const Featured = Schema.Struct({
  repos: Schema.Array(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      description: Schema.String,
    }),
  ),
});
export type Featured = typeof Featured.Type;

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

// ore's status (src/status.ts): each part checked live, and backups.
export const PartState = Schema.Literals(["operational", "degraded", "down"]);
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
