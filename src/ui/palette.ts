// The command palette (Ctrl+K or Cmd+K, ui/palette.ts): which commands a
// page offers and how typed text picks among them. Import-free, so the
// browser and the tests share it.

export interface Command {
  // What the row says, and what typing matches.
  readonly title: string;
  // Where it goes.
  readonly href: string;
  // A group shown beside it: "Site", "Repository", "Search", ...
  readonly group: string;
  // More words typing may match ("issues" for "Go to issues").
  readonly keywords?: string;
  // A shortcut to act on once there (src/ui/shortcuts.ts): "c" opens the
  // page's create form.
  readonly then?: string;
}

// The most rows shown.
export const MAX_ROWS = 12;
// Rows kept for matching commands when extra rows (found repositories,
// searches) would crowd them out.
const MIN_COMMAND_ROWS = 4;
// Repositories found by typing, at most.
export const MAX_FOUND = 5;

export interface PageContext {
  readonly signedIn: boolean;
  // "owner/name" on a repository's pages, else null.
  readonly repo: string | null;
  // Whether that repository is archived (read-only: nothing to create).
  readonly archived?: boolean;
  // The repository's tabs shown on the page, as [label, href].
  readonly tabs: readonly (readonly [string, string])[];
}

const enc = encodeURIComponent;

// The commands a page offers before anything is typed.
export function pageCommands(page: PageContext): Command[] {
  const site: Command[] = [
    { title: "Go home", href: "/", group: "Site", keywords: "dashboard" },
    {
      title: "Go to Explore",
      href: "/explore",
      group: "Site",
      keywords: "public repositories topics",
    },
  ];
  if (page.signedIn)
    site.push(
      {
        title: "Go to your work",
        href: "/work",
        group: "Site",
        keywords: "issues pull requests reviews assigned",
      },
      {
        title: "Go to notifications",
        href: "/settings/notifications",
        group: "Site",
        keywords: "inbox",
      },
      { title: "Go to your stars", href: "/settings/stars", group: "Site" },
      {
        title: "Go to saved replies",
        href: "/settings/replies",
        group: "Site",
        keywords: "canned responses templates",
      },
      {
        title: "Go to settings",
        href: "/settings",
        group: "Site",
        keywords: "tokens ssh keys account",
      },
      {
        title: "New repository",
        href: "/",
        then: "c",
        group: "Site",
        keywords: "create import",
      },
    );
  else site.push({ title: "Sign in", href: "/login", group: "Site" });
  if (page.repo === null) return site;
  const repo: Command[] = page.tabs.map(([label, href]) => ({
    title: `${page.repo} · ${label}`,
    href,
    group: "Repository",
  }));
  repo.push({
    title: `${page.repo} · Search code`,
    href: `/${page.repo}/search`,
    group: "Repository",
    keywords: "files find",
  });
  if (page.signedIn && page.archived !== true)
    repo.push(
      {
        title: `${page.repo} · New issue`,
        href: `/${page.repo}/issues`,
        then: "c",
        group: "Repository",
        keywords: "create open bug",
      },
      {
        title: `${page.repo} · Compare and open a pull request`,
        href: `/${page.repo}/compare`,
        group: "Repository",
        keywords: "new pull request branch",
      },
    );
  return [...repo, ...site];
}

// What typed text adds: searches across ore, within this repository, and
// for a signed-in viewer, among their own issues and pull requests.
export function searchCommands(
  text: string,
  repo: string | null,
  signedIn = true,
): Command[] {
  const q = text.trim();
  if (q === "") return [];
  const found: Command[] = [];
  if (repo !== null)
    found.push({
      title: `Search issues and pull requests in ${repo} for “${q}”`,
      href: `/search?type=issues&q=${enc(`repo:${repo} ${q}`)}`,
      group: "Search",
    });
  found.push({
    title: `Search repositories for “${q}”`,
    href: `/search?type=repositories&q=${enc(q)}`,
    group: "Search",
  });
  if (signedIn)
    found.push({
      title: `Search your issues and pull requests for “${q}”`,
      href: `/search?type=issues&q=${enc(q)}`,
      group: "Search",
    });
  return found;
}

// How well `text` picks `command`: null for no match, else higher is
// better. Every typed character must appear in order (ignoring case);
// matches at the start of words, and runs of them, count most.
export function score(command: Command, text: string): number | null {
  const query = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (query === "") return 0;
  const best = Math.max(
    match(command.title.toLowerCase(), query) ?? -Infinity,
    // Keywords help, a little less than the title.
    (match((command.keywords ?? "").toLowerCase(), query) ?? -Infinity) - 2,
  );
  return best === -Infinity ? null : best;
}

function match(haystack: string, query: string): number | null {
  if (haystack === "") return null;
  // A contiguous match is best, at a word's start better still.
  const at = haystack.indexOf(query);
  if (at !== -1)
    return (
      100 + query.length * 2 - at / 10 + (wordStart(haystack, at) ? 20 : 0)
    );
  let total = 0;
  let from = 0;
  let previous = -2;
  for (const char of query) {
    if (char === " ") continue;
    const found = haystack.indexOf(char, from);
    if (found === -1) return null;
    total += 1;
    if (found === previous + 1) total += 2;
    if (wordStart(haystack, found)) total += 3;
    previous = found;
    from = found + 1;
  }
  return total - haystack.length / 50;
}

function wordStart(text: string, at: number): boolean {
  return at === 0 || /[\s/·._-]/.test(text[at - 1] ?? "");
}

// The rows for `text`: matching commands, best first (ties keep their
// order), then the extra rows (found repositories, then searches), at
// most MAX_ROWS. Extras take the place of weaker commands, down to
// MIN_COMMAND_ROWS of them; an extra going where a command already goes
// is left out.
export function rank(
  commands: readonly Command[],
  text: string,
  extra: readonly Command[] = [],
): Command[] {
  const scored = commands
    .map((command, i) => ({ command, i, score: score(command, text) }))
    .filter(
      (row): row is { command: Command; i: number; score: number } =>
        row.score !== null,
    )
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((row) => row.command);
  const hrefs = new Set(commands.map((command) => command.href));
  const extras = extra.filter((row) => !hrefs.has(row.href));
  const room = Math.max(
    MAX_ROWS - extras.length,
    Math.min(MIN_COMMAND_ROWS, scored.length),
  );
  return [...scored.slice(0, room), ...extras].slice(0, MAX_ROWS);
}
