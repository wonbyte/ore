// The text a code search looks for: the query as typed, its qualifiers
// (repo:, owner:, user:, org:, and is: with a kind or state, as the
// server's parseQuery reads them) taken out and the rest kept with its
// own spacing, since code is matched as one literal.
//
// Import-free, so the server (src/api/sitesearch.ts) and the page share it.

const QUALIFIER =
  /^(?:(?:repo|owner|user|org):|is:(?:issue|pr|open|closed|merged)$)/i;

export function codeText(q: string): string {
  const parts = q.split(/(\s+)/);
  let out = "";
  let separator = "";
  for (const [i, part] of parts.entries()) {
    if (i % 2 === 1) {
      separator = part;
      continue;
    }
    if (part === "" || QUALIFIER.test(part)) continue;
    out += out === "" ? part : separator + part;
  }
  return out;
}
