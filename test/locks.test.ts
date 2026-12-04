// Locked conversations: once a writer locks an issue or pull request, only
// writers comment, review, start threads, reply or react; unlocking
// restores it, through the API and the web form alike.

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

describe("locked conversations", () => {
  it("take comments, reviews and reactions only from writers", async () => {
    const [owner, writer, reader] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    expect(
      (
        await call("PUT", `${api}/collaborators/${writer.login}`, {
          token: owner.token,
          body: { role: "write" },
        })
      ).status,
    ).toBe(200);
    const issue = (await (
      await call("POST", `${api}/issues`, {
        token: reader.token,
        body: { title: "T", body: "" },
      })
    ).json()) as { number: number };
    const comment = (await (
      await call("POST", `${api}/issues/${issue.number}/comments`, {
        token: reader.token,
        body: { body: "first" },
      })
    ).json()) as { id: string };

    // Only writers lock, not even the issue's author.
    expect(
      (
        await call("PUT", `${api}/issues/${issue.number}/lock`, {
          token: reader.token,
        })
      ).status,
    ).toBe(403);
    const locked = await call("PUT", `${api}/issues/${issue.number}/lock`, {
      token: writer.token,
    });
    expect(locked.status).toBe(200);
    expect(await locked.json()).toMatchObject({
      locked: { by: writer.login },
    });
    const shown = (await (
      await call("GET", `${api}/issues/${issue.number}`, {
        token: reader.token,
      })
    ).json()) as { locked?: { by: string } };
    expect(shown.locked?.by).toBe(writer.login);

    const refused = [
      await call("POST", `${api}/issues/${issue.number}/comments`, {
        token: reader.token,
        body: { body: "again" },
      }),
      await call("PUT", `${api}/issues/${issue.number}/reactions/+1`, {
        token: reader.token,
      }),
      await call(
        "PUT",
        `${api}/issues/${issue.number}/comments/${comment.id}/reactions/+1`,
        { token: reader.token },
      ),
    ];
    refused.push(
      // Edits, even the author's own.
      await call(
        "PATCH",
        `${api}/issues/${issue.number}/comments/${comment.id}`,
        { token: reader.token, body: { body: "@owner changed" } },
      ),
      await call("PATCH", `${api}/issues/${issue.number}`, {
        token: reader.token,
        body: { title: "Renamed" },
      }),
    );
    for (const response of refused) {
      expect(response.status).toBe(403);
      expect(JSON.stringify(await response.json())).toContain("locked");
    }
    // Locking and unlocking are not activity.
    const before = (await (
      await call("GET", `${api}/issues/${issue.number}`, {
        token: reader.token,
      })
    ).json()) as { updatedAt: string; title: string };
    expect(before.title).toBe("T");
    expect(
      (
        await call("DELETE", `${api}/issues/${issue.number}/lock`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("PUT", `${api}/issues/${issue.number}/lock`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        (await (
          await call("GET", `${api}/issues/${issue.number}`, {
            token: reader.token,
          })
        ).json()) as { updatedAt: string }
      ).updatedAt,
    ).toBe(before.updatedAt);
    // Writers still comment.
    expect(
      (
        await call("POST", `${api}/issues/${issue.number}/comments`, {
          token: writer.token,
          body: { body: "settled" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("DELETE", `${api}/issues/${issue.number}/lock`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `${api}/issues/${issue.number}/comments`, {
          token: reader.token,
          body: { body: "back" },
        })
      ).status,
    ).toBe(201);

    // A pull request: reviews, threads, replies and reactions.
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const thread = (await (
      await call("POST", `${api}/pulls/${pull.number}/threads`, {
        token: reader.token,
        body: { body: "Why?" },
      })
    ).json()) as { id: string };
    const reply = (await (
      await call(
        "POST",
        `${api}/pulls/${pull.number}/threads/${thread.id}/comments`,
        { token: reader.token, body: { body: "mine" } },
      )
    ).json()) as { id: string };
    expect(
      (
        await call("PUT", `${api}/pulls/${pull.number}/lock`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    const pulled = [
      await call("POST", `${api}/pulls/${pull.number}/reviews`, {
        token: reader.token,
        body: { verdict: "comment", body: "hm" },
      }),
      await call("POST", `${api}/pulls/${pull.number}/threads`, {
        token: reader.token,
        body: { body: "and?" },
      }),
      await call(
        "POST",
        `${api}/pulls/${pull.number}/threads/${thread.id}/comments`,
        { token: reader.token, body: { body: "reply" } },
      ),
      await call("PUT", `${api}/pulls/${pull.number}/reactions/eyes`, {
        token: reader.token,
      }),
      await call("PATCH", `${api}/pulls/${pull.number}/threads/${thread.id}`, {
        token: reader.token,
        body: { body: "edited" },
      }),
      await call("PATCH", `${api}/pulls/${pull.number}/threads/${thread.id}`, {
        token: reader.token,
        body: { resolved: true },
      }),
      await call(
        "PATCH",
        `${api}/pulls/${pull.number}/threads/${thread.id}/comments/${reply.id}`,
        { token: reader.token, body: { body: "edited" } },
      ),
    ];
    for (const response of pulled) expect(response.status).toBe(403);
    expect(
      (
        await call(
          "POST",
          `${api}/pulls/${pull.number}/threads/${thread.id}/comments`,
          { token: writer.token, body: { body: "done" } },
        )
      ).status,
    ).toBe(201);

    // The web form: a reader's lock is refused, a writer's toggles.
    const signIn = async (user: TestUser) => {
      const signedIn = await call("POST", "/login", {
        headers: { "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ token: user.token }).toString(),
      });
      const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf } = (await (
        await call("GET", "/api/session", { headers: { cookie } })
      ).json()) as { csrf: string };
      return { cookie, csrf };
    };
    const form = async (user: TestUser, path: string, locked: string) => {
      const { cookie, csrf } = await signIn(user);
      return call("POST", path, {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ csrf, locked }).toString(),
      });
    };
    const unlock = await form(
      writer,
      `/${repo}/pulls/${pull.number}/lock`,
      "0",
    );
    expect(unlock.status).toBe(303);
    expect(unlock.headers.get("location")).toBe(
      `/${repo}/pulls/${pull.number}`,
    );
    const open = (await (
      await call("GET", `${api}/pulls/${pull.number}`, { token: reader.token })
    ).json()) as { locked?: unknown };
    expect(open.locked).toBeUndefined();
    const denied = await form(
      reader,
      `/${repo}/issues/${issue.number}/lock`,
      "1",
    );
    expect(denied.status).toBe(303);
    expect(denied.headers.get("location")).toContain("error=");
    const lockIssue = await form(
      writer,
      `/${repo}/issues/${issue.number}/lock`,
      "1",
    );
    expect(lockIssue.status).toBe(303);
    // A locked-out reader's form comment comes back with the reason.
    const { cookie, csrf } = await signIn(reader);
    const said = await call(
      "POST",
      `/${repo}/issues/${issue.number}/comments`,
      {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ csrf, body: "hello?" }).toString(),
      },
    );
    expect(said.status).toBe(303);
    expect(said.headers.get("location")).toContain("error=locked");
  });
});
