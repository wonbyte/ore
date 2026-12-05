// The command palette's commands and how typing picks among them.

import { describe, expect, it } from "vitest";
import {
  MAX_ROWS,
  pageCommands,
  rank,
  score,
  searchCommands,
} from "../src/ui/palette";

const titles = (rows: readonly { title: string }[]) =>
  rows.map((row) => row.title);

describe("command palette", () => {
  it("offers site commands, and the repository's on its pages", () => {
    const visitor = titles(
      pageCommands({ signedIn: false, repo: null, tabs: [] }),
    );
    expect(visitor).toContain("Sign in");
    expect(visitor).not.toContain("Go to your work");

    const page = pageCommands({
      signedIn: true,
      repo: "acme/web",
      tabs: [
        ["Code", "/acme/web"],
        ["Issues", "/acme/web/issues"],
      ],
    });
    expect(titles(page).slice(0, 3)).toEqual([
      "acme/web · Code",
      "acme/web · Issues",
      "acme/web · Search code",
    ]);
    expect(page.find((c) => c.title === "acme/web · New issue")).toMatchObject({
      href: "/acme/web/issues",
      then: "c",
    });
    expect(titles(page)).toContain("Go to saved replies");
    // An archived repository has nothing to create.
    const archived = titles(
      pageCommands({
        signedIn: true,
        repo: "acme/web",
        archived: true,
        tabs: [],
      }),
    );
    expect(archived).toContain("acme/web · Search code");
    expect(archived).not.toContain("acme/web · New issue");
    expect(titles(page)).not.toContain("Sign in");
  });

  it("matches in order, best first", () => {
    const commands = pageCommands({ signedIn: true, repo: null, tabs: [] });
    expect(titles(rank(commands, "work"))[0]).toBe("Go to your work");
    // Letters in order, across words.
    expect(titles(rank(commands, "gtset"))).toEqual(["Go to settings"]);
    // Keywords count too.
    expect(titles(rank(commands, "inbox"))).toEqual(["Go to notifications"]);
    expect(titles(rank(commands, "canned"))).toEqual(["Go to saved replies"]);
    expect(rank(commands, "zzzz")).toEqual([]);
    // Nothing typed: every command, in order, up to the cap.
    expect(rank(commands, "")).toHaveLength(
      Math.min(commands.length, MAX_ROWS),
    );
    expect(score({ title: "Explore", href: "/", group: "" }, "EXP")).not.toBe(
      null,
    );
    // A run at a word's start beats the same letters scattered.
    const a = score({ title: "Go to issues", href: "", group: "" }, "iss")!;
    const b = score({ title: "Discuss is so", href: "", group: "" }, "iss")!;
    expect(a).toBeGreaterThan(b);
  });

  it("adds searches for the typed text", () => {
    expect(searchCommands("  ", null)).toEqual([]);
    const inRepo = searchCommands("crash & burn", "acme/web");
    expect(inRepo[0]).toMatchObject({
      href: `/search?type=issues&q=${encodeURIComponent("repo:acme/web crash & burn")}`,
    });
    expect(titles(searchCommands("x", null))).toEqual([
      "Search repositories for “x”",
      "Search your issues and pull requests for “x”",
    ]);
    // A visitor has no issues of their own to search.
    expect(titles(searchCommands("x", null, false))).toEqual([
      "Search repositories for “x”",
    ]);
    // The searches come after the matching commands.
    const rows = rank(
      [{ title: "Go to Explore", href: "/explore", group: "Site" }],
      "explore",
      searchCommands("explore", null),
    );
    expect(titles(rows)[0]).toBe("Go to Explore");
    expect(rows).toHaveLength(3);
  });

  it("makes room for found repositories and searches", () => {
    const commands = Array.from({ length: 20 }, (_, i) => ({
      title: `acme/web · Tab ${i}`,
      href: `/acme/web/${i}`,
      group: "Repository",
    }));
    const found = [
      { title: "acme/web", href: "/acme/web/0", group: "Repository" },
      { title: "acme/webkit", href: "/acme/webkit", group: "Repository" },
    ];
    const rows = rank(commands, "acme/web", [
      ...found,
      ...searchCommands("acme/web", null),
    ]);
    expect(rows).toHaveLength(MAX_ROWS);
    // The found repository already offered as a command is left out.
    expect(titles(rows).filter((t) => t === "acme/web")).toEqual([]);
    expect(titles(rows).slice(-3)).toEqual([
      "acme/webkit",
      "Search repositories for “acme/web”",
      "Search your issues and pull requests for “acme/web”",
    ]);
    // Extras never push matching commands below four.
    const many = Array.from({ length: 20 }, (_, i) => ({
      title: `Repo ${i}`,
      href: `/r/${i}`,
      group: "Repository",
    }));
    expect(
      rank(commands, "acme", many).filter((row) => row.title.includes("Tab")),
    ).toHaveLength(4);
  });
});
