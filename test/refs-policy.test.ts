import { describe, expect, it } from "vitest";
import {
  fastForwardChecks,
  minRole,
  refusedCommands,
  roleAtLeast,
} from "../src/git/policy";
import {
  branchPatternMatches,
  isValidBranchName,
  isValidBranchPattern,
  isValidRefName,
  tagPatternMatches,
  ZERO_OID,
} from "../src/git/refs";
import type { RefCommand } from "../src/git/receive";

// The first refused command of a push, or null: what git shows first.
function firstRefusal(
  commands: readonly RefCommand[],
  input: Parameters<typeof refusedCommands>[1],
): { ref: string; reason: string } | null {
  const first = refusedCommands(commands, input).entries().next();
  return first.done ? null : { ref: first.value[0], reason: first.value[1] };
}

const A = "a".repeat(40);
const B = "b".repeat(40);

function cmd(ref: string, oldOid: string, newOid: string): RefCommand {
  const kind =
    oldOid === ZERO_OID ? "create" : newOid === ZERO_OID ? "delete" : "update";
  return { ref, oldOid, newOid, kind };
}

describe("ref names", () => {
  it("accepts ordinary refs and rejects what check-ref-format rejects", () => {
    expect(isValidRefName("refs/heads/main")).toBe(true);
    expect(isValidRefName("refs/tags/v1.0")).toBe(true);
    expect(isValidRefName("refs/heads/feature/x-y_z")).toBe(true);
    for (const bad of [
      "main",
      "refs/heads/",
      "refs/heads/a..b",
      "refs/heads/.hidden",
      "refs/heads/x.lock",
      "refs/heads/a b",
      "refs/heads/a~b",
      "refs/heads/a^b",
      "refs/heads/a:b",
      "refs/heads/a?b",
      "refs/heads/a*b",
      "refs/heads/a[b",
      "refs/heads/a\\b",
      "refs/heads/a//b",
      "refs/heads/@{x}",
      "refs/heads/x\u0007",
    ]) {
      expect(isValidRefName(bad), bad).toBe(false);
    }
  });

  it("validates branch names and patterns", () => {
    expect(isValidBranchName("main")).toBe(true);
    expect(isValidBranchName("refs/heads/main")).toBe(false);
    expect(isValidBranchPattern("release/*")).toBe(true);
    expect(isValidBranchPattern("*")).toBe(true);
    expect(isValidBranchPattern("rel*")).toBe(false);
    expect(branchPatternMatches("release/*", "refs/heads/release/1.2")).toBe(
      true,
    );
    expect(branchPatternMatches("release/*", "refs/heads/release")).toBe(false);
    expect(branchPatternMatches("main", "refs/tags/main")).toBe(false);
    expect(branchPatternMatches("*", "refs/heads/anything")).toBe(true);
  });
});

describe("roles", () => {
  it("orders none < read < write < admin", () => {
    expect(roleAtLeast("write", "read")).toBe(true);
    expect(roleAtLeast("read", "write")).toBe(false);
    expect(minRole("admin", "read")).toBe("read");
    expect(minRole("none", "admin")).toBe("none");
  });
});

describe("push policy", () => {
  const base = { defaultBranch: "main", rules: { rules: [] } };

  it("requires write access", () => {
    expect(
      firstRefusal([cmd("refs/heads/x", ZERO_OID, A)], {
        ...base,
        role: "read",
      }),
    ).toMatchObject({ reason: /write access/ });
    expect(
      firstRefusal([cmd("refs/heads/x", ZERO_OID, A)], {
        ...base,
        role: "write",
      }),
    ).toBeNull();
  });

  it("refuses refs outside heads, tags and notes", () => {
    expect(
      firstRefusal([cmd("refs/pull/1/head", ZERO_OID, A)], {
        ...base,
        role: "admin",
      }),
    ).toMatchObject({ ref: "refs/pull/1/head" });
    expect(
      firstRefusal([cmd("refs/notes/commits", ZERO_OID, A)], {
        ...base,
        role: "write",
      }),
    ).toBeNull();
  });

  it("never lets the default branch be deleted", () => {
    expect(
      firstRefusal([cmd("refs/heads/main", A, ZERO_OID)], {
        ...base,
        role: "admin",
      }),
    ).toMatchObject({ reason: /default branch/ });
  });

  it("applies branch rules by pattern, role and delete permission", () => {
    const rules = {
      rules: [
        { pattern: "main", requiredRole: "admin" as const },
        { pattern: "release/*", allowDelete: true },
      ],
    };
    expect(
      firstRefusal([cmd("refs/heads/main", A, B)], {
        defaultBranch: "main",
        rules,
        role: "write",
      }),
    ).toMatchObject({ reason: /requires admin/ });
    expect(
      firstRefusal([cmd("refs/heads/main", A, B)], {
        defaultBranch: "main",
        rules,
        role: "admin",
      }),
    ).toBeNull();
    expect(
      firstRefusal([cmd("refs/heads/release/1", A, ZERO_OID)], {
        defaultBranch: "main",
        rules,
        role: "write",
      }),
    ).toBeNull();
    expect(
      firstRefusal(
        [cmd("refs/heads/release/1", A, B), cmd("refs/heads/topic", A, B)],
        { defaultBranch: "main", rules, role: "write" },
      ),
    ).toBeNull();
    const protectedTopic = { rules: [{ pattern: "topic" }] };
    expect(
      firstRefusal([cmd("refs/heads/topic", A, ZERO_OID)], {
        defaultBranch: "main",
        rules: protectedTopic,
        role: "admin",
      }),
    ).toMatchObject({ reason: /cannot be deleted/ });
  });
});

