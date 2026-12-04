// Mentions and references in Markdown: what notifies and what is linked.

import { describe, expect, it } from "vitest";
import { linkMentions, mentions, newMentions } from "../src/mentions";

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

  it("counts only added mentions on an edit", () => {
    expect(newMentions("@a @b", "@b @c @a @d")).toEqual(["c", "d"]);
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
