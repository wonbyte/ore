// Catalog records and their keys in stratadb.
//
// Every key starts with an "ore:" hash tag, so ore's keys cannot collide
// with another application's in a shared stratadb, and everything about
// one entity shares a slot and can be committed atomically:
//
//   {ore:user:<login>}:profile                    UserRecord
//   {ore:user:<login>}:pats                       string[] of the user's token ids
//   {ore:user:<login>}:github                     GithubLink: the GitHub account the user signs in with
//   {ore:pat:<id>}                                PatRecord (looked up straight from a token)
//   {ore:oauth-client:<id>}                       OAuthClientRecord: a client registered with RFC 7591 (src/auth/oauth.ts)
//   {ore:oauth-code:<hmac hex>}                   OAuthCodeRecord: an authorization code, by the HMAC of the code
//   {ore:oauth-grant:<id>}                        OAuthGrantRecord: an app a user connected, its refresh and access tokens' HMACs
//   {ore:user:<login>}:oauth-grants               string[] of the user's grant ids
//   {ore:github:<id>}                             login of the user a GitHub account id is linked to
//   {ore:user:<login>}:ssh-keys                   SshKeyRecord[]: the user's SSH public keys
//   {ore:user:<login>}:work                       WorkEntry[]: issues and pull requests the user takes part in
//   {ore:ssh-key:<sha256 hex>}                    SshKeyClaim: whose key a fingerprint is
//   {ore:user:<login>}:passkeys                   PasskeySet: the user's passkeys, and whether sign-in requires one
//   {ore:passkey:<sha256 hex>}                    PasskeyClaim: whose passkey a credential id is
//   {ore:user:<login>}:replies                    SavedReply[]: the user's saved replies
//   {ore:user:<login>}:gists                      GistEntry[]: the user's gists, newest first
//   {ore:user:<login>}:gist:<id>                  GistRecord
//   {ore:user:<login>}:gist:<id>:<v>              GistRevision: a gist's files at version v
//   {ore:user:<login>}:agent-usage                QuotaUsage: an agent's counts in its quota windows
//   {ore:user:<login>}:activity:<hour countdown>  ActivityBucket: what an agent did that hour
//   {ore:owner:<name>}                            OwnerRecord: reserves a name for a user or an org
//   {ore:generation:<id>}                         home ("<owner>/<name>") of a moved repository
//   {ore:owner:<name>}:repos                      string[] of repository names under the owner
//   {ore:org:<name>}:profile                      OrgRecord
//   {ore:org:<name>}:members                      OrgMembers (login -> role), one record
//   {ore:org:<name>}:teams                        OrgTeam[]: the organisation's teams
//   {ore:org:<name>}:team:<id>                    TeamMembers: one team's members
//   {ore:repo:<owner>/<name>}:meta                RepoRecord
//   {ore:repo:<owner>/<name>}:<generation>:rules          BranchRules
//   {ore:repo:<owner>/<name>}:<generation>:collaborators  Collaborators (login -> role)
//   {ore:repo:<owner>/<name>}:<generation>:teams          RepoTeams (its owner's team ids -> role)
//   {ore:repo:<owner>/<name>}:<generation>:pushes         PushRecord[] (newest first, bounded)
//   {ore:repo:<owner>/<name>}:<generation>:secret-holds   SecretHold[] (bounded)
//   {ore:repo:<owner>/<name>}:<generation>:ci-runs        CiRunRecord[] (newest first, bounded)
//   {ore:repo:<owner>/<name>}:<generation>:ci-secrets     CiSecretIndex (name -> metadata)
//   {ore:repo:<owner>/<name>}:<generation>:ci-secret:<n>  Sealed (AES-GCM, src/ci/sealed.ts)
//   {ore:repo:<owner>/<name>}:<generation>:environments   EnvironmentIndex
//   {ore:repo:<owner>/<name>}:<generation>:environment:<e>:secret:<n>  Sealed
//   {ore:repo:<owner>/<name>}:<generation>:deployments    DeploymentRecord[], newest first
//   {ore:repo:<owner>/<name>}:<generation>:mirror         MirrorConfig
//   {ore:repo:<owner>/<name>}:<generation>:numbers        NumberCounter (pull requests and issues share it)
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>       PullRequestRecord
//   {ore:repo:<owner>/<name>}:<generation>:pulls-open     OpenPull[]: the open pull requests and their branches
//   {ore:repo:<owner>/<name>}:<generation>:issue:<n>      IssueRecord
//   {ore:repo:<owner>/<name>}:<generation>:issue:<n>:comments      string[]: comment ids, oldest first
//   {ore:repo:<owner>/<name>}:<generation>:issue:<n>:comment:<id>  IssueCommentRecord
//   {ore:repo:<owner>/<name>}:<generation>:fork:<newest>:<fork generation>  ForkEntry, one per fork;
//                           <newest> counts down with time (forkOrder), so a listing is newest first
//   {ore:repo:<owner>/<name>}:<generation>:forks          ForkEntry[]: the list forks used to share,
//                           read once and moved to per-fork keys
//   {ore:repo:<owner>/<name>}:<generation>:labels         LabelRecord[]
//   {ore:repo:<owner>/<name>}:<generation>:checks:<sha>             CheckSummary[] for a commit
//   {ore:repo:<owner>/<name>}:<generation>:check:<sha>:<login>/<name>  CheckRecord
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>:reviews        ReviewIndex
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>:review:<id>    ReviewRecord
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>:threads        ThreadIndex
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>:thread:<id>    ThreadRecord (with its opening comment)
//   {ore:repo:<owner>/<name>}:<generation>:pull:<n>:thread:<id>:<cid>  CommentRecord (a reply)
//   {ore:repo:<owner>/<name>}:<generation>:discussion-numbers  NumberCounter: the next discussion's number
//   {ore:repo:<owner>/<name>}:<generation>:discussion:<n>  DiscussionRecord
//   {ore:repo:<owner>/<name>}:<generation>:discussion:<n>:comments  DiscussionCommentEntry[]: its comments, oldest first
//   {ore:repo:<owner>/<name>}:<generation>:discussion:<n>:comment:<id>  DiscussionCommentRecord
//   {ore:repo:<owner>/<name>}:<generation>:discussion:<n>:upvotes  string[]: the logins that upvoted it
//   {ore:repo:<owner>/<name>}:<generation>:wiki           WikiEntry[]: the wiki's pages, by title
//   {ore:repo:<owner>/<name>}:<generation>:wiki:<slug>    WikiPageRecord (or the tombstone of a deleted page)
//   {ore:repo:<owner>/<name>}:<generation>:wiki:<slug>:<v>  WikiRevision: the page as saved at version v
//   {ore:status}:drill                            DrillReport: the last backup restore drill
//   {ore:explore}:recent                          ExploreEntry[]: recently active public repositories
//   {ore:topic:<topic>}:repos                     ExploreEntry[]: public repositories under a topic
//
// A renamed or transferred repository keeps its records, its own record
// included, under the name it was created under (its home, RepoRecord
// .home); the name it moved to holds a RepoAlias pointing there, and each
// earlier name keeps answering for it until another repository takes it.
//
// The generation is a random id minted when a repository is created. Every
// per-repository record other than the metadata lives under it, so a
// repository that is deleted and created again under the same name starts
// with no rules, no collaborators and no history, even if a crash left the
// old records behind or a late queue message arrives for the old one.
//
// Values are JSON and must stay below stratadb's 65,536-byte cap. Each list
// and map has a bound sized to stay below it with the longest names allowed.

import type { Reactions } from "../reactions";
import type { DiscussionCategory } from "./limits";
import type { Sealed } from "../ci/sealed";
import type { BranchRules, Role } from "../git/policy";
import type { PatAction, PatRecord, PatRepository } from "../auth/pat";
import type { StoredKey } from "../auth/webauthn";
import type { AgentQuotas, Provenance } from "./agents";

export interface UserRecord {
  // The account's id: the name it was created under. Every record that
  // names a user (authors, members, tokens, keys, its {ore:user:...} keys)
  // names it by this, so a rename rewrites none of them; the name stays
  // reserved for the account for good, and still finds it.
  readonly login: string;
  // The name the account goes by now, when it was renamed (renameUser):
  // shown, linked and used as the owner of its repositories. Absent: the
  // login. handleOf gives the one to show.
  readonly handle?: string;
  // The handles it went by before the current one, oldest first: still
  // reserved for it (OwnerRecord.user), and still its as a repository
  // owner until a rename has moved everything off them.
  readonly formerHandles?: readonly string[];
  readonly name: string;
  readonly email: string;
  readonly createdAt: string;
  // Site administrators may create users and act with admin role anywhere.
  readonly siteAdmin: boolean;
  // An agent is a user operated by software (a reviewer bot, a coding
  // agent) on behalf of `owner`, a human user. Branch rules count agent
  // and human approvals separately, and the kind is on the user record,
  // set by the operator, so a token cannot change it. Absent: human.
  readonly kind?: "agent";
  readonly owner?: string;
  // ISO 8601. Every token whose lineage began before this time is revoked
  // (see PatRecord.lineageAt). Setting it revokes all of a user's tokens in
  // one conditional write, which no concurrent request can race. Absent
  // until the first revoke-all.
  readonly tokensValidFrom?: string;
  // Set by a site administrator (src/api/admin.ts): every credential the
  // user held was revoked then (tokensValidFrom), and new ones come only
  // from an administrator restoring the account.
  // Nothing signs in while it is set (src/auth/principal.ts).
  readonly suspended?: { readonly at: string; readonly by: string };
  // An agent's longest token lifetime, in hours, set by an administrator:
  // every token issued to it expires within that (newPat), however it is
  // asked for.
  readonly tokenMaxHours?: number;
  // An agent's own limits, set by its owner or a site administrator
  // (src/api/agents.ts): each absent quota is off.
  readonly quotas?: AgentQuotas;
  // In the directory of users ({ore:directory}), which the admin page
  // lists. Accounts from before the directory join on their next request.
  readonly listed?: true;
}

// An invitation to join ore (src/api/invites.ts). Every invitation is a
// key under one hash tag, listed with a prefix listing. A used one stays,
// naming who joined with it, until it is pruned with the expired ones.
export interface InviteRecord {
  readonly id: string;
  // HMAC of the secret (src/auth/invite.ts); never the secret.
  readonly hash: string;
  // The inviting site administrator's login, or null for the operator.
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  // Who it is for, in the inviter's words; shown to administrators only.
  readonly note?: string;
  // Joining also makes the new user a member of this organisation.
  // The organisation to join, and when it was made: a later
  // organisation of the same name is a different one.
  readonly org?: {
    readonly name: string;
    readonly role: OrgRole;
    readonly createdAt: string;
  };
  readonly used?: { readonly login: string; readonly at: string };
}

export interface OwnerRecord {
  readonly name: string;
  readonly kind: "user" | "org";
  // For a name a user was renamed to: the account's login (its id). The
  // name stays the account's when it is renamed again, so a link by it
  // still finds the account and no one else can take it. Absent: the
  // name is the login itself, or an organisation's.
  readonly user?: string;
}

// The name a user goes by now: its handle when it was renamed, else its
// login.
export function handleOf(user: {
  readonly login: string;
  readonly handle?: string;
}): string {
  return user.handle ?? user.login;
}

// Whether an owner name is one of this user's: its login or its handle.
// Both are reserved for the account, so neither can be another owner's.
export function ownsName(
  user: {
    readonly login: string;
    readonly handle?: string;
    readonly formerHandles?: readonly string[];
  },
  name: string,
): boolean {
  return (
    name === user.login ||
    name === user.handle ||
    (user.formerHandles?.includes(name) ?? false)
  );
}

// Every name the user goes or went by: its login, its former handles and
// its handle.
export function namesOf(user: {
  readonly login: string;
  readonly handle?: string;
  readonly formerHandles?: readonly string[];
}): string[] {
  return [
    ...new Set([
      user.login,
      ...(user.formerHandles ?? []),
      ...(user.handle === undefined ? [] : [user.handle]),
    ]),
  ];
}

export interface OrgRecord {
  readonly name: string;
  readonly createdAt: string;
  readonly createdBy: string;
  // Who made two-factor sign-in a condition of its access, and when
  // (src/api/orgtwofactor.ts).
  readonly twoFactorRequired?: { readonly by: string; readonly at: string };
}

