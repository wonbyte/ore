// HTML inside user-written Markdown, turned into the Markdown it means.
// effect/ui's parser shows raw HTML as text (it never renders it), so a
// README written for GitHub, with a centred <p>, <picture>, <img> badges,
// <a> links and <br>, read as a page of tags. This keeps the parser's
// guarantees: what comes out is still Markdown, parsed and escaped as
// any other, with the parser's URL rules, so no tag or attribute from
// the text ever reaches the page. Only tags named below are converted;
// any other `<word>` stays as it was written, so `Vec<String>` in prose
// still reads as written. Code (fenced and indented blocks, inline spans)
// is left alone. Kept free of imports so the browser bundle and the
// tests can use it.
//
// Also here: relative links and images in a repository's files, resolved
// against the file's directory, and GitHub-style heading anchors.

// Tags whose line starts an HTML block (CommonMark's type 6 block tags,
// plus the inline tags a README's header often starts a line with).
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "picture",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

// Inline tags whose markers are kept; the rest of INLINE_TAGS are dropped
// and their text kept.
const MARKS: Record<string, string> = {
  b: "**",
  strong: "**",
  i: "*",
  em: "*",
  s: "~~",
  del: "~~",
  strike: "~~",
  code: "`",
  kbd: "`",
  samp: "`",
};

const INLINE_TAGS = new Set([
  ...Object.keys(MARKS),
  "a",
  "abbr",
  "big",
  "br",
  "font",
  "img",
  "ins",
  "mark",
  "small",
  "source",
  "span",
  "sub",
  "sup",
  "u",
  "wbr",
]);

// Blocks whose text is dropped whole.
const DROPPED = new Set(["script", "style", "textarea", "iframe", "noscript"]);

const KNOWN = new Set([...BLOCK_TAGS, ...INLINE_TAGS, ...DROPPED, "pre"]);

// One tag: its name, whether it closes, and its attributes' text (which
// may end in spaces and a self-closing "/": convertTags drops them).
// One part takes the attributes, so a "<a" before a long run of spaces
// with no ">" fails in one pass: with `\s+`, a lazy `[^<>]*?` and `\s*`
// side by side, the regex tried every way to split the run among them
// (cubic work, seconds of CPU for a few kilobytes of a comment).
const TAG = /<(\/?)([a-z][a-z0-9-]*)((?:\s[^<>]*)?)\/?>/gi;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, name) => {
    const lower = (name as string).toLowerCase();
    if (lower.startsWith("#x")) return safeChar(parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return safeChar(parseInt(lower.slice(1), 10));
    return ENTITIES[lower] ?? all;
  });
}

function safeChar(code: number): string {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    ? String.fromCodePoint(code)
    : "\ufffd";
}

function attributes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const pattern =
    /([a-z_:][a-z0-9_:.-]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[2] ?? "";
    const value =
      raw.startsWith('"') || raw.startsWith("'") ? raw.slice(1, -1) : raw;
    const name = (match[1] as string).toLowerCase();
    if (!out.has(name)) out.set(name, decode(value));
  }
  return out;
}

// A URL a link or image may point at (the parser's own rule: relative,
// or http, https, mailto, tel).
function allowedUrl(url: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  return (
    scheme === null ||
    ["http", "https", "mailto", "tel"].includes(
      (scheme[1] as string).toLowerCase(),
    )
  );
}

