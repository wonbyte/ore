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
  // Multi-line quotes with no escapes inside (Go's backticks).
  readonly rawQuotes?: readonly string[];
  // Block comments that open and close only at a line's start (Ruby's
  // =begin and =end).
  readonly blockAtStart?: boolean;
  // Ruby and Elixir: a name may end in ? or ! (empty?, save!).
  readonly bangWords?: boolean;
  // Rust: name! before ( [ { is a macro call; r"..." and r#"..."# are raw.
  readonly rust?: boolean;
  // JavaScript: / where an operand is expected starts a regex literal.
  readonly regex?: boolean;
  // YAML, TOML: a quote opens a string only where a value starts (after
  // ": ", "- ", "=", "[", "{" or ","), so "Greg's tool" stays text.
  readonly valueQuotes?: boolean;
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
  regex: true,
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
  rawQuotes: ["`"],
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
  quotes: [],
  multiline: ['"'],
  keywords: words(`
    as async await break const continue crate dyn else enum extern fn for if
    impl in let loop match mod move mut pub ref return self Self static struct
    super trait type unsafe use where while`),
  constants: words("true false None Some Ok Err"),
  types: words(`
    bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize
    String Vec Option Result Box`),
  charQuote: true,
  rust: true,
};

const C_FAMILY: CodeSpec = {
  kind: "code",
  line: ["//"],
  block: [["/*", "*/"]],
  quotes: ['"', "'"],
  // Kotlin, Swift, C#, Scala and Java text blocks.
  multiline: ['"""'],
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
  blockAtStart: true,
  bangWords: true,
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
  valueQuotes: true,
};

