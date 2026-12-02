// One run per commit of a repository, for branches and for tags: the
// Workflow instance id is derived from the namespace, the repository, the
// commit and whether the ref is a branch or a tag. A second push of the
// same commit to another branch (or a redelivered event) finds the first
// run; tagging a commit that ran on a branch starts the tag's own run.
export type RunKind = "branch" | "tag";

export function runKind(ref: string): RunKind {
  return ref.startsWith("refs/tags/") ? "tag" : "branch";
}

export async function runId(
  namespace: string,
  artifactsName: string,
  sha: string,
  kind: RunKind,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([namespace, artifactsName, sha, kind]),
    ),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `ci-ore-${hex.slice(0, 48)}`;
}