export type OrgRole = "member" | "admin";

// One entry of an organisation's audit log: who changed what in it, and
// when. `subject` is what it was done to (a member's login, a team's
// slug, a repository's name); `detail` says more where the action needs
// it (a role, a visibility, an earlier name).
export type AuditAction =
  | "org.created"
  | "member.added"
  | "member.joined"
  | "member.role_changed"
  | "member.removed"
  | "org.two_factor_required"
  | "org.two_factor_optional"
  | "team.created"
  | "team.updated"
  | "team.deleted"
  | "team.member_added"
  | "team.member_removed"
  | "repo.created"
  | "repo.imported"
  | "repo.github_import_started"
  | "repo.forked"
  | "repo.deleted"
  | "repo.renamed"
  | "repo.transferred_in"
  | "repo.transferred_out"
  | "repo.visibility_changed"
  | "repo.archived"
  | "repo.unarchived"
  | "repo.collaborator_set"
  | "repo.collaborator_removed"
  | "repo.team_set"
  | "repo.team_removed"
  | "repo.secret_allowed"
  | "repo.secret_revoked"
  | "repo.secret_scanning_disabled"
  | "repo.secret_scanning_enabled"
  | "repo.dependency_alert_dismissed"
  | "repo.dependency_alert_reopened"
  | "repo.deploy_key_added"
  | "repo.deploy_key_removed"
  | "repo.site_set"
  | "repo.site_removed"
  | "repo.environment_set"
  | "repo.environment_removed"
  | "repo.deployment_approved"
  | "repo.deployment_rejected";

export interface AuditEntry {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly action: AuditAction;
  readonly subject: string;
  readonly detail?: string;
}

export interface OrgMembers {
  readonly [login: string]: OrgRole;
}

export type Visibility = "public" | "private";

// Repository lifecycle:
//   importing      Artifacts is still copying the source; only admins see
//                  the repository, and git answers 503 until it is ready.
//                  Reads reconcile it to "active" or "import_failed".
//   active         the normal state.
//   import_failed  the import did not finish; the record stays so the
//                  owner can see why, and a DELETE removes it.
//   deleting       a tombstone: invisible to everyone, kept until the
//                  Artifacts storage is gone so the name cannot be taken.
export type RepoState = "importing" | "active" | "import_failed" | "deleting";

export interface ImportSource {
  readonly url: string;
  readonly branch: string | null;
  readonly depth: number | null;
  readonly startedAt: string;
  // Set when the state becomes import_failed.
  readonly failure?: string;
}

export interface RepoRecord {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly state: RepoState;
  readonly description: string;
  readonly visibility: Visibility;
  readonly defaultBranch: string;
  // The Artifacts repository that holds the objects, and its remote URL.
  // The name is derived from owner and name; the id and remote are copied
  // from Artifacts at creation so later calls need no extra lookup.
  readonly artifactsName: string;
  readonly artifactsId: string;
  readonly artifactsRemote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastPushAt: string | null;
  // Present on repositories created by import or fork.
  readonly importSource?: ImportSource;
  // While deleting: the snapshot of its last state (src/backup/git.ts), so
  // a delete tried again waits for that one instead of taking another.
  readonly deletingSnapshot?: string;
  // Present on forks: the repository this one was copied from, as it was
  // named then, and whether it was private then (its fork stays private).
  readonly forkedFrom?: {
    readonly owner: string;
    readonly name: string;
    readonly private?: true;
  };
  // A template repository: others may generate new repositories from its
  // default branch (POST /api/repos/:owner/:name/generate).
  readonly template?: true;
  // Generated from a template ("<owner>/<name>" it had then).
  readonly generatedFrom?: {
    readonly owner: string;
    readonly name: string;
    readonly private?: true;
  };
  // Present once renamed or transferred: "<owner>/<name>" it was created
  // under, whose slot still holds its records (repoHome).
  readonly home?: string;
  // Present while archived: read-only for everyone (docs/how-it-works.md, "Creating, moving and deleting").
  readonly archived?: { readonly at: string; readonly by: string };
  // Words that say what it is about (TOPIC_PATTERN), at most MAX_TOPICS;
  // a public repository is listed under each on the explore page.
  readonly topics?: readonly string[];
  // Issues shown above the issues list, in the order pinned, at most
  // MAX_PINNED_ISSUES (src/catalog/limits.ts).
  readonly pinnedIssues?: readonly number[];
  // Present while it has a static site (src/sites/serve.ts): served only
  // while the repository is public.
  readonly site?: RepoSite;
}

// The folder of a branch a repository's site is served from: the root
// ("") or "docs", as the branch holds it now.
export interface RepoSite {
  readonly branch: string;
  readonly dir: "" | "docs";
  readonly by: string;
  readonly at: string;
}

export type CollaboratorRole = Exclude<Role, "none">;

export interface Collaborators {
  readonly [login: string]: CollaboratorRole;
}

// A team of an organisation's members, granted roles on its repositories.
// Grants name the team by `id`, minted at creation and never reused, so a
// deleted team's grants die with it even if its slug is taken again.
export interface OrgTeam {
  readonly id: string;
  // Lower case letters, digits and "-": `@org/slug` in CODEOWNERS.
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly createdAt: string;
  readonly createdBy: string;
  // How many members its record holds, kept with every change.
  readonly members: number;
}

export interface TeamMembers {
  readonly members: readonly string[];
}

// The roles a repository grants its owner's teams, by team id. `org` is
// the owner they were granted under: a repository transferred away (and
// back) grants nothing it granted before.
export interface RepoTeams {
  readonly org: string;
  readonly grants: { readonly [teamId: string]: CollaboratorRole };
}

export const TEAM_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

// The slug of a team's name: lower case, runs of anything else as "-".
export function teamSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

// A commit that was on a branch or tag before a rule restricted that ref
// to admins: whoever could push then (any writer) may have put it there,
// so runs of it at that ref get no repository secrets (src/ci/secrets.ts)
// until an admin puts another commit there.
export interface SecretHold {
  readonly ref: string;
  readonly sha: string;
}

// Secret holds a repository keeps: room for every branch and tag of far
// more than a usual repository when a rule over all of them turns
// admin-only. A rule that would hold more is refused (delete or re-push
// some refs first), so nothing held is ever forgotten.
export const MAX_SECRET_HOLDS = 2000;

export interface PushRecord {
  readonly at: string;
  readonly by: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly kind: "create" | "update" | "delete";
  // Pushed by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
}

// A CI run ore asked ore-ci for (or tried to): one per commit. `id` is the
// run's id in ore-ci, null when no run exists because the pipeline file
// was invalid or ore-ci could not be reached; `error` then says why.
export interface CiRunRecord {
  readonly id: string | null;
  readonly at: string;
  readonly by: string;
  // Started by an agent (`by`): for whom, and in which session.
  readonly provenance?: Provenance;
  readonly ref: string;
  readonly sha: string;
  // "queue": a merge queue's test of a pull request on top of its base
  // (src/api/queue.ts); `ref` is the base branch, `sha` a commit no branch
  // holds yet.
  // "schedule": a cron schedule of the default branch's pipeline
  // (src/ci/schedule.ts); `by` is who last pushed that pipeline.
  // "preview": a merge preview of a pull request (src/api/preview.ts),
  // like "queue" a commit no branch holds, run as its base branch.
  // "bisect": one commit of a CI bisect (src/api/bisect.ts), run as its
  // branch without the steps that hold credentials.
  readonly trigger:
    | "push"
    | "api"
    | "mirror"
    | "pull-mirror"
    | "queue"
    | "schedule"
    | "preview"
    | "bisect";
  // A run started by hand with inputs other than the defaults: all of the
  // run's inputs (src/ci/inputs.ts).
  readonly inputs?: Readonly<Record<string, string>>;
  // A scheduled run's schedule, which says what it ran (scheduledSteps);
  // a re-run runs the same.
  readonly schedule?: string;
  // A run held for a deployment's approval (src/ci/environments.ts): the
  // id of its deployments' group. Replaced by the started run, or by an
  // error when a reviewer rejects it.
  readonly waiting?: string;
  // Started with sealed secrets: ore-ci would replay them as they were
  // then, so a re-run starts a new run, which seals them afresh.
  readonly sealed?: true;
  // A run waiting in its user's CI queue (src/ci/queue.ts): the queued
  // run's id. Replaced by the started run when its turn comes, or by an
  // error when it cannot start then or is cancelled.
  readonly queued?: string;
  // Cancelled (by hand, or superseded) while it waited in that queue: it
  // never reached ore-ci, and shows as cancelled with `error` saying why.
  readonly cancelled?: true;
  readonly error?: string;
}

// A repository's deployment environments, by name (src/ci/environments.ts).
// Read with environmentOf: a name may be "constructor" or "toString".
export interface EnvironmentIndex {
  readonly [name: string]: EnvironmentConfig;
}

export function environmentOf(
  index: EnvironmentIndex,
  name: string,
): EnvironmentConfig | undefined {
  return Object.hasOwn(index, name) ? index[name] : undefined;
}

// Deployments not yet decided or started: never trimmed from the history.
export function isPendingDeployment(entry: DeploymentRecord): boolean {
  return entry.state === "waiting" || entry.state === "approved";
}

export interface EnvironmentConfig {
  // Which refs may deploy: branch patterns ("main", "release/*") and tag
  // patterns written "tags/<pattern>". Empty: any ref.
  readonly refs: readonly string[];
  // Who must approve a run before it deploys here; empty: no approval.
  readonly reviewers: readonly string[];
  // Whoever started a run may not approve it.
  readonly preventSelfReview: boolean;
  // The environment's secrets' names; the values are sealed records.
  readonly secrets: CiSecretIndex;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export type DeploymentState =
  | "waiting"
  | "approved"
  | "rejected"
  | "started"
  | "success"
  | "failure"
  | "error";

// One run's deployment to one environment, newest first in a repository's
// history. A run deploying to several environments has one per
// environment, sharing `group`.
export interface DeploymentRecord {
  readonly id: string;
  readonly group: string;
  readonly environment: string;
  readonly ref: string;
  readonly sha: string;
  readonly by: string;
  readonly at: string;
  readonly state: DeploymentState;
  // The run, once started.
  readonly run?: string;
  // Who approved or rejected it, and when.
  readonly reviewedBy?: string;
  readonly reviewedAt?: string;
  readonly error?: string;
  // What starts the run again once every deployment of the group is
  // approved.
  readonly request: DeploymentRequest;
}

export interface DeploymentRequest {
  // Every environment the run deploys to: the group must have an entry
  // for each before it may start.
  readonly environments: readonly string[];
  readonly trigger: "push" | "api";
  readonly inputs?: Readonly<Record<string, string>>;
  readonly key?: string;
  readonly byAdmin?: boolean;
}

// The names of a repository's CI secrets, with who set each and when. The
// values are separate records, sealed; this index never holds a value.
export interface CiSecretIndex {
  readonly [name: string]: {
    readonly updatedAt: string;
    readonly updatedBy: string;
  };
}

// Where pushes to a repository are copied (src/ci/mirror.ts): an HTTPS
// git remote and the name of the repository secret holding its token.
export interface MirrorConfig {
  readonly url: string;
  readonly tokenSecret: string;
  readonly updatedAt: string;
  // The admin who set it: its runs go on only while they could set it
  // again (adminStandingProblem, src/auth/principal.ts).
  readonly updatedBy: string;
  // The lineage (PatRecord.lineageAt) of the token that set it: a
  // revoke-all since ends it. Absent on mirrors set before the field
  // existed; updatedAt stands in for it.
  readonly lineageAt?: string;
}

// A pull mirror: ore keeps the repository's branches and tags in step with
// another git remote (src/ci/pullmirror.ts), once an hour at `minute`.
// The site-wide list of them is one catalog value (keys.pullMirrors).
export interface PullMirrorEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly url: string;
  // A repository secret holding a token for the remote (a private one,
  // or GitHub's API for `issues`); absent for a public remote.
  readonly tokenSecret?: string;
  // Also bring the remote's issues and pull requests up to date (a
  // github.com remote whose first GitHub import has finished).
  readonly issues?: boolean;
  // The minute of the hour it runs at, from the repository's generation.
  readonly minute: number;
  // The admin who set it: the runs' `by`, and whose token pushes. Its
  // runs go on only while they could set it again (adminStandingProblem,
  // src/auth/principal.ts).
  readonly by: string;
  readonly updatedAt: string;
  // The lineage (PatRecord.lineageAt) of the token that set it, which
  // the runs' tokens inherit: a revoke-all since ends both. Absent on
  // entries set before the field existed; updatedAt stands in for it.
  readonly lineageAt?: string;
}

