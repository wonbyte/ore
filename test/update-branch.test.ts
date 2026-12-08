// Updating a pull request's branch: the base is merged into a head that
// lacks some of its commits, and a branch rule can require that before a
// merge.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
  waitFor,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";

// A commit of flat files on `ref`, moving it from `old`.
async function pushFiles(
  user: TestUser,
  repo: string,
  ref: string,
  files: Record<string, string>,
  parent?: string,
  old: string = ZERO,
): Promise<string> {
  const objects: GitObject[] = [];
  const entries = [];
  for (const name of Object.keys(files).sort()) {
    const object = await blob(files[name] as string);
    objects.push(object);
    entries.push({ mode: "100644" as const, name, oid: object.oid });
  }
  const root = await tree(entries);
  const made = await commit({
    tree: root.oid,
    parents: parent === undefined ? [] : [parent],
    message: ref,
  });
  objects.push(root, made);
  const response = await call("POST", `/${repo}.git/git-receive-pack`, {
    headers: {
      authorization: basic(user.token),
      "content-type": "application/x-git-receive-pack-request",
    },
    rawBody: await pushBody(
      [{ ref, oldOid: old, newOid: made.oid }],
      objects,
      "report-status",
    ),
  });
  expect(response.status).toBe(200);
  expect(new TextDecoder().decode(await response.arrayBuffer())).toContain(
    `ok ${ref}`,
  );
  return made.oid;
}

interface PullView {
  headSha: string;
  behindBy: number;
  blockers: { kind: string; by?: number }[];
  autoMerge?: { head: string };
  state: string;
}

describe("update branch", () => {
  it("merges the base into a head that is behind", async () => {
    const [owner, reader, reviewer] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    await call("PUT", `${api}/collaborators/${reviewer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const first = await pushFiles(owner, repo, "refs/heads/main", {
      "a.txt": "a\n",
      "b.txt": "b\n",
    });
    const topic = await pushFiles(
      owner,
      repo,
      "refs/heads/topic",
      { "a.txt": "a2\n", "b.txt": "b\n" },
      first,
    );
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const path = `${api}/pulls/${pull.number}`;
    const view = async () =>
      (await (
        await call("GET", path, { token: owner.token })
      ).json()) as PullView;

    // Up to date: nothing to do.
    const current = await call("POST", `${path}/update-branch`, {
      token: owner.token,
      body: {},
    });
    expect(current.status).toBe(422);

    // The base moves on; a rule asks for an up-to-date head.
    await pushFiles(
      owner,
      repo,
      "refs/heads/main",
      { "a.txt": "a\n", "b.txt": "b2\n" },
      first,
      first,
    );
    expect(
      (
        await call("PUT", `${api}/branch-rules`, {
          token: owner.token,
          body: {
            rules: [
              {
                pattern: "main",
                requireUpToDate: true,
                requiredApprovals: { humans: 1 },
              },
            ],
          },
        })
      ).status,
    ).toBe(200);
    // Approved, and set to merge when ready, at the head before the update.
    expect(
      (
        await call("POST", `${path}/reviews`, {
          token: reviewer.token,
          body: { verdict: "approve" },
        })
      ).status,
    ).toBe(201);
    const auto = await call("PUT", `${path}/auto-merge`, {
      token: owner.token,
      body: { sha: topic },
    });
    expect(auto.status, await auto.clone().text()).toBe(200);
    let seen = await view();
    expect(seen.behindBy).toBe(1);
    expect(seen.blockers).toEqual([{ kind: "behind", by: 1 }]);
    const refused = await call("PUT", `${path}/merge`, {
      token: owner.token,
      body: {},
    });
    expect(refused.status).toBe(409);

    // Readers do not update, nor does a stale head.
    expect(
      (
        await call("POST", `${path}/update-branch`, {
          token: reader.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", `${path}/update-branch`, {
          token: owner.token,
          body: { sha: first },
        })
      ).status,
    ).toBe(409);

    const updated = await call("POST", `${path}/update-branch`, {
      token: owner.token,
      body: { sha: topic },
    });
    expect(updated.status).toBe(200);
    const { head } = (await updated.json()) as { head: string };
    const { commit: made } = (await (
      await call("GET", `${api}/commits/${head}`, { token: owner.token })
    ).json()) as { commit: { parents: string[]; message: string } };
    expect(made.parents).toEqual([topic, expect.any(String)]);
    expect(made.message).toContain("Merge branch 'main' into topic");
    // Only the base came in: the approval and the auto-merge carry over.
    seen = await view();
    expect(seen.headSha).toBe(head);
    expect(seen.behindBy).toBe(0);
    expect(seen.blockers).toEqual([]);
    // Nothing blocks it now, so the carried auto-merge may already have
    // landed it (which clears it); otherwise it waits at the new head.
    if (seen.state !== "merged") expect(seen.autoMerge?.head).toBe(head);
    const blobOf = async (file: string) =>
      (await (
        await call("GET", `${api}/blob?ref=${head}&path=${file}`, {
          token: owner.token,
        })
      ).json()) as { text?: string; content?: string };
    expect(JSON.stringify(await blobOf("a.txt"))).toContain("a2");
    expect(JSON.stringify(await blobOf("b.txt"))).toContain("b2");
    // Nothing blocks it now, so auto-merge may land it first, or be
    // landing it (409): either way it ends merged.
    const merge = await call("PUT", `${path}/merge`, {
      token: owner.token,
      body: {},
    });
    expect([200, 409, 422]).toContain(merge.status);
    expect(
      await waitFor(async () => {
        const { state } = (await (
          await call("GET", path, { token: owner.token })
        ).json()) as { state: string };
        return state === "merged" ? state : undefined;
      }),
    ).toBe("merged");
  });

  it("refuses conflicts and answers the form", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    const first = await pushFiles(owner, repo, "refs/heads/main", {
      "a.txt": "a\n",
    });
    await pushFiles(owner, repo, "refs/heads/topic", { "a.txt": "t\n" }, first);
    await pushFiles(
      owner,
      repo,
      "refs/heads/main",
      { "a.txt": "m\n" },
      first,
      first,
    );
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const conflict = await call(
      "POST",
      `${api}/pulls/${pull.number}/update-branch`,
      { token: owner.token, body: {} },
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ conflicts: ["a.txt"] });

    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = await call(
      "POST",
      `/${repo}/pulls/${pull.number}/update-branch`,
      {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ csrf }).toString(),
      },
    );
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe(
      `/${repo}/pulls/${pull.number}?error=update-conflict`,
    );
  });
});
