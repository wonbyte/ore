// Saved replies: each user's own text for comment boxes, through the API
// and the settings page's forms.

import { describe, expect, it } from "vitest";
import {
  MAX_SAVED_REPLIES,
  MAX_SAVED_REPLY_BODY,
  MAX_SAVED_REPLY_TITLE,
} from "../src/catalog/limits";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

interface Reply {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

async function list(user: TestUser): Promise<Reply[]> {
  const response = await call("GET", "/api/user/replies", {
    token: user.token,
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { replies: Reply[] }).replies;
}

async function save(user: TestUser, title: string, body: string) {
  return call("POST", "/api/user/replies", {
    token: user.token,
    body: { title, body },
  });
}

async function signIn(user: TestUser) {
  const response = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
  const info = await call("GET", "/api/session", { headers: { cookie } });
  const { csrf } = (await info.json()) as { csrf: string };
  return { cookie, csrf };
}

async function post(
  browser: { cookie: string; csrf: string },
  path: string,
  fields: Record<string, string> = {},
): Promise<Response> {
  return call("POST", path, {
    headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
    rawBody: new URLSearchParams({ csrf: browser.csrf, ...fields }).toString(),
  });
}

describe("saved replies", () => {
  it("saves, lists, changes and deletes a user's own replies", async () => {
    const [user, other] = await Promise.all([createUser(), createUser()]);
    expect(await list(user)).toEqual([]);

    const created = await save(user, "  Thanks  ", "Thanks!\r\nMerged.");
    expect(created.status).toBe(201);
    const thanks = (await created.json()) as Reply;
    expect(thanks).toMatchObject({ title: "Thanks", body: "Thanks!\nMerged." });
    const second = (await (
      await save(user, "Needs a test", "Please add a test.")
    ).json()) as Reply;
    expect((await list(user)).map((reply) => reply.title)).toEqual([
      "Thanks",
      "Needs a test",
    ]);
    // Another user sees none of them, and cannot change them.
    expect(await list(other)).toEqual([]);
    expect(
      (
        await call("PATCH", `/api/user/replies/${thanks.id}`, {
          token: other.token,
          body: { title: "Mine" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("DELETE", `/api/user/replies/${thanks.id}`, {
          token: other.token,
        })
      ).status,
    ).toBe(404);

    // A change keeps what it leaves out; an unchanged one keeps its time.
    const changed = await call("PATCH", `/api/user/replies/${thanks.id}`, {
      token: user.token,
      body: { body: "Thank you!" },
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      id: thanks.id,
      title: "Thanks",
      body: "Thank you!",
    });
    const same = (await (
      await call("PATCH", `/api/user/replies/${second.id}`, {
        token: user.token,
        body: { title: "Needs a test" },
      })
    ).json()) as Reply;
    expect(same.updatedAt).toBe(second.updatedAt);

    expect(
      (
        await call("DELETE", `/api/user/replies/${thanks.id}`, {
          token: user.token,
        })
      ).status,
    ).toBe(204);
    expect((await list(user)).map((reply) => reply.id)).toEqual([second.id]);
    expect(
      (
        await call("DELETE", `/api/user/replies/${thanks.id}`, {
          token: user.token,
        })
      ).status,
    ).toBe(404);
  });

  it("refuses bad replies, read-only tokens and more than the limit", async () => {
    const user = await createUser();
    for (const [title, body] of [
      ["", "x"],
      ["two\nlines", "x"],
      ["x".repeat(MAX_SAVED_REPLY_TITLE + 1), "x"],
      ["ok", "   "],
      ["ok", "x".repeat(MAX_SAVED_REPLY_BODY + 1)],
      [5, "x"],
      ["ok", null],
    ] as const)
      expect(
        (
          await call("POST", "/api/user/replies", {
            token: user.token,
            body: { title, body },
          })
        ).status,
      ).toBe(422);
    expect(
      (
        await call("POST", "/api/user/replies", {
          token: user.token,
          body: ["x"],
        })
      ).status,
    ).toBe(422);

    // A read-only token lists them but changes nothing.
    const minted = await call("POST", "/api/user/tokens", {
      token: user.token,
      body: { scope: "read" },
    });
    const read = ((await minted.json()) as { token: string }).token;
    expect(
      (await call("GET", "/api/user/replies", { token: read })).status,
    ).toBe(200);
    expect(
      (
        await call("POST", "/api/user/replies", {
          token: read,
          body: { title: "x", body: "y" },
        })
      ).status,
    ).toBe(403);
    expect((await call("GET", "/api/user/replies")).status).toBe(401);

    // At most MAX_SAVED_REPLIES, and all of them in one value.
    for (let i = 0; i < MAX_SAVED_REPLIES; i += 10)
      await Promise.all(
        Array.from({ length: 10 }, async (_, j) => {
          // Concurrent saves retry under the list's version.
          expect(
            (await save(user, `Reply ${i + j}`, "y".repeat(1500))).status,
          ).toBe(201);
        }),
      );
    expect(await list(user)).toHaveLength(MAX_SAVED_REPLIES);
    expect((await save(user, "One more", "z")).status).toBe(409);
  });

  it("refuses a list that would not fit one value", async () => {
    const user = await createUser();
    // Quotes take two bytes of JSON each: 20 such replies are over 64 KiB.
    let status = 201;
    for (let i = 0; i < MAX_SAVED_REPLIES && status === 201; i++)
      status = (
        await save(user, `Quote ${i}`, '"'.repeat(MAX_SAVED_REPLY_BODY))
      ).status;
    expect(status).toBe(409);
    expect((await list(user)).length).toBeLessThan(MAX_SAVED_REPLIES);
  });

  it("is managed from /settings/replies and offered beside comment boxes", async () => {
    const user = await createUser();
    const browser = await signIn(user);
    const created = await post(browser, "/settings/replies", {
      title: "LGTM",
      body: "Looks good to me.",
    });
    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe(
      "/settings/replies?done=saved",
    );
    const [reply] = await list(user);
    expect(reply).toMatchObject({ title: "LGTM", body: "Looks good to me." });

    const page = await call("GET", "/settings/replies", {
      headers: { cookie: browser.cookie },
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Saved replies");
    expect(html).toContain("Looks good to me.");

    // The issue page's comment box has the menu, with the reply in it.
    const name = await createRepo(user);
    const repo = `${user.login}/${name}`;
    const issue = await call("POST", `/api/repos/${repo}/issues`, {
      token: user.token,
      body: { title: "A bug" },
    });
    const { number } = (await issue.json()) as { number: number };
    const issuePage = await (
      await call("GET", `/${repo}/issues/${number}`, {
        headers: { cookie: browser.cookie },
      })
    ).text();
    expect(issuePage).toContain('data-insert-reply="comment"');
    expect(issuePage).toContain('data-reply="Looks good to me."');

    const updated = await post(browser, `/settings/replies/${reply!.id}`, {
      title: "LGTM",
      body: "Ship it.",
    });
    expect(updated.headers.get("location")).toBe(
      "/settings/replies?done=updated",
    );
    expect((await list(user))[0]!.body).toBe("Ship it.");
    const bad = await post(browser, `/settings/replies/${reply!.id}`, {
      title: "",
      body: "x",
    });
    expect(bad.headers.get("location")).toBe("/settings/replies?error=invalid");
    const deleted = await post(
      browser,
      `/settings/replies/${reply!.id}/delete`,
    );
    expect(deleted.headers.get("location")).toBe(
      "/settings/replies?done=deleted",
    );
    expect(await list(user)).toEqual([]);
  });
});
