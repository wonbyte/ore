// Timelines: what happened to an issue or pull request besides its
// comments, recorded from the event queue and listed oldest first.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { ago, describeTimeline, plural } from "../src/ui/views";
import { timelineEntry } from "../src/events/timeline";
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

  it("are kept in time order and within a record's size", async () => {
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const ref = { owner: unique("t"), name: "r", generation: unique("g") };
    const entry = (at: string, title = "") => ({
      action: "edited",
      by: "a",
      at,
      title: { from: title, to: title },
    });
    await catalog.appendTimeline(ref, "issue", 1, [
      entry("2026-01-02T00:00:00Z"),
    ]);
    // Delivered late: sorted into place.
    await catalog.appendTimeline(ref, "issue", 1, [
      entry("2026-01-01T00:00:00Z"),
    ]);
    expect(
      (await catalog.getTimeline(ref, "issue", 1)).map((each) => each.at),
    ).toEqual(["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"]);
    // Long entries: the oldest go so the rest fit in 64 KiB.
    const long = "x".repeat(4000);
    const many = Array.from({ length: 30 }, (_, i) =>
      entry(`2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`, long),
    );
    await catalog.appendTimeline(ref, "issue", 1, many);
    const kept = await catalog.getTimeline(ref, "issue", 1);
    expect(kept.length).toBeLessThan(30);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.at(-1)?.at).toBe("2026-02-30T00:00:00Z");
  });

  it("describe entries from before their fields existed neutrally", () => {
    const at = "2026-01-01T00:00:00Z";
    expect(describeTimeline({ action: "labeled", by: "a", at })).toBe(
      "changed the labels",
    );
    expect(
      describeTimeline({ action: "labeled", by: "a", at, labels: [] }),
    ).toBe("removed every label");
    expect(describeTimeline({ action: "milestoned", by: "a", at })).toBe(
      "changed the milestone",
    );
    expect(
      describeTimeline({ action: "milestoned", by: "a", at, milestone: null }),
    ).toBe("removed the milestone");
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
    // A rename with a new close reason is one entry, not two.
    expect(
      (await patch({ title: "Newer", state: "closed", reason: "not_planned" }))
        .status,
    ).toBe(200);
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
      7,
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
      expect.objectContaining({
        action: "edited",
        title: { from: "New", to: "Newer" },
      }),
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

describe("relative times", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  it("says how long ago, and reads a clock behind the server's as now", () => {
    expect(ago("2026-12-05T11:59:30Z", now)).toBe("just now");
    expect(ago("2026-12-05T12:05:00Z", now)).toBe("just now");
    expect(ago("2026-12-05T11:59:00Z", now)).toBe("1 minute ago");
    expect(ago("2026-12-05T09:00:00Z", now)).toBe("3 hours ago");
    expect(ago("2026-12-04T11:00:00Z", now)).toBe("yesterday");
    // 47 hours back is two calendar days back.
    expect(ago("2026-12-03T13:00:00Z", now)).toBe("2 days ago");
    expect(ago("2026-11-30T12:00:00Z", now)).toBe("5 days ago");
    expect(ago("2026-01-02T12:00:00Z", now)).toBe("on Jan 2, 2026");
    expect(plural(1, "commit")).toBe("1 commit");
    expect(plural(2, "reply", "replies")).toBe("2 replies");
  });
});
