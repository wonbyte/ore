// Issue transfers: a writer of two repositories of the same owner moves
// an issue from one to the other. The copy gets the next number there,
// with the issue's text, state, reactions and comments (their authors and
// times kept), the labels whose names the new repository also has, the
// assignees who can read it, and its timeline; the milestone stays
// behind. The original keeps its number as a pointer to the copy and
// takes no more writes.
//
// The two repositories' records cannot change in one transaction, so a
// transfer goes in steps:
//   1. The original is frozen (`transferring`): every write to it is
//      refused from then on, and one that read it before fails on its
//      version, so the comments read next are final.
//   2. The copy is made under the new repository's next number, hidden
//      (`pendingTransfer`), and the comments are written into it.
//   3. The original records where it went (`transferred`).
//   4. The copy is shown.
// A transfer stopped after 3 is completed by the next read of the copy;
// one stopped before leaves a hidden copy nobody sees, and the freeze
// ends after TRANSFER_FREEZE_MS, so the issue can be transferred again.

import {
  transferBlock,
  type IssueRecord,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { knownProvenance, withProvenance } from "./agents";
import { emitIssue, readObject } from "./issues";

// The most comments an issue may have to be transferred.
export const MAX_TRANSFER_COMMENTS = 250;

function issueNumber(context: ApiContext): number {
  const raw = param(context, "number");
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError("not_found", "issue not found");
  return Number(raw);
}

// POST /api/repos/:owner/:name/issues/:number/transfer, `{ name, owner? }`:
// answers 201 with the copy's `{ owner, name, number }`.
export const transferIssue: ApiHandler = async (context) => {
  const { repo: source, principal } = await loadRepo(context, "write");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to transfer an issue");
  if (principal.pat.scope === "read")
    throw new HttpError("forbidden", "a read-only token transfers nothing");
  const number = issueNumber(context);
  const body = await readObject(context.request);
  const name = body["name"];
  const owner = body["owner"] ?? source.owner;
  if (typeof name !== "string" || typeof owner !== "string")
    throw new HttpError(
      "unprocessable",
      "name (and optionally owner) must name the repository to move it to",
    );
  if (owner.toLowerCase() !== source.owner)
    throw new HttpError(
      "unprocessable",
      "issues move only between repositories of the same owner",
    );
  // Write access to the other repository too; it must not be archived.
  const { repo: target, role: targetRole } = await loadRepo(
    { ...context, params: { ...context.params, owner, name } },
    "write",
  );
  if (!roleAtLeast(targetRole, "write"))
    throw new HttpError("forbidden", "write access required");
  if (target.generation === source.generation)
    throw new HttpError("unprocessable", "the issue is already there");
  if (source.visibility === "private" && target.visibility === "public")
    throw new HttpError(
      "unprocessable",
      "an issue of a private repository cannot move to a public one",
    );
  const issue = await context.catalog.getIssue(source, number);
  if (issue === null || issue.pendingTransfer !== undefined)
    throw new HttpError("not_found", "issue not found");
  const blocked = transferBlock(issue);
  if (blocked !== null) throw new HttpError("conflict", blocked);
  // Each comment is a read and a share of a write: a request has only so
  // many calls to spend.
  if (issue.comments > MAX_TRANSFER_COMMENTS)
    throw new HttpError(
      "unprocessable",
      `an issue with more than ${MAX_TRANSFER_COMMENTS} comments cannot be transferred`,
    );

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const by = principal.user.login;
  // 1. Freeze the original (a freeze left by a stopped transfer has
  // expired, or transferBlock would refuse).
  const frozen = await context.catalog.updateIssue(
    source,
    number,
    (current) => {
      if (current.pendingTransfer !== undefined)
        throw new HttpError("not_found", "issue not found");
      const stillBlocked = transferBlock(current);
      if (stillBlocked !== null) throw new HttpError("conflict", stillBlocked);
      return { ...current, transferring: { id, at: now, by } };
    },
    { touch: false, transfer: id },
  );
  let copy: IssueRecord;
  let moved: IssueRecord;
  try {
    const ids = await context.catalog.getIssueCommentIds(source, number);
    const [comments, sourceLabels, targetLabels] = await Promise.all([
      context.catalog.getIssueComments(source, number, ids),
      context.catalog.getLabels(source),
      context.catalog.getLabels(target),
    ]);
    // Labels go by name; assignees who cannot read the new repository
    // are left off.
    const names = new Map(
      sourceLabels.map((label) => [label.id, label.name.toLowerCase()]),
    );
    const byName = new Map(
      targetLabels.map((label) => [label.name.toLowerCase(), label.id]),
    );
    const labels = [
      ...new Set(
        frozen.labels.flatMap((labelId) => {
          const found = byName.get(names.get(labelId) ?? "");
          return found === undefined ? [] : [found];
        }),
      ),
    ];
    const assignees = (
      await Promise.all(
        frozen.assignees.map(async (login) => {
          const user = await context.catalog.getUser(login);
          const role =
            user === null
              ? "none"
              : await context.catalog.resolveRole(target, user);
          return roleAtLeast(role, "read") ? [login] : [];
        }),
      )
    ).flat();
    const {
      number: _number,
      milestone: _milestone,
      closedByPull: _pull,
      transferring: _transferring,
      transferredFrom: _from,
      ...kept
    } = frozen;
    // 2. The copy, hidden, with its comments.
    const created = await context.catalog.createIssue(target, {
      ...kept,
      labels,
      assignees,
      comments: 0,
      updatedAt: now,
      pendingTransfer: id,
      transferredFrom: {
        owner: source.owner,
        name: source.name,
        generation: source.generation,
        number,
        at: now,
        by,
      },
    });
    copy = await context.catalog.copyIssueComments(
      target,
      created.number,
      id,
      comments,
    );
    // 3. The original records where it went, leaving its milestone and
    // pin in the same transaction.
    const place = {
      owner: target.owner,
      name: target.name,
      generation: target.generation,
      number: created.number,
      at: now,
      by,
    };
    try {
      moved = await context.catalog.recordTransfer(source, number, id, place);
    } catch (error) {
      // An answer lost after the write committed: the move stands.
      const after = await context.catalog.getIssue(source, number);
      if (
        after?.transferred?.generation !== target.generation ||
        after.transferred.number !== created.number
      )
        throw error;
      moved = after;
    }
  } catch (error) {
    // The original takes writes again; a copy made stays hidden.
    await context.catalog
      .updateIssue(
        source,
        number,
        (current) => {
          if (current.transferring?.id !== id) return current;
          const { transferring: _undone, ...rest } = current;
          return rest;
        },
        { touch: false, transfer: id },
      )
      .catch((unfreeze: unknown) =>
        context.logger.error("issue.transfer_unfreeze_failed", {
          owner: source.owner,
          repo: source.name,
          number,
          message:
            unfreeze instanceof Error ? unfreeze.message : String(unfreeze),
        }),
      );
    throw error;
  }
  // 4. Show the copy; if this fails, its next read does it.
  try {
    copy = await context.catalog.updateIssue(
      target,
      copy.number,
      (current) => {
        if (current.pendingTransfer !== id) return current;
        const { pendingTransfer: _shown, ...rest } = current;
        return rest;
      },
      { touch: false, transfer: id },
    );
  } catch (error) {
    context.logger.error("issue.transfer_show_failed", {
      owner: target.owner,
      repo: target.name,
      number: copy.number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  await afterTransfer(context, source, target, moved, copy, by);
  return json(
    { owner: target.owner, name: target.name, number: copy.number },
    201,
  );
};

// What follows a transfer, each best effort: the copy takes the
// original's timeline and the subscribers who can read it, and both
// repositories tell of the move (the copy's only once it is shown).
async function afterTransfer(
  context: ApiContext,
  source: RepoRecord,
  target: RepoRecord,
  moved: IssueRecord,
  copy: IssueRecord,
  by: string,
): Promise<void> {
  const failed = (step: string) => (error: unknown) =>
    context.logger.error(`issue.transfer_${step}_failed`, {
      owner: source.owner,
      repo: source.name,
      number: moved.number,
      message: error instanceof Error ? error.message : String(error),
    });
  // Entries the queue records after this are forwarded to the copy too
  // (src/events/timeline.ts).
  await context.catalog
    .getTimeline(source, "issue", moved.number)
    .then((entries) =>
      entries.length === 0
        ? undefined
        : context.catalog.appendTimeline(target, "issue", copy.number, entries),
    )
    .catch(failed("timeline"));
  await context.catalog
    .getThreadSubscribers(source, "issue", moved.number)
    .then(async (logins) => {
      const readers = (
        await Promise.all(
          logins.map(async (login) => {
            const user = await context.catalog.getUser(login);
            const role =
              user === null
                ? "none"
                : await context.catalog.resolveRole(target, user);
            return roleAtLeast(role, "read") ? [login] : [];
          }),
        )
      ).flat();
      await context.catalog.addThreadSubscribers(
        target,
        "issue",
        copy.number,
        readers,
      );
    })
    .catch(failed("subscribers"));
  const provenance = withProvenance(await knownProvenance(context, by));
  await emitIssue(
    context.env,
    context.logger,
    source,
    moved,
    "transferred",
    by,
    provenance,
  );
  if (copy.pendingTransfer === undefined)
    await emitIssue(
      context.env,
      context.logger,
      target,
      copy,
      "transferred",
      by,
      provenance,
    );
}
