// Releases from tags: when a tag's run passes, the outputs of its release
// steps ("release": true in .ore/ci.json) become files of the tag's
// release, which this creates when the tag has none. Notes list the
// commits since the previous release's tag. A later run of the same tag
// replaces the files a run built, never one a person uploaded; a file of
// this run already attached is left alone, so a repeated callback, or
// asking again, does nothing twice.
//
// Every tag that still names the run's commit gets its release, so a
// second tag on a commit that already ran (an RC promoted to the final
// version), whose push reuses the run, is released too; a tag moved away
// meanwhile gets nothing from this run.
//
// The callback calls this for a passed run of a tag (src/ci/callback.ts),
// as does a tag's push that reuses a passed run (trigger.ts); a writer can
// ask again from the run (POST .../ci/runs/:id/release).

import type { Catalog } from "../catalog/catalog";
import {
  MAX_ASSETS_PER_RELEASE,
  MAX_RELEASE_ASSET_BYTES,
  MAX_RELEASE_BODY_BYTES,
  MAX_RELEASES_PER_REPO,
  type CiRunRecord,
  type ReleaseAsset,
  type ReleaseRecord,
  type RepoRecord,
} from "../catalog/model";
import { newAssetKey } from "../api/releases";
import { listRefs, upstreamToken, type UpstreamRef } from "../git/upstream";
import type { RequestLogger } from "../log";
import { CiClient } from "./client";
import {
  CI_CONFIG_PATH,
  parseCiConfig,
  releaseSteps,
  type CiConfig,
} from "./config";
import { MAX_CI_CONFIG_BYTES } from "./config";

// The most commits the notes list.
const MAX_NOTE_COMMITS = 50;

interface Deps {
  readonly env: Env;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
  readonly ctx?: Pick<ExecutionContext, "waitUntil">;
}

// For callers without a request's context: work it would hand to
// waitUntil runs on its own.
const NO_CONTEXT: Pick<ExecutionContext, "waitUntil"> = {
  waitUntil: (promise) => {
    void Promise.resolve(promise).catch(() => undefined);
  },
};

export type ReleaseOutcome =
  // Files attached (and the release created when `created`).
  | {
      readonly kind: "released";
      readonly release: string;
      readonly created: boolean;
      readonly files: readonly string[];
    }
  // Nothing to do: not a tag, no release step, or no outputs kept.
  | { readonly kind: "none"; readonly reason: string }
  // The tag's release cannot take the files (full, or a person's file
  // has the name).
  | { readonly kind: "refused"; readonly reason: string };

// A file's name: the repository, step and tag, as a download would be
// named, with each "/" of a tag as "-".
// Any character a download's name may not hold (a quote, for one) becomes
// "-" too, and a long tag is cut, so each step keeps a name of its own
// within the 128 characters a file's name may have.
export function releaseFileName(
  repo: string,
  step: string,
  tag: string,
): string {
  const head = `${repo}-${step}-`;
  const tail = ".tar.gz";
  const safe = tag.replace(/[^A-Za-z0-9._+-]/g, "-");
  return `${head}${safe.slice(0, Math.max(1, 128 - head.length - tail.length))}${tail}`;
}

// The release steps of the pipeline at the run's commit, for its tag.
async function configAt(
  env: Env,
  repo: RepoRecord,
  sha: string,
): Promise<CiConfig | null> {
  using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
  const file = await artifacts.readFile({ ref: sha, path: CI_CONFIG_PATH });
  if (file === null || file.size > MAX_CI_CONFIG_BYTES) return null;
  const parsed = parseCiConfig(await file.text());
  return parsed.ok ? parsed.config : null;
}

// The commits up to `sha`, newest first, back to the nearest one an
// earlier release's tag names (at most MAX_NOTE_COMMITS), as Markdown: one
// line per commit, its subject and short id.
async function notes(
  env: Env,
  repo: RepoRecord,
  tag: string,
  sha: string,
  // Each other released tag's commit, by commit.
  released: ReadonlyMap<string, string>,
): Promise<string> {
  using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
  const log = await artifacts.log({ ref: sha, limit: MAX_NOTE_COMMITS + 1 });
  const lines: string[] = [];
  let since: string | undefined;
  let more = false;
  for (const commit of log) {
    const previous = released.get(commit.hash);
    if (previous !== undefined && previous !== tag) {
      since = previous;
      break;
    }
    if (lines.length === MAX_NOTE_COMMITS) {
      more = true;
      break;
    }
    const subject = (commit.message.split("\n")[0] ?? "").trim().slice(0, 200);
    lines.push(`- ${escapeMarkdown(subject)} (${commit.hash.slice(0, 7)})`);
  }
  const heading =
    since !== undefined
      ? `Changes since ${escapeMarkdown(since)}:`
      : "Changes:";
  const text = [
    `Built by CI from ${sha.slice(0, 7)}.`,
    "",
    ...(lines.length > 0 ? [heading, "", ...lines] : []),
    ...(more ? ["- …"] : []),
  ].join("\n");
  return new TextEncoder().encode(text).byteLength > MAX_RELEASE_BODY_BYTES
    ? text.slice(0, MAX_RELEASE_BODY_BYTES / 4)
    : text;
}