// A link destination, written so the parser reads it as one.
function destination(url: string): string {
  return url
    .trim()
    .replace(
      /[\s()<>\\]/g,
      (char) =>
        `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
}

function altText(text: string): string {
  return text.replace(/[\\[\]]/g, (char) => `\\${char}`).replace(/\s+/g, " ");
}

// An image, in Markdown. `theme` marks one of a <picture>'s pair with
// GitHub's fragments, which ore's stylesheet shows in that theme only.
function image(attrs: Map<string, string>, theme?: "dark" | "light"): string {
  const src = (attrs.get("src") ?? "").trim();
  if (src === "" || !allowedUrl(src)) return altText(attrs.get("alt") ?? "");
  const marked =
    theme === undefined || src.includes("#")
      ? src
      : `${src}#gh-${theme}-mode-only`;
  return `![${altText(attrs.get("alt") ?? "")}](${destination(marked)})`;
}

interface State {
  // Each open <a>: its destination, or null for one that is not a link.
  links: (string | null)[];
  // Each open list: whether it is numbered.
  lists: boolean[];
  // Whether the next <li> is its list's first.
  firstItem: boolean;
  // Inside a <picture>: the source for a dark theme, once seen.
  picture: { dark: string | null } | null;
}

// The tags in one run of text (no code in it) turned into Markdown.
function convertTags(text: string, state: State): string {
  return text.replace(
    TAG,
    (all, closing: string, rawName: string, attrs: string) => {
      const trimmed = attrs.trimEnd();
      const rest = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
      const name = rawName.toLowerCase();
      if (!KNOWN.has(name) || DROPPED.has(name) || name === "pre") return all;
      const close = closing === "/";
      const mark = MARKS[name];
      if (mark !== undefined) return mark;
      switch (name) {
        case "br":
          return close ? "" : "\u0000br\u0000";
        case "a": {
          if (close) {
            const href = state.links.pop();
            return href === undefined || href === null ? "" : `](${href})`;
          }
          const href = attributes(rest).get("href")?.trim();
          const kept =
            href !== undefined && href !== "" && allowedUrl(href)
              ? destination(href)
              : null;
          state.links.push(kept);
          return kept === null ? "" : "[";
        }
        case "img": {
          const attrs = attributes(rest);
          const dark = state.picture?.dark ?? null;
          if (dark === null) return image(attrs);
          const pair = new Map(attrs).set("src", dark);
          return `${image(pair, "dark")}${image(attrs, "light")}`;
        }
        case "picture":
          state.picture = close ? null : { dark: null };
          return "\n\n";
        case "source": {
          const attrs = attributes(rest);
          const media = attrs.get("media") ?? "";
          const srcset = (attrs.get("srcset") ?? "").trim().split(/\s+/)[0];
          if (
            state.picture !== null &&
            /prefers-color-scheme:\s*dark/i.test(media) &&
            srcset !== undefined &&
            srcset !== ""
          )
            state.picture.dark = srcset;
          return "";
        }
        case "hr":
          return "\n\n---\n\n";
        case "ul":
        case "ol":
          if (close) state.lists.pop();
          else state.lists.push(name === "ol");
          state.firstItem = !close;
          return "\n\n";
        case "li":
          // Marked, so the space before an item folds to one line break
          // (blank lines between items would make the list loose).
          // A list's first item starts its own block.
          if (close) return "";
          {
            const first = state.firstItem;
            state.firstItem = false;
            const marker = state.lists.at(-1) ? "1. " : "- ";
            return first ? `\n\n${marker}` : `\u0001 ${marker}`;
          }
        case "summary":
          return close ? "**\n\n" : "\n\n**";
        case "td":
        case "th":
          return " ";
        default:
          if (/^h[1-6]$/.test(name))
            return close ? "\n\n" : `\n\n${"#".repeat(Number(name[1]))} `;
          return BLOCK_TAGS.has(name) ? "\n\n" : "";
      }
    },
  );
}

// List items on lines of their own, with no blank line between them:
// each marker, with the space before it, becomes one line break. Split
// and trimmed by hand: `/\s*\u0001 /g` rescanned a long run of spaces
// from each of its characters (quadratic work on any long run).
function items(text: string): string {
  const parts = text.split("\u0001 ");
  return parts
    .map((part, index) => (index < parts.length - 1 ? part.trimEnd() : part))
    .join("\n");
}

// Tags in a prose line, outside its inline code spans.
function convertProse(line: string, state: State): string {
  let out = "";
  let last = 0;
  for (const span of line.matchAll(/(`+)[^`]*?\1(?!`)/g)) {
    out += convertTags(line.slice(last, span.index), state) + span[0];
    last = span.index + span[0].length;
  }
  // A break at the line's end is the backslash alone: the line's own
  // newline completes it.
  return items(out + convertTags(line.slice(last), state))
    .replace(/\u0000br\u0000[ \t]*$/, "\\")
    .replace(/\u0000br\u0000/g, "\\\n");
}

// Whether a line starts an HTML block: a comment, or a known tag after at
// most three spaces. Inline tags start one only where a paragraph could
// start, block tags anywhere (CommonMark's types 2, 6 and 7).
function blockStart(line: string, inParagraph: boolean): string | null {
  if (/^ {0,3}<!--/.test(line)) return "comment";
  const tag = /^ {0,3}<\/?([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(line);
  if (tag === null) return null;
  const name = (tag[1] as string).toLowerCase();
  if (DROPPED.has(name) || name === "pre") return name;
  if (BLOCK_TAGS.has(name)) return "block";
  if (INLINE_TAGS.has(name) && !inParagraph) {
    // Type 7: the line holds only tags and text after a complete tag.
    return /^ {0,3}<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/i.test(line)
      ? "block"
      : null;
  }
  return null;
}

// An HTML block's lines, converted: each line's indentation dropped (in
// HTML it meant nothing, in Markdown four spaces would make code), runs
// of blank lines folded, and line breaks at a block's end dropped.
function convertBlock(lines: string[], state: State): string {
  const converted = items(convertTags(lines.join("\n"), state))
    .split("\n")
    .map((line) => line.replace(/^[ \t]+/, ""))
    .join("\n");
  return converted
    .replace(/\u0000br\u0000[ \t]*(?=\n[ \t]*(?:\n|$)|$)/g, "")
    .replace(/\u0000br\u0000[ \t]*\n?/g, "\\\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A <pre> block as a fenced code block of its text.
function preBlock(lines: string[]): string {
  const text = decode(lines.join("\n").replace(/<[^<>]*>/g, ""));
  const longest = Math.max(
    2,
    ...[...text.matchAll(/`+/g)].map((m) => m[0].length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${trimNewlines(text)}\n${fence}`;
}

// The text without line breaks at its start and end. By hand: `\n+$`
// rescanned a long run of blank lines from each of its line breaks
// (quadratic work on a <pre> holding many of them).
function trimNewlines(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "\n") start++;
  while (end > start && text[end - 1] === "\n") end--;
  return text.slice(start, end);
}

export function htmlToMarkdown(text: string): string {
  if (!/<[a-z!/]/i.test(text)) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  const state: State = {
    links: [],
    lists: [],
    firstItem: false,
    picture: null,
  };
  let inParagraph = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string;
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (
      fence !== null &&
      !((fence[1] as string)[0] === "`" && (fence[2] as string).includes("`"))
    ) {
      // A fenced code block, copied to its closing fence.
      const marker = fence[1] as string;
      const close = new RegExp(
        `^[ \\t]*\\${marker[0]}{${marker.length},}[ \\t]*$`,
      );
      out.push(line);
      for (index++; index < lines.length; index++) {
        out.push(lines[index] as string);
        if (close.test(lines[index] as string)) break;
      }
      inParagraph = false;
      continue;
    }
    if (line.trim() === "") {
      out.push(line);
      inParagraph = false;
      continue;
    }
    if (!inParagraph && /^(?: {4}|\t)/.test(line)) {
      // An indented code block's line.
      out.push(line);
      continue;
    }
    const kind = blockStart(line, inParagraph);
    if (kind === null) {
      out.push(convertProse(line, state));
      inParagraph = true;
      continue;
    }
    // The block's lines: to the comment's or element's end, or else to
    // the next blank line.
    const ends =
      kind === "comment"
        ? /-->/
        : kind === "block"
          ? null
          : new RegExp(`</${kind}\\s*>`, "i");
    const block: string[] = [];
    for (; index < lines.length; index++) {
      const next = lines[index] as string;
      if (ends === null && next.trim() === "") {
        index--;
        break;
      }
      block.push(next);
      if (ends !== null && ends.test(next)) break;
    }
    if (kind === "comment" || DROPPED.has(kind)) {
      inParagraph = false;
      continue;
    }
    out.push(kind === "pre" ? preBlock(block) : convertBlock(block, state));
    inParagraph = false;
  }
  return out.join("\n");
}

// A relative link or image in a repository file, as a path from the
// repository's root (dot segments resolved) and its fragment. Absolute
// URLs, fragments alone and paths that climb out of the repository
// answer null. A leading slash means the repository's root, as on GitHub.
export function repoPath(
  dir: string,
  url: string,
): {
  readonly path: string;
  readonly hash: string;
  readonly folder: boolean;
} | null {
  if (url === "" || url.startsWith("#") || url.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  const hashAt = url.indexOf("#");
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  let pathPart = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = pathPart.indexOf("?");
  if (queryAt !== -1) pathPart = pathPart.slice(0, queryAt);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  const segments = decoded.startsWith("/")
    ? []
    : dir.split("/").filter((s) => s !== "");
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else segments.push(segment);
  }
  return {
    path: segments.join("/"),
    hash,
    folder: decoded.endsWith("/") || segments.length === 0,
  };
}

// A heading's anchor as GitHub writes it: lower case, punctuation dropped,
// spaces as hyphens; a repeat gets -1, -2 and so on. `seen` counts per
// document.
export function headingSlug(text: string, seen: Map<string, number>): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

// The prefix of heading anchors in user content, so a heading can never
// take the id of one of ore's own elements.
export const ANCHOR_PREFIX = "user-content-";
