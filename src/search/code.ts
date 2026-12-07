// The code index: every text file of each repository's default branch, in
// D1 (the SEARCH binding) under SQLite FTS5's trigram tokenizer, so any
// literal of three characters or more is found as a substring, case
// ignored, punctuation and all. src/events/codeindex.ts keeps it up to
// date from pushes; repository code search (src/api/search.ts) and the
// site's code search (src/api/sitesearch.ts) read it.
//
// Four tables:
// - code_repos: one row per repository incarnation (generation): the
//   build it serves and the commit that build reflects, the build being
//   written and the commit it is written toward, and a lease that keeps
//   two writers apart.
// - code_files: one row per indexed file of a build, keyed by path.
// - code_fts: each file's path and text, under its code_files rowid.
// - code_pending: files of a build still to be read and written.
//
// A first index, or one whose change is too large to diff, is written as
// a new build beside the one served, which serves until the new one is
// complete; a push the index can diff updates the build in place.

export interface CodeState {
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  // The build searches read, and the commit it fully reflects.
  readonly build: string | null;
  readonly commit: string | null;
  // The build being written (the served one, for an update in place),
  // and the commit it is written toward.
  readonly writing: string | null;
  readonly target: string | null;
  readonly files: number;
  // The repository had more files than the served build took, and than
  // the build being written takes.
  readonly truncated: boolean;
  readonly writingTruncated: boolean;
  readonly leaseUntil: number;
  readonly updatedAt: number;
}

export interface CodeFile {
  readonly path: string;
  readonly oid: string;
}

export interface CodeRow {
  readonly generation: string;
  readonly owner: string;
  readonly name: string;
  readonly path: string;
  readonly content: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS code_repos (
    generation TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    build TEXT,
    commit_oid TEXT,
    writing TEXT,
    target TEXT,
    files INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0,
    writing_truncated INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS code_files (
    rowid INTEGER PRIMARY KEY,
    generation TEXT NOT NULL,
    build TEXT NOT NULL,
    path TEXT NOT NULL,
    oid TEXT NOT NULL,
    UNIQUE (generation, build, path)
  )`,
  `CREATE TABLE IF NOT EXISTS code_pending (
    generation TEXT NOT NULL,
    build TEXT NOT NULL,
    path TEXT NOT NULL,
    oid TEXT NOT NULL,
    PRIMARY KEY (generation, build, path)
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(
    path, content, tokenize = 'trigram'
  )`,
];

// Bound parameters per statement stay under D1's 100.
const ROWS_PER_INSERT = 40;

const ready = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let made = ready.get(db);
  if (made === undefined) {
    made = db
      .batch(SCHEMA.map((statement) => db.prepare(statement)))
      .then(() => undefined);
    made.catch(() => ready.delete(db));
    ready.set(db, made);
  }
  return made;
}

// The shortest literal the trigram index can find.
export const MIN_INDEXED_QUERY = 3;

// An FTS5 query for a literal: one quoted string, which the trigram
// tokenizer matches as a substring.
export function literalQuery(text: string): string | null {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ");
  if ([...clean].length < MIN_INDEXED_QUERY) return null;
  return `"${clean.replace(/"/g, '""')}"`;
}

interface StateRow {
  generation: string;
  owner: string;
  name: string;
  build: string | null;
  commit_oid: string | null;
  writing: string | null;
  target: string | null;
  files: number;
  truncated: number;
  writing_truncated: number;
  lease_until: number;
  updated_at: number;
}

function stateOf(row: StateRow): CodeState {
  return {
    generation: row.generation,
    owner: row.owner,
    name: row.name,
    build: row.build,
    commit: row.commit_oid,
    writing: row.writing,
    target: row.target,
    files: row.files,
    truncated: row.truncated === 1,
    writingTruncated: row.writing_truncated === 1,
    leaseUntil: row.lease_until,
    updatedAt: row.updated_at,
  };
}

export async function getCodeState(
  db: D1Database,
  generation: string,
): Promise<CodeState | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(`SELECT * FROM code_repos WHERE generation = ?1`)
    .bind(generation)
    .first<StateRow>();
  return row === null ? null : stateOf(row);
}

