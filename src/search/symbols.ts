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
  return EXTENSIONS[path.slice(dot + 1).toLowerCase()] ?? "other";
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
    ["class", String.raw`\bclass\s+§\b`],
    ["interface", String.raw`\binterface\s+§\b`],
    ["type", String.raw`\btype\s+§\s*[=<]`],
    ["enum", String.raw`\benum\s+§\b`],
    ["namespace", String.raw`\b(?:namespace|module)\s+§\b`],
    [
      "variable",
      String.raw`^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+§\b`,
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
    ["class", String.raw`^\s*class\s+§\b`],
    ["variable", String.raw`^§\s*(?::[^=]+)?=(?!=)`],
  ],
  go: [
    ["function", String.raw`^func\s+(?:\([^)]*\)\s*)?§\s*[\[(]`],
    ["type", String.raw`^\s*type\s+§\b`],
    ["variable", String.raw`^\s*(?:var|const)\s+§\b`],
  ],
  rust: [
    ["function", String.raw`\bfn\s+§\s*[<(]`],
    ["type", String.raw`\b(?:struct|enum|union|trait|type)\s+§\b`],
    ["module", String.raw`\bmod\s+§\b`],
    ["variable", String.raw`\b(?:const|static)\s+(?:mut\s+)?§\s*:`],
    ["macro", String.raw`\bmacro_rules!\s*§\b`],
  ],
  other: [
    [
      "definition",
      String.raw`\b(?:function|func|fn|def|defn|sub|proc|class|struct|interface|enum|trait|type|module|object|record)\s+§\b`,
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

// Where `name` is defined and used in `files` (each file's path and
// text), in the order given. A use is the name as a whole word, case
// kept: `foo` is not found in `foobar` or `Foo`.
export function findSymbol(
  files: Iterable<{ readonly path: string; readonly content: string }>,
  name: string,
): SymbolMatches {
  const word = new RegExp(`(?<![A-Za-z0-9_$])${escape(name)}(?![A-Za-z0-9_$])`);
  const definitions: Definition[] = [];
  const references: SymbolLine[] = [];
  let truncated = false;
  for (const { path, content } of files) {
    if (!content.includes(name)) continue;
    const shapes = compile(languageOf(path), name);
    const lines = content.split("\n");
    let inFile = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (!word.test(line)) continue;
      const kind = shapes.find(([, pattern]) => pattern.test(line))?.[0];
      const entry = { path, line: index + 1, text: excerpt(line) };
      if (kind !== undefined) {
        if (definitions.length < MAX_DEFINITIONS)
          definitions.push({ ...entry, kind });
        else truncated = true;
        continue;
      }
      if (
        inFile >= MAX_REFERENCES_PER_FILE ||
        references.length >= MAX_REFERENCES
      ) {
        truncated = true;
        continue;
      }
      inFile += 1;
      references.push(entry);
    }
  }
  return { definitions, references, truncated };
}
