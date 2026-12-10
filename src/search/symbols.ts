// Code navigation (docs/how-it-works.md, "Code navigation"): where a name
// is defined and where it is used, found in the code index's files
// (src/search/code.ts). Definitions are told apart from uses by the shape
// of their line in the file's language (`function name(`, `def name`,
// `type name struct`), not by compiling anything: a name defined in two
// places, or a use that looks like a definition, shows as both.
//
// Import-free but for types, so tests run it as the API does.

export interface SymbolLine {
  readonly path: string;
  // 1-based.
  readonly line: number;
  readonly text: string;
}

export interface Definition extends SymbolLine {
  // What the line defines: "function", "class", "type", "variable", ...
  readonly kind: string;
}

export interface SymbolMatches {
  readonly definitions: readonly Definition[];
  readonly references: readonly SymbolLine[];
  // Some uses (or definitions) are not listed: past the bounds below.
  readonly truncated: boolean;
}

// Names navigated: an identifier the trigram index can find (three or more
// characters), and no longer than any sensible name.
export const MIN_SYMBOL = 3;
export const MAX_SYMBOL = 100;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function isSymbol(name: string): boolean {
  return (
    name.length >= MIN_SYMBOL &&
    name.length <= MAX_SYMBOL &&
    IDENTIFIER.test(name)
  );
}

export const MAX_DEFINITIONS = 50;
export const MAX_REFERENCES = 200;
const MAX_REFERENCES_PER_FILE = 20;
// Characters kept of a long line.
const MAX_LINE_CHARS = 300;
// A line longer than this is never taken for a definition: the shapes are
// regular expressions over text from the repository, and some of them
// backtrack in proportion to the square of a crafted line's length. Real
// definitions fit.
const MAX_SHAPE_CHARS = 1000;

type Language = "js" | "python" | "go" | "rust" | "other";

const EXTENSIONS: Record<string, Language> = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  js: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  py: "python",
  pyi: "python",
  go: "go",
  rs: "rust",
};

function languageOf(path: string): Language {
  const dot = path.lastIndexOf(".");
  if (dot === -1 || dot < path.lastIndexOf("/")) return "other";
  const extension = path.slice(dot + 1).toLowerCase();
  // Own keys only: "constructor" is no language.
  return Object.hasOwn(EXTENSIONS, extension)
    ? (EXTENSIONS[extension] as Language)
    : "other";
}

function escape(name: string): string {
  return name.replace(/\$/g, "\\$");
}

// Each pattern is tried against a line with `§` standing for the name;
// the first that matches says what the line defines.
type Shape = readonly [kind: string, pattern: string];

const SHAPES: Record<Language, readonly Shape[]> = {
  js: [
    ["function", String.raw`\bfunction\s*\*?\s*§\s*[<(]`],
    ["class", String.raw`\bclass\s+§(?![A-Za-z0-9_$])`],
    ["interface", String.raw`\binterface\s+§(?![A-Za-z0-9_$])`],
    ["type", String.raw`\btype\s+§\s*[=<]`],
    ["enum", String.raw`\benum\s+§(?![A-Za-z0-9_$])`],
    ["namespace", String.raw`\b(?:namespace|module)\s+§(?![A-Za-z0-9_$])`],
    [
      "variable",
      String.raw`^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+§(?![A-Za-z0-9_$])`,
    ],
    // A method or property function: `name(...) {` or `name = (...) =>`
    // at the start of a line, in a class or object literal.
    [
      "method",
      String.raw`^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*§\s*(?:<[^>]*>)?\([^;]*\)\s*(?::[^={;]+)?\{\s*$`,
    ],
    [
      "method",
      String.raw`^\s*(?:(?:public|private|protected|static|readonly)\s+)*§\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>`,
    ],
  ],
  python: [
    ["function", String.raw`^\s*(?:async\s+)?def\s+§\s*\(`],
    ["class", String.raw`^\s*class\s+§(?![A-Za-z0-9_$])`],
    ["variable", String.raw`^§\s*(?::[^=]+)?=(?!=)`],
  ],
  go: [
    ["function", String.raw`^func\s+(?:\([^)]*\)\s*)?§\s*[\[(]`],
    ["type", String.raw`^\s*type\s+§(?![A-Za-z0-9_$])`],
    ["variable", String.raw`^\s*(?:var|const)\s+§(?![A-Za-z0-9_$])`],
  ],
  rust: [
    ["function", String.raw`\bfn\s+§\s*[<(]`],
    [
      "type",
      String.raw`\b(?:struct|enum|union|trait|type)\s+§(?![A-Za-z0-9_$])`,
    ],
    ["module", String.raw`\bmod\s+§(?![A-Za-z0-9_$])`],
    ["variable", String.raw`\b(?:const|static)\s+(?:mut\s+)?§\s*:`],
    ["macro", String.raw`\bmacro_rules!\s*§(?![A-Za-z0-9_$])`],
  ],
  other: [
    [
      "definition",
      String.raw`\b(?:function|func|fn|def|defn|sub|proc|class|struct|interface|enum|trait|type|module|object|record)\s+§(?![A-Za-z0-9_$])`,
    ],
  ],
};

