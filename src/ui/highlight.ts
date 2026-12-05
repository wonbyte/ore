// Syntax highlighting for file views and diffs: a small tokenizer, no
// dependencies, run on the server and in the browser alike. It knows
// comments, strings, numbers, keywords, constants and types for the
// common languages (picked by file name), and tags and attributes for
// markup; anything else is plain text. Block comments and multi-line
// strings carry from one line to the next, so a file is tokenized as a
// whole and its lines come back one array of tokens each.
//
// Import-free, so tests and the server use it as the UI does.

export type TokenKind =
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "constant"
  | "type"
  | "function"
  | "tag"
  | "attr"
  | "heading"
  | "plain";

export interface Token {
  readonly text: string;
  readonly kind: TokenKind;
}

interface CodeSpec {
  readonly kind: "code";
  // Comment openers to the end of the line.
  readonly line: readonly string[];
  // Block comments: opener and closer.
  readonly block: readonly (readonly [string, string])[];
  // Quote characters that open a string ending on the same line.
  readonly quotes: readonly string[];
  // Quotes whose strings may run over lines (backticks, Python triples).
  readonly multiline: readonly string[];
  readonly keywords: ReadonlySet<string>;
  readonly constants: ReadonlySet<string>;
  readonly types: ReadonlySet<string>;
  // SQL: keywords in any case.
  readonly anyCase?: boolean;
  // Rust: ' opens a string only as a character literal ('a', '\n').
  readonly charQuote?: boolean;
  // Shell, PHP, Perl: $name is a variable, shown as a constant.
  readonly dollarVars?: boolean;
  // Lisp-like and CSS: `-` may appear inside a word.
  readonly dashWords?: boolean;
}

interface MarkupSpec {
  readonly kind: "markup";
}

interface MarkdownSpec {
  readonly kind: "markdown";
}

type Spec = CodeSpec | MarkupSpec | MarkdownSpec;

const words = (text: string): ReadonlySet<string> =>
  new Set(text.split(/\s+/).filter((word) => word !== ""));

const C_LIKE_CONSTANTS = words("true false null undefined NaN Infinity");

const JS: CodeSpec = {
  kind: "code",
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: ["'", '"'],
  multiline: ["`"],
  keywords: words(`
    abstract as async await break case catch class const continue debugger
    declare default delete do else enum export extends finally for from
    function get if implements import in infer instanceof interface is keyof
    let module namespace new of override private protected public readonly
    return satisfies set static super switch this throw try type typeof
    unique var void while with yield`),
  constants: C_LIKE_CONSTANTS,
  types: words(`
    any boolean never number object string symbol unknown bigint
    Array Promise Map Set Record Partial Readonly Error Date RegExp`),
};

const PYTHON: CodeSpec = {
  kind: "code",
  line: ["#"],
  block: [],
  quotes: ["'", '"'],
  multiline: ['"""', "'''"],
  keywords: words(`
    and as assert async await break class continue def del elif else except
    finally for from global if import in is lambda match case nonlocal not or
    pass raise return try while with yield self cls`),
  constants: words("True False None NotImplemented Ellipsis"),
  types: words("int float str bytes bool list dict set tuple object type"),
};

const GO: CodeSpec = {
  kind: "code",
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: ['"', "'"],
  multiline: ["`"],
  keywords: words(`
    break case chan const continue default defer else fallthrough for func go
    goto if import interface map package range return select struct switch
    type var`),
  constants: words("true false nil iota"),
  types: words(`
    bool byte complex64 complex128 error float32 float64 int int8 int16 int32
    int64 rune string uint uint8 uint16 uint32 uint64 uintptr any`),
};

const RUST: CodeSpec = {
  kind: "code",
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: ['"'],
  multiline: [],
  keywords: words(`
    as async await break const continue crate dyn else enum extern fn for if
    impl in let loop match mod move mut pub ref return self Self static struct
    super trait type unsafe use where while`),
  constants: words("true false None Some Ok Err"),
  types: words(`
    bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize
    String Vec Option Result Box`),
  charQuote: true,
};

