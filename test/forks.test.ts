// A repository's forks list: forks are added when made, shown as named
// now, hidden from callers who cannot read them, and dropped once gone.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { forkOrder } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import {
  basic,
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface ForksView {
  forks: { fullName: string; visibility: string }[];
  next: string | null;
}

async function ready(full: string, user: TestUser): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const view = (await (
      await call("GET", `/api/repos/${full}`, { token: user.token })
    ).json()) as { state?: string };
    if (view.state !== "importing") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("fork did not finish");
}

const list = async (repo: string, user: TestUser, before?: string) => {
  const response = await call(
    "GET",
    `/api/repos/${repo}/forks${before === undefined ? "" : `?before=${before}`}`,
    { token: user.token },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as ForksView;
};

describe("a repository's forks", () => {
  it("lists forks its readers can read, by their current names", async () => {
    const [owner, a, b] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, unique("r"), { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const made = await simpleCommit("a.txt", "a\n", "first");
    const pushed = await call("POST", `/${repo}.git/git-receive-pack`, {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: made.commitOid }],
        made.objects,
        "report-status",
      ),
    });
    await pushed.arrayBuffer();
    expect((await list(repo, a)).forks).toEqual([]);

    for (const [user, visibility] of [
      [a, "public"],
      [b, "private"],
    ] as const) {
      const fork = await call("POST", `/api/repos/${repo}/forks`, {
        token: user.token,
        body: { visibility },
      });
      expect([201, 202]).toContain(fork.status);
      // b's fork is never opened: the list itself brings it up to date.
      if (user === a) await ready(`${user.login}/${name}`, user);
    }
    for (let i = 0; i < 100; i++) {
      if ((await list(repo, b)).forks.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // a sees its own fork and not b's private one; b sees both.
    const seenByA = await list(repo, a);
    expect(seenByA.forks.map((f) => f.fullName)).toEqual([
      `${a.login}/${name}`,
    ]);
    expect((await list(repo, b)).forks.map((f) => f.fullName)).toEqual([
      `${b.login}/${name}`,
      `${a.login}/${name}`,
    ]);

    // Renamed, a's fork is listed by its new name.
    const renamed = unique("r");
    expect(
      (
        await call("POST", `/api/repos/${a.login}/${name}/rename`, {
          token: a.token,
          body: { name: renamed },
        })
      ).status,
    ).toBe(200);
    expect((await list(repo, owner)).forks.map((f) => f.fullName)).toEqual([
      `${a.login}/${renamed}`,
    ]);

    // Deleted, b's fork drops out of the list.
    expect(
      (
        await call("DELETE", `/api/repos/${b.login}/${name}`, {
          token: b.token,
        })
      ).status,
    ).toBe(204);
    expect((await list(repo, owner)).forks).toHaveLength(1);

    // The page lists them too.
    const page = await (await call("GET", `/${repo}/forks`)).text();
    expect(page).toContain(`href="/${a.login}/${renamed}"`);
    const home = await (await call("GET", `/${repo}`)).text();
    expect(home).toContain(`href="/${repo}/forks"`);
  });

  it("pages by the forks the caller can read, telling nothing of the others", async () => {
    const [owner, a, b, stranger] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
      createUser(),
    ]);
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const name = await createRepo(owner, unique("r"), { visibility: "public" });
    const parent = (await catalog.getRepo(owner.login, name))!;
    // Listed newest first: 29 public forks, a private one, 2 public, and
    // a private one last (recorded directly, as forking would).
    const kinds = [
      ...Array<"public">(29).fill("public"),
      "private",
      "public",
      "public",
      "private",
    ] as const;
    const privateKeys: string[] = [];
    for (const [i, visibility] of kinds.entries()) {
      const user = visibility === "public" ? a : b;
      const forkName = await createRepo(user, unique("f"), { visibility });
      const fork = (await catalog.getRepo(user.login, forkName))!;
      const at = new Date(Date.UTC(2026, 0, 1) - i * 1000).toISOString();
      await catalog.addFork(parent, fork, at);
      if (visibility === "private")
        privateKeys.push(forkOrder(at, fork.generation));
    }
    const repo = `${owner.login}/${name}`;
    // A full first page of forks the stranger can read, and a cursor
    // that is the place of the last one shown, not of a private fork.
    const first = await list(repo, stranger);
    expect(first.forks).toHaveLength(30);
    expect(first.forks.every((f) => f.visibility === "public")).toBe(true);
    expect(first.next).not.toBeNull();
    expect(privateKeys).not.toContain(first.next);
    // The last page ends the list, though a private fork follows.
    const second = await list(repo, stranger, first.next!);
    expect(second.forks).toHaveLength(1);
    expect(second.next).toBeNull();
    // b, who can read the private ones, sees all of them.
    const own = await list(repo, b);
    expect(own.forks).toHaveLength(30);
    const rest = await list(repo, b, own.next!);
    expect(rest.forks).toHaveLength(3);
    expect(rest.next).toBeNull();
  }, 60_000);
});
