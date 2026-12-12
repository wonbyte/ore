// The catalog: every read and write of users, tokens, owners, repositories
// and permissions, on top of the stratadb client. Each method is a small,
// self-contained unit of work. Changes inside one entity (one hash tag)
// use a single conditional write or a transaction. Changes that span
// entities are ordered so that a crash between the steps leaves a state
// that is harmless and that the next request repairs; each such method
// says how.

import { archivedError, HttpError, isHttpError } from "../errors";
import { roleAtLeast, type BranchRules, type Role } from "../git/policy";
import { isValidBranchPattern } from "../git/refs";
import type { PatRecord } from "../auth/pat";
import type { Sealed } from "../ci/sealed";
import { setHandles, type Handles } from "./handles";
import {
  isRepoAlias,
  ownsName,
  isValidLogin,
  RESERVED_OWNER_NAMES,
  twoFactorOn,
  keys,
  repoHome,
  type RepoAlias,
  MAX_COLLABORATORS,
  MAX_TIMELINE,
  type TimelineEntry,
  MAX_ORG_MEMBERS,
  MAX_REPO_TEAMS,
  MAX_TEAM_MEMBERS,
  MAX_TEAMS,
  type OrgTeam,
  type RepoTeams,
  type TeamMembers,
  MAX_PATS_PER_USER,
  MAX_OAUTH_GRANTS_PER_USER,
  type OAuthClientRecord,
  type OAuthCodeRecord,
  type OAuthGrantRecord,
  MAX_CI_RUN_HISTORY_BYTES,
  MAX_CI_RUN_RECORDS,
  MAX_PULL_PUSHERS,
  MAX_SECRET_HOLDS,
  MAX_PUSH_HISTORY_BYTES,
  MAX_PUSH_RECORDS,
  MAX_REPOS_PER_OWNER,
  type CollaboratorRole,
  type Collaborators,
  type OrgMembers,
  type OrgRecord,
  type OrgRole,
  type OwnerRecord,
  type CiRunRecord,
  type CiSecretIndex,
  type BisectRecord,
  type DeploymentRecord,
  type EnvironmentConfig,
  type EnvironmentIndex,
  environmentOf,
  ownEntries,
  isPendingDeployment,
  type GithubLink,
  type InviteRecord,
  type EmailSettings,
  type SshKeyClaim,
  type DeployKeyRecord,
  type DrillReport,
  type NpmPackageRecord,
  type OciImageRecord,
  type OciUploadRecord,
  MAX_REPO_IMAGES,
  type OciUploadEntry,
  MAX_DEPLOY_KEYS,
  type SshKeyRecord,
  MAX_SSH_KEYS_PER_USER,
  type MirrorConfig,
  type PullMirrorEntry,
  MAX_PULL_MIRRORS,
  MAX_PULL_MIRRORS_PER_OWNER,
  MAX_CI_SECRETS,
  MAX_DEPLOYMENT_HISTORY_BYTES,
  MAX_BISECT_RECORDS,
  MAX_DEPLOYMENT_RECORDS,
  MAX_ENVIRONMENT_SECRETS,
  MAX_ENVIRONMENTS,
  MAX_OPEN_PULLS,
  type NumberCounter,
  type OpenPull,
  type CommentRecord,
  type CheckRecord,
  type CheckSummary,
  MAX_CHECKS_PER_COMMIT,
  REQUIRED_CHECK_ROOM,
  type ReviewIndex,
  type ReviewRecord,
  type ReviewSummary,
  type ThreadIndex,
  type ThreadRecord,
  MAX_REPLIES_PER_THREAD,
  MAX_REVIEWS_PER_PULL,
  MAX_THREADS_PER_PULL,
  type PullRequestRecord,
  type SessionEntry,
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  MAX_IDEMPOTENCY_KEYS,
  type IdempotencyEntry,
  type IdempotencyRecord,
  type SessionRecord,
  MAX_SESSIONS_PER_USER,
  type IssueCommentRecord,
  type IssueRecord,
  type LabelRecord,
  MAX_COMMENTS_PER_ISSUE,
  type PushRecord,
  type SecretHold,
  type RepoRecord,
  type RepoRef,
  type IssueTransfer,
  type MilestoneIssue,
  type MilestoneRecord,
  type ProjectBoard,
  type CommitSignatureRecord,
  type ProjectSummary,
  type StarEntry,
  type AutoMergeEntry,
  type CiScheduleEntry,
  type GithubImportEntry,
  type DependencyDismissal,
  type DependencyScan,
  type DependencyScanEntry,
  MAX_DEPENDENCY_DISMISSALS,
  MAX_DEPENDENCY_SCANNED_REPOS,
  MAX_DEPENDENCY_SCANNED_REPOS_PER_OWNER,
  type GithubImportJob,
  MAX_GITHUB_IMPORTS,
  MAX_GITHUB_IMPORTS_PER_OWNER,
  type ExploreEntry,
  EXPLORE_REFRESH_MS,
  MAX_EXPLORE_ENTRIES,
  type ForkEntry,
  forkOrder,
  type ListedFork,
  type ListedStar,
  type UserRecord,
  MAX_PASSKEYS_PER_USER,
  MAX_AUTO_MERGES,
  CI_ACTIVE_TTL_MS,
  CI_SLOT_PREFIX,
  CI_START_CLAIM_MS,
  type CiActiveEntry,
  type CiPool,
  type CiQueuedEntry,
  type CiQueuedStart,
  MAX_ACTIVE_CI_RUNS_PER_OWNER,
  MAX_QUEUED_CI_RUNS_PER_USER,
  MAX_CI_SCHEDULED_REPOS,
  MAX_CI_SCHEDULED_REPOS_PER_OWNER,
  MAX_NOTIFICATIONS,
  MAX_WORK_ITEMS,
  MAX_THREAD_SUBSCRIBERS,
  MAX_WATCHERS_PER_REPO,
  type NotificationEntry,
  type PasskeyClaim,
  type PasskeyRecord,
  type PasskeySet,
  type SavedReply,
  type WorkEntry,
  type NotificationKind,
  type HookDelivery,
  type HookRecord,
  MAX_HOOK_DELIVERIES,
  type ReleaseRecord,
  type ReleaseSummary,
  TRANSFER_FREEZE_MS,
  transferBlock,
  type DiscussionCommentEntry,
  type DiscussionCommentRecord,
  type DiscussionRecord,
  type GistChange,
  type GistEntry,
  type GistRecord,
  type GistRevision,
  type WikiChange,
  type WikiEntry,
  type WikiPageRecord,
  type WikiRevision,
  type AuditEntry,
} from "./model";
import {
  ACTIVITY_DAYS,
  activityOrder,
  addActivity,
  charge,
  HOUR_MS,
  type ActivityBucket,
  type AgentActivityEntry,
  type Charge,
  usedIn,
  windowOf,
  type QuotaUsage,
  type WindowedQuota,
} from "./agents";
import {
  INVITE_KEEP_MS,
  MAX_PENDING_INVITES,
  MAX_DISCUSSION_COMMENTS,
  MAX_DISCUSSION_REPLIES,
  MAX_DISCUSSION_UPVOTES,
  GIST_REVISIONS,
  MAX_GISTS_PER_USER,
  MAX_WIKI_PAGES,
  WIKI_REVISIONS,
} from "./limits";
import {
  byteLength,
  MAX_TXN_WRITES,
  MAX_VALUE_BYTES,
  StrataClient,
  StrataConflict,
  withRetry,
  type CommitRead,
  type CommitWrite,
  type Versioned,
} from "./stratadb";

const RETRIES = 5;

// One open event stream of a user's (Catalog.takeStreamLease).
interface StreamLease {
  readonly id: string;
  // Unix milliseconds.
  readonly until: number;
}

// Room for a gist list entry's description and its file name, each as
// stored: with the entry's other fields (about 150 bytes), 100 entries
// stay under a value's 64 KiB.
export const GIST_ENTRY_TEXT_BYTES = 240;

// `text` cut, never inside a character, so that its JSON form takes at
// most `max` bytes; "…" marks a cut.
export function clipJson(text: string, max: number): string {
  if (byteLength(JSON.stringify(text)) <= max) return text;
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(JSON.stringify(`${chars.slice(0, mid).join("")}…`)) <= max)
      low = mid;
    else high = mid - 1;
  }
  return `${chars.slice(0, low).join("")}…`;
}

function parse<T>(raw: Versioned<string> | null): Versioned<T> | null {
  if (raw === null) return null;
  return { value: JSON.parse(raw.value) as T, version: raw.version };
}

function writeOptions(
  current: Versioned<unknown> | null,
): { create: true } | { ifMatch: number } {
  return current === null ? { create: true } : { ifMatch: current.version };
}

export type PushRecordOutcome = "recorded" | "stale";

// Whether the explore lists show a repository.
function exploreListed(repo: RepoRecord | null): boolean {
  return (
    repo !== null && repo.visibility === "public" && repo.state === "active"
  );
}

function exploreEntry(repo: RepoRecord, now: Date): ExploreEntry {
  return {
    owner: repo.owner,
    name: repo.name,
    generation: repo.generation,
    at: now.toISOString(),
  };
}

export class Catalog {
  readonly #db: StrataClient;

  constructor(db: StrataClient) {
    this.#db = db;
  }

  // ---- users and owners -------------------------------------------------

