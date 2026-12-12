// Pinned issues: a writer pins up to MAX_PINNED_ISSUES issues, which the
// issues list shows above the rest, in the order they were pinned. The
// list lives on the repository record, so pins follow a rename or a
// transfer; a closed issue stays pinned until a writer unpins it.

import { MAX_PINNED_ISSUES } from "../catalog/limits";
import {
  transferBlock,
  type IssueRecord,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { provenanceFor, withProvenance } from "./agents";
import { emitIssue, issueView } from "./issues";

function issueNumber(context: ApiContext): number {
  const raw = param(context, "number");
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new HttpError("not_found", "issue not found");
  return Number(raw);
}

async function setPin(context: ApiContext, pinned: boolean): Promise<Response> {
  const { repo, role, principal } = await loadRepo(context, "read");
  if (principal === null)
    throw new HttpError("unauthorized", "sign in to pin an issue");
  if (principal.pat.scope === "read" || !roleAtLeast(role, "write"))
    throw new HttpError("forbidden", "only writers pin and unpin issues");
  const number = issueNumber(context);
  const issue = await context.catalog.getIssue(repo, number);
  // Pull requests share numbers with issues but are never pinned, nor
  // are issues moved away or copies not yet complete.
  if (issue === null || issue.pendingTransfer !== undefined)
    throw new HttpError("not_found", "issue not found");
  const blocked = pinned ? transferBlock(issue) : null;
  if (blocked !== null) throw new HttpError("conflict", blocked);
  let changed = false;
  const updated = await context.catalog.updateRepo(
    repo,
    (current: RepoRecord) => {
      // The repository may have been deleted, or replaced under its name.
      if (current.state !== "active" || current.generation !== repo.generation)
        throw new HttpError("not_found", "repository not found");
      const list = current.pinnedIssues ?? [];
      changed = list.includes(number) !== pinned;
      if (!changed) return current;
      if (!pinned) {
        const rest = list.filter((each) => each !== number);
        if (rest.length > 0) return { ...current, pinnedIssues: rest };
        const { pinnedIssues: _gone, ...without } = current;
        return without;
      }
      if (list.length >= MAX_PINNED_ISSUES)
        throw new HttpError(
          "unprocessable",
          `at most ${MAX_PINNED_ISSUES} issues are pinned: unpin one first`,
        );
      return { ...current, pinnedIssues: [...list, number] };
    },
    { touch: false },
  );
  // A transfer that froze the issue after it was read above leaves the
  // pins as they were when it recorded the move; a pin that landed after
  // that is taken back here.
  if (changed && pinned) {
    const after = await context.catalog.getIssue(repo, number);
    if (after === null || transferBlock(after) !== null) {
      await context.catalog.updateRepo(
        repo,
        (current) => {
          const list = current.pinnedIssues ?? [];
          if (current.generation !== repo.generation || !list.includes(number))
            return current;
          const rest = list.filter((each) => each !== number);
          if (rest.length > 0) return { ...current, pinnedIssues: rest };
          const { pinnedIssues: _gone, ...without } = current;
          return without;
        },
        { touch: false },
      );
      throw new HttpError(
        "conflict",
        "the issue is being transferred; try again shortly",
      );
    }
  }
  if (changed)
    await emitIssue(
      context.env,
      context.logger,
      updated,
      issue,
      pinned ? "pinned" : "unpinned",
      principal.user.login,
      withProvenance(provenanceFor(principal, context.request)),
    );
  return json({ pinnedIssues: updated.pinnedIssues ?? [] });
}

// PUT and DELETE /api/repos/:owner/:name/issues/:number/pin.
export const pinIssue: ApiHandler = (context) => setPin(context, true);
export const unpinIssue: ApiHandler = (context) => setPin(context, false);

// The web form: `{ pinned }`.
export const togglePin: ApiHandler = async (context) => {
  const body = (await context.request.json()) as { pinned?: unknown };
  return setPin(context, body.pinned === true);
};

// GET /api/repos/:owner/:name/pinned-issues: the pinned issues, in order,
// as the issues list shows them. One no longer found is left out.
export const listPinnedIssues: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const numbers = (repo.pinnedIssues ?? []).slice(0, MAX_PINNED_ISSUES);
  const [found, labels, milestones] = await Promise.all([
    Promise.all(
      numbers.map((number) => context.catalog.getIssue(repo, number)),
    ),
    context.catalog.getLabels(repo),
    context.catalog.getMilestones(repo),
  ]);
  return json({
    issues: found
      .filter(
        (issue): issue is IssueRecord =>
          issue !== null &&
          issue.transferred === undefined &&
          issue.pendingTransfer === undefined,
      )
      .map((issue) => issueView(issue, labels, milestones)),
  });
};
