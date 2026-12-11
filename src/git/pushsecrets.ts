// Secret scanning on push (docs/how-it-works.md, "Secret scanning"): once
// storage has applied a push, the change each created or updated ref
// carries is scanned (secretscan.ts), and a ref that brings a credential
// no writer has allowed is reverted with the guarded path's other
// violations (proxy.ts). The client is told what was found, where, and the
// page that allows it; the credential itself is never printed, logged or
// stored, only its fingerprint.
//
// A scan that fails (storage unreadable) lets the push through and logs
// git.secret_scan_failed: scanning is a safety net, and a push is never
// refused because the net could not be checked.

import type { RepoRecord } from "../catalog/model";
import type { RequestLogger } from "../log";
import type { RefCommand } from "./receive";
import { scanBudget, scanChange, type BlobReader } from "./secretscan";
import type { SecretFinding } from "./secrets";

export interface SecretScanRepo
  extends BlobReader, Pick<ArtifactsRepo, "readCommit" | "log"> {}

export interface SecretScanDeps {
  // Every fingerprint writers allowed (at most MAX_ALLOWED_SECRETS).
  allowed(): Promise<ReadonlySet<string>>;
  // The commit an annotated tag ref now names, or null.
  peel(ref: string): Promise<string | null>;
  // The commits the repository's refs named before the push (tags
  // peeled), so a push is scanned only for the commits it adds.
  tipsBefore(): Promise<readonly string[]>;
}

// Refs scanned per push; the rest of a larger push is not (logged as
// git.secret_scan_partial). The file and byte bounds hold for the push
// as a whole.
export const MAX_SCAN_REFS = 100;

// Bounds on the walk that finds what a ref's new commit adds: commits
// read along its first-parent line, and commits read back from the refs
// that existed before the push. A ref branched recently from another
// meets it within a few commits; past the bounds the scan falls back to
// diffing against the ref's old commit (or the default branch), which
// scans more, never less.
export const MAX_ADDED_CHAIN = 1000;
export const MAX_KNOWN_COMMITS = 5000;
const PARALLEL_READS = 16;

// What a ref's new commit `tip` adds to the repository, as
// `git rev-list <tip> --not --all` would before the push: "none" when
// `tip` was already reachable from a ref (nothing new to scan); else the
// nearest commit on its first-parent line that was reachable, whose tree
// the change is scanned against; or null when the walk could not tell.
export async function addedSince(
  repo: Pick<ArtifactsRepo, "readCommit">,
  tip: string,
  known: readonly string[],
): Promise<"none" | string | null> {
  const read = (hash: string) => repo.readCommit(hash).catch(() => null);
  const chain = new Map<string, number>();
  for (
    let hash: string | undefined = tip;
    hash !== undefined && chain.size < MAX_ADDED_CHAIN;
  ) {
    chain.set(hash, chain.size);
    hash = (await read(hash))?.parents[0];
  }
  // Breadth first from the old tips; once a level meets the line, the
  // level is finished (a nearer commit may sit in it) and the walk stops.
  let best: number | null = null;
  const seen = new Set<string>(known);
  let frontier = [...seen];
  while (frontier.length > 0 && best === null) {
    for (const hash of frontier) {
      const index = chain.get(hash);
      if (index !== undefined && (best === null || index < best)) best = index;
    }
    if (best !== null || seen.size >= MAX_KNOWN_COMMITS) break;
    const next: string[] = [];
    for (let at = 0; at < frontier.length; at += PARALLEL_READS) {
      const commits = await Promise.all(
        frontier.slice(at, at + PARALLEL_READS).map(read),
      );
      for (const commit of commits)
        for (const parent of commit?.parents ?? [])
          if (!seen.has(parent)) {
            seen.add(parent);
            next.push(parent);
          }
    }
    frontier = next;
  }
  if (best === null) return null;
  if (best === 0) return "none";
  return [...chain.keys()][best] as string;
}

export interface PushSecrets {
  // Each ref to revert, with the one-line reason git prints beside it.
  readonly violations: Map<string, string>;
  // Lines the client prints before the report (band 2).
  readonly messages: string[];
}

const NONE: PushSecrets = { violations: new Map(), messages: [] };

// The page that allows a finding.
export function allowUrl(
  origin: string,
  repo: Pick<RepoRecord, "owner" | "name">,
  fingerprint: string,
): string {
  return `${origin}/${repo.owner}/${repo.name}/security?allow=${fingerprint}`;
}