  async getUser(login: string): Promise<UserRecord | null> {
    return (
      parse<UserRecord>(await this.#db.get(keys.userProfile(login)))?.value ??
      null
    );
  }

  // The user a name finds: the account whose login it is (renamed or
  // not), or the one renamed to it, or to it and then on again. For names
  // people type or link (URLs, mentions, request bodies); a login read from
  // a record goes to getUser.
  async findUser(name: string): Promise<UserRecord | null> {
    const user = await this.getUser(name);
    if (user !== null) return user;
    const owner = await this.getOwner(name);
    return owner?.kind === "user" && owner.user !== undefined
      ? this.getUser(owner.user)
      : null;
  }

  // Gives a user a new name to go by (UserRecord.handle). The name is
  // reserved first, pointing at the account, so it can be no other
  // owner's; the names it went by before stay reserved and keep finding
  // it. Renaming back to its login drops the handle. Answers the record
  // written. The caller moves its repositories (renameUser in
  // src/api/admin.ts).
  async renameUser(login: string, handle: string): Promise<UserRecord> {
    if (!isValidLogin(handle))
      throw new HttpError(
        "unprocessable",
        "login must be lower-case letters, digits, '.', '_' or '-'",
      );
    if (RESERVED_OWNER_NAMES.has(handle))
      throw new HttpError("unprocessable", `${handle} is reserved`);
    if (handle !== login) {
      try {
        await this.#db.put(
          keys.owner(handle),
          JSON.stringify({ name: handle, kind: "user", user: login }),
          { create: true },
        );
      } catch (error) {
        if (!(error instanceof StrataConflict)) throw error;
        const existing = await this.getOwner(handle);
        // A name it went by before, or a rename that stopped half-way.
        if (existing?.kind !== "user" || existing.user !== login)
          throw new HttpError("conflict", `the name ${handle} is taken`);
      }
    }
    const user = await this.updateUser(login, (current) => {
      const { handle: previous, formerHandles, ...rest } = current;
      const former = [
        ...new Set([
          ...(formerHandles ?? []),
          ...(previous === undefined ? [] : [previous]),
        ]),
      ].filter((name) => name !== handle && name !== login);
      return {
        ...rest,
        ...(handle === login ? {} : { handle }),
        ...(former.length > 0 ? { formerHandles: former } : {}),
      };
    });
    // The map follows the profile as it is now, so of two renames at once
    // the one whose profile write came last is what both leave in it.
    const handles = await withRetry(RETRIES, async () => {
      const current = parse<Record<string, string>>(
        await this.#db.get(keys.handles()),
      );
      const now = (await this.getUser(login)) ?? user;
      const map: Record<string, string> = {
        ...ownEntries(current?.value ?? {}),
      };
      if (now.handle === undefined) delete map[login];
      else map[login] = now.handle;
      await this.#db.put(
        keys.handles(),
        JSON.stringify(map),
        writeOptions(current),
      );
      return map;
    });
    setHandles(handles);
    return user;
  }

  // Whether two owner names are one owner: the same name, or names of one
  // account (its login, handles it goes or went by).
  async sameOwner(a: string, b: string): Promise<boolean> {
    if (a === b) return true;
    const [x, y] = await Promise.all([this.findUser(a), this.findUser(b)]);
    return x !== null && y !== null && x.login === y.login;
  }

  // The handles of renamed users (src/catalog/handles.ts).
  async loadHandles(): Promise<Handles> {
    return (
      parse<Record<string, string>>(await this.#db.get(keys.handles()))
        ?.value ?? {}
    );
  }

  async getOwner(name: string): Promise<OwnerRecord | null> {
    return (
      parse<OwnerRecord>(await this.#db.get(keys.owner(name)))?.value ?? null
    );
  }

  // Reserves the owner name first: that key is the uniqueness guard shared
  // by users and organisations. If the profile write then fails, the name
  // is reserved for a user that does not exist; createUser with the same
  // login completes it, because the profile is written create-only too.
  // The directory entry comes before the profile, so a profile that says
  // `listed` is listed; one that failed leaves an entry for no user, which
  // the listing skips.
  async createUser(user: UserRecord): Promise<void> {
    await this.#reserveOwner({ name: user.login, kind: "user" });
    const listed = await this.addToDirectory(user.login);
    const record: UserRecord = listed ? { ...user, listed: true } : user;
    try {
      await this.#db.put(keys.userProfile(user.login), JSON.stringify(record), {
        create: true,
      });
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError("conflict", `user ${user.login} already exists`);
      throw error;
    }
  }

  // ---- the directory of users -------------------------------------------

  // Lists `login` in the directory; nothing if it is there already.
  // Best effort, never thrown: the directory only feeds the admin page,
  // and a login it missed is added on the account's next request
  // (ensureListed). Whether it is listed now.
  async addToDirectory(login: string): Promise<boolean> {
    try {
      await this.#db.put(keys.directoryUser(login), "{}", { create: true });
      return true;
    } catch (error) {
      return error instanceof StrataConflict;
    }
  }

  // Lists an account not yet in the directory and marks its profile so,
  // once: after that, a request costs nothing more. Best effort.
  async ensureListed(user: UserRecord): Promise<void> {
    if (user.listed === true) return;
    if (!(await this.addToDirectory(user.login))) return;
    try {
      await this.updateUser(user.login, (current) => ({
        ...current,
        listed: true,
      }));
    } catch {
      // Listed already; the mark is tried again on the next request.
    }
  }

  // A page of the directory's logins, in order, after `after`.
  async listDirectory(
    after: string | undefined,
    limit: number,
  ): Promise<{ logins: string[]; next: string | null }> {
    const prefix = keys.directoryPrefix();
    const page = await this.#db.list(prefix, {
      limit,
      values: false,
      ...(after === undefined ? {} : { after: keys.directoryUser(after) }),
    });
    const logins = page.items.map((item) => item.key.slice(prefix.length));
    return {
      logins,
      next: page.next === null ? null : (logins[logins.length - 1] ?? null),
    };
  }

  // Changes a user's record, retrying a conflicting write; `change` may
  // throw to refuse. Answers the record written.
  async updateUser(
    login: string,
    change: (current: UserRecord) => UserRecord,
  ): Promise<UserRecord> {
    return withRetry(RETRIES, async () => {
      const current = parse<UserRecord>(
        await this.#db.get(keys.userProfile(login)),
      );
      if (current === null) throw new HttpError("not_found", "user not found");
      const next = change(current.value);
      await this.#db.put(keys.userProfile(login), JSON.stringify(next), {
        ifMatch: current.version,
      });
      return next;
    });
  }

  async #reserveOwner(owner: OwnerRecord): Promise<void> {
    try {
      await this.#db.put(keys.owner(owner.name), JSON.stringify(owner), {
        create: true,
      });
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
      const existing = await this.getOwner(owner.name);
      // A name a user was renamed to is that account's (OwnerRecord.user).
      if (
        existing === null ||
        existing.kind !== owner.kind ||
        existing.user !== undefined
      ) {
        throw new HttpError("conflict", `the name ${owner.name} is taken`);
      }
      // Same kind: a previous attempt reserved it; carry on and let the
      // profile's create-only write decide.
    }
  }

  // ---- backup drill -----------------------------------------------------
  //
  // One record, the last drill's report, written whole by the daily
  // maintenance (src/backup/drill.ts).

  async getDrillReport(): Promise<DrillReport | null> {
    return (
      parse<DrillReport>(await this.#db.get(keys.backupDrill()))?.value ?? null
    );
  }

  async putDrillReport(report: DrillReport): Promise<void> {
    // Last writer wins: a report replaces the one before it whole.
    await this.#db.put(keys.backupDrill(), JSON.stringify(report));
  }

  // ---- invitations ------------------------------------------------------
  //
  // One key per invitation under {ore:invites}, read back with a prefix
  // listing. Using one is a conditional write of its record (claim), made
  // before the account is created and undone (release) if that fails, so
  // two people racing with one link cannot both join.

  async listInvites(): Promise<Versioned<InviteRecord>[]> {
    const prefix = keys.invitePrefix();
    const out: Versioned<InviteRecord>[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.#db.list(prefix, {
        limit: 1000,
        ...(after === undefined ? {} : { after }),
      });
      for (const item of page.items)
        if (item.value !== null)
          out.push({
            value: JSON.parse(item.value) as InviteRecord,
            version: item.version,
          });
      if (page.next === null) return out;
      after = page.next;
    }
  }

  async getInvite(id: string): Promise<Versioned<InviteRecord> | null> {
    return parse<InviteRecord>(await this.#db.get(keys.invite(id)));
  }

  // Refused past MAX_PENDING_INVITES pending ones. Used and expired ones
  // older than INVITE_KEEP_MS are deleted on the way.
  async createInvite(invite: InviteRecord, now = new Date()): Promise<void> {
    const all = await this.listInvites();
    const stale = all.filter(
      ({ value }) =>
        Date.parse(value.used?.at ?? value.expiresAt) <
        now.getTime() - INVITE_KEEP_MS,
    );
    await this.#deleteKeys(stale.map(({ value }) => keys.invite(value.id)));
    const pending = all.filter(
      ({ value }) =>
        value.used === undefined && Date.parse(value.expiresAt) > now.getTime(),
    ).length;
    if (pending >= MAX_PENDING_INVITES)
      throw new HttpError(
        "unprocessable",
        `at most ${MAX_PENDING_INVITES} invitations may wait at once; revoke some first`,
      );
    await this.#db.put(keys.invite(invite.id), JSON.stringify(invite), {
      create: true,
    });
  }

  // Marks the invitation used by `login`, if it is still at `version`.
  async claimInvite(
    invite: Versioned<InviteRecord>,
    login: string,
    now = new Date(),
  ): Promise<boolean> {
    try {
      await this.#db.put(
        keys.invite(invite.value.id),
        JSON.stringify({
          ...invite.value,
          used: { login, at: now.toISOString() },
        } satisfies InviteRecord),
        { ifMatch: invite.version },
      );
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  // Undoes a claim by `login` whose account could not be made.
  async releaseInvite(id: string, login: string): Promise<void> {
    await withRetry(RETRIES, async () => {
      const current = await this.getInvite(id);
      if (current === null || current.value.used?.login !== login) return;
      const { used: _used, ...rest } = current.value;
      await this.#db.put(keys.invite(id), JSON.stringify(rest), {
        ifMatch: current.version,
      });
    });
  }

  // Deletes an invitation still at `version`; false if it changed (it
  // was used meanwhile) or is gone.
  async deleteInvite(id: string, version: number): Promise<boolean> {
    try {
      await this.#db.delete(keys.invite(id), { ifMatch: version });
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  // Records that GitHub account `githubId` joined as `login`; false if it
  // already had.
  async markGithubJoined(githubId: string, login: string): Promise<boolean> {
    try {
      await this.#db.put(
        keys.githubJoined(githubId),
        JSON.stringify({ login, at: new Date().toISOString() }),
        { create: true },
      );
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  async githubJoined(githubId: string): Promise<boolean> {
    return (await this.#db.get(keys.githubJoined(githubId))) !== null;
  }

  // Undoes markGithubJoined for an account that could not be made.
  async unmarkGithubJoined(githubId: string, login: string): Promise<void> {
    const current = parse<{ login: string }>(
      await this.#db.get(keys.githubJoined(githubId)),
    );
    if (current === null || current.value.login !== login) return;
    try {
      await this.#db.delete(keys.githubJoined(githubId), {
        ifMatch: current.version,
      });
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  // ---- personal access tokens ------------------------------------------

  async getSession(id: string): Promise<SessionRecord | null> {
    return (
      parse<SessionRecord>(await this.#db.get(keys.session(id)))?.value ?? null
    );
  }

  // Records a new session: first in its user's index (so every session
  // record is indexed and can be found to prune), then the record. The
  // index drops expired sessions and, past MAX_SESSIONS_PER_USER, the
  // oldest; their records are deleted after.
  async putSession(session: SessionRecord, now = new Date()): Promise<void> {
    const indexKey = keys.userSessions(session.login);
    const dropped = await withRetry(RETRIES, async () => {
      const current = parse<SessionEntry[]>(await this.#db.get(indexKey));
      const live = (current?.value ?? []).filter(
        (entry) => Date.parse(entry.expiresAt) > now.getTime(),
      );
      const kept = [
        ...live,
        { id: session.id, expiresAt: session.expiresAt },
      ].slice(-MAX_SESSIONS_PER_USER);
      await this.#db.put(indexKey, JSON.stringify(kept), writeOptions(current));
      const keptIds = new Set(kept.map((entry) => entry.id));
      return (current?.value ?? []).filter((entry) => !keptIds.has(entry.id));
    });
    await this.#db.put(keys.session(session.id), JSON.stringify(session), {
      create: true,
    });
    await Promise.all(
      dropped.map((entry) => this.#db.delete(keys.session(entry.id))),
    );
  }

  // ---- idempotency keys -------------------------------------------------
  //
  // A caller's Idempotency-Keys (src/api/idempotency.ts): one record per
  // key's digest and an index of them, both in the caller's slot, so a
  // claim is one commit that also prunes and counts. A record counts
  // until its expiresAt whatever stratadb still holds; a finished one is
  // written with a TTL, so stratadb drops it soon after, and the index
  // deletes the rest (a claim whose request died) as it prunes.

  // Claims `digest` for a request whose fingerprint is `fingerprint`:
  // "claimed" (with the claim's id) when this request is the one to run;
  // the record when another request holds or held it; "full" when the
  // caller holds MAX_IDEMPOTENCY_KEYS live keys. Two requests racing for
  // one key: the commit lets one claim it, the other reads its record.
  async claimIdempotencyKey(
    login: string,
    digest: string,
    fingerprint: string,
    now = new Date(),
  ): Promise<
    | { readonly kind: "claimed"; readonly claim: string }
    | { readonly kind: "held"; readonly record: IdempotencyRecord }
    | { readonly kind: "full" }
  > {
    const indexKey = keys.userIdempotency(login);
    const recordKey = keys.idempotencyKey(login, digest);
    const nowMs = now.getTime();
    return withRetry(RETRIES, async () => {
      const [index, record] = await Promise.all([
        this.#db.get(indexKey).then(parse<IdempotencyEntry[]>),
        this.#db.get(recordKey).then(parse<IdempotencyRecord>),
      ]);
      if (record !== null && Date.parse(record.value.expiresAt) > nowMs) {
        const abandoned =
          record.value.response === undefined &&
          record.value.fingerprint === fingerprint &&
          Date.parse(record.value.at) < nowMs - IDEMPOTENCY_STALE_MS;
        if (!abandoned) return { kind: "held", record: record.value } as const;
      }
      const entries = (index?.value ?? []).filter(
        (entry) => entry.d !== digest,
      );
      const expired = entries.filter((entry) => entry.e * 1000 <= nowMs);
      const live = entries.filter((entry) => entry.e * 1000 > nowMs);
      if (live.length >= MAX_IDEMPOTENCY_KEYS) return { kind: "full" } as const;
      // The expired ones' records go with this commit, a few at a time
      // (a commit writes at most 16 keys); the rest wait for the next.
      const pruned = new Set(expired.slice(0, 12).map((entry) => entry.d));
      const expiresAt = nowMs + IDEMPOTENCY_TTL_MS;
      const claim = crypto.randomUUID();
      const value: IdempotencyRecord = {
        fingerprint,
        claim,
        at: now.toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      };
      await this.#db.commit(
        [
          { key: indexKey, version: index?.version ?? null },
          { key: recordKey, version: record?.version ?? null },
        ],
        [
          { key: recordKey, value: JSON.stringify(value) },
          {
            key: indexKey,
            value: JSON.stringify([
              ...entries.filter((entry) => !pruned.has(entry.d)),
              { d: digest, e: Math.ceil(expiresAt / 1000) },
            ]),
          },
          ...[...pruned].map((d) => ({
            key: keys.idempotencyKey(login, d),
            delete: true as const,
          })),
        ],
      );
      return { kind: "claimed", claim } as const;
    });
  }

  async getIdempotencyKey(
    login: string,
    digest: string,
  ): Promise<IdempotencyRecord | null> {
    return (
      parse<IdempotencyRecord>(
        await this.#db.get(keys.idempotencyKey(login, digest)),
      )?.value ?? null
    );
  }

  // Keeps the answer of the request that holds `claim`, until the key
  // expires; nothing when another request has taken the key over since.
  async finishIdempotencyKey(
    login: string,
    digest: string,
    claim: string,
    response: NonNullable<IdempotencyRecord["response"]>,
    now = new Date(),
  ): Promise<void> {
    const recordKey = keys.idempotencyKey(login, digest);
    await withRetry(RETRIES, async () => {
      const record = parse<IdempotencyRecord>(await this.#db.get(recordKey));
      if (record === null || record.value.claim !== claim) return;
      const left = Date.parse(record.value.expiresAt) - now.getTime();
      await this.#db.put(
        recordKey,
        JSON.stringify({ ...record.value, response }),
        {
          ifMatch: record.version,
          ttlSeconds: Math.max(1, Math.ceil(left / 1000)),
        },
      );
    });
  }

  // Lets the key go when its request made nothing (it was refused or
  // failed), so a retry runs it again.
  async releaseIdempotencyKey(
    login: string,
    digest: string,
    claim: string,
  ): Promise<void> {
    const indexKey = keys.userIdempotency(login);
    const recordKey = keys.idempotencyKey(login, digest);
    await withRetry(RETRIES, async () => {
      const [index, record] = await Promise.all([
        this.#db.get(indexKey).then(parse<IdempotencyEntry[]>),
        this.#db.get(recordKey).then(parse<IdempotencyRecord>),
      ]);
      if (record === null || record.value.claim !== claim) return;
      await this.#db.commit(
        [
          { key: indexKey, version: index?.version ?? null },
          { key: recordKey, version: record.version },
        ],
        [
          { key: recordKey, delete: true },
          {
            key: indexKey,
            value: JSON.stringify(
              (index?.value ?? []).filter((entry) => entry.d !== digest),
            ),
          },
        ],
      );
    });
  }

  // Deletes a session and its index entry.
  async deleteSession(session: SessionRecord): Promise<void> {
    await this.#db.delete(keys.session(session.id));
    const indexKey = keys.userSessions(session.login);
    await withRetry(RETRIES, async () => {
      const current = parse<SessionEntry[]>(await this.#db.get(indexKey));
      if (current === null) return;
      const kept = current.value.filter((entry) => entry.id !== session.id);
      if (kept.length === current.value.length) return;
      await this.#db.put(indexKey, JSON.stringify(kept), {
        ifMatch: current.version,
      });
    });
  }

  // ---- SSH keys ---------------------------------------------------------
  //
  // A user's keys and repositories' deploy keys share one claim per key
  // (keys.sshKey), so a key is held once, by a user or by one repository.

  async listSshKeys(login: string): Promise<SshKeyRecord[]> {
    return this.#heldKeys(keys.userSshKeys(login));
  }

  async listDeployKeys(repo: RepoRef): Promise<DeployKeyRecord[]> {
    return this.#heldKeys<DeployKeyRecord>(keys.repoDeployKeys(repo));
  }

  // The user a key belongs to, with its record, or null (also for a
  // deploy key). Both records must agree: an add or delete that crashed
  // between its two writes leaves one of them, which lets no one in.
  async sshKeyOwner(
    digest: string,
  ): Promise<{ login: string; key: SshKeyRecord } | null> {
    const claim = parse<SshKeyClaim>(await this.#db.get(keys.sshKey(digest)));
    if (claim === null || claim.value.repo !== undefined) return null;
    const key = await this.#claimedKey(claim.value, digest);
    return key === undefined ? null : { login: claim.value.login, key };
  }

  // The repository a deploy key belongs to (its home and generation),
  // with its record, or null, on the same terms as sshKeyOwner.
  async deployKeyHolder(digest: string): Promise<{
    repo: { readonly home: string; readonly generation: string };
    key: DeployKeyRecord;
  } | null> {
    const claim = parse<SshKeyClaim>(await this.#db.get(keys.sshKey(digest)));
    const repo = claim?.value.repo;
    if (claim === null || repo === undefined) return null;
    const key = await this.#claimedKey<DeployKeyRecord>(claim.value, digest);
    return key === undefined ? null : { repo, key };
  }

  async addSshKey(
    login: string,
    key: SshKeyRecord,
  ): Promise<"added" | "taken" | "full"> {
    return this.#addKey({ login, id: key.id }, key, MAX_SSH_KEYS_PER_USER);
  }

  async addDeployKey(
    repo: RepoRef,
    key: DeployKeyRecord,
  ): Promise<"added" | "taken" | "full"> {
    return this.#addKey(deployClaim(repo, key.id), key, MAX_DEPLOY_KEYS);
  }

  // Deletes one of a user's keys: the list entry goes first, so the key
  // stops letting anyone in before its claim is released.
  async deleteSshKey(login: string, id: string): Promise<SshKeyRecord | null> {
    const claim: SshKeyClaim = { login, id };
    const removed = await this.#dropKey(claim);
    if (removed !== null) await this.#releaseSshKey(removed.digest, claim);
    return removed;
  }

  async deleteDeployKey(
    repo: RepoRef,
    id: string,
  ): Promise<DeployKeyRecord | null> {
    const claim = deployClaim(repo, id);
    const removed = (await this.#dropKey(claim)) as DeployKeyRecord | null;
    if (removed !== null) await this.#releaseSshKey(removed.digest, claim);
    return removed;
  }

  async #heldKeys<K extends SshKeyRecord = SshKeyRecord>(
    listKey: string,
  ): Promise<K[]> {
    return parse<K[]>(await this.#db.get(listKey))?.value ?? [];
  }

  async #claimedKey<K extends SshKeyRecord = SshKeyRecord>(
    claim: SshKeyClaim,
    digest: string,
  ): Promise<K | undefined> {
    return (await this.#heldKeys<K>(claimList(claim))).find(
      (entry) => entry.id === claim.id && entry.digest === digest,
    );
  }

  // Adds a key to its holder. The key's claim is written first, so two
  // holders cannot both add one key; a claim left by a crash (no matching
  // entry in its holder's list) is taken over. Since a takeover can race
  // the holder's second write, the claim is read again once the list is
  // written, and the loser backs out, as linkGithub does.
  async #addKey(
    claim: SshKeyClaim,
    key: SshKeyRecord,
    max: number,
  ): Promise<"added" | "taken" | "full"> {
    const listKey = claimList(claim);
    const listed = await this.#heldKeys(listKey);
    if (listed.some((entry) => entry.digest === key.digest)) return "taken";
    if (listed.length >= max) return "full";
    const claimed = await withRetry(RETRIES, async () => {
      const current = parse<SshKeyClaim>(
        await this.#db.get(keys.sshKey(key.digest)),
      );
      if (
        current !== null &&
        (await this.#claimedKey(current.value, key.digest)) !== undefined
      )
        return false;
      await this.#db.put(
        keys.sshKey(key.digest),
        JSON.stringify(claim),
        writeOptions(current),
      );
      return true;
    });
    if (!claimed) return "taken";
    const added = await withRetry(RETRIES, async () => {
      const current = parse<SshKeyRecord[]>(await this.#db.get(listKey));
      const list = current?.value ?? [];
      if (list.some((entry) => entry.digest === key.digest)) return "taken";
      if (list.length >= max) return "full";
      await this.#db.put(
        listKey,
        JSON.stringify([...list, key]),
        writeOptions(current),
      );
      return "added";
    });
    if (added !== "added") {
      await this.#releaseSshKey(key.digest, claim);
      return added;
    }
    // Confirmed by a conditional rewrite, not just a read: a takeover that
    // read the claim before the list was written holds the old version,
    // so its write now fails, and its retry sees this holder's entry.
    const confirmed = await withRetry(RETRIES, async () => {
      const after = parse<SshKeyClaim>(
        await this.#db.get(keys.sshKey(key.digest)),
      );
      if (after === null || !sameClaim(after.value, claim)) return false;
      await this.#db.put(keys.sshKey(key.digest), JSON.stringify(claim), {
        ifMatch: after.version,
      });
      return true;
    });
    if (!confirmed) {
      await this.#dropKey(claim);
      return "taken";
    }
    return "added";
  }

  async #dropKey(claim: SshKeyClaim): Promise<SshKeyRecord | null> {
    const listKey = claimList(claim);
    return withRetry(RETRIES, async () => {
      const current = parse<SshKeyRecord[]>(await this.#db.get(listKey));
      const found = current?.value.find((entry) => entry.id === claim.id);
      if (current === null || found === undefined) return null;
      await this.#db.put(
        listKey,
        JSON.stringify(current.value.filter((entry) => entry.id !== claim.id)),
        { ifMatch: current.version },
      );
      return found;
    });
  }

  async #releaseSshKey(digest: string, claim: SshKeyClaim): Promise<void> {
    const current = parse<SshKeyClaim>(await this.#db.get(keys.sshKey(digest)));
    if (current === null || !sameClaim(current.value, claim)) return;
    try {
      await this.#db.delete(keys.sshKey(digest), { ifMatch: current.version });
    } catch (error) {
      // Claimed again meanwhile: theirs now.
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  // A deleted repository's deploy keys: their claims are released, so the
  // keys can be added elsewhere. Failures are left: a claim whose list is
  // gone lets no one in, and is taken over by the next add.
  async #releaseDeployKeys(repo: RepoRef): Promise<void> {
    for (const key of await this.listDeployKeys(repo).catch(() => []))
      await this.#releaseSshKey(key.digest, deployClaim(repo, key.id)).catch(
        () => undefined,
      );
  }

  // ---- passkeys -----------------------------------------------------------

  async getPasskeys(login: string): Promise<PasskeySet> {
    return (
      parse<PasskeySet>(await this.#db.get(keys.userPasskeys(login)))
        ?.value ?? {
        passkeys: [],
      }
    );
  }

  // The user a credential belongs to, with its record, or null. Both
  // records must agree, as for SSH keys.
  async passkeyOwner(
    digest: string,
  ): Promise<{ login: string; passkey: PasskeyRecord } | null> {
    const claim = parse<PasskeyClaim>(await this.#db.get(keys.passkey(digest)));
    if (claim === null) return null;
    const passkey = (await this.getPasskeys(claim.value.login)).passkeys.find(
      (entry) => entry.id === claim.value.id,
    );
    return passkey === undefined ? null : { login: claim.value.login, passkey };
  }

  // Changes a user's passkey set under its version; `change` may throw an
  // HttpError to refuse, and answers the set to keep (the same object for
  // no write).
  async updatePasskeys(
    login: string,
    change: (current: PasskeySet) => PasskeySet,
  ): Promise<PasskeySet> {
    return withRetry(RETRIES, async () => {
      const key = keys.userPasskeys(login);
      const current = parse<PasskeySet>(await this.#db.get(key));
      const before = current?.value ?? { passkeys: [] };
      const next = change(before);
      if (next === before) return before;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  // Adds a passkey to a user, claiming its credential id first, as
  // addSshKey does: a claim left by a crash is taken over, and the claim
  // is confirmed by a conditional rewrite once the set is written.
  async addPasskey(
    login: string,
    digest: string,
    passkey: PasskeyRecord,
  ): Promise<"added" | "taken" | "full"> {
    const listed = (await this.getPasskeys(login)).passkeys;
    if (listed.some((entry) => entry.id === passkey.id)) return "taken";
    if (listed.length >= MAX_PASSKEYS_PER_USER) return "full";
    const claim: PasskeyClaim = { login, id: passkey.id };
    const claimed = await withRetry(RETRIES, async () => {
      const current = parse<PasskeyClaim>(
        await this.#db.get(keys.passkey(digest)),
      );
      if (current !== null) {
        const holder = await this.getPasskeys(current.value.login);
        if (holder.passkeys.some((entry) => entry.id === current.value.id))
          return false;
      }
      await this.#db.put(
        keys.passkey(digest),
        JSON.stringify(claim),
        writeOptions(current),
      );
      return true;
    });
    if (!claimed) return "taken";
    let outcome: "added" | "taken" | "full" = "added";
    await this.updatePasskeys(login, (current) => {
      if (current.passkeys.some((entry) => entry.id === passkey.id)) {
        outcome = "taken";
        return current;
      }
      if (current.passkeys.length >= MAX_PASSKEYS_PER_USER) {
        outcome = "full";
        return current;
      }
      outcome = "added";
      return { ...current, passkeys: [...current.passkeys, passkey] };
    });
    if (outcome !== "added") {
      await this.#releasePasskey(digest, claim);
      return outcome;
    }
    const confirmed = await withRetry(RETRIES, async () => {
      const after = parse<PasskeyClaim>(
        await this.#db.get(keys.passkey(digest)),
      );
      if (after?.value.login !== login || after.value.id !== passkey.id)
        return false;
      await this.#db.put(keys.passkey(digest), JSON.stringify(claim), {
        ifMatch: after.version,
      });
      return true;
    });
    if (!confirmed) {
      await this.updatePasskeys(login, (current) =>
        current.passkeys.some((entry) => entry.id === passkey.id)
          ? {
              ...current,
              passkeys: current.passkeys.filter(
                (entry) => entry.id !== passkey.id,
              ),
            }
          : current,
      );
      return "taken";
    }
    return "added";
  }

  // Deletes one of a user's passkeys: the set entry goes first, so it
  // stops signing anyone in before its claim is released. `check` sees
  // the set and may refuse (the last passkey while one is required).
  async deletePasskey(
    login: string,
    id: string,
    digest: string,
    check: (current: PasskeySet) => void = () => {},
  ): Promise<PasskeyRecord | null> {
    let removed: PasskeyRecord | null = null;
    await this.updatePasskeys(login, (current) => {
      removed = current.passkeys.find((entry) => entry.id === id) ?? null;
      if (removed === null) return current;
      check(current);
      return {
        ...current,
        passkeys: current.passkeys.filter((entry) => entry.id !== id),
      };
    });
    if (removed !== null) await this.#releasePasskey(digest, { login, id });
    return removed;
  }

  async #releasePasskey(digest: string, claim: PasskeyClaim): Promise<void> {
    const current = parse<PasskeyClaim>(
      await this.#db.get(keys.passkey(digest)),
    );
    if (
      current === null ||
      current.value.login !== claim.login ||
      current.value.id !== claim.id
    )
      return;
    try {
      await this.#db.delete(keys.passkey(digest), { ifMatch: current.version });
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  // ---- linked GitHub accounts -------------------------------------------

  // The user a GitHub account signs in as, with the link, or null. Both
  // records must agree: a link or unlink that crashed between its two
  // writes leaves one of them, which signs no one in.
  async userForGithub(
    githubId: string,
  ): Promise<{ login: string; link: GithubLink } | null> {
    const login = parse<string>(await this.#db.get(keys.github(githubId)));
    if (login === null) return null;
    const link = await this.getGithubLink(login.value);
    return link?.id === githubId ? { login: login.value, link } : null;
  }

  // ---- email ---------------------------------------------------------------

  async getEmailSettings(login: string): Promise<EmailSettings> {
    return (
      parse<EmailSettings>(await this.#db.get(keys.userEmail(login)))
        ?.value ?? { address: null, verifiedAt: null, notify: "participating" }
    );
  }

  // Applies `change` to the settings, retrying a conflicting write; the
  // change may throw to refuse. Answers the settings written.
  async updateEmailSettings(
    login: string,
    change: (current: EmailSettings) => EmailSettings,
  ): Promise<EmailSettings> {
    return withRetry(RETRIES, async () => {
      const key = keys.userEmail(login);
      const current = parse<EmailSettings>(await this.#db.get(key));
      const next = change(
        current?.value ?? {
          address: null,
          verifiedAt: null,
          notify: "participating",
        },
      );
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  async getGithubLink(login: string): Promise<GithubLink | null> {
    return (
      parse<GithubLink>(await this.#db.get(keys.userGithub(login)))?.value ??
      null
    );
  }

  // Links a GitHub account to a user, replacing the user's earlier link.
  // The account's own record is claimed first, so two users cannot both
  // link one account; a claim left by a crash (no matching user record)
  // is taken over. Since a takeover can race the holder's second write,
  // the claim is checked again once the user's record is written, and
  // the loser backs out. Returns false when another user holds the
  // account.
  async linkGithub(login: string, link: GithubLink): Promise<boolean> {
    const claimed = await withRetry(RETRIES, async () => {
      const current = parse<string>(await this.#db.get(keys.github(link.id)));
      if (current?.value === login) return true;
      if (current !== null) {
        const holder = await this.getGithubLink(current.value);
        if (holder?.id === link.id) return false;
      }
      await this.#db.put(
        keys.github(link.id),
        JSON.stringify(login),
        writeOptions(current),
      );
      return true;
    });
    if (!claimed) return false;
    const previous = parse<GithubLink>(
      await this.#db.get(keys.userGithub(login)),
    );
    const version = await this.#db.put(
      keys.userGithub(login),
      JSON.stringify(link),
    );
    const claim = parse<string>(await this.#db.get(keys.github(link.id)));
    if (claim?.value !== login) {
      try {
        await this.#db.delete(keys.userGithub(login), { ifMatch: version });
      } catch (error) {
        if (!(error instanceof StrataConflict)) throw error;
      }
      return false;
    }
    if (previous !== null && previous.value.id !== link.id)
      await this.#releaseGithub(previous.value.id, login);
    return true;
  }

  // Unlinks the user's GitHub account: the user's record goes first (and
  // only the version read, so a link written meanwhile stays), so the
  // account stops signing in before its claim is released.
  async unlinkGithub(login: string): Promise<GithubLink | null> {
    return withRetry(RETRIES, async () => {
      const link = parse<GithubLink>(
        await this.#db.get(keys.userGithub(login)),
      );
      if (link === null) return null;
      await this.#db.delete(keys.userGithub(login), { ifMatch: link.version });
      await this.#releaseGithub(link.value.id, login);
      return link.value;
    });
  }

  async #releaseGithub(githubId: string, login: string): Promise<void> {
    const current = parse<string>(await this.#db.get(keys.github(githubId)));
    if (current === null || current.value !== login) return;
    try {
      await this.#db.delete(keys.github(githubId), {
        ifMatch: current.version,
      });
    } catch (error) {
      // Claimed by someone else meanwhile: theirs now.
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  async getPat(id: string): Promise<PatRecord | null> {
    return parse<PatRecord>(await this.#db.get(keys.pat(id)))?.value ?? null;
  }

  // A token record and its user's list live in different slots, so they
  // cannot share a transaction. The list is updated first: a crash after
  // that leaves an id with no record, which listPats filters out and which
  // can never authenticate. The reverse order could leave a working token
  // the user cannot see or delete.
  async createPat(record: PatRecord): Promise<void> {
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(
        await this.#db.get(keys.userPats(record.login)),
      );
      const ids = list?.value ?? [];
      if (ids.includes(record.id))
        throw new HttpError("conflict", "token id already in use");
      if (ids.length >= MAX_PATS_PER_USER) {
        throw new HttpError(
          "unprocessable",
          `a user may hold at most ${MAX_PATS_PER_USER} tokens`,
        );
      }
      await this.#db.put(
        keys.userPats(record.login),
        JSON.stringify([...ids, record.id]),
        writeOptions(list),
      );
    });
    try {
      await this.#db.put(keys.pat(record.id), JSON.stringify(record), {
        create: true,
      });
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError("conflict", "token id already in use");
      throw error;
    }
  }

  async listPats(login: string): Promise<PatRecord[]> {
    const ids =
      parse<string[]>(await this.#db.get(keys.userPats(login)))?.value ?? [];
    const records = await Promise.all(ids.map((id) => this.getPat(id)));
    return records.filter(
      (record): record is PatRecord =>
        record !== null && record.login === login,
    );
  }

  // The record goes first, so the token stops working before anything
  // else happens; the list is then trimmed, retrying on conflict.
  // The record goes first, so the token stops working before anything
  // else happens; the list is then trimmed, retrying on conflict. An id on
  // the list with no record (a createPat that crashed between its two
  // writes) is trimmed too, so it stops counting toward the user's limit;
  // the answer is still false, since no token was revoked.
  async deletePat(login: string, id: string): Promise<boolean> {
    const pat = parse<PatRecord>(await this.#db.get(keys.pat(id)));
    if (pat !== null && pat.value.login !== login) return false;
    let removed = false;
    if (pat !== null) {
      try {
        await this.#db.delete(keys.pat(id), { ifMatch: pat.version });
        removed = true;
      } catch (error) {
        if (error instanceof StrataConflict) return false;
        throw error;
      }
    }
    await this.#trimPatList(login, (candidate) => candidate !== id);
    return removed;
  }

  async #trimPatList(
    login: string,
    keep: (id: string) => boolean,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(await this.#db.get(keys.userPats(login)));
      if (list === null) return;
      const ids = list.value.filter(keep);
      if (ids.length === list.value.length) return;
      await this.#db.put(keys.userPats(login), JSON.stringify(ids), {
        ifMatch: list.version,
      });
    });
  }

  // Removes every token record a user holds and empties their list,
  // including ids whose record is already gone. Used after a revoke-all,
  // when the tokens are already invalid through tokensValidFrom, so this
  // is cleanup: each failure is reported, never thrown, and a later call
  // finishes the job.
  async pruneAllPats(
    login: string,
  ): Promise<{ removed: string[]; failed: string[] }> {
    const ids =
      parse<string[]>(await this.#db.get(keys.userPats(login)))?.value ?? [];
    const removed: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const pat = parse<PatRecord>(await this.#db.get(keys.pat(id)));
        if (pat !== null && pat.value.login === login) {
          await this.#db.delete(keys.pat(id), { ifMatch: pat.version });
          removed.push(id);
        }
      } catch {
        failed.push(id);
      }
    }
    try {
      const gone = new Set(ids.filter((id) => !failed.includes(id)));
      await this.#trimPatList(login, (id) => !gone.has(id));
    } catch {
      for (const id of ids)
        if (!failed.includes(id) && !removed.includes(id)) failed.push(id);
    }
    return { removed, failed };
  }

  // ---- OAuth for the MCP server (src/auth/oauth.ts) --------------------

  async getOAuthClient(id: string): Promise<OAuthClientRecord | null> {
    return (
      parse<OAuthClientRecord>(await this.#db.get(keys.oauthClient(id)))
        ?.value ?? null
    );
  }

  // A new registration, kept `ttlSeconds` unless a user approves it.
  async createOAuthClient(
    record: OAuthClientRecord,
    ttlSeconds: number,
  ): Promise<void> {
    await this.#db.put(keys.oauthClient(record.id), JSON.stringify(record), {
      create: true,
      ttlSeconds,
    });
  }

  // Keeps a registration for good once a user approved it (written again
  // without a TTL). Best effort: a client that lost its record registers
  // again, and its grants do not depend on it.
  async keepOAuthClient(id: string, now = new Date()): Promise<void> {
    const current = parse<OAuthClientRecord>(
      await this.#db.get(keys.oauthClient(id)),
    );
    if (current === null || current.value.approvedAt !== undefined) return;
    try {
      await this.#db.put(
        keys.oauthClient(id),
        JSON.stringify({ ...current.value, approvedAt: now.toISOString() }),
        { ifMatch: current.version },
      );
    } catch (error) {
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  async createOAuthCode(
    digest: string,
    record: OAuthCodeRecord,
    ttlSeconds: number,
  ): Promise<void> {
    await this.#db.put(keys.oauthCode(digest), JSON.stringify(record), {
      create: true,
      ttlSeconds,
    });
  }

  async getOAuthCode(
    digest: string,
  ): Promise<Versioned<OAuthCodeRecord> | null> {
    return parse<OAuthCodeRecord>(await this.#db.get(keys.oauthCode(digest)));
  }

  // Marks a code redeemed for `grantId`, if it is still at `version`:
  // false when another redemption got there first.
  async redeemOAuthCode(
    digest: string,
    code: Versioned<OAuthCodeRecord>,
    grantId: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    try {
      await this.#db.put(
        keys.oauthCode(digest),
        JSON.stringify({ ...code.value, redeemedBy: grantId }),
        { ifMatch: code.version, ttlSeconds },
      );
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  async getOAuthGrant(id: string): Promise<Versioned<OAuthGrantRecord> | null> {
    return parse<OAuthGrantRecord>(await this.#db.get(keys.oauthGrant(id)));
  }

  // A new grant: its user's index first, then the record, as createPat
  // does (an id with no record is pruned; a record nobody could list
  // would be a connected app its user cannot see or revoke). A full index
  // first drops the ids whose record expired or went.
  async createOAuthGrant(
    record: OAuthGrantRecord,
    ttlSeconds: number,
  ): Promise<void> {
    const indexKey = keys.userOAuthGrants(record.login);
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(await this.#db.get(indexKey));
      let ids = list?.value ?? [];
      if (ids.length >= MAX_OAUTH_GRANTS_PER_USER) {
        const live = await Promise.all(
          ids.map(async (id) =>
            (await this.#db.get(keys.oauthGrant(id))) === null ? null : id,
          ),
        );
        ids = live.filter((id): id is string => id !== null);
      }
      if (ids.length >= MAX_OAUTH_GRANTS_PER_USER)
        throw new HttpError(
          "unprocessable",
          `a user may connect at most ${MAX_OAUTH_GRANTS_PER_USER} apps: revoke one in settings`,
        );
      await this.#db.put(
        indexKey,
        JSON.stringify([...ids, record.id]),
        writeOptions(list),
      );
    });
    await this.#db.put(keys.oauthGrant(record.id), JSON.stringify(record), {
      create: true,
      ttlSeconds,
    });
  }

  // Replaces a grant if it is still at `version` (a refresh token's
  // rotation): false when it changed or went meanwhile.
  async replaceOAuthGrant(
    grant: Versioned<OAuthGrantRecord>,
    next: OAuthGrantRecord,
    ttlSeconds: number,
  ): Promise<boolean> {
    try {
      await this.#db.put(keys.oauthGrant(next.id), JSON.stringify(next), {
        ifMatch: grant.version,
        ttlSeconds,
      });
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  // Revokes a grant: the record first, which ends its tokens at once,
  // then its index entry. False when it was not this user's or was gone.
  async deleteOAuthGrant(login: string, id: string): Promise<boolean> {
    const grant = await this.getOAuthGrant(id);
    let removed = false;
    if (grant !== null) {
      if (grant.value.login !== login) return false;
      await this.#db.delete(keys.oauthGrant(id));
      removed = true;
    }
    const indexKey = keys.userOAuthGrants(login);
    await withRetry(RETRIES, async () => {
      const list = parse<string[]>(await this.#db.get(indexKey));
      if (list === null || !list.value.includes(id)) return;
      await this.#db.put(
        indexKey,
        JSON.stringify(list.value.filter((entry) => entry !== id)),
        { ifMatch: list.version },
      );
    });
    return removed;
  }

  // The user's grants whose records still exist.
  async listOAuthGrants(login: string): Promise<OAuthGrantRecord[]> {
    const ids =
      parse<string[]>(await this.#db.get(keys.userOAuthGrants(login)))?.value ??
      [];
    const records = await Promise.all(
      ids.map(async (id) => (await this.getOAuthGrant(id))?.value ?? null),
    );
    return records.filter(
      (record): record is OAuthGrantRecord =>
        record !== null && record.login === login,
    );
  }

  // Revokes every token the user holds, atomically: one conditional write
  // of tokensValidFrom on the user record. Returns the cutoff written.
  async revokeAllPats(login: string): Promise<string> {
    return withRetry(RETRIES, async () => {
      const current = parse<UserRecord>(
        await this.#db.get(keys.userProfile(login)),
      );
      if (current === null) throw new HttpError("not_found", "user not found");
      const cutoff = new Date().toISOString();
      await this.#db.put(
        keys.userProfile(login),
        JSON.stringify({ ...current.value, tokensValidFrom: cutoff }),
        {
          ifMatch: current.version,
        },
      );
      return cutoff;
    });
  }

  // ---- organisations ---------------------------------------------------

  async getOrg(name: string): Promise<OrgRecord | null> {
    return (
      parse<OrgRecord>(await this.#db.get(keys.orgProfile(name)))?.value ?? null
    );
  }

  async createOrg(org: OrgRecord): Promise<void> {
    await this.#reserveOwner({ name: org.name, kind: "org" });
    try {
      await this.#db.commit(
        [
          { key: keys.orgProfile(org.name), version: null },
          { key: keys.orgMembers(org.name), version: null },
        ],
        [
          { key: keys.orgProfile(org.name), value: JSON.stringify(org) },
          {
            key: keys.orgMembers(org.name),
            value: JSON.stringify({
              [org.createdBy]: "admin",
            } satisfies OrgMembers),
          },
        ],
      );
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError(
          "conflict",
          `organisation ${org.name} already exists`,
        );
      throw error;
    }
  }

  async getMembers(org: string): Promise<OrgMembers> {
    return ownEntries(
      parse<OrgMembers>(await this.#db.get(keys.orgMembers(org)))?.value ?? {},
    );
  }

  async getMembership(org: string, login: string): Promise<OrgRole | null> {
    return (await this.getMembers(org))[login] ?? null;
  }

  // Whether an organisation that requires two-factor sign-in holds its
  // access back from this user: one whose sign-ins take no second factor.
  // Site admins are not held back. An agent, which signs in with tokens
  // only, answers to its owner's two-factor: it is held back while they
  // would be.
  async twoFactorBlocks(
    org: OrgRecord | string,
    user: UserRecord,
  ): Promise<boolean> {
    if (user.siteAdmin) return false;
    const record = typeof org === "string" ? await this.getOrg(org) : org;
    if (record?.twoFactorRequired === undefined) return false;
    let person: UserRecord | null = user;
    if (user.kind === "agent")
      person = user.owner === undefined ? null : await this.getUser(user.owner);
    if (person === null) return true;
    if (person.siteAdmin) return false;
    return !twoFactorOn(await this.getPasskeys(person.login), person);
  }

  // A member's role as access goes: none while the organisation's
  // two-factor rule holds it back (membership itself is kept).
  async membershipFor(org: string, user: UserRecord): Promise<OrgRole | null> {
    const role = await this.getMembership(org, user.login);
    return role === null || (await this.twoFactorBlocks(org, user))
      ? null
      : role;
  }

  // Makes two-factor sign-in a condition of the organisation's access
  // (null lifts it). Answers whether it changed anything.
  async setOrgTwoFactor(
    org: string,
    required: { by: string; at: string } | null,
  ): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const current = parse<OrgRecord>(
        await this.#db.get(keys.orgProfile(org)),
      );
      if (current === null)
        throw new HttpError("not_found", "organisation not found");
      const { twoFactorRequired: was, ...rest } = current.value;
      if ((was !== undefined) === (required !== null)) return false;
      const next: OrgRecord =
        required === null ? rest : { ...rest, twoFactorRequired: required };
      await this.#db.put(
        keys.orgProfile(org),
        JSON.stringify(next),
        writeOptions(current),
      );
      return true;
    });
  }

  // Members are one record, changed under its version, so the rule "an
  // organisation always keeps at least one admin" is checked and applied
  // atomically: two admins demoting each other at once cannot both win.
  // Answers the role they held before, null for none.
  async setMembership(
    org: string,
    login: string,
    role: OrgRole | null,
  ): Promise<OrgRole | null> {
    // Someone joining starts in no team: an entry left from an earlier
    // membership (a cleanup that failed, or a team add that raced the
    // removal) would otherwise grant its access again. Cleared before
    // they join, and the join fails if it cannot be.
    if (role !== null && (await this.getMembership(org, login)) === null)
      await this.#leaveTeams(org, login);
    let before: OrgRole | null = null;
    await withRetry(RETRIES, async () => {
      const current = parse<OrgMembers>(
        await this.#db.get(keys.orgMembers(org)),
      );
      before = current?.value[login] ?? null;
      const next: Record<string, OrgRole> = { ...(current?.value ?? {}) };
      if (role === null) delete next[login];
      else next[login] = role;
      if (!Object.values(next).includes("admin")) {
        throw new HttpError(
          "unprocessable",
          "an organisation must keep at least one admin",
        );
      }
      if (Object.keys(next).length > MAX_ORG_MEMBERS) {
        throw new HttpError(
          "unprocessable",
          `an organisation may have at most ${MAX_ORG_MEMBERS} members`,
        );
      }
      await this.#db.put(
        keys.orgMembers(org),
        JSON.stringify(next),
        writeOptions(current),
      );
    });
    // Best effort once they are gone: what is left grants nothing while
    // they are out, and is cleared if they join again.
    if (role === null)
      await this.#leaveTeams(org, login).catch(() => undefined);
    return before;
  }

  // ---- audit log -----------------------------------------------------------

  // Adds an entry to an organisation's audit log.
  async appendAudit(org: string, entry: AuditEntry): Promise<void> {
    await this.#db.put(
      `${keys.orgAudit(org)}${forkOrder(entry.at, entry.id)}`,
      JSON.stringify(entry),
    );
  }

  // Up to `scan` entries of an organisation's audit log, newest first,
  // after the `before` cursor of the previous page. `last` is the cursor
  // of the last key read (an unreadable one included), `next` the cursor
  // for the page after, null at the end.
  async listAudit(
    org: string,
    before: string | null,
    scan: number,
  ): Promise<{
    entries: (AuditEntry & { cursor: string })[];
    last: string | null;
    next: string | null;
  }> {
    const prefix = keys.orgAudit(org);
    const page = await this.#db.list(prefix, {
      limit: scan,
      ...(before === null ? {} : { after: `${prefix}${before}` }),
    });
    return {
      entries: page.items.flatMap((item) =>
        item.value === null
          ? []
          : [
              {
                ...(JSON.parse(item.value) as AuditEntry),
                cursor: item.key.slice(prefix.length),
              },
            ],
      ),
      last: page.items.at(-1)?.key.slice(prefix.length) ?? null,
      next: page.next === null ? null : page.next.slice(prefix.length),
    };
  }

  // ---- agents: quotas and activity ----------------------------------------

  // An agent's use of its windowed quotas.
  async getAgentUsage(login: string): Promise<QuotaUsage> {
    return (
      parse<QuotaUsage>(await this.#db.get(keys.agentUsage(login)))?.value ?? {}
    );
  }

  // Takes one from an agent's `quota` (of `limit` a window) at `now`,
  // under the usage value's version, so two requests never both take the
  // last one. Refused: the seconds until the window ends.
  async chargeAgentQuota(
    login: string,
    quota: WindowedQuota,
    limit: number,
    now: number,
  ): Promise<Charge> {
    return withRetry(RETRIES, async () => {
      const key = keys.agentUsage(login);
      const raw = await this.#db.get(key);
      const charged = charge(
        parse<QuotaUsage>(raw)?.value ?? {},
        quota,
        limit,
        now,
      );
      if (!charged.ok) return charged;
      await this.#db.put(
        key,
        JSON.stringify(charged.usage),
        raw === null ? { create: true } : { ifMatch: raw.version },
      );
      return charged;
    });
  }

  // Gives back one taken from `quota` in the window of `now` (a start
  // charged, then refused for another reason). Nothing in an earlier
  // window is given back.
  async refundAgentQuota(
    login: string,
    quota: WindowedQuota,
    now: number,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.agentUsage(login);
      const raw = await this.#db.get(key);
      const usage = parse<QuotaUsage>(raw)?.value ?? {};
      const used = usedIn(usage, quota, now);
      if (raw === null || used === 0) return;
      await this.#db.put(
        key,
        JSON.stringify({
          ...usage,
          [quota]: { window: windowOf(quota, now), count: used - 1 },
        }),
        { ifMatch: raw.version },
      );
    });
  }

  // Adds entries to an agent's activity log, each in the value of its
  // hour. A new hour's value also prunes the hours past ACTIVITY_DAYS.
  async appendAgentActivity(
    login: string,
    entries: readonly AgentActivityEntry[],
  ): Promise<void> {
    const byHour = new Map<number, AgentActivityEntry[]>();
    for (const entry of entries) {
      const ms = Date.parse(entry.at);
      if (!Number.isFinite(ms)) continue;
      const hour = Math.floor(ms / HOUR_MS);
      byHour.set(hour, [...(byHour.get(hour) ?? []), entry]);
    }
    const prefix = keys.agentActivity(login);
    let created = false;
    for (const [hour, added] of byHour) {
      const key = `${prefix}${activityOrder(hour)}`;
      await withRetry(RETRIES, async () => {
        const raw = await this.#db.get(key);
        const bucket = parse<ActivityBucket>(raw)?.value ?? {
          hour,
          entries: [],
          dropped: 0,
        };
        const next = addActivity(bucket, added);
        if (JSON.stringify(next) === JSON.stringify(bucket)) return;
        await this.#db.put(
          key,
          JSON.stringify(next),
          raw === null ? { create: true } : { ifMatch: raw.version },
        );
        if (raw === null) created = true;
      });
    }
    if (!created) return;
    // Hours count down in the keys: those older than the cutoff list
    // after it.
    const cutoff = Math.floor(Date.now() / HOUR_MS) - ACTIVITY_DAYS * 24;
    const old = await this.#db.list(prefix, {
      after: `${prefix}${activityOrder(cutoff)}`,
      limit: 100,
      values: false,
    });
    for (const item of old.items) await this.#db.delete(item.key);
  }

  // One hour of an agent's activity log, by its place in the keys.
  async getAgentActivityHour(
    login: string,
    order: string,
  ): Promise<ActivityBucket | null> {
    return (
      parse<ActivityBucket>(
        await this.#db.get(`${keys.agentActivity(login)}${order}`),
      )?.value ?? null
    );
  }

  // Up to `limit` hours of an agent's activity log, newest first, after
  // the hour `after` (its place in the keys), with each one's place.
  async listAgentActivity(
    login: string,
    after: string | null,
    limit: number,
  ): Promise<{
    hours: { order: string; bucket: ActivityBucket }[];
    more: boolean;
  }> {
    const prefix = keys.agentActivity(login);
    const page = await this.#db.list(prefix, {
      limit,
      ...(after === null ? {} : { after: `${prefix}${after}` }),
    });
    return {
      hours: page.items.flatMap((item) =>
        item.value === null
          ? []
          : [
              {
                order: item.key.slice(prefix.length),
                bucket: JSON.parse(item.value) as ActivityBucket,
              },
            ],
      ),
      more: page.next !== null,
    };
  }

  // ---- teams -----------------------------------------------------------
  //
  // An organisation's teams are an index (OrgTeam[]) and one members
  // record per team, all under the organisation's hash tag, so creating,
  // deleting and changing a team commit the index and the team together.
  // A team grant only counts while its member is still in the
  // organisation (resolveRole), and joining again starts in no team
  // (setMembership), so a member record left behind grants nothing.

  async listTeams(org: string): Promise<OrgTeam[]> {
    return (
      parse<OrgTeam[]>(await this.#db.get(keys.orgTeams(org)))?.value ?? []
    );
  }

  async getTeam(
    org: string,
    slug: string,
  ): Promise<{ team: OrgTeam; members: string[] } | null> {
    const team = (await this.listTeams(org)).find((each) => each.slug === slug);
    if (team === undefined) return null;
    const record = parse<TeamMembers>(
      await this.#db.get(keys.orgTeam(org, team.id)),
    );
    return { team, members: [...(record?.value.members ?? [])] };
  }

  async createTeam(org: string, team: OrgTeam): Promise<void> {
    await withRetry(RETRIES, async () => {
      const index = parse<OrgTeam[]>(await this.#db.get(keys.orgTeams(org)));
      const teams = index?.value ?? [];
      if (teams.some((each) => each.slug === team.slug))
        throw new HttpError("conflict", `team ${team.slug} already exists`);
      if (teams.length >= MAX_TEAMS)
        throw new HttpError(
          "unprocessable",
          `an organisation may have at most ${MAX_TEAMS} teams`,
        );
      await this.#db.commit(
        [
          { key: keys.orgTeams(org), version: index?.version ?? null },
          { key: keys.orgTeam(org, team.id), version: null },
        ],
        [
          {
            key: keys.orgTeams(org),
            value: JSON.stringify([...teams, { ...team, members: 0 }]),
          },
          {
            key: keys.orgTeam(org, team.id),
            value: JSON.stringify({ members: [] } satisfies TeamMembers),
          },
        ],
      );
    });
  }

  // Changes a team's name or description; its slug and id stay.
  async updateTeam(
    org: string,
    slug: string,
    change: { readonly name?: string; readonly description?: string },
  ): Promise<OrgTeam> {
    return withRetry(RETRIES, async () => {
      const index = parse<OrgTeam[]>(await this.#db.get(keys.orgTeams(org)));
      const teams = index?.value ?? [];
      const team = teams.find((each) => each.slug === slug);
      if (index === null || team === undefined)
        throw new HttpError("not_found", "team not found");
      const next: OrgTeam = { ...team, ...change };
      await this.#db.put(
        keys.orgTeams(org),
        JSON.stringify(
          teams.map((each) => (each.id === team.id ? next : each)),
        ),
        { ifMatch: index.version },
      );
      return next;
    });
  }

  async deleteTeam(org: string, slug: string): Promise<void> {
    await withRetry(RETRIES, async () => {
      const index = parse<OrgTeam[]>(await this.#db.get(keys.orgTeams(org)));
      const teams = index?.value ?? [];
      const team = teams.find((each) => each.slug === slug);
      if (index === null || team === undefined)
        throw new HttpError("not_found", "team not found");
      await this.#db.commit(
        [{ key: keys.orgTeams(org), version: index.version }],
        [
          {
            key: keys.orgTeams(org),
            value: JSON.stringify(teams.filter((each) => each.id !== team.id)),
          },
          { key: keys.orgTeam(org, team.id), delete: true },
        ],
      );
    });
  }

  // Adds (`add`) or removes a member. Committed with the index read, so a
  // team deleted meanwhile is not written back, and its count stays true.
  // Adding needs organisation membership, checked by the caller and again
  // by resolveRole on every use.
  async setTeamMember(
    org: string,
    slug: string,
    login: string,
    add: boolean,
  ): Promise<boolean> {
    // Whether it changed anything.
    return withRetry(RETRIES, async () => {
      const index = parse<OrgTeam[]>(await this.#db.get(keys.orgTeams(org)));
      const teams = index?.value ?? [];
      const team = teams.find((each) => each.slug === slug);
      if (index === null || team === undefined)
        throw new HttpError("not_found", "team not found");
      const record = parse<TeamMembers>(
        await this.#db.get(keys.orgTeam(org, team.id)),
      );
      const current = record?.value.members ?? [];
      if (current.includes(login) === add) return false;
      const members = add
        ? [...current, login]
        : current.filter((each) => each !== login);
      if (members.length > MAX_TEAM_MEMBERS)
        throw new HttpError(
          "unprocessable",
          `a team may have at most ${MAX_TEAM_MEMBERS} members`,
        );
      await this.#db.commit(
        [
          { key: keys.orgTeams(org), version: index.version },
          {
            key: keys.orgTeam(org, team.id),
            version: record?.version ?? null,
          },
        ],
        [
          {
            key: keys.orgTeams(org),
            value: JSON.stringify(
              teams.map((each) =>
                each.id === team.id
                  ? { ...each, members: members.length }
                  : each,
              ),
            ),
          },
          {
            key: keys.orgTeam(org, team.id),
            value: JSON.stringify({ members } satisfies TeamMembers),
          },
        ],
      );
      return true;
    });
  }

  // The members of the teams with these slugs (one read of the index),
  // by slug; a slug that is no team is left out.
  async teamMembers(
    org: string,
    slugs: readonly string[],
  ): Promise<Map<string, readonly string[]>> {
    const found = new Map<string, readonly string[]>();
    if (slugs.length === 0) return found;
    const wanted = new Set(slugs);
    const teams = (await this.listTeams(org)).filter((team) =>
      wanted.has(team.slug),
    );
    const records = await Promise.all(
      teams.map((team) => this.#db.get(keys.orgTeam(org, team.id))),
    );
    teams.forEach((team, i) =>
      found.set(
        team.slug,
        parse<TeamMembers>(records[i] ?? null)?.value.members ?? [],
      ),
    );
    return found;
  }

  // The slugs of the organisation's teams `login` is in.
  async teamsOf(org: string, login: string): Promise<Set<string>> {
    const teams = await this.listTeams(org);
    const members = await this.teamMembers(
      org,
      teams.map((team) => team.slug),
    );
    return new Set(
      [...members].flatMap(([slug, logins]) =>
        logins.includes(login) ? [slug] : [],
      ),
    );
  }

  // Takes `login` out of every team of the organisation; throws if a
  // read or write fails.
  async #leaveTeams(org: string, login: string): Promise<void> {
    const teams = await this.listTeams(org);
    for (const team of teams) {
      const record = parse<TeamMembers>(
        await this.#db.get(keys.orgTeam(org, team.id)),
      );
      if (record?.value.members.includes(login) === true)
        await this.setTeamMember(org, team.slug, login, false).catch(
          (error: unknown) => {
            // A team deleted meanwhile has no members left to clear.
            if (!(isHttpError(error) && error.status === 404)) throw error;
          },
        );
    }
  }

  // The roles the repository grants its current owner's teams, by id.
  async getRepoTeams(
    repo: RepoRef,
  ): Promise<{ readonly [teamId: string]: CollaboratorRole }> {
    const record = parse<RepoTeams>(await this.#db.get(keys.repoTeams(repo)));
    return ownEntries(
      record?.value.org === repo.owner ? record.value.grants : {},
    );
  }

  async setRepoTeam(
    repo: RepoRef,
    teamId: string,
    role: CollaboratorRole | null,
  ): Promise<boolean> {
    // Whether it changed anything.
    return withRetry(RETRIES, async () => {
      const current = parse<RepoTeams>(
        await this.#db.get(keys.repoTeams(repo)),
      );
      // Grants made under an earlier owner, or to teams since deleted,
      // are dropped.
      const live = new Set(
        (await this.listTeams(repo.owner)).map((team) => team.id),
      );
      const next: Record<string, CollaboratorRole> = Object.fromEntries(
        Object.entries(
          current?.value.org === repo.owner ? current.value.grants : {},
        ).filter(([id]) => live.has(id)),
      );
      if (role === null) {
        if (!(teamId in next)) return false;
        delete next[teamId];
      } else {
        if (next[teamId] === role) return false;
        next[teamId] = role;
      }
      if (Object.keys(next).length > MAX_REPO_TEAMS)
        throw new HttpError(
          "unprocessable",
          `a repository may grant at most ${MAX_REPO_TEAMS} teams`,
        );
      await this.#db.put(
        keys.repoTeams(repo),
        JSON.stringify({ org: repo.owner, grants: next } satisfies RepoTeams),
        writeOptions(current),
      );
      return true;
    });
  }

  // The strongest role a repository grants any team `login` is in, or
  // null for none. Only the granted teams' member records are read.
  async #teamRole(
    repo: RepoRecord,
    login: string,
  ): Promise<CollaboratorRole | null> {
    const grants = Object.entries(await this.getRepoTeams(repo));
    if (grants.length === 0) return null;
    const records = await Promise.all(
      grants.map(([id]) => this.#db.get(keys.orgTeam(repo.owner, id))),
    );
    let best: CollaboratorRole | null = null;
    grants.forEach(([, role], i) => {
      const members = parse<TeamMembers>(records[i] ?? null)?.value.members;
      if (
        members?.includes(login) === true &&
        (best === null || !roleAtLeast(best, role))
      )
        best = role;
    });
    return best;
  }

  // ---- repositories ----------------------------------------------------

  // The repository a name answers for: its own, or the one it was renamed
  // or transferred away from or to. The record's owner and name are the
  // current ones, so a caller that asked by an earlier name can tell.
  async getRepo(owner: string, name: string): Promise<RepoRecord | null> {
    const held = parse<RepoRecord | RepoAlias>(
      await this.#db.get(keys.repoMeta(owner, name)),
    )?.value;
    if (held === undefined) return this.#byUserLogin(owner, name);
    return isRepoAlias(held) ? this.#followAlias(held) : held;
  }

  // A repository asked for by a name its owner was renamed to, before the
  // rename moved it there (renameUser moves them one by one): by the
  // account's login.
  async #byUserLogin(owner: string, name: string): Promise<RepoRecord | null> {
    const record = await this.getOwner(owner);
    if (record?.kind !== "user" || record.user === undefined) return null;
    const held = parse<RepoRecord | RepoAlias>(
      await this.#db.get(keys.repoMeta(record.user, name)),
    )?.value;
    if (held === undefined) return null;
    return isRepoAlias(held) ? this.#followAlias(held) : held;
  }

  // The repository of a generation, last seen as owner/name: by that name
  // while it answers for it, else by the home a move recorded.
  async findRepo(
    owner: string,
    name: string,
    generation: string,
  ): Promise<RepoRecord | null> {
    const byName = await this.getRepo(owner, name);
    if (byName === null || byName.generation === generation) return byName;
    const home = parse<string>(
      await this.#db.get(keys.repoGeneration(generation)),
    )?.value;
    if (home === undefined) return byName;
    const record = await this.#followAlias({ alias: home, generation });
    return record ?? byName;
  }

  async #followAlias(alias: RepoAlias): Promise<RepoRecord | null> {
    const record = parse<RepoRecord | RepoAlias>(
      await this.#db.get(`{ore:repo:${alias.alias}}:meta`),
    )?.value;
    // A repository created at that home since is not the one aliased.
    return record === undefined ||
      isRepoAlias(record) ||
      record.generation !== alias.generation
      ? null
      : record;
  }

  // Step one of a create: puts the name on the owner's list, checking the
  // owner's limit before anything else exists. Idempotent, so a create that
  // crashed after this step, or a repository whose listing was lost, is
  // repaired by the next create of the same name. A name on the list with
  // no metadata is ignored by every reader.
  // Answers whether this call added the name.
  async reserveRepoName(
    owner: string,
    name: string,
    // False for a rename within an owner, which does not add a repository.
    limited = true,
  ): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const current = parse<string[]>(
        await this.#db.get(keys.ownerRepos(owner)),
      );
      const names = current?.value ?? [];
      if (names.includes(name)) return false;
      if (limited && names.length >= MAX_REPOS_PER_OWNER) {
        throw new HttpError(
          "unprocessable",
          `an owner may hold at most ${MAX_REPOS_PER_OWNER} repositories`,
        );
      }
      const next = JSON.stringify([...names, name]);
      if (byteLength(next) > MAX_VALUE_BYTES) {
        throw new HttpError(
          "unprocessable",
          "this owner's repository list is full",
        );
      }
      await this.#db.put(keys.ownerRepos(owner), next, writeOptions(current));
      return true;
    });
  }

  async releaseRepoName(owner: string, name: string): Promise<void> {
    await withRetry(RETRIES, async () => {
      const current = parse<string[]>(
        await this.#db.get(keys.ownerRepos(owner)),
      );
      if (current === null || !current.value.includes(name)) return;
      await this.#db.put(
        keys.ownerRepos(owner),
        JSON.stringify(current.value.filter((candidate) => candidate !== name)),
        { ifMatch: current.version },
      );
    });
  }

  // Final step of a create, written create-only: of two concurrent creates
  // of one name, exactly one wins.
  async createRepoRecord(repo: RepoRecord): Promise<void> {
    const key = keys.repoMeta(repo.owner, repo.name);
    try {
      // A name a repository moved to and then away from holds an alias
      // that answers for nothing any more; a new repository takes it.
      const held = parse<RepoRecord | RepoAlias>(await this.#db.get(key));
      const stale =
        held !== null &&
        isRepoAlias(held.value) &&
        !(await this.#answersFor(held.value, repo.owner, repo.name));
      await this.#db.put(
        key,
        JSON.stringify(repo),
        stale ? { ifMatch: held.version } : { create: true },
      );
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError(
          "conflict",
          `repository ${repo.owner}/${repo.name} already exists`,
        );
      throw error;
    }
    await this.#exploreBestEffort(null, repo);
  }

  // The explore lists are an index readers check: a failure to keep them
  // in step must not fail the change that was made.
  async #exploreBestEffort(
    before: RepoRecord | null,
    after: RepoRecord,
  ): Promise<void> {
    try {
      await this.indexExplore(before, after);
    } catch {
      // Readers prune what is stale; the next change retries.
    }
  }

  // `touch: false` keeps updatedAt (a change that is not to the
  // repository itself, such as pinning an issue); with it, a change that
  // returns the current record unchanged writes nothing.
  async updateRepo(
    repo: RepoRef,
    change: (current: RepoRecord) => RepoRecord,
    options: { readonly touch?: boolean } = {},
  ): Promise<RepoRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoHomeMeta(repo);
      const current = parse<RepoRecord>(await this.#db.get(key));
      if (current === null)
        throw new HttpError("not_found", "repository not found");
      const changed = change(current.value);
      if (changed === current.value && options.touch === false)
        return { before: current.value, next: current.value };
      const next =
        options.touch === false
          ? changed
          : { ...changed, updatedAt: new Date().toISOString() };
      await this.#db.put(key, JSON.stringify(next), {
        ifMatch: current.version,
      });
      return { before: current.value, next };
    }).then(async ({ before, next }) => {
      await this.#exploreBestEffort(before, next);
      return next;
    });
  }

  // Whether an alias still answers for a repository that is now called
  // owner/name (that is, the alias at that name is live).
  async #answersFor(
    alias: RepoAlias,
    owner: string,
    name: string,
  ): Promise<boolean> {
    const record = await this.#followAlias(alias);
    return record !== null && record.owner === owner && record.name === name;
  }

  // Renames or transfers a repository to owner/name. Its records stay at
  // its home; the new name gets an alias (unless it is the home itself),
  // claimed before the record is renamed, and checked again after, so of
  // two moves to one name only one keeps it. The new owner's list gains
  // the name first (its limit is checked there) and the old owner's
  // loses it last; earlier names keep answering for the repository.
  async moveRepo(
    repo: RepoRecord,
    owner: string,
    name: string,
  ): Promise<RepoRecord> {
    const home = repoHome(repo);
    const target = keys.repoMeta(owner, name);
    const atHome = `${owner}/${name}` === home;
    // Recorded first, so anything made under an earlier name finds it
    // even once another repository takes that name.
    await this.#db.put(
      keys.repoGeneration(repo.generation),
      JSON.stringify(home),
    );
    const added = await this.reserveRepoName(owner, name, owner !== repo.owner);
    const alias: RepoAlias = { alias: home, generation: repo.generation };
    const claim = async () => {
      if (atHome) return;
      await withRetry(RETRIES, async () => {
        const held = parse<RepoRecord | RepoAlias>(await this.#db.get(target));
        if (held !== null) {
          const ours =
            isRepoAlias(held.value) &&
            held.value.alias === home &&
            held.value.generation === repo.generation;
          // Another repository's earlier name may be taken; its current
          // name, or the home of its records, may not.
          if (
            !ours &&
            (!isRepoAlias(held.value) ||
              (await this.#answersFor(held.value, owner, name)))
          )
            throw new HttpError(
              "conflict",
              `${owner}/${name} is taken by another repository`,
            );
        }
        await this.#db.put(
          target,
          JSON.stringify(alias),
          held === null ? { create: true } : { ifMatch: held.version },
        );
      });
    };
    // Only a name this move put on the list comes off it again: the name
    // may be another repository's.
    const unlist = async () => {
      if (added) await this.releaseRepoName(owner, name).catch(() => undefined);
    };
    try {
      await claim();
    } catch (error) {
      await unlist();
      throw error;
    }
    const before = { owner: repo.owner, name: repo.name };
    let moved: RepoRecord;
    try {
      moved = await this.#renameRecord(repo, owner, name, atHome);
    } catch (error) {
      if (!atHome) {
        const held = parse<RepoRecord | RepoAlias>(await this.#db.get(target));
        if (
          held !== null &&
          isRepoAlias(held.value) &&
          held.value.alias === home &&
          held.value.generation === repo.generation
        )
          await this.#db
            .delete(target, { ifMatch: held.version })
            .catch(() => undefined);
      }
      await unlist();
      throw error;
    }
    // A concurrent move to the same name may have overwritten the alias
    // between the claim and the rename: then this move is undone.
    if (!atHome) {
      const now = parse<RepoRecord | RepoAlias>(await this.#db.get(target));
      const kept =
        now !== null &&
        isRepoAlias(now.value) &&
        now.value.alias === home &&
        now.value.generation === repo.generation;
      if (!kept) {
        await this.updateRepo(repo, (current) => {
          if (current.generation !== repo.generation) return current;
          // Only this move's own write is undone.
          if (current.owner !== moved.owner || current.name !== moved.name)
            return current;
          const { home: _home, ...rest } = current;
          const back = `${before.owner}/${before.name}` === home;
          return {
            ...rest,
            ...before,
            ...(back ? {} : { home }),
          };
        });
        await unlist();
        throw new HttpError(
          "conflict",
          `${owner}/${name} is taken by another repository`,
        );
      }
    }
    // Team grants were the old owner's teams'. Ignored under another
    // owner already (getRepoTeams), and removed so that they do not come
    // back with a transfer back.
    if (owner !== before.owner)
      await this.#db.delete(keys.repoTeams(repo)).catch(() => undefined);
    await this.releaseRepoName(before.owner, before.name);
    return moved;
  }

  async #renameRecord(
    repo: RepoRecord,
    owner: string,
    name: string,
    atHome: boolean,
  ): Promise<RepoRecord> {
    const home = repoHome(repo);
    return this.updateRepo(repo, (current) => {
      if (current.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      if (current.state !== "active")
        throw new HttpError(
          "conflict",
          "only an active repository can be moved",
        );
      // Moved by someone else since the caller read it: their checks
      // (who may own it) were for the record as it was.
      if (current.owner !== repo.owner || current.name !== repo.name)
        throw new HttpError(
          "conflict",
          "the repository was renamed or transferred meanwhile; try again",
        );
      const { home: _home, ...rest } = current;
      return { ...rest, owner, name, ...(atHome ? {} : { home }) };
    });
  }

  // Final step of a delete, after the Artifacts storage is gone. The
  // metadata goes first, which frees the name; the generation's records
  // are then removed (a crash leaves them orphaned but unreachable, since
  // a new repository gets a new generation), and the listing last.
  async removeRepo(repo: RepoRecord): Promise<void> {
    // Its deploy keys stop at once (their claims name a generation that
    // is going) and are freed for another repository.
    await this.#releaseDeployKeys(repo);
    await this.#db.delete(keys.repoHomeMeta(repo));
    await this.#db.delete(keys.repoGeneration(repo.generation));
    // The alias at its current name, if it moved; earlier aliases answer
    // for nothing once the record is gone.
    if (repoHome(repo) !== `${repo.owner}/${repo.name}`) {
      const key = keys.repoMeta(repo.owner, repo.name);
      const held = parse<RepoRecord | RepoAlias>(await this.#db.get(key));
      if (
        held !== null &&
        isRepoAlias(held.value) &&
        held.value.generation === repo.generation
      )
        await this.#db.delete(key, { ifMatch: held.version });
    }
    await Promise.all([
      this.#db.delete(keys.repoRules(repo)),
      this.#db.delete(keys.repoCollaborators(repo)),
      this.#db.delete(keys.repoTeams(repo)),
      this.#db.delete(keys.repoPushes(repo)),
      this.#db.delete(keys.repoSecretHolds(repo)),
      this.#deleteForks(repo),
      this.#deleteStars(repo),
      this.#db.delete(keys.repoWatchers(repo)),
      this.#db.delete(keys.repoDeployKeys(repo)),
    ]);
    await this.releaseRepoName(repo.owner, repo.name);
  }

  async listRepos(owner: string): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.ownerRepos(owner)))?.value ?? []
    );
  }

  // ---- permissions -----------------------------------------------------

  async getBranchRules(repo: RepoRef): Promise<BranchRules> {
    return (
      parse<BranchRules>(await this.#db.get(keys.repoRules(repo)))?.value ?? {
        rules: [],
      }
    );
  }

  // Commits held back from repository secrets (SecretHold).
  async getSecretHolds(repo: RepoRef): Promise<SecretHold[]> {
    return (
      parse<SecretHold[]>(await this.#db.get(keys.repoSecretHolds(repo)))
        ?.value ?? []
    );
  }

  // Adds holds, keeping those already there; refused (422) past
  // MAX_SECRET_HOLDS.
  async addSecretHolds(
    repo: RepoRef,
    holds: readonly SecretHold[],
  ): Promise<void> {
    if (holds.length === 0) return;
    await withRetry(RETRIES, async () => {
      const key = keys.repoSecretHolds(repo);
      const current = parse<SecretHold[]>(await this.#db.get(key));
      const seen = new Set(
        (current?.value ?? []).map((hold) => `${hold.ref}\n${hold.sha}`),
      );
      const added = holds.filter((hold) => {
        const id = `${hold.ref}\n${hold.sha}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (added.length === 0) return;
      const next = [...(current?.value ?? []), ...added];
      if (next.length > MAX_SECRET_HOLDS)
        throw new HttpError(
          "unprocessable",
          `the rules would hold back more than ${MAX_SECRET_HOLDS} commits that writers may have put on refs now restricted to admins; delete some of those refs, or have an admin push to them, first`,
        );
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // Replaces the rules; with `expected`, only while it accepts the rules
  // stored, checked in the same compare-and-set as the write (409 when
  // it does not).
  async setBranchRules(
    repo: RepoRef,
    rules: BranchRules,
    expected?: (current: BranchRules) => boolean,
  ): Promise<void> {
    for (const rule of [...rules.rules, ...(rules.tagRules ?? [])]) {
      if (!isValidBranchPattern(rule.pattern)) {
        throw new HttpError(
          "unprocessable",
          `invalid rule pattern "${rule.pattern}"`,
        );
      }
    }
    await withRetry(RETRIES, async () => {
      const current = parse<BranchRules>(
        await this.#db.get(keys.repoRules(repo)),
      );
      if (expected !== undefined && !expected(current?.value ?? { rules: [] }))
        throw new HttpError(
          "conflict",
          "the rules were changed meanwhile",
          {},
          undefined,
          "rules_changed",
        );
      // The rules already stored: nothing to write. Sync scripts send the
      // same rules on every run.
      if (
        current !== null &&
        JSON.stringify(current.value) === JSON.stringify(rules)
      )
        return;
      await this.#db.put(
        keys.repoRules(repo),
        JSON.stringify(rules),
        writeOptions(current),
      );
    });
  }

  async getCollaborators(repo: RepoRef): Promise<Collaborators> {
    return ownEntries(
      parse<Collaborators>(await this.#db.get(keys.repoCollaborators(repo)))
        ?.value ?? {},
    );
  }

  async setCollaborator(
    repo: RepoRef,
    login: string,
    role: CollaboratorRole | null,
  ): Promise<boolean> {
    // Whether it changed anything.
    return withRetry(RETRIES, async () => {
      const current = parse<Collaborators>(
        await this.#db.get(keys.repoCollaborators(repo)),
      );
      const next: Record<string, CollaboratorRole> = {
        ...(current?.value ?? {}),
      };
      if (role === null) {
        if (!(login in next)) return false;
        delete next[login];
      } else {
        if (next[login] === role) return false;
        next[login] = role;
      }
      if (Object.keys(next).length > MAX_COLLABORATORS) {
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${MAX_COLLABORATORS} collaborators`,
        );
      }
      await this.#db.put(
        keys.repoCollaborators(repo),
        JSON.stringify(next),
        writeOptions(current),
      );
      return true;
    });
  }

  // Resolves what a user may do with a repository, from the strongest
  // source to the weakest: site admin, owner, organisation admin, explicit
  // collaboration, organisation membership, public visibility. The reads
  // that may be needed run in parallel.
  async resolveRole(repo: RepoRecord, user: UserRecord | null): Promise<Role> {
    if (repo.state !== "active") return "none";
    const publicRole: Role = repo.visibility === "public" ? "read" : "none";
    if (user === null) return publicRole;
    if (user.siteAdmin || ownsName(user, repo.owner)) return "admin";
    const [owner, collaborators] = await Promise.all([
      this.getOwner(repo.owner),
      this.getCollaborators(repo),
    ]);
    const collaborator = collaborators[user.login];
    if (owner?.kind === "org") {
      const [membership, org] = await Promise.all([
        this.getMembership(repo.owner, user.login),
        this.getOrg(repo.owner),
      ]);
      // An organisation that requires two-factor sign-in grants nothing
      // beyond what anyone may do to members or collaborators without it
      // (only they need their factors read).
      if (
        (membership !== null || collaborator !== undefined) &&
        org !== null &&
        (await this.twoFactorBlocks(org, user))
      )
        return publicRole;
      if (membership === "admin") return "admin";
      // Explicit grants (a collaborator role, the teams of a current
      // member) override the member default, in either direction; the
      // strongest of them wins.
      const team =
        membership === null ? null : await this.#teamRole(repo, user.login);
      const explicit = [collaborator, team].filter(
        (role): role is CollaboratorRole => role !== undefined && role !== null,
      );
      if (explicit.length > 0)
        return explicit.reduce((best, role) =>
          roleAtLeast(best, role) ? best : role,
        );
      if (membership === "member") return "write";
    }
    if (collaborator !== undefined) return collaborator;
    return publicRole;
  }

  // ---- push history ----------------------------------------------------

  // Records accepted pushes and the repository's lastPushAt in one
  // transaction (both keys share the repository's hash tag). Pushes for a
  // repository that no longer exists, is being deleted, or has been
  // re-created (another generation) are stale and dropped.
  async recordPushes(
    repo: RepoRef,
    pushes: readonly PushRecord[],
  ): Promise<PushRecordOutcome> {
    if (pushes.length === 0) return "recorded";
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const pushesKey = keys.repoPushes(repo);
      const [rawMeta, rawHistory] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(pushesKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      const history = parse<PushRecord[]>(rawHistory);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        return "stale";
      const next = trimHistory([...pushes, ...(history?.value ?? [])]);
      const newest = pushes.reduce(
        (latest, push) => (push.at > latest ? push.at : latest),
        meta.value.lastPushAt ?? "",
      );
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: pushesKey, version: history?.version ?? null },
        ],
        [
          { key: pushesKey, value: JSON.stringify(next) },
          {
            key: metaKey,
            value: JSON.stringify({ ...meta.value, lastPushAt: newest }),
          },
        ],
      );
      return meta.value;
    }).then(async (result) => {
      if (result === "stale") return result;
      try {
        await this.touchExplore(result);
      } catch {
        // Best effort, as for the other explore writes.
      }
      return "recorded";
    });
  }

  // ---- CI runs ------------------------------------------------------------

  // Adds a run to the repository's run history, newest first. A run id
  // already in the history (the same commit pushed to another ref, or a
  // redelivered event) is not added twice; one a bisect recorded takes
  // the new trigger. Stale like recordPushes when
  // the repository is gone or re-created.
  async recordCiRun(
    repo: RepoRef,
    run: CiRunRecord,
  ): Promise<PushRecordOutcome> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const runsKey = keys.repoCiRuns(repo);
      const [rawMeta, rawRuns] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(runsKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      const runs = parse<CiRunRecord[]>(rawRuns);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        return "stale";
      const existing = runs?.value ?? [];
      const same =
        run.id === null
          ? -1
          : existing.findIndex((entry) => entry.id === run.id);
      // A bisect's run reused by a push (or any other trigger) becomes
      // that run, so the commit's ore/ci check and tip runs see it.
      const upgrade =
        same >= 0 &&
        existing[same]!.trigger === "bisect" &&
        run.trigger !== "bisect";
      if (same >= 0 && !upgrade) return "recorded";
      const next = upgrade
        ? existing.map((entry, at) => (at === same ? run : entry))
        : trimRuns([run, ...existing]);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: runsKey, version: runs?.version ?? null },
        ],
        [{ key: runsKey, value: JSON.stringify(next) }],
      );
      return "recorded";
    });
  }

  async listCiRuns(repo: RepoRef): Promise<CiRunRecord[]> {
    return (
      parse<CiRunRecord[]>(await this.#db.get(keys.repoCiRuns(repo)))?.value ??
      []
    );
  }

  // ---- CI secrets -----------------------------------------------------------

  async listCiSecrets(repo: RepoRef): Promise<CiSecretIndex> {
    return (
      parse<CiSecretIndex>(await this.#db.get(keys.repoCiSecrets(repo)))
        ?.value ?? {}
    );
  }

  // The sealed values of the named secrets that exist.
  async readCiSecrets(
    repo: RepoRef,
    names: readonly string[],
  ): Promise<Map<string, Sealed>> {
    const values = await Promise.all(
      names.map(async (name) => {
        const sealed = parse<Sealed>(
          await this.#db.get(keys.repoCiSecret(repo, name)),
        );
        return [name, sealed?.value] as const;
      }),
    );
    return new Map(
      values.filter(
        (entry): entry is readonly [string, Sealed] => entry[1] !== undefined,
      ),
    );
  }

  // Sets one secret: its sealed value and its index entry, in one
  // transaction under the repository's hash tag.
  async putCiSecret(
    repo: RepoRef,
    name: string,
    sealed: Sealed,
    by: string,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const indexKey = keys.repoCiSecrets(repo);
      const [rawMeta, rawIndex] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(indexKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (meta === null || meta.value.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      // Archived since the caller checked: refused here, where the
      // write commits.
      if (meta.value.archived !== undefined) throw archivedError();
      const index = parse<CiSecretIndex>(rawIndex);
      const current = index?.value ?? {};
      if (
        current[name] === undefined &&
        Object.keys(current).length >= MAX_CI_SECRETS
      )
        throw new HttpError(
          "unprocessable",
          `a repository holds at most ${MAX_CI_SECRETS} secrets`,
        );
      const next: CiSecretIndex = {
        ...current,
        [name]: { updatedAt: new Date().toISOString(), updatedBy: by },
      };
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: indexKey, version: index?.version ?? null },
        ],
        [
          { key: indexKey, value: JSON.stringify(next) },
          { key: keys.repoCiSecret(repo, name), value: JSON.stringify(sealed) },
        ],
      );
    });
  }

  // Removes one secret; false when it did not exist.
  async deleteCiSecret(repo: RepoRef, name: string): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.repoCiSecrets(repo);
      const index = parse<CiSecretIndex>(await this.#db.get(indexKey));
      if (index === null || index.value[name] === undefined) return false;
      const { [name]: _removed, ...rest } = index.value;
      await this.#db.commit(
        [{ key: indexKey, version: index.version }],
        [
          { key: indexKey, value: JSON.stringify(rest) },
          { key: keys.repoCiSecret(repo, name), delete: true },
        ],
      );
      return true;
    });
  }

  // ---- deployment environments -------------------------------------------

  async listEnvironments(repo: RepoRef): Promise<EnvironmentIndex> {
    return (
      parse<EnvironmentIndex>(await this.#db.get(keys.repoEnvironments(repo)))
        ?.value ?? {}
    );
  }

  // Creates or changes an environment's rules (its secrets are kept).
  async putEnvironment(
    repo: RepoRef,
    name: string,
    rules: Pick<EnvironmentConfig, "refs" | "reviewers" | "preventSelfReview">,
    by: string,
  ): Promise<EnvironmentConfig> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const indexKey = keys.repoEnvironments(repo);
      const [rawMeta, rawIndex] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(indexKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (meta === null || meta.value.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const index = parse<EnvironmentIndex>(rawIndex);
      const current = index?.value ?? {};
      const existing = environmentOf(current, name);
      if (
        existing === undefined &&
        Object.keys(current).length >= MAX_ENVIRONMENTS
      )
        throw new HttpError(
          "unprocessable",
          `a repository has at most ${MAX_ENVIRONMENTS} environments`,
        );
      const config: EnvironmentConfig = {
        refs: [...rules.refs],
        reviewers: [...rules.reviewers],
        preventSelfReview: rules.preventSelfReview,
        secrets: existing?.secrets ?? {},
        updatedAt: new Date().toISOString(),
        updatedBy: by,
      };
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: indexKey, version: index?.version ?? null },
        ],
        [
          {
            key: indexKey,
            value: JSON.stringify({ ...current, [name]: config }),
          },
        ],
      );
      return config;
    });
  }

  // Removes an environment and its secrets; false when it did not exist.
  // Its deployments stay in the history.
  async deleteEnvironment(repo: RepoRef, name: string): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.repoEnvironments(repo);
      const index = parse<EnvironmentIndex>(await this.#db.get(indexKey));
      const existing =
        index === null ? undefined : environmentOf(index.value, name);
      if (index === null || existing === undefined) return false;
      const { [name]: _removed, ...rest } = index.value;
      await this.#db.commit(
        [{ key: indexKey, version: index.version }],
        [
          { key: indexKey, value: JSON.stringify(rest) },
          ...Object.keys(existing.secrets).map((secret) => ({
            key: keys.repoEnvironmentSecret(repo, name, secret),
            delete: true as const,
          })),
        ],
      );
      return true;
    });
  }

  // The sealed values of an environment's named secrets that exist.
  async readEnvironmentSecrets(
    repo: RepoRef,
    environment: string,
    names: readonly string[],
  ): Promise<Map<string, Sealed>> {
    const values = await Promise.all(
      names.map(async (name) => {
        const sealed = parse<Sealed>(
          await this.#db.get(
            keys.repoEnvironmentSecret(repo, environment, name),
          ),
        );
        return [name, sealed?.value] as const;
      }),
    );
    return new Map(
      values.filter(
        (entry): entry is readonly [string, Sealed] => entry[1] !== undefined,
      ),
    );
  }

  // Sets one of an environment's secrets, which must exist.
  async putEnvironmentSecret(
    repo: RepoRef,
    environment: string,
    name: string,
    sealed: Sealed,
    by: string,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const indexKey = keys.repoEnvironments(repo);
      const [rawMeta, rawIndex] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(indexKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (meta === null || meta.value.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const index = parse<EnvironmentIndex>(rawIndex);
      const config =
        index === null ? undefined : environmentOf(index.value, environment);
      if (index === null || config === undefined)
        throw new HttpError("not_found", "environment not found");
      if (
        config.secrets[name] === undefined &&
        Object.keys(config.secrets).length >= MAX_ENVIRONMENT_SECRETS
      )
        throw new HttpError(
          "unprocessable",
          `an environment holds at most ${MAX_ENVIRONMENT_SECRETS} secrets`,
        );
      const next: EnvironmentConfig = {
        ...config,
        secrets: {
          ...config.secrets,
          [name]: { updatedAt: new Date().toISOString(), updatedBy: by },
        },
      };
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: indexKey, version: index.version },
        ],
        [
          {
            key: indexKey,
            value: JSON.stringify({ ...index.value, [environment]: next }),
          },
          {
            key: keys.repoEnvironmentSecret(repo, environment, name),
            value: JSON.stringify(sealed),
          },
        ],
      );
    });
  }

  // Removes one of an environment's secrets; false when it did not exist.
  async deleteEnvironmentSecret(
    repo: RepoRef,
    environment: string,
    name: string,
  ): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.repoEnvironments(repo);
      const index = parse<EnvironmentIndex>(await this.#db.get(indexKey));
      const config =
        index === null ? undefined : environmentOf(index.value, environment);
      if (
        index === null ||
        config === undefined ||
        config.secrets[name] === undefined
      )
        return false;
      const { [name]: _removed, ...secrets } = config.secrets;
      await this.#db.commit(
        [{ key: indexKey, version: index.version }],
        [
          {
            key: indexKey,
            value: JSON.stringify({
              ...index.value,
              [environment]: { ...config, secrets },
            }),
          },
          {
            key: keys.repoEnvironmentSecret(repo, environment, name),
            delete: true,
          },
        ],
      );
      return true;
    });
  }

  // ---- CI bisects -----------------------------------------------------------

  async listBisects(repo: RepoRef): Promise<BisectRecord[]> {
    return (
      parse<BisectRecord[]>(await this.#db.get(keys.repoBisects(repo)))
        ?.value ?? []
    );
  }

  // Changes the repository's bisects (newest first): `change` returns the
  // next list, or null to leave it. Finished bisects drop their commit
  // lists; the list keeps MAX_BISECT_RECORDS.
  async updateBisects(
    repo: RepoRef,
    change: (current: readonly BisectRecord[]) => BisectRecord[] | null,
  ): Promise<BisectRecord[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoBisects(repo);
      const current = parse<BisectRecord[]>(await this.#db.get(key));
      const changed = change(current?.value ?? []);
      if (changed === null) return current?.value ?? [];
      const next = changed
        .slice(0, MAX_BISECT_RECORDS)
        .map((entry) =>
          entry.state === "running" ? entry : { ...entry, commits: [] },
        );
      if (byteLength(JSON.stringify(next)) > MAX_VALUE_BYTES)
        throw new HttpError("unprocessable", "the bisect is too large to keep");
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  async listDeployments(repo: RepoRef): Promise<DeploymentRecord[]> {
    return (
      parse<DeploymentRecord[]>(await this.#db.get(keys.repoDeployments(repo)))
        ?.value ?? []
    );
  }

  // Changes the deployment history: `change` gets it newest first and
  // returns the next one, or null to leave it as it is. Kept to
  // MAX_DEPLOYMENT_RECORDS and MAX_DEPLOYMENT_HISTORY_BYTES, dropping the
  // oldest. Returns the history as written (or as found).
  async updateDeployments(
    repo: RepoRef,
    change: (current: readonly DeploymentRecord[]) => DeploymentRecord[] | null,
  ): Promise<DeploymentRecord[]> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const historyKey = keys.repoDeployments(repo);
      const [rawMeta, rawHistory] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(historyKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      const history = parse<DeploymentRecord[]>(rawHistory);
      const current = history?.value ?? [];
      const changed = change(current);
      if (changed === null) return current;
      // The oldest settled entries go first; a pending one (a run held for
      // approval) never does, so no group loses part of itself.
      const next = [...changed];
      const tooBig = () =>
        next.length > MAX_DEPLOYMENT_RECORDS ||
        byteLength(JSON.stringify(next)) > MAX_DEPLOYMENT_HISTORY_BYTES;
      while (tooBig()) {
        const oldest = next.findLastIndex(
          (entry) => !isPendingDeployment(entry),
        );
        if (oldest === -1) break;
        next.splice(oldest, 1);
      }
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: historyKey, version: history?.version ?? null },
        ],
        [{ key: historyKey, value: JSON.stringify(next) }],
      );
      return next;
    });
  }

  // Puts `run` in place of the run held for deployment group `group`, or
  // at the top when that entry has gone.
  async replaceWaitingCiRun(
    repo: RepoRef,
    group: string,
    run: CiRunRecord,
  ): Promise<void> {
    await this.#replaceCiRun(repo, (entry) => entry.waiting === group, run);
  }

  // Puts `run` in place of the run waiting in its user's CI queue as
  // `queued`, or at the top when that entry has gone.
  async replaceQueuedCiRun(
    repo: RepoRef,
    queued: string,
    run: CiRunRecord,
  ): Promise<void> {
    await this.#replaceCiRun(
      repo,
      (entry) => entry.queued === queued && entry.id === null,
      run,
    );
  }

  async #replaceCiRun(
    repo: RepoRef,
    held: (entry: CiRunRecord) => boolean,
    run: CiRunRecord,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const runsKey = keys.repoCiRuns(repo);
      const [rawMeta, rawRuns] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(runsKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      const runs = parse<CiRunRecord[]>(rawRuns);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        return;
      const existing = runs?.value ?? [];
      const at = existing.findIndex(held);
      // A run ore-ci already had (recorded by another start of the same
      // commit) is not listed twice: the held entry just goes.
      const duplicate =
        run.id !== null && existing.some((entry) => entry.id === run.id);
      const next = duplicate
        ? existing.filter((_, index) => index !== at)
        : at === -1
          ? trimRuns([run, ...existing])
          : existing.map((entry, index) => (index === at ? run : entry));
      if (duplicate && at === -1) return;
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: runsKey, version: runs?.version ?? null },
        ],
        [{ key: runsKey, value: JSON.stringify(next) }],
      );
    });
  }

  // ---- mirror -------------------------------------------------------------

  async getMirror(repo: RepoRef): Promise<MirrorConfig | null> {
    return (
      parse<MirrorConfig>(await this.#db.get(keys.repoMirror(repo)))?.value ??
      null
    );
  }

  async setMirror(repo: RepoRef, mirror: MirrorConfig): Promise<void> {
    await withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const mirrorKey = keys.repoMirror(repo);
      const [rawMeta, rawMirror] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(mirrorKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (meta === null || meta.value.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      // Archived since the caller checked: refused here, where the
      // write commits.
      if (meta.value.archived !== undefined) throw archivedError();
      const current = parse<MirrorConfig>(rawMirror);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: mirrorKey, version: current?.version ?? null },
        ],
        [{ key: mirrorKey, value: JSON.stringify(mirror) }],
      );
    });
  }

  // False when no mirror was set.
  async deleteMirror(repo: RepoRef): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const mirrorKey = keys.repoMirror(repo);
      const current = parse<MirrorConfig>(await this.#db.get(mirrorKey));
      if (current === null) return false;
      await this.#db.commit(
        [{ key: mirrorKey, version: current.version }],
        [{ key: mirrorKey, delete: true }],
      );
      return true;
    });
  }

  // ---- pull mirrors ---------------------------------------------------------

  // Every pull mirror on the site (src/ci/pullmirror.ts).
  async listPullMirrors(): Promise<PullMirrorEntry[]> {
    return (
      parse<PullMirrorEntry[]>(await this.#db.get(keys.pullMirrors()))?.value ??
      []
    );
  }

  async getPullMirror(repo: RepoRef): Promise<PullMirrorEntry | null> {
    return (
      (await this.listPullMirrors()).find(
        (entry) => entry.generation === repo.generation,
      ) ?? null
    );
  }

  // Sets the repository's pull mirror, or removes it (`entry` null).
  // False when there was none to remove. Past the site's or the owner's
  // limit, or on an archived repository, refused (HttpError).
  async setPullMirror(
    repo: RepoRef,
    entry: PullMirrorEntry | null,
  ): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const key = keys.pullMirrors();
      const [raw, rawMeta] = await Promise.all([
        this.#db.get(key),
        this.#db.get(keys.repoHomeMeta(repo)),
      ]);
      const current = parse<PullMirrorEntry[]>(raw);
      const entries = current?.value ?? [];
      const same = (other: PullMirrorEntry) =>
        other.generation === repo.generation;
      const others = entries.filter((other) => !same(other));
      if (entry === null) {
        if (others.length === entries.length) return false;
        await this.#db.put(key, JSON.stringify(others), writeOptions(current));
        return true;
      }
      const meta = parse<RepoRecord>(rawMeta);
      if (meta === null || meta.value.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const existing = entries.some(same);
      if (!existing && others.length >= MAX_PULL_MIRRORS)
        throw new HttpError(
          "unprocessable",
          `${MAX_PULL_MIRRORS} repositories already have pull mirrors on this site`,
        );
      if (
        !existing &&
        others.filter((other) => other.owner === repo.owner).length >=
          MAX_PULL_MIRRORS_PER_OWNER
      )
        throw new HttpError(
          "unprocessable",
          `${repo.owner} already has ${MAX_PULL_MIRRORS_PER_OWNER} repositories with pull mirrors`,
        );
      // The list and the repository live in different slots, so the
      // check above is not in the write's transaction: a mirror of a
      // repository deleted meanwhile is dropped by the cron.
      await this.#db.put(
        key,
        JSON.stringify([...others, entry]),
        writeOptions(current),
      );
      return true;
    });
  }

  // ---- pull requests --------------------------------------------------------

  // Gives a new pull request the repository's next number and writes it,
  // the counter and the open index in one transaction (one hash tag), so
  // two concurrent opens get different numbers and neither is lost. An
  // open pull request already proposing the same head into the same base
  // is refused inside the same transaction.
  async createPull(
    repo: RepoRef,
    draft: Omit<PullRequestRecord, "number">,
  ): Promise<PullRequestRecord> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const numbersKey = keys.repoNumbers(repo);
      const openKey = keys.repoOpenPulls(repo);
      const [rawMeta, rawNumbers, rawOpen] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(numbersKey),
        this.#db.get(openKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      // Archived since the caller checked: refused here, where the
      // write commits.
      if (meta.value.archived !== undefined) throw archivedError();
      const numbers = parse<NumberCounter>(rawNumbers);
      const open = parse<OpenPull[]>(rawOpen);
      const entries = open?.value ?? [];
      refuseDuplicate(
        entries,
        draft.base,
        draft.head,
        null,
        draft.headRepo?.generation,
      );
      if (entries.length >= MAX_OPEN_PULLS)
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${MAX_OPEN_PULLS} open pull requests`,
        );
      const number = numbers?.value.next ?? 1;
      const record: PullRequestRecord = { number, ...draft };
      const pullKey = keys.repoPull(repo, number);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: numbersKey, version: numbers?.version ?? null },
          { key: openKey, version: open?.version ?? null },
          { key: pullKey, version: null },
        ],
        [
          {
            key: numbersKey,
            value: JSON.stringify({ next: number + 1 } satisfies NumberCounter),
          },
          {
            key: openKey,
            value: JSON.stringify([
              ...entries,
              {
                number,
                base: draft.base,
                head: draft.head,
                ...(draft.headRepo !== undefined
                  ? { headRepo: draft.headRepo.generation }
                  : {}),
              },
            ] satisfies OpenPull[]),
          },
          { key: pullKey, value: JSON.stringify(record) },
        ],
      );
      return record;
    });
  }

  async getPull(
    repo: RepoRef,
    number: number,
  ): Promise<PullRequestRecord | null> {
    return (
      parse<PullRequestRecord>(await this.#db.get(keys.repoPull(repo, number)))
        ?.value ?? null
    );
  }

  // Changes a pull request under its version and keeps the open index in
  // step with its state and branches, in one transaction. `change` may
  // throw an HttpError to refuse; it sees the current record on every
  // retry. A change that would leave two open pull requests proposing the
  // same head into the same base is refused (409).
  async updatePull(
    repo: RepoRef,
    number: number,
    change: (current: PullRequestRecord) => PullRequestRecord,
    // Whether the change counts as activity (reactions do not).
    { touch = true }: { readonly touch?: boolean } = {},
  ): Promise<PullRequestRecord> {
    return withRetry(RETRIES, async () => {
      const pullKey = keys.repoPull(repo, number);
      const openKey = keys.repoOpenPulls(repo);
      const [rawPull, rawOpen] = await Promise.all([
        this.#db.get(pullKey),
        this.#db.get(openKey),
      ]);
      const current = parse<PullRequestRecord>(rawPull);
      if (current === null)
        throw new HttpError("not_found", "pull request not found");
      const changed = change(current.value);
      if (changed === current.value) return changed;
      // Auto-merge ends with the pull request (a reopened one does not
      // merge on its own until someone asks again) and when its base
      // changes: the writer who asked meant that base.
      const { autoMerge: _autoMerge, ...without } = changed;
      const next: PullRequestRecord = {
        ...(changed.state === "open" && changed.base === current.value.base
          ? changed
          : without),
        number,
        updatedAt: touch ? new Date().toISOString() : current.value.updatedAt,
      };
      const open = parse<OpenPull[]>(rawOpen);
      const others = (open?.value ?? []).filter(
        (entry) => entry.number !== number,
      );
      const wasOpen = current.value.state === "open";
      const isOpen = next.state === "open";
      const indexChanged =
        wasOpen !== isOpen ||
        (isOpen &&
          (next.base !== current.value.base ||
            next.head !== current.value.head));
      const writes: { key: string; value: string }[] = [
        { key: pullKey, value: JSON.stringify(next) },
      ];
      if (indexChanged) {
        if (isOpen) {
          refuseDuplicate(
            others,
            next.base,
            next.head,
            number,
            next.headRepo?.generation,
          );
          if (others.length >= MAX_OPEN_PULLS)
            throw new HttpError(
              "unprocessable",
              `a repository may have at most ${MAX_OPEN_PULLS} open pull requests`,
            );
        }
        const entries: OpenPull[] = isOpen
          ? [
              ...others,
              {
                number,
                base: next.base,
                head: next.head,
                ...(next.headRepo !== undefined
                  ? { headRepo: next.headRepo.generation }
                  : {}),
              },
            ]
          : others;
        writes.push({ key: openKey, value: JSON.stringify(entries) });
      }
      await this.#db.commit(
        [
          { key: pullKey, version: current.version },
          ...(indexChanged
            ? [{ key: openKey, version: open?.version ?? null }]
            : []),
        ],
        writes,
      );
      // Best effort: the sweep prunes an entry left behind.
      if (current.value.autoMerge !== undefined && next.autoMerge === undefined)
        await this.indexAutoMerge(
          {
            owner: repo.owner,
            name: repo.name,
            generation: repo.generation,
            number,
          },
          false,
        ).catch(() => undefined);
      return next;
    });
  }

  // Every open pull request's base and head branches, from the index the
  // catalog keeps of them (no record is read): for stacked pull requests,
  // which propose into another one's head branch.
  async openPullIndex(repo: RepoRef): Promise<readonly OpenPull[]> {
    return (
      parse<OpenPull[]>(await this.#db.get(keys.repoOpenPulls(repo)))?.value ??
      []
    );
  }

  // Records `login` as a pusher (PullRequestRecord.pushers) of every open
  // pull request of this repository whose head branch is one of
  // `branches` (names without refs/heads/).
  async notePullPushers(
    repo: RepoRef,
    branches: readonly string[],
    login: string,
  ): Promise<void> {
    if (login === "" || branches.length === 0) return;
    const hit = (await this.openPullIndex(repo)).filter(
      (entry) => entry.headRepo === undefined && branches.includes(entry.head),
    );
    await Promise.all(
      hit.map(async (entry) => {
        try {
          await this.updatePull(
            repo,
            entry.number,
            (current) =>
              current.state !== "open" ||
              current.headRepo !== undefined ||
              current.head !== entry.head ||
              current.pushers?.includes(login) === true
                ? current
                : {
                    ...current,
                    pushers: [...(current.pushers ?? []), login].slice(
                      -MAX_PULL_PUSHERS,
                    ),
                  },
            { touch: false },
          );
        } catch (error) {
          if (!isHttpError(error) || error.status !== 404) throw error;
        }
      }),
    );
  }

  // Open pull requests numbered below `before` (all when null), newest
  // first, at most `limit`; only those records are read. `next` is the
  // cursor for the following page, null at the end.
  async listOpenPulls(
    repo: RepoRef,
    before: number | null,
    limit: number,
  ): Promise<{ pulls: PullRequestRecord[]; next: number | null }> {
    const open =
      parse<OpenPull[]>(await this.#db.get(keys.repoOpenPulls(repo)))?.value ??
      [];
    const numbers = open
      .map((entry) => entry.number)
      .filter((number) => before === null || number < before)
      .sort((a, b) => b - a);
    const page = numbers.slice(0, limit);
    const records = await Promise.all(
      page.map((number) => this.getPull(repo, number)),
    );
    const last = page[page.length - 1];
    return {
      pulls: records.filter(
        (record): record is PullRequestRecord =>
          record !== null && record.state === "open",
      ),
      next: numbers.length > limit && last !== undefined ? last : null,
    };
  }

  // Pull requests numbered below `before` (all when null), newest first,
  // that `keep` accepts, until `limit` are found or `scan` numbers were
  // read. `next` is the cursor for the following page, null at the
  // end.
  async listPulls(
    repo: RepoRef,
    keep: (pull: PullRequestRecord) => boolean,
    before: number | null,
    limit: number,
    scan = 200,
  ): Promise<{ pulls: PullRequestRecord[]; next: number | null }> {
    const counter = parse<NumberCounter>(
      await this.#db.get(keys.repoNumbers(repo)),
    );
    let number = Math.min(before ?? Infinity, counter?.value.next ?? 1) - 1;
    const pulls: PullRequestRecord[] = [];
    const floor = Math.max(0, number - scan);
    while (number > floor && pulls.length < limit) {
      const chunk: number[] = [];
      for (let n = number; n > floor && chunk.length < 25; n--) chunk.push(n);
      const records = await Promise.all(
        chunk.map((entry) => this.getPull(repo, entry)),
      );
      for (const [index, record] of records.entries()) {
        number = (chunk[index] as number) - 1;
        if (record !== null && keep(record)) {
          pulls.push(record);
          if (pulls.length >= limit) break;
        }
      }
    }
    return { pulls, next: number > 0 ? number + 1 : null };
  }

  // ---- issues --------------------------------------------------------------

  // Opens an issue under the next number of the sequence pull requests
  // share, in one transaction with the counter, so an issue and a pull
  // request opened at once never get the same number.
  async createIssue(
    repo: RepoRef,
    draft: Omit<IssueRecord, "number">,
  ): Promise<IssueRecord> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const numbersKey = keys.repoNumbers(repo);
      const [rawMeta, rawNumbers] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(numbersKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      // Archived since the caller checked: refused here, where the
      // write commits.
      if (meta.value.archived !== undefined) throw archivedError();
      const numbers = parse<NumberCounter>(rawNumbers);
      const number = numbers?.value.next ?? 1;
      const record: IssueRecord = { number, ...draft };
      const issueKey = keys.repoIssue(repo, number);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: numbersKey, version: numbers?.version ?? null },
          { key: issueKey, version: null },
        ],
        [
          {
            key: numbersKey,
            value: JSON.stringify({ next: number + 1 } satisfies NumberCounter),
          },
          { key: issueKey, value: JSON.stringify(record) },
        ],
      );
      return record;
    });
  }

  async getIssue(repo: RepoRef, number: number): Promise<IssueRecord | null> {
    return (
      parse<IssueRecord>(await this.#db.get(keys.repoIssue(repo, number)))
        ?.value ?? null
    );
  }

  // Changes an issue under its version. `change` sees the current record
  // on every retry and may throw an HttpError to refuse. An issue moved
  // or being moved to another repository, or a copy not yet complete, is
  // refused unless `transfer` names the transfer doing it.
  async updateIssue(
    repo: RepoRef,
    number: number,
    change: (current: IssueRecord) => IssueRecord,
    // Whether the change counts as activity (reactions do not).
    {
      touch = true,
      transfer,
    }: { readonly touch?: boolean; readonly transfer?: string } = {},
  ): Promise<IssueRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoIssue(repo, number);
      const current = parse<IssueRecord>(await this.#db.get(key));
      if (current === null) throw new HttpError("not_found", "issue not found");
      if (transfer === undefined) refuseTransferred(current.value);
      const changed = change(current.value);
      if (changed === current.value) return changed;
      const next: IssueRecord = {
        ...changed,
        number,
        updatedAt: touch ? new Date().toISOString() : current.value.updatedAt,
      };
      await this.#db.put(key, JSON.stringify(next), {
        ifMatch: current.version,
      });
      return next;
    });
  }

  // Issues numbered below `before` (all when null), newest first, that
  // `keep` accepts, until `limit` are found or `scan` numbers were read.
  // Numbers that belong to pull requests are skipped. `next` is the
  // cursor for the following page, null at the end.
  async listIssues(
    repo: RepoRef,
    keep: (issue: IssueRecord) => boolean,
    before: number | null,
    limit: number,
    scan = 200,
  ): Promise<{ issues: IssueRecord[]; next: number | null }> {
    const counter = parse<NumberCounter>(
      await this.#db.get(keys.repoNumbers(repo)),
    );
    let number = Math.min(before ?? Infinity, counter?.value.next ?? 1) - 1;
    const issues: IssueRecord[] = [];
    const floor = Math.max(0, number - scan);
    while (number > floor && issues.length < limit) {
      const chunk: number[] = [];
      for (let n = number; n > floor && chunk.length < 25; n--) chunk.push(n);
      const records = await Promise.all(
        chunk.map((entry) => this.getIssue(repo, entry)),
      );
      for (const [index, record] of records.entries()) {
        number = (chunk[index] as number) - 1;
        if (record !== null && keep(record)) {
          issues.push(record);
          if (issues.length >= limit) break;
        }
      }
    }
    return { issues, next: number > 0 ? number + 1 : null };
  }

  async getIssueCommentIds(repo: RepoRef, number: number): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.issueComments(repo, number)))
        ?.value ?? []
    );
  }

  async getIssueComments(
    repo: RepoRef,
    number: number,
    ids: readonly string[],
  ): Promise<IssueCommentRecord[]> {
    const comments: IssueCommentRecord[] = [];
    for (let at = 0; at < ids.length; at += 16) {
      const records = await Promise.all(
        ids
          .slice(at, at + 16)
          .map((id) => this.#db.get(keys.issueComment(repo, number, id))),
      );
      for (const raw of records) {
        const record = parse<IssueCommentRecord>(raw)?.value;
        if (record !== undefined) comments.push(record);
      }
    }
    return comments;
  }

  // Adds a comment: its record, its id in the index and the issue's
  // count, in one transaction.
  async addIssueComment(
    repo: RepoRef,
    number: number,
    comment: IssueCommentRecord,
    // Refuses the issue as it is in the transaction (a lock).
    check: (issue: IssueRecord) => void = () => {},
  ): Promise<IssueRecord> {
    return withRetry(RETRIES, async () => {
      const issueKey = keys.repoIssue(repo, number);
      const indexKey = keys.issueComments(repo, number);
      const [rawIssue, rawIndex] = await Promise.all([
        this.#db.get(issueKey),
        this.#db.get(indexKey),
      ]);
      const issue = parse<IssueRecord>(rawIssue);
      if (issue === null) throw new HttpError("not_found", "issue not found");
      refuseTransferred(issue.value);
      check(issue.value);
      const index = parse<string[]>(rawIndex);
      const ids = index?.value ?? [];
      if (ids.length >= MAX_COMMENTS_PER_ISSUE)
        throw new HttpError(
          "unprocessable",
          `an issue holds at most ${MAX_COMMENTS_PER_ISSUE} comments; open a new one`,
        );
      const next: IssueRecord = {
        ...issue.value,
        comments: ids.length + 1,
        updatedAt: comment.createdAt,
      };
      const commentKey = keys.issueComment(repo, number, comment.id);
      await this.#db.commit(
        [
          { key: issueKey, version: issue.version },
          { key: indexKey, version: index?.version ?? null },
          { key: commentKey, version: null },
        ],
        [
          { key: issueKey, value: JSON.stringify(next) },
          { key: indexKey, value: JSON.stringify([...ids, comment.id]) },
          { key: commentKey, value: JSON.stringify(comment) },
        ],
      );
      return next;
    });
  }

  async getIssueComment(
    repo: RepoRef,
    number: number,
    id: string,
  ): Promise<IssueCommentRecord | null> {
    return (
      parse<IssueCommentRecord>(
        await this.#db.get(keys.issueComment(repo, number, id)),
      )?.value ?? null
    );
  }

  async updateIssueComment(
    repo: RepoRef,
    number: number,
    id: string,
    change: (current: IssueCommentRecord) => IssueCommentRecord,
    // Refuses the issue as it is in the transaction (a lock). The write
    // always waits on the issue's version, so a comment of an issue being
    // transferred is never changed after its transfer read it.
    check: (issue: IssueRecord) => void = () => {},
  ): Promise<IssueCommentRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.issueComment(repo, number, id);
      const issueKey = keys.repoIssue(repo, number);
      const [raw, rawIssue] = await Promise.all([
        this.#db.get(key),
        this.#db.get(issueKey),
      ]);
      const current = parse<IssueCommentRecord>(raw);
      if (current === null)
        throw new HttpError("not_found", "comment not found");
      const issue = parse<IssueRecord>(rawIssue);
      if (issue === null) throw new HttpError("not_found", "issue not found");
      refuseTransferred(issue.value);
      check(issue.value);
      const changed = change(current.value);
      if (changed === current.value) return changed;
      const next: IssueCommentRecord = { ...changed, id };
      await this.#db.commit(
        [
          { key: issueKey, version: issue.version },
          { key, version: current.version },
        ],
        [{ key, value: JSON.stringify(next) }],
      );
      return next;
    });
  }

  // Writes a transferred issue's comments into its copy, which must be
  // empty and still pending under `transfer`: the records a batch at a
  // time, then their index and count with the copy, in one transaction.
  async copyIssueComments(
    repo: RepoRef,
    number: number,
    transfer: string,
    comments: readonly IssueCommentRecord[],
  ): Promise<IssueRecord> {
    for (let at = 0; at < comments.length; at += 15) {
      const batch = comments.slice(at, at + 15);
      await withRetry(RETRIES, () =>
        this.#db.commit(
          batch.map((comment) => ({
            key: keys.issueComment(repo, number, comment.id),
            version: null,
          })),
          batch.map((comment) => ({
            key: keys.issueComment(repo, number, comment.id),
            value: JSON.stringify(comment),
          })),
        ),
      );
    }
    return withRetry(RETRIES, async () => {
      const issueKey = keys.repoIssue(repo, number);
      const indexKey = keys.issueComments(repo, number);
      const issue = parse<IssueRecord>(await this.#db.get(issueKey));
      if (issue === null || issue.value.pendingTransfer !== transfer)
        throw new HttpError("conflict", "the issue's copy changed meanwhile");
      const next: IssueRecord = { ...issue.value, comments: comments.length };
      await this.#db.commit(
        [
          { key: issueKey, version: issue.version },
          { key: indexKey, version: null },
        ],
        [
          { key: issueKey, value: JSON.stringify(next) },
          {
            key: indexKey,
            value: JSON.stringify(comments.map((comment) => comment.id)),
          },
        ],
      );
      return next;
    });
  }

  // Records on a frozen issue where its transfer `id` moved it, in one
  // transaction with what it leaves: its place in its milestone's index
  // and among the repository's pinned issues. Refused when the freeze is
  // no longer this transfer's or has expired (writes may have come in).
  async recordTransfer(
    repo: RepoRef,
    number: number,
    id: string,
    transferred: IssueTransfer,
  ): Promise<IssueRecord> {
    return withRetry(RETRIES, async () => {
      const issueKey = keys.repoIssue(repo, number);
      const metaKey = keys.repoHomeMeta(repo);
      const [rawIssue, rawMeta] = await Promise.all([
        this.#db.get(issueKey),
        this.#db.get(metaKey),
      ]);
      const issue = parse<IssueRecord>(rawIssue);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        issue === null ||
        meta === null ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "issue not found");
      const freeze = issue.value.transferring;
      if (
        freeze?.id !== id ||
        Date.now() - Date.parse(freeze.at) >= TRANSFER_FREEZE_MS
      )
        throw new HttpError(
          "conflict",
          "the transfer took too long and was given up; try again",
        );
      const { transferring: _done, milestone, ...rest } = issue.value;
      const next: IssueRecord = { ...rest, transferred };
      const reads: CommitRead[] = [
        { key: issueKey, version: issue.version },
        { key: metaKey, version: meta.version },
      ];
      const writes: CommitWrite[] = [
        { key: issueKey, value: JSON.stringify(next) },
      ];
      const pinned = meta.value.pinnedIssues ?? [];
      if (pinned.includes(number)) {
        const left = pinned.filter((each) => each !== number);
        const { pinnedIssues: _all, ...without } = meta.value;
        writes.push({
          key: metaKey,
          value: JSON.stringify(
            left.length > 0 ? { ...without, pinnedIssues: left } : without,
          ),
        });
      }
      if (milestone !== undefined) {
        const indexKey = keys.milestoneIssues(repo, milestone);
        const index = parse<MilestoneIssue[]>(await this.#db.get(indexKey));
        const entries = index?.value ?? [];
        if (entries.some((entry) => entry.n === number)) {
          reads.push({ key: indexKey, version: index?.version ?? null });
          writes.push({
            key: indexKey,
            value: JSON.stringify(
              entries.filter((entry) => entry.n !== number),
            ),
          });
        }
      }
      await this.#db.commit(reads, writes);
      return next;
    });
  }

  // Adds logins to a thread's subscribers (a transferred issue's, on its
  // copy), keeping the newest MAX_THREAD_SUBSCRIBERS.
  async addThreadSubscribers(
    repo: RepoRef,
    kind: NotificationKind,
    number: number,
    logins: readonly string[],
  ): Promise<void> {
    if (logins.length === 0) return;
    await withRetry(RETRIES, async () => {
      const key = keys.threadSubscribers(repo, kind, number);
      const current = parse<string[]>(await this.#db.get(key));
      const names = current?.value ?? [];
      const next = [...new Set([...logins, ...names])].slice(
        -MAX_THREAD_SUBSCRIBERS,
      );
      if (JSON.stringify(next) === JSON.stringify(names)) return;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // ---- timelines -------------------------------------------------------------

  async getTimeline(
    repo: RepoRef,
    kind: "issue" | "pull",
    number: number,
  ): Promise<TimelineEntry[]> {
    return (
      parse<TimelineEntry[]>(
        await this.#db.get(keys.timeline(repo, kind, number)),
      )?.value ?? []
    );
  }

  // Adds entries at the end, keeping the newest MAX_TIMELINE.
  async appendTimeline(
    repo: RepoRef,
    kind: "issue" | "pull",
    number: number,
    entries: readonly TimelineEntry[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await withRetry(RETRIES, async () => {
      const key = keys.timeline(repo, kind, number);
      const current = parse<TimelineEntry[]>(await this.#db.get(key));
      // Oldest first, however the queue delivered them (a stable sort
      // keeps entries of the same instant in arrival order).
      const next = [...(current?.value ?? []), ...entries]
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        .slice(-MAX_TIMELINE);
      // Long titles and many labels: the oldest go until it fits a record.
      let text = JSON.stringify(next);
      while (next.length > 1 && byteLength(text) > MAX_VALUE_BYTES) {
        next.shift();
        text = JSON.stringify(next);
      }
      await this.#db.put(key, text, writeOptions(current));
    });
  }

  // ---- labels ----------------------------------------------------------------

  async getLabels(repo: RepoRef): Promise<LabelRecord[]> {
    return (
      parse<LabelRecord[]>(await this.#db.get(keys.repoLabels(repo)))?.value ??
      []
    );
  }

  // Changes the label set under its version; `change` may throw an
  // HttpError to refuse and sees the current set on every retry.
  async updateLabels(
    repo: RepoRef,
    change: (current: readonly LabelRecord[]) => LabelRecord[],
  ): Promise<LabelRecord[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoLabels(repo);
      const current = parse<LabelRecord[]>(await this.#db.get(key));
      const next = change(current?.value ?? []);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  // ---- stars ---------------------------------------------------------------

  // One key per star under the repository (repoStar, plus repoStarOrder
  // for newest-first pages and repoStarCount), all written in one commit:
  // these decide whether a user starred it. Each user's index has one key
  // per star too (userStarOrder, found by generation through userStarred);
  // its entries may be stale, and readers skip and prune them.

  // Whether a user starred a repository.
  async isStarred(repo: RepoRef, login: string): Promise<boolean> {
    await this.#moveStargazers(repo);
    return (await this.#db.get(keys.repoStar(repo, login))) !== null;
  }

  // How many users starred a repository.
  async countStars(repo: RepoRef): Promise<number> {
    await this.#moveStargazers(repo);
    return (
      parse<number>(await this.#db.get(keys.repoStarCount(repo)))?.value ?? 0
    );
  }

  // A page of a repository's stargazers, newest first, after the `before`
  // cursor of the previous page. `next` is the cursor for the page after.
  async listStargazers(
    repo: RepoRef,
    before: string | null,
    limit: number,
  ): Promise<{ logins: string[]; next: string | null }> {
    await this.#moveStargazers(repo);
    const prefix = keys.repoStarOrder(repo);
    const page = await this.#db.list(prefix, {
      limit,
      ...(before === null ? {} : { after: `${prefix}${before}` }),
    });
    return {
      logins: page.items.flatMap((item) =>
        item.value === null ? [] : [item.value],
      ),
      next: page.next === null ? null : page.next.slice(prefix.length),
    };
  }

  // Moves the list stargazers used to share (capped by its bytes) to
  // per-star keys, once. The list kept no times: its order is kept, as
  // stars long ago. Every write is guarded by the list's version, so a
  // mover that falls behind another stops; the count and the list's
  // deletion are one commit.
  async #moveStargazers(repo: RepoRef): Promise<void> {
    await withRetry(RETRIES, async () => {
      const legacyKey = keys.repoStars(repo);
      const legacy = parse<string[]>(await this.#db.get(legacyKey));
      if (legacy === null) return;
      const guard = { key: legacyKey, version: legacy.version };
      const logins = [...new Set(legacy.value)];
      const perCommit = MAX_TXN_WRITES / 2;
      for (let start = 0; start < logins.length; start += perCommit) {
        const chunk = logins.slice(start, start + perCommit);
        const held = await Promise.all(
          chunk.map((login) => this.#db.get(keys.repoStar(repo, login))),
        );
        const writes = chunk.flatMap((login, index) => {
          if (held[index] !== null) return [];
          const order = forkOrder(
            new Date((start + index) * 1000).toISOString(),
            login,
          );
          return [
            { key: keys.repoStar(repo, login), value: order },
            { key: `${keys.repoStarOrder(repo)}${order}`, value: login },
          ];
        });
        if (writes.length > 0) await this.#db.commit([guard], writes);
      }
      const countKey = keys.repoStarCount(repo);
      const count = await this.#db.get(countKey);
      const total = await this.#countKeys(keys.repoStarPrefix(repo));
      await this.#db.commit(
        [guard, { key: countKey, version: count?.version ?? null }],
        [
          { key: countKey, value: String(total) },
          { key: legacyKey, delete: true },
        ],
      );
    });
  }

  // How many keys start with `prefix`.
  async #countKeys(prefix: string): Promise<number> {
    let total = 0;
    let after: string | undefined;
    do {
      const page = await this.#db.list(prefix, {
        limit: 1000,
        values: false,
        ...(after === undefined ? {} : { after }),
      });
      total += page.items.length;
      after = page.next ?? undefined;
    } while (after !== undefined);
    return total;
  }

  // Deletes every key of a repository's stars.
  async #deleteStars(repo: RepoRef): Promise<void> {
    await Promise.all([
      this.#deletePrefix(keys.repoStarPrefix(repo)),
      this.#deletePrefix(keys.repoStarOrder(repo)),
    ]);
    await this.#db.delete(keys.repoStarCount(repo));
    await this.#db.delete(keys.repoStars(repo));
  }

  // ---- forks ---------------------------------------------------------------
  //
  // Each fork has its own key under its source, ordered newest first
  // (forkOrder), and a page is one prefix listing: no cap, and a page
  // costs the same however many forks there are.

  // A page of a repository's forks, newest first, after the `before`
  // cursor of the previous page. `next` is the cursor for the page after.
  async listForks(
    repo: RepoRef,
    before: string | null,
    limit: number,
  ): Promise<{ entries: ListedFork[]; next: string | null }> {
    await this.#moveForkList(repo);
    const prefix = keys.repoForkPrefix(repo);
    const page = await this.#db.list(prefix, {
      limit,
      ...(before === null ? {} : { after: `${prefix}${before}` }),
    });
    const entries = page.items.flatMap((item) =>
      item.value === null
        ? []
        : [
            {
              ...(JSON.parse(item.value) as ForkEntry),
              cursor: item.key.slice(prefix.length),
            },
          ],
    );
    return {
      entries,
      next: page.next === null ? null : page.next.slice(prefix.length),
    };
  }

  // Whether a repository lists this fork.
  async isForkListed(
    repo: RepoRef,
    fork: { readonly generation: string; readonly createdAt: string },
  ): Promise<boolean> {
    const prefix = keys.repoForkPrefix(repo);
    const exact = `${prefix}${forkOrder(fork.createdAt, fork.generation)}`;
    if ((await this.#db.get(exact)) !== null) return true;
    // A fork listed before forks had their own keys is keyed by the time
    // it was listed, a moment after it was made: look for it by name.
    await this.#moveForkList(repo);
    const suffix = `:${fork.generation}`;
    let after: string | undefined;
    do {
      const page = await this.#db.list(prefix, {
        limit: 1000,
        values: false,
        ...(after === undefined ? {} : { after }),
      });
      if (page.items.some((item) => item.key.endsWith(suffix))) return true;
      after = page.next ?? undefined;
    } while (after !== undefined);
    return false;
  }

  // Lists a fork under its source, as of when it was made. Idempotent.
  async addFork(source: RepoRef, fork: RepoRef, at: string): Promise<void> {
    const entry: ForkEntry = {
      owner: fork.owner,
      name: fork.name,
      generation: fork.generation,
      at,
    };
    try {
      await this.#db.put(
        `${keys.repoForkPrefix(source)}${forkOrder(at, fork.generation)}`,
        JSON.stringify(entry),
        { create: true },
      );
    } catch (error) {
      // Already listed: a retried fork.
      if (!(error instanceof StrataConflict)) throw error;
    }
  }

  // Drops these listed forks from a repository's forks.
  async pruneForks(repo: RepoRef, stale: readonly ListedFork[]): Promise<void> {
    const prefix = keys.repoForkPrefix(repo);
    await this.#deleteKeys(stale.map((entry) => `${prefix}${entry.cursor}`));
  }

  // Deletes every key of a repository's forks list.
  async #deleteForks(repo: RepoRef): Promise<void> {
    await this.#deletePrefix(keys.repoForkPrefix(repo));
    await this.#db.delete(keys.repoForks(repo));
  }

  // Deletes every key starting with `prefix`.
  async #deletePrefix(prefix: string): Promise<void> {
    for (;;) {
      const page = await this.#db.list(prefix, { limit: 1000, values: false });
      await this.#deleteKeys(page.items.map((item) => item.key));
      if (page.next === null) break;
    }
  }

  // Deletes keys of one hash tag, MAX_TXN_WRITES to a transaction.
  async #deleteKeys(all: readonly string[]): Promise<void> {
    for (let start = 0; start < all.length; start += MAX_TXN_WRITES) {
      await this.#db.commit(
        [],
        all
          .slice(start, start + MAX_TXN_WRITES)
          .map((key) => ({ key, delete: true as const })),
      );
    }
  }

  // Moves the list forks used to share (capped at 250) to per-fork keys,
  // once: written before the list is deleted, so a crash in between only
  // means writing the same entries again next time.
  async #moveForkList(repo: RepoRef): Promise<void> {
    await withRetry(RETRIES, async () => {
      const legacy = parse<ForkEntry[]>(
        await this.#db.get(keys.repoForks(repo)),
      );
      if (legacy === null) return;
      const prefix = keys.repoForkPrefix(repo);
      const writes = legacy.value.map((entry) => ({
        key: `${prefix}${forkOrder(entry.at, entry.generation)}`,
        value: JSON.stringify(entry),
      }));
      for (let start = 0; start < writes.length; start += MAX_TXN_WRITES)
        await this.#db.commit([], writes.slice(start, start + MAX_TXN_WRITES));
      await this.#db.delete(keys.repoForks(repo), { ifMatch: legacy.version });
    });
  }

  // A page of a user's starred repositories, newest first, after the
  // `before` cursor of the previous page. Entries may be stale.
  async listUserStars(
    login: string,
    before: string | null,
    limit: number,
  ): Promise<{ entries: ListedStar[]; next: string | null }> {
    await this.#moveUserStars(login);
    const prefix = keys.userStarOrder(login);
    const page = await this.#db.list(prefix, {
      limit,
      ...(before === null ? {} : { after: `${prefix}${before}` }),
    });
    return {
      entries: page.items.flatMap((item) =>
        item.value === null
          ? []
          : [
              {
                ...(JSON.parse(item.value) as StarEntry),
                cursor: item.key.slice(prefix.length),
              },
            ],
      ),
      next: page.next === null ? null : page.next.slice(prefix.length),
    };
  }

  // Stars or unstars a repository for a user. The repository's keys are
  // the truth; the user's index follows them. A star writes the index
  // first, then the repository's keys; an unstar the repository's keys
  // first, then the index. Either way a crash between the two leaves an
  // index entry the repository does not hold, which readers of the index
  // skip and prune, and the next star or unstar repairs.
  async setStar(
    repo: RepoRef,
    login: string,
    starred: boolean,
    now = new Date(),
  ): Promise<void> {
    if (starred) await this.#indexStar(repo, login, true, now);
    try {
      await this.#starRepo(repo, login, starred, now);
    } catch (error) {
      // A star the repository refused leaves no index entry behind.
      if (starred)
        await this.#indexStar(repo, login, false, now).catch(() => undefined);
      throw error;
    }
    if (!starred) await this.#indexStar(repo, login, false, now);
  }

  async #starRepo(
    repo: RepoRef,
    login: string,
    starred: boolean,
    now: Date,
  ): Promise<void> {
    await this.#moveStargazers(repo);
    await withRetry(RETRIES, async () => {
      const starKey = keys.repoStar(repo, login);
      const countKey = keys.repoStarCount(repo);
      const [star, count] = await Promise.all([
        this.#db.get(starKey),
        this.#db.get(countKey),
      ]);
      if ((star !== null) === starred) return;
      const total = count === null ? 0 : Number(JSON.parse(count.value));
      const reads = [
        { key: starKey, version: star?.version ?? null },
        { key: countKey, version: count?.version ?? null },
      ];
      if (star === null) {
        const order = forkOrder(now.toISOString(), login);
        await this.#db.commit(reads, [
          { key: starKey, value: order },
          { key: `${keys.repoStarOrder(repo)}${order}`, value: login },
          { key: countKey, value: String(total + 1) },
        ]);
      } else {
        await this.#db.commit(reads, [
          { key: starKey, delete: true },
          { key: `${keys.repoStarOrder(repo)}${star.value}`, delete: true },
          { key: countKey, value: String(Math.max(0, total - 1)) },
        ]);
      }
    });
  }

  // The pull requests waiting to merge on its own, site-wide.
  async listAutoMerges(): Promise<AutoMergeEntry[]> {
    return (
      parse<AutoMergeEntry[]>(await this.#db.get(keys.autoMerges()))?.value ??
      []
    );
  }

  // Moves the entries the sweep tried to the back, behind those it did
  // not reach.
  async rotateAutoMerges(tried: readonly AutoMergeEntry[]): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.autoMerges();
      const current = parse<AutoMergeEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const wasTried = (entry: AutoMergeEntry) =>
        tried.some(
          (other) =>
            other.generation === entry.generation &&
            other.number === entry.number,
        );
      const next = [
        ...entries.filter((entry) => !wasTried(entry)),
        ...entries.filter(wasTried),
      ];
      if (next.every((entry, index) => entry === entries[index])) return;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // Whether an entry's pull request still waits to merge on its own.
  async #stillWaiting(entry: AutoMergeEntry): Promise<boolean> {
    const repo = await this.findRepo(entry.owner, entry.name, entry.generation);
    if (repo === null || repo.generation !== entry.generation) return false;
    const pull = await this.getPull(repo, entry.number);
    return pull?.state === "open" && pull.autoMerge !== undefined;
  }

  // Adds or removes one pull request from that list. Adding past the
  // limit is refused: the sweep has only so much time.
  async indexAutoMerge(entry: AutoMergeEntry, waiting: boolean): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.autoMerges();
      const current = parse<AutoMergeEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const same = (other: AutoMergeEntry) =>
        other.generation === entry.generation && other.number === entry.number;
      if (entries.some(same) === waiting) return;
      // Entries whose pull requests no longer wait count for nothing:
      // dropped here once the list is full.
      let kept = entries;
      if (waiting && entries.length >= MAX_AUTO_MERGES) {
        const live: AutoMergeEntry[] = [];
        for (let at = 0; at < entries.length; at += 8) {
          const slice = entries.slice(at, at + 8);
          const flags = await Promise.all(
            slice.map((other) => this.#stillWaiting(other)),
          );
          live.push(...slice.filter((_, i) => flags[i]));
        }
        kept = live;
      }
      if (waiting && kept.length >= MAX_AUTO_MERGES)
        throw new HttpError(
          "unprocessable",
          `${MAX_AUTO_MERGES} pull requests are already waiting to merge on their own; try again later`,
        );
      const next = waiting
        ? [...kept, entry]
        : entries.filter((other) => !same(other));
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // ---- CI schedules ----------------------------------------------------------

  // The repositories with CI schedules, site-wide.
  async listCiSchedules(): Promise<CiScheduleEntry[]> {
    return (
      parse<CiScheduleEntry[]>(await this.#db.get(keys.ciSchedules()))?.value ??
      []
    );
  }

  // ---- CI pool and queue ----------------------------------------------------
  //
  // One value per user (CiPool) holds both the runs charged to them in
  // ore-ci and their queue, so a place is taken, and a queued run
  // claimed, under its version: two starts at once cannot both take the
  // last place, nor two drains start the same queued run. See
  // src/ci/active.ts and src/ci/queue.ts.

  // The runs charged to `login` that may still be going, without those
  // past CI_ACTIVE_TTL_MS and the starts past CI_START_CLAIM_MS.
  async getCiActive(login: string, now: number): Promise<CiActiveEntry[]> {
    return [...(await this.getCiPool(login, now)).active];
  }

  // `login`'s share of the pool as it stands at `now` (livePool).
  async getCiPool(login: string, now: number): Promise<CiPool> {
    return livePool(
      poolOf(await this.#db.get(keys.userCiActive(login))),
      now,
      new Set(),
    );
  }

  // Adds `added` to the user's runs in ore-ci and takes out the runs in
  // `done` (finished), with those past CI_ACTIVE_TTL_MS.
  async updateCiActive(
    login: string,
    now: number,
    change: {
      readonly added?: CiActiveEntry;
      readonly done?: readonly string[];
    },
  ): Promise<void> {
    await this.#changePool(login, now, change.done ?? [], (pool) => ({
      pool:
        change.added === undefined
          ? pool
          : {
              ...pool,
              active: [
                ...pool.active.filter((entry) => entry.id !== change.added?.id),
                change.added,
              ],
            },
      result: undefined,
    }));
  }

  // Asks for a place in ore-ci for a run about to start. Answers "slot"
  // when it has one (held as CI_SLOT_PREFIX + `token` until
  // settleCiStart), which it does only while nothing waits in the queue,
  // so a run never passes one queued before it. Otherwise the run is
  // queued, `entry` with `start` under its own key ("queued", with the
  // id of the queued run, which is an earlier one when `entry.dedupe`
  // matches), or refused once MAX_QUEUED_CI_RUNS_PER_USER wait ("full").
  // `done` are runs found finished, taken out first. A start of an
  // agent's (`entry.agent`) with `agentCap` is refused ("agent_full")
  // while that many of the agent's runs are in the pool, in ore-ci or
  // waiting (agentHeld).
  async admitCiRun(
    login: string,
    now: number,
    done: readonly string[],
    token: string,
    entry: CiQueuedEntry,
    start: CiQueuedStart,
    agentCap?: number,
  ): Promise<CiAdmission> {
    return this.#changePool<CiAdmission>(login, now, done, (pool) => {
      const waiting = pool.queued.filter(
        (other) => other.claimed === undefined,
      );
      const same =
        entry.dedupe === undefined
          ? undefined
          : waiting.find((other) => other.dedupe === entry.dedupe);
      if (
        same === undefined &&
        entry.agent !== undefined &&
        agentCap !== undefined &&
        agentHeld(pool, entry.agent) >= agentCap
      )
        return { pool, result: { kind: "agent_full" as const } };
      if (
        waiting.length === 0 &&
        heldPlaces(pool) < MAX_ACTIVE_CI_RUNS_PER_OWNER
      )
        return {
          pool: {
            ...pool,
            active: [
              ...pool.active,
              {
                id: CI_SLOT_PREFIX + token,
                at: now,
                ...(entry.agent !== undefined ? { agent: entry.agent } : {}),
              },
            ],
          },
          result: { kind: "slot" as const },
        };
      if (same !== undefined)
        return { pool, result: { kind: "queued" as const, id: same.id } };
      if (pool.queued.length >= MAX_QUEUED_CI_RUNS_PER_USER)
        return { pool, result: { kind: "full" as const } };
      return {
        pool: { ...pool, queued: [...pool.queued, entry] },
        writes: [
          {
            key: keys.userCiQueued(login, entry.id),
            value: JSON.stringify(start),
          },
        ],
        result: { kind: "queued" as const, id: entry.id },
      };
    });
  }

  // Takes the oldest queued run that no start holds, while the user has
  // a place free: it is marked claimed, holding that place, and answered
  // with its start (null when that key is lost: the caller records it as
  // not started and settles it). Null when nothing can start now.
  async claimCiQueued(
    login: string,
    now: number,
    done: readonly string[],
  ): Promise<{
    readonly entry: CiQueuedEntry;
    readonly start: CiQueuedStart | null;
  } | null> {
    return this.#changePool(login, now, done, async (pool) => {
      const head = pool.queued.find((other) => other.claimed === undefined);
      if (
        head === undefined ||
        head.pending === true ||
        heldPlaces(pool) >= MAX_ACTIVE_CI_RUNS_PER_OWNER
      )
        return { pool, result: null };
      const start =
        parse<CiQueuedStart>(
          await this.#db.get(keys.userCiQueued(login, head.id)),
        )?.value ?? null;
      const entry = { ...head, claimed: now };
      return {
        pool: {
          ...pool,
          queued: pool.queued.map((other) =>
            other.id === head.id ? entry : other,
          ),
        },
        result: { entry, start },
      };
    });
  }

  // Lets drains take queued run `id`, now in its repository's run history.
  async readyCiQueued(login: string, now: number, id: string): Promise<void> {
    await this.#changePool(login, now, [], (pool) => ({
      pool: {
        ...pool,
        queued: pool.queued.map((entry) => {
          if (entry.id !== id || entry.pending !== true) return entry;
          const { pending: _pending, ...rest } = entry;
          return rest;
        }),
      },
      result: undefined,
    }));
  }

  // Ends a start: the place held by `token` (a slot, or a claimed queued
  // run, which leaves the queue with its start) goes, and `run`, when
  // ore-ci created one, is counted in its stead.
  async settleCiStart(
    login: string,
    now: number,
    token: string,
    run?: string,
  ): Promise<void> {
    await this.#changePool(login, now, [], (pool) => {
      const queued = pool.queued.some((other) => other.id === token);
      // The agent whose start it was keeps the run counted as its own.
      const agent = (
        pool.active.find((entry) => entry.id === CI_SLOT_PREFIX + token) ??
        pool.queued.find((other) => other.id === token)
      )?.agent;
      const active = pool.active.filter(
        (entry) => entry.id !== CI_SLOT_PREFIX + token && entry.id !== run,
      );
      return {
        pool: {
          active:
            run === undefined
              ? active
              : [
                  ...active,
                  {
                    id: run,
                    at: now,
                    ...(agent !== undefined ? { agent } : {}),
                  },
                ],
          queued: pool.queued.filter((other) => other.id !== token),
        },
        writes: queued
          ? [{ key: keys.userCiQueued(login, token), delete: true as const }]
          : [],
        result: undefined,
      };
    });
  }

  // Takes a queued run out of the queue: "starting" while a drain holds
  // it (it is cancelled in ore-ci once started), "absent" when it is no
  // longer queued.
  async cancelCiQueued(
    login: string,
    now: number,
    id: string,
  ): Promise<"cancelled" | "starting" | "absent"> {
    return this.#changePool(login, now, [], (pool) => {
      const entry = pool.queued.find((other) => other.id === id);
      if (entry === undefined) return { pool, result: "absent" as const };
      if (entry.claimed !== undefined)
        return { pool, result: "starting" as const };
      return {
        pool: {
          ...pool,
          queued: pool.queued.filter((other) => other.id !== id),
        },
        writes: [{ key: keys.userCiQueued(login, id), delete: true as const }],
        result: "cancelled" as const,
      };
    });
  }

  // Reads the user's pool as it stands at `now`, without `done`, and
  // applies `change`; written (with its extra writes, in the same slot)
  // only when it differs from what is stored.
  async #changePool<T>(
    login: string,
    now: number,
    done: readonly string[],
    change: (pool: CiPool) => PoolChange<T> | Promise<PoolChange<T>>,
  ): Promise<T> {
    return withRetry(RETRIES, async () => {
      const key = keys.userCiActive(login);
      const raw = await this.#db.get(key);
      const stored = poolOf(raw);
      const {
        pool,
        writes = [],
        result,
      } = await change(livePool(stored, now, new Set(done)));
      // A bound on the value, whatever the races: the oldest go first.
      const next: CiPool = {
        active: pool.active.slice(-MAX_CI_POOL_ENTRIES),
        queued: pool.queued,
      };
      const value = JSON.stringify(next);
      if (writes.length === 0 && value === JSON.stringify(stored))
        return result;
      await this.#db.commit(
        [{ key, version: raw?.version ?? null }],
        [{ key, value }, ...writes],
      );
      return result;
    });
  }

  // Notes that `login`'s CI queue may hold runs, for the minute's sweep:
  // written before every start asks for a place. Always a write, so a
  // sweep that read the mark before cannot remove it (unmarkCiQueue).
  async markCiQueue(login: string, now: number): Promise<void> {
    await this.#db.put(keys.ciQueueMark(login), JSON.stringify({ at: now }));
  }

  // The users whose CI queues may hold runs, with when and at what
  // version each mark was last written.
  async listCiQueueMarks(): Promise<
    { login: string; at: number; version: number }[]
  > {
    const prefix = keys.ciQueueMarkPrefix();
    const marks: { login: string; at: number; version: number }[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.#db.list(prefix, {
        ...(after === undefined ? {} : { after }),
      });
      for (const item of page.items)
        marks.push({
          login: item.key.slice(prefix.length),
          at:
            item.value === null
              ? 0
              : (JSON.parse(item.value) as { at: number }).at,
          version: item.version,
        });
      if (page.next === null) return marks;
      after = page.next;
    }
  }

  // Removes a mark the sweep found an empty queue under, unless it was
  // written again since (a run queued meanwhile). Answers whether it went.
  async unmarkCiQueue(login: string, version: number): Promise<boolean> {
    try {
      await this.#db.delete(keys.ciQueueMark(login), { ifMatch: version });
      return true;
    } catch (error) {
      if (error instanceof StrataConflict) return false;
      throw error;
    }
  }

  // ---- CI schedules (continued) ----------------------------------------------

  // Sets a repository's schedules (`schedule` null or with no crons
  // removes it). Adding past the limit, or past what the one value holds,
  // is refused (HttpError "unprocessable"); startRun records it in the
  // repository's run history.
  async indexCiSchedule(
    repo: RepoRef,
    schedule: { readonly crons: readonly string[]; readonly by: string } | null,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.ciSchedules();
      const current = parse<CiScheduleEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const same = (entry: CiScheduleEntry) =>
        entry.generation === repo.generation;
      const existing = entries.find(same);
      const others = entries.filter((entry) => !same(entry));
      if (schedule === null || schedule.crons.length === 0) {
        if (existing === undefined) return;
        await this.#db.put(key, JSON.stringify(others), writeOptions(current));
        return;
      }
      const entry: CiScheduleEntry = {
        owner: repo.owner,
        name: repo.name,
        generation: repo.generation,
        crons: [...schedule.crons],
        by: schedule.by,
      };
      if (
        existing !== undefined &&
        JSON.stringify(existing) === JSON.stringify(entry)
      )
        return;
      if (existing === undefined && others.length >= MAX_CI_SCHEDULED_REPOS)
        throw new HttpError(
          "unprocessable",
          `${MAX_CI_SCHEDULED_REPOS} repositories already have CI schedules on this site`,
        );
      if (
        existing === undefined &&
        others.filter((other) => other.owner === repo.owner).length >=
          MAX_CI_SCHEDULED_REPOS_PER_OWNER
      )
        throw new HttpError(
          "unprocessable",
          `${repo.owner} already has ${MAX_CI_SCHEDULED_REPOS_PER_OWNER} repositories with CI schedules`,
        );
      const next = JSON.stringify([...others, entry]);
      if (byteLength(next) > MAX_VALUE_BYTES)
        throw new HttpError(
          "unprocessable",
          "the site's list of repositories with CI schedules is full",
        );
      await this.#db.put(key, next, writeOptions(current));
    });
  }

  // ---- dependency alerts -----------------------------------------------------

  async getDependencyScan(repo: RepoRef): Promise<DependencyScan | null> {
    return (
      parse<DependencyScan>(await this.#db.get(keys.repoDependencyScan(repo)))
        ?.value ?? null
    );
  }

  async putDependencyScan(repo: RepoRef, scan: DependencyScan): Promise<void> {
    await this.#db.put(keys.repoDependencyScan(repo), JSON.stringify(scan));
  }

  async getDependencyDismissals(
    repo: RepoRef,
  ): Promise<Record<string, DependencyDismissal>> {
    return (
      parse<Record<string, DependencyDismissal>>(
        await this.#db.get(keys.repoDependencyDismissals(repo)),
      )?.value ?? {}
    );
  }

  // Sets aside an alert (`dismissal` null puts it back). `keep` names the
  // keys still alerting: dismissals of alerts gone since are dropped, so
  // the value never fills with old ones.
  async setDependencyDismissal(
    repo: RepoRef,
    key: string,
    dismissal: DependencyDismissal | null,
    keep: ReadonlySet<string>,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const valueKey = keys.repoDependencyDismissals(repo);
      const current = parse<Record<string, DependencyDismissal>>(
        await this.#db.get(valueKey),
      );
      const next: Record<string, DependencyDismissal> = {};
      for (const [each, entry] of Object.entries(current?.value ?? {}))
        if (each !== key && keep.has(each)) next[each] = entry;
      if (dismissal !== null) {
        if (Object.keys(next).length >= MAX_DEPENDENCY_DISMISSALS)
          throw new HttpError(
            "unprocessable",
            `at most ${MAX_DEPENDENCY_DISMISSALS} alerts can be dismissed`,
          );
        next[key] = dismissal;
      }
      const value = JSON.stringify(next);
      if (dismissal !== null && byteLength(value) > MAX_VALUE_BYTES - 1024)
        throw new HttpError(
          "unprocessable",
          "at most this many alerts can be dismissed with their comments; reopen some first",
        );
      await this.#db.put(valueKey, value, writeOptions(current));
    });
  }

  async listDependencyScans(): Promise<DependencyScanEntry[]> {
    return (
      parse<DependencyScanEntry[]>(await this.#db.get(keys.dependencyScans()))
        ?.value ?? []
    );
  }

  // Keeps a repository on the daily rescan list with its last scan time
  // (`scannedAt` null takes it off), clearing a push's mark. Past the
  // limit, in entries, bytes or its owner's share, a new one is left off:
  // it is scanned when a writer asks.
  async indexDependencyScan(
    repo: RepoRef,
    scannedAt: string | null,
  ): Promise<void> {
    await this.#changeDependencyScans(repo, () =>
      scannedAt === null
        ? null
        : {
            owner: repo.owner,
            name: repo.name,
            generation: repo.generation,
            scannedAt,
          },
    );
  }

  // Marks a repository whose default branch moved, for the scheduled
  // handler to scan (src/security/dependencies.ts).
  async markDependencyScanDue(repo: RepoRef): Promise<void> {
    await this.#changeDependencyScans(repo, (entry) => ({
      owner: repo.owner,
      name: repo.name,
      generation: repo.generation,
      scannedAt: entry?.scannedAt ?? new Date(0).toISOString(),
      pushed: true,
    }));
  }

  async #changeDependencyScans(
    repo: RepoRef,
    change: (
      entry: DependencyScanEntry | undefined,
    ) => DependencyScanEntry | null,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.dependencyScans();
      const current = parse<DependencyScanEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const entry = entries.find((each) => each.generation === repo.generation);
      const others = entries.filter((each) => each !== entry);
      const changed = change(entry);
      if (changed === null && entry === undefined) return;
      if (
        changed !== null &&
        entry === undefined &&
        (others.length >= MAX_DEPENDENCY_SCANNED_REPOS ||
          others.filter((each) => each.owner === repo.owner).length >=
            MAX_DEPENDENCY_SCANNED_REPOS_PER_OWNER)
      )
        return;
      const next = changed === null ? others : [...others, changed];
      const value = JSON.stringify(next);
      if (
        changed !== null &&
        entry === undefined &&
        byteLength(value) > MAX_VALUE_BYTES - 1024
      )
        return;
      await this.#db.put(key, value, writeOptions(current));
    });
  }

  // ---- GitHub imports --------------------------------------------------------

  // Repositories with a running GitHub import (src/imports/github.ts). An
  // entry may outlive its import (a crash between the two writes); the
  // scheduled handler drops one whose import is not running.
  async listGithubImports(): Promise<GithubImportEntry[]> {
    return (
      parse<GithubImportEntry[]>(await this.#db.get(keys.githubImports()))
        ?.value ?? []
    );
  }

  // Adds a repository to the list (refused past MAX_GITHUB_IMPORTS) or
  // takes it off.
  async indexGithubImport(repo: RepoRef, running: boolean): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.githubImports();
      const current = parse<GithubImportEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const others = entries.filter(
        (entry) => entry.generation !== repo.generation,
      );
      if (!running) {
        if (others.length === entries.length) return;
        await this.#db.put(key, JSON.stringify(others), writeOptions(current));
        return;
      }
      if (others.length !== entries.length) return;
      if (others.length >= MAX_GITHUB_IMPORTS)
        throw new HttpError(
          "unprocessable",
          `${MAX_GITHUB_IMPORTS} GitHub imports are already running on this site; try again later`,
        );
      if (
        others.filter((entry) => entry.owner === repo.owner).length >=
        MAX_GITHUB_IMPORTS_PER_OWNER
      )
        throw new HttpError(
          "unprocessable",
          `${repo.owner} already has ${MAX_GITHUB_IMPORTS_PER_OWNER} GitHub imports running; try again once one finishes`,
        );
      const entry: GithubImportEntry = {
        owner: repo.owner,
        name: repo.name,
        generation: repo.generation,
        at: new Date().toISOString(),
      };
      await this.#db.put(
        key,
        JSON.stringify([...others, entry]),
        writeOptions(current),
      );
    });
  }

  // The number the repository's next issue or pull request gets.
  async nextNumber(repo: RepoRef): Promise<number> {
    return (
      parse<NumberCounter>(await this.#db.get(keys.repoNumbers(repo)))?.value
        .next ?? 1
    );
  }

  async getGithubImport(repo: RepoRef): Promise<GithubImportJob | null> {
    return (
      parse<GithubImportJob>(await this.#db.get(keys.repoGithubImport(repo)))
        ?.value ?? null
    );
  }

  // Records a new import and keeps its numbers: the repository's next
  // issue or pull request number moves past `job.highest`. Refused when
  // the repository already has issues or pull requests (their numbers
  // would collide) or an import is running. An update (`job.from`) is
  // refused unless an import of the same source was recorded before; it
  // only ever moves the next number forward.
  async startGithubImport(repo: RepoRef, job: GithubImportJob): Promise<void> {
    await withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const numbersKey = keys.repoNumbers(repo);
      const jobKey = keys.repoGithubImport(repo);
      const [rawMeta, rawNumbers, rawJob] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(numbersKey),
        this.#db.get(jobKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        (meta.value.state !== "active" && meta.value.state !== "importing") ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const numbers = parse<NumberCounter>(rawNumbers);
      const next = numbers?.value.next ?? 1;
      const existing = parse<GithubImportJob>(rawJob);
      if (existing?.value.state === "running")
        throw new HttpError("conflict", "a GitHub import is already running");
      if (job.from === undefined && next > 1)
        throw new HttpError(
          "conflict",
          "the repository already has issues or pull requests; import them into a new repository",
        );
      if (job.from !== undefined && existing?.value.source !== job.source)
        throw new HttpError(
          "conflict",
          "only an earlier import of the same GitHub repository can be updated",
        );
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: numbersKey, version: numbers?.version ?? null },
          { key: jobKey, version: existing?.version ?? null },
        ],
        [
          {
            key: numbersKey,
            value: JSON.stringify({
              next: Math.max(next, job.highest + 1),
            } satisfies NumberCounter),
          },
          { key: jobKey, value: JSON.stringify(job) },
        ],
      );
    });
  }

  // Changes the import named `id` (null when another, or none, is there).
  // `change` may return the job unchanged to write nothing.
  async updateGithubImport(
    repo: RepoRef,
    id: string,
    change: (current: GithubImportJob) => GithubImportJob,
  ): Promise<GithubImportJob | null> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoGithubImport(repo);
      const current = parse<GithubImportJob>(await this.#db.get(key));
      if (current === null || current.value.id !== id) return null;
      const next = change(current.value);
      if (next === current.value) return next;
      await this.#db.put(key, JSON.stringify(next), {
        ifMatch: current.version,
      });
      return next;
    });
  }

  // Writes an imported issue or pull request under its own number, which
  // startGithubImport kept: "added", "imported" when an earlier attempt
  // wrote the same GitHub record there, "taken" when something else
  // holds the number.
  async importRecord(
    repo: RepoRef,
    record:
      | { readonly kind: "issue"; readonly value: IssueRecord }
      | { readonly kind: "pull"; readonly value: PullRequestRecord },
  ): Promise<"added" | "imported" | "taken"> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const number = record.value.number;
      const issueKey = keys.repoIssue(repo, number);
      const pullKey = keys.repoPull(repo, number);
      const [rawMeta, rawIssue, rawPull] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(issueKey),
        this.#db.get(pullKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const existing =
        parse<IssueRecord>(rawIssue)?.value ??
        parse<PullRequestRecord>(rawPull)?.value;
      if (existing !== undefined)
        return existing.importedFrom !== undefined &&
          existing.importedFrom.url === record.value.importedFrom?.url &&
          (rawIssue !== null) === (record.kind === "issue")
          ? "imported"
          : "taken";
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: issueKey, version: null },
          { key: pullKey, version: null },
        ],
        [
          {
            key: record.kind === "issue" ? issueKey : pullKey,
            value: JSON.stringify(record.value),
          },
        ],
      );
      return "added";
    });
  }

  // An update's newer copy of an issue or pull request imported before:
  // what GitHub decides (title, text, state, labels, merge) is replaced,
  // and what ore keeps (comments, reactions, locks, milestone,
  // assignees) stays. "updated", "same" when nothing changed, "gone" when
  // the number holds something else now or an issue that was moved away
  // or is moving.
  async refreshImported(
    repo: RepoRef,
    record:
      | { readonly kind: "issue"; readonly value: IssueRecord }
      | { readonly kind: "pull"; readonly value: PullRequestRecord },
  ): Promise<"updated" | "same" | "gone"> {
    return withRetry(RETRIES, async () => {
      const number = record.value.number;
      const key =
        record.kind === "issue"
          ? keys.repoIssue(repo, number)
          : keys.repoPull(repo, number);
      const raw = parse<IssueRecord | PullRequestRecord>(
        await this.#db.get(key),
      );
      const current = raw?.value;
      const importedFrom = record.value.importedFrom;
      if (
        raw === null ||
        current === undefined ||
        importedFrom === undefined ||
        current.importedFrom?.url !== importedFrom.url
      )
        return "gone";
      let next: IssueRecord | PullRequestRecord;
      if (record.kind === "issue") {
        const issue = current as IssueRecord;
        if (
          issue.transferred !== undefined ||
          issue.transferring !== undefined ||
          issue.pendingTransfer !== undefined
        )
          return "gone";
        const {
          closedAt: _closedAt,
          closeReason: _closeReason,
          closedBy: _closedBy,
          closedByPull: _closedByPull,
          ...open
        } = issue;
        const fresh = record.value;
        next = {
          ...open,
          title: fresh.title,
          body: fresh.body,
          state: fresh.state,
          labels: fresh.labels,
          updatedAt: fresh.updatedAt,
          importedFrom,
          ...(fresh.state === "closed"
            ? {
                ...(fresh.closedAt !== undefined
                  ? { closedAt: fresh.closedAt }
                  : {}),
                ...(fresh.closeReason !== undefined
                  ? { closeReason: fresh.closeReason }
                  : {}),
              }
            : {}),
        } satisfies IssueRecord;
      } else {
        const pull = current as PullRequestRecord;
        const { closedAt: _closedAt, merge: _merge, ...rest } = pull;
        const fresh = record.value;
        next = {
          ...rest,
          title: fresh.title,
          body: fresh.body,
          state: fresh.state,
          updatedAt: fresh.updatedAt,
          importedFrom,
          ...(fresh.merge !== undefined ? { merge: fresh.merge } : {}),
          // A pull request still open on GitHub keeps the time ore closed
          // it at, as its first import did.
          ...(fresh.merge === undefined
            ? {
                closedAt:
                  importedFrom.state === "open" && pull.closedAt !== undefined
                    ? pull.closedAt
                    : (fresh.closedAt ?? pull.closedAt ?? fresh.updatedAt),
              }
            : {}),
        } satisfies PullRequestRecord;
      }
      if (JSON.stringify(next) === JSON.stringify(current)) return "same";
      await this.#db.put(key, JSON.stringify(next), { ifMatch: raw.version });
      return "updated";
    });
  }

  // Adds an imported comment to an issue, or as a conversation thread to
  // a pull request, under the id the import gave it. The issue's activity
  // time stays GitHub's. "exists" when an earlier attempt added it, "full"
  // past the comment or thread limit, "missing" when the number holds
  // neither, "refused" for a record ore made itself (not copied from
  // GitHub) and for an issue moved, or being moved, to another repository.
  async importComment(
    repo: RepoRef,
    number: number,
    comment:
      | { readonly kind: "issue"; readonly value: IssueCommentRecord }
      // A thread on the pull request as a whole, at its head commit.
      | { readonly kind: "pull"; readonly value: Omit<ThreadRecord, "commit"> },
  ): Promise<"added" | "exists" | "full" | "missing" | "refused"> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const live = (raw: Parameters<typeof parse>[0]) => {
        const meta = parse<RepoRecord>(raw);
        if (
          meta === null ||
          meta.value.state !== "active" ||
          meta.value.generation !== repo.generation
        )
          throw new HttpError("not_found", "repository not found");
        if (meta.value.archived !== undefined) throw archivedError();
        return meta;
      };
      if (comment.kind === "pull") {
        const pullKey = keys.repoPull(repo, number);
        const threadsKey = keys.pullThreads(repo, number);
        const [rawMeta, rawPull, rawThreads] = await Promise.all([
          this.#db.get(metaKey),
          this.#db.get(pullKey),
          this.#db.get(threadsKey),
        ]);
        const meta = live(rawMeta);
        const pull = parse<PullRequestRecord>(rawPull);
        if (pull === null) return "missing";
        // Comments from GitHub go only on records copied from GitHub: a
        // number ore gave its own pull request is not GitHub's.
        if (pull.value.importedFrom === undefined) return "refused";
        const index = parse<ThreadIndex>(rawThreads);
        const entries = index?.value ?? [];
        if (entries.some((entry) => entry.id === comment.value.id))
          return "exists";
        if (entries.length >= MAX_THREADS_PER_PULL) return "full";
        await this.#db.commit(
          [
            { key: metaKey, version: meta.version },
            { key: pullKey, version: pull.version },
            { key: threadsKey, version: index?.version ?? null },
          ],
          [
            {
              key: threadsKey,
              value: JSON.stringify([
                ...entries,
                { id: comment.value.id, resolved: comment.value.resolved },
              ] satisfies ThreadIndex),
            },
            {
              key: keys.pullThread(repo, number, comment.value.id),
              value: JSON.stringify({
                ...comment.value,
                commit: pull.value.trackedHead,
              } satisfies ThreadRecord),
            },
          ],
        );
        return "added";
      }
      const issueKey = keys.repoIssue(repo, number);
      const indexKey = keys.issueComments(repo, number);
      const [rawMeta, rawIssue, rawIndex] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(issueKey),
        this.#db.get(indexKey),
      ]);
      const meta = live(rawMeta);
      const issue = parse<IssueRecord>(rawIssue);
      if (issue === null) return "missing";
      if (issue.value.importedFrom === undefined) return "refused";
      const index = parse<string[]>(rawIndex);
      const ids = index?.value ?? [];
      if (ids.includes(comment.value.id)) return "exists";
      if (
        issue.value.transferred !== undefined ||
        issue.value.transferring !== undefined ||
        issue.value.pendingTransfer !== undefined
      )
        return "refused";
      if (ids.length >= MAX_COMMENTS_PER_ISSUE) return "full";
      const commentKey = keys.issueComment(repo, number, comment.value.id);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: issueKey, version: issue.version },
          { key: indexKey, version: index?.version ?? null },
          { key: commentKey, version: null },
        ],
        [
          {
            key: issueKey,
            value: JSON.stringify({
              ...issue.value,
              comments: ids.length + 1,
            } satisfies IssueRecord),
          },
          {
            key: indexKey,
            value: JSON.stringify([...ids, comment.value.id]),
          },
          { key: commentKey, value: JSON.stringify(comment.value) },
        ],
      );
      return "added";
    });
  }

  // ---- explore ---------------------------------------------------------------

  // Keeps the explore lists in step with a repository changing from
  // `before` (null when new) to `after`: a public, active repository is in
  // the recent list and in each of its topics' lists. Only a change of
  // what the lists hold (listed or not, name, topics) touches them; each
  // such change also puts back an entry an earlier failure left out.
  // Callers treat this as best effort; readers drop what no longer holds.
  async indexExplore(
    before: RepoRecord | null,
    after: RepoRecord,
    now = new Date(),
  ): Promise<void> {
    const was = exploreListed(before);
    const is = exploreListed(after);
    const oldTopics = was ? (before?.topics ?? []) : [];
    const newTopics = is ? (after.topics ?? []) : [];
    if (
      was === is &&
      before?.owner === after.owner &&
      before.name === after.name &&
      oldTopics.length === newTopics.length &&
      oldTopics.every((topic, i) => newTopics[i] === topic)
    )
      return;
    const work: Promise<unknown>[] = [];
    const gone = [{ generation: after.generation }];
    if (!is) {
      if (was) work.push(this.#exploreDrop(keys.exploreRecent(), gone));
    } else {
      // Newly listed: a fresh entry, so a reader's prune of the old one
      // (made while it was private) cannot take it out.
      const entry = exploreEntry(after, now);
      const mode = was ? "ensure" : "force";
      work.push(this.#exploreAdd(keys.exploreRecent(), entry, mode, now));
      for (const topic of newTopics)
        work.push(this.#exploreAdd(keys.topicRepos(topic), entry, mode, now));
    }
    for (const topic of oldTopics)
      if (!newTopics.includes(topic))
        work.push(this.#exploreDrop(keys.topicRepos(topic), gone));
    await Promise.all(work);
  }

  // Activity (a push): moves a listed repository to the front of the
  // recent list, at most once per EXPLORE_REFRESH_MS, and then puts back
  // any topic entry missing. This is also how repositories from before
  // the lists existed join them.
  async touchExplore(repo: RepoRecord, now = new Date()): Promise<void> {
    if (!exploreListed(repo)) return;
    const entry = exploreEntry(repo, now);
    const moved = await this.#exploreAdd(
      keys.exploreRecent(),
      entry,
      "refresh",
      now,
    );
    if (moved)
      await Promise.all(
        (repo.topics ?? []).map((topic) =>
          this.#exploreAdd(keys.topicRepos(topic), entry, "ensure", now),
        ),
      );
  }

  // The recent list, or a topic's.
  async listExplore(topic: string | null): Promise<ExploreEntry[]> {
    const key = topic === null ? keys.exploreRecent() : keys.topicRepos(topic);
    return parse<ExploreEntry[]>(await this.#db.get(key))?.value ?? [];
  }

  // Drops entries a reader found stale, each only if it is still the
  // entry the reader saw (a re-added one is newer).
  async pruneExplore(
    topic: string | null,
    seen: readonly ExploreEntry[],
  ): Promise<void> {
    if (seen.length === 0) return;
    await this.#exploreDrop(
      topic === null ? keys.exploreRecent() : keys.topicRepos(topic),
      seen,
    );
  }

  // Puts the entry first and answers whether it wrote. "force" always
  // does; "ensure" leaves an entry already there under the same name;
  // "refresh" also leaves one younger than EXPLORE_REFRESH_MS.
  async #exploreAdd(
    key: string,
    entry: ExploreEntry,
    mode: "force" | "ensure" | "refresh",
    now: Date,
  ): Promise<boolean> {
    return withRetry(RETRIES, async () => {
      const current = parse<ExploreEntry[]>(await this.#db.get(key));
      const entries = current?.value ?? [];
      const held = entries.find((e) => e.generation === entry.generation);
      if (
        mode !== "force" &&
        held !== undefined &&
        held.owner === entry.owner &&
        held.name === entry.name &&
        (mode === "ensure" ||
          now.getTime() - Date.parse(held.at) < EXPLORE_REFRESH_MS)
      )
        return false;
      const next = [
        entry,
        ...entries.filter((e) => e.generation !== entry.generation),
      ].slice(0, MAX_EXPLORE_ENTRIES);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return true;
    });
  }

  // Drops the entries of these generations (only those with the same
  // `at`, when one is given).
  async #exploreDrop(
    key: string,
    drop: readonly { readonly generation: string; readonly at?: string }[],
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const current = parse<ExploreEntry[]>(await this.#db.get(key));
      if (current === null) return;
      const next = current.value.filter(
        (e) =>
          !drop.some(
            (d) =>
              d.generation === e.generation &&
              (d.at === undefined || d.at === e.at),
          ),
      );
      if (next.length === current.value.length) return;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  async #indexStar(
    repo: RepoRef,
    login: string,
    starred: boolean,
    now: Date,
  ): Promise<void> {
    await this.#moveUserStars(login);
    await withRetry(RETRIES, async () => {
      // By generation: an entry made before a rename is the same star.
      const lookupKey = keys.userStarred(login, repo.generation);
      const lookup = await this.#db.get(lookupKey);
      if ((lookup !== null) === starred) return;
      const prefix = keys.userStarOrder(login);
      if (lookup === null) {
        const entry: StarEntry = {
          owner: repo.owner,
          name: repo.name,
          generation: repo.generation,
          at: now.toISOString(),
        };
        const order = forkOrder(entry.at, entry.generation);
        await this.#db.commit(
          [{ key: lookupKey, version: null }],
          [
            { key: lookupKey, value: order },
            { key: `${prefix}${order}`, value: JSON.stringify(entry) },
          ],
        );
      } else {
        await this.#db.commit(
          [{ key: lookupKey, version: lookup.version }],
          [
            { key: lookupKey, delete: true },
            { key: `${prefix}${lookup.value}`, delete: true },
          ],
        );
      }
    });
  }

  // Moves the list a user's stars used to share (capped at 250) to
  // per-star keys, once, guarded by the list's version as for stargazers.
  async #moveUserStars(login: string): Promise<void> {
    await withRetry(RETRIES, async () => {
      const legacyKey = keys.userStars(login);
      const legacy = parse<StarEntry[]>(await this.#db.get(legacyKey));
      if (legacy === null) return;
      const guard = { key: legacyKey, version: legacy.version };
      const byGeneration = new Map(
        legacy.value.map((entry) => [entry.generation, entry]),
      );
      const entries = [...byGeneration.values()];
      const perCommit = MAX_TXN_WRITES / 2;
      for (let start = 0; start < entries.length; start += perCommit) {
        const chunk = entries.slice(start, start + perCommit);
        const held = await Promise.all(
          chunk.map((entry) =>
            this.#db.get(keys.userStarred(login, entry.generation)),
          ),
        );
        const writes = chunk.flatMap((entry, index) => {
          if (held[index] !== null) return [];
          const order = forkOrder(entry.at, entry.generation);
          return [
            { key: keys.userStarred(login, entry.generation), value: order },
            {
              key: `${keys.userStarOrder(login)}${order}`,
              value: JSON.stringify(entry),
            },
          ];
        });
        if (writes.length > 0) await this.#db.commit([guard], writes);
      }
      await this.#db.commit([guard], [{ key: legacyKey, delete: true }]);
    });
  }

  // Drops exactly these entries from a user's index (a repository starred
  // again since has a new entry, which stays).
  async pruneUserStars(
    login: string,
    stale: readonly ListedStar[],
  ): Promise<void> {
    const prefix = keys.userStarOrder(login);
    for (const entry of stale) {
      await withRetry(RETRIES, async () => {
        const lookupKey = keys.userStarred(login, entry.generation);
        const lookup = await this.#db.get(lookupKey);
        const current = lookup !== null && lookup.value === entry.cursor;
        await this.#db.commit(
          [{ key: lookupKey, version: lookup?.version ?? null }],
          [
            { key: `${prefix}${entry.cursor}`, delete: true },
            ...(current ? [{ key: lookupKey, delete: true as const }] : []),
          ],
        );
      });
    }
  }

  // ---- watching and notifications -------------------------------------------

  // The logins watching a repository, oldest first.
  async getWatchers(repo: RepoRef): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.repoWatchers(repo)))?.value ?? []
    );
  }

  // Watches or stops watching a repository for a user.
  async setWatch(
    repo: RepoRef,
    login: string,
    watching: boolean,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.repoWatchers(repo);
      const current = parse<string[]>(await this.#db.get(key));
      const names = current?.value ?? [];
      if (names.includes(login) === watching) return;
      if (watching && names.length >= MAX_WATCHERS_PER_REPO)
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${MAX_WATCHERS_PER_REPO} watchers`,
        );
      const next = watching
        ? [...names, login]
        : names.filter((name) => name !== login);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // The logins taking part in one issue or pull request, oldest first.
  async getThreadSubscribers(
    repo: RepoRef,
    kind: NotificationKind,
    number: number,
  ): Promise<string[]> {
    return (
      parse<string[]>(
        await this.#db.get(keys.threadSubscribers(repo, kind, number)),
      )?.value ?? []
    );
  }

  // Adds a login to a thread's subscribers; past the cap, the earliest
  // (other than the newcomer) make room.
  async addThreadSubscriber(
    repo: RepoRef,
    kind: NotificationKind,
    number: number,
    login: string,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.threadSubscribers(repo, kind, number);
      const current = parse<string[]>(await this.#db.get(key));
      const names = current?.value ?? [];
      if (names.includes(login)) return;
      const next = [...names, login].slice(-MAX_THREAD_SUBSCRIBERS);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  async getNotifications(login: string): Promise<NotificationEntry[]> {
    return (
      parse<NotificationEntry[]>(
        await this.#db.get(keys.userNotifications(login)),
      )?.value ?? []
    );
  }

  // Changes a user's inbox under its version. The result keeps the newest
  // MAX_NOTIFICATIONS threads, and fewer while it is over the value cap.
  async updateNotifications(
    login: string,
    change: (current: readonly NotificationEntry[]) => NotificationEntry[],
  ): Promise<NotificationEntry[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.userNotifications(login);
      const current = parse<NotificationEntry[]>(await this.#db.get(key));
      const before = current?.value ?? [];
      let next = change(before).slice(-MAX_NOTIFICATIONS);
      let text = JSON.stringify(next);
      while (next.length > 0 && byteLength(text) > MAX_VALUE_BYTES) {
        next = next.slice(1);
        text = JSON.stringify(next);
      }
      if (text === JSON.stringify(before)) return next;
      await this.#db.put(key, text, writeOptions(current));
      return next;
    });
  }

  // ---- event streams -----------------------------------------------------------

  // Takes a lease on one of a user's event streams (src/api/eventstream.ts)
  // until `until` (Unix milliseconds), unless `max` unexpired leases are
  // already held: the lease's id, or null. A lease a dead Worker never
  // gave back ends on its own at `until`.
  async takeStreamLease(
    login: string,
    max: number,
    until: number,
    now: number = Date.now(),
  ): Promise<string | null> {
    return withRetry(RETRIES, async () => {
      const key = keys.userEventStreams(login);
      const current = parse<StreamLease[]>(await this.#db.get(key));
      const live = (current?.value ?? []).filter((lease) => lease.until > now);
      if (live.length >= max) return null;
      const id = crypto.randomUUID();
      await this.#db.put(
        key,
        JSON.stringify([...live, { id, until }]),
        writeOptions(current),
      );
      return id;
    });
  }

  // Gives a lease back when its stream ends.
  async dropStreamLease(
    login: string,
    id: string,
    now: number = Date.now(),
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.userEventStreams(login);
      const current = parse<StreamLease[]>(await this.#db.get(key));
      if (current === null) return;
      const next = current.value.filter(
        (lease) => lease.id !== id && lease.until > now,
      );
      if (next.length === current.value.length) return;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // ---- your work ---------------------------------------------------------------

  async getWork(login: string): Promise<WorkEntry[]> {
    return (
      parse<WorkEntry[]>(await this.#db.get(keys.userWork(login)))?.value ?? []
    );
  }

  // Changes a user's work list under its version. Past MAX_WORK_ITEMS, or
  // over the value cap, closed and merged entries go first, then the
  // oldest; an unchanged list writes nothing.
  async updateWork(
    login: string,
    change: (current: readonly WorkEntry[]) => WorkEntry[],
  ): Promise<WorkEntry[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.userWork(login);
      const current = parse<WorkEntry[]>(await this.#db.get(key));
      const before = current?.value ?? [];
      let next = change(before);
      const fits = (list: readonly WorkEntry[]) =>
        list.length <= MAX_WORK_ITEMS &&
        byteLength(JSON.stringify(list)) <= MAX_VALUE_BYTES;
      while (next.length > 0 && !fits(next)) {
        // The oldest closed entry, else the oldest of all.
        let drop = -1;
        for (let i = 0; i < next.length; i++) {
          const entry = next[i]!;
          if (entry.state === "open") continue;
          if (drop === -1 || entry.at < next[drop]!.at) drop = i;
        }
        if (drop === -1)
          for (let i = 0; i < next.length; i++)
            if (drop === -1 || next[i]!.at < next[drop]!.at) drop = i;
        next = next.filter((_, i) => i !== drop);
      }
      const text = JSON.stringify(next);
      if (text === JSON.stringify(before)) return next;
      await this.#db.put(key, text, writeOptions(current));
      return next;
    });
  }

  // ---- saved replies ---------------------------------------------------------

  async getSavedReplies(login: string): Promise<SavedReply[]> {
    return (
      parse<SavedReply[]>(await this.#db.get(keys.userReplies(login)))?.value ??
      []
    );
  }

  // Changes a user's saved replies under their version. `change` sees the
  // list on every attempt and may throw an HttpError to refuse; a list
  // that would not fit one value is refused. Answers the list kept.
  async updateSavedReplies(
    login: string,
    change: (current: readonly SavedReply[]) => SavedReply[],
  ): Promise<SavedReply[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.userReplies(login);
      const current = parse<SavedReply[]>(await this.#db.get(key));
      const before = current?.value ?? [];
      const next = change(before);
      const text = JSON.stringify(next);
      if (text === JSON.stringify(before)) return next;
      if (byteLength(text) > MAX_VALUE_BYTES)
        throw new HttpError(
          "conflict",
          "saved replies are full: delete or shorten one first",
        );
      if (next.length === 0 && current !== null)
        await this.#db.delete(key, { ifMatch: current.version });
      else await this.#db.put(key, text, writeOptions(current));
      return next;
    });
  }

  // ---- npm packages ----------------------------------------------------------

  async getNpmPackage(
    owner: string,
    name: string,
  ): Promise<NpmPackageRecord | null> {
    return (
      parse<NpmPackageRecord>(await this.#db.get(keys.npmPackage(owner, name)))
        ?.value ?? null
    );
  }

  // Changes a package's record: `change` sees it (null for a new one) on
  // every attempt, and answers the record to keep; it may throw an
  // HttpError to refuse.
  async updateNpmPackage(
    owner: string,
    name: string,
    change: (current: NpmPackageRecord | null) => NpmPackageRecord,
  ): Promise<NpmPackageRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.npmPackage(owner, name);
      const current = parse<NpmPackageRecord>(await this.#db.get(key));
      const next = change(current?.value ?? null);
      if (next === current?.value) return next;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  // A version's manifest, as published (its dist rewritten by ore).
  // Kept under the id of the publish that wrote it, so no later publish
  // of the same version can change a manifest a record points at.
  async getNpmManifest(
    owner: string,
    name: string,
    version: string,
    id: string,
  ): Promise<Record<string, unknown> | null> {
    return (
      parse<Record<string, unknown>>(
        await this.#db.get(keys.npmManifest(owner, name, version, id)),
      )?.value ?? null
    );
  }

  async putNpmManifest(
    owner: string,
    name: string,
    version: string,
    id: string,
    manifest: Record<string, unknown>,
  ): Promise<void> {
    await this.#db.put(
      keys.npmManifest(owner, name, version, id),
      JSON.stringify(manifest),
      { create: true },
    );
  }

  // The names of the packages linked to a repository.
  async listRepoPackages(repo: RepoRef): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.repoPackages(repo)))?.value ?? []
    );
  }

  // Links `name` to the repository. With `max`, refused (unprocessable)
  // when the list already holds that many other names, counted in the
  // same versioned write, so parallel first publishes cannot all fit;
  // `drop` names the caller found linked elsewhere since, which leave the
  // list and take no room.
  async addRepoPackage(
    repo: RepoRef,
    name: string,
    limit?: { readonly max: number; readonly drop: ReadonlySet<string> },
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.repoPackages(repo);
      const current = parse<string[]>(await this.#db.get(key));
      const list = (current?.value ?? []).filter(
        (entry) => entry === name || limit?.drop.has(entry) !== true,
      );
      if (list.includes(name) && list.length === current?.value.length) return;
      if (
        limit !== undefined &&
        !list.includes(name) &&
        list.length >= limit.max
      )
        throw new HttpError(
          "unprocessable",
          `a repository may have at most ${limit.max} packages`,
        );
      await this.#db.put(
        key,
        JSON.stringify([...new Set([...list, name])].sort()),
        writeOptions(current),
      );
    });
  }

  // ---- container images ------------------------------------------------------

  async listRepoImages(repo: RepoRef): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.repoImages(repo)))?.value ?? []
    );
  }

  async getImage(repo: RepoRef, image: string): Promise<OciImageRecord | null> {
    return (
      parse<OciImageRecord>(await this.#db.get(keys.repoImage(repo, image)))
        ?.value ?? null
    );
  }

  // Changes an image's record (null for a new one), listing a new image
  // first; `change` may throw an HttpError to refuse, or answer null to
  // drop the image.
  async updateImage(
    repo: RepoRef,
    image: string,
    change: (current: OciImageRecord | null) => OciImageRecord | null,
  ): Promise<OciImageRecord | null> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoImage(repo, image);
      const current = parse<OciImageRecord>(await this.#db.get(key));
      const next = change(current?.value ?? null);
      if (next === (current?.value ?? null)) return next;
      if (next === null) {
        await this.#db.delete(key, { ifMatch: current!.version });
        await this.#setRepoImage(repo, image, false);
        // A first push of the same image between the two writes keeps it
        // listed.
        if ((await this.#db.get(key)) !== null)
          await this.#setRepoImage(repo, image, true);
        return null;
      }
      if (current === null) await this.#setRepoImage(repo, image, true);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      // Listed even if a delete of the image unlisted it meanwhile.
      if (current === null) await this.#setRepoImage(repo, image, true);
      return next;
    });
  }

  async #setRepoImage(
    repo: RepoRef,
    image: string,
    listed: boolean,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.repoImages(repo);
      const current = parse<string[]>(await this.#db.get(key));
      const list = current?.value ?? [];
      if (list.includes(image) === listed) return;
      let kept = list;
      if (listed && list.length >= MAX_REPO_IMAGES) {
        // Names whose record is gone (a write that failed half way) free
        // their place.
        const records = await Promise.all(
          list.map((entry) => this.#db.get(keys.repoImage(repo, entry))),
        );
        kept = list.filter((_, index) => records[index] !== null);
        if (kept.length >= MAX_REPO_IMAGES)
          throw new HttpError(
            "conflict",
            `a repository may have at most ${MAX_REPO_IMAGES} images`,
          );
      }
      const next = listed
        ? [...kept, image].sort()
        : kept.filter((entry) => entry !== image);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  async getUpload(
    repo: RepoRef,
    id: string,
  ): Promise<Versioned<OciUploadRecord> | null> {
    return parse<OciUploadRecord>(await this.#db.get(keys.ociUpload(repo, id)));
  }

  // Writes an upload's state: a new one (version null) or over the version
  // read, so of two requests to one upload at once only one goes on. A
  // lost race is a 409. Answers the new version.
  async putUpload(
    repo: RepoRef,
    upload: OciUploadRecord,
    version: number | null,
  ): Promise<number> {
    try {
      return await this.#db.put(
        keys.ociUpload(repo, upload.id),
        JSON.stringify(upload),
        version === null ? { create: true } : { ifMatch: version },
      );
    } catch (error) {
      if (error instanceof StrataConflict)
        throw new HttpError("conflict", "the upload changed meanwhile");
      throw error;
    }
  }

  async deleteUpload(repo: RepoRef, id: string): Promise<void> {
    await this.#db.delete(keys.ociUpload(repo, id));
    await this.changeOpenUploads(repo, (list) =>
      list.filter((entry) => entry.id !== id),
    );
  }

  async getOpenUploads(repo: RepoRef): Promise<OciUploadEntry[]> {
    return (
      parse<OciUploadEntry[]>(await this.#db.get(keys.ociUploads(repo)))
        ?.value ?? []
    );
  }

  async changeOpenUploads(
    repo: RepoRef,
    change: (list: OciUploadEntry[]) => OciUploadEntry[],
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const key = keys.ociUploads(repo);
      const current = parse<OciUploadEntry[]>(await this.#db.get(key));
      const list = current?.value ?? [];
      const next = change(list);
      if (
        next.length === list.length &&
        next.every((entry, index) => entry.id === list[index]?.id)
      )
        return;
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  // ---- releases --------------------------------------------------------------

  // Summaries, newest first.
  async getReleases(repo: RepoRef): Promise<ReleaseSummary[]> {
    return (
      parse<ReleaseSummary[]>(await this.#db.get(keys.repoReleases(repo)))
        ?.value ?? []
    );
  }

  async getRelease(repo: RepoRef, id: string): Promise<ReleaseRecord | null> {
    return (
      parse<ReleaseRecord>(await this.#db.get(keys.repoRelease(repo, id)))
        ?.value ?? null
    );
  }

  // Creates, changes or deletes one release and its index entry in one
  // transaction. `change` sees the release (null for a new id) and the
  // index on every attempt, and answers the release to keep, or null to
  // delete it; it may throw an HttpError to refuse.
  async updateRelease(
    repo: RepoRef,
    id: string,
    change: (
      current: ReleaseRecord | null,
      index: readonly ReleaseSummary[],
    ) => ReleaseRecord | null,
  ): Promise<ReleaseRecord | null> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.repoReleases(repo);
      const recordKey = keys.repoRelease(repo, id);
      const [index, record] = await Promise.all([
        this.#db.get(indexKey).then((v) => parse<ReleaseSummary[]>(v)),
        this.#db.get(recordKey).then((v) => parse<ReleaseRecord>(v)),
      ]);
      const summaries = index?.value ?? [];
      const next = change(record?.value ?? null, summaries);
      const others = summaries.filter((entry) => entry.id !== id);
      const nextIndex =
        next === null
          ? others
          : [
              ...others,
              {
                id: next.id,
                tag: next.tag,
                name: next.name,
                draft: next.draft,
                prerelease: next.prerelease,
                author: next.author,
                createdAt: next.createdAt,
                publishedAt: next.publishedAt,
              } satisfies ReleaseSummary,
            ].sort((a, b) =>
              a.createdAt < b.createdAt
                ? 1
                : a.createdAt > b.createdAt
                  ? -1
                  : 0,
            );
      await this.#db.commit(
        [
          { key: indexKey, version: index?.version ?? null },
          { key: recordKey, version: record?.version ?? null },
        ],
        [
          { key: indexKey, value: JSON.stringify(nextIndex) },
          next === null
            ? { key: recordKey, delete: true }
            : { key: recordKey, value: JSON.stringify(next) },
        ],
      );
      return next;
    });
  }

  // ---- webhooks --------------------------------------------------------------

  async getHooks(repo: RepoRef): Promise<HookRecord[]> {
    return (
      parse<HookRecord[]>(await this.#db.get(keys.repoHooks(repo)))?.value ?? []
    );
  }

  // Changes a repository's hooks under their version; `change` may throw
  // an HttpError to refuse and sees the current list on every retry.
  async updateHooks(
    repo: RepoRef,
    change: (current: readonly HookRecord[]) => HookRecord[],
  ): Promise<HookRecord[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoHooks(repo);
      const current = parse<HookRecord[]>(await this.#db.get(key));
      const next = change(current?.value ?? []);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  async getHookDeliveries(repo: RepoRef, id: string): Promise<HookDelivery[]> {
    return (
      parse<HookDelivery[]>(await this.#db.get(keys.hookDeliveries(repo, id)))
        ?.value ?? []
    );
  }

  // Adds deliveries to a hook's log, newest first, keeping the latest.
  async recordHookDeliveries(
    repo: RepoRef,
    id: string,
    deliveries: readonly HookDelivery[],
  ): Promise<void> {
    if (deliveries.length === 0) return;
    await withRetry(RETRIES, async () => {
      // A hook deleted meanwhile keeps no log (its delete removed it).
      if (!(await this.getHooks(repo)).some((hook) => hook.id === id)) return;
      const key = keys.hookDeliveries(repo, id);
      const current = parse<HookDelivery[]>(await this.#db.get(key));
      const next = [...deliveries, ...(current?.value ?? [])]
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .slice(0, MAX_HOOK_DELIVERIES);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
    });
  }

  async deleteHookDeliveries(repo: RepoRef, id: string): Promise<void> {
    await this.#db.delete(keys.hookDeliveries(repo, id));
  }

  // ---- discussions -----------------------------------------------------------

  // Opens a discussion, numbered after the last one, unless the
  // repository was archived or replaced since the caller looked.
  async createDiscussion(
    repo: RepoRef,
    draft: Omit<DiscussionRecord, "number">,
  ): Promise<DiscussionRecord> {
    return withRetry(RETRIES, async () => {
      const metaKey = keys.repoHomeMeta(repo);
      const numbersKey = keys.discussionNumbers(repo);
      const [rawMeta, rawNumbers] = await Promise.all([
        this.#db.get(metaKey),
        this.#db.get(numbersKey),
      ]);
      const meta = parse<RepoRecord>(rawMeta);
      if (
        meta === null ||
        meta.value.state !== "active" ||
        meta.value.generation !== repo.generation
      )
        throw new HttpError("not_found", "repository not found");
      if (meta.value.archived !== undefined) throw archivedError();
      const numbers = parse<NumberCounter>(rawNumbers);
      const number = numbers?.value.next ?? 1;
      const record: DiscussionRecord = { number, ...draft };
      const key = keys.discussion(repo, number);
      await this.#db.commit(
        [
          { key: metaKey, version: meta.version },
          { key: numbersKey, version: numbers?.version ?? null },
          { key, version: null },
        ],
        [
          {
            key: numbersKey,
            value: JSON.stringify({ next: number + 1 } satisfies NumberCounter),
          },
          { key, value: JSON.stringify(record) },
        ],
      );
      return record;
    });
  }

  async getDiscussion(
    repo: RepoRef,
    number: number,
  ): Promise<DiscussionRecord | null> {
    return (
      parse<DiscussionRecord>(await this.#db.get(keys.discussion(repo, number)))
        ?.value ?? null
    );
  }

  // Changes a discussion under its version; `change` sees the current
  // record on every retry, may throw to refuse, and returns it unchanged
  // to write nothing.
  async updateDiscussion(
    repo: RepoRef,
    number: number,
    change: (current: DiscussionRecord) => DiscussionRecord,
    { touch = true }: { readonly touch?: boolean } = {},
  ): Promise<DiscussionRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.discussion(repo, number);
      const current = parse<DiscussionRecord>(await this.#db.get(key));
      if (current === null)
        throw new HttpError("not_found", "discussion not found");
      const changed = change(current.value);
      if (changed === current.value) return changed;
      const next: DiscussionRecord = {
        ...changed,
        number,
        updatedAt: touch ? new Date().toISOString() : current.value.updatedAt,
      };
      await this.#db.put(key, JSON.stringify(next), {
        ifMatch: current.version,
      });
      return next;
    });
  }

  // Discussions numbered below `before` (all when null), newest first,
  // that `keep` accepts, until `limit` are found or `scan` numbers were
  // read; `next` is the following page's cursor, null at the end.
  async listDiscussions(
    repo: RepoRef,
    keep: (discussion: DiscussionRecord) => boolean,
    before: number | null,
    limit: number,
    scan = 200,
  ): Promise<{ discussions: DiscussionRecord[]; next: number | null }> {
    const counter = parse<NumberCounter>(
      await this.#db.get(keys.discussionNumbers(repo)),
    );
    let number = Math.min(before ?? Infinity, counter?.value.next ?? 1) - 1;
    const discussions: DiscussionRecord[] = [];
    const floor = Math.max(0, number - scan);
    while (number > floor && discussions.length < limit) {
      const chunk: number[] = [];
      for (let n = number; n > floor && chunk.length < 25; n--) chunk.push(n);
      const records = await Promise.all(
        chunk.map((entry) => this.getDiscussion(repo, entry)),
      );
      for (const [index, record] of records.entries()) {
        number = (chunk[index] as number) - 1;
        if (record !== null && keep(record)) {
          discussions.push(record);
          if (discussions.length >= limit) break;
        }
      }
    }
    return { discussions, next: number > 0 ? number + 1 : null };
  }

  async getDiscussionCommentIndex(
    repo: RepoRef,
    number: number,
  ): Promise<DiscussionCommentEntry[]> {
    return (
      parse<DiscussionCommentEntry[]>(
        await this.#db.get(keys.discussionComments(repo, number)),
      )?.value ?? []
    );
  }

  async getDiscussionComments(
    repo: RepoRef,
    number: number,
    ids: readonly string[],
  ): Promise<DiscussionCommentRecord[]> {
    const comments: DiscussionCommentRecord[] = [];
    for (let at = 0; at < ids.length; at += 32) {
      const records = await Promise.all(
        ids
          .slice(at, at + 32)
          .map((id) => this.#db.get(keys.discussionComment(repo, number, id))),
      );
      for (const raw of records) {
        const record = parse<DiscussionCommentRecord>(raw)?.value;
        if (record !== undefined) comments.push(record);
      }
    }
    return comments;
  }

  async getDiscussionComment(
    repo: RepoRef,
    number: number,
    id: string,
  ): Promise<DiscussionCommentRecord | null> {
    return (
      parse<DiscussionCommentRecord>(
        await this.#db.get(keys.discussionComment(repo, number, id)),
      )?.value ?? null
    );
  }

  // Adds a comment or reply: its record, its id in the index and the
  // discussion's count, in one transaction. A reply's parent is read in
  // it too, so it is a live top-level comment of this discussion.
  async addDiscussionComment(
    repo: RepoRef,
    number: number,
    comment: DiscussionCommentRecord,
    check: (discussion: DiscussionRecord) => void,
  ): Promise<{
    discussion: DiscussionRecord;
    // The index with the new comment last.
    entries: DiscussionCommentEntry[];
  }> {
    return withRetry(RETRIES, async () => {
      const key = keys.discussion(repo, number);
      const indexKey = keys.discussionComments(repo, number);
      const parentKey =
        comment.replyTo === undefined
          ? null
          : keys.discussionComment(repo, number, comment.replyTo);
      const [rawDiscussion, rawIndex, rawParent] = await Promise.all([
        this.#db.get(key),
        this.#db.get(indexKey),
        parentKey === null ? Promise.resolve(null) : this.#db.get(parentKey),
      ]);
      const discussion = parse<DiscussionRecord>(rawDiscussion);
      if (discussion === null)
        throw new HttpError("not_found", "discussion not found");
      check(discussion.value);
      const parent = parse<DiscussionCommentRecord>(rawParent);
      if (
        parentKey !== null &&
        (parent === null ||
          parent.value.replyTo !== undefined ||
          parent.value.deleted !== undefined)
      )
        throw new HttpError(
          "unprocessable",
          "a reply answers a top-level comment of this discussion that is not deleted",
        );
      const index = parse<DiscussionCommentEntry[]>(rawIndex);
      const entries = index?.value ?? [];
      if (entries.length >= MAX_DISCUSSION_COMMENTS)
        throw new HttpError(
          "unprocessable",
          `a discussion holds at most ${MAX_DISCUSSION_COMMENTS} comments; start a new one`,
        );
      if (
        comment.replyTo !== undefined &&
        entries.filter((each) => each.replyTo === comment.replyTo).length >=
          MAX_DISCUSSION_REPLIES
      )
        throw new HttpError(
          "unprocessable",
          `a comment takes at most ${MAX_DISCUSSION_REPLIES} replies; add a new comment`,
        );
      const next: DiscussionRecord = {
        ...discussion.value,
        comments: entries.length + 1,
        updatedAt: comment.createdAt,
      };
      const entry: DiscussionCommentEntry =
        comment.replyTo === undefined
          ? { id: comment.id }
          : { id: comment.id, replyTo: comment.replyTo };
      const commentKey = keys.discussionComment(repo, number, comment.id);
      await this.#db.commit(
        [
          { key, version: discussion.version },
          { key: indexKey, version: index?.version ?? null },
          { key: commentKey, version: null },
          ...(parentKey === null || parent === null
            ? []
            : [{ key: parentKey, version: parent.version }]),
        ],
        [
          { key, value: JSON.stringify(next) },
          { key: indexKey, value: JSON.stringify([...entries, entry]) },
          { key: commentKey, value: JSON.stringify(comment) },
        ],
      );
      return { discussion: next, entries: [...entries, entry] };
    });
  }

  // Changes a comment under its version, with its discussion read in the
  // same transaction for `check` (a lock, or the answer it may be).
  async updateDiscussionComment(
    repo: RepoRef,
    number: number,
    id: string,
    change: (
      current: DiscussionCommentRecord,
      discussion: DiscussionRecord,
    ) => DiscussionCommentRecord,
  ): Promise<DiscussionCommentRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.discussion(repo, number);
      const commentKey = keys.discussionComment(repo, number, id);
      const [rawDiscussion, rawComment] = await Promise.all([
        this.#db.get(key),
        this.#db.get(commentKey),
      ]);
      const discussion = parse<DiscussionRecord>(rawDiscussion);
      const current = parse<DiscussionCommentRecord>(rawComment);
      if (discussion === null || current === null)
        throw new HttpError("not_found", "comment not found");
      const next = change(current.value, discussion.value);
      if (next === current.value) return next;
      await this.#db.commit(
        [
          { key, version: discussion.version },
          { key: commentKey, version: current.version },
        ],
        [{ key: commentKey, value: JSON.stringify(next) }],
      );
      return next;
    });
  }

  // Marks a top-level, live comment as the answer (or, with id null,
  // unmarks it), the comment read in the same transaction.
  async setDiscussionAnswer(
    repo: RepoRef,
    number: number,
    id: string | null,
    by: string,
    check: (discussion: DiscussionRecord) => void,
  ): Promise<DiscussionRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.discussion(repo, number);
      const commentKey =
        id === null ? null : keys.discussionComment(repo, number, id);
      const [rawDiscussion, rawComment] = await Promise.all([
        this.#db.get(key),
        commentKey === null ? Promise.resolve(null) : this.#db.get(commentKey),
      ]);
      const discussion = parse<DiscussionRecord>(rawDiscussion);
      if (discussion === null)
        throw new HttpError("not_found", "discussion not found");
      check(discussion.value);
      const comment = parse<DiscussionCommentRecord>(rawComment);
      if (commentKey !== null) {
        if (comment === null)
          throw new HttpError("not_found", "comment not found");
        if (
          comment.value.replyTo !== undefined ||
          comment.value.deleted !== undefined
        )
          throw new HttpError(
            "unprocessable",
            "only a top-level comment that is not deleted can be the answer",
          );
      }
      if ((discussion.value.answer?.id ?? null) === id) return discussion.value;
      const { answer: _, ...rest } = discussion.value;
      const next: DiscussionRecord =
        id === null
          ? rest
          : { ...rest, answer: { id, by, at: new Date().toISOString() } };
      await this.#db.commit(
        [
          { key, version: discussion.version },
          ...(commentKey === null || comment === null
            ? []
            : [{ key: commentKey, version: comment.version }]),
        ],
        [{ key, value: JSON.stringify(next) }],
      );
      return next;
    });
  }

  async getDiscussionUpvoters(
    repo: RepoRef,
    number: number,
  ): Promise<string[]> {
    return (
      parse<string[]>(await this.#db.get(keys.discussionUpvotes(repo, number)))
        ?.value ?? []
    );
  }

  // Adds or removes `login`'s upvote: the list and the discussion's
  // count, in one transaction.
  async setDiscussionUpvote(
    repo: RepoRef,
    number: number,
    login: string,
    on: boolean,
    check: (discussion: DiscussionRecord) => void,
  ): Promise<DiscussionRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.discussion(repo, number);
      const listKey = keys.discussionUpvotes(repo, number);
      const [rawDiscussion, rawList] = await Promise.all([
        this.#db.get(key),
        this.#db.get(listKey),
      ]);
      const discussion = parse<DiscussionRecord>(rawDiscussion);
      if (discussion === null)
        throw new HttpError("not_found", "discussion not found");
      check(discussion.value);
      const list = parse<string[]>(rawList);
      const logins = list?.value ?? [];
      const has = logins.includes(login);
      if (has === on && discussion.value.upvotes === logins.length)
        return discussion.value;
      const next = on
        ? has
          ? logins
          : [...logins, login]
        : logins.filter((each) => each !== login);
      if (next.length > MAX_DISCUSSION_UPVOTES)
        throw new HttpError(
          "unprocessable",
          `a discussion takes at most ${MAX_DISCUSSION_UPVOTES} upvotes`,
        );
      const record: DiscussionRecord = {
        ...discussion.value,
        upvotes: next.length,
      };
      await this.#db.commit(
        [
          { key, version: discussion.version },
          { key: listKey, version: list?.version ?? null },
        ],
        [
          { key, value: JSON.stringify(record) },
          { key: listKey, value: JSON.stringify(next) },
        ],
      );
      return record;
    });
  }

  // ---- wiki ------------------------------------------------------------------

  async getWikiIndex(repo: RepoRef): Promise<WikiEntry[]> {
    return (
      parse<WikiEntry[]>(await this.#db.get(keys.repoWiki(repo)))?.value ?? []
    );
  }

  // A page, or its tombstone when deleted (`deleted`), or null if it never
  // existed.
  async getWikiPage(
    repo: RepoRef,
    slug: string,
  ): Promise<WikiPageRecord | null> {
    return (
      parse<WikiPageRecord>(await this.#db.get(keys.wikiPage(repo, slug)))
        ?.value ?? null
    );
  }

  async getWikiRevision(
    repo: RepoRef,
    slug: string,
    version: number,
  ): Promise<WikiRevision | null> {
    return (
      parse<WikiRevision>(
        await this.#db.get(keys.wikiRevision(repo, slug, version)),
      )?.value ?? null
    );
  }

  // Saves a page as one change: its record, the revision of the new
  // version and its line in the index, committed together under the
  // versions read, and the revision now WIKI_REVISIONS old deleted.
  // `edit` sees the page as it is on every attempt (null if it never
  // existed, a tombstone if deleted) and returns the new title and text,
  // or throws an HttpError to refuse (a stale version, a page that
  // exists when making one). `null` from it deletes the page instead.
  async writeWikiPage(
    repo: RepoRef,
    slug: string,
    by: string,
    message: string,
    edit: (current: WikiPageRecord | null) => WikiRevision | null,
  ): Promise<WikiPageRecord> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.repoWiki(repo);
      const pageKey = keys.wikiPage(repo, slug);
      const [index, page] = await Promise.all([
        this.#db.get(indexKey).then((raw) => parse<WikiEntry[]>(raw)),
        this.#db.get(pageKey).then((raw) => parse<WikiPageRecord>(raw)),
      ]);
      const current = page?.value ?? null;
      const next = edit(current);
      const entries = (index?.value ?? []).filter(
        (entry) => entry.slug !== slug,
      );
      const version = (current?.version ?? 0) + 1;
      const at = new Date().toISOString();
      const change: WikiChange = {
        version,
        title: next?.title ?? current?.title ?? slug,
        at,
        by,
        message,
        ...(next === null ? { deleted: true as const } : {}),
      };
      const history = [...(current?.history ?? []), change].slice(
        -WIKI_REVISIONS,
      );
      let record: WikiPageRecord = {
        slug,
        title: change.title,
        body: next?.body ?? "",
        version,
        updatedAt: at,
        updatedBy: by,
        history,
        ...(next === null ? { deleted: true as const } : {}),
      };
      // The history is a summary: its oldest entries go first if titles
      // and notes in wide scripts would take the record past its cap.
      while (
        record.history.length > 1 &&
        byteLength(JSON.stringify(record)) > MAX_VALUE_BYTES
      )
        record = { ...record, history: record.history.slice(1) };
      if (next !== null) {
        if (entries.length >= MAX_WIKI_PAGES)
          throw new HttpError(
            "unprocessable",
            `a wiki holds at most ${MAX_WIKI_PAGES} pages`,
          );
        entries.push({
          slug,
          title: record.title,
          version,
          updatedAt: at,
          updatedBy: by,
        });
        entries.sort((a, b) =>
          a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
        );
        if (byteLength(JSON.stringify(entries)) > MAX_VALUE_BYTES)
          throw new HttpError(
            "unprocessable",
            "the wiki's list of pages holds as much as it can",
          );
      }
      const writes: CommitWrite[] = [
        { key: indexKey, value: JSON.stringify(entries) },
        { key: pageKey, value: JSON.stringify(record) },
      ];
      if (next !== null)
        writes.push({
          key: keys.wikiRevision(repo, slug, version),
          value: JSON.stringify(next),
        });
      if (version > WIKI_REVISIONS)
        writes.push({
          key: keys.wikiRevision(repo, slug, version - WIKI_REVISIONS),
          delete: true,
        });
      await this.#db.commit(
        [
          { key: indexKey, version: index?.version ?? null },
          { key: pageKey, version: page?.version ?? null },
        ],
        writes,
      );
      return record;
    });
  }

  // ---- gists -----------------------------------------------------------------
  //
  // A list entry's description and file name are cut to GIST_ENTRY_TEXT_BYTES
  // each as stored (JSON-encoded), so MAX_GISTS_PER_USER entries of any
  // script always fit one value.

  // A user's gists, newest saved first: public and secret.
  async getGists(login: string): Promise<GistEntry[]> {
    return (
      parse<GistEntry[]>(await this.#db.get(keys.userGists(login)))?.value ?? []
    );
  }

  async getGist(login: string, id: string): Promise<GistRecord | null> {
    return (
      parse<GistRecord>(await this.#db.get(keys.gist(login, id)))?.value ?? null
    );
  }

  async getGistRevision(
    login: string,
    id: string,
    version: number,
  ): Promise<GistRevision | null> {
    return (
      parse<GistRevision>(
        await this.#db.get(keys.gistRevision(login, id, version)),
      )?.value ?? null
    );
  }

  // Saves a gist as one change: its record, the files of the new version
  // and its line in the owner's list, committed together under the
  // versions read (a gist and its owner's list share a hash tag), and the
  // revision now GIST_REVISIONS old deleted. `edit` sees the gist as it
  // is on every attempt (null if there is none) and returns its new
  // description, visibility and files, or throws an HttpError to refuse;
  // `null` from it deletes the gist and every revision it keeps. Answers
  // the gist saved, or null once deleted.
  async writeGist(
    login: string,
    id: string,
    edit: (
      current: GistRecord | null,
    ) => (GistRevision & { readonly public: boolean }) | null,
  ): Promise<GistRecord | null> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.userGists(login);
      const gistKey = keys.gist(login, id);
      const [index, stored] = await Promise.all([
        this.#db.get(indexKey).then((raw) => parse<GistEntry[]>(raw)),
        this.#db.get(gistKey).then((raw) => parse<GistRecord>(raw)),
      ]);
      const current = stored?.value ?? null;
      const next = edit(current);
      const others = (index?.value ?? []).filter((entry) => entry.id !== id);
      const reads = [
        { key: indexKey, version: index?.version ?? null },
        { key: gistKey, version: stored?.version ?? null },
      ];
      if (next === null) {
        if (current === null) return null;
        const writes: CommitWrite[] = [
          { key: indexKey, value: JSON.stringify(others) },
          { key: gistKey, delete: true },
        ];
        for (
          let version = Math.max(1, current.version - GIST_REVISIONS + 1);
          version <= current.version;
          version++
        )
          writes.push({
            key: keys.gistRevision(login, id, version),
            delete: true,
          });
        await this.#db.commit(reads, writes);
        return null;
      }
      if (current === null && others.length >= MAX_GISTS_PER_USER)
        throw new HttpError(
          "unprocessable",
          `a user keeps at most ${MAX_GISTS_PER_USER} gists`,
        );
      const version = (current?.version ?? 0) + 1;
      const at = new Date().toISOString();
      const before = new Map(
        (current?.files ?? []).map((file) => [file.name, file.content]),
      );
      const names = new Set(next.files.map((file) => file.name));
      const change: GistChange = {
        version,
        at,
        added: next.files.filter((file) => !before.has(file.name)).length,
        changed: next.files.filter(
          (file) =>
            before.has(file.name) && before.get(file.name) !== file.content,
        ).length,
        removed: [...before.keys()].filter((name) => !names.has(name)).length,
      };
      let record: GistRecord = {
        id,
        owner: login,
        description: next.description,
        public: next.public,
        files: next.files,
        version,
        createdAt: current?.createdAt ?? at,
        updatedAt: at,
        history: [...(current?.history ?? []), change].slice(-GIST_REVISIONS),
      };
      while (
        record.history.length > 1 &&
        byteLength(JSON.stringify(record)) > MAX_VALUE_BYTES
      )
        record = { ...record, history: record.history.slice(1) };
      if (byteLength(JSON.stringify(record)) > MAX_VALUE_BYTES)
        throw new HttpError("unprocessable", "the gist is too large");
      const entries: GistEntry[] = [
        {
          id,
          description: clipJson(next.description, GIST_ENTRY_TEXT_BYTES),
          public: next.public,
          file: clipJson(next.files[0]?.name ?? "", GIST_ENTRY_TEXT_BYTES),
          files: next.files.length,
          createdAt: record.createdAt,
          updatedAt: at,
        },
        ...others,
      ];
      if (byteLength(JSON.stringify(entries)) > MAX_VALUE_BYTES)
        throw new HttpError(
          "unprocessable",
          "your list of gists holds as much as it can: delete one first",
        );
      const revision: GistRevision = {
        description: next.description,
        files: next.files,
      };
      const writes: CommitWrite[] = [
        { key: indexKey, value: JSON.stringify(entries) },
        { key: gistKey, value: JSON.stringify(record) },
        {
          key: keys.gistRevision(login, id, version),
          value: JSON.stringify(revision),
        },
      ];
      if (version > GIST_REVISIONS)
        writes.push({
          key: keys.gistRevision(login, id, version - GIST_REVISIONS),
          delete: true,
        });
      await this.#db.commit(reads, writes);
      return record;
    });
  }

  // ---- milestones ------------------------------------------------------------

  async getMilestones(repo: RepoRef): Promise<MilestoneRecord[]> {
    return (
      parse<MilestoneRecord[]>(await this.#db.get(keys.repoMilestones(repo)))
        ?.value ?? []
    );
  }

  // Changes the milestone set under its version; `change` may throw an
  // HttpError to refuse and sees the current set on every retry.
  async updateMilestones(
    repo: RepoRef,
    change: (current: readonly MilestoneRecord[]) => MilestoneRecord[],
  ): Promise<MilestoneRecord[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoMilestones(repo);
      const current = parse<MilestoneRecord[]>(await this.#db.get(key));
      const next = change(current?.value ?? []);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  // ---- commit signatures -----------------------------------------------------

  async getCommitSignatures(
    repo: RepoRef,
    shas: readonly string[],
  ): Promise<Map<string, CommitSignatureRecord>> {
    const found = await Promise.all(
      shas.map(async (sha) => {
        const record = parse<CommitSignatureRecord>(
          await this.#db.get(keys.commitSignature(repo, sha)),
        );
        return [sha, record?.value ?? null] as const;
      }),
    );
    const map = new Map<string, CommitSignatureRecord>();
    for (const [sha, record] of found)
      if (record !== null) map.set(sha, record);
    return map;
  }

  async putCommitSignature(
    repo: RepoRef,
    sha: string,
    record: CommitSignatureRecord,
  ): Promise<void> {
    await this.#db.put(keys.commitSignature(repo, sha), JSON.stringify(record));
  }

  // ---- projects --------------------------------------------------------------

  async getProjects(repo: RepoRef): Promise<ProjectSummary[]> {
    return (
      parse<ProjectSummary[]>(await this.#db.get(keys.repoProjects(repo)))
        ?.value ?? []
    );
  }

  // Changes the index of projects under its version; `change` may throw
  // an HttpError to refuse and sees the current index on every retry.
  async updateProjects(
    repo: RepoRef,
    change: (current: readonly ProjectSummary[]) => ProjectSummary[],
  ): Promise<ProjectSummary[]> {
    return withRetry(RETRIES, async () => {
      const key = keys.repoProjects(repo);
      const current = parse<ProjectSummary[]>(await this.#db.get(key));
      const next = change(current?.value ?? []);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  async getProjectBoard(
    repo: RepoRef,
    id: string,
  ): Promise<ProjectBoard | null> {
    return (
      parse<ProjectBoard>(await this.#db.get(keys.project(repo, id)))?.value ??
      null
    );
  }

  // Changes a board under its version. `change` sees the board as it is
  // (null for none yet) on every retry and may throw an HttpError.
  async updateProjectBoard(
    repo: RepoRef,
    id: string,
    change: (current: ProjectBoard | null) => ProjectBoard,
  ): Promise<ProjectBoard> {
    return withRetry(RETRIES, async () => {
      const key = keys.project(repo, id);
      const current = parse<ProjectBoard>(await this.#db.get(key));
      const next = change(current?.value ?? null);
      await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      return next;
    });
  }

  async deleteProjectBoard(repo: RepoRef, id: string): Promise<void> {
    await this.#db.delete(keys.project(repo, id));
  }

  async getMilestoneIssues(
    repo: RepoRef,
    id: string,
  ): Promise<MilestoneIssue[]> {
    return (
      parse<MilestoneIssue[]>(
        await this.#db.get(keys.milestoneIssues(repo, id)),
      )?.value ?? []
    );
  }

  async deleteMilestoneIssues(repo: RepoRef, id: string): Promise<void> {
    await this.#db.delete(keys.milestoneIssues(repo, id));
  }

  // Brings milestone indexes in line with an issue as it is now, after a
  // write that may have changed its milestone or state. `previous` names
  // the milestone the write saw before it. Each index is read, then the
  // issue, then the index written only if unchanged: a write to the issue
  // and its own sync that land in between change the index, so this one
  // retries and reads the issue again. Every index named thus ends right:
  // the issue is in its milestone's index with its state, and in no other.
  // A milestone deleted since is skipped, so its index is not made again.
  // The issue limit is checked before the issue write (resolveMilestone),
  // so two writes racing may take a milestone one or two over it.
  async syncMilestoneIssue(
    repo: RepoRef,
    number: number,
    previous: string | undefined,
  ): Promise<void> {
    const [first, milestones] = await Promise.all([
      this.getIssue(repo, number),
      this.getMilestones(repo),
    ]);
    const live = new Set(milestones.map((each) => each.id));
    const touched = new Set(
      [previous, first?.milestone].filter(
        (id): id is string => id !== undefined && live.has(id),
      ),
    );
    for (const id of touched) {
      await withRetry(RETRIES, async () => {
        const key = keys.milestoneIssues(repo, id);
        const current = parse<MilestoneIssue[]>(await this.#db.get(key));
        const issue = await this.getIssue(repo, number);
        const entries = current?.value ?? [];
        const others = entries.filter((entry) => entry.n !== number);
        const next =
          issue !== null && issue.milestone === id
            ? [...others, { n: number, closed: issue.state === "closed" }]
            : others;
        const same =
          next.length === entries.length &&
          next.every((entry) =>
            entries.some((e) => e.n === entry.n && e.closed === entry.closed),
          );
        if (same) return;
        await this.#db.put(key, JSON.stringify(next), writeOptions(current));
      });
    }
  }

  // ---- checks --------------------------------------------------------------

  async listChecks(
    repo: RepoRef,
    sha: string,
  ): Promise<readonly CheckSummary[]> {
    return (
      parse<CheckSummary[]>(await this.#db.get(keys.commitChecks(repo, sha)))
        ?.value ?? []
    );
  }

  async getCheck(
    repo: RepoRef,
    sha: string,
    id: string,
  ): Promise<CheckRecord | null> {
    return (
      parse<CheckRecord>(await this.#db.get(keys.commitCheck(repo, sha, id)))
        ?.value ?? null
    );
  }

  // Creates or updates a check and its line in the commit's index, in one
  // transaction. `change` gets the current record (or null) and returns
  // the new one; it may throw to refuse. Returns the record and whether
  // it is new.
  async putCheck(
    repo: RepoRef,
    sha: string,
    id: string,
    change: (current: CheckRecord | null) => CheckRecord,
    // A check a branch rule requires: it may use REQUIRED_CHECK_ROOM.
    required = false,
  ): Promise<{ check: CheckRecord; previous: CheckRecord | null }> {
    return withRetry(RETRIES, async () => {
      const indexKey = keys.commitChecks(repo, sha);
      const recordKey = keys.commitCheck(repo, sha, id);
      const [rawIndex, rawRecord] = await Promise.all([
        this.#db.get(indexKey),
        this.#db.get(recordKey),
      ]);
      const index = parse<CheckSummary[]>(rawIndex);
      const current = parse<CheckRecord>(rawRecord);
      const entries = index?.value ?? [];
      if (
        current === null &&
        entries.length >=
          MAX_CHECKS_PER_COMMIT + (required ? REQUIRED_CHECK_ROOM : 0)
      )
        throw new HttpError(
          "unprocessable",
          `a commit holds at most ${MAX_CHECKS_PER_COMMIT} checks`,
        );
      const check = { ...change(current?.value ?? null), id, sha };
      const summary: CheckSummary = {
        id,
        status: check.status,
        ...(check.conclusion !== undefined
          ? { conclusion: check.conclusion }
          : {}),
        updatedAt: check.updatedAt,
      };
      const next = entries.some((entry) => entry.id === id)
        ? entries.map((entry) => (entry.id === id ? summary : entry))
        : [...entries, summary];
      await this.#db.commit(
        [
          { key: indexKey, version: index?.version ?? null },
          { key: recordKey, version: current?.version ?? null },
        ],
        [
          { key: indexKey, value: JSON.stringify(next) },
          { key: recordKey, value: JSON.stringify(check) },
        ],
      );
      return { check, previous: current?.value ?? null };
    });
  }

  // ---- reviews and threads --------------------------------------------------

  async getReviewIndex(repo: RepoRef, number: number): Promise<ReviewIndex> {
    return (
      parse<ReviewIndex>(await this.#db.get(keys.pullReviews(repo, number)))
        ?.value ?? []
    );
  }

  async getReview(
    repo: RepoRef,
    number: number,
    id: string,
  ): Promise<ReviewRecord | null> {
    return (
      parse<ReviewRecord>(await this.#db.get(keys.pullReview(repo, number, id)))
        ?.value ?? null
    );
  }

  async getThreadIndex(repo: RepoRef, number: number): Promise<ThreadIndex> {
    return (
      parse<ThreadIndex>(await this.#db.get(keys.pullThreads(repo, number)))
        ?.value ?? []
    );
  }

  async getThread(
    repo: RepoRef,
    number: number,
    id: string,
  ): Promise<ThreadRecord | null> {
    return (
      parse<ThreadRecord>(await this.#db.get(keys.pullThread(repo, number, id)))
        ?.value ?? null
    );
  }

  async getComments(
    repo: RepoRef,
    number: number,
    thread: string,
    ids: readonly string[],
  ): Promise<CommentRecord[]> {
    const comments: CommentRecord[] = [];
    for (let at = 0; at < ids.length; at += 16) {
      const records = await Promise.all(
        ids
          .slice(at, at + 16)
          .map((id) =>
            this.#db.get(keys.pullComment(repo, number, thread, id)),
          ),
      );
      for (const raw of records) {
        const record = parse<CommentRecord>(raw)?.value;
        if (record !== undefined) comments.push(record);
      }
    }
    return comments;
  }

  // Writes a review and the threads its findings open in one transaction
  // with both indexes, under the pull request's version so a review of a
  // pull request that was merged or closed meanwhile is refused by
  // `check`.
  async createReview(
    repo: RepoRef,
    number: number,
    review: ReviewRecord,
    threads: readonly ThreadRecord[],
    check: (pull: PullRequestRecord) => void,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const pullKey = keys.repoPull(repo, number);
      const reviewsKey = keys.pullReviews(repo, number);
      const threadsKey = keys.pullThreads(repo, number);
      const [rawPull, rawReviews, rawThreads] = await Promise.all([
        this.#db.get(pullKey),
        this.#db.get(reviewsKey),
        this.#db.get(threadsKey),
      ]);
      const pull = parse<PullRequestRecord>(rawPull);
      if (pull === null)
        throw new HttpError("not_found", "pull request not found");
      check(pull.value);
      const reviews = parse<ReviewIndex>(rawReviews);
      const index = parse<ThreadIndex>(rawThreads);
      if ((reviews?.value.length ?? 0) >= MAX_REVIEWS_PER_PULL)
        throw new HttpError(
          "unprocessable",
          `a pull request holds at most ${MAX_REVIEWS_PER_PULL} reviews`,
        );
      if ((index?.value.length ?? 0) + threads.length > MAX_THREADS_PER_PULL)
        throw new HttpError(
          "unprocessable",
          `a pull request holds at most ${MAX_THREADS_PER_PULL} threads`,
        );
      const summary: ReviewSummary = {
        id: review.id,
        author: review.author,
        authorKind: review.authorKind,
        verdict: review.verdict,
        commit: review.commit,
        at: review.at,
      };
      await this.#db.commit(
        [
          { key: pullKey, version: pull.version },
          { key: reviewsKey, version: reviews?.version ?? null },
          { key: threadsKey, version: index?.version ?? null },
        ],
        [
          {
            key: reviewsKey,
            value: JSON.stringify([...(reviews?.value ?? []), summary]),
          },
          {
            key: threadsKey,
            value: JSON.stringify([
              ...(index?.value ?? []),
              ...threads.map((thread) => ({
                id: thread.id,
                resolved: thread.resolved,
              })),
            ] satisfies ThreadIndex),
          },
          {
            key: keys.pullReview(repo, number, review.id),
            value: JSON.stringify(review),
          },
          ...threads.map((thread) => ({
            key: keys.pullThread(repo, number, thread.id),
            value: JSON.stringify(thread),
          })),
        ],
      );
    });
  }

  async dismissReview(
    repo: RepoRef,
    number: number,
    id: string,
    dismissal: NonNullable<ReviewRecord["dismissal"]>,
  ): Promise<ReviewRecord> {
    return withRetry(RETRIES, async () => {
      const reviewKey = keys.pullReview(repo, number, id);
      const reviewsKey = keys.pullReviews(repo, number);
      const [rawReview, rawReviews] = await Promise.all([
        this.#db.get(reviewKey),
        this.#db.get(reviewsKey),
      ]);
      const review = parse<ReviewRecord>(rawReview);
      const reviews = parse<ReviewIndex>(rawReviews);
      if (review === null || reviews === null)
        throw new HttpError("not_found", "review not found");
      if (review.value.dismissed === true)
        throw new HttpError("conflict", "the review is already dismissed");
      const next: ReviewRecord = {
        ...review.value,
        dismissed: true,
        dismissal,
      };
      await this.#db.commit(
        [
          { key: reviewKey, version: review.version },
          { key: reviewsKey, version: reviews.version },
        ],
        [
          { key: reviewKey, value: JSON.stringify(next) },
          {
            key: reviewsKey,
            value: JSON.stringify(
              reviews.value.map((entry) =>
                entry.id === id ? { ...entry, dismissed: true } : entry,
              ),
            ),
          },
        ],
      );
      return next;
    });
  }

  // A thread opened on its own (not by a review).
  async createThread(
    repo: RepoRef,
    number: number,
    thread: ThreadRecord,
    check: (pull: PullRequestRecord) => void,
  ): Promise<void> {
    await withRetry(RETRIES, async () => {
      const pullKey = keys.repoPull(repo, number);
      const threadsKey = keys.pullThreads(repo, number);
      const [rawPull, rawThreads] = await Promise.all([
        this.#db.get(pullKey),
        this.#db.get(threadsKey),
      ]);
      const pull = parse<PullRequestRecord>(rawPull);
      if (pull === null)
        throw new HttpError("not_found", "pull request not found");
      check(pull.value);
      const index = parse<ThreadIndex>(rawThreads);
      if ((index?.value.length ?? 0) >= MAX_THREADS_PER_PULL)
        throw new HttpError(
          "unprocessable",
          `a pull request holds at most ${MAX_THREADS_PER_PULL} threads`,
        );
      await this.#db.commit(
        [
          { key: pullKey, version: pull.version },
          { key: threadsKey, version: index?.version ?? null },
        ],
        [
          {
            key: threadsKey,
            value: JSON.stringify([
              ...(index?.value ?? []),
              { id: thread.id, resolved: thread.resolved },
            ] satisfies ThreadIndex),
          },
          {
            key: keys.pullThread(repo, number, thread.id),
            value: JSON.stringify(thread),
          },
        ],
      );
    });
  }

  // Changes a thread (resolve, reopen, edit its opening comment) and keeps
  // the index's resolved flag in step. `change` may throw to refuse.
  async updateThread(
    repo: RepoRef,
    number: number,
    id: string,
    change: (current: ThreadRecord) => ThreadRecord,
    // Refuses the pull request as it is in the transaction (a lock).
    check?: (pull: PullRequestRecord) => void,
  ): Promise<ThreadRecord> {
    return withRetry(RETRIES, async () => {
      const threadKey = keys.pullThread(repo, number, id);
      const threadsKey = keys.pullThreads(repo, number);
      const pullKey = keys.repoPull(repo, number);
      const [rawThread, rawThreads, rawPull] = await Promise.all([
        this.#db.get(threadKey),
        this.#db.get(threadsKey),
        check === undefined ? null : this.#db.get(pullKey),
      ]);
      const thread = parse<ThreadRecord>(rawThread);
      const index = parse<ThreadIndex>(rawThreads);
      if (thread === null || index === null)
        throw new HttpError("not_found", "thread not found");
      const pull =
        check === undefined ? null : parse<PullRequestRecord>(rawPull);
      if (check !== undefined) {
        if (pull === null) throw new HttpError("not_found", "thread not found");
        check(pull.value);
      }
      const next: ThreadRecord = { ...change(thread.value), id };
      const writes = [{ key: threadKey, value: JSON.stringify(next) }];
      const reads = [{ key: threadKey, version: thread.version }];
      if (pull !== null) reads.push({ key: pullKey, version: pull.version });
      if (next.resolved !== thread.value.resolved) {
        reads.push({ key: threadsKey, version: index.version });
        writes.push({
          key: threadsKey,
          value: JSON.stringify(
            index.value.map((entry) =>
              entry.id === id ? { ...entry, resolved: next.resolved } : entry,
            ),
          ),
        });
      }
      await this.#db.commit(reads, writes);
      return next;
    });
  }

  // Adds a reply: its record and its id on the thread, in one transaction.
  async addComment(
    repo: RepoRef,
    number: number,
    threadId: string,
    comment: CommentRecord,
    // Refuses the pull request as it is in the transaction (a lock).
    check: (pull: PullRequestRecord) => void = () => {},
  ): Promise<ThreadRecord> {
    return withRetry(RETRIES, async () => {
      const threadKey = keys.pullThread(repo, number, threadId);
      const pullKey = keys.repoPull(repo, number);
      const [rawThread, rawPull] = await Promise.all([
        this.#db.get(threadKey),
        this.#db.get(pullKey),
      ]);
      const thread = parse<ThreadRecord>(rawThread);
      const pull = parse<PullRequestRecord>(rawPull);
      if (thread === null || pull === null)
        throw new HttpError("not_found", "thread not found");
      check(pull.value);
      if (thread.value.replies.length >= MAX_REPLIES_PER_THREAD)
        throw new HttpError(
          "unprocessable",
          `a thread holds at most ${MAX_REPLIES_PER_THREAD} replies; open a new one`,
        );
      const next: ThreadRecord = {
        ...thread.value,
        replies: [...thread.value.replies, comment.id],
      };
      await this.#db.commit(
        [
          { key: threadKey, version: thread.version },
          { key: pullKey, version: pull.version },
        ],
        [
          { key: threadKey, value: JSON.stringify(next) },
          {
            key: keys.pullComment(repo, number, threadId, comment.id),
            value: JSON.stringify(comment),
          },
        ],
      );
      return next;
    });
  }

  async updateComment(
    repo: RepoRef,
    number: number,
    threadId: string,
    id: string,
    change: (current: CommentRecord) => CommentRecord,
    // Refuses the pull request as it is in the transaction (a lock).
    check?: (pull: PullRequestRecord) => void,
  ): Promise<CommentRecord> {
    return withRetry(RETRIES, async () => {
      const key = keys.pullComment(repo, number, threadId, id);
      const pullKey = keys.repoPull(repo, number);
      const [raw, rawPull] = await Promise.all([
        this.#db.get(key),
        check === undefined ? null : this.#db.get(pullKey),
      ]);
      const current = parse<CommentRecord>(raw);
      if (current === null)
        throw new HttpError("not_found", "comment not found");
      const pull =
        check === undefined ? null : parse<PullRequestRecord>(rawPull);
      if (check !== undefined) {
        if (pull === null)
          throw new HttpError("not_found", "comment not found");
        check(pull.value);
      }
      const next: CommentRecord = { ...change(current.value), id };
      if (pull === null)
        await this.#db.put(key, JSON.stringify(next), {
          ifMatch: current.version,
        });
      else
        await this.#db.commit(
          [
            { key: pullKey, version: pull.version },
            { key, version: current.version },
          ],
          [{ key, value: JSON.stringify(next) }],
        );
      return next;
    });
  }

  async listPushes(repo: RepoRef): Promise<PushRecord[]> {
    return (
      parse<PushRecord[]>(await this.#db.get(keys.repoPushes(repo)))?.value ??
      []
    );
  }
}

function refuseDuplicate(
  open: readonly OpenPull[],
  base: string,
  head: string,
  except: number | null,
  headRepo?: string,
): void {
  const duplicate = open.find(
    (entry) =>
      entry.base === base &&
      entry.head === head &&
      entry.headRepo === headRepo &&
      entry.number !== except,
  );
  if (duplicate !== undefined)
    throw new HttpError(
      "conflict",
      `pull request #${duplicate.number} already proposes ${head} into ${base}`,
    );
}

// The most entries a user's runs in ore-ci keep, whatever the races.
const MAX_CI_POOL_ENTRIES = 4 * MAX_ACTIVE_CI_RUNS_PER_OWNER + 4;

type CiAdmission =
  | { readonly kind: "slot" }
  | { readonly kind: "queued"; readonly id: string }
  | { readonly kind: "full" }
  | { readonly kind: "agent_full" };

interface PoolChange<T> {
  readonly pool: CiPool;
  readonly writes?: readonly CommitWrite[];
  readonly result: T;
}

// A user's pool as stored: a list from before the queue (one owner's
// CiActiveEntry[]) reads as its runs in ore-ci.
function poolOf(raw: Versioned<string> | null): CiPool {
  const value = parse<CiPool | CiActiveEntry[]>(raw)?.value;
  if (value === undefined) return { active: [], queued: [] };
  if (Array.isArray(value)) return { active: value, queued: [] };
  return value;
}

// The pool as it stands at `now`: without the runs in `done`, those past
// CI_ACTIVE_TTL_MS and the slots past CI_START_CLAIM_MS. A claim past it
// is lifted, so that the queued run is started again, and so is a queued
// run's wait for its record (its Worker stopped before readying it).
function livePool(pool: CiPool, now: number, done: Set<string>): CiPool {
  return {
    active: pool.active.filter(
      (entry) =>
        !done.has(entry.id) &&
        entry.at >
          now -
            (entry.id.startsWith(CI_SLOT_PREFIX)
              ? CI_START_CLAIM_MS
              : CI_ACTIVE_TTL_MS),
    ),
    queued: pool.queued.map((entry) => {
      let live = entry;
      if (
        live.claimed !== undefined &&
        live.claimed <= now - CI_START_CLAIM_MS
      ) {
        const { claimed: _claimed, ...rest } = live;
        live = rest;
      }
      if (live.pending === true && live.at <= now - CI_START_CLAIM_MS) {
        const { pending: _pending, ...rest } = live;
        live = rest;
      }
      return live;
    }),
  };
}

// The places a live pool holds: its runs in ore-ci, the slots of starts
// under way, and the queued runs a drain is starting.
// The runs of `agent`'s in a pool: in ore-ci, being started, or waiting.
export function agentHeld(pool: CiPool, agent: string): number {
  return (
    pool.active.filter((entry) => entry.agent === agent).length +
    pool.queued.filter((entry) => entry.agent === agent).length
  );
}

export function heldPlaces(pool: CiPool): number {
  return (
    pool.active.length +
    pool.queued.filter((entry) => entry.claimed !== undefined).length
  );
}

function trimRuns(records: readonly CiRunRecord[]): CiRunRecord[] {
  const kept = records.slice(0, MAX_CI_RUN_RECORDS);
  while (
    kept.length > 1 &&
    byteLength(JSON.stringify(kept)) > MAX_CI_RUN_HISTORY_BYTES
  )
    kept.pop();
  return kept;
}

// Newest first, at most MAX_PUSH_RECORDS entries and MAX_PUSH_HISTORY_BYTES
// of JSON, dropping the oldest first.
function trimHistory(records: readonly PushRecord[]): PushRecord[] {
  const kept = records.slice(0, MAX_PUSH_RECORDS);
  while (
    kept.length > 1 &&
    byteLength(JSON.stringify(kept)) > MAX_PUSH_HISTORY_BYTES
  )
    kept.pop();
  return kept;
}

// Refuses writes to an issue moved or being moved away, and to a copy
// not yet complete (which is hidden).
function refuseTransferred(issue: IssueRecord): void {
  if (issue.pendingTransfer !== undefined)
    throw new HttpError("not_found", "issue not found");
  const blocked = transferBlock(issue);
  if (blocked !== null) throw new HttpError("conflict", blocked);
}

// The claim of a repository's deploy key.
function deployClaim(repo: RepoRef, id: string): SshKeyClaim {
  return {
    login: "",
    id,
    repo: { home: repoHome(repo), generation: repo.generation },
  };
}

// The list a claim's key is in: its user's keys or its repository's
// deploy keys.
function claimList(claim: SshKeyClaim): string {
  if (claim.repo === undefined) return keys.userSshKeys(claim.login);
  const [owner = "", name = ""] = claim.repo.home.split("/");
  return keys.repoDeployKeys({
    owner,
    name,
    home: claim.repo.home,
    generation: claim.repo.generation,
  });
}

function sameClaim(a: SshKeyClaim, b: SshKeyClaim): boolean {
  return (
    a.login === b.login &&
    a.id === b.id &&
    a.repo?.home === b.repo?.home &&
    a.repo?.generation === b.repo?.generation
  );
}
