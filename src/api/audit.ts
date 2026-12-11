// An organisation's audit log: who changed what in it, and when. The
// handlers that change an organisation (its members and teams) or one of
// its repositories (created, imported, forked into it, deleted, renamed,
// transferred in or out, made public or private, archived, and who has
// access to it) add an entry once the change is made. Its admins read it,
// newest first, filtered by who did it or what was done.
//
// An entry is written after the change it records, so a change is never
// refused because its entry could not be written: that failure is logged
// as audit.write_failed (the request log has the change too).

import {
  isValidLogin,
  type AuditAction,
  type AuditEntry,
} from "../catalog/model";
import { HttpError } from "../errors";
import { json } from "../http";
import {
  orgRoleOf,
  param,
  requirePrincipal,
  type ApiContext,
  type ApiHandler,
} from "./handlers";

// Entries a page shows, and how many a page reads looking for ones that
// match its filters.
export const AUDIT_PAGE = 50;
const AUDIT_SCAN = 500;

const ACTIONS: readonly AuditAction[] = [
  "org.created",
  "member.added",
  "member.joined",
  "member.role_changed",
  "member.removed",
  "org.two_factor_required",
  "org.two_factor_optional",
  "team.created",
  "team.updated",
  "team.deleted",
  "team.member_added",
  "team.member_removed",
  "repo.created",
  "repo.imported",
  "repo.github_import_started",
  "repo.forked",
  "repo.deleted",
  "repo.renamed",
  "repo.transferred_in",
  "repo.transferred_out",
  "repo.visibility_changed",
  "repo.archived",
  "repo.unarchived",
  "repo.collaborator_set",
  "repo.collaborator_removed",
  "repo.team_set",
  "repo.team_removed",
  "repo.secret_allowed",
  "repo.secret_revoked",
  "repo.secret_scanning_disabled",
  "repo.secret_scanning_enabled",
  "repo.dependency_alert_dismissed",
  "repo.dependency_alert_reopened",
  "repo.deploy_key_added",
  "repo.deploy_key_removed",
  "repo.site_set",
  "repo.site_removed",
  "repo.environment_set",
  "repo.environment_removed",
  "repo.deployment_approved",
  "repo.deployment_rejected",
];
const GROUPS = ["org", "member", "team", "repo"];

// Entries written in this isolate: an entry's id starts with a count that
// falls with each one, so of two entries in the same millisecond the later
// sorts first (keys are newest first).
let written = 0;

// Records a change in an organisation's log.
export async function recordAudit(
  context: ApiContext,
  org: string,
  actor: string,
  action: AuditAction,
  subject: string,
  detail?: string,
): Promise<void> {
  const entry: AuditEntry = {
    id: `${String(999_999 - (written++ % 1_000_000)).padStart(6, "0")}${crypto
      .randomUUID()
      .replaceAll("-", "")
      .slice(0, 10)}`,
    at: new Date().toISOString(),
    actor,
    action,
    subject,
    ...(detail !== undefined && detail !== "" ? { detail } : {}),
  };
  try {
    await context.catalog.appendAudit(org, entry);
  } catch (error) {
    context.logger.error("audit.write_failed", {
      org,
      action,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// Records a change to a repository, in its owner's log when the owner is
// an organisation (a user's repositories have none).
export async function recordRepoAudit(
  context: ApiContext,
  owner: string,
  actor: string,
  action: AuditAction,
  subject: string,
  detail?: string,
): Promise<void> {
  let kind: string | undefined;
  try {
    kind = (await context.catalog.getOwner(owner))?.kind;
  } catch (error) {
    context.logger.error("audit.write_failed", {
      org: owner,
      action,
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (kind === "org")
    await recordAudit(context, owner, actor, action, subject, detail);
}

// GET /api/orgs/:org/audit?before=&actor=&action=: a page of the log,
// newest first, for the organisation's admins (and site admins). `action`
// is one action or a group of them (org, member, team, repo); `next` is
// the cursor for the page after, null at the end.
export const listAudit: ApiHandler = async (context) => {
  const org = param(context, "org");
  if ((await context.catalog.getOrg(org)) === null)
    throw new HttpError("not_found", "organisation not found");
  const principal = await requirePrincipal(context);
  if (!principal.user.siteAdmin) {
    const role = await orgRoleOf(context, org, principal);
    // As its members list, someone outside it is told nothing; a member
    // learns that the log is its admins'.
    if (role === null)
      throw new HttpError("not_found", "organisation not found");
    if (role !== "admin")
      throw new HttpError("forbidden", "organisation admin required");
  }
  const search = context.url.searchParams;
  const before = search.get("before") ?? "";
  if (before !== "" && !/^\d{13}:[0-9a-f]{16}$/.test(before))
    throw new HttpError("unprocessable", "before is not a cursor");
  const asked = (search.get("actor") ?? "").trim().toLowerCase();
  if (asked !== "" && !isValidLogin(asked))
    throw new HttpError("unprocessable", "actor must be a login");
  // Entries name the account by its login; the name asked may be one it
  // was renamed to.
  const actor =
    asked === ""
      ? ""
      : ((await context.catalog.findUser(asked))?.login ?? asked);
  const action = (search.get("action") ?? "").trim();
  if (
    action !== "" &&
    !GROUPS.includes(action) &&
    !(ACTIONS as readonly string[]).includes(action)
  )
    throw new HttpError("unprocessable", "action is not one ore records");
  const matches = (entry: AuditEntry) =>
    (actor === "" || entry.actor === actor) &&
    (action === "" ||
      entry.action === action ||
      entry.action.startsWith(`${action}.`));
  const entries: AuditEntry[] = [];
  let cursor = before === "" ? null : before;
  let next: string | null = null;
  let scanned = 0;
  // Reads until a page is full, the log ends, or AUDIT_SCAN entries were
  // read; `next` then resumes after the last entry read, if any follow.
  for (;;) {
    const page = await context.catalog.listAudit(
      org,
      cursor,
      Math.min(AUDIT_PAGE, AUDIT_SCAN - scanned),
    );
    // Every key read counts, an unreadable one too, so the scan always
    // moves on.
    scanned += Math.max(page.entries.length, page.last === null ? 0 : 1);
    let read = 0;
    for (const { cursor: at, ...entry } of page.entries) {
      read++;
      cursor = at;
      if (!matches(entry)) continue;
      entries.push(entry);
      if (entries.length === AUDIT_PAGE) break;
    }
    // A page read to its end resumes after its last key, whatever it held.
    if (read === page.entries.length && page.last !== null) cursor = page.last;
    const more = read < page.entries.length || page.next !== null;
    if (
      !more ||
      entries.length === AUDIT_PAGE ||
      scanned >= AUDIT_SCAN ||
      page.last === null
    ) {
      next = more ? cursor : null;
      break;
    }
  }
  return json({ entries, next });
};
