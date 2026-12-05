// Syntax highlighting (src/ui/highlight.ts): languages by file name,
// tokens per line, and what carries across lines.

import { describe, expect, it } from "vitest";
import {
  highlight,
  highlightLines,
  highlights,
  languageOf,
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
