// CI through the control plane: a repository's run history with live
// statuses, one run with its steps, a step's log, starting a run for a
// branch or tag, and re-running a run. Runs themselves live in ore-ci;
// the catalog keeps which runs belong to which repository, so a run id is
// only ever looked up under the repository that owns it.

import {
  CI_QUEUED_ID,
  MAX_CI_SECRET_BYTES,
  type CiRunRecord,
  type MirrorConfig,
  type RepoRecord,
} from "../catalog/model";
import { lineageOf } from "../auth/pat";
import { httpErrorForArtifacts } from "../artifacts/errors";
import { CiClient } from "../ci/client";
import {
  CI_RUN_ID,
  CI_STEP_NAME,
  isValidSecretName,
  MAX_CI_INPUTS,
  MAX_CI_REPORT_BYTES,
  MAX_STATUS_IDS,
  type CiRunSummary,
} from "../ci/contract";
import {
  CI_CONFIG_PATH,
  MAX_CI_CONFIG_BYTES,
  parseCiConfig,
} from "../ci/config";
import { readTestReport, ReportError } from "../ci/junit";
import { mirrorUrlProblem } from "../ci/mirror";
import { open, seal, type Sealed } from "../ci/sealed";
import { catalogContext, secretsAllowedFor } from "../ci/secrets";
import { startRun } from "../ci/trigger";
import { admit, readyQueued, settle } from "../ci/active";
import { cancelQueued, drainCiQueue, runEnded } from "../ci/queue";
import { HttpError } from "../errors";
import { json, noContent, readJson } from "../http";
import { loadRepo, param, type ApiContext, type ApiHandler } from "./handlers";
import { provenanceFor, quotaRefusal, withProvenance } from "./agents";
import { recordAgentRun } from "../events/activity";
import { releaseFromRun } from "../ci/release";
import { exactRefs, resolveRefName } from "./refs";

function client(context: ApiContext): CiClient {
  return new CiClient(context.env.CI);
}

// The run named in the path, if this repository owns it.
async function ownedRun(
  context: ApiContext,
  repo: RepoRecord,
): Promise<CiRunRecord & { id: string }> {
  const id = param(context, "run");
  if (!CI_RUN_ID.test(id)) throw new HttpError("not_found", "run not found");
  const record = (await context.catalog.listCiRuns(repo)).find(
    (entry) => entry.id === id,
  );
  if (record === undefined || record.id === null)
    throw new HttpError("not_found", "run not found");
  return { ...record, id: record.id };
}

export const listRuns: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const records = await context.catalog.listCiRuns(repo);
  const ids = records
    .map((record) => record.id)
    .filter((id): id is string => id !== null)
    .slice(0, MAX_STATUS_IDS);
  let statuses = new Map<string, CiRunSummary>();
  try {
    statuses = await client(context).statuses(ids);
  } catch (error) {
    // The history is still worth showing when ore-ci cannot answer.
    context.logger.warn("ci.status_unavailable", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return json({
    runs: records.map((record) => {
      if (record.waiting !== undefined) return { ...record, status: "waiting" };
      // Waiting in its user's CI queue for a place (src/ci/queue.ts).
      if (record.queued !== undefined && record.id === null)
        return { ...record, status: "queued" };
      if (record.cancelled !== undefined)
        return { ...record, status: "cancelled" };
      if (record.id === null) return { ...record, status: "not_started" };
      const summary = statuses.get(record.id);
      return {
        ...record,
        status: summary?.status ?? "unknown",
        ...(summary?.error !== undefined ? { failure: summary.error } : {}),
      };
    }),
  });
};

export const getRun: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const record = await ownedRun(context, repo);
  const view = await client(context).run(record.id);
  if (view === null)
    // Workflows keeps finished runs only for its retention period.
    return json({ ...record, status: "expired", steps: [] });
  return json({
    ...record,
    status: view.status,
    ...(view.error !== undefined ? { failure: view.error } : {}),
    steps: view.steps,
  });
};