// The most pull mirrors site-wide, and per owner: each takes one CI run an
// hour from ore-ci's shared pool.
export const MAX_PULL_MIRRORS = 100;
export const MAX_PULL_MIRRORS_PER_OWNER = 10;

// The next number a pull request or an issue gets: they share one
// sequence, so "#12" names one thing in a repository.
export interface NumberCounter {
  readonly next: number;
}

export type PullRequestState = "open" | "closed" | "merged";

// One entry of the open index: enough to refuse a duplicate without
// reading every record.
export interface OpenPull {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  // The generation of the fork the head branch is in, for a pull request
  // from a fork.
  readonly headRepo?: string;
}

export type MergeMethod = "merge" | "squash" | "fast-forward";

export interface AutoMerge {
  readonly by: string;
  readonly at: string;
  readonly method: MergeMethod;
  // The head commit when it was asked: new commits end auto-merge.
  readonly head: string;
  // The asking token's scope, when it could do what a write token cannot
  // (merge into a branch only admins may push to).
  readonly scope?: "admin";
  // The asking token: its lineage (a revoke-all ends auto-merge exactly
  // when it ends the token, even for a request that raced it) and, for a
  // stored token, its id, so that deleting or expiring it ends auto-merge
  // too; a session's stand-in gives its end and the session's id instead,
  // so signing out, removing the passkey, unlinking GitHub or losing the
  // token behind the session's write scope ends auto-merge too
  // (sessionStanding, src/auth/principal.ts).
  readonly lineageAt?: string;
  readonly patId?: string;
  readonly expiresAt?: string;
  readonly sessionId?: string;
  // Asked for over ore's MCP server with an OAuth access token: the app's
  // grant (OAuthGrantRecord), so revoking the app, or the end of the
  // token behind it, ends auto-merge too.
  readonly grantId?: string;
  readonly deleteHeadBranch?: true;
  // On a branch with a merge queue (src/api/queue.ts): when it joined the
  // line, once nothing blocked it, and, first in line, the merge commit
  // being tested.
  readonly queuedAt?: string;
  readonly queue?: QueueBuild;
  // While one attempt makes its test: when it started (a lease, so two
  // attempts at once do not make two), and how many in a row failed to
  // start one.
  readonly building?: string;
  readonly queueRetries?: number;
}

// A merge queue's test of one pull request: the merge commit it would
// land, made of `head` on `base` (the branch's tip then) and held by a
// hidden ref;
// `ci` when a CI run tests it (none when the pipeline runs nothing for
// it, and the commit lands as soon as it is made).
export interface QueueBuild {
  readonly commit: string;
  readonly base: string;
  // The head it merged: a test of another head is no test of this one.
  readonly head: string;
  readonly at: string;
  readonly ci: boolean;
  // A batch (a rule's mergeQueueBatch): every pull request in it in line
  // order, this one first, each with the head it merged and its merge
  // commit, made on top of the one before it (the first on `base`).
  // `size` is how many of them, from the first, the test holds: all at
  // first, then half after each failure; `commit` is the merge commit of
  // the last one it holds. Neither is set for a test of one.
  readonly batch?: readonly QueueBatchEntry[];
  readonly size?: number;
}

export interface QueueBatchEntry {
  readonly number: number;
  readonly head: string;
  readonly commit: string;
}

// A merge preview (src/api/preview.ts): the merge commit of the pull
// request's head into its base as both stood at `at`, kept on a hidden ref
// and tested by CI as the base branch would test it. `conflicts` instead
// when files changed on both branches; `error` when no run could start.
export interface MergePreview {
  readonly base: string;
  readonly head: string;
  // The base branch's name: a retarget makes the preview stale.
  readonly branch?: string;
  readonly at: string;
  readonly by: string;
  readonly commit?: string;
  readonly ci?: boolean;
  readonly conflicts?: readonly string[];
  readonly error?: string;
}

// One pull request waiting to merge on its own, in the site-wide list the
// sweep reads. The list is written first and pruned on read, so an entry
// may name a pull request that no longer waits.
export interface AutoMergeEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly number: number;
}

// A repository whose default branch's pipeline has cron schedules, in the
// site-wide list the minute cron reads (src/ci/schedule.ts). Written when
// the default branch is pushed; the pipeline is read again when a
// schedule fires, so a stale entry runs nothing.
export interface CiScheduleEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly crons: readonly string[];
  // Who pushed the pipeline: the runs' `by`.
  readonly by: string;
}

// The most repositories with CI schedules, site-wide: the minute cron
// reads them all, from one catalog value (64 KiB; an entry with five long
// schedules takes about 250 bytes).
export const MAX_CI_SCHEDULED_REPOS = 200;
// The most CI runs one user may have in ore-ci at once, queued there or
// running, across their own repositories and the organisations they
// created (src/ci/active.ts, chargedUser): ore-ci runs every tenant's
// runs in one small pool, so one user's long pipelines would otherwise
// hold it all. Runs past it wait in ore, in the user's CI queue.
export const MAX_ACTIVE_CI_RUNS_PER_OWNER = 2;
// The most runs one user's CI queue holds; one more is refused, and
// recorded as not started.
export const MAX_QUEUED_CI_RUNS_PER_USER = 20;

// A run in ore-ci charged to a user; an entry older than the longest a
// run can take (MAX_CI_STEPS steps of MAX_CI_TIMEOUT_MINUTES, waiting
// aside) no longer counts. While ore asks ore-ci to start a run, its
// place is held by an entry whose id is CI_SLOT_PREFIX and a token,
// which counts for CI_START_CLAIM_MS only.
export interface CiActiveEntry {
  readonly id: string;
  readonly at: number;
  // The agent whose start this is, counted against its concurrentCiRuns.
  readonly agent?: string;
}
export const CI_ACTIVE_TTL_MS = 2 * 24 * 60 * 60 * 1000;
export const CI_SLOT_PREFIX = "slot:";
// How long a start may take before its place (a slot held, or a queued
// run claimed) is taken for dead: a Worker that stopped half way frees
// it, and the queued run is started again (ore-ci answers a second start
// of the same run with the first).
export const CI_START_CLAIM_MS = 5 * 60 * 1000;

// A run waiting in a user's CI queue, oldest first. Its start, which may
// be long (a mirror's deleted refs), is under its own key,
// keys.userCiQueued. `claimed` is when a drain took it to start it: it
// stays at the head, holding a place, until the start settles or the
// claim runs out.
export interface CiQueuedEntry {
  readonly id: string;
  readonly at: number;
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly kind: CiQueuedStart["kind"];
  // Two starts with the same one are one queued run (the same push
  // delivered twice, a pull mirror's next hour).
  readonly dedupe?: string;
  // Not yet in its repository's run history: no drain takes it (nor one
  // queued after it) until it is, or CI_START_CLAIM_MS have passed.
  readonly pending?: true;
  readonly claimed?: number;
  // The agent whose start this is (CiActiveEntry.agent).
  readonly agent?: string;
}

// What starts a queued run again: everything is read afresh from it when
// its turn comes (the pipeline at the commit, the environments' rules,
// the secrets, the mirror's settings), as for any other start.
export type CiQueuedStart =
  | {
      readonly kind: "run";
      readonly request: {
        readonly sha: string;
        readonly ref: string;
        readonly by: string;
        readonly trigger: CiRunRecord["trigger"];
        readonly schedule?: string;
        readonly key?: string;
        readonly inputs?: Readonly<Record<string, string>>;
        readonly byAdmin?: boolean;
        readonly approved?: string;
        readonly provenance?: Provenance;
      };
    }
  | {
      readonly kind: "mirror";
      readonly sha: string;
      readonly ref: string;
      readonly by: string;
      readonly requestId: string;
      readonly deleted: readonly {
        readonly ref: string;
        readonly before: string;
      }[];
    }
  // A finished run started again from its first step, as it was
  // (src/api/ci.ts, rerun).
  | {
      readonly kind: "restart";
      readonly id: string;
      // Only the failed steps run again; passed ones are replayed (7g).
      readonly failedOnly?: true;
    }
  | {
      readonly kind: "pull-mirror";
      readonly key: string;
      // Who it runs as: the admin who set it, or the one who asked for a
      // sync.
      readonly by: string;
      readonly lineageAt?: string;
    };

// A user's share of ore-ci's pool: the runs in ore-ci and those waiting
// for a place. One value, so a place is taken under its version.
export interface CiPool {
  readonly active: readonly CiActiveEntry[];
  readonly queued: readonly CiQueuedEntry[];
}

// A queued run's id (CiRunRecord.queued): ore's own, never ore-ci's.
export const CI_QUEUED_ID = /^q-[0-9a-f]{32}$/;

// One owner's share of that list, so that one account cannot fill it.
export const MAX_CI_SCHEDULED_REPOS_PER_OWNER = 10;

// A pull request: a request to bring the head branch's commits into the
// base branch, both in the same repository. The branches' commits are
// read live from Artifacts; the record keeps what Artifacts cannot say.
export interface PullRequestRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  // Everyone its edits have told of a mention (src/mentions.ts).
  readonly mentioned?: readonly string[];
  readonly state: PullRequestState;
  readonly author: string;
  // Written by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
  // Branch names, without refs/heads/.
  readonly base: string;
  readonly head: string;
  // Present when the head branch is in a fork of this repository: the
  // fork as it was named when the pull request was opened (found again by
  // generation). Its commits are copied to refs/pull/<number>/head.
  readonly headRepo?: {
    readonly owner: string;
    readonly name: string;
    readonly generation: string;
  };
  // The head commit when the pull request was opened, reopened or
  // retargeted. Once it is in the base, the pull request was merged
  // outside ore; a head branch reset to a commit the base already had is
  // not taken for a merge.
  readonly trackedHead: string;
  // A draft: open for review and comment, but not to be merged until it
  // is marked ready.
  readonly draft?: true;
  // Merge on its own once nothing blocks it, as `by` with `method`
  // (src/api/automerge.ts). Dropped when the pull request closes.
  readonly autoMerge?: AutoMerge;
  // The latest merge preview a writer asked for.
  readonly preview?: MergePreview;
  // The merge commits "update branch" made on the head, each with the
  // head it merged the base into (the last MAX_BASE_MERGES): an approval
  // of that head still counts for them, as only the base came in.
  readonly baseMerges?: readonly BaseMerge[];
  // Everyone who pushed commits to the head branch while the pull request
  // was open (the last MAX_PULL_PUSHERS): their code is in it, so neither
  // they nor their party may approve it, as its author may not
  // (src/api/reviews.ts, and the merge decision in src/api/pulls.ts).
  // Updating the branch with its base and merging do not count.
  readonly pushers?: readonly string[];
  // Users asked to review it who have not reviewed since (at most
  // MAX_REVIEWERS); a review by one takes them off.
  readonly reviewers?: readonly string[];
  // The repository owner's teams (slugs) asked to review (at most
  // MAX_TEAM_REVIEWERS); a review by any member takes the team off.
  readonly teamReviewers?: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  // Set when the state is closed.
  readonly closedAt?: string;
  readonly closedBy?: string;
  // Set when the state is merged. `by` is null when ore found the head
  // already in the base (merged outside ore's merge route).
  readonly merge?: {
    readonly at: string;
    readonly by: string | null;
    readonly method: MergeMethod | "external";
    // The commit the base branch moved to.
    readonly commit: string;
    // The head commit that was merged, and the base commit it was merged
    // into (null for an external merge, where ore did not see it).
    readonly head: string;
    readonly base: string | null;
    // Merged by the merge queue for the writer who queued it (`by`): the
    // approvals that counted as it landed, and whether only the branch
    // rule's queueRole let that writer merge.
    readonly queued?: {
      readonly approvedBy: readonly string[];
      readonly byQueueRole?: true;
    };
  };
  readonly locked?: ConversationLock;
  readonly reactions?: Reactions;
  // Set on a pull request brought over from GitHub, which ore keeps
  // closed or merged: its branches were not imported with it.
  readonly importedFrom?: ImportedFrom;
}

