// CODEOWNERS: who owns which files of a repository, read from a file in
// the repository itself, as on GitHub. Kept free of imports so the web
// UI's browser bundle can use it too.
//
// The file is read from the pull request's base branch, at the first of
// CODEOWNERS_PATHS that exists. Each line is a pattern and the owners of
// the files it matches:
//
//   *.ts          @alice
//   /docs/        @docs-team-org @bob
//   src/**/db/    @carol
//   /vendor/                      (no owners: unowned, even if * matched)
//
// Patterns follow gitignore, as GitHub's do: a pattern with no slash but
// a trailing one matches at any depth; one with a leading or middle slash
// is anchored at the root; a trailing slash matches only a directory's
// contents; `*` matches within one path segment, `**` across segments and
// `?` one character; a backslash makes the next character literal (`\ `
// for a space, `\#` for a leading "#"). A pattern whose last segment has
// no wildcard also matches everything under a directory it names; as on
// GitHub, `docs/*` matches docs/a.md but not docs/a/b.md. The last
// matching line wins. Owners are `@login` of a user, `@name` of an
// organisation (any of its members) or `@org/team` of one of an
// organisation's teams (any of its members still in the organisation);
// e-mail owners, `!` negation and `[...]` ranges are reported as errors
// and the line is skipped.

// GitHub's order (.github/, the root, docs/), after ore's own place.
export const CODEOWNERS_PATHS = [
  ".ore/CODEOWNERS",
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

// Bounds: a larger file, or a line past the limits, is reported rather
// than read.
export const MAX_CODEOWNERS_BYTES = 128 * 1024;
export const MAX_CODEOWNERS_RULES = 1000;
export const MAX_OWNERS_PER_RULE = 50;
const MAX_PATTERN_LENGTH = 512;

const OWNER =
  /^@([a-z0-9][a-z0-9._-]{0,62}(?:\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)?)$/;

export interface OwnerRule {
  readonly line: number;
  readonly pattern: string;
  // Logins, organisation names and "org/team", lower case, without the
  // "@".
  readonly owners: readonly string[];
  readonly match: PathPattern;
}

export interface CodeOwnersError {
  readonly line: number;
  readonly message: string;
}

export interface CodeOwners {
  readonly rules: readonly OwnerRule[];
  readonly errors: readonly CodeOwnersError[];
}

// A compiled pattern. Matching is a walk over the set of path positions
// each token can reach, so it takes time in proportion to the pattern's
// length times the path's, whatever the pattern: a regular expression of
// many adjacent wildcards would backtrack without bound, and patterns come
// from the repository.
export interface PathPattern {
  test(path: string): boolean;
}

// One step of a pattern: a literal character, `*` (within a segment), `?`
// (one character of a segment), `**` (anything), or `**/` (any number of
// whole directories, none included).
type Token =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "segment" }
  | { readonly kind: "one" }
  | { readonly kind: "any" }
  | { readonly kind: "dirs" };

// How a match may end once the tokens are used: at the end of the path,
// or there or before a "/" (a pattern naming a directory covers what is
// under it).
type Ending = "end" | "end-or-below";

function step(token: Token, path: string, from: boolean[]): boolean[] {
  const n = path.length;
  const to = new Array<boolean>(n + 1).fill(false);
  switch (token.kind) {
    case "char":
      for (let p = 0; p < n; p++)
        if (from[p] && path[p] === token.char) to[p + 1] = true;
      return to;
    case "one":
      for (let p = 0; p < n; p++)
        if (from[p] && path[p] !== "/") to[p + 1] = true;
      return to;
    case "segment": {
      // From each reached position, every position up to the next "/".
      let open = false;
      for (let p = 0; p <= n; p++) {
        if (from[p]) open = true;
        if (open) to[p] = true;
        if (p < n && path[p] === "/") open = false;
      }
      return to;
    }
    case "any": {
      let open = false;
      for (let p = 0; p <= n; p++) {
        if (from[p]) open = true;
        if (open) to[p] = true;
      }
      return to;
    }
    case "dirs": {
      // The position itself, and each position just after a "/" beyond it.
      let open = false;
      for (let p = 0; p <= n; p++) {
        if (from[p]) {
          open = true;
          to[p] = true;
        }
        if (open && p > 0 && path[p - 1] === "/") to[p] = true;
      }
      return to;
    }
  }
}

function compiled(tokens: readonly Token[], ending: Ending): PathPattern {
  return {
    test(path: string): boolean {
      let reached = new Array<boolean>(path.length + 1).fill(false);
      reached[0] = true;
      for (const token of tokens) {
        reached = step(token, path, reached);
        if (!reached.includes(true)) return false;
      }
      if (reached[path.length]) return true;
      if (ending === "end") return false;
      for (let p = 0; p < path.length; p++)
        if (reached[p] && path[p] === "/") return true;
      return false;
    },
  };
}

