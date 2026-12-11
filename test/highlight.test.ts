// Syntax highlighting (src/ui/highlight.ts): languages by file name,
// tokens per line, and what carries across lines.

import { describe, expect, it } from "vitest";
import {
  highlight,
  highlightLines,
  highlights,
  languageOf,
  MAX_HIGHLIGHT_LINE,
  MAX_HIGHLIGHT_WORK,
  type Token,
  type TokenKind,
} from "../src/ui/highlight";

// The non-plain tokens of a line, as "kind:text".
function marked(tokens: readonly Token[]): string[] {
  return tokens
    .filter((token) => token.kind !== "plain")
    .map((token) => `${token.kind}:${token.text}`);
}

function kinds(path: string, text: string): string[][] {
  return highlight(path, text).map(marked);
}

describe("syntax highlighting", () => {
  it("picks a language by extension or file name", () => {
    expect(highlights("src/index.ts")).toBe(true);
    expect(highlights("Dockerfile")).toBe(true);
    expect(highlights("deploy/Dockerfile.prod")).toBe(true);
    expect(highlights("Makefile")).toBe(true);
    expect(highlights("README.md")).toBe(true);
    expect(highlights("LICENSE")).toBe(false);
    expect(highlights("photo.png")).toBe(false);
    expect(languageOf(".gitignore")).not.toBeNull();
  });

  it("keeps every character, in order", () => {
    const text = 'const a = "x\\"y"; // done\n/* a\n b */ let b = 0x1F;\n';
    const lines = highlight("a.ts", text);
    expect(lines.map((line) => line.map((t) => t.text).join(""))).toEqual(
      text.slice(0, -1).split("\n"),
    );
  });

  it("tokenizes TypeScript", () => {
    expect(
      kinds(
        "a.ts",
        "export async function load(id: string): Promise<User> {\n  return fetch(`/u/${id}`) ?? null; // ok\n}",
      ),
    ).toEqual([
      [
        "keyword:export",
        "keyword:async",
        "keyword:function",
        "function:load",
        "type:string",
        "type:Promise",
        "type:User",
      ],
      [
        "keyword:return",
        "function:fetch",
        "string:`/u/${id}`",
        "constant:null",
        "comment:// ok",
      ],
      [],
    ]);
  });

  it("carries block comments and long strings across lines", () => {
    expect(kinds("a.js", "/* one\ntwo */ x = 1\n`a\nb` + 2")).toEqual([
      ["comment:/* one"],
      ["comment:two */", "number:1"],
      ["string:`a"],
      ["string:b`", "number:2"],
    ]);
    expect(
      kinds("a.py", 'def f():\n    """doc\n    more"""\n    return None'),
    ).toEqual([
      ["keyword:def", "function:f"],
      ['string:"""doc'],
      ['string:    more"""'],
      ["keyword:return", "constant:None"],
    ]);
  });

  it("knows Rust lifetimes from character literals", () => {
    expect(
      kinds("a.rs", "fn f(s: &'a str, c: char) -> bool { c == 'x' }"),
    ).toEqual([
      [
        "keyword:fn",
        "function:f",
        "type:str",
        "type:char",
        "type:bool",
        "string:'x'",
      ],
    ]);
  });

  it("carries a tag's attributes onto the next line", () => {
    expect(kinds("a.html", '<input\n  type="text"\n/>')).toEqual([
      ["tag:<input"],
      ["attr:type", 'string:"text"'],
      ["tag:/>"],
    ]);
  });

  it("reads shell comments only at a word's start, and variables", () => {
    expect(kinds("run.sh", 'echo "$HOME" a#b ${X} # note')).toEqual([
      ["keyword:echo", 'string:"$HOME"', "constant:${X}", "comment:# note"],
    ]);
  });

  it("matches SQL keywords in any case", () => {
    expect(kinds("q.sql", "SELECT id FROM users -- all")).toEqual([
      ["keyword:SELECT", "keyword:FROM", "comment:-- all"],
    ]);
  });

  it("tokenizes markup tags, attributes and comments", () => {
    expect(
      kinds("a.html", "<a href=\"/x\" data-id='1'>Go</a> <!-- c\n-->"),
    ).toEqual([
      [
        "tag:<a",
        "attr:href",
        'string:"/x"',
        "attr:data-id",
        "string:'1'",
        "tag:>",
        "tag:</a>",
        "comment:<!-- c",
      ],
      ["comment:-->"],
    ]);
  });

  it("tokenizes Markdown headings, fences and inline code", () => {
    expect(
      kinds("README.md", "# Title\n- item `code`\n```ts\nconst x\n```\ntext"),
    ).toEqual([
      ["heading:# Title"],
      ["keyword:- ", "string:`code`"],
      ["string:```ts"],
      ["string:const x"],
      ["string:```"],
      [],
    ]);
  });

  it("reads JavaScript regex literals, not comments inside them", () => {
    expect(
      kinds("a.ts", 'const s = p.replace(/\\/*$/g, "");\nconst x = a / b / 2;'),
    ).toEqual([
      ["keyword:const", "function:replace", "string:/\\/*$/g", 'string:""'],
      ["keyword:const", "number:2"],
    ]);
    expect(kinds("a.js", "return /[/*]/.test(x)")).toEqual([
      ["keyword:return", "string:/[/*]/", "function:test"],
    ]);
  });

  it("closes a carried string at its unescaped quote", () => {
    expect(kinds("a.ts", "const t = `a\n\\` b` + 1;\nlet y")).toEqual([
      ["keyword:const", "string:`a"],
      ["string:\\` b`", "number:1"],
      ["keyword:let"],
    ]);
    // Go's raw strings have no escapes.
    expect(kinds("a.go", "s := `a\\`\nx := 1")).toEqual([
      ["string:`a\\`"],
      ["number:1"],
    ]);
  });

  it("carries Rust strings over lines, and knows raw strings and macros", () => {
    expect(
      kinds("a.rs", 'let s = "one\ntwo";\nprintln!("{}", r#"a"b"#);'),
    ).toEqual([
      ["keyword:let", 'string:"one'],
      ['string:two"'],
      ["function:println!", 'string:"{}"', 'string:r#"a"b"#'],
    ]);
  });

  it("opens Ruby block comments only at a line's start, and not in Elixir", () => {
    expect(
      kinds("a.rb", "t=begin_time\nputs t\n=begin\nnote\n=end\nx.empty?"),
    ).toEqual([
      [],
      [],
      ["comment:=begin"],
      ["comment:note"],
      ["comment:=end"],
      [],
    ]);
    expect(kinds("a.rb", "if x.empty? then")).toEqual([
      ["keyword:if", "keyword:then"],
    ]);
    expect(kinds("a.ex", "x =begin\ny")).toEqual([[], []]);
  });

  it("keeps ? and ! out of words outside Ruby and Elixir", () => {
    expect(kinds("a.ts", "if (true!==x && a?.b) f?.(1)")).toEqual([
      ["keyword:if", "constant:true", "number:1"],
    ]);
  });

  it("reads an apostrophe in text as text", () => {
    expect(kinds("a.yml", "name: Greg's tool # c\nq: 'x'")).toEqual([
      ["comment:# c"],
      ["string:'x'"],
    ]);
    expect(kinds(".gitignore", "it's/ # c")).toEqual([["comment:# c"]]);
    expect(kinds("a.tsx", "<p>Greg's</p>")).toEqual([["type:Greg"]]);
  });

  it("highlights script and style bodies as code", () => {
    expect(
      kinds(
        "a.html",
        "<script>\nfor (let i=0;i<n;i++) {}\n</script>\n<style>a{color:red}</style>",
      ),
    ).toEqual([
      ["tag:<script>"],
      ["keyword:for", "keyword:let", "number:0"],
      ["tag:</script>"],
      ["tag:<style>", "tag:</style>"],
    ]);
  });

  it("closes a Markdown fence only with its own marker", () => {
    expect(kinds("README.md", "```\n~~~\ncode\n```\ntext")).toEqual([
      ["string:```"],
      ["string:~~~"],
      ["string:code"],
      ["string:```"],
      [],
    ]);
  });

  it("tokenizes diff lines one by one, and leaves unknown files plain", () => {
    expect(highlightLines("a.go", ["func main() {", "}"]).map(marked)).toEqual([
      ["keyword:func", "function:main"],
      [],
    ]);
    const plain: TokenKind[] = highlight("NOTES", "a\n\nb").flatMap((line) =>
      line.map((token) => token.kind),
    );
    expect(plain).toEqual(["plain", "plain"]);
    expect(highlight("NOTES", "a\n\nb")[1]).toEqual([]);
  });
});