export type IssueState = "open" | "closed";

// Where a record brought over from GitHub came from: its page there and
// the GitHub login of whoever wrote it. ore records the import's starter
// as the author, as GitHub accounts are not ore users; pages show both.
export interface ImportedFrom {
  readonly url: string;
  readonly author: string;
  // A pull request's state on GitHub when it was imported.
  readonly state?: "open" | "closed" | "merged";
}

// An import of a GitHub repository's labels, milestones, issues, pull
// requests and their comments into a repository (src/imports/github.ts).
// The scheduled handler works through it a few pages a minute, in this
// order of phases:
//
//   labels, milestones  page by page
//   items               issues and pull requests, by when GitHub last
//                       changed them (`since`, then `page` among those
//                       changed at that same time)
//   comments            conversation comments, the same way; with
//                       GitHub's issues turned off, pull request by pull
//                       request (`page` is the number)
//   index               the search index of issues with comments (`page`
//                       is the number)
export type GithubImportPhase =
  "labels" | "milestones" | "items" | "comments" | "index";

export const GITHUB_IMPORT_PHASES: readonly GithubImportPhase[] = [
  "labels",
  "milestones",
  "items",
  "comments",
  "index",
];

export interface GithubImportCounts {
  readonly labels: number;
  readonly milestones: number;
  readonly issues: number;
  readonly pulls: number;
  readonly comments: number;
  // Records left out: past a limit, or for a number not reserved.
  readonly skipped: number;
  // An update's issues and pull requests imported before that changed on
  // GitHub since (absent in imports made before updates existed).
  readonly updated?: number;
}

export interface GithubImportJob {
  readonly id: string;
  // The GitHub repository, "owner/name".
  readonly source: string;
  readonly by: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly state: "running" | "done" | "failed" | "cancelled";
  readonly phase: GithubImportPhase;
  // Where the phase is: a page from 1, or a number (see above).
  readonly page: number;
  // For items and comments: GitHub's update time the phase reached.
  readonly since?: string;
  // An update of an earlier import: items and comments are read from
  // this GitHub update time (when the last finished import started), new
  // ones are added and imported issues and pull requests that changed
  // are brought up to date. Absent: a first import.
  readonly from?: string;
  // GitHub's issues are turned off: pull requests are listed on their
  // own, and their comments fetched one pull request at a time.
  readonly issuesOff?: true;
  // The highest issue or pull request number on GitHub when the import
  // started: numbers up to it are kept for the import, and anything
  // opened on ore meanwhile is numbered after it.
  readonly highest: number;
  // GitHub's rate limit ran out: the next page waits until then.
  readonly notBefore?: string;
  // Minutes in a row the next page failed (MAX_IMPORT_RETRIES ends it).
  readonly retries?: number;
  // A GitHub token for private repositories and a higher rate limit,
  // sealed (purpose "catalog", githubImportContext) and dropped when the
  // import ends.
  readonly token?: Sealed;
  readonly counts: GithubImportCounts;
  readonly finishedAt?: string;
  readonly error?: string;
}

// Repositories with a running GitHub import, for the scheduled handler.
// `at`: when it was listed (an entry whose import is not written yet is
// kept for a while).
export interface GithubImportEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly at?: string;
}

export const MAX_GITHUB_IMPORTS = 20;
// One owner's share of those, so that one account cannot take them all.
export const MAX_GITHUB_IMPORTS_PER_OWNER = 3;

// Known vulnerabilities in a repository's npm dependencies, from its
// package-lock.json on the default branch and the OSV database
// (src/security/dependencies.ts).
export type AlertSeverity =
  "critical" | "high" | "moderate" | "low" | "unknown";

export interface DependencyAlert {
  // The advisory: a GHSA id where OSV has one, else OSV's own.
  readonly id: string;
  readonly package: string;
  readonly version: string;
  readonly severity: AlertSeverity;
  readonly summary: string;
  // The first version that fixes it, when the advisory names one.
  readonly fixed?: string;
  // Other names for it (CVE ids).
  readonly aliases?: readonly string[];
  // Only a development dependency is affected.
  readonly dev?: true;
}

export interface DependencyScan {
  readonly scannedAt: string;
  // The default branch's commit scanned, and its lockfile's SHA-256: an
  // unchanged lockfile is not read twice in a day.
  readonly sha: string;
  readonly digest: string | null;
  // Packages (name@version) in the lockfile; 0 without one.
  readonly packages: number;
  readonly alerts: readonly DependencyAlert[];
  // Alerts past MAX_DEPENDENCY_ALERTS, left out.
  readonly omitted?: number;
  readonly error?: string;
}

// An alert set aside by a writer, by its key (dependencyAlertKey); it
// stays set aside while the same advisory affects the same version.
export interface DependencyDismissal {
  readonly by: string;
  readonly at: string;
  readonly reason: "not_used" | "tolerable" | "no_fix" | "inaccurate";
  readonly comment?: string;
}

export function dependencyAlertKey(alert: {
  readonly id: string;
  readonly package: string;
  readonly version: string;
}): string {
  return `${alert.id} ${alert.package}@${alert.version}`;
}

// Repositories with a lockfile, for the daily rescan; `pushed` marks one
// whose default branch moved since its last scan.
export interface DependencyScanEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly scannedAt: string;
  readonly pushed?: true;
}

export const MAX_DEPENDENCY_ALERTS = 150;
export const MAX_DEPENDENCY_DISMISSALS = 100;
// About 230 bytes an entry at worst (two 63-character names), so the
// list stays one catalog value; it is also checked in bytes when written.
export const MAX_DEPENDENCY_SCANNED_REPOS = 250;
// One owner's share of that list, so that one account cannot fill it
// and leave everyone else's repositories without daily scans.
export const MAX_DEPENDENCY_SCANNED_REPOS_PER_OWNER = 25;
export type IssueCloseReason = "completed" | "not_planned";

// An issue: a bug, a task or a question, with labels and assignees.
export interface IssueRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  // Everyone its edits have told of a mention (src/mentions.ts).
  readonly mentioned?: readonly string[];
  readonly state: IssueState;
  readonly author: string;
  // Written by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
  // Label ids: a label deleted and made again under the same name gets a
  // new id, so it does not return to the issues the old one was on.
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
  // How many comments it has (the ids are in their own index).
  readonly comments: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  // Set when the state is closed. `closedBy` is absent when a pull
  // request merged outside ore closed it; `closedByPull` names the pull
  // request whose merge closed it.
  readonly closedAt?: string;
  readonly closedBy?: string;
  readonly closeReason?: IssueCloseReason;
  readonly closedByPull?: number;
  // The id of its milestone, if any. A milestone deleted since is no
  // longer shown.
  readonly milestone?: string;
  readonly reactions?: Reactions;
  // Set while only writers may comment (src/api/locks.ts).
  readonly locked?: ConversationLock;
  // Transfers (src/api/transfer.ts). On the issue moved away: where it
  // went, and while moving, the transfer that froze it. On the copy: where
  // it came from, and until the original records the move, the
  // transfer's id (the copy is hidden until then).
  readonly transferred?: IssueTransfer;
  readonly transferring?: {
    readonly id: string;
    readonly at: string;
    readonly by: string;
  };
  readonly transferredFrom?: IssueTransfer;
  readonly pendingTransfer?: string;
  // Set on an issue brought over from GitHub (src/imports/github.ts).
  readonly importedFrom?: ImportedFrom;
}

export interface IssueTransfer {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly number: number;
  readonly at: string;
  readonly by: string;
}

// How long a transfer may hold an issue frozen; one that stopped midway
// stops holding it after this.
export const TRANSFER_FREEZE_MS = 10 * 60_000;

// Why an issue takes no writes: it was moved, or is being moved. Null
// when it takes them.
export function transferBlock(
  issue: IssueRecord,
  now = Date.now(),
): string | null {
  if (issue.transferred !== undefined)
    return "the issue was transferred to another repository";
  if (
    issue.transferring !== undefined &&
    now - Date.parse(issue.transferring.at) < TRANSFER_FREEZE_MS
  )
    return "the issue is being transferred; try again shortly";
  return null;
}

export interface ConversationLock {
  readonly at: string;
  readonly by: string;
}

// A milestone: a set of issues working towards a date. `dueOn` is a
// calendar date (YYYY-MM-DD) or null.
export interface MilestoneRecord {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly dueOn: string | null;
  readonly state: IssueState;
  readonly createdAt: string;
  readonly closedAt?: string;
}

// One issue in a milestone's index, with whether it is closed: what the
// milestone's progress counts. Kept by catalog.syncMilestoneIssue after
// each issue write that changes either.
export interface MilestoneIssue {
  readonly n: number;
  readonly closed: boolean;
}

export const MAX_MILESTONES_PER_REPO = 100;

// What a commit's signature is, as its object says (src/git/sshsig.ts):
// none, an SSH signature with the key it names and whether it verifies
// over the commit, or an OpenPGP or X.509 one, not checked. A commit's
// object never changes, so this is kept once read; who the key belongs
// to, and whether the committer's address is theirs, are looked up each
// time it is shown (src/api/signatures.ts).
export interface CommitSignatureRecord {
  // "unreadable": the object could not be read from the pack (too large,
  // or not sent), kept so it is not read again.
  readonly format: "none" | "unreadable" | "ssh" | "gpg" | "x509";
  readonly valid?: boolean;
  readonly keyType?: string;
  readonly digest?: string;
  readonly fingerprint?: string;
}

// A project board: a repository's issues, pull requests and notes laid
// out in columns. Its summary is in the repository's index of projects
// (keys.repoProjects); its columns and cards are one value of their own
// (keys.project), so a board's moves never rewrite the index.
export interface ProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly state: IssueState;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly closedAt?: string;
}

// A card names an issue or a pull request by number, or holds a note.
export interface ProjectCard {
  readonly id: string;
  readonly kind: "issue" | "pull" | "note";
  readonly number?: number;
  readonly note?: string;
  readonly addedBy: string;
  readonly addedAt: string;
}

export interface ProjectColumn {
  readonly id: string;
  readonly name: string;
  readonly cards: readonly ProjectCard[];
}

export interface ProjectBoard {
  readonly columns: readonly ProjectColumn[];
}