const C_FAMILY: CodeSpec = {
  kind: "code",
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: ['"', "'"],
  multiline: [],
  keywords: words(`
    abstract auto break case catch class const constexpr continue default
    delete do else enum explicit export extends extern final finally for
    friend fun goto if implements import inline interface internal lateinit
    namespace new object open operator override package private protected
    public return sealed static struct super switch template this throw throws
    try typedef typename union using val var virtual void volatile when while
    async await guard let func protocol extension init deinit in is as
    #include #define #ifdef #ifndef #endif #pragma`),
  constants: words("true false null nullptr NULL nil"),
  types: words(`
    bool boolean byte char double float int long short signed unsigned size_t
    String Int Long Double Float Boolean Char Unit Any`),
};

const RUBY: CodeSpec = {
  kind: "code",
  line: ["#"],
  block: [["=begin", "=end"]],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(`
    alias and begin break case class def defined? do else elsif end ensure for
    if in module next not or redo rescue retry return self super then undef
    unless until when while yield require require_relative attr_accessor
    attr_reader attr_writer private protected public`),
  constants: words("true false nil"),
  types: words(""),
};

const SHELL: CodeSpec = {
  kind: "code",
  line: ["#"],
  block: [],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(`
    if then else elif fi case esac for while until do done in function select
    return exit export local readonly set unset shift source alias cd echo
    printf read eval exec trap end and or not begin`),
  constants: words("true false"),
  types: words(""),
  dollarVars: true,
};

const PHP: CodeSpec = {
  ...C_FAMILY,
  line: ["//", "#"],
  keywords: words(`
    abstract and array as break callable case catch class clone const continue
    declare default do echo else elseif empty enddeclare endfor endforeach
    endif endswitch endwhile extends final finally fn for foreach function
    global goto if implements include include_once instanceof insteadof
    interface isset list match namespace new or print private protected public
    readonly require require_once return static switch throw trait try unset
    use var while xor yield`),
  dollarVars: true,
};

const SQL: CodeSpec = {
  kind: "code",
  line: ["--"],
  block: [["/*", "*/"]],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(`
    add all alter and as asc begin between by case check column commit
    constraint create cross database default delete desc distinct drop else
    end exists foreign from full group having if in index inner insert into
    is join key left like limit not null offset on or order outer primary
    references returning right rollback select set table then transaction
    union unique update using values view when where with`),
  constants: words("true false"),
  types: words(`
    int integer bigint smallint text varchar char boolean date timestamp real
    numeric decimal blob json jsonb uuid serial`),
  anyCase: true,
};

const CSS: CodeSpec = {
  kind: "code",
  line: [],
  block: [["/*", "*/"]],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(`
    @media @import @font-face @keyframes @supports @layer @container !important
    and not only`),
  constants: words(""),
  types: words(""),
  dashWords: true,
};

const YAML: CodeSpec = {
  kind: "code",
  line: ["#"],
  block: [],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(""),
  constants: words("true false null yes no on off ~"),
  types: words(""),
  dashWords: true,
};

const LUA: CodeSpec = {
  kind: "code",
  line: ["--"],
  block: [["--[[", "]]"]],
  quotes: ["'", '"'],
  multiline: [],
  keywords: words(`
    and break do else elseif end for function goto if in local not or repeat
    return then until while`),
  constants: words("true false nil"),
  types: words(""),
};

const HASKELL: CodeSpec = {
  kind: "code",
  line: ["--"],
  block: [["{-", "-}"]],
  quotes: ['"'],
  multiline: [],
  keywords: words(`
    case class data default deriving do else forall if import in infix infixl
    infixr instance let module newtype of qualified then type where`),
  constants: words("True False Nothing Just"),
  types: words(""),
};

const ELIXIR: CodeSpec = {
  ...RUBY,
  keywords: words(`
    after alias and case catch cond def defmodule defp defstruct do else end
    fn for if import in not or quote raise receive require rescue try unless
    use when with`),
};

const MARKUP: MarkupSpec = { kind: "markup" };
const MARKDOWN: MarkdownSpec = { kind: "markdown" };