describe("force-push and tag policy", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const Z = "0".repeat(40);
  const command = (
    ref: string,
    oldOid: string,
    newOid: string,
  ): RefCommand => ({
    ref,
    oldOid,
    newOid,
    kind: oldOid === Z ? "create" : newOid === Z ? "delete" : "update",
  });

  it("asks for a fast-forward check only on protected branch updates", () => {
    const rules = {
      rules: [
        { pattern: "main" },
        { pattern: "release/*", allowForcePush: true },
      ],
    };
    const checks = fastForwardChecks(
      [
        command("refs/heads/main", A, B),
        command("refs/heads/main2", A, B),
        command("refs/heads/release/1", A, B),
        command("refs/heads/new", Z, B),
        command("refs/tags/v1", A, B),
      ],
      rules,
    );
    expect(checks.map((check) => check.command.ref)).toEqual([
      "refs/heads/main",
    ]);
    expect(checks[0]?.pattern).toBe("main");
  });

  it("protects tags: create by role, no moves or deletes unless allowed", () => {
    const immutable = {
      defaultBranch: "main",
      rules: { rules: [], tagRules: [{ pattern: "*" }] },
    };
    expect(
      firstRefusal([command("refs/tags/v1", Z, A)], {
        ...immutable,
        role: "write",
      }),
    ).toBeNull();
    expect(
      firstRefusal([command("refs/tags/v1", A, B)], {
        ...immutable,
        role: "admin",
      }),
    ).toMatchObject({ reason: /cannot be moved/ });
    expect(
      firstRefusal([command("refs/tags/v1", A, Z)], {
        ...immutable,
        role: "admin",
      }),
    ).toMatchObject({ reason: /cannot be deleted/ });
    const relaxed = {
      defaultBranch: "main",
      rules: {
        rules: [],
        tagRules: [
          {
            pattern: "release/*",
            allowUpdate: true,
            allowDelete: true,
            requiredRole: "admin" as const,
          },
        ],
      },
    };
    expect(
      firstRefusal([command("refs/tags/release/1", A, B)], {
        ...relaxed,
        role: "write",
      }),
    ).toMatchObject({ reason: /requires admin/ });
    expect(
      firstRefusal(
        [
          command("refs/tags/release/1", A, B),
          command("refs/tags/release/2", A, Z),
        ],
        { ...relaxed, role: "admin" },
      ),
    ).toBeNull();
    // Tags outside any rule stay free.
    expect(
      firstRefusal([command("refs/tags/scratch", A, Z)], {
        ...relaxed,
        role: "write",
      }),
    ).toBeNull();
  });

  it("matches tag patterns like branch patterns", () => {
    expect(tagPatternMatches("v1.0", "refs/tags/v1.0")).toBe(true);
    expect(tagPatternMatches("release/*", "refs/tags/release/2")).toBe(true);
    expect(tagPatternMatches("*", "refs/heads/main")).toBe(false);
  });
});

describe("force-push rule precedence", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const update: RefCommand = {
    ref: "refs/heads/main",
    oldOid: A,
    newOid: B,
    kind: "update",
  };

  it("lets the strictest matching rule win and names the most specific one", () => {
    const broadFirst = {
      rules: [{ pattern: "*", allowForcePush: true }, { pattern: "main" }],
    };
    expect(
      fastForwardChecks([update], broadFirst).map((check) => check.pattern),
    ).toEqual(["main"]);
    const prefixOnly = {
      rules: [{ pattern: "*", allowForcePush: true }, { pattern: "release/*" }],
    };
    expect(
      fastForwardChecks(
        [{ ...update, ref: "refs/heads/release/1" }],
        prefixOnly,
      ).map((check) => check.pattern),
    ).toEqual(["release/*"]);
    const allAllow = {
      rules: [
        { pattern: "*", allowForcePush: true },
        { pattern: "main", allowForcePush: true },
      ],
    };
    expect(fastForwardChecks([update], allAllow)).toEqual([]);
  });
});

describe("per-command refusals", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const Z = "0".repeat(40);
  it("names every refused command with its own reason", () => {
    const rules = {
      rules: [{ pattern: "main", requiredRole: "admin" as const }],
    };
    const refused = refusedCommands(
      [
        { ref: "refs/heads/main", oldOid: A, newOid: B, kind: "update" },
        { ref: "refs/heads/topic", oldOid: Z, newOid: B, kind: "create" },
        { ref: "refs/pull/1", oldOid: Z, newOid: B, kind: "create" },
      ],
      { role: "write", defaultBranch: "main", rules },
    );
    expect([...refused.entries()]).toEqual([
      ["refs/heads/main", "protected branch (main) requires admin access"],
      [
        "refs/pull/1",
        "only refs/heads, refs/tags and refs/notes may be pushed",
      ],
    ]);
    const reader = refusedCommands(
      [{ ref: "refs/heads/topic", oldOid: Z, newOid: B, kind: "create" }],
      { role: "read", defaultBranch: "main", rules },
    );
    expect([...reader.values()]).toEqual(["write access required"]);
  });
});
