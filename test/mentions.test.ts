// Mentions and references in Markdown: what notifies and what is linked.

import { describe, expect, it } from "vitest";
import {
  editMentions,
  linkMentions,
  MAX_MENTIONED,
  mentions,
} from "../src/mentions";

describe("mentions", () => {
  it("finds @logins in prose only", () => {
    expect(mentions("Hi @Alice and @bob, cc @alice.")).toEqual([
      "alice",
      "bob",
    ]);
    expect(mentions("(@carol) [@dan] {@erin}")).toEqual(["carol", "erin"]);
    // Not e-mail, code, links, autolinks or escapes.
    expect(
      mentions(
        [
          "mail a@b.com",
          "`@code` ``@more``",
          "```",
          "@fenced",
          "```",
          "~~~js",
          "@tilde",
          "~~~",
          "[@linked](https://x.test/@y) ![@img](z.png)",
          "<https://x.test/@auto>",
          "\\@escaped",
          "@real",
        ].join("\n"),
      ),
    ).toEqual(["real"]);
    expect(mentions("@a.b.c- @x_y")).toEqual(["a.b.c-", "x_y"]);
    // An unclosed fence hides the rest.
    expect(mentions("```\n@hidden")).toEqual([]);
    expect(
      mentions(Array.from({ length: 30 }, (_, i) => `@u${i}`).join(" ")),
    ).toHaveLength(20);
  });

  it("reads code as CommonMark does", () => {
    // Indented code, and fences indented inside list items.
    expect(mentions("text\n\n    @Override\n\tvoid @x")).toEqual([]);
    expect(
      mentions("- step\n\n    ```java\n    @Autowired\n    ```\n@after"),
    ).toEqual(["after"]);
    // A paragraph's indented line continues it.
    expect(mentions("text\n    @cont")).toEqual(["cont"]);
    // A line of backticks with more backticks is no fence.
    expect(mentions("```npm install```\nthanks @bob, fixes #3")).toEqual([
      "bob",
    ]);
    // A lone backtick is no span, and a span stays in its paragraph.
    expect(mentions("Press the ` key.\n\nThanks @bob!\n\nRun `make`.")).toEqual(
      ["bob"],
    );
    expect(mentions("``a`@in`b`` @out")).toEqual(["out"]);
    // Nothing right after code or a link counts.
    expect(mentions("`npm`@latest [d](u)@x")).toEqual([]);
    expect(linkMentions("[d](u)#2", { owner: "o", name: "n" })).toBe(
      "[d](u)#2",
    );
  });

  it("finds links in one pass over a paragraph", () => {
    // A link's text, destination and reference each end on their line.
    expect(mentions("[x](y\n) @c [a\n](@b) [d][@e] @f")).toEqual([
      "c",
      "b",
      "f",
    ]);
    expect(mentions("[@x](y\n@z) ![@i]")).toEqual(["z"]);
    // Many "[" with no "]" on their line: each line is scanned once.
    const text = `${"[".repeat(400_000)}\n] @al`;
    const started = Date.now();
    expect(linkMentions(text, null)).toBe(
      `${"[".repeat(400_000)}\n] [@al](/al)`,
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("trims a login's trailing dots in linear time", () => {
    expect(mentions(` @a${".".repeat(70)} @b..c.`)).toEqual(["a", "b..c"]);
    expect(mentions(`@${"a".repeat(64)}`)).toEqual([]);
    const started = Date.now();
    expect(mentions(` @a${".".repeat(200_000)}b`)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("finds mentions in emphasis and quotes, and whole logins", () => {
    expect(mentions('**@bob** *@al* "@cy" >@di ~@ed')).toEqual([
      "bob",
      "al",
      "cy",
      "di",
      "ed",
    ]);
    expect(mentions("@john..doe please, @end... and @x.")).toEqual([
      "john..doe",
      "end",
      "x",
    ]);
    expect(mentions(`@${"a".repeat(64)}`)).toEqual([]);
    expect(linkMentions("hi @al.", null)).toBe("hi [@al](/al).");
  });

  it("finds @org/team mentions", () => {
    expect(mentions("Ask @Acme/Core-Team, @acme/x. and @a.b/c")).toEqual([
      "acme/core-team",
      "acme/x",
      "a.b/c",
    ]);
    // A team slug starts and ends with a letter or digit and is not run
    // on by "_" or "-"; otherwise the organisation alone is mentioned. A
    // login's trailing dot is still punctuation.
    expect(mentions("@acme/-x @acme/ab_c @bob. @acme/a/b")).toEqual([
      "acme",
      "bob",
      "acme/a",
    ]);
    expect(linkMentions("hi @acme/core!", null)).toBe(
      "hi [@acme/core](/settings/orgs/acme/teams/core)!",
    );
  });

  it("counts only added mentions on an edit", () => {
    expect(editMentions({ body: "@a @b" }, "@b @c @a @d")).toEqual({
      added: ["c", "d"],
      mentioned: ["a", "b", "c", "d"],
    });
  });

  it("tells nobody twice over a text's edits", () => {
    // Removing a mention and adding it again tells no one.
    const removed = { body: "hi", mentioned: ["a"] };
    expect(editMentions(removed, "hi @a").added).toEqual([]);
    // The list stops at MAX_MENTIONED.
    const full = {
      body: "",
      mentioned: Array.from({ length: MAX_MENTIONED }, (_, i) => `u${i}`),
    };
    expect(editMentions(full, "@new").added).toEqual([]);
  });

  it("links mentions and references", () => {
    const repo = { owner: "o", name: "n" };
    expect(linkMentions("See #12, @Al and `#3` x#4", repo)).toBe(
      "See [#12](/o/n/number/12), [@Al](/al) and `#3` x#4",
    );
    expect(linkMentions("#12a #0 (#7)", repo)).toBe(
      "#12a #0 ([#7](/o/n/number/7))",
    );
    expect(linkMentions("#12 @al", null)).toBe("#12 [@al](/al)");
    expect(linkMentions("[#5](http://x) #6", repo)).toBe(
      "[#5](http://x) [#6](/o/n/number/6)",
    );
  });
});