const BY_EXTENSION: Record<string, Spec> = {
  js: JS,
  mjs: JS,
  cjs: JS,
  jsx: JS,
  ts: JS,
  mts: JS,
  cts: JS,
  tsx: JS,
  json: JS,
  jsonc: JS,
  json5: JS,
  py: PYTHON,
  pyi: PYTHON,
  go: GO,
  rs: RUST,
  c: C_FAMILY,
  h: C_FAMILY,
  cc: C_FAMILY,
  cpp: C_FAMILY,
  cxx: C_FAMILY,
  hpp: C_FAMILY,
  hh: C_FAMILY,
  cs: C_FAMILY,
  java: C_FAMILY,
  kt: C_FAMILY,
  kts: C_FAMILY,
  scala: C_FAMILY,
  swift: C_FAMILY,
  dart: C_FAMILY,
  zig: C_FAMILY,
  m: C_FAMILY,
  rb: RUBY,
  rake: RUBY,
  gemspec: RUBY,
  ex: ELIXIR,
  exs: ELIXIR,
  sh: SHELL,
  bash: SHELL,
  zsh: SHELL,
  fish: SHELL,
  ps1: SHELL,
  php: PHP,
  sql: SQL,
  css: CSS,
  scss: CSS,
  less: CSS,
  yml: YAML,
  yaml: YAML,
  toml: YAML,
  ini: YAML,
  cfg: YAML,
  conf: YAML,
  env: SHELL,
  lua: LUA,
  hs: HASKELL,
  html: MARKUP,
  htm: MARKUP,
  xml: MARKUP,
  svg: MARKUP,
  vue: MARKUP,
  svelte: MARKUP,
  xhtml: MARKUP,
  plist: MARKUP,
  md: MARKDOWN,
  markdown: MARKDOWN,
  mdx: MARKDOWN,
};

const BY_NAME: Record<string, Spec> = {
  dockerfile: SHELL,
  containerfile: SHELL,
  makefile: SHELL,
  gnumakefile: SHELL,
  justfile: SHELL,
  rakefile: RUBY,
  gemfile: RUBY,
  ".bashrc": SHELL,
  ".zshrc": SHELL,
  ".profile": SHELL,
  ".gitignore": SHELL,
  ".gitattributes": SHELL,
  ".editorconfig": YAML,
  ".npmrc": YAML,
  codeowners: SHELL,
};

// The language for a path, or null for plain text.
export function languageOf(path: string): Spec | null {
  const base = (path.split("/").pop() ?? "").toLowerCase();
  const named = BY_NAME[base];
  if (named !== undefined) return named;
  if (base.startsWith("dockerfile.")) return SHELL;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 && !base.startsWith(".")) return null;
  return BY_EXTENSION[base.slice(dot + 1)] ?? null;
}

// Whether a path gets highlighted.
export function highlights(path: string): boolean {
  return languageOf(path) !== null;
}

// What carries from one line to the next.
type Carry =
  | { readonly mode: "none" }
  | { readonly mode: "block"; readonly close: string }
  | { readonly mode: "string"; readonly close: string }
  | { readonly mode: "markup-comment" }
  // Inside a tag whose attributes run onto the next line.
  | { readonly mode: "tag" }
  | { readonly mode: "fence" };

const NONE: Carry = { mode: "none" };

// Tokenizes a whole text: one token array per line ("\n"-separated; a
// final newline makes no extra line).
export function highlight(path: string, text: string): Token[][] {
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const spec = languageOf(path);
  if (spec === null)
    return lines.map((line) => (line === "" ? [] : [plain(line)]));
  let carry: Carry = NONE;
  return lines.map((line) => {
    const [tokens, next] =
      spec.kind === "code"
        ? codeLine(spec, line, carry)
        : spec.kind === "markup"
          ? markupLine(line, carry)
          : markdownLine(line, carry);
    carry = next;
    return tokens;
  });
}

// Tokenizes lines one by one with nothing carried (a diff's lines, which
// skip context).
export function highlightLines(
  path: string,
  lines: readonly string[],
): Token[][] {
  const spec = languageOf(path);
  return lines.map((line) => {
    if (spec === null) return line === "" ? [] : [plain(line)];
    return (
      spec.kind === "code"
        ? codeLine(spec, line, NONE)
        : spec.kind === "markup"
          ? markupLine(line, NONE)
          : markdownLine(line, NONE)
    )[0];
  });
}

function plain(text: string): Token {
  return { text, kind: "plain" };
}

// Appends, merging with the previous token of the same kind.
function push(tokens: Token[], text: string, kind: TokenKind): void {
  if (text === "") return;
  const last = tokens[tokens.length - 1];
  if (last !== undefined && last.kind === kind)
    tokens[tokens.length - 1] = { text: last.text + text, kind };
  else tokens.push({ text, kind });
}

