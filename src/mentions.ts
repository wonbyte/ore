// Mentions and references in user-written Markdown: `@login` names a
// user (who is notified), `#123` an issue or pull request of the same
// repository. Both count only in prose: not inside code (fenced blocks or
// inline spans), links or autolinks, and only after the start of a line,
// a space or an opening bracket, so e-mail addresses and URL fragments
// are left alone. Kept free of imports so the web UI's browser bundle can
// link them as the API notifies them.

// Mentions per text that notify; more are linked but not notified.
export const MAX_MENTIONS = 20;

// What a mention or reference may follow.
const BEFORE = /[\s([{]/;

const MENTION = /^@([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*)/i;
const REFERENCE = /^#([1-9][0-9]{0,8})(?![0-9a-z_])/i;

type Piece =
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "kept"; readonly text: string };

// The text cut into prose, where mentions count, and the rest (code,
// links and autolinks), kept as written.
function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  let prose = "";
  const keep = (kept: string) => {
    if (prose !== "") out.push({ kind: "prose", text: prose });
    prose = "";
    out.push({ kind: "kept", text: kept });
  };
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    const rest = text.slice(i);
    // A fenced code block, to its closing fence or the end.
    if (lineStart) {
      const fence = /^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(rest);
      if (fence !== null) {
        const marker = fence[2] as string;
        const close = new RegExp(
          `\\n {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*(?=\\n|$)`,
        );
        const after = rest.slice(fence[0].length - 1);
        const found = close.exec(after);
        const end =
          found === null
            ? rest.length
            : fence[0].length - 1 + found.index + found[0].length;
        keep(rest.slice(0, end));
        i += end;
        lineStart = false;
        continue;
      }
    }
    const char = text[i] as string;
    if (char === "`") {
      // An inline code span: a run of backticks to the same run.
      const run = /^`+/.exec(rest)?.[0] as string;
      const close = rest.indexOf(run, run.length);
      if (close !== -1) {
        keep(rest.slice(0, close + run.length));
        i += close + run.length;
        lineStart = false;
        continue;
      }
    }
    if (char === "<") {
      const auto = /^<[a-z][a-z0-9+.-]*:[^\s<>]*>/i.exec(rest);
      if (auto !== null) {
        keep(auto[0]);
        i += auto[0].length;
        lineStart = false;
        continue;
      }
    }
    if (char === "[" || (char === "!" && text[i + 1] === "[")) {
      // A link or image: its text and destination are the author's.
      const link = /^!?\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])?/.exec(rest);
      if (link !== null && link[0].length > (char === "!" ? 2 : 1)) {
        keep(link[0]);
        i += link[0].length;
        lineStart = false;
        continue;
      }
    }
    if (char === "\\" && i + 1 < text.length) {
      // An escaped character is never a mention's start.
      prose += text.slice(i, i + 2);
      i += 2;
      lineStart = false;
      continue;
    }
    prose += char;
    lineStart = char === "\n";
    i++;
  }
  if (prose !== "") out.push({ kind: "prose", text: prose });
  return out;
}

// Calls `found` for each mention or reference in a prose piece.
function scan(
  text: string,
  found: (
    at: number,
    match: string,
    kind: "mention" | "reference",
    value: string,
  ) => void,
): void {
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== "@" && char !== "#") continue;
    if (i > 0 && !BEFORE.test(text[i - 1] as string)) continue;
    const rest = text.slice(i);
    const match = char === "@" ? MENTION.exec(rest) : REFERENCE.exec(rest);
    if (match === null) continue;
    found(
      i,
      match[0],
      char === "@" ? "mention" : "reference",
      (match[1] as string).toLowerCase(),
    );
    i += match[0].length - 1;
  }
}

// The logins a text mentions, lower case, first mention first, at most
// MAX_MENTIONS.
export function mentions(text: string): string[] {
  const found: string[] = [];
  for (const piece of pieces(text)) {
    if (piece.kind !== "prose") continue;
    scan(piece.text, (_at, _match, kind, value) => {
      if (kind === "mention" && !found.includes(value)) found.push(value);
    });
  }
  return found.slice(0, MAX_MENTIONS);
}

// An event's `mentions` field: absent when the text names nobody.
export function mentionField(logins: readonly string[]): {
  readonly mentions?: readonly string[];
} {
  return logins.length === 0 ? {} : { mentions: logins };
}

// The mentions in `after` that `before` did not have: an edit notifies
// only the people it adds.
export function newMentions(before: string, after: string): string[] {
  const had = new Set(mentions(before));
  return mentions(after).filter((login) => !had.has(login));
}

// The text with mentions linked to their profiles and references to
// `/<owner>/<name>/number/<n>`, which finds the issue or pull request.
export function linkMentions(
  text: string,
  repo: { readonly owner: string; readonly name: string } | null,
): string {
  let out = "";
  for (const piece of pieces(text)) {
    if (piece.kind !== "prose") {
      out += piece.text;
      continue;
    }
    let last = 0;
    scan(piece.text, (at, match, kind, value) => {
      if (kind === "reference" && repo === null) return;
      const href =
        kind === "mention"
          ? `/${value}`
          : `/${repo?.owner}/${repo?.name}/number/${value}`;
      out += `${piece.text.slice(last, at)}[${match}](${href})`;
      last = at + match.length;
    });
    out += piece.text.slice(last);
  }
  return out;
}