export const getStepLog: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const record = await ownedRun(context, repo);
  const step = param(context, "step");
  if (!CI_STEP_NAME.test(step))
    throw new HttpError("not_found", "no log for that step");
  const log = await client(context).log(record.id, step);
  if (log === null) throw new HttpError("not_found", "no log for that step");
  // Output of commands from the repository: attacker-controlled text, so
  // served like repository contents (never rendered on ore's domain).
  // While the step runs it is the output so far: shown in the browser
  // (still sandboxed, as plain text) so it can be reloaded.
  return new Response(log.text, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-disposition": log.live ? "inline" : "attachment",
      ...(log.live ? { "x-ore-live": "true" } : {}),
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
};

// A step's outputs, as one .tar.gz named for the repository, step and
// commit. Files built from the repository: always a download.
export const getStepOutput: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const record = await ownedRun(context, repo);
  const step = param(context, "step");
  if (!CI_STEP_NAME.test(step))
    throw new HttpError("not_found", "no outputs for that step");
  const output = await client(context).output(record.id, step);
  if (output === null)
    throw new HttpError("not_found", "no outputs for that step");
  const filename = `${repo.name}-${step}-${record.sha.slice(0, 7)}.tar.gz`;
  const headers = new Headers({
    "content-type": "application/gzip",
    "content-disposition": `attachment; filename="${filename}"`,
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  const length = output.headers.get("content-length");
  if (length !== null) headers.set("content-length", length);
  return new Response(output.body, { headers });
};

// A step's test reports, read into a summary of its tests and the cases
// that failed. The reports are the repository's own files: the summary is
// data for the page, which shows it as text.
export const getStepReport: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const record = await ownedRun(context, repo);
  const step = param(context, "step");
  if (!CI_STEP_NAME.test(step))
    throw new HttpError("not_found", "no test reports for that step");
  const packed = await client(context).report(record.id, step);
  if (packed === null || packed.body === null)
    throw new HttpError("not_found", "no test reports for that step");
  const length = Number(packed.headers.get("content-length"));
  if (!Number.isFinite(length) || length > MAX_CI_REPORT_BYTES) {
    await packed.body.cancel();
    throw new HttpError(
      "unprocessable",
      "the test reports are larger than ore reads",
    );
  }
  try {
    return json({ step, ...(await readTestReport(packed.body)) });
  } catch (error) {
    if (error instanceof ReportError)
      throw new HttpError("unprocessable", error.message);
    throw error;
  }
};

const PULL_HEAD = /^refs\/pull\/[1-9][0-9]{0,9}\/head$/;

async function pullHeadTip(
  context: ApiContext,
  repo: RepoRecord,
  ref: string,
): Promise<{ ref: string; oid: string } | null> {
  const found = (await exactRefs(context, repo, [ref])).get(ref);
  return found === undefined ? null : { ref, oid: found.oid };
}

// Starts the pipeline at the tip of a branch, tag or fork pull request's
// copied head (refs/pull/<n>/head), whatever its "on"
// says. One run per commit: if the commit already ran, that run is
// returned (200) instead of a new one (202).
export const startRunForRef: ApiHandler = async (context) => {
  const { repo, principal, role } = await loadRepo(context, "write");
  const { ref, inputs } = await readJson<{ ref?: unknown; inputs?: unknown }>(
    context.request,
  );
  if (typeof ref !== "string" || ref === "")
    throw new HttpError("unprocessable", "ref must be a branch or tag name");
  const given = inputsParam(inputs);
  // refs/pull/<n>/head: the copy of a fork pull request's branch, which
  // no push to this repository runs CI for. A writer starting it is the
  // approval to run the fork's code; it gets no secrets (secretsAllowedFor).
  const resolved = PULL_HEAD.test(ref)
    ? await pullHeadTip(context, repo, ref)
    : await resolveRefName(context, repo, ref);
  if (resolved === null)
    throw new HttpError(
      "unprocessable",
      "ref names no branch, tag or pull request head",
    );
  const outcome = await startRun(
    context.env,
    context.catalog,
    context.logger,
    repo,
    {
      sha: resolved.oid,
      ref: resolved.ref,
      by: principal?.user.login ?? "",
      trigger: "api",
      ...(given !== undefined ? { inputs: given } : {}),
      byAdmin: role === "admin",
      ...withProvenance(provenanceFor(principal, context.request)),
    },
    false,
  );
  if (outcome.kind !== "existing" && "record" in outcome)
    await recordAgentRun(
      context.catalog,
      repo,
      outcome.record,
      context.logger.requestId,
    );
  switch (outcome.kind) {
    case "started":
    // Held for a deployment's approval, or waiting in its user's CI
    // queue: accepted, not yet running.
    case "waiting":
    case "queued":
      return json(outcome.record, 202);
    case "existing":
      return json(outcome.record, 200);
    case "no_config":
      throw new HttpError(
        "unprocessable",
        `there is no .ore/ci.json at ${resolved.ref}`,
      );
    case "invalid":
      if (outcome.quota !== undefined)
        throw quotaRefusal(outcome.quota, principal);
      throw new HttpError(
        "unprocessable",
        outcome.record.error ?? "invalid pipeline",
      );
    case "failed":
      throw new HttpError("upstream_error", "CI is unavailable");
    case "no_steps":
      throw new HttpError(
        "unprocessable",
        `no step of the pipeline runs on ${resolved.ref}`,
      );
    case "bad_inputs":
      throw new HttpError("unprocessable", outcome.error);
    case "filtered":
      // startRun ignores "on" here, so this cannot happen.
      throw new HttpError("internal", "run filtered unexpectedly");
  }
};