// Takes the repository's lease until `until` unless another writer holds
// it: true when this writer has it. Records the repository's name now.
export async function claimLease(
  db: D1Database,
  repo: { generation: string; owner: string; name: string },
  now: number,
  until: number,
): Promise<boolean> {
  await ensureSchema(db);
  const result = await db
    .prepare(
      `INSERT INTO code_repos (generation, owner, name, lease_until, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (generation) DO UPDATE SET owner = excluded.owner,
         name = excluded.name, lease_until = excluded.lease_until
       WHERE code_repos.lease_until <= ?5`,
    )
    .bind(repo.generation, repo.owner, repo.name, until, now)
    .run();
  return result.meta.changes > 0;
}

// Ends a writer's turn, recording when it ended.
export async function releaseLease(
  db: D1Database,
  generation: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE code_repos SET lease_until = 0, updated_at = ?2
       WHERE generation = ?1`,
    )
    .bind(generation, now)
    .run();
}

export async function updateCodeState(
  db: D1Database,
  generation: string,
  change: {
    readonly build?: string | null;
    readonly commit?: string | null;
    readonly writing?: string | null;
    readonly target?: string | null;
    readonly files?: number;
    readonly truncated?: boolean;
    readonly writingTruncated?: boolean;
  },
  now: number,
): Promise<void> {
  const sets: string[] = [`updated_at = ?2`];
  const args: (string | number | null)[] = [generation, now];
  const column = {
    build: "build",
    commit: "commit_oid",
    writing: "writing",
    target: "target",
    files: "files",
    truncated: "truncated",
    writingTruncated: "writing_truncated",
  } as const;
  for (const key of Object.keys(column) as (keyof typeof column)[]) {
    const value = change[key];
    if (value === undefined) continue;
    args.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    sets.push(`${column[key]} = ?${args.length}`);
  }
  await db
    .prepare(`UPDATE code_repos SET ${sets.join(", ")} WHERE generation = ?1`)
    .bind(...args)
    .run();
}

// Files a build still has to read, replacing any listed already.
export async function addPending(
  db: D1Database,
  generation: string,
  build: string,
  files: readonly CodeFile[],
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (let at = 0; at < files.length; at += ROWS_PER_INSERT) {
    const chunk = files.slice(at, at + ROWS_PER_INSERT);
    const values = chunk
      .map((_, i) => `(?1, ?2, ?${3 + i * 2}, ?${4 + i * 2})`)
      .join(", ");
    statements.push(
      db
        .prepare(
          `INSERT INTO code_pending (generation, build, path, oid)
           VALUES ${values}
           ON CONFLICT (generation, build, path) DO UPDATE SET oid = excluded.oid`,
        )
        .bind(
          generation,
          build,
          ...chunk.flatMap((file) => [file.path, file.oid]),
        ),
    );
  }
  // D1 runs a batch as one transaction; a few hundred statements at most.
  for (let at = 0; at < statements.length; at += 50)
    await db.batch(statements.slice(at, at + 50));
}

export async function takePending(
  db: D1Database,
  generation: string,
  build: string,
  limit: number,
): Promise<CodeFile[]> {
  const { results } = await db
    .prepare(
      `SELECT path, oid FROM code_pending
       WHERE generation = ?1 AND build = ?2 ORDER BY path LIMIT ?3`,
    )
    .bind(generation, build, limit)
    .all<CodeFile>();
  return results;
}

// Writes files' text into a build, each taken off the pending list if
// what was read is still what it waits for (a later push may have listed
// a newer version since).
export async function putCodeFiles(
  db: D1Database,
  generation: string,
  build: string,
  files: readonly (CodeFile & { readonly content: string })[],
): Promise<void> {
  if (files.length === 0) return;
  const statements = files.flatMap((file) => [
    db
      .prepare(
        `DELETE FROM code_fts WHERE rowid = (SELECT rowid FROM code_files
           WHERE generation = ?1 AND build = ?2 AND path = ?3)`,
      )
      .bind(generation, build, file.path),
    db
      .prepare(
        `INSERT INTO code_files (generation, build, path, oid)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (generation, build, path) DO UPDATE SET oid = excluded.oid`,
      )
      .bind(generation, build, file.path, file.oid),
    db
      .prepare(
        `INSERT INTO code_fts (rowid, path, content)
         SELECT rowid, ?3, ?4 FROM code_files
         WHERE generation = ?1 AND build = ?2 AND path = ?3`,
      )
      .bind(generation, build, file.path, file.content),
    db
      .prepare(
        `DELETE FROM code_pending
         WHERE generation = ?1 AND build = ?2 AND path = ?3 AND oid = ?4`,
      )
      .bind(generation, build, file.path, file.oid),
  ]);
  await db.batch(statements);
}

// Takes files out of a build, written or pending.
export async function deleteCodeFiles(
  db: D1Database,
  generation: string,
  build: string,
  paths: readonly string[],
): Promise<void> {
  const statements = paths.flatMap((path) => [
    db
      .prepare(
        `DELETE FROM code_fts WHERE rowid = (SELECT rowid FROM code_files
           WHERE generation = ?1 AND build = ?2 AND path = ?3)`,
      )
      .bind(generation, build, path),
    db
      .prepare(
        `DELETE FROM code_files
         WHERE generation = ?1 AND build = ?2 AND path = ?3`,
      )
      .bind(generation, build, path),
    db
      .prepare(
        `DELETE FROM code_pending
         WHERE generation = ?1 AND build = ?2 AND path = ?3`,
      )
      .bind(generation, build, path),
  ]);
  for (let at = 0; at < statements.length; at += 150)
    await db.batch(statements.slice(at, at + 150));
}

// Removes a whole build: its text, its files and what it still waited for.
export async function dropBuild(
  db: D1Database,
  generation: string,
  build: string,
): Promise<void> {
  await ensureSchema(db);
  await db.batch([
    db
      .prepare(
        `DELETE FROM code_fts WHERE rowid IN (SELECT rowid FROM code_files
           WHERE generation = ?1 AND build = ?2)`,
      )
      .bind(generation, build),
    db
      .prepare(`DELETE FROM code_files WHERE generation = ?1 AND build = ?2`)
      .bind(generation, build),
    db
      .prepare(`DELETE FROM code_pending WHERE generation = ?1 AND build = ?2`)
      .bind(generation, build),
  ]);
}

// Removes everything a repository incarnation has in the index.
export async function dropCodeRepo(
  db: D1Database,
  generation: string,
): Promise<void> {
  await ensureSchema(db);
  await db.batch([
    db
      .prepare(
        `DELETE FROM code_fts WHERE rowid IN (SELECT rowid FROM code_files
           WHERE generation = ?1)`,
      )
      .bind(generation),
    db.prepare(`DELETE FROM code_files WHERE generation = ?1`).bind(generation),
    db
      .prepare(`DELETE FROM code_pending WHERE generation = ?1`)
      .bind(generation),
    db.prepare(`DELETE FROM code_repos WHERE generation = ?1`).bind(generation),
  ]);
}

export async function countFiles(
  db: D1Database,
  generation: string,
  build: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM code_files
       WHERE generation = ?1 AND build = ?2`,
    )
    .bind(generation, build)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

