// Issue and pull request templates: a Markdown file on the default branch
// that a new issue's or pull request's description starts from. As with
// CODEOWNERS, ore looks in .ore/, .github/, the root, then docs/, for
// ISSUE_TEMPLATE.md and PULL_REQUEST_TEMPLATE.md (or the same names in
// lower case).

import { MAX_ISSUE_BODY_BYTES, MAX_PULL_BODY_BYTES } from "../catalog/model";
import { artifactsErrorCode } from "../artifacts/errors";
import { json } from "../http";
import { loadRepo, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { resolveRefName } from "./refs";

const PLACES = ["", ".ore", ".github", "docs"] as const;
const ORDER = [".ore", ".github", "", "docs"] as const;

export interface Template {
  readonly path: string;
  readonly body: string;
}

type Entries = readonly ArtifactsTreeEntry[];

// The first template of a kind, a regular file under its name in upper or
// lower case; one larger than the description it would fill (or than
// storage hands over) is skipped, as are symbolic links.
async function find(
  artifacts: ArtifactsRepo,
  trees: ReadonlyMap<string, Entries>,
  name: string,
  maxBytes: number,
): Promise<Template | null> {
  for (const place of ORDER) {
    const entries = trees.get(place);
    if (entries === undefined) continue;
    for (const wanted of [name, name.toLowerCase()]) {
      const entry = entries.find(
        (e) =>
          e.name === wanted && (e.mode === "100644" || e.mode === "100755"),
      );
      if (entry === undefined) continue;
      let file: Blob | null;
      try {
        file = await artifacts.readBlob(entry.hash);
      } catch (error) {
        if (artifactsErrorCode(error) === "MEMORY_LIMIT") continue;
        throw error;
      }
      if (file === null || file.size > maxBytes) continue;
      return {
        path: place === "" ? wanted : `${place}/${wanted}`,
        body: await file.text(),
      };
    }
  }
  return null;
}

// The root tree and the directories templates may be in, at a commit.
async function placeTrees(
  artifacts: ArtifactsRepo,
  commit: string,
): Promise<Map<string, Entries>> {
  const trees = new Map<string, Entries>();
  const head = await artifacts.readCommit(commit);
  const root = head === null ? null : await artifacts.readTree(head.treeHash);
  if (root === null) return trees;
  trees.set("", root);
  await Promise.all(
    PLACES.filter((place) => place !== "").map(async (place) => {
      const dir = root.find((e) => e.name === place && e.mode === "40000");
      if (dir === undefined) return;
      const entries = await artifacts.readTree(dir.hash);
      if (entries !== null) trees.set(place, entries);
    }),
  );
  return trees;
}

export const getTemplates: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const tip = await resolveRefName(context, repo, repo.defaultBranch);
  if (tip === null || !tip.ref.startsWith("refs/heads/"))
    return json({ issue: null, pull: null });
  const { issue, pull } = await withArtifacts(
    context,
    repo,
    async (artifacts) => {
      const trees = await placeTrees(artifacts, tip.oid);
      return {
        issue: await find(
          artifacts,
          trees,
          "ISSUE_TEMPLATE.md",
          MAX_ISSUE_BODY_BYTES,
        ),
        pull: await find(
          artifacts,
          trees,
          "PULL_REQUEST_TEMPLATE.md",
          MAX_PULL_BODY_BYTES,
        ),
      };
    },
  );
  return json({ issue, pull });
};
