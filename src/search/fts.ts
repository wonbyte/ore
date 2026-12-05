// The full-text index of issues and pull requests: SQLite FTS5 in D1 (the
// SEARCH binding). One document per record: its title, and its body with
// (for issues) its comments. The queue writes documents as records change
// (src/events/search.ts); GET /api/search reads them (src/api/sitesearch.ts),
// checking every hit against what the caller may read now.
//
// Two tables: `docs` holds what a hit shows and filters on, keyed by id
// (<generation>/<kind>/<number>), and `docs_fts` the indexed text under
// the same rowid. The schema is made on first use in each isolate, so a
// new database needs no migration step.

export type DocKind = "issue" | "pull";

export interface SearchDoc {
  // When the record was read (ms): a write from an older read never
  // replaces a newer one, so two writers racing leave the newer text.
  readonly readAt: number;
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  readonly kind: DocKind;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly draft: boolean;
  readonly author: string;
  readonly at: string;
}

export interface SearchRow {
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  readonly kind: DocKind;
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly draft: boolean;
  readonly author: string;
  readonly at: string;
  // The matched passage: plain text, then matched text, alternating.
  readonly snippet: string[];
}

export interface SearchFilter {
  readonly generation?: string;
  // Any of these generations (an owner's repositories).
  readonly generations?: readonly string[];
  readonly kind?: DocKind;
  readonly state?: "open" | "closed" | "merged";
}