// A wiki page in the wiki's index: what its list and sidebar show.
export interface WikiEntry {
  readonly slug: string;
  readonly title: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

// One saved version of a page, as its history lists it.
export interface WikiChange {
  readonly version: number;
  readonly title: string;
  readonly at: string;
  readonly by: string;
  readonly message: string;
  // This version deleted the page (it has no text).
  readonly deleted?: true;
}

// A wiki page: its slug (fixed when it is made, from its first title) and
// its current version, with the last WIKI_REVISIONS changes. A deleted
// page stays as a tombstone (`deleted`, no text) so a page made again
// under its slug numbers its versions on from it, and never reuses a
// revision's key.
export interface WikiPageRecord {
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly history: readonly WikiChange[];
  readonly deleted?: true;
}

// The text of a page at one version.
export interface WikiRevision {
  readonly title: string;
  readonly body: string;
}

// A gist in its owner's list: what the list shows.
export interface GistEntry {
  readonly id: string;
  readonly description: string;
  readonly public: boolean;
  // The first file's name, and how many files there are.
  readonly file: string;
  readonly files: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GistFile {
  readonly name: string;
  readonly content: string;
}

// One saved version of a gist, as its revisions list it.
export interface GistChange {
  readonly version: number;
  readonly at: string;
  // Files added, changed and removed from the version before.
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
}

// A gist: files of text a user shares. A public one is listed on its
// owner's gists; a secret one is not, but anyone with its address can
// read it (its id is random). Every save is a new version; the last
// GIST_REVISIONS versions' files are kept and can be read back.
export interface GistRecord {
  readonly id: string;
  readonly owner: string;
  readonly description: string;
  readonly public: boolean;
  readonly files: readonly GistFile[];
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly history: readonly GistChange[];
}

export interface GistRevision {
  readonly description: string;
  readonly files: readonly GistFile[];
}

// A discussion: a conversation that is not work to do (a question, an
// idea, an announcement), numbered on its own from 1. Comments are
// top-level or a reply to one top-level comment (one level deep). A Q&A
// discussion may mark one top-level comment as its answer.
export interface DiscussionRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly category: DiscussionCategory;
  readonly author: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  // Comments and replies.
  readonly comments: number;
  readonly upvotes: number;
  readonly answer?: {
    readonly id: string;
    readonly by: string;
    readonly at: string;
  };
  readonly closed?: { readonly at: string; readonly by: string };
  readonly locked?: ConversationLock;
  // When the title or text was last edited.
  readonly editedAt?: string;
  // Everyone its edits have told of a mention (src/mentions.ts).
  readonly mentioned?: readonly string[];
}

// A comment in its discussion's index, oldest first: enough to page by
// top-level comment with their replies.
export interface DiscussionCommentEntry {
  readonly id: string;
  readonly replyTo?: string;
}

export interface DiscussionCommentRecord {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  // The top-level comment this replies to.
  readonly replyTo?: string;
  // Deleted: its text is gone, its replies stay.
  readonly deleted?: { readonly at: string; readonly by: string };
}
export const MAX_BASE_MERGES = 20;
// Pushers a pull request remembers (PullRequestRecord.pushers): far more
// distinct writers than ever push to one pull request's head; past it the
// earliest are forgotten.
export const MAX_PULL_PUSHERS = 50;
export const MAX_REVIEWERS = 15;
export const MAX_TEAM_REVIEWERS = 5;

// What happened to an issue or pull request besides its comments and
// reviews, newest last, at most MAX_TIMELINE (src/events/timeline.ts).
export const MAX_TIMELINE = 200;

export interface TimelineEntry {
  readonly action: string;
  readonly by: string;
  readonly at: string;
  // The state after the change: label names, assignees, the milestone's
  // title (null when cleared).
  readonly labels?: readonly string[];
  readonly assignees?: readonly string[];
  readonly milestone?: string | null;
  // A renamed title.
  readonly title?: { readonly from: string; readonly to: string };
  // Users newly asked to review.
  readonly reviewers?: readonly string[];
  // Teams (slugs of the owner's) newly asked to review.
  readonly teams?: readonly string[];
  // Closed by this pull request's merge.
  readonly pull?: number;
  // Why a merge queue took the pull request out.
  readonly reason?: string;
}

export interface BaseMerge {
  readonly commit: string;
  readonly parent: string;
}
export const MAX_ISSUES_PER_MILESTONE = 1500;

export interface IssueCommentRecord {
  readonly id: string;
  readonly author: string;
  // Written by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
  readonly authorKind: UserKind;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly reactions?: Reactions;
  readonly importedFrom?: ImportedFrom;
  // Everyone its edits have told of a mention (src/mentions.ts).
  readonly mentioned?: readonly string[];
}

// A label a repository's issues can carry. Names are unique ignoring
// case.
export interface LabelRecord {
  readonly id: string;
  readonly name: string;
  // Six hex digits, without "#".
  readonly color: string;
  readonly description: string;
}

export const MAX_ISSUE_TITLE = 256;
export const MAX_ISSUE_BODY_BYTES = 32 * 1024;
export const MAX_COMMENTS_PER_ISSUE = 1000;
export const MAX_LABELS_PER_REPO = 100;
export const MAX_LABELS_PER_ISSUE = 20;
export const MAX_ASSIGNEES_PER_ISSUE = 10;
// Shared with the web UI, which cannot import this module.
export {
  MAX_LABEL_DESCRIPTION,
  MAX_LABEL_NAME,
  MAX_MILESTONE_DESCRIPTION,
  MAX_MILESTONE_TITLE,
  MAX_SUGGESTIONS_PER_COMMIT,
} from "./limits";
// The most issues one pull request's merge closes.
export const MAX_CLOSED_BY_PULL = 20;

// OAuth for the MCP server (src/auth/oauth.ts, src/api/oauthserver.ts).
//
// A client registered with Dynamic Client Registration (RFC 7591). A
// client whose id is a URL (a Client ID Metadata Document) has no
// record: its document is fetched instead. Written with a TTL until a
// user first approves it, so registrations nobody uses go away.
export interface OAuthClientRecord {
  readonly id: string;
  // What the client calls itself: unverified, shown as such.
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly createdAt: string;
  // When a user first approved it; from then on it is kept.
  readonly approvedAt?: string;
}

// The access a user chose on the consent page, as a fine-grained token
// carries it (src/auth/pat.ts): never admin.
export interface OAuthAccess {
  readonly scope: "read" | "write";
  readonly repositories?: readonly PatRepository[];
  readonly actions?: readonly PatAction[];
}

// An authorization code, keyed by its HMAC: single use, for a minute.
// Redeeming it records the grant it made (redeemedBy), so a second
// redemption is seen and revokes that grant (RFC 6749 section 4.1.2).
export interface OAuthCodeRecord extends OAuthAccess {
  readonly login: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly resource: string;
  // PKCE: base64url(SHA-256(verifier)); only S256 is taken.
  readonly challenge: string;
  // The token the approving session acted through, and its lineage
  // (OAuthGrantRecord.parentPatId).
  readonly parentPatId: string;
  readonly lineageAt: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly redeemedBy?: string;
}

// One issued token's HMAC and when it stops working.
export interface OAuthTokenHash {
  readonly hash: string;
  readonly expiresAt: string;
}

// An app a user connected: what they approved, for which client and
// resource, and the HMACs of its current refresh token, the refresh
// tokens it replaced (a second use of one revokes the grant) and its
// live access tokens. Revoking deletes the record, which ends every
// token at once.
export interface OAuthGrantRecord extends OAuthAccess {
  readonly id: string;
  readonly login: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  // The MCP endpoint the tokens are for (RFC 8707): "<origin>/mcp".
  readonly resource: string;
  // The token the approving session acted through (the session's own
  // token, or the one behind its passkey or GitHub link): the grant
  // works only while that token lives, and never past its expiry.
  readonly parentPatId: string;
  // The parent's lineage: a revoke-all ends the grant with the parent.
  readonly lineageAt: string;
  readonly createdAt: string;
  // When its refresh token was last used.
  readonly refreshedAt?: string;
  readonly refresh: OAuthTokenHash;
  readonly usedRefresh: readonly string[];
  readonly access: readonly OAuthTokenHash[];
}

// A browser session (src/auth/session.ts): the HMAC of its secret, whose
// it is and how it was started: with a token (patId) or by signing in
// with GitHub (githubId, the linked account's numeric id). Exactly one of
// the two is set.
export interface SessionRecord {
  readonly id: string;
  readonly hash: string;
  readonly login: string;
  readonly patId?: string;
  readonly githubId?: string;
  // Started with one of the user's passkeys (src/api/passkeys.ts).
  readonly passkeyId?: string;
  // Signed in with a token or GitHub, waiting for the passkey the user
  // requires (two-factor): a pending session lets nothing in, and lives
  // minutes. Once the passkey answers, a new session replaces it.
  readonly pending?: true;
  readonly createdAt: string;
  readonly expiresAt: string;
}

// An SSH public key a user added (src/auth/sshkey.ts parses it). The
// user's list is the truth; the claim, keyed by the key's SHA-256,
// finds the user from a key the SSH gateway was shown, and keeps one
// key from belonging to two users.
export interface SshKeyRecord {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  // The key blob, base64 (the second field of a .pub line).
  readonly key: string;
  // "SHA256:..." as ssh-keygen prints it.
  readonly fingerprint: string;
  // The same SHA-256 in hex: the claim's key.
  readonly digest: string;
  readonly createdAt: string;
  // The lineage (PatRecord.lineageAt) of the token that added it: a
  // revoke-all ends the key exactly when it ends that token, even for an
  // add that raced the revoke.
  readonly lineageAt?: string;
  // When the token that added it expires, if it does: the key ends then
  // too, so a short-lived token cannot leave lasting git access behind.
  readonly expiresAt?: string;
}

// Who holds a key: a user (`login`), or, for a deploy key, a repository
// (`repo`: its home, as repoHome gives it, which a rename does not change,
// and its generation; `login` is then empty). One claim per key, so a key
// is a user's or one repository's, never both.
export interface SshKeyClaim {
  readonly login: string;
  readonly id: string;
  readonly repo?: { readonly home: string; readonly generation: string };
}

// A deploy key (docs/how-it-works.md, "Deploy keys"): an SSH key that
// fetches, and with `write` pushes, one repository and nothing else. It
// acts for the admin who added it (`by`), never with more than that admin
// still has there, and ends with that admin's token lineage as a user's
// key does.
export interface DeployKeyRecord extends SshKeyRecord {
  readonly by: string;
  readonly write?: true;
}

export const MAX_DEPLOY_KEYS = 50;

export const MAX_SSH_KEYS_PER_USER = 50;

// A passkey (WebAuthn credential) a user signs in with. The user's set is
// the truth; the claim, keyed by the SHA-256 of the credential id, finds
// the user at sign-in (a passkey names no user), and keeps one credential
// from belonging to two users. Added from a session started with an
// admin-scoped token (`patId`): like a linked GitHub account, a passkey
// session writes while that token lives, else reads. A revoke-all ends
// every passkey added before it.
export interface PasskeyRecord {
  // The credential id, base64url.
  readonly id: string;
  readonly name: string;
  readonly key: StoredKey;
  readonly signCount: number;
  readonly createdAt: string;
  // The lineage of the token that added it (lineageOf): a revoke-all
  // after that lineage began ends the passkey, even one added while the
  // revoke ran.
  readonly lineageAt?: string;
  readonly lastUsedAt?: string;
  // The token that added it: a passkey session writes while it lives.
  readonly patId: string;
  // The challenges it signed that are still fresh, so a captured
  // sign-in cannot be sent again while its challenge would pass.
  readonly used?: readonly string[];
}

// An authenticator app's secret (TOTP, src/auth/totp.ts), sealed under
// CI_SECRETS_KEY ("catalog", bound to the user), and the last time step a
// code was accepted for, so no code signs in twice.
export interface TotpRecord {
  readonly sealed: Sealed;
  readonly createdAt: string;
  readonly lineageAt: string;
  readonly lastStep?: number;
}

// Single-use recovery codes, for when no other factor is at hand: HMACs
// under PAT_PEPPER, each removed once used.
export interface RecoveryCodes {
  readonly hashes: readonly string[];
  readonly createdAt: string;
  readonly lineageAt: string;
}

// A user's second factors: passkeys, an authenticator app, recovery codes;
// whether signing in with a token or GitHub also takes one of them
// (two-factor); and recent wrong codes, which pause code sign-ins.
export interface PasskeySet {
  readonly passkeys: readonly PasskeyRecord[];
  readonly required?: boolean;
  readonly totp?: TotpRecord;
  readonly recovery?: RecoveryCodes;
  // Wrong codes in the current window; `strikes` counts the windows in a
  // row that ended paused, each doubling the next pause (src/api/totp.ts).
  readonly failures?: {
    readonly count: number;
    readonly since: string;
    readonly strikes?: number;
  };
}

export interface PasskeyClaim {
  readonly login: string;
  readonly id: string;
}

// Whether a second factor added under a token of this lineage still
// counts: a revoke-all ends every factor added before it.
export function isLineageLive(lineageAt: string, user: UserRecord): boolean {
  return (
    user.tokensValidFrom === undefined ||
    Date.parse(lineageAt) >= Date.parse(user.tokensValidFrom)
  );
}

// Whether a passkey still signs in: one registered under a token lineage
// a revoke-all ended does not.
export function isPasskeyLive(
  passkey: PasskeyRecord,
  user: UserRecord,
): boolean {
  return isLineageLive(passkey.lineageAt ?? passkey.createdAt, user);
}

// Whether a live factor can answer a second-factor challenge.
export function canAnswerSecondFactor(
  set: PasskeySet,
  user: UserRecord,
): boolean {
  return (
    set.passkeys.some((passkey) => isPasskeyLive(passkey, user)) ||
    (set.totp !== undefined && isLineageLive(set.totp.lineageAt, user))
  );
}

// Whether the user's token and GitHub sign-ins take a second factor: what
// an organisation that requires two-factor asks of its members.
export function twoFactorOn(set: PasskeySet, user: UserRecord): boolean {
  return set.required === true && canAnswerSecondFactor(set, user);
}

export const MAX_PASSKEYS_PER_USER = 10;
export const MAX_SSH_KEY_TITLE = 100;

// The GitHub account a user may sign in with (src/api/oauth.ts). The id
// is GitHub's numeric user id, which never changes; the login is as it
// was when the account was linked, for display only.
export interface GithubLink {
  readonly id: string;
  readonly login: string;
  readonly linkedAt: string;
  // The admin-scoped token whose session made the link. A GitHub session
  // writes only while that token lives (src/auth/principal.ts); absent on
  // links made before the field existed, which read only.
  readonly patId?: string;
  // The lineage of that token (PatRecord.lineageAt): a revoke-all ends the
  // link exactly when it ends the token, even for a link that raced it.
  readonly lineageAt?: string;
}

// Names the web UI uses for its own pages, which no user or organisation
// may take: "/login" must not be someone's profile.
export const RESERVED_OWNER_NAMES: ReadonlySet<string> = new Set([
  ".well-known",
  "admin",
  "api",
  "assets",
  "explore",
  "favicon.ico",
  "gists",
  "health",
  "join",
  // A map of ore for language models (src/api/llms.ts).
  "llms.txt",
  "login",
  "logout",
  // ore's MCP server (src/mcp/endpoint.ts).
  "mcp",
  "new",
  // ore's OAuth server for MCP clients (src/api/oauthserver.ts).
  "oauth",
  "robots.txt",
  "search",
  "settings",
  // ore's status page (src/status.ts).
  "status",
  "ui",
  // The container registry's API (src/oci/registry.ts).
  "v2",
  "work",
]);

// A user's email: a verified address and what ore sends to it
// (src/api/email.ts). An address is set only once its code is entered.
export type EmailNotify = "participating" | "all" | "off";

export interface EmailSettings {
  readonly address: string | null;
  readonly verifiedAt: string | null;
  // "participating": mentions, review requests and the threads the user
  // takes part in; "all": also everything in the repositories they watch.
  readonly notify: EmailNotify;
  // An address waiting for its code: the code's HMAC, when it ends, how
  // many wrong tries it has had, and when it was sent (for resending).
  readonly pending?: {
    readonly address: string;
    readonly hash: string;
    readonly expiresAt: string;
    readonly sentAt: string;
    readonly tries: number;
  };
  // Codes sent on `day` (UTC, YYYY-MM-DD) and the last one's time: kept
  // when the address is removed, so removing it does not lift the limits.
  readonly codes?: {
    readonly day: string;
    readonly count: number;
    readonly lastAt: string;
  };
  // Mention and review-request emails sent in `hour` (UTC,
  // YYYY-MM-DDTHH), per actor's login, so that one user cannot make ore
  // email another without end (src/events/notify.ts).
  readonly prompted?: {
    readonly hour: string;
    readonly by: readonly (readonly [login: string, sent: number])[];
  };
}

// One entry of a user's session index: enough to prune without reading
// each session.
export interface SessionEntry {
  readonly id: string;
  readonly expiresAt: string;
}

// The most sessions a user keeps; signing in past it ends the oldest.
export const MAX_SESSIONS_PER_USER = 20;

// An Idempotency-Key a caller sent with a POST that creates something
// (src/api/idempotency.ts), kept under its digest in the caller's slot.
// Pending while the request runs; once it answered 2xx, its answer.
export interface IdempotencyRecord {
  // SHA-256 (base64url) of the token, method, path, query and body.
  readonly fingerprint: string;
  // Which request holds a pending claim (a random id), so only it
  // finishes or releases it.
  readonly claim: string;
  readonly at: string;
  readonly expiresAt: string;
  readonly response?: {
    readonly status: number;
    readonly contentType: string;
    readonly location?: string;
    // The body as sent, or, past MAX_IDEMPOTENT_BODY_BYTES, a reference
    // to what was made: its id, number, name and the like.
    readonly body: string;
    readonly reference?: true;
  };
}

// One entry of a caller's idempotency index: the key's digest and when
// it expires (seconds since the epoch), enough to count and prune.
export interface IdempotencyEntry {
  readonly d: string;
  readonly e: number;
}

// How long a key is kept once claimed, how many a caller may hold at
// once (an entry is about 45 bytes: live and expired ones together stay
// within one value), how long a pending claim stands before another
// request may take it over (a request that died), and the largest
// answer kept whole.
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
export const MAX_IDEMPOTENCY_KEYS = 500;
export const IDEMPOTENCY_STALE_MS = 10 * 60_000;
export const MAX_IDEMPOTENT_BODY_BYTES = 24 * 1024;

export type UserKind = "human" | "agent";

export type ReviewVerdict = "approve" | "request_changes" | "comment";

// One entry of a pull request's review index: what the merge decision
// needs without reading every review.
export interface ReviewSummary {
  readonly id: string;
  readonly author: string;
  readonly authorKind: UserKind;
  readonly verdict: ReviewVerdict;
  // The head commit the review looked at.
  readonly commit: string;
  readonly at: string;
  readonly dismissed?: true;
}

export type ReviewIndex = readonly ReviewSummary[];

export interface ReviewRecord extends ReviewSummary {
  readonly body: string;
  // Written by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
  // The threads the review's findings opened.
  readonly threads: readonly string[];
  readonly dismissal?: {
    readonly by: string;
    readonly at: string;
    readonly reason: string;
  };
}

export type FindingSeverity = "info" | "warning" | "error";

export interface CommentRecord {
  readonly id: string;
  readonly author: string;
  // Written by an agent: for whom, and in which session.
  readonly provenance?: Provenance;
  readonly authorKind: UserKind;
  readonly body: string;
  readonly at: string;
  readonly editedAt?: string;
  // Everyone its edits have told of a mention (src/mentions.ts).
  readonly mentioned?: readonly string[];
}

// A thread: a finding of a review or a comment on its own, on a line of
// a file at a commit or on the pull request as a whole, with replies.
// The opening comment is the record itself; replies are CommentRecords.
export interface ThreadRecord extends CommentRecord {
  readonly review?: string;
  readonly commit: string;
  // Absent for a thread on the pull request as a whole.
  readonly path?: string;
  readonly line?: number;
  // Which side of the diff the line is on: the head ("new") or the merge
  // base ("old").
  readonly side?: "new" | "old";
  readonly severity?: FindingSeverity;
  readonly category?: string;
  // Replacement for the line, offered by the reviewer (empty: delete the
  // line); applied as a commit through the suggestions route.
  readonly suggestion?: string;
  readonly resolved: boolean;
  readonly resolvedBy?: string;
  readonly resolvedAt?: string;
  // Set when the suggestion was applied as a commit on the head branch.
  readonly applied?: {
    readonly commit: string;
    readonly by: string;
    readonly at: string;
  };
  readonly replies: readonly string[];
  readonly importedFrom?: ImportedFrom;
}

export interface ThreadSummary {
  readonly id: string;
  readonly resolved: boolean;
}

export type ThreadIndex = readonly ThreadSummary[];

// A check posted on a commit by a user or an agent: a linter, a test
// suite, a security scanner. Its id is "<login>/<name>": the poster's
// login is part of the name, so nobody posts as another.
export type CheckStatus = "queued" | "in_progress" | "completed";
export type CheckConclusion =
  "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out";
export type AnnotationLevel = "notice" | "warning" | "failure";

export interface CheckAnnotation {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly level: AnnotationLevel;
  readonly message: string;
  readonly title?: string;
}

export interface CheckSummary {
  readonly id: string;
  readonly status: CheckStatus;
  readonly conclusion?: CheckConclusion;
  readonly updatedAt: string;
}

export interface CheckRecord extends CheckSummary {
  readonly sha: string;
  readonly by: string;
  readonly byKind: UserKind;
  readonly title?: string;
  readonly summary?: string;
  readonly detailsUrl?: string;
  readonly annotations: readonly CheckAnnotation[];
  readonly startedAt: string;
  readonly completedAt?: string;
}

export const MAX_CHECKS_PER_COMMIT = 50;
// Room kept past MAX_CHECKS_PER_COMMIT for checks a branch rule requires
// (requiredChecks), so that one poster filling a commit with throwaway
// checks cannot keep a required one off it: as many as one rule may
// require (MAX_REQUIRED_CHECKS), which keeps the index small.
export const REQUIRED_CHECK_ROOM = 20;
export const MAX_ANNOTATIONS_PER_CHECK = 100;
// A check record stays well under stratadb's 64 KiB value cap.
export const MAX_CHECK_RECORD_BYTES = 56 * 1024;

export const MAX_REVIEWS_PER_PULL = 200;
export const MAX_THREADS_PER_PULL = 500;
export const MAX_REPLIES_PER_THREAD = 100;
export const MAX_FINDINGS_PER_REVIEW = 100;
export const MAX_COMMENT_BYTES = 8 * 1024;
export const MAX_REVIEW_BODY_BYTES = 32 * 1024;

export const MAX_PULL_TITLE = 256;
export const MAX_PULL_BODY_BYTES = 32 * 1024;
export const MAX_OPEN_PULLS = 1000;

export const MAX_CI_SECRETS = 50;
export const MAX_CI_SECRET_BYTES = 16 * 1024;
// Environments: bounded so a repository's index stays far below
// stratadb's value cap (10 x (10 x 100 + 6 x 40 + 20 x 80) bytes).
export const MAX_ENVIRONMENTS = 10;
export const MAX_ENVIRONMENT_REFS = 10;
export const MAX_ENVIRONMENT_REVIEWERS = 6;
export const MAX_ENVIRONMENT_SECRETS = 20;
// A CI bisect (src/api/bisect.ts): the first commit on a branch's
// first-parent line between a good and a bad commit whose run fails.
// `commits` runs oldest first, after `good` and ending at `bad`; the culprit
// lies in commits (lo, hi], lo -1 standing for `good`. The bad commit
// runs first: until its run fails (`confirmed`), nothing is narrowed. One
// runs at a time.
export interface BisectRecord {
  readonly id: string;
  readonly branch: string;
  readonly good: string;
  readonly bad: string;
  readonly by: string;
  readonly at: string;
  // The lineage of the token that started it: its runs start in `by`'s
  // name only while they still could (standingProblem).
  readonly lineageAt?: string;
  readonly commits: readonly string[];
  readonly lo: number;
  readonly hi: number;
  // Whether the bad commit's run failed.
  readonly confirmed?: boolean;
  // The commit being tested and its run (null when it never got an id,
  // or while it waits in its user's CI queue as `queued`).
  readonly probe?: {
    readonly sha: string;
    readonly run: string | null;
    readonly queued?: string;
  };
  // Each tested commit's outcome, in the order tested.
  readonly tried: readonly {
    readonly sha: string;
    readonly run: string | null;
    readonly passed: boolean;
  }[];
  readonly state: "running" | "found" | "stopped";
  readonly culprit?: string;
  readonly reason?: string;
  readonly finishedAt?: string;
}

// The most commits one bisect searches, and the bisects a repository's
// history keeps (finished ones drop their commit list).
export const MAX_BISECT_COMMITS = 500;
export const MAX_BISECT_RECORDS = 10;

export const MAX_DEPLOYMENT_RECORDS = 100;
// Runs held for approval at once: each is at most 10 entries, so the
// pending ones (never trimmed) stay under the history's bounds.
export const MAX_WAITING_DEPLOYMENTS = 10;
export const MAX_DEPLOYMENT_HISTORY_BYTES = 60_000;

// Names are at most 63 characters, so a list entry is at most 66 bytes of
// JSON and a map entry at most 76: these bounds keep every record under
// stratadb's value cap.
export const MAX_REPOS_PER_OWNER = 900;
export const MAX_ORG_MEMBERS = 750;
export const MAX_COLLABORATORS = 750;
export const MAX_TEAMS = 50;
// As many as an organisation's members.
export const MAX_TEAM_MEMBERS = 750;
export const MAX_REPO_TEAMS = 25;
export const MAX_TEAM_NAME = 80;
export const MAX_TEAM_DESCRIPTION = 280;
export const MAX_PATS_PER_USER = 100;
// The apps one user may have connected over OAuth at once.
export const MAX_OAUTH_GRANTS_PER_USER = 50;
export const MAX_PUSH_RECORDS = 50;
// The push history is also trimmed by size, because ref names can be long.
export const MAX_PUSH_HISTORY_BYTES = 60_000;
// The run history follows the same two bounds.
export const MAX_CI_RUN_RECORDS = 50;
export const MAX_CI_RUN_HISTORY_BYTES = 60_000;

export type { PatRecord, BranchRules };

// Stars have one key per star, both under the repository (which decides
// whether a user starred it, and counts them) and under the user (an index
// of it, newest first), so neither side is capped.

// Pull requests waiting to merge on their own, site-wide.
export const MAX_AUTO_MERGES = 500;

// Topics: lower-case words joined by hyphens.
export const TOPIC_PATTERN = /^[a-z0-9][a-z0-9-]{0,34}$/;
export const MAX_TOPICS = 10;

// The explore page's lists: recently active public repositories, and the
// public repositories under each topic, newest first. Entries may since
// be gone, private or another repository of that name; readers check
// and prune. 250 of the longest names stay well under a record's cap.
export interface ExploreEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly at: string;
}
export const MAX_EXPLORE_ENTRIES = 250;
// How long an entry stays where it is in the recent list before activity
// moves it to the front again (so pushes do not write the list each time).
export const EXPLORE_REFRESH_MS = 60 * 60 * 1000;