describe("long lines", () => {
  it("show a line past the limit plain, in linear time", () => {
    const line = `x = "${"a".repeat(200_000)}`;
    const started = Date.now();
    expect(highlight("a.js", line)).toEqual([[{ text: line, kind: "plain" }]]);
    expect(highlightLines("a.js", [line])).toEqual([
      [{ text: line, kind: "plain" }],
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(line.length).toBeGreaterThan(MAX_HIGHLIGHT_LINE);
  });

  it("show the rest of a file plain once its work runs out", () => {
    // Lines just under the limit, each built to make the tokenizer look
    // back and ahead along the line at every "/".
    const line = "(/[".repeat(666);
    const text = Array.from({ length: 500 }, () => line).join("\n");
    const started = Date.now();
    const lines = highlight("a.js", text);
    const diff = highlightLines("a.js", text.split("\n"));
    expect(Date.now() - started).toBeLessThan(1000);
    for (const tokens of [lines.at(-1), diff.at(-1)])
      expect(tokens).toEqual([{ text: line, kind: "plain" }]);
    expect(500 * line.length ** 2).toBeGreaterThan(MAX_HIGHLIGHT_WORK);
    // A long source file is highlighted to its end.
    const source = Array.from(
      { length: 5000 },
      (_, i) => `const value${i} = compute(${"x, ".repeat(25)}${i}); // n`,
    ).join("\n");
    expect(marked(highlight("a.js", source).at(-1) ?? [])).toContain(
      "comment:// n",
    );
  });
});
