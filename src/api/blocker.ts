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
  | { readonly kind: "check_missing"; readonly check: string }
  | { readonly kind: "threads_unresolved"; readonly count: number };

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
      return `check ${blocker.check} has not reported`;
    case "threads_unresolved":
      return `${blocker.count} unresolved thread(s)`;
  }
}
