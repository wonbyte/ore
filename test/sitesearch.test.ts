// Search across ore: repositories by name, description and topic, and
// issues and pull requests within a repository or among the caller's own.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parseQuery, SCAN } from "../src/api/sitesearch";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { HttpError } from "../src/errors";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface RepoHit {
  owner: string;
  name: string;
  description: string;
  visibility: string;
  topics: string[];
}

interface IssueHit {
  owner: string;
  name: string;
  kind: string;
  number: number;
  title: string;
  state: string;
}

interface Found {
  type: string;
  scope: string;
  complete?: boolean;
  repositories?: RepoHit[];
  items?: IssueHit[];
  next?: number | null;
}

async function search(
  query: string,
  user?: TestUser,
  status = 200,
): Promise<Found> {
  const response = await call(
    "GET",
    `/api/search?${query}`,
    user === undefined ? {} : { token: user.token },
  );
  expect(response.status).toBe(status);
  return (await response.json()) as Found;
}

const q = (text: string, extra = "") => `q=${encodeURIComponent(text)}${extra}`;

const repoNames = (found: Found) =>
  (found.repositories ?? []).map((repo) => `${repo.owner}/${repo.name}`);

const word = () =>
  unique("w")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

async function push(
  user: TestUser,
  repo: string,
  ref: string,
  parent?: string,
) {
  const c = await simpleCommit("README.md", `${ref}\n`, ref, parent);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: ZERO, newOid: c.commitOid }],
      c.objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  return c.commitOid;
}