export async function scanPushedSecrets(
  open: () => Promise<SecretScanRepo & Disposable>,
  deps: SecretScanDeps,
  repo: Pick<RepoRecord, "owner" | "name" | "defaultBranch">,
  commands: readonly RefCommand[],
  allCommands: readonly RefCommand[],
  origin: string,
  logger: RequestLogger,
  by: string,
): Promise<PushSecrets> {
  const pending = commands.filter((command) => command.kind !== "delete");
  if (pending.length === 0) return NONE;
  const found = new Map<string, readonly SecretFinding[]>();
  try {
    // Allowed findings are left out of the scan, so they never use up its
    // bound on findings.
    const allowed = await deps.allowed();
    using handle = await open();
    const treeOf = async (oid: string): Promise<string | null> =>
      (await handle.readCommit(oid))?.treeHash ?? null;
    // A new ref is compared with the default branch as it was before the
    // push, so a branch carries only its own change.
    const defaultRef = `refs/heads/${repo.defaultBranch}`;
    const defaultBefore = allCommands.find(
      (command) => command.ref === defaultRef,
    );
    let defaultTree: string | null | undefined;
    const baseForCreate = async (): Promise<string | null> => {
      if (defaultTree !== undefined) return defaultTree;
      if (defaultBefore !== undefined)
        defaultTree =
          defaultBefore.kind === "create"
            ? null
            : await treeOf(defaultBefore.oldOid);
      else
        defaultTree =
          (await handle.log({ ref: repo.defaultBranch, limit: 1 }))[0]
            ?.treeHash ?? null;
      return defaultTree;
    };
    const budget = scanBudget();
    // Without the old tips every change is scanned against its old base.
    const known = await deps.tipsBefore().catch(() => []);
    let complete = pending.length <= MAX_SCAN_REFS;
    for (const command of pending.slice(0, MAX_SCAN_REFS)) {
      // An annotated tag is scanned as the commit it names. Storage reads
      // a tag object as a commit with an error rather than null; peeling
      // still has to find a commit, so a real failure is not hidden.
      let tip: string | null = command.newOid;
      let newTree = await treeOf(command.newOid).catch(() => null);
      if (newTree === null) {
        tip = await deps.peel(command.ref);
        newTree = tip === null ? null : await treeOf(tip);
      }
      if (newTree === null || tip === null) {
        complete = false;
        continue;
      }
      // Only what the push adds is scanned: a ref moved or created at a
      // commit some ref already reached brings nothing new, whatever its
      // tree holds that the default branch no longer does.
      const since = await addedSince(handle, tip, known);
      if (since === "none") continue;
      const sinceTree = since === null ? null : await treeOf(since);
      const oldTree =
        sinceTree ??
        (command.kind === "update"
          ? ((await treeOf(command.oldOid)) ?? (await baseForCreate()))
          : await baseForCreate());
      const result = await scanChange(
        handle,
        oldTree,
        newTree,
        allowed,
        budget,
      );
      if (!result.complete) complete = false;
      if (result.findings.length > 0) found.set(command.ref, result.findings);
    }
    if (!complete)
      logger.info("git.secret_scan_partial", {
        owner: repo.owner,
        repo: repo.name,
        refs: pending.length,
      });
  } catch (error) {
    logger.error("git.secret_scan_failed", {
      owner: repo.owner,
      repo: repo.name,
      message: error instanceof Error ? error.message : String(error),
    });
    return NONE;
  }
  if (found.size === 0) return NONE;

  const violations = new Map<string, string>();
  const shown = new Map<string, SecretFinding>();
  for (const [ref, findings] of found) {
    const blocking = findings;
    const first = blocking[0];
    if (first === undefined) continue;
    for (const finding of blocking) shown.set(finding.fingerprint, finding);
    const more = blocking.length > 1 ? ` and ${blocking.length - 1} more` : "";
    violations.set(
      ref,
      `secret found: ${first.label} in ${first.path}:${first.line}${more}; remove it, or allow it at ${allowUrl(origin, repo, first.fingerprint)}`,
    );
  }
  if (violations.size === 0) return NONE;

  logger.warn("git.secret_push_blocked", {
    owner: repo.owner,
    repo: repo.name,
    by,
    refs: [...violations.keys()],
    findings: [...shown.values()].map((finding) => ({
      kind: finding.kind,
      path: finding.path,
      line: finding.line,
      fingerprint: finding.fingerprint,
    })),
  });
  const messages = [
    `ore: this push adds ${shown.size === 1 ? "a secret" : `${shown.size} secrets`}, so it was not accepted:`,
    ...[...shown.values()].map(
      (finding) =>
        `  ${finding.label} in ${finding.path}:${finding.line} (${finding.fingerprint})`,
    ),
    "Remove each from the commits (rewrite them, then push again), and revoke it: a pushed secret is a leaked one.",
    "If one is not a secret (a test fixture, a revoked key), a writer can allow it:",
    ...[...shown.values()].map(
      (finding) => `  ${allowUrl(origin, repo, finding.fingerprint)}`,
    ),
  ];
  return { violations, messages };
}
