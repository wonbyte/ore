// Merge previews: CI on what a pull request would make of its base. A
// writer asks for one; ore makes the merge commit of the head into the
// base as both stand (the "merge" method, whatever blocks the merge
// itself), keeps it on a hidden ref, refs/ore/preview/<number>, and starts
// a CI run of it as the base branch, less the steps that hold credentials
// (src/ci/config.ts, queueSteps): a commit no branch holds yet deploys,
// publishes and pushes nothing. The pull request's page shows the run's
// status until either branch moves, when the preview is stale and can be
// asked for again. Files changed on both branches are a preview too: it
// names them, and nothing runs.
//
// A fork's head merges the same way: a writer asking is the approval to
// run its code, and the run gets no secrets.

import type {
  MergePreview,
  PullRequestRecord,
  RepoRecord,
} from "../catalog/model";
import { ciDisabledError, ciEnabled } from "../ci/client";
import { startRun } from "../ci/trigger";
import { errorFields, HttpError } from "../errors";
import { json } from "../http";
import { loadRepo, type ApiContext, type ApiHandler } from "./handlers";
import { knownProvenance, withProvenance } from "./agents";
import { loadPull, login, openTips, planMerge } from "./pulls";
import { hold, release } from "./queue";
import { exactRefs, tipRuns } from "./refs";

export function previewRef(number: number): string {
  return `refs/ore/preview/${number}`;
}

export interface PreviewView {
  readonly base: string;
  readonly head: string;
  readonly at: string;
  readonly by: string;
  // Either branch moved since: it no longer previews this pull request.
  readonly stale: boolean;
  readonly commit?: string;
  readonly conflicts?: readonly string[];
  readonly error?: string;
  // The run, once CI started one; none when the pipeline runs nothing.
  readonly ci?: {
    readonly id: string | null;
    readonly status: string;
    readonly error?: string;
  };
}

// What the pull request's page shows of its latest preview, given the
// tips it has now (null while a branch is gone).
export async function previewView(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  tips: { readonly base: string | null; readonly head: string | null },
): Promise<PreviewView | null> {
  const preview = pull.preview;
  if (preview === undefined) return null;
  const { commit: _commit, ci: _ci, ...rest } = preview;
  const { branch: _branch, ...shown } = rest;
  const view = {
    ...shown,
    ...(preview.commit === undefined ? {} : { commit: preview.commit }),
    // A retarget onto another branch at the same commit is another merge
    // too: that branch's pipeline decides.
    stale:
      preview.base !== tips.base ||
      preview.head !== tips.head ||
      (preview.branch !== undefined && preview.branch !== pull.base),
  };
  if (preview.commit === undefined || preview.ci !== true) return view;
  const ref = `refs/heads/${pull.base}`;
  const run = (
    await tipRuns(context, repo, [{ name: ref, oid: preview.commit }])
  ).get(ref);
  return run === undefined ? view : { ...view, ci: run };
}