// `inputs` as a request gives it: an object of strings, values checked
// against the pipeline by startRun.
function inputsParam(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new HttpError("unprocessable", "inputs must be an object");
  const entries = Object.entries(raw);
  if (entries.length > MAX_CI_INPUTS)
    throw new HttpError(
      "unprocessable",
      `inputs may set at most ${MAX_CI_INPUTS} values`,
    );
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (typeof value !== "string")
      throw new HttpError("unprocessable", `input "${name}" must be text`);
    out[name] = value;
  }
  return out;
}

// GET /api/repos/:owner/:name/ci/inputs?ref=: the inputs the pipeline at
// a branch or tag (the default branch without ?ref) declares, for a form
// that starts a run. A ref with no pipeline, or an invalid one, has none.
export const pipelineInputs: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const ref = context.url.searchParams.get("ref") ?? repo.defaultBranch;
  const resolved = await resolveRefName(context, repo, ref);
  if (resolved === null)
    throw new HttpError("unprocessable", "ref names no branch or tag");
  let text: string | null = null;
  try {
    using artifacts = await context.env.ARTIFACTS.get(repo.artifactsName);
    const file = await artifacts.readFile({
      ref: resolved.oid,
      path: CI_CONFIG_PATH,
    });
    text =
      file === null || file.size > MAX_CI_CONFIG_BYTES
        ? null
        : await file.text();
  } catch (error) {
    throw httpErrorForArtifacts(error, context.logger);
  }
  const parsed = text === null ? null : parseCiConfig(text);
  return json({
    ref: resolved.ref,
    inputs: parsed?.ok === true ? parsed.config.inputs : [],
  });
};

