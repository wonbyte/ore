// Releases from tags: when a tag's run passes, the outputs of its release
// steps ("release": true in .ore/ci.json) become files of the tag's
// release, which this creates when the tag has none. Notes list the
// commits since the previous release's tag. A later run of the same tag
// replaces the files a run built, never one a person uploaded; a file of
// this run already attached is left alone, so a repeated callback, or
// asking again, does nothing twice.
//
// The callback calls this for a passed run of a tag (src/ci/callback.ts);
// a writer can ask again from the run (POST .../ci/runs/:id/release).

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
import type { RequestLogger } from "../log";
import { CiClient } from "./client";
import { CI_CONFIG_PATH, parseCiConfig, releaseSteps } from "./config";
import { MAX_CI_CONFIG_BYTES } from "./config";

// The most commits the notes list.
const MAX_NOTE_COMMITS = 50;

interface Deps {
  readonly env: Env;
  readonly catalog: Catalog;
  readonly logger: RequestLogger;
}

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
export function releaseFileName(
  repo: string,
  step: string,
  tag: string,
): string {
  return `${repo}-${step}-${tag.replaceAll("/", "-")}.tar.gz`.slice(-128);
}

// The release steps of the pipeline at the run's commit, for its tag.
async function stepsOf(
  env: Env,
  repo: RepoRecord,
  run: CiRunRecord,
): Promise<string[]> {
  using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
  const file = await artifacts.readFile({ ref: run.sha, path: CI_CONFIG_PATH });
  if (file === null || file.size > MAX_CI_CONFIG_BYTES) return [];
  const parsed = parseCiConfig(await file.text());
  return parsed.ok ? releaseSteps(parsed.config, run.ref) : [];
}

// The commits after the previous release's tag up to `sha`, newest first,
// as Markdown: one line per commit, its subject and short id.
async function notes(
  env: Env,
  catalog: Catalog,
  repo: RepoRecord,
  tag: string,
  sha: string,
): Promise<string> {
  using artifacts = await env.ARTIFACTS.get(repo.artifactsName);
  const previous = (await catalog.getReleases(repo)).find(
    (entry) => entry.tag !== tag && !entry.draft,
  );
  let stop: string | undefined;
  if (previous !== undefined) {
    try {
      stop = (
        await artifacts.log({ ref: `refs/tags/${previous.tag}`, limit: 1 })
      )[0]?.hash;
    } catch {
      // Its tag is gone: list from the start.
    }
  }
  const log = await artifacts.log({ ref: sha, limit: MAX_NOTE_COMMITS + 1 });
  const lines: string[] = [];
  let more = false;
  for (const commit of log) {
    if (commit.hash === stop) break;
    if (lines.length === MAX_NOTE_COMMITS) {
      more = true;
      break;
    }
    const subject = (commit.message.split("\n")[0] ?? "").trim().slice(0, 200);
    lines.push(`- ${escapeMarkdown(subject)} (${commit.hash.slice(0, 7)})`);
  }
  const heading =
    previous !== undefined && stop !== undefined
      ? `Changes since ${previous.tag}:`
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
function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>#|!]/g, (char) => `\\${char}`);
}

// The tag's release, created (published, a prerelease when the tag has a
// "-" as in v1.2.0-rc.1) when it has none; null when the repository has
// as many releases as it may.
async function releaseFor(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord,
  tag: string,
): Promise<{ id: string; created: boolean } | null> {
  const found = (await deps.catalog.getReleases(repo)).find(
    (entry) => entry.tag === tag,
  );
  if (found !== undefined) return { id: found.id, created: false };
  const body = await notes(deps.env, deps.catalog, repo, tag, run.sha);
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

// Releases a passed run's outputs, as the file comment says.
export async function releaseFromRun(
  deps: Deps,
  repo: RepoRecord,
  run: CiRunRecord,
): Promise<ReleaseOutcome> {
  if (!run.ref.startsWith("refs/tags/"))
    return { kind: "none", reason: "the run is not a tag's" };
  if (run.id === null) return { kind: "none", reason: "the run never ran" };
  const withId = { ...run, id: run.id };
  const tag = run.ref.slice("refs/tags/".length);
  const steps = await stepsOf(deps.env, repo, run);
  if (steps.length === 0)
    return { kind: "none", reason: "no step of the pipeline releases" };
  // Which release steps kept outputs, before making a release for none.
  const client = new CiClient(deps.env.CI);
  const kept: string[] = [];
  for (const step of steps) {
    // One request per step, at most the pipeline's step count.
    // semguard: -no-await-in-loop -- few steps, and each stream is closed
    const output = await client.output(withId.id, step);
    if (output !== null) {
      await output.body?.cancel();
      kept.push(step);
    }
  }
  if (kept.length === 0)
    return { kind: "none", reason: "the release steps kept no outputs" };
  const release = await releaseFor(deps, repo, run, tag);
  if (release === null)
    return {
      kind: "refused",
      reason: `the repository has ${MAX_RELEASES_PER_REPO} releases already`,
    };
  const files: string[] = [];
  const refusals: string[] = [];
  for (const step of kept) {
    const name = releaseFileName(repo.name, step, tag);
    // semguard: -no-await-in-loop -- each file is written in turn
    const done = await attach(deps, repo, withId, release.id, step, name);
    if (done === null) continue;
    if (done.ok) files.push(name);
    else refusals.push(done.reason);
  }
  deps.logger.info("ci.release", {
    owner: repo.owner,
    repo: repo.name,
    run: withId.id,
    release: release.id,
    created: release.created,
    files: files.length,
  });
  if (files.length === 0 && refusals.length > 0)
    return { kind: "refused", reason: refusals.join("; ") };
  return {
    kind: "released",
    release: release.id,
    created: release.created,
    files,
  };
}
