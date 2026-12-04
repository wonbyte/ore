// Issue and pull request templates: the first of .ore/, .github/, the
// root and docs/ on the default branch.

import { describe, expect, it } from "vitest";
import { basic, call, createRepo, createUser } from "./helpers/api";
import { blob, commit, simpleCommit, tree } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface Templates {
  issue: { path: string; body: string } | null;
  pull: { path: string; body: string } | null;
}

describe("templates", () => {
  it("come from the default branch", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `/api/repos/${owner.login}/${name}`;
    const read = async () => {
      const response = await call("GET", `${repo}/templates`, {
        token: owner.token,
      });
      expect(response.status).toBe(200);
      return (await response.json()) as Templates;
    };
    // Nothing pushed yet.
    expect(await read()).toEqual({ issue: null, pull: null });

    const first = await simpleCommit("README.md", "hi\n", "first");
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
          first.objects,
          "report-status",
        ),
      },
    );
    expect(pushed.status).toBe(200);
    expect(await read()).toEqual({ issue: null, pull: null });

    const put = async (path: string, content: string) => {
      const response = await call("PUT", `${repo}/contents/${path}`, {
        token: owner.token,
        body: { content },
      });
      expect(response.status).toBeLessThan(300);
    };
    await put("docs/ISSUE_TEMPLATE.md", "docs issue\n");
    await put(".github/pull_request_template.md", "## Summary\n");
    expect(await read()).toEqual({
      issue: { path: "docs/ISSUE_TEMPLATE.md", body: "docs issue\n" },
      pull: { path: ".github/pull_request_template.md", body: "## Summary\n" },
    });
    // An earlier place wins; one larger than a description is skipped.
    await put("ISSUE_TEMPLATE.md", "root issue\n");
    await put(".ore/issue_template.md", "x".repeat(33 * 1024));
    expect((await read()).issue).toEqual({
      path: "ISSUE_TEMPLATE.md",
      body: "root issue\n",
    });
  });

  it("skip symbolic links", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const target = await blob("## Real\n");
    const link = await blob("../docs/pr.md");
    const github = await tree([
      { mode: "120000", name: "PULL_REQUEST_TEMPLATE.md", oid: link.oid },
    ]);
    const docs = await tree([
      { mode: "100644", name: "PULL_REQUEST_TEMPLATE.md", oid: target.oid },
    ]);
    const root = await tree([
      { mode: "40000", name: ".github", oid: github.oid },
      { mode: "40000", name: "docs", oid: docs.oid },
    ]);
    const head = await commit({ tree: root.oid, message: "templates" });
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
          [head, root, github, docs, link, target],
          "report-status",
        ),
      },
    );
    expect(pushed.status).toBe(200);
    const response = await call(
      "GET",
      `/api/repos/${owner.login}/${name}/templates`,
      { token: owner.token },
    );
    expect(await response.json()).toEqual({
      issue: null,
      pull: { path: "docs/PULL_REQUEST_TEMPLATE.md", body: "## Real\n" },
    });
  });
});