// Commit subjects are text, not Markdown: a subject's brackets or
// backticks must not turn into links or code.
// Every ASCII punctuation character is escaped: none then starts a list,
// link, mention, entity or emphasis.
function escapeMarkdown(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, (char) => `\\${char}`);
}

// The tag's release, created (published, a prerelease when the tag has a
// "-" as in v1.2.0-rc.1) when it has none; null when the repository has
// as many releases as it may.
async function releaseFor(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord,
  tag: string,
  released: ReadonlyMap<string, string>,
): Promise<{ id: string; created: boolean } | null> {
  const found = (await deps.catalog.getReleases(repo)).find(
    (entry) => entry.tag === tag,
  );
  if (found !== undefined) return { id: found.id, created: false };
  const body = await notes(deps.env, repo, tag, run.sha, released);
  const id = [...crypto.getRandomValues(new Uint8Array(6))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const now = new Date().toISOString();
  let existing: string | undefined;
  let full = false;
  await deps.catalog.updateRelease(repo, id, (current, index) => {
    // Another call made it meanwhile: use that one.
    existing = index.find((entry) => entry.tag === tag)?.id;
    full = index.length >= MAX_RELEASES_PER_REPO;
    if (existing !== undefined || full) return current;
    return {
      id,
      tag,
      name: tag,
      body,
      draft: false,
      prerelease: tag.includes("-"),
      author: run.by,
      createdAt: now,
      publishedAt: now,
      assets: [],
    } satisfies ReleaseRecord;
  });
  if (existing !== undefined) return { id: existing, created: false };
  if (full) return null;
  return { id, created: true };
}

// Attaches one step's outputs; the name of the file attached, or why not.
async function attach(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord & { readonly id: string },
  release: string,
  step: string,
  name: string,
): Promise<{ ok: true } | { ok: false; reason: string } | null> {
  const current = await deps.catalog.getRelease(repo, release);
  if (current === null) return { ok: false, reason: "the release is gone" };
  const same = current.assets.find((asset) => asset.name === name);
  if (same?.run === run.id) return { ok: true };
  if (same !== undefined && same.run === undefined)
    return {
      ok: false,
      reason: `${name}: a file a person uploaded has that name`,
    };
  if (same === undefined && current.assets.length >= MAX_ASSETS_PER_RELEASE)
    return {
      ok: false,
      reason: `the release has ${MAX_ASSETS_PER_RELEASE} files already`,
    };
  const output = await new CiClient(deps.env.CI).output(run.id, step);
  if (output === null) return null;
  const length = Number(output.headers.get("content-length") ?? "NaN");
  let body: ReadableStream | ArrayBuffer;
  let size: number;
  if (Number.isSafeInteger(length) && length >= 0) {
    if (length > MAX_RELEASE_ASSET_BYTES) {
      await output.body?.cancel();
      return {
        ok: false,
        reason: `${name}: larger than ${MAX_RELEASE_ASSET_BYTES} bytes`,
      };
    }
    size = length;
    body =
      output.body === null
        ? new ArrayBuffer(0)
        : output.body.pipeThrough(new FixedLengthStream(length));
  } else {
    body = await output.arrayBuffer();
    size = body.byteLength;
    if (size > MAX_RELEASE_ASSET_BYTES)
      return {
        ok: false,
        reason: `${name}: larger than ${MAX_RELEASE_ASSET_BYTES} bytes`,
      };
  }
  const key = newAssetKey(repo, release, name);
  await deps.env.LFS.put(key, body, {
    httpMetadata: { contentType: "application/gzip" },
  });
  const asset: ReleaseAsset = {
    key,
    name,
    size,
    contentType: "application/gzip",
    uploadedAt: new Date().toISOString(),
    uploader: run.by,
    run: run.id,
  };
  let replaced: string | undefined;
  let refusal: string | undefined;
  try {
    await deps.catalog.updateRelease(repo, release, (latest) => {
      replaced = undefined;
      refusal = undefined;
      if (latest === null) {
        refusal = "the release is gone";
        return null;
      }
      const taken = latest.assets.find((each) => each.name === name);
      if (taken !== undefined && taken.run === undefined) {
        refusal = `${name}: a file a person uploaded has that name`;
        return latest;
      }
      const others = latest.assets.filter((each) => each.name !== name);
      if (others.length >= MAX_ASSETS_PER_RELEASE) {
        refusal = `the release has ${MAX_ASSETS_PER_RELEASE} files already`;
        return latest;
      }
      replaced = taken?.key;
      return { ...latest, assets: [...others, asset] };
    });
  } catch (error) {
    await deps.env.LFS.delete(key).catch(() => undefined);
    throw error;
  }
  if (refusal !== undefined) {
    await deps.env.LFS.delete(key).catch(() => undefined);
    return { ok: false, reason: refusal };
  }
  if (replaced !== undefined)
    await deps.env.LFS.delete(replaced).catch(() => undefined);
  return { ok: true };
}

// Which release steps of the run kept outputs a release may hold, and
// why the others cannot be attached (too large).
async function attachable(
  deps: Deps,
  run: string,
  steps: readonly string[],
): Promise<{ kept: string[]; refusals: string[] }> {
  const client = new CiClient(deps.env.CI);
  const kept: string[] = [];
  const refusals: string[] = [];
  for (const step of steps) {
    // One request per release step, a handful at most.
    // semguard: -no-await-in-loop -- few steps, and each stream is closed
    const output = await client.output(run, step);
    if (output === null) continue;
    await output.body?.cancel();
    const length = Number(output.headers.get("content-length") ?? "NaN");
    if (Number.isSafeInteger(length) && length > MAX_RELEASE_ASSET_BYTES)
      refusals.push(
        `the outputs of ${step} are larger than ${MAX_RELEASE_ASSET_BYTES} bytes`,
      );
    else kept.push(step);
  }
  return { kept, refusals };
}

// One tag's release from the run: its release steps' files.
async function releaseTag(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord & { readonly id: string },
  config: CiConfig,
  tag: string,
  released: ReadonlyMap<string, string>,
): Promise<ReleaseOutcome> {
  const steps = releaseSteps(config, `refs/tags/${tag}`);
  if (steps.length === 0)
    return { kind: "none", reason: "no step of the pipeline releases" };
  const { kept, refusals } = await attachable(deps, run.id, steps);
  if (kept.length === 0)
    return refusals.length > 0
      ? { kind: "refused", reason: refusals.join("; ") }
      : { kind: "none", reason: "the release steps kept no outputs" };
  const release = await releaseFor(deps, repo, run, tag, released);
  if (release === null)
    return {
      kind: "refused",
      reason: `the repository has ${MAX_RELEASES_PER_REPO} releases already`,
    };
  const files: string[] = [];
  for (const step of kept) {
    const name = releaseFileName(repo.name, step, tag);
    // semguard: -no-await-in-loop -- each file is written in turn
    const done = await attach(deps, repo, run, release.id, step, name);
    if (done === null) continue;
    if (done.ok) files.push(name);
    else refusals.push(done.reason);
  }
  // A release made for files none of which could be attached goes again.
  if (release.created && files.length === 0)
    await deps.catalog.updateRelease(repo, release.id, (current) =>
      current !== null && current.assets.length === 0 ? null : current,
    );
  deps.logger.info("ci.release", {
    owner: repo.owner,
    repo: repo.name,
    run: run.id,
    release: release.id,
    created: release.created,
    files: files.length,
  });
  if (files.length === 0)
    return {
      kind: refusals.length > 0 ? "refused" : "none",
      reason:
        refusals.length > 0
          ? refusals.join("; ")
          : "the release steps kept no outputs",
    };
  return {
    kind: "released",
    release: release.id,
    created: release.created,
    files,
  };
}

// Releases a passed run's outputs for each tag that names its commit, as
// the file comment says: each tag's outcome, by tag.
export async function releaseFromRun(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord,
): Promise<Map<string, ReleaseOutcome>> {
  const outcomes = new Map<string, ReleaseOutcome>();
  if (run.id === null || repo.state !== "active" || repo.archived)
    return outcomes;
  const withId = { ...run, id: run.id };
  const upstream = { ...deps, ctx: deps.ctx ?? NO_CONTEXT };
  const token = await upstreamToken(repo, "read", upstream);
  const tags: UpstreamRef[] = await listRefs(
    repo,
    token,
    ["refs/tags/"],
    upstream,
  );
  const commitOf = (ref: UpstreamRef) => ref.peeled ?? ref.oid;
  const here = tags
    .filter(
      (ref) => ref.name.startsWith("refs/tags/") && commitOf(ref) === run.sha,
    )
    .map((ref) => ref.name.slice("refs/tags/".length));
  if (here.length === 0) return outcomes;
  const config = await configAt(deps.env, repo, run.sha);
  if (config === null) return outcomes;
  // The commit each published release's tag names, for the notes.
  const releasedTags = new Set(
    (await deps.catalog.getReleases(repo))
      .filter((entry) => !entry.draft)
      .map((entry) => entry.tag),
  );
  const released = new Map<string, string>();
  for (const ref of tags) {
    const tag = ref.name.slice("refs/tags/".length);
    if (releasedTags.has(tag)) released.set(commitOf(ref), tag);
  }
  for (const tag of here)
    outcomes.set(
      tag,
      // semguard: -no-await-in-loop -- tags of one commit, each in turn
      await releaseTag(deps, repo, withId, config, tag, released),
    );
  return outcomes;
}
