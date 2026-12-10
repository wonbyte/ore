// The pure half of mirroring (mirror.ts): validating a mirror URL and
// writing the mirror step's command. No Worker bindings, so ore-ci's Node
// tests run the command for real.

// A mirror URL: HTTPS, no credentials or query in it, nothing a shell
// would treat specially. Returns the reason it is refused, or null.
export function mirrorUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "url must be an https URL of a git remote";
  }
  if (parsed.protocol !== "https:")
    return "url must be an https URL of a git remote";
  if (parsed.username !== "" || parsed.password !== "")
    return "url must not hold credentials; put the token in a repository secret";
  if (parsed.search !== "" || parsed.hash !== "")
    return "url must not have a query or fragment";
  if (!/^[A-Za-z0-9._~:/@-]+$/.test(url) || url.length > 300)
    return "url has characters a git remote URL should not need";
  return null;
}

// A word for the POSIX shell that the shell reads back unchanged: single
// quotes, each embedded quote closed, escaped and reopened. A valid ref
// name may still hold $ ` " ' ; | & ( ), so every ref goes through this.
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// The mirror step's command. ARTIFACTS_REMOTE and ARTIFACTS_TOKEN come
// from the runner (sourceControl); the token secret is an environment
// variable named after the secret. Both tokens travel in extra headers,
// never in a URL or on a command line that a log could show.
export function mirrorCommand(
  url: string,
  tokenSecret: string,
  deletedRefs: readonly string[],
): string {
  const header = (value: string) => `-c http.extraHeader="${value}"`;
  const lines = [
    "set -eu",
    `git ${header("Authorization: Bearer $ARTIFACTS_TOKEN")} clone --quiet --mirror "$ARTIFACTS_REMOTE" /tmp/ore-mirror`,
    "cd /tmp/ore-mirror",
    `auth="Authorization: Basic $(printf 'x-access-token:%s' "$${tokenSecret}" | base64 | tr -d '\\n')"`,
    `git ${header("$auth")} push --porcelain '${url}' '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*'`,
  ];
  for (const ref of deletedRefs) {
    // A ref the mirror never had is not an error. The name comes from a
    // pusher, so it is quoted for the shell, never interpolated raw.
    const quoted = shellQuote(ref);
    lines.push(
      `git ${header("$auth")} push --porcelain '${url}' ${shellQuote(`:${ref}`)} || printf '%s was not on the mirror\\n' ${quoted}`,
    );
  }
  return lines.join("\n");
}
