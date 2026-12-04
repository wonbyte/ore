// Reactions on issues, pull requests and issue comments: one of each per
// person, not activity, and through the web form as a toggle.

import { describe, expect, it } from "vitest";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";
import { react } from "../src/reactions";

const FORM = "application/x-www-form-urlencoded";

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

describe("reactions", () => {
  it("toggle one per person and reaction", () => {
    const one = react(undefined, "+1", "a", true);
    expect(one).toEqual({ "+1": ["a"] });
    expect(react(one as never, "+1", "a", true)).toBe(one);
    expect(react(one as never, "+1", "a", false)).toEqual({});
    // Taking away what is not there changes nothing, not even undefined.
    expect(react(undefined, "+1", "a", false)).toBeUndefined();
    // At most 240 across all kinds.
    const many = {
      heart: Array.from({ length: 120 }, (_, i) => `h${i}`),
      rocket: Array.from({ length: 120 }, (_, i) => `r${i}`),
    };
    expect(react(many, "eyes", "x", true)).toBe("full");
    expect(react(many, "heart", "h0", false)).not.toBe("full");
  });

  it("are added and taken away on issues, comments and pulls", async () => {
    const [owner, reader] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    const issue = (await (
      await call("POST", `${api}/issues`, {
        token: owner.token,
        body: { title: "T", body: "" },
      })
    ).json()) as { number: number; updatedAt: string };

    const put = await call(
      "PUT",
      `${api}/issues/${issue.number}/reactions/+1`,
      {
        token: reader.token,
      },
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ reactions: { "+1": [reader.login] } });
    await call("PUT", `${api}/issues/${issue.number}/reactions/heart`, {
      token: owner.token,
    });
    // Again is no change.
    await call("PUT", `${api}/issues/${issue.number}/reactions/+1`, {
      token: reader.token,
    });
    const read = (await (
      await call("GET", `${api}/issues/${issue.number}`, { token: owner.token })
    ).json()) as { reactions: unknown; updatedAt: string };
    expect(read.reactions).toEqual({
      "+1": [reader.login],
      heart: [owner.login],
    });
    // Not activity.
    expect(read.updatedAt).toBe(issue.updatedAt);
    const gone = await call(
      "DELETE",
      `${api}/issues/${issue.number}/reactions/+1`,
      { token: reader.token },
    );
    expect(await gone.json()).toEqual({ reactions: { heart: [owner.login] } });

    // Unknown reactions, read-only tokens and signed-out callers.
    expect(
      (
        await call("PUT", `${api}/issues/${issue.number}/reactions/thumbsup`, {
          token: reader.token,
        })
      ).status,
    ).toBe(422);
    expect(
      (await call("PUT", `${api}/issues/${issue.number}/reactions/+1`)).status,
    ).toBe(401);
    expect(
      (
        await call("PUT", `${api}/issues/999/reactions/+1`, {
          token: reader.token,
        })
      ).status,
    ).toBe(404);

    // A comment.
    const comment = (await (
      await call("POST", `${api}/issues/${issue.number}/comments`, {
        token: owner.token,
        body: { body: "hi" },
      })
    ).json()) as { id: string };
    const onComment = await call(
      "PUT",
      `${api}/issues/${issue.number}/comments/${comment.id}/reactions/rocket`,
      { token: reader.token },
    );
    expect(await onComment.json()).toEqual({
      reactions: { rocket: [reader.login] },
      comment: comment.id,
    });

    // A pull request; the issue route does not reach it.
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    expect(
      (
        await call("PUT", `${api}/issues/${pull.number}/reactions/eyes`, {
          token: reader.token,
        })
      ).status,
    ).toBe(404);
    const onPull = await call(
      "PUT",
      `${api}/pulls/${pull.number}/reactions/eyes`,
      { token: reader.token },
    );
    expect(await onPull.json()).toEqual({
      reactions: { eyes: [reader.login] },
    });
    const shown = (await (
      await call("GET", `${api}/pulls/${pull.number}`, { token: owner.token })
    ).json()) as { reactions?: unknown };
    expect(shown.reactions).toEqual({ eyes: [reader.login] });

    // The web form toggles.
    const signedIn = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: reader.token }).toString(),
    });
    const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const form = await call(
      "POST",
      `/${repo}/issues/${issue.number}/reactions`,
      {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({
          csrf,
          toggle: "hooray:1",
          comment: comment.id,
        }).toString(),
      },
    );
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe(
      `/${repo}/issues/${issue.number}#comment-${comment.id}`,
    );
    const comments = (await (
      await call("GET", `${api}/issues/${issue.number}/comments`, {
        token: owner.token,
      })
    ).json()) as { comments: { reactions?: unknown }[] };
    expect(comments.comments[0]!.reactions).toEqual({
      rocket: [reader.login],
      hooray: [reader.login],
    });
    const off = await call("POST", `/${repo}/pulls/${pull.number}/reactions`, {
      headers: { cookie, "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ csrf, toggle: "eyes:0" }).toString(),
    });
    expect(off.status).toBe(303);
    const after = (await (
      await call("GET", `${api}/pulls/${pull.number}`, { token: owner.token })
    ).json()) as { reactions?: unknown };
    expect(after.reactions ?? {}).toEqual({});
  });
});
