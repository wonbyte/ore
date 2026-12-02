// One run per commit of a repository: the Workflow instance id is derived
// from the namespace, the repository and the commit, so a second push of
// the same commit (to another branch, or a redelivered event) finds the
// first run instead of starting another.
export async function runId(
  namespace: string,
  artifactsName: string,
  sha: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([namespace, artifactsName, sha])),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `ci-ore-${hex.slice(0, 48)}`;
}