export const rerun: ApiHandler = async (context) => {
  const { repo, role, principal } = await loadRepo(context, "write");
  const record = await ownedRun(context, repo);
  // A mirror's run would replay its remote and token as they were then,
  // after an admin may have removed or changed them; the next push, or
  // the next hour or sync of a pull mirror, starts a new one.
  if (record.trigger === "mirror" || record.trigger === "pull-mirror")
    throw new HttpError(
      "unprocessable",
      "a mirror's run is not re-run: the next push, or a pull mirror's next hour or sync, starts a new one",
    );
  // A run of a ref whose runs receive secrets (one a rule restricts to
  // admins) runs again with today's secrets: only an admin picks a
  // commit that is no longer the ref's tip, as only admins may push one.
  if (record.sealed === true && role !== "admin") {
    const rules = await context.catalog.getBranchRules(repo);
    if (secretsAllowedFor(rules, record.ref)) {
      const tip = (await exactRefs(context, repo, [record.ref])).get(
        record.ref,
      );
      if (
        tip === undefined ||
        (tip.oid !== record.sha && tip.peeled !== record.sha)
      )
        throw new HttpError(
          "forbidden",
          `${record.sha.slice(0, 12)} is no longer the tip of ${record.ref}, whose runs receive secrets: only an admin runs it again; start a new run of the ref instead`,
        );
    }
  }
  // ore-ci would replay what it was sent, sealed secrets included: a
  // deployment runs again only through a new run, which its environments'
  // rules and reviewers decide on and the history records.
  if (
    (await context.catalog.listDeployments(repo)).some(
      (entry) => entry.run === record.id,
    )
  )
    throw new HttpError(
      "unprocessable",
      "a run that deploys to an environment is not re-run: start a new run, which its environments' reviewers approve",
    );
  // Its secrets were sealed when it started: a restart would hand the
  // steps values an admin may have deleted or replaced since. A new run
  // of the same commit seals the current ones, under the current rules.
  if (record.sealed === true) {
    const outcome = await startRun(
      context.env,
      context.catalog,
      context.logger,
      repo,
      {
        sha: record.sha,
        ref: record.ref,
        by: principal?.user.login ?? "",
        // A scheduled run runs what its schedule names again.
        ...(record.trigger === "schedule" && record.schedule !== undefined
          ? { trigger: "schedule" as const, schedule: record.schedule }
          : { trigger: "api" as const }),
        key: `rerun:${Date.now().toString(36)}`,
        ...(record.inputs !== undefined ? { inputs: record.inputs } : {}),
        byAdmin: role === "admin",
        ...withProvenance(provenanceFor(principal, context.request)),
      },
      false,
    );
    if ("record" in outcome)
      await recordAgentRun(
        context.catalog,
        repo,
        outcome.record,
        context.logger.requestId,
      );
    if (outcome.kind === "invalid" && outcome.quota !== undefined)
      throw quotaRefusal(outcome.quota, principal);
    if (
      outcome.kind === "started" ||
      outcome.kind === "existing" ||
      outcome.kind === "waiting" ||
      outcome.kind === "queued"
    )
      return json(outcome.record, 202);
    throw new HttpError(
      "unprocessable",
      "record" in outcome && outcome.record?.error !== undefined
        ? outcome.record.error
        : "the run could not start again; start a new run for its ref",
    );
  }
  // Not while it goes: ore-ci would refuse it, and it already holds its
  // place.
  const status = (await client(context).statuses([record.id])).get(
    record.id,
  )?.status;
  if (status === "queued" || status === "running")
    throw new HttpError(
      "conflict",
      "the run has not finished; re-run it once it has",
    );
  // It takes a place in its user's share of CI like any run, and waits
  // in their queue for one (src/ci/queue.ts).
  const admission = await admit(
    context.env,
    context.catalog,
    context.logger,
    repo,
    { kind: "restart", id: record.id },
    `restart:${record.id}`,
    principal?.user.login,
  );
  if (admission.kind === "full")
    throw new HttpError("unprocessable", admission.error);
  if (admission.kind === "quota")
    throw quotaRefusal(
      {
        name: admission.quota,
        retryAfterSeconds: admission.retryAfterSeconds,
      },
      principal,
    );
  const provenance = withProvenance(provenanceFor(principal, context.request));
  if (admission.kind === "queued") {
    const { sealed: _sealed, ...rest } = record;
    const queued: CiRunRecord = {
      ...rest,
      id: null,
      at: new Date().toISOString(),
      by: principal?.user.login ?? "",
      ...provenance,
      queued: admission.id,
    };
    if (admission.fresh) {
      await context.catalog.recordCiRun(repo, queued);
      await recordAgentRun(
        context.catalog,
        repo,
        queued,
        context.logger.requestId,
      );
      await readyQueued(
        context.catalog,
        context.logger,
        admission.user,
        admission.id,
      );
      await drainCiQueue(
        context.env,
        context.catalog,
        context.logger,
        admission.user,
      );
    }
    return json({ ...queued, status: "queued" }, 202);
  }
  const slot = admission.kind === "slot" ? admission.slot : null;
  try {
    await client(context).restart(record.id);
  } catch (error) {
    if (await settle(context.catalog, context.logger, slot))
      await drainCiQueue(
        context.env,
        context.catalog,
        context.logger,
        slot!.user,
      );
    throw error;
  }
  await settle(context.catalog, context.logger, slot, record.id);
  await recordAgentRun(
    context.catalog,
    repo,
    {
      ...record,
      at: new Date().toISOString(),
      by: principal?.user.login ?? "",
      ...provenance,
    },
    context.logger.requestId,
  );
  context.logger.info("ci.run_restarted", {
    owner: repo.owner,
    repo: repo.name,
    run: record.id,
  });
  return json({ ...record, status: "queued" }, 202);
};