const WORD_START = /[A-Za-z_$@#]/;
const WORD = /[A-Za-z0-9_$?!]/;
const NUMBER =
  /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?)[a-zA-Z]*/;

function codeLine(
  spec: CodeSpec,
  line: string,
  carry: Carry,
): [Token[], Carry] {
  const tokens: Token[] = [];
  let i = 0;
  // Finish what the previous line left open.
  if (carry.mode === "block" || carry.mode === "string") {
    const end = line.indexOf(carry.close);
    const kind = carry.mode === "block" ? "comment" : "string";
    if (end === -1) {
      push(tokens, line, kind);
      return [tokens, carry];
    }
    i = end + carry.close.length;
    push(tokens, line.slice(0, i), kind);
  }
  while (i < line.length) {
    const rest = line.slice(i);
    // Line comments.
    const lineComment = spec.line.find((open) => rest.startsWith(open));
    // A block opener that also starts a line comment (Lua's --[[) wins.
    const block = spec.block.find(([open]) => rest.startsWith(open));
    if (block !== undefined) {
      const end = line.indexOf(block[1], i + block[0].length);
      if (end === -1) {
        push(tokens, rest, "comment");
        return [tokens, { mode: "block", close: block[1] }];
      }
      push(tokens, line.slice(i, end + block[1].length), "comment");
      i = end + block[1].length;
      continue;
    }
    if (lineComment !== undefined && commentStarts(spec, line, i)) {
      push(tokens, rest, "comment");
      return [tokens, NONE];
    }
    // Strings that may run over lines.
    const long = spec.multiline.find((quote) => rest.startsWith(quote));
    if (long !== undefined) {
      const end = closing(line, i + long.length, long);
      if (end === -1) {
        push(tokens, rest, "string");
        return [tokens, { mode: "string", close: long }];
      }
      push(tokens, line.slice(i, end + long.length), "string");
      i = end + long.length;
      continue;
    }
    const char = line[i]!;
    if (
      spec.quotes.includes(char) ||
      (spec.charQuote === true && char === "'")
    ) {
      if (char === "'" && spec.charQuote === true) {
        const literal = /^'(\\.|[^\\'])'/.exec(rest);
        if (literal === null) {
          // A lifetime ('a) or a label: plain.
          push(tokens, char, "plain");
          i += 1;
          continue;
        }
        push(tokens, literal[0], "string");
        i += literal[0].length;
        continue;
      }
      const end = closing(line, i + 1, char);
      const stop = end === -1 ? line.length : end + 1;
      push(tokens, line.slice(i, stop), "string");
      i = stop;
      continue;
    }
    if (spec.dollarVars === true && char === "$") {
      const name = /^\$(\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*!$-])/.exec(
        rest,
      );
      if (name !== null) {
        push(tokens, name[0], "constant");
        i += name[0].length;
        continue;
      }
    }
    if (/[0-9]/.test(char) && !WORD.test(line[i - 1] ?? " ")) {
      const number = NUMBER.exec(rest);
      if (number !== null) {
        push(tokens, number[0], "number");
        i += number[0].length;
        continue;
      }
    }
    if (WORD_START.test(char)) {
      let end = i + 1;
      while (
        end < line.length &&
        (WORD.test(line[end]!) ||
          (spec.dashWords === true &&
            line[end] === "-" &&
            WORD.test(line[end + 1] ?? "")))
      )
        end += 1;
      const word = line.slice(i, end);
      push(tokens, word, wordKind(spec, word, line, end));
      i = end;
      continue;
    }
    push(tokens, char, "plain");
    i += 1;
  }
  return [tokens, NONE];
}

// A shell `#` starts a comment only at a word's start ("a#b" is a word).
function commentStarts(spec: CodeSpec, line: string, at: number): boolean {
  if (spec !== SHELL && spec !== YAML) return true;
  return at === 0 || /\s/.test(line[at - 1]!);
}

// The index of the closing quote at or after `from`, skipping escapes;
// -1 when the line ends first.
function closing(line: string, from: number, quote: string): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line.startsWith(quote, i)) return i;
  }
  return -1;
}

