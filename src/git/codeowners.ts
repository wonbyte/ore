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
// `?` one character. A pattern also matches everything under a directory
// it names. The last matching line wins. Owners are `@login` of a user or
// `@name` of an organisation (any of its members); GitHub's teams, e-mail
// owners, `!` negation and `[...]` ranges are reported as errors and the
// line is skipped.

export const CODEOWNERS_PATHS = [
  ".ore/CODEOWNERS",
  "CODEOWNERS",
  ".github/CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

// Bounds: a larger file, or a line past the limits, is reported rather
// than read.
export const MAX_CODEOWNERS_BYTES = 128 * 1024;
export const MAX_CODEOWNERS_RULES = 1000;
export const MAX_OWNERS_PER_RULE = 50;
const MAX_PATTERN_LENGTH = 512;

const OWNER = /^@([a-z0-9][a-z0-9._-]{0,62})$/;

export interface OwnerRule {
  readonly line: number;
  readonly pattern: string;
  // Logins and organisation names, lower case, without the "@".
  readonly owners: readonly string[];
  readonly match: RegExp;
}

export interface CodeOwnersError {
  readonly line: number;
  readonly message: string;
}

export interface CodeOwners {
  readonly rules: readonly OwnerRule[];
  readonly errors: readonly CodeOwnersError[];
}

function escape(char: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char;
}

// The pattern as an anchored regular expression over a path such as
// "src/api/pulls.ts", or a reason it cannot be one.
export function patternRegExp(raw: string): RegExp | string {
  if (raw.length > MAX_PATTERN_LENGTH)
    return `pattern longer than ${MAX_PATTERN_LENGTH} characters`;
  if (raw.startsWith("!")) return "negated patterns (!) are not supported";
  if (raw.includes("[") || raw.includes("]"))
    return "character ranges ([...]) are not supported";
  let pattern = raw.startsWith("\\#") ? raw.slice(1) : raw;
  const directory = pattern.endsWith("/");
  if (directory) pattern = pattern.replace(/\/+$/, "");
  const anchored = pattern.includes("/");
  pattern = pattern.replace(/^\/+/, "");
  if (pattern === "") return directory ? "^.+$" : "pattern is empty";
  let body = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*" && pattern[i + 1] === "*") {
      while (pattern[i + 1] === "*") i++;
      if (pattern[i + 1] === "/") {
        i++;
        body += "(?:.*/)?";
      } else body += ".*";
    } else if (char === "*") body += "[^/]*";
    else if (char === "?") body += "[^/]";
    else body += escape(char);
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  // A directory pattern covers what is under it; any other pattern the
  // path itself, or what is under it when the path names a directory.
  const suffix = directory ? "/.*$" : "(?:/.*)?$";
  return new RegExp(prefix + body + suffix, "s");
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
    const [pattern, ...rest] = content.split(/\s+/) as [string, ...string[]];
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
        bad = owner.includes("/")
          ? `${owner}: teams are not supported; name a user or an organisation`
          : `${owner}: owners are @login of a user or @name of an organisation`;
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
// approval, an organisation by the approval of any of its members.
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