// POST /api/repos/:owner/:name/ci/runs/:run/cancel (writers): stop a
// queued or running run. 409 once it has finished. `:run` may also be a
// run waiting in its user's CI queue (its `queued` id): it leaves the
// queue without starting.
export const cancelRun: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "write");
  const by = principal?.user.login ?? "";
  const queued = param(context, "run");
  if (CI_QUEUED_ID.test(queued)) {
    const record = (await context.catalog.listCiRuns(repo)).find(
      (entry) => entry.queued === queued && entry.id === null,
    );
    if (record === undefined) throw new HttpError("not_found", "run not found");
    const cancelled = await cancelQueued(
      context.catalog,
      repo,
      { ...record, queued },
      by,
    );
    if (cancelled === null)
      throw new HttpError("conflict", "the run is no longer queued");
    context.logger.info("ci.run_cancelled", {
      owner: repo.owner,
      repo: repo.name,
      queued,
      by,
    });
    return json({ ...cancelled, status: "cancelled" }, 202);
  }
  const record = await ownedRun(context, repo);
  if (!(await client(context).cancel(record.id)))
    throw new HttpError("conflict", "the run has already finished");
  context.logger.info("ci.run_cancelled", {
    owner: repo.owner,
    repo: repo.name,
    run: record.id,
    by,
  });
  // Its place in its user's share of CI comes free: the queue goes on.
  await runEnded(
    context.env,
    context.catalog,
    context.logger,
    repo.owner,
    record.id,
  );
  return json({ ...record, status: "cancelled" }, 202);
};

// POST /api/repos/:owner/:name/ci/runs/:run/release (writers): attach a
// passed tag run's release outputs to the tag's release again, as the
// callback does (src/ci/release.ts), for when that failed or the release
// was deleted.
export const releaseRun: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "write");
  const record = await ownedRun(context, repo);
  if (!record.ref.startsWith("refs/tags/"))
    throw new HttpError("unprocessable", "only a tag's run makes a release");
  const status = (await client(context).statuses([record.id])).get(
    record.id,
  )?.status;
  if (status !== "passed")
    throw new HttpError("unprocessable", "only a passed run makes a release");
  const outcomes = await releaseFromRun(context, repo, record);
  const tag = record.ref.slice("refs/tags/".length);
  const outcome = outcomes.get(tag);
  if (outcome === undefined)
    throw new HttpError(
      "unprocessable",
      "the tag no longer names the run's commit",
    );
  if (outcome.kind !== "released")
    throw new HttpError("unprocessable", outcome.reason);
  return json(
    {
      release: outcome.release,
      created: outcome.created,
      files: outcome.files,
    },
    outcome.created ? 201 : 200,
  );
};

// ---- secrets ----------------------------------------------------------------

export function secretParam(context: ApiContext): string {
  const name = param(context, "secret");
  if (!isValidSecretName(name))
    throw new HttpError(
      "unprocessable",
      "a secret name is an environment variable name (A-Z, 0-9, _), not a reserved one",
    );
  return name;
}

// Names and metadata only: a value is never returned once set.
export const listSecrets: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const index = await context.catalog.listCiSecrets(repo);
  return json({
    secrets: Object.entries(index)
      .map(([name, meta]) => ({ name, ...meta }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  });
};

export const putSecret: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const name = secretParam(context);
  const { value } = await readJson<{ value?: unknown }>(context.request);
  if (
    typeof value !== "string" ||
    value === "" ||
    new TextEncoder().encode(value).byteLength > MAX_CI_SECRET_BYTES
  )
    throw new HttpError(
      "unprocessable",
      `value must be a non-empty string of at most ${MAX_CI_SECRET_BYTES} bytes`,
    );
  // Setting a secret to the value it already holds changes nothing: no
  // write, and its updatedAt stays the time it last really changed. Sync
  // scripts set every secret on every run, and each write would otherwise
  // store a fresh sealing of the same value (and keep the old one in the
  // database's history and backups).
  const current = (await context.catalog.readCiSecrets(repo, [name])).get(name);
  if (
    current !== undefined &&
    (await openOrNull(context, current, catalogContext(repo, name))) === value
  ) {
    context.logger.info("ci.secret_unchanged", {
      owner: repo.owner,
      repo: repo.name,
      name,
    });
    return noContent();
  }
  const sealed = await seal(
    context.env.CI_SECRETS_KEY,
    "catalog",
    value,
    catalogContext(repo, name),
  );
  await context.catalog.putCiSecret(
    repo,
    name,
    sealed,
    principal?.user.login ?? "",
  );
  // The name only; never the value.
  context.logger.info("ci.secret_set", {
    owner: repo.owner,
    repo: repo.name,
    name,
  });
  return noContent();
};

