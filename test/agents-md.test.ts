// A hosted repository's AGENTS.md: served by
// GET /api/repos/:owner/:name/agents-md with the contents route's access,
// and linked from the repository's page only when it exists.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const AGENTS = "# Agents\n\nRun `make check` before a pull request.\n";

// A private repository whose main holds README.md and, when asked,
// AGENTS.md.
async function repoWith(withAgents: boolean) {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const readme = await blob("# Hello\n");
  const agents = await blob(AGENTS);
  const root = await tree([
    ...(withAgents
      ? [{ mode: "100644" as const, name: "AGENTS.md", oid: agents.oid }]
      : []),
    { mode: "100644", name: "README.md", oid: readme.oid },
  ]);
  const head = await commit({ tree: root.oid, message: "first" });
  const objects: GitObject[] = [
    head,
    root,
    readme,
    ...(withAgents ? [agents] : []),
  ];
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
        objects,
        "report-status",
      ),
    },
  );
  expect(new TextDecoder().decode(await response.arrayBuffer())).toContain(
    "ok refs/heads/main",
  );
  return { owner, name };
}

async function sessionOf(user: TestUser): Promise<string> {
  const response = await call("POST", "/login", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: BASE,
    },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

describe("AGENTS.md", () => {
  it("serves the file to a reader and hides it from anyone else", async () => {
    const { owner, name } = await repoWith(true);
    const path = `/api/repos/${owner.login}/${name}/agents-md`;
    const read = await call("GET", path, { token: owner.token });
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(AGENTS);
    // Served as the contents route serves a file: a download, sandboxed.
    expect(read.headers.get("content-disposition")).toBe("attachment");
    expect(read.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    // A private repository is not there for a signed-in stranger.
    const stranger = await createUser();
    expect((await call("GET", path, { token: stranger.token })).status).toBe(
      404,
    );
    // Anonymously, the same answer as the file's contents route: a sign-in.
    expect((await call("GET", path)).status).toBe(401);
    expect(
      (
        await call(
          "GET",
          `/api/repos/${owner.login}/${name}/contents/AGENTS.md`,
        )
      ).status,
    ).toBe(401);
  });

  it("is 404 when the repository has none", async () => {
    const { owner, name } = await repoWith(false);
    const response = await call(
      "GET",
      `/api/repos/${owner.login}/${name}/agents-md`,
      { token: owner.token },
    );
    expect(response.status).toBe(404);
  });

  it("is linked from the repository's page only when it exists", async () => {
    const withFile = await repoWith(true);
    const shown = await call(
      "GET",
      `/${withFile.owner.login}/${withFile.name}`,
      {
        headers: { cookie: await sessionOf(withFile.owner) },
      },
    );
    const html = await shown.text();
    expect(html).toContain("Instructions for coding agents");
    expect(html).toContain(
      `href="/${withFile.owner.login}/${withFile.name}/blob?path=AGENTS.md"`,
    );
    const without = await repoWith(false);
    const plain = await call("GET", `/${without.owner.login}/${without.name}`, {
      headers: { cookie: await sessionOf(without.owner) },
    });
    const other = await plain.text();
    expect(other).toContain("README.md");
    expect(other).not.toContain("Instructions for coding agents");
  });
});
