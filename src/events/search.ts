// Keeps the full-text index (src/search/fts.ts) up to date: after an
// issue or pull request event settles, its record is read once per batch
// and its document written again, or removed when the record is gone or
// moved (a transferred issue lives on as its copy, indexed under the
// other repository).
//
// Runs in the queue's settled step, once per event and never retried, as
// timelines and Your work do: a document lost to a failure is logged and
// written again with the record's next event. reindexRecord also serves
// a comment edit, which sends no event (src/api/issues.ts), and the
// operator's backfill (POST /admin/search/reindex).

import type { Catalog } from "../catalog/catalog";
import type {
  IssueRecord,
  PullRequestRecord,
  RepoRecord,
} from "../catalog/model";
import { log } from "../log";
import { deleteDocs, MAX_DOC_TEXT, putDoc, type DocKind } from "../search/fts";
import type { OreEvent } from "./hooks";
import { isIssueEvent } from "./issue";
import { isPullRequestEvent } from "./pull";

// An issue's comments indexed at most, oldest first.
export const MAX_INDEXED_COMMENTS = 100;
// Records indexed at once.
const WRITERS = 4;

// The text of an issue: its body, then its comments, within MAX_DOC_TEXT.
async function issueText(
  catalog: Catalog,
  repo: RepoRecord,
  issue: IssueRecord,
): Promise<string> {
  const parts = [issue.body];
  let length = issue.body.length;
  if (issue.comments > 0) {
    const ids = (await catalog.getIssueCommentIds(repo, issue.number)).slice(
      0,
      MAX_INDEXED_COMMENTS,
    );
    for (const comment of await catalog.getIssueComments(
      repo,
      issue.number,
      ids,
    )) {
      if (length >= MAX_DOC_TEXT) break;
      parts.push(comment.body);
      length += comment.body.length + 2;
    }
  }
  return parts.join("\n\n");
}

// Writes one record's document, or removes it when the record no longer
// belongs in the index. Throws on a failed read or write.
export async function reindexRecord(
  db: D1Database,
  catalog: Catalog,
  repo: RepoRecord,
  kind: DocKind,
  number: number,
): Promise<void> {
  // Before the read: a write that read earlier never replaces this one.
  const readAt = Date.now();
  const record: IssueRecord | PullRequestRecord | null =
    kind === "issue"
      ? await catalog.getIssue(repo, number)
      : await catalog.getPull(repo, number);
  const issue = kind === "issue" ? (record as IssueRecord | null) : null;
  if (
    record === null ||
    (issue !== null &&
      (issue.transferred !== undefined || issue.pendingTransfer !== undefined))
  ) {
    await deleteDocs(db, repo.generation, { kind, number });
    return;
  }
  const pull = kind === "pull" ? (record as PullRequestRecord) : null;
  await putDoc(db, {
    readAt,
    generation: repo.generation,
    owner: repo.owner,
    name: repo.name,
    kind,
    number,
    title: record.title,
    body: issue !== null ? await issueText(catalog, repo, issue) : record.body,
    state: record.state,
    draft: pull?.draft === true,
    author: record.author,
    at: record.updatedAt,
  });
}

export async function recordSearch(
  db: D1Database | undefined,
  catalog: Catalog,
  events: readonly OreEvent[],
): Promise<void> {
  if (db === undefined) return;
  const targets = new Map<
    string,
    {
      readonly owner: string;
      readonly repo: string;
      readonly generation: string;
      readonly kind: DocKind;
      readonly number: number;
    }
  >();
  for (const event of events) {
    if (!isIssueEvent(event) && !isPullRequestEvent(event)) continue;
    const kind: DocKind = event.type === "issue" ? "issue" : "pull";
    const target = {
      owner: event.owner,
      repo: event.repo,
      generation: event.generation,
      kind,
      number: event.number,
    };
    targets.set(JSON.stringify(Object.values(target)), target);
  }
  const queue = [...targets.values()];
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const target = next;
      try {
        const repo = await catalog.findRepo(
          target.owner,
          target.repo,
          target.generation,
        );
        if (repo === null || repo.generation !== target.generation) {
          // The repository is gone: so are all of its documents.
          await deleteDocs(db, target.generation);
          continue;
        }
        await reindexRecord(db, catalog, repo, target.kind, target.number);
      } catch (error) {
        log("error", "search.index_failed", {
          owner: target.owner,
          repo: target.repo,
          kind: target.kind,
          number: target.number,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  await Promise.all(Array.from({ length: WRITERS }, worker));
}

// Reindexes one record after the response, for a change that sends no
// event. Failures are logged, as in the settled step.
export function reindexLater(
  context: {
    readonly env: Env;
    readonly ctx: ExecutionContext;
    readonly catalog: Catalog;
  },
  repo: RepoRecord,
  kind: DocKind,
  number: number,
): void {
  const db = context.env.SEARCH;
  if (db === undefined) return;
  context.ctx.waitUntil(
    reindexRecord(db, context.catalog, repo, kind, number).catch((error) =>
      log("error", "search.index_failed", {
        owner: repo.owner,
        repo: repo.name,
        kind,
        number,
        message: error instanceof Error ? error.message : String(error),
      }),
    ),
  );
}