// Ignore files and CODEOWNERS: comments, nothing quoted.
const IGNORE: CodeSpec = {
  kind: "code",
  line: ["#"],
  block: [],
  quotes: [],
  multiline: [],
  keywords: words(""),
  constants: words(""),
  types: words(""),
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
  block: [],
  blockAtStart: false,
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
  ".gitignore": IGNORE,
  ".gitattributes": IGNORE,
  ".dockerignore": IGNORE,
  ".prettierignore": IGNORE,
  ".editorconfig": YAML,
  ".npmrc": YAML,
  codeowners: IGNORE,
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
  | {
      readonly mode: "string";
      readonly close: string;
      // No escapes inside (raw strings).
      readonly raw: boolean;
    }
  | { readonly mode: "markup-comment" }
  // Inside a tag whose attributes run onto the next line; `raw` names a
  // script or style tag, whose body is code once the tag closes.
  | { readonly mode: "tag"; readonly raw: RawTag | null }
  // Inside a script or style element: its code, with what it carries.
  | { readonly mode: "raw"; readonly raw: RawTag; readonly inner: Carry }
  // Inside a fenced Markdown block opened by `marker` (``` or ~~~, or
  // longer).
  | { readonly mode: "fence"; readonly marker: string };

type RawTag = "script" | "style";

const NONE: Carry = { mode: "none" };

// Tokenizes a whole text: one token array per line ("\n"-separated; a
// final newline makes no extra line).
// Longer lines are shown plain: the tokenizer looks at the rest of the
// line at each step, so its work grows with the square of a line's
// length, and a minified file or a generated one-line blob would stall
// the page (and the Worker that renders it).
export const MAX_HIGHLIGHT_LINE = 2000;

// The tokenizing one text gets, counted as the sum of its lines' squared
// lengths (the worst case above): 50 lines at MAX_HIGHLIGHT_LINE, or
// 20,000 lines of 100 characters, far past a source file's. The lines
// after it are shown plain, so a file of many lines just under the line
// limit cannot cost seconds of CPU on every view.
export const MAX_HIGHLIGHT_WORK = 200_000_000;

// Counts a line's tokenizing against MAX_HIGHLIGHT_WORK: whether the
// text's budget still covers it.
function budget(): (line: string) => boolean {
  let work = 0;
  return (line) => {
    work += line.length * line.length;
    return work <= MAX_HIGHLIGHT_WORK;
  };
}

export function highlight(path: string, text: string): Token[][] {
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const spec = languageOf(path);
  if (spec === null)
    return lines.map((line) => (line === "" ? [] : [plain(line)]));
  let carry: Carry = NONE;
  const covered = budget();
  return lines.map((line) => {
    if (line.length > MAX_HIGHLIGHT_LINE) return [plain(line)];
    if (!covered(line)) return line === "" ? [] : [plain(line)];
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
  const covered = budget();
  return lines.map((line) => {
    if (spec === null) return line === "" ? [] : [plain(line)];
    if (line.length > MAX_HIGHLIGHT_LINE) return [plain(line)];
    if (!covered(line)) return line === "" ? [] : [plain(line)];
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
const WORD = /[A-Za-z0-9_$]/;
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
    const end =
      carry.mode === "string" && !carry.raw
        ? closing(line, 0, carry.close)
        : spec.blockAtStart === true && carry.mode === "block"
          ? line.startsWith(carry.close)
            ? 0
            : -1
          : line.indexOf(carry.close);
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
    const block =
      spec.blockAtStart === true && i > 0
        ? undefined
        : spec.block.find(([open]) => rest.startsWith(open));
    if (block !== undefined) {
      // Ruby's =end is on a line of its own, never the opener's.
      const end =
        spec.blockAtStart === true
          ? -1
          : line.indexOf(block[1], i + block[0].length);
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
    if (spec.regex === true && line[i] === "/" && operandExpected(line, i)) {
      const end = regexEnd(line, i);
      if (end !== -1) {
        push(tokens, line.slice(i, end), "string");
        i = end;
        continue;
      }
    }
    // Rust raw strings: r"..." and r#"..."#, no escapes.
    const raw =
      spec.rust === true && !WORD.test(line[i - 1] ?? " ")
        ? /^b?r(#*)"/.exec(rest)
        : null;
    if (raw !== null) {
      const close = `"${raw[1]}`;
      const end = line.indexOf(close, i + raw[0].length);
      if (end === -1) {
        push(tokens, rest, "string");
        return [tokens, { mode: "string", close, raw: true }];
      }
      push(tokens, line.slice(i, end + close.length), "string");
      i = end + close.length;
      continue;
    }
    // Strings that may run over lines.
    const long = spec.multiline.find((quote) => rest.startsWith(quote));
    if (long !== undefined) {
      const rawQuote = spec.rawQuotes?.includes(long) === true;
      const end = rawQuote
        ? line.indexOf(long, i + long.length)
        : closing(line, i + long.length, long);
      if (end === -1) {
        push(tokens, rest, "string");
        return [tokens, { mode: "string", close: long, raw: rawQuote }];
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
      // An apostrophe with no closing quote on its line is text ("it's"
      // in JSX or a config value), and so is a quote in mid-value.
      if (
        (end === -1 && char === "'") ||
        (spec.valueQuotes === true && !valueStarts(line, i))
      ) {
        push(tokens, char, "plain");
        i += 1;
        continue;
      }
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
      if (
        spec.bangWords === true &&
        /[?!]/.test(line[end] ?? "") &&
        line[end + 1] !== "="
      )
        end += 1;
      // A Rust macro call: name!( name![ name!{.
      if (
        spec.rust === true &&
        line[end] === "!" &&
        /[(\[{]/.test(line[end + 1] ?? "")
      ) {
        push(tokens, line.slice(i, end + 1), "function");
        i = end + 1;
        continue;
      }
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

// Whether a / at `at` starts a regex literal: an operand is expected
// there (at the line's start, after an operator or opening bracket, or
// after a keyword such as return), not a division.
const BEFORE_REGEX =
  /(^|[(,=:[!&|?{};+\-*%<>~^]|\b(return|typeof|case|in|of|delete|void|throw|new|yield|await|else|do))$/;
function operandExpected(line: string, at: number): boolean {
  return BEFORE_REGEX.test(line.slice(0, at).trimEnd());
}

// The index just past a regex literal starting at `at` (its flags
// included), or -1 when none closes on the line.
function regexEnd(line: string, at: number): number {
  let inClass = false;
  for (let i = at + 1; i < line.length; i++) {
    const char = line[i];
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      let end = i + 1;
      while (end < line.length && /[a-z]/.test(line[end]!)) end += 1;
      return end;
    }
  }
  return -1;
}

// YAML and TOML: a quote at `at` opens a string where a value starts.
function valueStarts(line: string, at: number): boolean {
  return (
    /(^|[:=[{,-])\s*$/.test(line.slice(0, at)) &&
    !/\S-$/.test(line.slice(0, at).trimEnd())
  );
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
  // Not in query or config text, where they are only words.
  if (/^[A-Z][a-z0-9]/.test(word) && spec !== SQL && spec !== YAML)
    return "type";
  return "plain";
}

// HTML, XML, SVG and component files: comments, tags, attributes and
// their values. Text between tags is plain; the body of a script or style
// element is JavaScript or CSS, up to its closing tag.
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
  // The script or style tag being read, if any.
  let raw: RawTag | null = carry.mode === "tag" ? carry.raw : null;
  let body: { readonly raw: RawTag; inner: Carry } | null =
    carry.mode === "raw" ? { raw: carry.raw, inner: carry.inner } : null;
  while (i < line.length) {
    if (body !== null) {
      // Code up to the closing tag, which ends it whatever it carries.
      const close = line.toLowerCase().indexOf(`</${body.raw}`, i);
      const code = line.slice(i, close === -1 ? line.length : close);
      const [inner, next] = codeLine(
        body.raw === "script" ? JS : CSS,
        code,
        body.inner,
      );
      for (const token of inner) push(tokens, token.text, token.kind);
      if (close === -1)
        return [tokens, { mode: "raw", raw: body.raw, inner: next }];
      i = close;
      body = null;
      continue;
    }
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
      const open = /^<(\/?)([A-Za-z!?][\w:.-]*)/.exec(rest);
      if (open !== null) {
        push(tokens, open[0], "tag");
        i += open[0].length;
        inTag = true;
        const name = open[2]!.toLowerCase();
        raw =
          open[1] === "" && (name === "script" || name === "style")
            ? name
            : null;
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
      if (raw !== null && close[0] === ">") body = { raw, inner: NONE };
      raw = null;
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
  if (body !== null)
    return [tokens, { mode: "raw", raw: body.raw, inner: body.inner }];
  return [tokens, inTag ? { mode: "tag", raw } : NONE];
}

// Markdown: headings, fenced code, inline code, and emphasis markers.
function markdownLine(line: string, carry: Carry): [Token[], Carry] {
  const tokens: Token[] = [];
  if (carry.mode === "fence") {
    // Closed only by the same marker, at least as long, alone on its
    // line (indented too, as in a list item).
    const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
    push(tokens, line, "string");
    return [
      tokens,
      close !== null &&
      close[1]![0] === carry.marker[0] &&
      close[1]!.length >= carry.marker.length
        ? NONE
        : carry,
    ];
  }
  const fence = /^\s*(`{3,}|~{3,})/.exec(line);
  if (fence !== null) {
    push(tokens, line, "string");
    return [tokens, { mode: "fence", marker: fence[1]! }];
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
