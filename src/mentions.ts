// Mentions and references in user-written Markdown: `@login` names a
// user (who is notified), `@org/team` one of an organisation's teams
// (whose members are), `#123` an issue or pull request of the same
// repository. Both count only in prose: not inside code (fenced or
// indented blocks, inline spans), links or autolinks, and never right
// after a word character, so e-mail addresses and URL fragments are left
// alone. Kept free of imports so the web UI's browser bundle can
// link them as the API notifies them.

// Mentions per text that notify; more are linked but not notified.
export const MAX_MENTIONS = 20;

// What a mention or reference may follow: a space, an opening bracket,
// emphasis or a quote, never a word character (so e-mail addresses and
// URL fragments are left alone).
const BEFORE = /[\s([{*_~"'>]/;

// A login's characters (NAME_PATTERN in src/catalog/model.ts); trailing
// dots are taken as punctuation.
const MENTION =
  /^@([a-z0-9][a-z0-9._-]*)(?:\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)(?![a-z0-9_-]))?/i;
const MAX_LOGIN = 63;
const REFERENCE = /^#([1-9][0-9]{0,8})(?![0-9a-z_])/i;

type Range = readonly [start: number, end: number];

// The parts of the text where mentions do not count, in order: fenced and
// indented code blocks, inline code spans, links, images, autolinks and
// escaped characters.
function keptRanges(text: string): Range[] {
  const kept: Range[] = [];
  const lines: Range[] = [];
  for (let at = 0; at <= text.length;) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline;
    lines.push([at, end]);
    at = end + 1;
  }
  // Whether an indented line here starts or continues a code block (not
  // right after a paragraph line, which it would continue).
  let codeMayStart = true;
  let paragraph: number | null = null;
  const endParagraph = (end: number) => {
    if (paragraph !== null) inline(text, paragraph, end, kept);
    paragraph = null;
  };
  for (let index = 0; index < lines.length; index++) {
    const [start, end] = lines[index] as Range;
    const line = text.slice(start, end);
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (
      fence !== null &&
      !((fence[1] as string)[0] === "`" && (fence[2] as string).includes("`"))
    ) {
      endParagraph(start);
      const marker = fence[1] as string;
      const close = new RegExp(
        `^[ \\t]*\\${marker[0]}{${marker.length},}[ \\t]*$`,
      );
      let last = lines.length - 1;
      for (let next = index + 1; next < lines.length; next++) {
        const [s, e] = lines[next] as Range;
        if (close.test(text.slice(s, e))) {
          last = next;
          break;
        }
      }
      kept.push([start, (lines[last] as Range)[1]]);
      index = last;
      codeMayStart = true;
      continue;
    }
    if (line.trim() === "") {
      endParagraph(start);
      codeMayStart = true;
      continue;
    }
    if (codeMayStart && paragraph === null && /^(?: {4}|\t)/.test(line)) {
      kept.push([start, end]);
      continue;
    }
    codeMayStart = false;
    if (paragraph === null) paragraph = start;
  }
  endParagraph(text.length);
  return kept.sort((a, b) => a[0] - b[0]);
}

// Inline code, links, autolinks and escapes within one paragraph.
function inline(text: string, from: number, to: number, kept: Range[]): void {
  // The next "]", ")" and line break at or after a position (`to` when
  // there is none), each remembered with the position it was looked up
  // from. Lookups move forward, so each is a scan of text not yet
  // scanned: a paragraph of "[" with no "]" on its line costs one pass,
  // not one pass per "[".
  const found = new Map<string, readonly [from: number, at: number]>();
  const next = (char: string, at: number): number => {
    const known = found.get(char);
    if (known !== undefined && known[0] <= at && at <= known[1])
      return known[1];
    const index = text.indexOf(char, at);
    const end = index === -1 || index > to ? to : index;
    found.set(char, [at, end]);
    return end;
  };
  for (let i = from; i < to;) {
    const char = text[i] as string;
    const rest = text.slice(i, to);
    if (char === "\\" && i + 1 < to) {
      // An escaped character is never a mention's start.
      kept.push([i, i + 2]);
      i += 2;
      continue;
    }
    if (char === "`") {
      // An inline code span: a run of backticks to a run of the same
      // length, within the paragraph.
      const run = (/^`+/.exec(rest) as RegExpExecArray)[0];
      const close = new RegExp(`(?<!\`)\`{${run.length}}(?!\`)`, "g");
      close.lastIndex = run.length;
      const found = close.exec(rest);
      if (found !== null) {
        const end = i + found.index + run.length;
        kept.push([i, end]);
        i = end;
      } else i += run.length;
      continue;
    }
    if (char === "<") {
      const auto = /^<[a-z][a-z0-9+.-]*:[^\s<>]*>/i.exec(rest);
      if (auto !== null) {
        kept.push([i, i + auto[0].length]);
        i += auto[0].length;
        continue;
      }
    }
    if (char === "[" || (char === "!" && text[i + 1] === "[")) {
      // A link or image: its text and destination are the author's.
      // `[text]`, then `(destination)` or `[reference]`, each on one line.
      const line = next("\n", i);
      const close = next("]", char === "!" ? i + 2 : i + 1);
      if (close < line) {
        let end = close + 1;
        const after = text[end];
        const closer = after === "(" ? ")" : after === "[" ? "]" : null;
        if (closer !== null) {
          const last = next(closer, end + 1);
          if (last < line) end = last + 1;
        }
        kept.push([i, end]);
        i = end;
        continue;
      }
    }
    i++;
  }
}

interface Found {
  readonly at: number;
  readonly match: string;
  readonly kind: "mention" | "reference";
  readonly value: string;
}

// Each mention or reference in the text's prose, in order.
function scan(text: string): Found[] {
  const kept = keptRanges(text);
  const out: Found[] = [];
  let range = 0;
  for (let i = 0; i < text.length; i++) {
    while (range < kept.length && (kept[range] as Range)[1] <= i) range++;
    const next = kept[range];
    if (next !== undefined && next[0] <= i) {
      i = next[1] - 1;
      continue;
    }
    const char = text[i];
    if (char !== "@" && char !== "#") continue;
    if (i > 0 && !BEFORE.test(text[i - 1] as string)) continue;
    const rest = text.slice(i, next === undefined ? text.length : next[0]);
    if (char === "#") {
      const match = REFERENCE.exec(rest);
      if (match === null) continue;
      out.push({
        at: i,
        match: match[0],
        kind: "reference",
        value: match[1] as string,
      });
      i += match[0].length - 1;
      continue;
    }
    const match = MENTION.exec(rest);
    if (match === null) continue;
    const start = i;
    i += match[0].length - 1;
    const team = match[2];
    // A login's trailing dots are punctuation; a team's organisation is
    // followed by its "/". Trimmed by hand: `/\.+$/` rescanned a long run
    // of dots from each of them.
    const captured = match[1] as string;
    let length = captured.length;
    if (team === undefined)
      while (length > 0 && captured[length - 1] === ".") length--;
    if (length > MAX_LOGIN) continue;
    const login = captured.slice(0, length);
    const name = team === undefined ? login : `${login}/${team}`;
    out.push({
      at: start,
      match: `@${name}`,
      kind: "mention",
      value: name.toLowerCase(),
    });
  }
  return out;
}

// The logins and teams ("org/team") a text mentions, lower case, first
// mention first, at most MAX_MENTIONS.
export function mentions(text: string): string[] {
  const found: string[] = [];
  for (const { kind, value } of scan(text))
    if (kind === "mention" && !found.includes(value)) found.push(value);
  return found.slice(0, MAX_MENTIONS);
}

// An event's `mentions` field: absent when the text names nobody.
export function mentionField(logins: readonly string[]): {
  readonly mentions?: readonly string[];
} {
  return logins.length === 0 ? {} : { mentions: logins };
}

// The most logins one text tells of a mention over its whole life.
export const MAX_MENTIONED = 100;

// An edit's mentions: `added`, those never mentioned in any earlier
// version of the text (so removing and adding a mention again tells
// nobody twice), and `mentioned`, the record's list of everyone told,
// kept on the record. A record from before the list was kept counts the
// mentions of its current text.
export function editMentions(
  current: { readonly body: string; readonly mentioned?: readonly string[] },
  after: string,
): { added: string[]; mentioned: string[] } {
  const had = current.mentioned ?? mentions(current.body);
  const known = new Set(had);
  const added = mentions(after)
    .filter((login) => !known.has(login))
    .slice(0, Math.max(0, MAX_MENTIONED - had.length));
  return { added, mentioned: [...had, ...added] };
}

// The text with mentions linked to their profiles and references to
// `/<owner>/<name>/number/<n>`, which finds the issue or pull request.
export function linkMentions(
  text: string,
  repo: { readonly owner: string; readonly name: string } | null,
): string {
  let out = "";
  let last = 0;
  for (const { at, match, kind, value } of scan(text)) {
    if (kind === "reference" && repo === null) continue;
    const slash = value.indexOf("/");
    const href =
      kind !== "mention"
        ? `/${repo?.owner}/${repo?.name}/number/${value}`
        : slash === -1
          ? `/${value}`
          : `/settings/orgs/${value.slice(0, slash)}/teams/${value.slice(slash + 1)}`;
    out += `${text.slice(last, at)}[${match}](${href})`;
    last = at + match.length;
  }
  out += text.slice(last);
  return out;
}
