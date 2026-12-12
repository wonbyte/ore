// Push policy: given who is pushing, with what role, and the repository's
// rules, decide for every ref command whether it may go upstream.
//
// Two kinds of check:
//
// Before forwarding, from the command list alone (ref, old id, new id):
// refuse refs outside the allowed namespaces, deletes of protected
// branches and of the default branch, updates by callers below a rule's
// required role, and moves or deletes of protected tags.
//
// After Artifacts has applied the push, for updates to protected branches:
// whether the update was a fast-forward. That needs the commit graph, and
// the new commits are inside the packfile until it has been forwarded, so
// the proxy forwards first, then walks the new tip's ancestry through
// Artifacts; a force push to a protected branch is reverted upstream and
// reported to the client as refused (see src/git/proxy.ts). This module
// only says which commands need that check.

import type { RefCommand } from "./receive";
import { branchPatternMatches, tagPatternMatches } from "./refs";

// Ordered: each role includes the ones before it.
export type Role = "none" | "read" | "write" | "admin";

const ROLE_RANK: Record<Role, number> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
};

export function roleAtLeast(role: Role, required: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function minRole(a: Role, b: Role): Role {
  return ROLE_RANK[a] <= ROLE_RANK[b] ? a : b;
}

export interface BranchRule {
  // "main", "release/*" or "*".
  readonly pattern: string;
  // Role needed to update or create a matching branch. Defaults to write.
  readonly requiredRole?: "write" | "admin";
  // Whether a matching branch may be deleted at all. Defaults to false.
  readonly allowDelete?: boolean;
  // Whether a matching branch accepts non-fast-forward updates (force
  // pushes). Defaults to false: a protected branch keeps its history.
  readonly allowForcePush?: boolean;
  // Whether a pull request into a matching branch may merge only once the
  // CI run for its head commit has passed. Defaults to false. Pushes are
  // not checked: require admin for pushes to keep merges the only way in.
  // Shorthand for requiredChecks containing "ore/ci".
  readonly requireCiPass?: boolean;
  // Checks that must have passed for the head commit before a pull
  // request merges. "ore/ci" is ore's own pipeline; others are posted
  // through the checks API as "<login>/<name>" (a later slice).
  readonly requiredChecks?: readonly string[];
  // Approvals a pull request needs from current (non-stale) reviews:
  // from human users and from agent users, counted separately. A human
  // rule cannot be met by an agent's approval, nor the reverse.
  readonly requiredApprovals?: {
    readonly humans?: number;
    readonly agents?: number;
  };
  // Whether every review thread must be resolved before merging.
  readonly requireResolvedThreads?: boolean;
  // Whether an approval stops counting once the head branch moves past
  // the commit it reviewed. Defaults to true.
  readonly dismissStaleApprovals?: boolean;
  // Whether each changed file with owners in the base branch's CODEOWNERS
  // needs an approval from one of them (src/git/codeowners.ts).
  readonly requireCodeOwnerReview?: boolean;
  // Whether the head branch must have every commit of the base branch
  // (be up to date) before a pull request merges.
  readonly requireUpToDate?: boolean;
  // Whether pull requests into a matching branch merge through its merge
  // queue (src/api/queue.ts): one at a time, each tested by CI as it will
  // land, on top of the branch as it is. The merge route then refuses;
  // auto-merge puts a pull request in the queue.
  readonly mergeQueue?: boolean;
  // With mergeQueue: how many pull requests the queue may test together
  // (2 to MAX_QUEUE_BATCH). The first in line merges the next ones on top
  // of its own merge commit, CI tests the last commit of that chain, and
  // a pass lands them all with one move of the branch. A failure tests
  // the first half; a half that passes lands, and the rest are tested
  // again on the new tip, so a failing pull request ends up tested alone
  // and leaves the line.
  readonly mergeQueueBatch?: number;
  // With mergeQueue: the role that may put a pull request into the queue
  // and have it land, when that is less than requiredRole. Only "write":
  // a writer (an agent with a write token among them) queues its own
  // pull requests, and the queue merges them once the rule's other
  // conditions hold. A rule with it must ask for at least one human
  // approval and dismiss stale approvals (setBranchRules refuses it
  // otherwise), and an approval from the party of the writer who queued
  // (an agent and its owner are one) does not count towards it. Pushes
  // and merges by hand still need requiredRole.
  readonly queueRole?: "write";
}

// The most pull requests one merge queue test may hold.
export const MAX_QUEUE_BATCH = 10;

// What the rules matching one branch demand of a pull request into it,
// the strictest of each: the largest approval counts, the union of the
// required checks, resolved threads and code owner review if any rule asks, stale approvals
// dismissed unless every matching rule keeps them.
export interface MergeRequirements {
  readonly humans: number;
  readonly agents: number;
  readonly checks: readonly string[];
  readonly resolvedThreads: boolean;
  readonly dismissStale: boolean;
  readonly codeOwners: boolean;
  readonly upToDate: boolean;
  readonly queue: boolean;
  // How many pull requests one queue test may hold: 1 unless a rule
  // asks for batches (the largest batch of the matching rules).
  readonly queueBatch: number;
}

export function mergeRequirements(
  rules: BranchRules,
  ref: string,
): MergeRequirements {
  const matching = rules.rules.filter((rule) =>
    branchPatternMatches(rule.pattern, ref),
  );
  const checks = new Set<string>();
  let humans = 0;
  let agents = 0;
  let resolvedThreads = false;
  let codeOwners = false;
  let upToDate = false;
  let queue = false;
  let queueBatch = 1;
  let keepStale = matching.length > 0;
  for (const rule of matching) {
    if (rule.requireCiPass === true) checks.add("ore/ci");
    for (const check of rule.requiredChecks ?? []) checks.add(check);
    humans = Math.max(humans, rule.requiredApprovals?.humans ?? 0);
    agents = Math.max(agents, rule.requiredApprovals?.agents ?? 0);
    if (rule.requireResolvedThreads === true) resolvedThreads = true;
    if (rule.requireCodeOwnerReview === true) codeOwners = true;
    if (rule.requireUpToDate === true) upToDate = true;
    if (rule.mergeQueue === true) {
      queue = true;
      queueBatch = Math.max(
        queueBatch,
        Math.min(rule.mergeQueueBatch ?? 1, MAX_QUEUE_BATCH),
      );
    }
    if (rule.dismissStaleApprovals !== false) keepStale = false;
  }
  return {
    humans,
    agents,
    checks: [...checks].sort(),
    resolvedThreads,
    dismissStale: !keepStale,
    codeOwners,
    upToDate,
    queue,
    queueBatch,
  };
}

export interface TagRule {
  // "v1.0", "release/*" or "*".
  readonly pattern: string;
  // Role needed to create a matching tag. Defaults to write.
  readonly requiredRole?: "write" | "admin";
  // Whether a matching tag may be moved to another commit. Defaults to
  // false: a protected tag is immutable once created.
  readonly allowUpdate?: boolean;
  // Whether a matching tag may be deleted. Defaults to false.
  readonly allowDelete?: boolean;
}

export interface BranchRules {
  readonly rules: readonly BranchRule[];
  readonly tagRules?: readonly TagRule[];
}

export interface PolicyInput {
  readonly role: Role;
  readonly defaultBranch: string;
  readonly rules: BranchRules;
  // The merge queue landing a pull request for the writer who queued it:
  // a rule's queueRole stands in for its requiredRole, for updates only.
  readonly queued?: boolean;
  // A token restricted to actions (PatRecord.actions): it writes only
  // branches that no branch rule protects, never tags or notes.
  readonly unprotectedOnly?: boolean;
}

// Only branches, tags and notes may be written. Anything else (refs/pull,
// refs/remotes, bare "refs/x") is refused: they have no meaning on a
// server and are a common way to smuggle objects past branch rules.
const WRITABLE_PREFIXES = ["refs/heads/", "refs/tags/", "refs/notes/"];

// Every refused command with its reason, so a non-atomic push can go on
// without them. A caller below write access has every command refused.
export function refusedCommands(
  commands: readonly RefCommand[],
  input: PolicyInput,
): Map<string, string> {
  const refused = new Map<string, string>();
  if (!roleAtLeast(input.role, "write")) {
    for (const command of commands)
      refused.set(command.ref, "write access required");
    return refused;
  }
  for (const command of commands) {
    const reason = refuseCommand(command, input);
    if (reason !== null) refused.set(command.ref, reason);
  }
  return refused;
}

function refuseCommand(command: RefCommand, input: PolicyInput): string | null {
  if (!WRITABLE_PREFIXES.some((prefix) => command.ref.startsWith(prefix))) {
    return "only refs/heads, refs/tags and refs/notes may be pushed";
  }
  if (input.unprotectedOnly === true) {
    if (!command.ref.startsWith("refs/heads/"))
      return "this token may write branches only";
    const rule = input.rules.rules.find((candidate) =>
      branchPatternMatches(candidate.pattern, command.ref),
    );
    if (rule !== undefined)
      return `protected branch (${rule.pattern}): this token may write only branches no rule protects`;
  }

  if (
    command.kind === "delete" &&
    command.ref === `refs/heads/${input.defaultBranch}`
  ) {
    return "the default branch cannot be deleted";
  }
  for (const rule of input.rules.rules) {
    if (!branchPatternMatches(rule.pattern, command.ref)) continue;
    if (command.kind === "delete" && !(rule.allowDelete ?? false)) {
      return `protected branch (${rule.pattern}) cannot be deleted`;
    }
    const required: Role =
      input.queued === true &&
      command.kind === "update" &&
      rule.queueRole !== undefined
        ? minRole(rule.requiredRole ?? "write", rule.queueRole)
        : (rule.requiredRole ?? "write");
    if (!roleAtLeast(input.role, required)) {
      return `protected branch (${rule.pattern}) requires ${required} access`;
    }
  }
  for (const rule of input.rules.tagRules ?? []) {
    if (!tagPatternMatches(rule.pattern, command.ref)) continue;
    const required: Role = rule.requiredRole ?? "write";
    if (!roleAtLeast(input.role, required)) {
      return `protected tag (${rule.pattern}) requires ${required} access`;
    }
    if (command.kind === "update" && !(rule.allowUpdate ?? false)) {
      return `protected tag (${rule.pattern}) cannot be moved`;
    }
    if (command.kind === "delete" && !(rule.allowDelete ?? false)) {
      return `protected tag (${rule.pattern}) cannot be deleted`;
    }
  }
  return null;
}

export interface FastForwardCheck {
  readonly command: RefCommand;
  // The rule that demands the check, for the rejection message.
  readonly pattern: string;
}

// The updates that must be fast-forwards: updates (not creates, not
// deletes) to branches matched by any rule that does not allow force
// pushes. As everywhere in this module, when several rules match the
// strictest wins: a broad "*" rule with allowForcePush does not switch
// protection off for a narrower rule without it.
export function fastForwardChecks(
  commands: readonly RefCommand[],
  rules: BranchRules,
): FastForwardCheck[] {
  const checks: FastForwardCheck[] = [];
  for (const command of commands) {
    if (command.kind !== "update") continue;
    const strict = rules.rules.filter(
      (candidate) =>
        branchPatternMatches(candidate.pattern, command.ref) &&
        !(candidate.allowForcePush ?? false),
    );
    if (strict.length > 0) {
      // Prefer the most specific pattern in the message: an exact name
      // over a prefix over "*".
      const named =
        strict.find((rule) => !rule.pattern.endsWith("*")) ??
        strict.find((rule) => rule.pattern !== "*") ??
        strict[0];
      if (named !== undefined) checks.push({ command, pattern: named.pattern });
    }
  }
  return checks;
}