function wordKind(
  spec: CodeSpec,
  word: string,
  line: string,
  end: number,
): TokenKind {
  const key = spec.anyCase === true ? word.toLowerCase() : word;
  if (spec.keywords.has(key)) return "keyword";
  if (spec.constants.has(key)) return "constant";
  if (spec.types.has(key)) return "type";
  // Called: a name right before "(".
  if (line[end] === "(" && /^[A-Za-z_]/.test(word)) return "function";
  // Capitalised names read as types (classes, structs, components).
  if (/^[A-Z][a-z0-9]/.test(word) && spec !== SQL) return "type";
  return "plain";
}

// HTML, XML, SVG and component files: comments, tags, attributes and
// their values. Text between tags is plain.
function markupLine(line: string, carry: Carry): [Token[], Carry] {
  const tokens: Token[] = [];
  let i = 0;
  if (carry.mode === "markup-comment") {
    const end = line.indexOf("-->");
    if (end === -1) {
      push(tokens, line, "comment");
      return [tokens, carry];
    }
    i = end + 3;
    push(tokens, line.slice(0, i), "comment");
  }
  let inTag = carry.mode === "tag";
  while (i < line.length) {
    const rest = line.slice(i);
    if (!inTag && rest.startsWith("<!--")) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) {
        push(tokens, rest, "comment");
        return [tokens, { mode: "markup-comment" }];
      }
      push(tokens, line.slice(i, end + 3), "comment");
      i = end + 3;
      continue;
    }
    if (!inTag) {
      const open = /^<\/?[A-Za-z!?][\w:.-]*/.exec(rest);
      if (open !== null) {
        push(tokens, open[0], "tag");
        i += open[0].length;
        inTag = true;
        continue;
      }
      push(tokens, line[i]!, "plain");
      i += 1;
      continue;
    }
    // Inside a tag.
    const close = /^\/?>|^\?>/.exec(rest);
    if (close !== null) {
      push(tokens, close[0], "tag");
      i += close[0].length;
      inTag = false;
      continue;
    }
    const quote = line[i]!;
    if (quote === '"' || quote === "'") {
      const end = line.indexOf(quote, i + 1);
      const stop = end === -1 ? line.length : end + 1;
      push(tokens, line.slice(i, stop), "string");
      i = stop;
      continue;
    }
    const attr = /^[A-Za-z_:@#.\[\(][\w:.@#\-\[\]\(\)]*/.exec(rest);
    if (attr !== null) {
      push(tokens, attr[0], "attr");
      i += attr[0].length;
      continue;
    }
    push(tokens, quote, "plain");
    i += 1;
  }
  return [tokens, inTag ? { mode: "tag" } : NONE];
}

// Markdown: headings, fenced code, inline code, and emphasis markers.
function markdownLine(line: string, carry: Carry): [Token[], Carry] {
  const tokens: Token[] = [];
  const fence = /^\s{0,3}(```|~~~)/.test(line);
  if (carry.mode === "fence") {
    push(tokens, line, "string");
    return [tokens, fence ? NONE : carry];
  }
  if (fence) {
    push(tokens, line, "string");
    return [tokens, { mode: "fence" }];
  }
  if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) {
    push(tokens, line, "heading");
    return [tokens, NONE];
  }
  const quote = /^\s{0,3}>/.exec(line);
  if (quote !== null) {
    push(tokens, line, "comment");
    return [tokens, NONE];
  }
  let i = 0;
  const list = /^\s*([-*+]|\d+[.)])\s/.exec(line);
  if (list !== null) {
    push(tokens, list[0], "keyword");
    i = list[0].length;
  }
  while (i < line.length) {
    const char = line[i]!;
    if (char === "`") {
      const end = line.indexOf("`", i + 1);
      const stop = end === -1 ? line.length : end + 1;
      push(tokens, line.slice(i, stop), "string");
      i = stop;
      continue;
    }
    if (char === "[") {
      const link = /^\[[^\]]*\]\([^)]*\)/.exec(line.slice(i));
      if (link !== null) {
        push(tokens, link[0], "function");
        i += link[0].length;
        continue;
      }
    }
    if ((char === "*" || char === "_") && line[i + 1] === char) {
      push(tokens, char + char, "keyword");
      i += 2;
      continue;
    }
    push(tokens, char, "plain");
    i += 1;
  }
  return [tokens, NONE];
}