function compile(
  language: Language,
  name: string,
): readonly [string, RegExp][] {
  const escaped = escape(name);
  return SHAPES[language].map(([kind, pattern]) => [
    kind,
    new RegExp(pattern.replaceAll("§", escaped)),
  ]);
}

// What `line` defines when it defines `name` in the language of `path`,
// or null when it only uses it.
export function definitionKind(
  path: string,
  line: string,
  name: string,
): string | null {
  for (const [kind, pattern] of compile(languageOf(path), name))
    if (pattern.test(line)) return kind;
  return null;
}

function excerpt(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > MAX_LINE_CHARS
    ? `${trimmed.slice(0, MAX_LINE_CHARS)}…`
    : trimmed;
}

// Where `name` is defined and used, collected from files given a batch
// at a time (each file's path and text), so a caller holds only the lines
// found, not the files. A use is the name as a whole word, case kept:
// `foo` is not found in `foobar` or `Foo`.
export class SymbolCollector {
  private readonly word: RegExp;
  private readonly definitions: Definition[] = [];
  private readonly references: SymbolLine[] = [];
  private truncated = false;

  constructor(private readonly name: string) {
    this.word = new RegExp(
      `(?<![A-Za-z0-9_$])${escape(name)}(?![A-Za-z0-9_$])`,
    );
  }

  add(
    files: Iterable<{ readonly path: string; readonly content: string }>,
  ): void {
    for (const { path, content } of files) {
      if (!content.includes(this.name)) continue;
      const shapes = compile(languageOf(path), this.name);
      const lines = content.split("\n");
      let inFile = 0;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] as string;
        if (!this.word.test(line)) continue;
        const kind =
          line.length > MAX_SHAPE_CHARS
            ? undefined
            : shapes.find(([, pattern]) => pattern.test(line))?.[0];
        const entry = { path, line: index + 1, text: excerpt(line) };
        if (kind !== undefined) {
          if (this.definitions.length < MAX_DEFINITIONS)
            this.definitions.push({ ...entry, kind });
          else this.truncated = true;
          continue;
        }
        if (
          inFile >= MAX_REFERENCES_PER_FILE ||
          this.references.length >= MAX_REFERENCES
        ) {
          this.truncated = true;
          continue;
        }
        inFile += 1;
        this.references.push(entry);
      }
    }
  }

  // `more`: some files holding the name were not given.
  result(more = false): SymbolMatches {
    return {
      definitions: [...this.definitions],
      references: [...this.references],
      truncated: this.truncated || more,
    };
  }
}

export function findSymbol(
  files: Iterable<{ readonly path: string; readonly content: string }>,
  name: string,
): SymbolMatches {
  const collector = new SymbolCollector(name);
  collector.add(files);
  return collector.result();
}