function likePrefix(path: string): string {
  return `${path.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
}

// Files of the builds being served whose path or text holds `text`
// (case ignored): `limit` rows from `offset`. One repository's in path
// order, or across repositories best match first (a path match weighs
// five times one in the text).
export async function searchCode(
  db: D1Database,
  text: string,
  filter: {
    readonly generation?: string;
    // Only files under this directory.
    readonly under?: string;
    readonly owner?: string;
  },
  offset: number,
  limit: number,
): Promise<CodeRow[]> {
  const match = literalQuery(text);
  if (match === null) return [];
  await ensureSchema(db);
  const where = [`code_fts MATCH ?1`];
  const args: (string | number)[] = [match];
  if (filter.generation !== undefined) {
    args.push(filter.generation);
    where.push(`f.generation = ?${args.length}`);
  }
  if (filter.owner !== undefined) {
    args.push(filter.owner);
    where.push(`r.owner = ?${args.length}`);
  }
  if (filter.under !== undefined && filter.under !== "") {
    args.push(filter.under, likePrefix(filter.under));
    where.push(
      `(f.path = ?${args.length - 1} OR f.path LIKE ?${args.length} ESCAPE '\\')`,
    );
  }
  args.push(limit, offset);
  const { results } = await db
    .prepare(
      `SELECT f.generation, r.owner, r.name, f.path, c.content
       FROM code_fts c
       JOIN code_files f ON f.rowid = c.rowid
       JOIN code_repos r ON r.generation = f.generation AND r.build = f.build
       WHERE ${where.join(" AND ")}
       ORDER BY ${filter.generation !== undefined ? "f.path" : "bm25(code_fts, 5.0, 1.0), f.path"}
       LIMIT ?${args.length - 1} OFFSET ?${args.length}`,
    )
    .bind(...args)
    .all<CodeRow>();
  return results;
}