// The plaintext of a stored secret, or null when it cannot be opened (it
// was sealed under an earlier CI_SECRETS_KEY): then it is simply replaced.
export async function openOrNull(
  context: ApiContext,
  sealed: Sealed,
  additionalData: string,
): Promise<string | null> {
  try {
    return await open(
      context.env.CI_SECRETS_KEY,
      "catalog",
      sealed,
      additionalData,
    );
  } catch {
    return null;
  }
}

export const deleteSecret: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const name = secretParam(context);
  // The mirror would push with no token: change or remove it first.
  if ((await context.catalog.getMirror(repo))?.tokenSecret === name)
    throw new HttpError(
      "conflict",
      `the mirror pushes with ${name}; change or remove the mirror first`,
    );
  if ((await context.catalog.getPullMirror(repo))?.tokenSecret === name)
    throw new HttpError(
      "conflict",
      `the pull mirror reads with ${name}; change or remove it first`,
    );
  if (!(await context.catalog.deleteCiSecret(repo, name)))
    throw new HttpError("not_found", "secret not found");
  context.logger.info("ci.secret_deleted", {
    owner: repo.owner,
    repo: repo.name,
    name,
  });
  return noContent();
};

// ---- mirror -----------------------------------------------------------------

export const getMirror: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  const mirror = await context.catalog.getMirror(repo);
  if (mirror === null) throw new HttpError("not_found", "no mirror is set");
  return json(mirror);
};

// { url, tokenSecret }: the remote and the name of the repository secret
// holding a token that may push to it. The secret must already be set.
export const putMirror: ApiHandler = async (context) => {
  const { repo, principal } = await loadRepo(context, "admin");
  const body = await readJson<{ url?: unknown; tokenSecret?: unknown }>(
    context.request,
  );
  if (typeof body.url !== "string")
    throw new HttpError(
      "unprocessable",
      "url must be an https URL of a git remote",
    );
  const problem = mirrorUrlProblem(body.url);
  if (problem !== null) throw new HttpError("unprocessable", problem);
  if (
    typeof body.tokenSecret !== "string" ||
    !isValidSecretName(body.tokenSecret)
  )
    throw new HttpError(
      "unprocessable",
      "tokenSecret must name a repository secret",
    );
  const secrets = await context.catalog.listCiSecrets(repo);
  if (secrets[body.tokenSecret] === undefined)
    throw new HttpError(
      "unprocessable",
      `set the secret ${body.tokenSecret} before the mirror that uses it`,
    );
  // Its runs act for the admin who sets it, while they could set it
  // again under the token's lineage (startMirror). The same mirror set
  // again by the same admin and token lineage changes nothing; answered
  // as it is stored. Set by another admin, or after a revoke-all, it is
  // theirs from now on.
  const updatedBy = principal?.user.login ?? "";
  const lineageAt = principal === null ? undefined : lineageOf(principal.pat);
  const existing = await context.catalog.getMirror(repo);
  if (
    existing !== null &&
    existing.url === body.url &&
    existing.tokenSecret === body.tokenSecret &&
    existing.updatedBy === updatedBy &&
    existing.lineageAt === lineageAt
  )
    return json(existing);
  const mirror: MirrorConfig = {
    url: body.url,
    tokenSecret: body.tokenSecret,
    updatedAt: new Date().toISOString(),
    updatedBy,
    ...(lineageAt !== undefined ? { lineageAt } : {}),
  };
  await context.catalog.setMirror(repo, mirror);
  context.logger.info("ci.mirror_set", {
    owner: repo.owner,
    repo: repo.name,
    url: mirror.url,
  });
  return json(mirror);
};

export const deleteMirror: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "admin");
  if (!(await context.catalog.deleteMirror(repo)))
    throw new HttpError("not_found", "no mirror is set");
  context.logger.info("ci.mirror_deleted", {
    owner: repo.owner,
    repo: repo.name,
  });
  return noContent();
};
