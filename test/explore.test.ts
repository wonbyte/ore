// Explore: recently active public repositories and topics.

import { describe, expect, it } from "vitest";
import { call, createRepo, createUser, unique } from "./helpers/api";

interface Explored {
  topic: string | null;
  repos: { owner: string; name: string; topics: string[] }[];
  next: number | null;
}

async function explore(search = ""): Promise<Explored> {
  const response = await call("GET", `/api/explore${search}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Explored;
}

const names = (found: Explored) =>
  found.repos.map((repo) => `${repo.owner}/${repo.name}`);

describe("explore", () => {
  it("lists public repositories and their topics", async () => {
    const owner = await createUser();
    const topic = unique("t")
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "");
    const open = await createRepo(owner, undefined, { visibility: "public" });
    const hidden = await createRepo(owner);
    const recent = names(await explore());
    expect(recent).toContain(`${owner.login}/${open}`);
    expect(recent).not.toContain(`${owner.login}/${hidden}`);

    // Topics: set by admins, normalised, listed under each.
    const set = await call("PATCH", `/api/repos/${owner.login}/${open}`, {
      token: owner.token,
      body: { topics: [topic.toUpperCase(), "go", topic] },
    });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { topics: string[] }).topics).toEqual([
      topic,
      "go",
    ]);
    const byTopic = await explore(`?topic=${topic}`);
    expect(names(byTopic)).toEqual([`${owner.login}/${open}`]);
    expect(byTopic.repos[0]!.topics).toEqual([topic, "go"]);
    // A private repository's topics are not listed.
    await call("PATCH", `/api/repos/${owner.login}/${hidden}`, {
      token: owner.token,
      body: { topics: [topic] },
    });
    expect(names(await explore(`?topic=${topic}`))).toEqual([
      `${owner.login}/${open}`,
    ]);

    // Bad topics.
    for (const topics of [
      ["no spaces"],
      Array(11)
        .fill("x")
        .map((x, i) => `${x}${i}`),
      "go",
    ])
      expect(
        (
          await call("PATCH", `/api/repos/${owner.login}/${open}`, {
            token: owner.token,
            body: { topics },
          })
        ).status,
      ).toBe(422);
    expect(
      (await call("GET", "/api/explore?topic=Not%20A%20Topic")).status,
    ).toBe(422);
    expect((await call("GET", "/api/explore?page=0")).status).toBe(422);

    // Removing the topic, or the repository going private, takes it off.
    await call("PATCH", `/api/repos/${owner.login}/${open}`, {
      token: owner.token,
      body: { topics: ["go"] },
    });
    expect(names(await explore(`?topic=${topic}`))).toEqual([]);
    await call("PATCH", `/api/repos/${owner.login}/${open}`, {
      token: owner.token,
      body: { topics: [topic], visibility: "private" },
    });
    expect(names(await explore(`?topic=${topic}`))).toEqual([]);
    expect(names(await explore())).not.toContain(`${owner.login}/${open}`);
    // Public again: back in both.
    await call("PATCH", `/api/repos/${owner.login}/${open}`, {
      token: owner.token,
      body: { visibility: "public" },
    });
    expect(names(await explore(`?topic=${topic}`))).toEqual([
      `${owner.login}/${open}`,
    ]);
    expect(names(await explore())).toContain(`${owner.login}/${open}`);

    // A deleted repository is gone from the list.
    expect(
      (
        await call("DELETE", `/api/repos/${owner.login}/${open}`, {
          token: owner.token,
        })
      ).status,
    ).toBeLessThan(300);
    expect(names(await explore(`?topic=${topic}`))).toEqual([]);
  });
});
