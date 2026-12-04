// Issue and pull request templates: a Markdown file on the default branch
// that a new issue's or pull request's description starts from. As with
// CODEOWNERS, ore looks in .ore/, .github/, the root, then docs/, for
// ISSUE_TEMPLATE.md and PULL_REQUEST_TEMPLATE.md (or the same names in
// lower case).

import { MAX_ISSUE_BODY_BYTES, MAX_PULL_BODY_BYTES } from "../catalog/model";
import { json } from "../http";
import { loadRepo, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { resolveRefName } from "./refs";

const PLACES = [".ore/", ".github/", "", "docs/"] as const;

export interface Template {
  readonly path: string;
  readonly body: string;
}

function candidates(name: string): string[] {
  return PLACES.flatMap((place) => [
    `${place}${name}`,
    `${place}${name.toLowerCase()}`,
  ]);
}

// The first template of a kind at a commit; one larger than the
// description it would fill is skipped.
async function find(
  artifacts: ArtifactsRepo,
  commit: string,
  name: string,
  maxBytes: number,
): Promise<Template | null> {
  const paths = candidates(name);
  const files = await Promise.all(
    paths.map((path) => artifacts.readFile({ ref: commit, path })),
  );
  for (const [index, file] of files.entries()) {
    if (file === null || file.size > maxBytes) continue;
    return { path: paths[index] as string, body: await file.text() };
  }
  return null;
}

export const getTemplates: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const tip = await resolveRefName(context, repo, repo.defaultBranch);
  if (tip === null || !tip.ref.startsWith("refs/heads/"))
    return json({ issue: null, pull: null });
  const [issue, pull] = await withArtifacts(context, repo, (artifacts) =>
    Promise.all([
      find(artifacts, tip.oid, "ISSUE_TEMPLATE.md", MAX_ISSUE_BODY_BYTES),
      find(artifacts, tip.oid, "PULL_REQUEST_TEMPLATE.md", MAX_PULL_BODY_BYTES),
    ]),
  );
  return json({ issue, pull });
};
