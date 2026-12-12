// One thing that stands between a pull request and its merge, and how it
// reads to a person. Kept free of imports so the web UI's browser bundle
// can describe the blockers the API returns.

export type Blocker =
  | { readonly kind: "draft" }
  | { readonly kind: "conflict"; readonly paths: readonly string[] }
  | {
      readonly kind: "approvals_missing";
      readonly humans: { readonly required: number; readonly have: number };
      readonly agents: { readonly required: number; readonly have: number };
    }
  | { readonly kind: "changes_requested"; readonly by: readonly string[] }
  | {
      readonly kind: "check_failed";
      readonly check: string;
      readonly conclusion: string;
    }
  | {
      readonly kind: "check_pending";
      readonly check: string;
      readonly status: string;
    }
  | {
      readonly kind: "check_missing";
      readonly check: string;
      // Why it never will (ore/ci on an install without ore-ci).
      readonly reason?: string;
    }
  | { readonly kind: "threads_unresolved"; readonly count: number }
  | {
      readonly kind: "code_owners_missing";
      // The first files still needing an owner's approval, and how many.
      readonly files: readonly {
        readonly path: string;
        readonly owners: readonly string[];
      }[];
      readonly count: number;
    }
  | { readonly kind: "code_owners_unchecked"; readonly reason: string }
  | { readonly kind: "behind"; readonly by: number };

export function describeBlocker(blocker: Blocker): string {
  switch (blocker.kind) {
    case "draft":
      return "it is a draft; mark it ready for review first";
    case "conflict":
      return `${blocker.paths.length} file(s) changed on both branches`;
    case "approvals_missing":
      return `approvals: ${blocker.humans.have}/${blocker.humans.required} human, ${blocker.agents.have}/${blocker.agents.required} agent`;
    case "changes_requested":
      return `changes requested by ${blocker.by.join(", ")}`;
    case "check_failed":
      return `check ${blocker.check} concluded ${blocker.conclusion}`;
    case "check_pending":
      return `check ${blocker.check} is ${blocker.status}`;
    case "check_missing":
      return blocker.reason !== undefined
        ? `check ${blocker.check} will not report: ${blocker.reason}`
        : `check ${blocker.check} has not reported`;
    case "threads_unresolved":
      return `${blocker.count} unresolved thread(s)`;
    case "code_owners_missing": {
      const first = blocker.files[0];
      const named =
        first === undefined
          ? ""
          : `, such as ${first.path} (${first.owners.map((o) => `@${o}`).join(", ")})`;
      return `${blocker.count} file(s) need a code owner's approval${named}`;
    }
    case "code_owners_unchecked":
      return `code owner review cannot be checked: ${blocker.reason}`;
    case "behind":
      return `the base branch has ${blocker.by} commit(s) the head lacks; update the branch`;
  }
}
