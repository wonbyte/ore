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
}

// Refs scanned per push; the rest of a larger push is not (logged as
// git.secret_scan_partial). The file and byte bounds hold for the push
// as a whole.
export const MAX_SCAN_REFS = 100;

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
    let complete = pending.length <= MAX_SCAN_REFS;
    for (const command of pending.slice(0, MAX_SCAN_REFS)) {
      // An annotated tag is scanned as the commit it names. Storage reads
      // a tag object as a commit with an error rather than null; peeling
      // still has to find a commit, so a real failure is not hidden.
      let newTree = await treeOf(command.newOid).catch(() => null);
      if (newTree === null) {
        const peeled = await deps.peel(command.ref);
        newTree = peeled === null ? null : await treeOf(peeled);
      }
      if (newTree === null) {
        complete = false;
        continue;
      }
      const oldTree =
        command.kind === "update"
          ? ((await treeOf(command.oldOid)) ?? (await baseForCreate()))
          : await baseForCreate();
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
