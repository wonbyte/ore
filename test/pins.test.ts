// Pinned issues: writers pin up to three issues above the issues list,
// in the order pinned; readers and pull request numbers are refused, and
// pinning shows on the issue's timeline. Through the API and the form.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  BASE,
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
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
): Promise<string> {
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

async function signIn(user: TestUser) {
  const signedIn = await call("POST", "/login", {
    headers: { "content-type": FORM, origin: BASE },
    rawBody: new URLSearchParams({ token: user.token }).toString(),
  });
  const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0]!;
  const { csrf } = (await (
    await call("GET", "/api/session", { headers: { cookie } })
  ).json()) as { csrf: string };
  return { cookie, csrf };
}

describe("pinned issues", () => {
  it("pins up to three issues, for writers only", async () => {
    const [owner, reader] = await Promise.all([createUser(), createUser()]);
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    const numbers: number[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await call("POST", `${api}/issues`, {
        token: owner.token,
        body: { title: `issue ${i}` },
      });
      expect(response.status).toBe(201);
      numbers.push(((await response.json()) as { number: number }).number);
    }
    const [a, b, c, d] = numbers as [number, number, number, number];
    const before = (await (
      await call("GET", api, { token: owner.token })
    ).json()) as { updatedAt: string; pinnedIssues: number[] };
    expect(before.pinnedIssues).toEqual([]);

    // A reader may not pin.
    expect(
      (await call("PUT", `${api}/issues/${a}/pin`, { token: reader.token }))
        .status,
    ).toBe(403);
    // Pinning twice is one pin; the order is the order pinned.
    for (const n of [c, a, a, b]) {
      const response = await call("PUT", `${api}/issues/${n}/pin`, {
        token: owner.token,
      });
      expect(response.status).toBe(200);
    }
    const fourth = await call("PUT", `${api}/issues/${d}/pin`, {
      token: owner.token,
    });
    expect(fourth.status).toBe(422);
    const after = (await (
      await call("GET", api, { token: reader.token })
    ).json()) as { updatedAt: string; pinnedIssues: number[] };
    expect(after.pinnedIssues).toEqual([c, a, b]);
    // Pins are not a change to the repository itself.
    expect(after.updatedAt).toBe(before.updatedAt);
    const listed = (await (
      await call("GET", `${api}/pinned-issues`, { token: reader.token })
    ).json()) as { issues: { number: number; title: string }[] };
    expect(listed.issues.map((issue) => issue.number)).toEqual([c, a, b]);
    expect(listed.issues[0]?.title).toBe("issue 2");

    // Unpinning frees a place; unpinning again changes nothing.
    for (let i = 0; i < 2; i++)
      expect(
        (
          await call("DELETE", `${api}/issues/${a}/pin`, {
            token: owner.token,
          })
        ).status,
      ).toBe(200);
    const pinned = await call("PUT", `${api}/issues/${d}/pin`, {
      token: owner.token,
    });
    expect(
      ((await pinned.json()) as { pinnedIssues: number[] }).pinnedIssues,
    ).toEqual([c, b, d]);
    // No such issue.
    expect(
      (await call("PUT", `${api}/issues/9999/pin`, { token: owner.token }))
        .status,
    ).toBe(404);

    // The timeline says who pinned and unpinned it.
    const events = await waitFor(async () => {
      await runDurableObjectAlarm(
        env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
      );
      const response = await call("GET", `${api}/issues/${a}/timeline`, {
        token: owner.token,
      });
      const { events } = (await response.json()) as {
        events: { action: string; by: string }[];
      };
      return events.length >= 2 ? events : undefined;
    });
    expect(events.map((each) => each.action)).toEqual(["pinned", "unpinned"]);
    expect(events[0]?.by).toBe(owner.login);
  });

  it("refuses pull requests and answers the web form", async () => {
    const owner = await createUser();
    const name = await createRepo(owner, undefined, { visibility: "public" });
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = await call("POST", `${api}/pulls`, {
      token: owner.token,
      body: { title: "a pull", head: "topic", base: "main" },
    });
    expect(pull.status).toBe(201);
    const pullNumber = ((await pull.json()) as { number: number }).number;
    expect(
      (
        await call("PUT", `${api}/issues/${pullNumber}/pin`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);

    const numbers: number[] = [];
    for (let i = 0; i < 4; i++)
      numbers.push(
        (
          (await (
            await call("POST", `${api}/issues`, {
              token: owner.token,
              body: { title: `form ${i}` },
            })
          ).json()) as { number: number }
        ).number,
      );
    const { cookie, csrf } = await signIn(owner);
    const form = (n: number, pinned: string) =>
      call("POST", `/${repo}/issues/${n}/pin`, {
        headers: { cookie, "content-type": FORM, origin: BASE },
        rawBody: new URLSearchParams({ csrf, pinned }).toString(),
      });
    for (const n of numbers.slice(0, 3)) {
      const done = await form(n, "1");
      expect(done.status).toBe(303);
      expect(done.headers.get("location")).toBe(`/${repo}/issues/${n}`);
    }
    const full = await form(numbers[3]!, "1");
    expect(full.headers.get("location")).toContain("error=too-many-pins");
    const unpin = await form(numbers[0]!, "0");
    expect(unpin.headers.get("location")).toBe(`/${repo}/issues/${numbers[0]}`);
    const shown = (await (await call("GET", api)).json()) as {
      pinnedIssues: number[];
    };
    expect(shown.pinnedIssues).toEqual(numbers.slice(1, 3));
  });
});