// Indexed characters (UTF-16 code units) per document at most; past it
// the rest is not searchable.
export const MAX_DOC_TEXT = 65_536;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS docs (
    rowid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    generation TEXT NOT NULL,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    draft INTEGER NOT NULL,
    author TEXT NOT NULL,
    at TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    version TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS docs_generation ON docs (generation)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
    title, body, tokenize = 'unicode61 remove_diacritics 2'
  )`,
];

// Marks around matched text in snippets: control characters no indexed
// text keeps (clean() takes them out).
const OPEN = "\u0002";
const CLOSE = "\u0003";

const ready = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let made = ready.get(db);
  if (made === undefined) {
    made = db
      .batch(SCHEMA.map((statement) => db.prepare(statement)))
      .then(() => undefined);
    // A failure is tried again on the next use.
    made.catch(() => ready.delete(db));
    ready.set(db, made);
  }
  return made;
}

export function docId(generation: string, kind: DocKind, number: number) {
  return `${generation}/${kind}/${number}`;
}

// Text as indexed: no snippet marks or other control characters, at most
// MAX_DOC_TEXT characters.
function clean(text: string, max = MAX_DOC_TEXT): string {
  let out = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ");
  if (out.length > max) {
    // Not between the halves of a surrogate pair.
    const last = out.charCodeAt(max - 1);
    out = out.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
  }
  return out;
}

// Whether a word has anything the tokenizer indexes (letters or digits):
// "->" or "&&" alone match nothing in the index.
export function indexable(term: string): boolean {
  return /[\p{L}\p{N}]/u.test(term);
}

// Writes a document, replacing the one with its id unless that one was
// read later. One batch, so one transaction: the row and its text change
// together, and only for the write whose version the row then holds.
export async function putDoc(db: D1Database, doc: SearchDoc): Promise<void> {
  await ensureSchema(db);
  const id = docId(doc.generation, doc.kind, doc.number);
  const version = crypto.randomUUID();
  const title = clean(doc.title, 1024);
  await db.batch([
    db
      .prepare(
        `INSERT INTO docs (id, generation, owner, name, kind, number, title,
           state, draft, author, at, read_at, version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner,
           name = excluded.name, title = excluded.title,
           state = excluded.state, draft = excluded.draft,
           author = excluded.author, at = excluded.at,
           read_at = excluded.read_at, version = excluded.version
         WHERE excluded.read_at >= docs.read_at`,
      )
      .bind(
        id,
        doc.generation,
        doc.owner,
        doc.name,
        doc.kind,
        doc.number,
        title,
        doc.state,
        doc.draft ? 1 : 0,
        doc.author,
        doc.at,
        doc.readAt,
        version,
      ),
    db
      .prepare(
        `DELETE FROM docs_fts WHERE rowid =
           (SELECT rowid FROM docs WHERE id = ?1 AND version = ?2)`,
      )
      .bind(id, version),
    db
      .prepare(
        `INSERT INTO docs_fts (rowid, title, body)
         SELECT rowid, ?3, ?4 FROM docs WHERE id = ?1 AND version = ?2`,
      )
      .bind(id, version, title, clean(doc.body)),
  ]);
}

// Removes one document, or every document of a generation.
export async function deleteDocs(
  db: D1Database,
  generation: string,
  only?: { readonly kind: DocKind; readonly number: number },
): Promise<void> {
  await ensureSchema(db);
  const where =
    only === undefined ? `generation = ?1` : `id = ?2 AND generation = ?1`;
  const args =
    only === undefined
      ? [generation]
      : [generation, docId(generation, only.kind, only.number)];
  await db.batch([
    db
      .prepare(
        `DELETE FROM docs_fts WHERE rowid IN (SELECT rowid FROM docs WHERE ${where})`,
      )
      .bind(...args),
    db.prepare(`DELETE FROM docs WHERE ${where}`).bind(...args),
  ]);
}

// An FTS5 query from words: every word must match, each as a prefix
// ("merg" finds "merge" and "merged"), quoted so no word is syntax.
export function matchQuery(terms: readonly string[]): string | null {
  const words = terms
    .map((term) => clean(term, 100).replace(/"/g, '""').trim())
    .filter((term) => term !== "" && indexable(term));
  return words.length === 0 ? null : words.map((w) => `"${w}"*`).join(" ");
}

function splitSnippet(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  for (;;) {
    const open = rest.indexOf(OPEN);
    if (open === -1) {
      parts.push(rest);
      break;
    }
    const close = rest.indexOf(CLOSE, open);
    const end = close === -1 ? rest.length : close;
    parts.push(rest.slice(0, open), rest.slice(open + 1, end));
    rest = close === -1 ? "" : rest.slice(close + 1);
  }
  return parts.map((part) => part.replace(/[\u0002\u0003]/g, ""));
}

// The best matches, best first: `limit` rows from `offset`. A title match
// weighs five times one in the text.
export async function searchDocs(
  db: D1Database,
  terms: readonly string[],
  filter: SearchFilter,
  offset: number,
  limit: number,
): Promise<SearchRow[]> {
  const match = matchQuery(terms);
  if (match === null) return [];
  await ensureSchema(db);
  const where: string[] = [`docs_fts MATCH ?1`];
  const args: (string | number)[] = [match];
  if (filter.generation !== undefined) {
    args.push(filter.generation);
    where.push(`d.generation = ?${args.length}`);
  }
  if (filter.generations !== undefined) {
    if (filter.generations.length === 0) return [];
    const marks = filter.generations.map((generation) => {
      args.push(generation);
      return `?${args.length}`;
    });
    where.push(`d.generation IN (${marks.join(", ")})`);
  }
  if (filter.kind !== undefined) {
    args.push(filter.kind);
    where.push(`d.kind = ?${args.length}`);
  }
  if (filter.state === "closed") where.push(`d.state IN ('closed', 'merged')`);
  else if (filter.state !== undefined) {
    args.push(filter.state);
    where.push(`d.state = ?${args.length}`);
  }
  args.push(limit, offset);
  const { results } = await db
    .prepare(
      `SELECT d.generation, d.owner, d.name, d.kind, d.number, d.title,
         d.state, d.draft, d.author, d.at,
         snippet(docs_fts, 1, '${OPEN}', '${CLOSE}', '…', 16) AS snippet
       FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
       WHERE ${where.join(" AND ")}
       ORDER BY bm25(docs_fts, 5.0, 1.0), d.at DESC
       LIMIT ?${args.length - 1} OFFSET ?${args.length}`,
    )
    .bind(...args)
    .all<{
      generation: string;
      owner: string;
      name: string;
      kind: DocKind;
      number: number;
      title: string;
      state: string;
      draft: number;
      author: string;
      at: string;
      snippet: string | null;
    }>();
  return results.map((row) => ({
    ...row,
    draft: row.draft === 1,
    snippet: splitSnippet(row.snippet ?? ""),
  }));
}
