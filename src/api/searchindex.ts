// POST /admin/search/reindex { owner, name, before? }: the operator's
// backfill of the full-text index (src/search/fts.ts), for records written
// before the index existed or while it was failing. One page per call:
// up to PAGE numbers of the repository's issues and pull requests, newest
// first, each document written again (or removed). Answers { indexed,
// next }: call again with before=next until next is null. The first call
// also asks the code index (src/events/codeindex.ts) to catch up with the
// repository's default branch.
//
// GET /admin/owners/:owner/repos lists an owner's repositories, private
// ones too, so scripts/reindex-search.mjs can walk every repository of
// the owners it is given.

import { isValidName } from "../catalog/model";
import { reindexRecord } from "../events/search";
import { requestCodeIndex } from "../events/codeindex";
import { HttpError } from "../errors";
import { json, readJson } from "../http";
import { param, requireOperator, type ApiHandler } from "./handlers";

export const PAGE = 50;

export const ownerRepos: ApiHandler = async (context) => {
  requireOperator(context);
  const name = param(context, "owner");
  // A brace would change the key's hash tag: such a name owns nothing.
  const owner = isValidName(name) ? await context.catalog.getOwner(name) : null;
  if (owner === null) throw new HttpError("not_found", "owner not found");
  const repos = await context.catalog.listRepos(owner.name);
  return json({
    owner: owner.name,
    kind: owner.kind,
    repos: [...repos].sort(),
  });
};

export const reindexRepo: ApiHandler = async (context) => {
  requireOperator(context);
  const db = context.env.SEARCH;
  if (db === undefined)
    throw new HttpError("conflict", "the search index is not set up here");
  const body = await readJson<{
    owner?: unknown;
    name?: unknown;
    before?: unknown;
  }>(context.request);
  if (typeof body.owner !== "string" || typeof body.name !== "string")
    throw new HttpError("unprocessable", "send owner and name");
  const before = body.before ?? null;
  if (
    before !== null &&
    (typeof before !== "number" || !Number.isInteger(before) || before < 1)
  )
    throw new HttpError("unprocessable", "before must be a positive integer");
  const repo = await context.catalog.getRepo(body.owner, body.name);
  if (repo === null) throw new HttpError("not_found", "repository not found");
  // The code index catches up on its own, from the queue.
  if (before === null)
    await requestCodeIndex(context.env, repo).catch((error: unknown) =>
      context.logger.error("code_index.request_failed", {
        owner: repo.owner,
        repo: repo.name,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  // Issues and pull requests share numbers: one scan of each over the
  // same PAGE numbers, every record kept.
  const [issues, pulls] = await Promise.all([
    context.catalog.listIssues(repo, () => true, before, PAGE, PAGE),
    context.catalog.listPulls(repo, () => true, before, PAGE, PAGE),
  ]);
  const targets = [
    ...issues.issues.map((issue) => ({
      kind: "issue" as const,
      number: issue.number,
    })),
    ...pulls.pulls.map((pull) => ({
      kind: "pull" as const,
      number: pull.number,
    })),
  ];
  for (let at = 0; at < targets.length; at += 4)
    await Promise.all(
      targets
        .slice(at, at + 4)
        .map((target) =>
          reindexRecord(db, context.catalog, repo, target.kind, target.number),
        ),
    );
  context.logger.info("search.reindexed", {
    owner: repo.owner,
    repo: repo.name,
    indexed: targets.length,
  });
  const nexts = [issues.next, pulls.next].filter(
    (next): next is number => next !== null,
  );
  return json({
    indexed: targets.length,
    next: nexts.length === 0 ? null : Math.min(...nexts),
  });
};