// POST /api/repos/:owner/:name/pulls/:number/preview (writers): a merge
// preview of the pull request as it stands. The same tips as the last
// preview answer it again (200) instead of starting another run; a new
// one is 202, and files changed on both branches 409 with their paths.
export const startPreview: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  // A preview is a CI run of the merge.
  if (!ciEnabled(context.env))
    throw ciDisabledError(
      "merge previews run in CI, which is not set up on this install",
    );
  const pull = await loadPull(context, repo);
  if (pull.state !== "open")
    throw new HttpError("unprocessable", `the pull request is ${pull.state}`);
  const tips = await openTips(context, repo, pull);
  const by = login(principal);
  const last = pull.preview;
  if (
    last !== undefined &&
    last.base === tips.base &&
    last.head === tips.head &&
    last.branch === pull.base &&
    last.error === undefined
  ) {
    const current = await previewView(context, repo, pull, tips);
    // Answered again while its run goes or passed, or its files clash; a
    // run that failed, was cancelled or is lost may be tested again.
    if (
      last.conflicts !== undefined ||
      (current?.ci !== undefined && STANDING.has(current.ci.status))
    )
      return json(
        { preview: current },
        last.conflicts === undefined ? 200 : 409,
      );
  }

  const planned = await planMerge(
    context,
    repo,
    role,
    pull,
    tips,
    { method: "merge", by },
    false,
  );
  const at = new Date().toISOString();
  if (planned.kind === "refused") {
    const answer = (await planned.response.clone().json()) as {
      conflicts?: string[];
    };
    if (answer.conflicts === undefined) return planned.response;
    const saved = await record(context, repo, pull.number, {
      base: tips.base,
      head: tips.head,
      branch: pull.base,
      at,
      by,
      conflicts: answer.conflicts,
    });
    // Nothing to keep: whatever the ref held goes.
    await releasePreview(context, repo, saved);
    return json(
      {
        ...errorFields(
          "merge_conflict",
          "files changed on both branches; the preview records them",
          context.logger.requestId,
        ),
        preview: await previewView(context, repo, saved, tips),
      },
      409,
    );
  }
  const { plan } = planned;
  const held = await hold(
    context,
    repo,
    pull.number,
    plan.newOid,
    plan.pack,
    previewRef(pull.number),
  );
  if (!held)
    throw new HttpError(
      "conflict",
      "another preview of this pull request is being made; try again",
    );
  const run = await startRun(
    context.env,
    context.catalog,
    context.logger,
    repo,
    {
      sha: plan.newOid,
      ref: `refs/heads/${pull.base}`,
      by,
      trigger: "preview",
      ...withProvenance(await knownProvenance(context, by)),
    },
    false,
  );
  if (run.kind === "failed") {
    await release(
      context,
      repo,
      pull.number,
      plan.newOid,
      previewRef(pull.number),
    );
    throw new HttpError("upstream_error", "CI is unavailable");
  }
  const preview: MergePreview = {
    base: tips.base,
    head: tips.head,
    branch: pull.base,
    at,
    by,
    commit: plan.newOid,
    ci:
      run.kind === "started" ||
      run.kind === "existing" ||
      run.kind === "queued",
    ...(run.kind === "invalid"
      ? { error: run.record.error ?? "the pipeline is invalid" }
      : run.kind === "no_config"
        ? { error: "the merge has no .ore/ci.json" }
        : run.kind === "no_steps"
          ? {
              error: `no step of the pipeline runs on ${pull.base} without credentials`,
            }
          : run.kind === "waiting"
            ? { error: "the run waits for a deployment's approval" }
            : {}),
  };
  const saved = await record(context, repo, pull.number, preview);
  // Lost to another ask, or the pull request closed or merged meanwhile:
  // this commit is no one's to keep (release refuses if the ref moved on).
  if (saved.state !== "open" || saved.preview?.commit !== plan.newOid) {
    await release(
      context,
      repo,
      pull.number,
      plan.newOid,
      previewRef(pull.number),
    );
    if (saved.state !== "open")
      throw new HttpError(
        "unprocessable",
        `the pull request is ${saved.state}`,
      );
  }
  context.logger.info("pulls.preview.started", {
    owner: repo.owner,
    repo: repo.name,
    number: pull.number,
    commit: plan.newOid,
    ci: preview.ci,
  });
  return json(
    { preview: await previewView(context, repo, saved, tips) },
    preview.error === undefined ? 202 : 422,
  );
};

async function record(
  context: ApiContext,
  repo: RepoRecord,
  number: number,
  preview: MergePreview,
): Promise<PullRequestRecord> {
  return context.catalog.updatePull(
    repo,
    number,
    (current) => (current.state === "open" ? { ...current, preview } : current),
    { touch: false },
  );
}

// The statuses of a preview's run that asking again does not replace.
const STANDING = new Set(["queued", "running", "passed"]);

// Drops a pull request's hidden ref, whatever it holds now (best effort,
// as the queue's), and with `forget` its recorded preview: a pull request
// that closed or merged previews nothing, and one reopened starts afresh.
export async function releasePreview(
  context: ApiContext,
  repo: RepoRecord,
  pull: PullRequestRecord,
  forget = false,
): Promise<void> {
  const ref = previewRef(pull.number);
  try {
    const held = (await exactRefs(context, repo, [ref])).get(ref)?.oid;
    if (held !== undefined)
      await release(context, repo, pull.number, held, ref);
    if (forget && pull.preview !== undefined)
      await context.catalog.updatePull(
        repo,
        pull.number,
        (current) => {
          if (current.preview === undefined) return current;
          const { preview: _preview, ...rest } = current;
          return rest;
        },
        { touch: false },
      );
  } catch (error) {
    context.logger.warn("pulls.preview.release_failed", {
      owner: repo.owner,
      repo: repo.name,
      number: pull.number,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
