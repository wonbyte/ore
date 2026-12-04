// Timelines: what happened to an issue or pull request besides its
// comments, recorded from the event queue and listed oldest first.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import { timelineEntry } from "../src/events/timeline";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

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

interface Entry {
  action: string;
  by: string;
  labels?: string[];
  assignees?: string[];
  milestone?: string | null;
  title?: { from: string; to: string };
}

// The timeline once the queue has delivered `count` entries.
async function timelineOf(
  owner: string,
  name: string,
  path: string,
  token: string,
  count: number,
): Promise<Entry[]> {
  return waitFor(async () => {
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner, name)),
    );
    const response = await call("GET", path, { token });
    expect(response.status).toBe(200);
    const { events } = (await response.json()) as { events: Entry[] };
    return events.length >= count ? events : undefined;
  });
}

describe("timelines", () => {
  it("leave out edits that keep the title", () => {
    const base = {
      type: "issue" as const,
      owner: "o",
      repo: "r",
      generation: "g",
      number: 1,
      by: "a",
      at: "2026-01-01T00:00:00Z",
      requestId: "x",
    };
    expect(timelineEntry({ ...base, action: "edited" })).toBeNull();
    expect(timelineEntry({ ...base, action: "commented" })).toBeNull();
    expect(
      timelineEntry({
        ...base,
        action: "edited",
        title: { from: "A", to: "B" },
      }),
    ).toEqual({
      action: "edited",
      by: "a",
      at: base.at,
      title: { from: "A", to: "B" },
    });
  });

  it("record issue and pull request changes in order", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const repo = `${owner.login}/${name}`;
    const api = `/api/repos/${repo}`;
    expect(
      (
        await call("POST", `${api}/labels`, {
          token: owner.token,
          body: { name: "bug", color: "d73a4a" },
        })
      ).status,
    ).toBe(201);
    const issue = (await (
      await call("POST", `${api}/issues`, {
        token: owner.token,
        body: { title: "Old", body: "" },
      })
    ).json()) as { number: number };
    const patch = (body: Record<string, unknown>) =>
      call("PATCH", `${api}/issues/${issue.number}`, {
        token: owner.token,
        body,
      });
    expect((await patch({ title: "New" })).status).toBe(200);
    // Only the text: no entry.
    expect((await patch({ body: "more" })).status).toBe(200);
    expect((await patch({ labels: ["bug"] })).status).toBe(200);
    expect((await patch({ assignees: [owner.login] })).status).toBe(200);
    expect((await patch({ state: "closed" })).status).toBe(200);
    expect((await patch({ state: "open" })).status).toBe(200);
    expect(
      (
        await call("PUT", `${api}/issues/${issue.number}/lock`, {
          token: owner.token,
        })
      ).status,
    ).toBe(200);
    const issueTimeline = await timelineOf(
      owner.login,
      name,
      `${api}/issues/${issue.number}/timeline`,
      owner.token,
      6,
    );
    expect(issueTimeline).toEqual([
      expect.objectContaining({
        action: "edited",
        by: owner.login,
        title: { from: "Old", to: "New" },
      }),
      expect.objectContaining({ action: "labeled", labels: ["bug"] }),
      expect.objectContaining({
        action: "assigned",
        assignees: [owner.login],
      }),
      expect.objectContaining({ action: "closed" }),
      expect.objectContaining({ action: "reopened" }),
      expect.objectContaining({ action: "locked" }),
    ]);

    const main = await push(owner, repo, "refs/heads/main");
    await push(owner, repo, "refs/heads/topic", main);
    const pull = (await (
      await call("POST", `${api}/pulls`, {
        token: owner.token,
        body: { title: "P", head: "topic" },
      })
    ).json()) as { number: number };
    const pullPatch = (body: Record<string, unknown>) =>
      call("PATCH", `${api}/pulls/${pull.number}`, {
        token: owner.token,
        body,
      });
    expect((await pullPatch({ draft: true })).status).toBe(200);
    expect((await pullPatch({ draft: false })).status).toBe(200);
    expect((await pullPatch({ title: "Q" })).status).toBe(200);
    expect((await pullPatch({ state: "closed" })).status).toBe(200);
    const pullTimeline = await timelineOf(
      owner.login,
      name,
      `${api}/pulls/${pull.number}/timeline`,
      owner.token,
      4,
    );
    expect(pullTimeline.map((entry) => entry.action)).toEqual([
      "converted_to_draft",
      "ready_for_review",
      "edited",
      "closed",
    ]);
    // A pull request's number is not an issue's.
    expect(
      (
        await call("GET", `${api}/issues/${pull.number}/timeline`, {
          token: owner.token,
        })
      ).status,
    ).toBe(404);
  });
});