// The pattern compiled for paths such as "src/api/pulls.ts", or a reason
// it cannot be.
export function patternRegExp(raw: string): PathPattern | string {
  if (raw.length > MAX_PATTERN_LENGTH)
    return `pattern longer than ${MAX_PATTERN_LENGTH} characters`;
  if (raw.startsWith("!")) return "negated patterns (!) are not supported";
  if (/(?:^|[^\\])[[\]]/.test(raw))
    return "character ranges ([...]) are not supported";
  let pattern = raw;
  const directory = pattern.endsWith("/");
  if (directory) pattern = pattern.replace(/\/+$/, "");
  const anchored = pattern.includes("/");
  pattern = pattern.replace(/^\/+/, "");
  // "/" alone is the root directory: everything.
  if (pattern === "")
    return directory
      ? { test: (path: string) => path.length > 0 }
      : "pattern is empty";
  const tokens: Token[] = anchored ? [] : [{ kind: "dirs" }];
  // Whether the last segment has a wildcard: then the pattern names files
  // in its directory, not a directory to match beneath.
  let wild = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "\\" && i + 1 < pattern.length) {
      i++;
      tokens.push({ kind: "char", char: pattern[i] as string });
      continue;
    }
    if (char === "/") wild = false;
    else if (char === "*" || char === "?") wild = true;
    if (char === "*" && pattern[i + 1] === "*") {
      while (pattern[i + 1] === "*") i++;
      if (pattern[i + 1] === "/") {
        i++;
        wild = false;
        tokens.push({ kind: "dirs" });
      } else tokens.push({ kind: "any" });
    } else if (char === "*") tokens.push({ kind: "segment" });
    else if (char === "?") tokens.push({ kind: "one" });
    else tokens.push({ kind: "char", char });
  }
  // A directory pattern covers what is under it; any other pattern the
  // path itself, and what is under it when the path names a directory
  // (unless its last segment has a wildcard).
  if (directory) {
    tokens.push({ kind: "char", char: "/" }, { kind: "any" });
    return compiled(tokens, "end");
  }
  return compiled(tokens, wild ? "end" : "end-or-below");
}

export function parseCodeOwners(text: string): CodeOwners {
  const rules: OwnerRule[] = [];
  const errors: CodeOwnersError[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, full] of lines.entries()) {
    const line = index + 1;
    // A "#" at the start of a line or after a space starts a comment;
    // "\#" at the start is a pattern beginning with "#".
    const comment = full.search(/(?:^|\s)#/);
    const content = (comment === -1 ? full : full.slice(0, comment)).trim();
    if (content === "") continue;
    if (rules.length >= MAX_CODEOWNERS_RULES) {
      errors.push({
        line,
        message: `more than ${MAX_CODEOWNERS_RULES} rules; the rest are ignored`,
      });
      break;
    }
    // Fields split on whitespace a backslash does not escape.
    const [pattern, ...rest] = content.match(/(?:\\.|\S)+/g) as [
      string,
      ...string[],
    ];
    const match = patternRegExp(pattern);
    if (typeof match === "string") {
      errors.push({ line, message: match });
      continue;
    }
    const owners: string[] = [];
    let bad: string | null = null;
    for (const owner of rest) {
      const found = OWNER.exec(owner.toLowerCase());
      if (found === null) {
        bad = `${owner}: owners are @login of a user, @name of an organisation or @org/team of a team`;
        break;
      }
      const name = found[1] as string;
      if (!owners.includes(name)) owners.push(name);
    }
    if (bad === null && owners.length > MAX_OWNERS_PER_RULE)
      bad = `more than ${MAX_OWNERS_PER_RULE} owners`;
    if (bad !== null) {
      errors.push({ line, message: bad });
      continue;
    }
    rules.push({ line, pattern, owners, match });
  }
  return { rules, errors };
}

// The owners of one path: those of the last line matching it, empty when
// that line names none or no line matches.
export function ownersOf(
  codeOwners: CodeOwners,
  path: string,
): readonly string[] {
  for (let i = codeOwners.rules.length - 1; i >= 0; i--) {
    const rule = codeOwners.rules[i] as OwnerRule;
    if (rule.match.test(path)) return rule.owners;
  }
  return [];
}

export interface OwnedFile {
  readonly path: string;
  readonly owners: readonly string[];
}

// The owned files no owner has approved: an owner approves by their own
// approval, an organisation or a team ("org/team") by the approval of any
// of its members in `members`.
export function unapprovedFiles(
  files: readonly OwnedFile[],
  approvers: ReadonlySet<string>,
  members: ReadonlyMap<string, ReadonlySet<string>>,
): OwnedFile[] {
  const approves = (owner: string): boolean => {
    if (approvers.has(owner)) return true;
    const org = members.get(owner);
    if (org === undefined) return false;
    for (const login of approvers) if (org.has(login)) return true;
    return false;
  };
  return files.filter(
    (file) => file.owners.length > 0 && !file.owners.some(approves),
  );
}
