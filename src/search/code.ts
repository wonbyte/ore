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
// complete; a push the index can diff updates the build in place, and
// the served commit is cleared until it is complete.
//
// Every change a writer makes is fenced by its lease (a Lease: the
// lease_until it claimed, which no other claim shares): it lands only
// while that claim is still the row's, so a writer that outlived its
// lease changes nothing once another has taken it (LeaseLost). Searches
// read only a build that serves a commit and is not being changed. Why
// each of these is needed: specs/codeindex.spock.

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

// A writer's claim of a repository's lease.
export interface Lease {
  readonly generation: string;
  readonly until: number;
}

// A change refused because the writer's lease is no longer its own.
// `gone` when the repository's row was dropped rather than its lease
// taken by another sync.
export class LeaseLost extends Error {
  constructor(
    readonly gone: boolean,
    options?: { cause?: unknown },
  ) {
    super(gone ? "code index dropped" : "code index lease lost", options);
    this.name = "LeaseLost";
  }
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
// it: the lease when this writer has it. Records the repository's name
// now. `until` is later than any earlier claim's, since that one must
// have run out, so it names this claim alone.
export async function claimLease(
  db: D1Database,
  repo: { generation: string; owner: string; name: string },
  now: number,
  until: number,
): Promise<Lease | null> {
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
  return result.meta.changes > 0
    ? { generation: repo.generation, until }
    : null;
}

// Ends a writer's turn, recording when it ended: only its own claim, not
// one another writer took after it ran out.
export async function releaseLease(
  db: D1Database,
  lease: Lease,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE code_repos SET lease_until = 0, updated_at = ?3
       WHERE generation = ?1 AND lease_until = ?2`,
    )
    .bind(lease.generation, lease.until, now)
    .run();
}

// A statement that fails, and so rolls back the batch it is in, unless
// the lease is still the writer's. (json() of text that is not JSON is an
// error in SQLite: the only way to fail a plain statement on a condition.)
function fence(db: D1Database, lease: Lease): D1PreparedStatement {
  return db
    .prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM code_repos
         WHERE generation = ?1 AND lease_until = ?2)
       THEN 1 ELSE json('lease lost') END`,
    )
    .bind(lease.generation, lease.until);
}

// The lease as lost: dropped with its row, or taken by another sync.
async function lost(
  db: D1Database,
  lease: Lease,
  cause?: unknown,
): Promise<LeaseLost> {
  const row = await db
    .prepare(`SELECT 1 AS present FROM code_repos WHERE generation = ?1`)
    .bind(lease.generation)
    .first<{ present: number }>()
    .catch(() => ({ present: 1 }));
  return new LeaseLost(row === null, { cause });
}

// The error the fence raises: the JSON it reads is malformed.
function refusedByFence(error: unknown): boolean {
  return error instanceof Error && /malformed JSON/i.test(error.message);
}

// Runs a writer's statements as one transaction behind its fence;
// LeaseLost when the fence refused them.
async function fenced(
  db: D1Database,
  lease: Lease,
  statements: D1PreparedStatement[],
): Promise<void> {
  if (statements.length === 0) return;
  try {
    await db.batch([fence(db, lease), ...statements]);
  } catch (error) {
    // Any other failure is a failure, whatever became of the lease.
    if (!refusedByFence(error)) throw error;
    throw await lost(db, lease, error);
  }
}

export async function updateCodeState(
  db: D1Database,
  lease: Lease,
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
  const sets: string[] = [`updated_at = ?3`];
  const args: (string | number | null)[] = [lease.generation, lease.until, now];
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
  const result = await db
    .prepare(
      `UPDATE code_repos SET ${sets.join(", ")}
       WHERE generation = ?1 AND lease_until = ?2`,
    )
    .bind(...args)
    .run();
  if (result.meta.changes === 0) throw await lost(db, lease);
}

// Files a build still has to read, replacing any listed already.
export async function addPending(
  db: D1Database,
  lease: Lease,
  build: string,
  files: readonly CodeFile[],
): Promise<void> {
  const generation = lease.generation;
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
    await fenced(db, lease, statements.slice(at, at + 50));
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
  lease: Lease,
  build: string,
  files: readonly (CodeFile & { readonly content: string })[],
): Promise<void> {
  if (files.length === 0) return;
  const generation = lease.generation;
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
  await fenced(db, lease, statements);
}

// Takes files out of a build, written or pending.
export async function deleteCodeFiles(
  db: D1Database,
  lease: Lease,
  build: string,
  paths: readonly string[],
): Promise<void> {
  const generation = lease.generation;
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
    await fenced(db, lease, statements.slice(at, at + 150));
}

// Removes a whole build: its text, its files and what it still waited for.
export async function dropBuild(
  db: D1Database,
  lease: Lease,
  build: string,
): Promise<void> {
  const generation = lease.generation;
  await ensureSchema(db);
  await fenced(db, lease, [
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
// A writer passes its lease (the repository has no branch to index); a
// repository that is gone, or rows met by a search, need none.
export async function dropCodeRepo(
  db: D1Database,
  generation: string,
  lease?: Lease,
): Promise<void> {
  await ensureSchema(db);
  const statements = [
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
  ];
  if (lease === undefined) await db.batch(statements);
  else await fenced(db, lease, statements);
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

// The repositories in reach (at most `limit`) whose served build is
// being changed in place, which leaves them out of searchCode until the
// change lands. The caller checks which of them it may read.
export async function codeIndexChanging(
  db: D1Database,
  filter: { readonly generation?: string; readonly owner?: string },
  limit = 20,
): Promise<{ generation: string; owner: string; name: string }[]> {
  await ensureSchema(db);
  const where = [
    `build IS NOT NULL`,
    `writing = build`,
    `(commit_oid IS NULL OR target IS NOT commit_oid)`,
  ];
  const args: (string | number)[] = [];
  if (filter.generation !== undefined) {
    args.push(filter.generation);
    where.push(`generation = ?${args.length}`);
  }
  if (filter.owner !== undefined) {
    args.push(filter.owner);
    where.push(`owner = ?${args.length}`);
  }
  args.push(limit);
  const { results } = await db
    .prepare(
      `SELECT generation, owner, name FROM code_repos
       WHERE ${where.join(" AND ")} LIMIT ?${args.length}`,
    )
    .bind(...args)
    .all<{ generation: string; owner: string; name: string }>();
  return results;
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
    // Only while the repository's served build reflects this commit.
    readonly commit?: string;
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
  // Only a build that serves a commit and is not being changed in place,
  // checked in the same statement that reads it.
  const where = [
    `code_fts MATCH ?1`,
    `r.commit_oid IS NOT NULL`,
    `(r.writing IS NOT r.build OR r.target = r.commit_oid)`,
  ];
  const args: (string | number)[] = [match];
  if (filter.generation !== undefined) {
    args.push(filter.generation);
    where.push(`f.generation = ?${args.length}`);
  }
  if (filter.commit !== undefined) {
    args.push(filter.commit);
    where.push(`r.commit_oid = ?${args.length}`);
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
