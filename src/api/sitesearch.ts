// GET /api/search: repositories, issues and pull requests across ore,
// for the header's search box and the /search page.
//
// Query: q (words, all of which must match, and qualifiers), type
// (repositories, the default, issues, or code), before (a cursor, for
// issues within one repository). Code is searched in the code index
// (src/search/code.ts): the words as one literal, across the default
// branches the caller may read.
//
// Qualifiers:
//   repo:<owner>/<name>   issues: search that repository's
//   owner:<name>          repositories: only that owner's (all of them)
//   is:issue | is:pr      issues: one kind
//   is:open | is:closed   issues: one state (closed takes merged too)
//   is:merged             issues: merged pull requests
//
// Issues and pull requests are searched in the full-text index
// (src/search/fts.ts) when the SEARCH binding is there and the query has
// words: titles, bodies and issue comments across every repository,
// best match first, each hit checked against what the caller may read
// now (REPO_CHECKS repositories per page; `offset` pages on). Without
// the index or words, and for repositories, search reads what ore
// already keeps, within bounds, and says what it covered:
// - repositories: the caller's own, their stars, those of their issues
//   and pull requests (Your work), recently active public ones (Explore,
//   and the topic named by a word), or all of one owner's. A name match
//   costs one record read; descriptions and topics are read for at most
//   REPO_READS repositories.
// - issues and pull requests: within one repository, the titles and text
//   of SCAN numbers per page, newest first; across repositories, the
//   caller's own (Your work), by title.
// Every result is one the caller can read now.

import { effectiveRole } from "../auth/principal";
import { fromBase64Url, toBase64Url } from "../auth/webauthn";
import {
  handleOf,
  isValidName,
  TOPIC_PATTERN,
  type IssueRecord,
  type PullRequestRecord,
  type RepoRecord,
} from "../catalog/model";
import { HttpError } from "../errors";
import { roleAtLeast } from "../git/policy";
import { json } from "../http";
import { deleteDocs, indexable, searchDocs } from "../search/fts";
import {
  codeIndexChanging,
  dropCodeRepo,
  MIN_INDEXED_QUERY,
  searchCode,
} from "../search/code";
import { matchingLines } from "./search";
import { codeText } from "../ui/codequery";
import { log } from "../log";
import { callerOf, type ApiContext, type ApiHandler } from "./handlers";

export const MAX_QUERY = 256;
const MAX_TERMS = 10;
const RESULTS = 30;
// Repository records read per search at most.
export const REPO_READS = 120;
// Starred repositories a search looks among, newest first.
const STARS_SEARCHED = 100;
// Numbers of one repository scanned per page.
export const SCAN = 100;
// Repositories checked for access per cross-repository issue search.
const REPO_CHECKS = 40;

export interface Query {
  readonly terms: readonly string[];
  readonly repo: { readonly owner: string; readonly name: string } | null;
  readonly owner: string | null;
  readonly kind: "issue" | "pull" | null;
  readonly state: "open" | "closed" | "merged" | null;
}

// The words and qualifiers of a query. An unknown qualifier is a word.
export function parseQuery(text: string): Query {
  if (text.length > MAX_QUERY)
    throw new HttpError(
      "unprocessable",
      `q must be at most ${MAX_QUERY} characters`,
    );
  const terms: string[] = [];
  let repo: Query["repo"] = null;
  let owner: string | null = null;
  let kind: Query["kind"] = null;
  let state: Query["state"] = null;
  for (const original of text.split(/\s+/)) {
    if (original === "") continue;
    const word = original.toLowerCase();
    const colon = word.indexOf(":");
    const [key, value] =
      colon === -1 ? ["", word] : [word.slice(0, colon), word.slice(colon + 1)];
    if (key === "repo") {
      // Repository names keep their case; logins are lower case.
      const [o, n, ...rest] = original.slice(colon + 1).split("/");
      if (rest.length > 0 || !isValidName(o) || !isValidName(n))
        throw new HttpError("unprocessable", "repo: takes owner/name");
      repo = { owner: o, name: n };
    } else if (key === "owner" || key === "user" || key === "org") {
      if (!isValidName(value))
        throw new HttpError("unprocessable", `${key}: takes an owner's name`);
      owner = value;
    } else if (key === "is" && (value === "issue" || value === "pr"))
      kind = value === "pr" ? "pull" : "issue";
    else if (
      key === "is" &&
      (value === "open" || value === "closed" || value === "merged")
    ) {
      state = value;
      if (value === "merged") kind = "pull";
    } else terms.push(word);
  }
  if (terms.length > MAX_TERMS)
    throw new HttpError("unprocessable", `at most ${MAX_TERMS} words`);
  return { terms, repo, owner, kind, state };
}

