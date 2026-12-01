// Push policy: given who is pushing, with what role, and the repository's
// branch rules, decide for every ref command whether it may go upstream.
//
// What can and cannot be enforced here: the proxy sees the command list
// (ref, old id, new id) before the packfile, so it can refuse deletes,
// refuse updates by callers below a required role, and refuse refs outside
// the allowed namespaces. It cannot tell a fast-forward from a force push:
// that needs the commit graph, and the new commits are still inside the
// packfile that has not been forwarded yet. Force-push detection is a
// later step that will parse the pack or check ancestry after the fact.

import type { RefCommand } from "./receive";
import { branchPatternMatches } from "./refs";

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
}

export interface BranchRules {
  readonly rules: readonly BranchRule[];
}

export interface PolicyInput {
  readonly role: Role;
  readonly defaultBranch: string;
  readonly rules: BranchRules;
}

export interface PolicyRejection {
  readonly ref: string;
  readonly reason: string;
}

// Only branches, tags and notes may be written. Anything else (refs/pull,
// refs/remotes, bare "refs/x") is refused: they have no meaning on a
// server and are a common way to smuggle objects past branch rules.
const WRITABLE_PREFIXES = ["refs/heads/", "refs/tags/", "refs/notes/"];

export function evaluatePush(
  commands: readonly RefCommand[],
  input: PolicyInput,
): PolicyRejection | null {
  if (!roleAtLeast(input.role, "write")) {
    return { ref: commands[0]?.ref ?? "", reason: "write access required" };
  }
  for (const command of commands) {
    if (!WRITABLE_PREFIXES.some((prefix) => command.ref.startsWith(prefix))) {
      return {
        ref: command.ref,
        reason: "only refs/heads, refs/tags and refs/notes may be pushed",
      };
    }
    if (
      command.kind === "delete" &&
      command.ref === `refs/heads/${input.defaultBranch}`
    ) {
      return {
        ref: command.ref,
        reason: "the default branch cannot be deleted",
      };
    }
    for (const rule of input.rules.rules) {
      if (!branchPatternMatches(rule.pattern, command.ref)) continue;
      if (command.kind === "delete" && !(rule.allowDelete ?? false)) {
        return {
          ref: command.ref,
          reason: `protected branch (${rule.pattern}) cannot be deleted`,
        };
      }
      const required: Role = rule.requiredRole ?? "write";
      if (!roleAtLeast(input.role, required)) {
        return {
          ref: command.ref,
          reason: `protected branch (${rule.pattern}) requires ${required} access`,
        };
      }
    }
  }
  return null;
}
