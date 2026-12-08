// GET /api/repos/:owner/:name/symbols?name=&ref=: where a name is defined
// and used (docs/how-it-works.md, "Code navigation"), found in the code
// index (src/search/code.ts) when it holds the commit `ref` names (the
// default branch by default). Any other commit is answered `indexed:
// false`, with nothing found, and the index is asked to catch up when it
// is behind the default branch: navigation reads only the index, never
// the files themselves.

import { HttpError } from "../errors";
import { json } from "../http";
import { requestCodeIndex } from "../events/codeindex";
import { log } from "../log";
import { getCodeState, searchCode, type CodeRow } from "../search/code";
import { findSymbol, isSymbol, type SymbolMatches } from "../search/symbols";
import { resolve, type Resolved } from "./browse";
import { loadRepo, type ApiHandler } from "./handlers";
import { withArtifacts } from "./pulls";
import { indexBehind, indexServes } from "./search";

// Files read from the index per answer: those holding the name, in path
// order, so a common name answers the first of them.
const MAX_FILES = 500;
const BATCH = 100;

export const symbols: ApiHandler = async (context) => {
  const { repo } = await loadRepo(context, "read");
  const params = context.url.searchParams;
  const name = params.get("name") ?? "";
  if (!isSymbol(name))
    throw new HttpError(
      "unprocessable",
      "name must be an identifier of 3 to 100 letters, digits, _ or $",
    );
  const raw = params.get("ref");
  const at: Resolved = await withArtifacts(context, repo, () =>
    resolve(context, repo, raw),
  );
  const answer = (
    indexed: boolean,
    found: SymbolMatches = {
      definitions: [],
      references: [],
      truncated: false,
    },
  ) =>
    json({
      name,
      ref: at.ref,
      commit: at.commit,
      indexed,
      ...found,
    });

  const db = context.env.SEARCH;
  if (db === undefined) return answer(false);
  try {
    const state = await getCodeState(db, repo.generation);
    if (indexServes(state, at.commit)) {
      const rows: CodeRow[] = [];
      let more = false;
      for (;;) {
        // Each page reads only while the build still serves this commit.
        const page = await searchCode(
          db,
          name,
          { generation: repo.generation, commit: at.commit },
          rows.length,
          BATCH,
        );
        rows.push(...page);
        if (page.length < BATCH) break;
        if (rows.length >= MAX_FILES) {
          more = true;
          break;
        }
      }
      // A page cut short because a sync began changing the build may have
      // missed files: answered as not indexed rather than incomplete.
      const after = await getCodeState(db, repo.generation);
      if (indexServes(after, at.commit)) {
        const found = findSymbol(rows, name);
        return answer(true, {
          ...found,
          truncated: found.truncated || more,
        });
      }
    }
    if (
      at.ref === repo.defaultBranch &&
      indexBehind(state, at.commit, Date.now())
    )
      context.ctx.waitUntil(
        requestCodeIndex(context.env, repo).catch(() => {}),
      );
  } catch (error) {
    log("error", "code_index.unavailable", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return answer(false);
};