// One starred repository in its user's index. The repository
// may since be gone or another of that name (another generation); readers
// check.
export interface StarEntry {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly at: string;
}

// A starred repository in its user's index, and its place in the listing
// (the `before` cursor of the page after it).
export interface ListedStar extends StarEntry {
  readonly cursor: string;
}

// A fork as its source lists it: one key each, so there is no cap.
export type ForkEntry = StarEntry;

// A listed fork and its place in the listing (the `before` cursor of the
// page after it).
export interface ListedFork extends ForkEntry {
  readonly cursor: string;
}

// The part of a fork's key that orders it: milliseconds until year 2286
// minus its time, zero-padded, so newer forks sort first, then its
// generation. Zero-padding keeps string and numeric order the same.
export function forkOrder(at: string, generation: string): string {
  const ms = Date.parse(at);
  const countdown = 9_999_999_999_999 - (Number.isFinite(ms) ? ms : 0);
  return `${String(countdown).padStart(13, "0")}:${generation}`;
}

// Watching: a repository's watchers hear of every issue and pull request
// in it; the people taking part in one (its author, assignees, and anyone
// who commented or reviewed) hear of that one. Each list is a value of
// logins, so both are capped well under stratadb's value cap.
export const MAX_WATCHERS_PER_REPO = 250;
export const MAX_THREAD_SUBSCRIBERS = 100;
// Threads one user's inbox keeps, newest last: a thread's newer activity
// replaces its entry. An entry is at most about 700 bytes of JSON (the
// title is cut to NOTIFICATION_TITLE characters), so 50 stay under the
// value cap; the writer also drops the oldest while the bytes are over.
export const MAX_NOTIFICATIONS = 50;
export const NOTIFICATION_TITLE = 80;