async function issue(user: TestUser, repo: string, title: string, body = "") {
  const response = await call("POST", `/api/repos/${repo}/issues`, {
    token: user.token,
    body: { title, body },
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { number: number }).number;
}

describe("parseQuery", () => {
  it("splits words and qualifiers", () => {
    expect(
      parseQuery("  Fix  is:PR is:open repo:Acme/WebApp owner:Bob "),
    ).toEqual({
      terms: ["fix"],
      // A repository's name keeps its case; the words do not.
      repo: { owner: "Acme", name: "WebApp" },
      owner: "bob",
      kind: "pull",
      state: "open",
    });
    expect(parseQuery("is:merged")).toMatchObject({
      kind: "pull",
      state: "merged",
    });
    // An unknown qualifier is a word.
    expect(parseQuery("is:spam lang:go").terms).toEqual(["is:spam", "lang:go"]);
    expect(parseQuery("").terms).toEqual([]);
  });

  it("refuses what it cannot read", () => {
    for (const text of [
      "repo:acme",
      "repo:acme/web/x",
      "repo:/web",
      "owner:",
      "org:-x",
      "a ".repeat(11),
      "x".repeat(257),
    ])
      expect(() => parseQuery(text)).toThrow(HttpError);
  });
});

describe("search", () => {
  it("finds repositories by name, description and topic, among those the caller can read", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const key = word();
    const topic = word();
    const byName = await createRepo(owner, `${key}-tool`, {
      visibility: "public",
    });
    const byDescription = await createRepo(owner, undefined, {
      visibility: "public",
      description: `A ${key} helper`,
    });
    const hidden = await createRepo(owner, `${key}-secret`);
    const topical = await createRepo(owner, undefined, {
      visibility: "public",
    });
    expect(
      (
        await call("PATCH", `/api/repos/${owner.login}/${topical}`, {
          token: owner.token,
          body: { topics: [topic] },
        })
      ).status,
    ).toBe(200);

    // The owner sees their own, the private one too; name matches first.
    const mine = await search(q(key), owner);
    expect(mine.scope).toBe("yours");
    expect(mine.complete).toBe(true);
    expect(repoNames(mine).slice(0, 2).sort()).toEqual(
      [`${owner.login}/${byName}`, `${owner.login}/${hidden}`].sort(),
    );
    expect(repoNames(mine)).toContain(`${owner.login}/${byDescription}`);
    expect(mine.repositories!.find((r) => r.name === hidden)!.visibility).toBe(
      "private",
    );

    // Someone else, and the signed-out, see only the public ones.
    for (const viewer of [other, undefined]) {
      const theirs = await search(q(key), viewer);
      expect(theirs.scope).toBe(viewer === undefined ? "public" : "yours");
      expect(repoNames(theirs)).toContain(`${owner.login}/${byName}`);
      expect(repoNames(theirs)).toContain(`${owner.login}/${byDescription}`);
      expect(repoNames(theirs)).not.toContain(`${owner.login}/${hidden}`);
    }

    // A topic named by a word.
    expect(repoNames(await search(q(topic), other))).toEqual([
      `${owner.login}/${topical}`,
    ]);

    // owner: searches all of one owner's, all words having to match.
    const owned = await search(q(`owner:${owner.login}`), other);
    expect(owned.scope).toBe("owner");
    expect(repoNames(owned).sort()).toEqual(
      [byName, byDescription, topical].map((n) => `${owner.login}/${n}`).sort(),
    );
    expect(
      repoNames(await search(q(`owner:${owner.login} ${key} helper`), owner)),
    ).toEqual([`${owner.login}/${byDescription}`]);
    expect(repoNames(await search(q(`${key} nothing-else`), owner))).toEqual(
      [],
    );
  });

  it("searches one repository's issues and pull requests, newest first, in pages", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const key = word();
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/feature", main);
    const first = await issue(owner, repo, `Crash on ${key}`);
    const second = await issue(owner, repo, "Unrelated", `Body says ${key}`);
    await issue(owner, repo, "Nothing to see");
    const opened = await call("POST", `/api/repos/${repo}/pulls`, {
      token: owner.token,
      body: { title: `Fix ${key}`, head: "feature", base: "main" },
    });
    expect(opened.status).toBe(201);
    const pull = ((await opened.json()) as { number: number }).number;
    await call("PATCH", `/api/repos/${repo}/issues/${first}`, {
      token: owner.token,
      body: { state: "closed" },
    });

    // Words go to the full-text index once the queue has written it.
    const all = await waitFor(async () => {
      const found = await search(
        q(`repo:${repo} ${key}`, "&type=issues"),
        owner,
      );
      return found.items!.length === 3 &&
        found.items!.some((item) => item.state === "closed")
        ? found
        : undefined;
    });
    expect(all.scope).toBe("repository-index");
    expect(all.next).toBeNull();
    expect(
      all.items!.map((item) => `${item.kind} ${item.number}`).sort(),
    ).toEqual([`pull ${pull}`, `issue ${second}`, `issue ${first}`].sort());
    expect(
      (
        await search(
          q(`repo:${repo} ${key} is:issue is:open`, "&type=issues"),
          owner,
        )
      ).items!.map((item) => item.number),
    ).toEqual([second]);
    expect(
      (
        await search(q(`repo:${repo} ${key} is:pr`, "&type=issues"), owner)
      ).items!.map((item) => item.number),
    ).toEqual([pull]);
    // Qualifiers alone list the repository's, newest first.
    const listed = await search(q(`repo:${repo}`, "&type=issues"), owner);
    expect(listed.scope).toBe("repository");
    expect(listed.next).toBeNull();
    expect(listed.items!.map((item) => [item.kind, item.number])).toEqual([
      ["pull", pull],
      ["issue", second + 1],
      ["issue", second],
      ["issue", first],
    ]);
    expect(
      (
        await search(q(`repo:${repo} is:closed`, "&type=issues"), owner)
      ).items!.map((item) => item.number),
    ).toEqual([first]);

    // Older ones, below a cursor.
    expect(
      (
        await search(
          q(`repo:${repo} is:issue`, `&type=issues&before=${second}`),
          owner,
        )
      ).items!.map((item) => item.number),
    ).toEqual([first]);

    // A private repository is not found by others.
    await search(q(`repo:${repo} ${key}`, "&type=issues"), other, 404);
    await search(q(`repo:${repo}`, "&type=issues"), undefined, 404);
  });

  it("pages past what one scan reads", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const target = await issue(owner, repo, "Old one");
    await call("PATCH", `/api/repos/${repo}/issues/${target}`, {
      token: owner.token,
      body: { state: "closed" },
    });
    // One at a time: concurrent creates contend on the issue counter and
    // can run out of retries on a slow runner.
    for (let at = 0; at < SCAN; at++) await issue(owner, repo, `Filler ${at}`);
    const page = await search(
      q(`repo:${repo} is:closed`, "&type=issues"),
      owner,
    );
    expect(page.items).toEqual([]);
    expect(page.next).not.toBeNull();
    const older = await search(
      q(`repo:${repo} is:closed`, `&type=issues&before=${page.next}`),
      owner,
    );
    expect(older.items!.map((item) => item.number)).toEqual([target]);
  }, 60_000);

  it("searches across repositories, and lists the caller's own without words", async () => {
    const [owner, other] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const key = word();
    const number = await issue(owner, repo, `Slow ${key} page`);
    const found = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
      );
      const response = await search(q(key, "&type=issues"), owner);
      return response.items!.length > 0 ? response : undefined;
    });
    expect(found.scope).toBe("index");
    expect(found.items).toMatchObject([
      { owner: owner.login, name, kind: "issue", number, state: "open" },
    ]);
    expect(
      (await search(q(`${key} is:pr`, "&type=issues"), owner)).items,
    ).toEqual([]);
    expect((await search(q(key, "&type=issues"), other)).items).toEqual([]);
    expect((await search(q(key, "&type=issues"))).items).toEqual([]);
    // Without words: the caller's Your work list.
    const yours = await search(q("is:issue", "&type=issues"), owner);
    expect(yours.scope).toBe("yours");
    expect(yours.items!.map((item) => item.number)).toContain(number);
    const signedOut = await search(q("is:issue", "&type=issues"));
    expect(signedOut).toMatchObject({ scope: "none", items: [] });
  });

  it("finds a repository with capitals, and a renamed one once", async () => {
    const owner = await createUser();
    const key = word();
    const name = await createRepo(owner, `Big${key}`);
    const repo = `${owner.login}/${name}`;
    await issue(owner, repo, `Hello ${key}`);
    await waitFor(async () =>
      (await search(q(`repo:${repo} hello`, "&type=issues"), owner)).items!
        .length === 1
        ? true
        : undefined,
    );

    // Starred under its old name, then renamed: listed once.
    expect(
      (await call("PUT", `/api/repos/${repo}/star`, { token: owner.token }))
        .status,
    ).toBe(204);
    const renamed = `${key}-renamed`;
    expect(
      (
        await call("POST", `/api/repos/${repo}/rename`, {
          token: owner.token,
          body: { name: renamed },
        })
      ).status,
    ).toBe(200);
    expect(repoNames(await search(q(key), owner))).toEqual([
      `${owner.login}/${renamed}`,
    ]);
  });

  it("reads an owner's repositories without counting those the caller may not read", async () => {
    const owner = await createUser();
    const key = word();
    const open = await createRepo(owner, `${key}-open`, {
      visibility: "public",
    });
    await createRepo(owner, `${key}-secret`);
    // More names than a search reads, all matching: their records stand
    // for private repositories, which a stranger may not read either.
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    for (let n = 0; n < 125; n++)
      await catalog.reserveRepoName(owner.login, `${key}-hidden-${n}`);
    const stranger = await createUser();
    const theirs = await search(q(`owner:${owner.login} ${key}`), stranger);
    expect(repoNames(theirs)).toEqual([`${owner.login}/${open}`]);
    // Every repository they may read was read: `complete` tells nothing
    // of the private ones.
    expect(theirs.complete).toBe(true);
    const signedOut = await search(q(`owner:${owner.login}`));
    expect(repoNames(signedOut)).toEqual([`${owner.login}/${open}`]);
    expect(signedOut.complete).toBe(true);
  });

  it("refuses bad queries", async () => {
    for (const query of [
      "q=x&type=code",
      "q=repo:nope",
      "q=repo:a/b&type=issues&before=0",
      "q=repo:a/b&type=issues&before=x",
      `q=${"x".repeat(257)}`,
    ])
      await search(query, undefined, 422);
  });

  it("shows the page and the header's search box", async () => {
    const page = await call("GET", "/search?q=ore&type=repositories");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('class="site-search"');
    expect(html).toContain("Search");
    expect((await call("GET", "/search")).status).toBe(200);
  });
});