function matches(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

function repoSummary(repo: RepoRecord) {
  return {
    owner: repo.owner,
    name: repo.name,
    description: repo.description,
    visibility: repo.visibility,
    topics: repo.topics ?? [],
    lastPushAt: repo.lastPushAt,
    fork: repo.forkedFrom !== undefined,
    archived: repo.archived !== undefined,
  };
}

// The caller's role on a repository, active ones only, memoised.
export function reader(context: ApiContext) {
  const roles = new Map<string, Promise<boolean>>();
  return (repo: RepoRecord): Promise<boolean> => {
    const key = `${repo.generation}`;
    let known = roles.get(key);
    if (known === undefined) {
      known = (async () => {
        if (repo.state !== "active") return false;
        const principal = await callerOf(context);
        const role = effectiveRole(
          principal,
          await context.catalog.resolveRole(repo, principal?.user ?? null),
          repo,
        );
        return roleAtLeast(role, "read");
      })();
      roles.set(key, known);
    }
    return known;
  };
}

interface Candidate {
  readonly owner: string;
  readonly name: string;
  readonly generation?: string;
}

// The owner name an owner's repositories are listed under: for a user,
// the name it goes by now, also when asked by one it went by before.
async function listedOwner(context: ApiContext, name: string): Promise<string> {
  const user = await context.catalog.findUser(name);
  return user === null ? name : handleOf(user);
}

// An owner's repositories the caller may read, in the order of `names`:
// the first `limit` of them, and whether there are more. The ones the
// caller may not read are passed over without counting, since a bound or
// a flag that counted them would tell how many private repositories the
// owner keeps; so every name may be read to fill the limit, which is at
// most MAX_REPOS_PER_OWNER records (as the owner's repository list reads).
async function readableRepos(
  context: ApiContext,
  owner: string,
  names: readonly string[],
  limit: number,
  // The search's reader, to share what it learnt.
  canRead = reader(context),
): Promise<{ repos: RepoRecord[]; more: boolean }> {
  const repos: RepoRecord[] = [];
  for (let at = 0; at < names.length; at += 8) {
    const records = await Promise.all(
      names
        .slice(at, at + 8)
        .map((name) => context.catalog.getRepo(owner, name)),
    );
    const readable = await Promise.all(
      records.map((repo) => (repo === null ? false : canRead(repo))),
    );
    for (const [i, repo] of records.entries()) {
      if (repo === null || !readable[i]) continue;
      if (repos.length >= limit) return { repos, more: true };
      repos.push(repo);
    }
  }
  return { repos, more: false };
}

async function searchRepos(context: ApiContext, query: Query) {
  const principal = await callerOf(context);
  const login = principal?.user.login ?? null;
  const mine = principal === null ? null : handleOf(principal.user);
  const canRead = reader(context);
  const candidates: Candidate[] = [];
  // An owner's repositories are read first and only the readable ones
  // are candidates (name matches first, to fill REPO_READS).
  const prefetched = new Map<string, RepoRecord>();
  let more = false;
  if (query.owner !== null) {
    const owner = await listedOwner(context, query.owner);
    const names = await context.catalog.listRepos(owner);
    const nameMatches = new Set(
      names.filter((name) => matches(`${owner}/${name}`, query.terms)),
    );
    const readable = await readableRepos(
      context,
      owner,
      [...nameMatches, ...names.filter((name) => !nameMatches.has(name))],
      REPO_READS,
      canRead,
    );
    more = readable.more;
    for (const repo of readable.repos) {
      prefetched.set(`${owner}/${repo.name}`, repo);
      candidates.push({ owner, name: repo.name });
    }
  } else {
    const topic = query.terms.find((term) => TOPIC_PATTERN.test(term));
    const [own, stars, work, recent, topical] = await Promise.all([
      mine === null ? [] : context.catalog.listRepos(mine),
      login === null
        ? { entries: [] }
        : context.catalog.listUserStars(login, null, STARS_SEARCHED),
      login === null ? [] : context.catalog.getWork(login),
      context.catalog.listExplore(null),
      topic === undefined ? [] : context.catalog.listExplore(topic),
    ]);
    candidates.push(
      ...own.flatMap((name) => (mine === null ? [] : [{ owner: mine, name }])),
      ...stars.entries,
      ...work,
      ...topical,
      ...recent,
    );
  }
  // One candidate per name.
  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => {
    const key = `${candidate.owner}/${candidate.name}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Name matches first; then others, for their description and topics.
  const byName = unique.filter((candidate) =>
    matches(`${candidate.owner}/${candidate.name}`, query.terms),
  );
  const named = new Set(byName);
  const ordered = [
    ...byName,
    ...(query.terms.length === 0
      ? []
      : unique.filter((candidate) => !named.has(candidate))),
  ];
  const reading = ordered.slice(0, REPO_READS);
  const found: { repo: RepoRecord; byName: boolean }[] = [];
  // Old names (in stars and Your work) resolve to the same repository.
  const kept = new Set<string>();
  let read = 0;
  for (let at = 0; at < reading.length && found.length < RESULTS; at += 8) {
    const chunk = reading.slice(at, at + 8);
    const records = await Promise.all(
      chunk.map((candidate) =>
        candidate.generation === undefined
          ? (prefetched.get(`${candidate.owner}/${candidate.name}`) ??
            context.catalog.getRepo(candidate.owner, candidate.name))
          : context.catalog.findRepo(
              candidate.owner,
              candidate.name,
              candidate.generation,
            ),
      ),
    );
    const readable = await Promise.all(
      records.map((repo) => (repo === null ? false : canRead(repo))),
    );
    for (const [i, repo] of records.entries()) {
      read = at + i + 1;
      if (repo === null || !readable[i] || kept.has(repo.generation)) continue;
      const candidate = chunk[i] as Candidate;
      // A generation that moved on is another repository now.
      if (
        candidate.generation !== undefined &&
        repo.generation !== candidate.generation
      )
        continue;
      const nameMatch = named.has(candidate);
      if (
        nameMatch ||
        matches(
          [
            repo.owner,
            repo.name,
            repo.description,
            ...(repo.topics ?? []),
          ].join(" "),
          query.terms,
        )
      ) {
        kept.add(repo.generation);
        found.push({ repo, byName: nameMatch });
      }
      if (found.length >= RESULTS) break;
    }
  }
  found.sort((a, b) =>
    a.byName !== b.byName
      ? a.byName
        ? -1
        : 1
      : (b.repo.lastPushAt ?? "").localeCompare(a.repo.lastPushAt ?? ""),
  );
  return {
    type: "repositories",
    repositories: found.map(({ repo }) => repoSummary(repo)),
    // Whether every candidate was read (more may exist beyond them).
    complete: read >= ordered.length && !more,
    scope: query.owner !== null ? "owner" : login === null ? "public" : "yours",
  };
}

interface IssueHit {
  readonly owner: string;
  readonly name: string;
  readonly kind: "issue" | "pull";
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly draft: boolean;
  readonly author: string | null;
  readonly at: string;
}

function wantedState(
  query: Query,
  state: string,
  kind: "issue" | "pull",
): boolean {
  if (query.kind !== null && query.kind !== kind) return false;
  if (query.state === null) return true;
  if (query.state === "closed") return state === "closed" || state === "merged";
  return state === query.state;
}

async function searchOneRepo(
  context: ApiContext,
  query: Query & { repo: NonNullable<Query["repo"]> },
  before: number | null,
) {
  const repo = await context.catalog.getRepo(query.repo.owner, query.repo.name);
  if (repo === null || !(await reader(context)(repo)))
    throw new HttpError("not_found", "repository not found");
  const issueHit = (issue: IssueRecord): boolean =>
    issue.transferred === undefined &&
    issue.pendingTransfer === undefined &&
    wantedState(query, issue.state, "issue") &&
    matches(`${issue.title}\n${issue.body}`, query.terms);
  const pullHit = (pull: PullRequestRecord): boolean =>
    wantedState(query, pull.state, "pull") &&
    matches(`${pull.title}\n${pull.body}`, query.terms);
  const [issues, pulls] = await Promise.all([
    query.kind === "pull"
      ? { issues: [], next: null }
      : context.catalog.listIssues(repo, issueHit, before, RESULTS, SCAN),
    query.kind === "issue"
      ? { pulls: [], next: null }
      : context.catalog.listPulls(repo, pullHit, before, RESULTS, SCAN),
  ]);
  // Both lists read the same numbers until one fills up: the page ends
  // where the one that read less stopped, and what the other found below
  // that waits for the next page.
  const nexts = [issues.next, pulls.next].filter(
    (next): next is number => next !== null,
  );
  const stoppedAt =
    query.kind === "pull"
      ? pulls.next
      : query.kind === "issue"
        ? issues.next
        : nexts.length === 0
          ? null
          : Math.max(...nexts);
  const floor = stoppedAt ?? 0;
  const hits: IssueHit[] = [
    ...issues.issues.map((issue) => ({
      owner: repo.owner,
      name: repo.name,
      kind: "issue" as const,
      number: issue.number,
      title: issue.title,
      state: issue.state,
      draft: false,
      author: issue.author,
      at: issue.updatedAt,
    })),
    ...pulls.pulls.map((pull): IssueHit => ({
      owner: repo.owner,
      name: repo.name,
      kind: "pull" as const,
      number: pull.number,
      title: pull.title,
      state: pull.state,
      draft: pull.draft === true,
      author: pull.author,
      at: pull.updatedAt,
    })),
  ]
    .filter((hit) => hit.number >= floor)
    .sort((a, b) => b.number - a.number);
  // Both lists may fill up: a page holds RESULTS, and the next starts
  // below the last one shown.
  const items = hits.slice(0, RESULTS);
  const last = items.at(-1);
  return {
    type: "issues",
    scope: "repository",
    items,
    // The cursor for older numbers; null once the first was read.
    next: hits.length > RESULTS && last !== undefined ? last.number : stoppedAt,
  };
}

// Rows read from the index per page at most, and per read.
export const INDEX_ROWS = 300;
const INDEX_BATCH = 60;
export const MAX_OFFSET = 10_000;

interface IndexHit extends IssueHit {
  readonly snippet: string[];
}

async function searchIndex(
  context: ApiContext,
  db: D1Database,
  query: Query,
  offset: number,
) {
  const canRead = reader(context);
  // One lookup per repository: the record now, if the caller may read it.
  const repos = new Map<string, Promise<RepoRecord | null>>();
  const resolve = (row: {
    generation: string;
    owner: string;
    name: string;
  }): Promise<RepoRecord | null> | null => {
    let found = repos.get(row.generation);
    if (found === undefined) {
      if (repos.size >= REPO_CHECKS) return null;
      found = context.catalog
        .findRepo(row.owner, row.name, row.generation)
        .then(async (repo) => {
          if (repo === null || repo.generation !== row.generation) {
            // Gone: its documents go too.
            context.ctx.waitUntil(
              deleteDocs(db, row.generation).catch(() => {}),
            );
            return null;
          }
          return (await canRead(repo)) ? repo : null;
        });
      repos.set(row.generation, found);
    }
    return found;
  };
  let generation: string | undefined;
  if (query.repo !== null) {
    const repo = await context.catalog.getRepo(
      query.repo.owner,
      query.repo.name,
    );
    if (repo === null || !(await canRead(repo)))
      throw new HttpError("not_found", "repository not found");
    generation = repo.generation;
    repos.set(repo.generation, Promise.resolve(repo));
  }
  // An owner's repositories, looked up first so their hits are the only
  // rows read (a renamed repository's documents keep its old name until
  // their next event).
  let generations: string[] | undefined;
  let complete = true;
  if (query.owner !== null && generation === undefined) {
    const readable = await readableRepos(
      context,
      query.owner,
      await context.catalog.listRepos(await listedOwner(context, query.owner)),
      REPO_READS,
      canRead,
    );
    if (readable.more) complete = false;
    generations = [];
    for (const repo of readable.repos) {
      generations.push(repo.generation);
      repos.set(repo.generation, Promise.resolve(repo));
    }
  }
  const filter = {
    ...(generation === undefined ? {} : { generation }),
    ...(generations === undefined ? {} : { generations }),
    ...(query.kind === null ? {} : { kind: query.kind }),
    ...(query.state === null ? {} : { state: query.state }),
  };
  const items: IndexHit[] = [];
  let at = offset;
  let next: number | null = null;
  // Once the page is full, the scan goes on to see whether a row the
  // caller may read follows: "more results" must not count the rows they
  // may not read (it would tell that such a row matches).
  let full = false;
  let more = false;
  let ended = false;
  scan: while (at - offset < INDEX_ROWS) {
    const rows = await searchDocs(db, query.terms, filter, at, INDEX_BATCH);
    for (const row of rows) {
      const found = resolve(row);
      // Past the repositories one page checks: the next page starts here.
      if (found === null) {
        if (!full) {
          next = at;
          complete = false;
        }
        break scan;
      }
      const repo = await found;
      at++;
      if (repo === null) continue;
      if (query.owner !== null && repo.owner !== query.owner) continue;
      if (full) {
        more = true;
        break scan;
      }
      items.push({
        owner: repo.owner,
        name: repo.name,
        kind: row.kind,
        number: row.number,
        title: row.title,
        state: row.state,
        draft: row.draft,
        author: row.author,
        at: row.at,
        snippet: row.snippet,
      });
      if (items.length >= RESULTS) {
        next = at;
        full = true;
      }
    }
    if (rows.length < INDEX_BATCH) {
      ended = true;
      break;
    }
    if (!full && at - offset >= INDEX_ROWS) next = at;
  }
  // "More results" only when there is another row to show: none if the
  // rows ran out before one the caller may read.
  if (full && !more && ended) next = null;
  return {
    type: "issues",
    scope: query.repo !== null ? "repository-index" : "index",
    items,
    complete,
    next: next !== null && next <= MAX_OFFSET ? next : null,
  };
}

// Code results per page.
const CODE_RESULTS = 20;

// Files of default branches across ore holding the query's words as one
// literal (case ignored), from the code index, best match first; each
// repository checked against what the caller may read now.
async function searchCodeIndex(
  context: ApiContext,
  db: D1Database | undefined,
  query: Query,
  raw: string,
  offset: number,
) {
  const text = codeText(raw);
  if ([...text].length < MIN_INDEXED_QUERY)
    throw new HttpError(
      "unprocessable",
      `code search needs at least ${MIN_INDEXED_QUERY} characters`,
    );
  if (db === undefined)
    return {
      type: "code",
      scope: "none",
      items: [],
      complete: false,
      next: null,
    };
  const canRead = reader(context);
  const repos = new Map<string, Promise<RepoRecord | null>>();
  let generation: string | undefined;
  if (query.repo !== null) {
    const repo = await context.catalog.getRepo(
      query.repo.owner,
      query.repo.name,
    );
    if (repo === null || !(await canRead(repo)))
      throw new HttpError("not_found", "repository not found");
    generation = repo.generation;
    repos.set(repo.generation, Promise.resolve(repo));
  }
  const resolve = (row: {
    generation: string;
    owner: string;
    name: string;
  }): Promise<RepoRecord | null> | null => {
    let found = repos.get(row.generation);
    if (found === undefined) {
      if (repos.size >= REPO_CHECKS) return null;
      found = context.catalog
        .findRepo(row.owner, row.name, row.generation)
        .then(async (repo) => {
          if (repo === null || repo.generation !== row.generation) {
            // Gone: its files go too.
            context.ctx.waitUntil(
              dropCodeRepo(db, row.generation).catch(() => {}),
            );
            return null;
          }
          return (await canRead(repo)) ? repo : null;
        });
      repos.set(row.generation, found);
    }
    return found;
  };
  const filter = {
    ...(generation === undefined ? {} : { generation }),
    ...(query.owner === null || generation !== undefined
      ? {}
      : { owner: query.owner }),
  };
  const fold = (line: string) => line.toLowerCase();
  const needle = fold(text);
  const files: {
    owner: string;
    name: string;
    path: string;
    pathMatch: boolean;
    lines: { line: number; text: string }[];
    count: number;
    lineCount?: number;
  }[] = [];
  let at = offset;
  let next: number | null = null;
  let complete = true;
  // As in searchIndex: once the page is full, whether a file the caller
  // may read follows.
  let full = false;
  let more = false;
  let ended = false;
  scan: while (at - offset < INDEX_ROWS) {
    const rows = await searchCode(db, text, filter, at, INDEX_BATCH);
    for (const row of rows) {
      const found = resolve(row);
      if (found === null) {
        if (!full) {
          next = at;
          complete = false;
        }
        break scan;
      }
      const repo = await found;
      at++;
      if (repo === null) continue;
      const pathMatch = fold(row.path).includes(needle);
      const text = row.content === "" ? null : row.content.split("\n");
      const { lines, count } =
        text === null
          ? { lines: [], count: 0 }
          : matchingLines(text, fold, needle);
      // The index matches what folding case differently would not.
      if (!pathMatch && count === 0) continue;
      if (full) {
        more = true;
        break scan;
      }
      files.push({
        owner: repo.owner,
        name: repo.name,
        path: row.path,
        pathMatch,
        lines,
        count,
        ...(text === null ? {} : { lineCount: text.length }),
      });
      if (files.length >= CODE_RESULTS) {
        next = at;
        full = true;
      }
    }
    if (rows.length < INDEX_BATCH) {
      ended = true;
      break;
    }
    if (!full && at - offset >= INDEX_ROWS) next = at;
  }
  if (full && !more && ended) next = null;
  // A repository whose index a push is changing in place is left out
  // until the change lands, so the answer may lack its files.
  // Only a repository the caller may read counts: another's would tell
  // that it is being pushed to.
  if (complete)
    for (const row of await codeIndexChanging(db, filter)) {
      const found = resolve(row);
      if (found === null || (await found) !== null) {
        complete = false;
        break;
      }
    }
  return {
    type: "code",
    scope: query.repo !== null ? "repository-index" : "index",
    files,
    complete,
    next: next !== null && next <= MAX_OFFSET ? next : null,
  };
}

async function searchYourWork(context: ApiContext, query: Query) {
  const principal = await callerOf(context);
  if (principal === null)
    return { type: "issues", scope: "none", items: [], next: null };
  const entries = (await context.catalog.getWork(principal.user.login))
    .filter(
      (entry) =>
        wantedState(query, entry.state, entry.kind) &&
        matches(entry.title, query.terms),
    )
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const canRead = reader(context);
  const repos = new Map<string, Promise<RepoRecord | null>>();
  const items: IssueHit[] = [];
  let complete = true;
  for (const entry of entries) {
    if (items.length >= RESULTS) break;
    let found = repos.get(entry.generation);
    if (found === undefined) {
      if (repos.size >= REPO_CHECKS) {
        complete = false;
        continue;
      }
      found = context.catalog
        .findRepo(entry.owner, entry.name, entry.generation)
        .then(async (repo) =>
          repo !== null &&
          repo.generation === entry.generation &&
          (await canRead(repo))
            ? repo
            : null,
        );
      repos.set(entry.generation, found);
    }
    const repo = await found;
    if (repo === null) continue;
    items.push({
      owner: repo.owner,
      name: repo.name,
      kind: entry.kind,
      number: entry.number,
      title: entry.title,
      state: entry.state,
      draft: entry.draft === true,
      author: null,
      at: entry.at,
    });
  }
  return { type: "issues", scope: "yours", items, complete, next: null };
}

// A page of indexed results goes on from a cursor the page before gave:
// its offset in rows read, sealed (AES-GCM) to the query and the caller.
// Rows the caller may not read count toward the offset, so an offset of
// the client's own choosing, or one a cursor showed, would tell how many
// such rows match: the offset is neither shown nor taken.
const cursorKeys = new Map<string, Promise<CryptoKey>>();

function cursorKey(context: ApiContext): Promise<CryptoKey> {
  const pepper = context.env.PAT_PEPPER;
  let key = cursorKeys.get(pepper);
  if (key === undefined) {
    key = (async () => {
      const root = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(pepper),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      // Its own key, derived, so a cursor is no use elsewhere.
      const derived = await crypto.subtle.sign(
        "HMAC",
        root,
        new TextEncoder().encode("ore search cursor sealed"),
      );
      return crypto.subtle.importKey(
        "raw",
        derived,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    cursorKeys.set(pepper, key);
  }
  return key;
}

// What a cursor is bound to: the search type, the caller and the query.
async function cursorBinding(
  context: ApiContext,
  type: string,
): Promise<Uint8Array> {
  const caller = (await callerOf(context))?.user.login ?? "";
  const q = context.url.searchParams.get("q") ?? "";
  return new TextEncoder().encode(`${type}\n${caller}\n${q}`);
}

// A 12-byte IV, then the offset as 4 bytes (a fixed length, so the
// cursor's length tells nothing) sealed with its 16-byte tag.
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{43}$/;

async function sealCursor(
  context: ApiContext,
  type: string,
  offset: number,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new Uint8Array(4);
  new DataView(plain.buffer).setUint32(0, offset);
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: await cursorBinding(context, type),
    },
    await cursorKey(context),
    plain,
  );
  const bytes = new Uint8Array(iv.length + sealed.byteLength);
  bytes.set(iv);
  bytes.set(new Uint8Array(sealed), iv.length);
  return toBase64Url(bytes);
}

// The offset a cursor stands for: 0 without one.
async function readCursor(
  context: ApiContext,
  type: string,
  raw: string | null,
): Promise<number> {
  if (raw === null || raw === "" || raw === "0") return 0;
  const refused = new HttpError(
    "unprocessable",
    "offset must be the next cursor of an earlier page of this search",
  );
  if (!CURSOR_PATTERN.test(raw)) throw refused;
  const bytes = fromBase64Url(raw);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.slice(0, 12),
        additionalData: await cursorBinding(context, type),
      },
      await cursorKey(context),
      bytes.slice(12),
    );
  } catch {
    throw refused;
  }
  if (plain.byteLength !== 4) throw refused;
  const offset = new DataView(plain).getUint32(0);
  if (offset > MAX_OFFSET) throw refused;
  return offset;
}

// The page with its next offset as a cursor.
async function withCursor<T extends { readonly next: number | null }>(
  context: ApiContext,
  type: string,
  page: T,
): Promise<Omit<T, "next"> & { next: string | null }> {
  return {
    ...page,
    next:
      page.next === null ? null : await sealCursor(context, type, page.next),
  };
}

export const search: ApiHandler = async (context) => {
  const params = context.url.searchParams;
  const query = parseQuery(params.get("q") ?? "");
  const type = params.get("type") ?? "repositories";
  if (type !== "repositories" && type !== "issues" && type !== "code")
    throw new HttpError(
      "unprocessable",
      "type must be repositories, issues or code",
    );
  if (type === "repositories") return json(await searchRepos(context, query));
  if (type === "code") {
    const offset = await readCursor(context, type, params.get("offset"));
    return json(
      await withCursor(
        context,
        type,
        await searchCodeIndex(
          context,
          context.env.SEARCH,
          query,
          params.get("q") ?? "",
          offset,
        ),
      ),
    );
  }
  const rawBefore = params.get("before");
  if (rawBefore !== null && !/^[1-9][0-9]{0,8}$/.test(rawBefore))
    throw new HttpError("unprocessable", "before must be a number");
  const db = context.env.SEARCH;
  // Words the index can match: "->" alone is searched by the scan.
  if (db !== undefined && query.terms.some(indexable)) {
    if (rawBefore !== null)
      throw new HttpError(
        "unprocessable",
        "a search with words pages with offset, not before",
      );
    const offset = await readCursor(context, type, params.get("offset"));
    try {
      return json(
        await withCursor(
          context,
          type,
          await searchIndex(context, db, query, offset),
        ),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // The index is out of reach: the bounded scan answers instead.
      log("error", "search.index_unavailable", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (query.repo !== null)
    return json(
      await searchOneRepo(
        context,
        { ...query, repo: query.repo },
        rawBefore === null ? null : Number(rawBefore),
      ),
    );
  return json(await searchYourWork(context, query));
};
