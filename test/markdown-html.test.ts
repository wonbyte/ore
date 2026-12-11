// HTML in Markdown turned into Markdown, relative paths in repository
// files, and heading anchors (src/ui/markdownhtml.ts).

import { describe, expect, it } from "vitest";
import { headingSlug, htmlToMarkdown, repoPath } from "../src/ui/markdownhtml";

describe("htmlToMarkdown", () => {
  it("turns a GitHub README's centred header into Markdown", () => {
    const readme = [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/dark.svg">',
      '    <img alt="stratadb" src="docs/light.svg" width="360">',
      "  </picture>",
      "</p>",
      "",
      '<p align="center">',
      "  <b>One database.</b><br>",
      "  Key-value storage.",
      "</p>",
      "",
      '<p align="center">',
      '  <a href="https://example.com/ci"><img alt="CI" src="https://example.com/b.svg"></a>',
      '  <a href="LICENSE">License</a> &middot;',
      '  <a href="#quick-start">Quick start</a>',
      "</p>",
      "",
      "## Next",
    ].join("\n");
    expect(htmlToMarkdown(readme)).toBe(
      [
        "![stratadb](docs/dark.svg#gh-dark-mode-only)![stratadb](docs/light.svg#gh-light-mode-only)",
        "",
        "**One database.**\\",
        "Key-value storage.",
        "",
        "[![CI](https://example.com/b.svg)](https://example.com/ci)",
        "[License](LICENSE) &middot;",
        "[Quick start](#quick-start)",
        "",
        "## Next",
      ].join("\n"),
    );
  });

  it("leaves code, unknown tags and text without tags alone", () => {
    const text = [
      "Use `<b>` and Vec<String> here.",
      "",
      "```html",
      "<p>kept</p>",
      "```",
      "",
      "    <p>indented code</p>",
    ].join("\n");
    expect(htmlToMarkdown(text)).toBe(text);
    expect(htmlToMarkdown("no tags at all")).toBe("no tags at all");
  });

  it("converts inline tags in prose and keeps the paragraph", () => {
    expect(htmlToMarkdown("Press <kbd>Ctrl</kbd> and <em>go</em><br>now")).toBe(
      "Press `Ctrl` and *go*\\\nnow",
    );
    expect(htmlToMarkdown("line one<br>\nline two")).toBe(
      "line one\\\nline two",
    );
  });

  it("drops comments, scripts and links with other schemes", () => {
    expect(
      htmlToMarkdown(
        [
          "<!-- a",
          "comment -->",
          "<script>alert(1)</script>",
          '<p><a href="javascript:alert(1)">click</a> <img src="javascript:x" alt="x"></p>',
        ].join("\n"),
      ),
    ).toBe("click x");
  });

  it("writes lists, headings, rules and <pre> as Markdown", () => {
    expect(
      htmlToMarkdown(
        [
          "<h3>Title</h3>",
          "<ul><li>one</li><li>two</li></ul>",
          "<hr>",
          "<ol><li>first</li></ol>",
          "<details><summary>More</summary>Hidden</details>",
        ].join("\n"),
      ),
    ).toBe(
      [
        "### Title",
        "",
        "- one",
        "- two",
        "",
        "---",
        "",
        "1. first",
        "",
        "**More**",
        "",
        "Hidden",
      ].join("\n"),
    );
    expect(htmlToMarkdown("<pre>a &lt; b\n  c</pre>")).toBe(
      "```\na < b\n  c\n```",
    );
  });

  it("writes destinations the parser reads as one", () => {
    expect(
      htmlToMarkdown('<a href="docs/a b(1).md?x=1&amp;y=2">A</a> text'),
    ).toBe("[A](docs/a%20b%281%29.md?x=1&y=2) text");
  });

  it("reads a tag left open before a long run of spaces in linear time", () => {
    const text = `x <a${" ".repeat(5_000)}`;
    const started = Date.now();
    expect(htmlToMarkdown(text)).toBe(text);
    expect(htmlToMarkdown(`x <a b${" ".repeat(5_000)}y`)).toBe(
      `x <a b${" ".repeat(5_000)}y`,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    // Self-closing tags, with or without a space before the "/".
    expect(
      htmlToMarkdown('a<br/>b <img src="x.png"/> <img alt="y" src=y.png />'),
    ).toBe("a\\\nb ![](x.png) ![y](y.png)");
  });

  it("reads a long run of spaces in prose in linear time", () => {
    const line = `x${" ".repeat(100_000)}y`;
    const started = Date.now();
    expect(htmlToMarkdown(`<b>bold</b>\n${line}`)).toBe(`**bold**\n${line}`);
    expect(Date.now() - started).toBeLessThan(1000);
    // The space before an item still folds into its line break.
    expect(htmlToMarkdown("<ul><li>one</li>  \n  <li>two</li></ul>")).toBe(
      "- one\n- two",
    );
  });

  it("reads a <pre> of many blank lines in linear time", () => {
    const started = Date.now();
    expect(htmlToMarkdown(`<pre>x${"\n".repeat(190_000)}y</pre>`)).toBe(
      `\`\`\`\nx${"\n".repeat(190_000)}y\n\`\`\``,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(htmlToMarkdown("<pre>\n\na\n\n</pre>")).toBe("```\na\n```");
  });
});

describe("repoPath", () => {
  it("resolves relative paths against the file's directory", () => {
    expect(repoPath("", "docs/api.md")).toEqual({
      path: "docs/api.md",
      hash: "",
      folder: false,
    });
    expect(repoPath("docs/guide", "../api.md#auth")).toEqual({
      path: "docs/api.md",
      hash: "#auth",
      folder: false,
    });
    expect(repoPath("docs", "/LICENSE")).toEqual({
      path: "LICENSE",
      hash: "",
      folder: false,
    });
    expect(repoPath("", "./src/")).toEqual({
      path: "src",
      hash: "",
      folder: true,
    });
    expect(repoPath("", "a%20b.png")?.path).toBe("a b.png");
  });

  it("leaves absolute URLs, fragments and escapes outside the repository", () => {
    expect(repoPath("", "https://example.com/x")).toBeNull();
    expect(repoPath("", "mailto:a@example.com")).toBeNull();
    expect(repoPath("", "//cdn.example.com/x")).toBeNull();
    expect(repoPath("", "#top")).toBeNull();
    expect(repoPath("docs", "../../etc")).toBeNull();
  });
});

describe("headingSlug", () => {
  it("writes anchors as GitHub does, numbering repeats", () => {
    const seen = new Map<string, number>();
    expect(headingSlug("A tour of the API", seen)).toBe("a-tour-of-the-api");
    expect(headingSlug("What is stratadb?", seen)).toBe("what-is-stratadb");
    expect(headingSlug("Quickstart", seen)).toBe("quickstart");
    expect(headingSlug("Quickstart", seen)).toBe("quickstart-1");
    expect(headingSlug("D\u00e9j\u00e0 vu: v2.0", seen)).toBe(
      "d\u00e9j\u00e0-vu-v20",
    );
  });
});