export type NotificationKind = "issue" | "pull";

// The latest activity on one issue or pull request, in one user's inbox.
export interface NotificationEntry {
  // `<owner>/<name>/<kind>/<number>`: one entry per thread.
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly kind: NotificationKind;
  readonly number: number;
  readonly title: string;
  readonly action: string;
  readonly by: string;
  readonly at: string;
  // "mention": the event's text @mentioned the user; "participating": the
  // user is the author, an assignee, or commented or reviewed;
  // "watching": only through watching the repository.
  readonly reason:
    "mention" | "review_requested" | "participating" | "watching";
  readonly unread: boolean;
}

// "Your work": the issues and pull requests a user opened, is assigned to
// or is asked to review, across repositories. Written from the event
// queue (src/events/work.ts) with the record's state as it was read then,
// and checked again against the record when shown (src/api/work.ts), so
// a role taken away or a repository no longer readable drops out. An
// entry is about 250 bytes of JSON; past the cap, closed entries go
// first, then the oldest.
export const MAX_WORK_ITEMS = 200;

// A saved reply: text a user keeps to put in comment boxes, theirs alone.
// The list holds MAX_SAVED_REPLIES (src/catalog/limits.ts), in the order
// they were saved, and must fit one value.
export interface SavedReply {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type WorkRole = "author" | "assignee" | "reviewer";
export type WorkState = "open" | "closed" | "merged";

export interface WorkEntry {
  // `<generation>/<kind>/<number>`: one entry per thread, whatever the
  // repository is called now.
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  readonly kind: NotificationKind;
  readonly number: number;
  readonly title: string;
  readonly state: WorkState;
  readonly draft?: true;
  readonly roles: readonly WorkRole[];
  // The latest activity seen on it.
  readonly at: string;
}

// Outgoing webhooks: a repository's admins name URLs that hear of its
// events. A hook's secret, if any, is sealed like a CI secret.
export const MAX_HOOKS_PER_REPO = 10;
// The latest deliveries kept per hook, newest first.
export const MAX_HOOK_DELIVERIES = 20;
export type HookEvent = "push" | "issues" | "pull_request" | "check";
export const HOOK_EVENTS: readonly HookEvent[] = [
  "push",
  "issues",
  "pull_request",
  "check",
];

export interface HookRecord {
  readonly id: string;
  readonly url: string;
  readonly events: readonly HookEvent[];
  readonly active: boolean;
  // Sealed with the "catalog" purpose, bound to the repository incarnation
  // and the hook's id (src/api/hooks.ts).
  readonly secret: Sealed | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy: string;
  // The admin who last set it (created or changed it), and the lineage (PatRecord.lineageAt) of the token they
  // set it with: it delivers only while that admin could set it again
  // (adminStandingProblem, src/auth/principal.ts). Absent on hooks set
  // before the fields existed; createdBy and updatedAt stand in.
  readonly updatedBy?: string;
  readonly lineageAt?: string;
}

export interface HookDelivery {
  readonly id: string;
  // A HookEvent, or "ping".
  readonly event: string;
  readonly action?: string;
  readonly at: string;
  // The response's status, or 0 when none came.
  readonly status: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly ms: number;
}

// Releases: a named, described tag, with files attached. The index keeps
// a summary of each, newest first; a release's text and assets are its
// own record. Asset bytes live in the LFS bucket under the repository's
// prefix, so deleting the repository purges them too.
export const MAX_RELEASES_PER_REPO = 100;
export const MAX_ASSETS_PER_RELEASE = 20;
export const MAX_RELEASE_ASSET_BYTES = 100 * 1000 * 1000;

// npm packages (docs/how-it-works.md, "Packages"): `@<owner>/<name>`,
// linked to one of the owner's repositories, whose access they take.
export interface NpmVersionSummary {
  readonly publishedAt: string;
  readonly by: string;
  readonly size: number;
  // The tarball's SHA-1 (hex) and SHA-512 (npm's "sha512-<base64>").
  readonly shasum: string;
  readonly integrity: string;
  // Where the tarball is in the LFS bucket.
  readonly key: string;
  // The id its manifest is kept under (catalog.getNpmManifest).
  readonly manifest: string;
  readonly deprecated?: string;
}

export interface NpmPackageRecord {
  readonly name: string;
  // The repository it is linked to, as last seen (catalog.findRepo).
  readonly repo: {
    readonly owner: string;
    readonly name: string;
    readonly generation: string;
  };
  readonly distTags: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, NpmVersionSummary>>;
  // The latest publish's description and readme, for the page.
  readonly description?: string;
  readonly readme?: string;
  // The version the readme came with.
  readonly readmeVersion?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const MAX_NPM_VERSIONS = 200;
export const MAX_NPM_TARBALL_BYTES = 20 * 1000 * 1000;
export const MAX_NPM_MANIFEST_BYTES = 64 * 1024;
export const MAX_NPM_README_BYTES = 64 * 1024;
export const MAX_REPO_PACKAGES = 50;

// ---- container images (src/oci/registry.ts) --------------------------------

// A manifest an image holds: its bytes are in the LFS bucket, under the
// repository, by digest.
export interface OciManifestSummary {
  readonly mediaType: string;
  readonly size: number;
  readonly pushedAt: string;
  readonly by: string;
}

// One image of a repository: "" for the repository's own name, else the
// path below it ("api" for <owner>/<repo>/api). Tags point at manifests
// it holds; a manifest stays until it is deleted, tagged or not.
export interface OciImageRecord {
  readonly image: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly manifests: Readonly<Record<string, OciManifestSummary>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// A blob upload in progress: an R2 multipart upload of uniform parts,
// with the bytes short of a part kept aside until more come or it ends.
export interface OciUploadRecord {
  readonly id: string;
  readonly image: string;
  readonly by: string;
  readonly createdAt: string;
  // Bytes received so far.
  readonly offset: number;
  // The multipart upload, once a whole part has been sent.
  readonly multipart?: {
    readonly key: string;
    readonly uploadId: string;
    readonly parts: readonly {
      readonly partNumber: number;
      readonly etag: string;
    }[];
  };
  // Bytes short of a part, kept as an object of this many bytes, under a
  // key of its own for each request (so a request whose state is not
  // saved leaves the saved one's bytes alone).
  readonly carry: number;
  readonly carryKey?: string;
  // Set while a request is taking bytes in: one at a time.
  readonly claimedAt?: string;
  // The multipart upload is complete, its whole object at multipart.key,
  // waiting to be written to its digest's key.
  readonly assembled?: true;
}

// A repository's unfinished uploads, for sweeping the abandoned ones.
export interface OciUploadEntry {
  readonly id: string;
  readonly createdAt: string;
}

export const MAX_OPEN_UPLOADS = 100;

export const MAX_REPO_IMAGES = 20;
export const MAX_IMAGE_MANIFESTS = 500;
export const MAX_IMAGE_TAGS = 500;
export const MAX_OCI_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_RELEASE_BODY_BYTES = 32 * 1024;

export interface ReleaseSummary {
  readonly id: string;
  readonly tag: string;
  readonly name: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly author: string;
  readonly createdAt: string;
  // Null while a draft.
  readonly publishedAt: string | null;
}

export interface ReleaseAsset {
  // The object's key in the bucket: each upload gets its own, so a
  // replacement that fails never touches the file it would replace.
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly uploadedAt: string;
  readonly uploader: string;
  // The CI run that built it (a release step's outputs); a later run of
  // the same tag may replace it, never a file a person uploaded.
  readonly run?: string;
}

export interface ReleaseRecord extends ReleaseSummary {
  // A draft whose tag does not exist yet: where publishing creates it.
  // A draft never creates its tag, which readers would see.
  readonly target?: string;
  readonly body: string;
  readonly assets: readonly ReleaseAsset[];
}

export const keys = {
  userProfile: (login: string) => `{ore:user:${login}}:profile`,
  userPats: (login: string) => `{ore:user:${login}}:pats`,
  pat: (id: string) => `{ore:pat:${id}}`,
  userGithub: (login: string) => `{ore:user:${login}}:github`,
  userEmail: (login: string) => `{ore:user:${login}}:email`,
  github: (id: string) => `{ore:github:${id}}`,
  userSshKeys: (login: string) => `{ore:user:${login}}:ssh-keys`,
  sshKey: (digest: string) => `{ore:ssh-key:${digest}}`,
  repoDeployKeys: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:deploy-keys`,
  userPasskeys: (login: string) => `{ore:user:${login}}:passkeys`,
  passkey: (digest: string) => `{ore:passkey:${digest}}`,
  session: (id: string) => `{ore:session:${id}}`,
  // OAuth for the MCP server (src/auth/oauth.ts): registered clients,
  // authorization codes by the HMAC of the code, and each connected app
  // (a grant) with its user's index of them.
  oauthClient: (id: string) => `{ore:oauth-client:${id}}`,
  oauthCode: (digest: string) => `{ore:oauth-code:${digest}}`,
  oauthGrant: (id: string) => `{ore:oauth-grant:${id}}`,
  userOAuthGrants: (login: string) => `{ore:user:${login}}:oauth-grants`,
  userSessions: (login: string) => `{ore:user:${login}}:sessions`,
  // A user's Idempotency-Keys (IdempotencyEntry[]) and each one's record
  // by its digest, in the user's slot so a claim commits both.
  userIdempotency: (login: string) => `{ore:user:${login}}:idempotency`,
  idempotencyKey: (login: string, digest: string) =>
    `{ore:user:${login}}:idempotency:${digest}`,
  owner: (name: string) => `{ore:owner:${name}}`,
  // The handles of renamed users, login -> handle (src/catalog/handles.ts).
  handles: () => "{ore:handles}",
  invite: (id: string) => `{ore:invites}:invite:${id}`,
  invitePrefix: () => "{ore:invites}:invite:",
  // A GitHub account that has joined ore (its numeric id), kept when it
  // is unlinked: open sign-up makes one account per GitHub account.
  githubJoined: (id: string) => `{ore:invites}:github:${id}`,
  // The directory of users, for the admin page: one key per user under
  // one hash tag, read with a prefix listing. Written when a user is made
  // and at each sign-in (so users from before it fill in).
  directoryUser: (login: string) => `{ore:directory}:user:${login}`,
  directoryPrefix: () => "{ore:directory}:user:",
  ownerRepos: (name: string) => `{ore:owner:${name}}:repos`,
  orgProfile: (name: string) => `{ore:org:${name}}:profile`,
  orgMembers: (name: string) => `{ore:org:${name}}:members`,
  // An organisation's audit log: one key per entry, newest first
  // (forkOrder of its time and id).
  orgAudit: (name: string) => `{ore:org:${name}}:audit:`,
  // The record a name holds: a repository's own record at its home, or a
  // RepoAlias at a name it was renamed or transferred to.
  repoMeta: (owner: string, name: string) => `{ore:repo:${owner}/${name}}:meta`,
  // The home of a repository that has moved, by its generation: how a
  // record made under an earlier name (a star, a notification, a queued
  // event) finds it after another repository took that name.
  repoGeneration: (generation: string) => `{ore:generation:${generation}}`,
  // A repository's own record, in the slot that holds all its records.
  repoHomeMeta: (repo: RepoRef) => `{ore:repo:${repoHome(repo)}}:meta`,
  repoRules: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:rules`,
  orgTeams: (name: string) => `{ore:org:${name}}:teams`,
  orgTeam: (name: string, id: string) => `{ore:org:${name}}:team:${id}`,
  repoTeams: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:teams`,
  repoCollaborators: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:collaborators`,
  repoPushes: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pushes`,
  repoSecretHolds: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:secret-holds`,
  repoCiRuns: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:ci-runs`,
  repoCiSecrets: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:ci-secrets`,
  repoCiSecret: (repo: RepoRef, secret: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:ci-secret:${secret}`,
  repoEnvironments: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:environments`,
  repoEnvironmentSecret: (repo: RepoRef, environment: string, secret: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:environment:${environment}:secret:${secret}`,
  repoDeployments: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:deployments`,
  repoBisects: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:bisects`,
  repoMirror: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:mirror`,
  repoNumbers: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:numbers`,
  repoPull: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}`,
  repoOpenPulls: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pulls-open`,
  repoIssue: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:issue:${number}`,
  issueComments: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:issue:${number}:comments`,
  issueComment: (repo: RepoRef, number: number, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:issue:${number}:comment:${id}`,
  // Before stars had their own keys: a value of logins, oldest first.
  repoStars: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:stars`,
  // One key per stargazer (its value is its place in repoStarOrder), and
  // the count of them.
  repoStar: (repo: RepoRef, login: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:star:${login}`,
  repoStarPrefix: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:star:`,
  repoStarCount: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:star-count`,
  // The stargazers newest first: forkOrder(at, login) -> login.
  repoStarOrder: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:stars-by:`,
  repoForks: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:forks`,
  repoForkPrefix: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:fork:`,
  // Before stars had their own keys: a value of StarEntry, newest last.
  userStars: (login: string) => `{ore:user:${login}}:stars`,
  // A user's index, newest first: forkOrder(at, generation) -> StarEntry,
  // and by generation, the place of its entry.
  userStarOrder: (login: string) => `{ore:user:${login}}:star:`,
  userStarred: (login: string, generation: string) =>
    `{ore:user:${login}}:starred:${generation}`,
  autoMerges: () => "{ore:auto-merge}:pending",
  ciSchedules: () => "{ore:ci-schedule}:repos",
  // A user's share of ore-ci's pool (CiPool; before the CI queue, a
  // CiActiveEntry[] per repository owner), and each queued run's start
  // (CiQueuedStart), in the same slot so that both change in one commit.
  // An agent's use of its quotas (QuotaUsage), and its activity log, one
  // ActivityBucket per hour (src/catalog/agents.ts).
  agentUsage: (login: string) => `{ore:user:${login}}:agent-usage`,
  agentActivity: (login: string) => `{ore:user:${login}}:activity:`,
  userCiActive: (login: string) => `{ore:user:${login}}:ci-active`,
  userCiQueued: (login: string, id: string) =>
    `{ore:user:${login}}:ci-queued:${id}`,
  // A user whose CI queue may hold runs: the minute's sweep drains each
  // (src/ci/queue.ts). Written ({ at }) before every start asks for a
  // place, and removed only once old, under the version the sweep read.
  ciQueueMark: (login: string) => `{ore:ci-queue}:user:${login}`,
  ciQueueMarkPrefix: () => "{ore:ci-queue}:user:",
  githubImports: () => "{ore:github-import}:repos",
  pullMirrors: () => "{ore:pull-mirror}:repos",
  dependencyScans: () => "{ore:dependency-scan}:repos",
  repoDependencyScan: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:dependency-scan`,
  repoDependencyDismissals: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:dependency-dismissals`,
  repoGithubImport: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:github-import`,
  exploreRecent: () => "{ore:explore}:recent",
  backupDrill: () => "{ore:status}:drill",
  topicRepos: (topic: string) => `{ore:topic:${topic}}:repos`,
  repoWatchers: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:watchers`,
  timeline: (repo: RepoRef, kind: "issue" | "pull", number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:${kind}:${number}:timeline`,
  threadSubscribers: (repo: RepoRef, kind: string, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:${kind}:${number}:subscribers`,
  userNotifications: (login: string) => `{ore:user:${login}}:notifications`,
  // The event streams a user holds open (src/api/eventstream.ts): each
  // stream's lease, until when.
  userEventStreams: (login: string) => `{ore:user:${login}}:event-streams`,
  userWork: (login: string) => `{ore:user:${login}}:work`,
  userReplies: (login: string) => `{ore:user:${login}}:replies`,
  userGists: (login: string) => `{ore:user:${login}}:gists`,
  gist: (login: string, id: string) => `{ore:user:${login}}:gist:${id}`,
  gistRevision: (login: string, id: string, version: number) =>
    `{ore:user:${login}}:gist:${id}:${version}`,
  npmPackage: (owner: string, name: string) => `{ore:npm:${owner}/${name}}`,
  npmManifest: (owner: string, name: string, version: string, id: string) =>
    `{ore:npm:${owner}/${name}}:v:${version}:${id}`,
  repoImages: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:images`,
  repoImage: (repo: RepoRef, image: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:image:${image}`,
  ociUploads: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:uploads`,
  ociUpload: (repo: RepoRef, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:upload:${id}`,
  repoPackages: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:packages`,
  repoReleases: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:releases`,
  repoRelease: (repo: RepoRef, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:release:${id}`,
  repoHooks: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:hooks`,
  hookDeliveries: (repo: RepoRef, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:hook:${id}:deliveries`,
  discussionNumbers: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:discussion-numbers`,
  discussion: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:discussion:${number}`,
  discussionComments: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:discussion:${number}:comments`,
  discussionComment: (repo: RepoRef, number: number, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:discussion:${number}:comment:${id}`,
  discussionUpvotes: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:discussion:${number}:upvotes`,
  repoWiki: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:wiki`,
  wikiPage: (repo: RepoRef, slug: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:wiki:${slug}`,
  wikiRevision: (repo: RepoRef, slug: string, version: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:wiki:${slug}:${version}`,
  repoMilestones: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:milestones`,
  commitSignature: (repo: RepoRef, sha: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:signature:${sha}`,
  repoProjects: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:projects`,
  project: (repo: RepoRef, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:project:${id}`,
  milestoneIssues: (repo: RepoRef, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:milestone:${id}:issues`,
  repoLabels: (repo: RepoRef) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:labels`,
  commitChecks: (repo: RepoRef, sha: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:checks:${sha}`,
  commitCheck: (repo: RepoRef, sha: string, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:check:${sha}:${id}`,
  pullReviews: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}:reviews`,
  pullReview: (repo: RepoRef, number: number, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}:review:${id}`,
  pullThreads: (repo: RepoRef, number: number) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}:threads`,
  pullThread: (repo: RepoRef, number: number, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}:thread:${id}`,
  pullComment: (repo: RepoRef, number: number, thread: string, id: string) =>
    `{ore:repo:${repoHome(repo)}}:${repo.generation}:pull:${number}:thread:${thread}:${id}`,
} as const;

// The three fields that address one incarnation of a repository.
export interface RepoRef {
  readonly owner: string;
  readonly name: string;
  readonly generation: string;
  // Where its records live, when it has been renamed or transferred.
  readonly home?: string;
}

// "<owner>/<name>" of the slot that holds a repository's records: the
// name it was created under, which a rename or transfer does not change.
export function repoHome(repo: {
  readonly owner: string;
  readonly name: string;
  readonly home?: string;
}): string {
  return repo.home ?? `${repo.owner}/${repo.name}`;
}

// What a name a repository was moved to holds: where its record is, and
// which repository it is, so a later repository at that home is not
// mistaken for it.
export interface RepoAlias {
  readonly alias: string;
  readonly generation: string;
}

export function isRepoAlias(value: unknown): value is RepoAlias {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { alias?: unknown }).alias === "string"
  );
}

// Owner and repository names: letters, digits, dots, hyphens and
// underscores, starting with a letter or digit. The same rule Artifacts
// applies to its own names, so the derived Artifacts name is always valid.
// Two dashes in a row are refused so that "<owner>--<name>" is unambiguous.
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function isValidName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    NAME_PATTERN.test(value) &&
    !value.includes("--") &&
    !value.endsWith(".git")
  );
}

// The party a user acts for: an agent acts for its owner, a person for
// themself. Two users of one party never review or approve each other's
// work: an agent and its owner, and two agents of one owner.
export function partyOf(user: {
  readonly login: string;
  readonly kind?: "agent";
  readonly owner?: string;
}): string {
  return user.kind === "agent" && user.owner !== undefined
    ? user.owner
    : user.login;
}

// Logins are owner names in lower case, so that "Greg" and "greg" cannot be
// two different users. A login is also a key of plain JSON objects
// (collaborators, members), so the names Object.prototype holds
// ("constructor" is the one a lower-case login can spell) are refused: a
// lookup would find the inherited property, not a missing entry.
export function isValidLogin(value: unknown): value is string {
  return (
    isValidName(value) &&
    value === value.toLowerCase() &&
    !(value in Object.prototype)
  );
}

// A record keyed by login or id, read from JSON, as an object with no
// prototype: a lookup of "constructor" or "toString" finds nothing rather
// than an Object.prototype property, whatever the stored keys are.
export function ownEntries<T>(value: { readonly [key: string]: T }): {
  readonly [key: string]: T;
} {
  return Object.assign(Object.create(null) as { [key: string]: T }, value);
}

export function artifactsRepoName(owner: string, name: string): string {
  return `${owner}--${name}`;
}

// The last backup restore drill (src/backup/drill.ts), for the status page
// and the admin page.
export interface DrillReport {
  readonly at: string;
  // Every check passed, and at least one snapshot was checked (or none
  // exists yet).
  readonly ok: boolean;
  readonly snapshots: number;
  readonly pruned: number;
  readonly checked: readonly DrillCheck[];
  readonly ms: number;
}

export interface DrillCheck {
  readonly snapshot: string;
  readonly ok: boolean;
  // Refs the restored copy had (equal to the snapshot's when ok).
  readonly refs: number;
  readonly ms: number;
  // What failed, when not ok.
  readonly problem?: string;
}
