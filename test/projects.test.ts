// Project boards: a repository's issues, pull requests and notes in
// columns, through the API and through the board's form posts.

import { describe, expect, it } from "vitest";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const FORM = "application/x-www-form-urlencoded";

interface Browser {
  readonly cookie: string;
  readonly csrf: string;
}

async function signIn(user: TestUser): Promise<Browser> {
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
  browser: Browser,
  path: string,
  fields: Record<string, string>,
): Promise<string | null> {
  const response = await call("POST", path, {
    headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
    rawBody: new URLSearchParams(fields).toString(),
  });
  await response.body?.cancel();
  return response.headers.get("location");
}

interface Card {
  id: string;
  kind: string;
  number?: number;
  note?: string;
  title?: string;
  state?: string;
  missing?: boolean;
}
interface Board {
  id: string;
  title: string;
  description: string;
  state: string;
  columns: { id: string; name: string; cards: Card[] }[];
}

// A private repository with an issue (#1) and a pull request (#2), a
// writer and a reader.
async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const repo = `${owner.login}/${name}`;
  const base = await simpleCommit("README.md", "hello\n", "first");
  const head = await simpleCommit(
    "README.md",
    "hello again\n",
    "second",
    base.commitOid,
  );
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [
          { ref: "refs/heads/main", oldOid: ZERO, newOid: base.commitOid },
          { ref: "refs/heads/feature", oldOid: ZERO, newOid: head.commitOid },
        ],
        [...base.objects, ...head.objects],
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  const api = (method: string, path: string, token: string, body?: unknown) =>
    call(method, `/api/repos/${repo}${path}`, {
      token,
      ...(body === undefined ? {} : { body }),
    });
  expect(
    (await api("POST", "/issues", owner.token, { title: "Fix the thing" }))
      .status,
  ).toBe(201);
  expect(
    (
      await api("POST", "/pulls", owner.token, {
        title: "A change",
        head: "feature",
        base: "main",
      })
    ).status,
  ).toBe(201);
  const writer = await createUser();
  const reader = await createUser();
  for (const [user, role] of [
    [writer, "write"],
    [reader, "read"],
  ] as const)
    await call("PUT", `/api/repos/${repo}/collaborators/${user.login}`, {
      token: owner.token,
      body: { role },
    });
  return { owner, writer, reader, repo, api };
}

describe("project boards", () => {
  it("lays out issues, pull requests and notes in columns", async () => {
    const { writer, reader, repo, api } = await fixture();
    const board = async (id: string, token = reader.token) =>
      (await (await api("GET", `/projects/${id}`, token)).json()) as Board;

    // Writers only, with a title.
    expect(
      (await api("POST", "/projects", reader.token, { title: "Plan" })).status,
    ).toBe(403);
    for (const bad of [
      { title: "" },
      { title: "two\nlines" },
      { title: "Plan", columns: "To do" },
      { title: "Plan", columns: Array.from({ length: 11 }, (_, i) => `c${i}`) },
      { title: "Plan", columns: [] },
    ])
      expect((await api("POST", "/projects", writer.token, bad)).status).toBe(
        422,
      );
    const made = await api("POST", "/projects", writer.token, {
      title: "Release plan",
      description: "What ships in v1",
    });
    expect(made.status).toBe(201);
    const plan = (await made.json()) as Board;
    expect(plan.columns.map((c) => c.name)).toEqual([
      "To do",
      "In progress",
      "Done",
    ]);
    const [todo, doing, done] = plan.columns as [
      Board["columns"][number],
      Board["columns"][number],
      Board["columns"][number],
    ];

    // Cards: an issue and a pull request by number, and a note.
    const add = (body: Record<string, unknown>, token = writer.token) =>
      api("POST", `/projects/${plan.id}/cards`, token, body);
    expect(
      (await add({ column: todo.id, issue: 1 }, reader.token)).status,
    ).toBe(403);
    expect((await add({ column: todo.id, issue: 1 })).status).toBe(201);
    expect((await add({ column: todo.id, pull: 2 })).status).toBe(201);
    expect(
      (await add({ column: todo.id, note: "Write the changelog" })).status,
    ).toBe(201);
    // Not twice, nothing that is not there, one thing a card.
    expect((await add({ column: doing.id, issue: 1 })).status).toBe(409);
    expect((await add({ column: todo.id, issue: 99 })).status).toBe(404);
    expect((await add({ column: todo.id, pull: 1 })).status).toBe(404);
    expect((await add({ column: todo.id, issue: 1, note: "x" })).status).toBe(
      422,
    );
    expect((await add({ column: "000000000000", note: "x" })).status).toBe(404);

    let shown = await board(plan.id);
    expect(
      shown.columns[0]!.cards.map((c) => [c.kind, c.title ?? c.note, c.state]),
    ).toEqual([
      ["issue", "Fix the thing", "open"],
      ["pull", "A change", "open"],
      ["note", "Write the changelog", undefined],
    ]);
    const [issueCard, pullCard, noteCard] = shown.columns[0]!.cards as [
      Card,
      Card,
      Card,
    ];

    // Moves: within a column and across, the end when no place is given.
    const move = (card: string, body: Record<string, unknown>) =>
      api("PATCH", `/projects/${plan.id}/cards/${card}`, writer.token, body);
    expect((await move(noteCard.id, { position: 0 })).status).toBe(200);
    expect((await move(issueCard.id, { column: doing.id })).status).toBe(200);
    expect(
      (await move(pullCard.id, { column: doing.id, position: 0 })).status,
    ).toBe(200);
    shown = await board(plan.id);
    expect(shown.columns.map((c) => c.cards.map((card) => card.id))).toEqual([
      [noteCard.id],
      [pullCard.id, issueCard.id],
      [],
    ]);
    // A note's text changes; an issue's card has none.
    expect(
      (await move(noteCard.id, { note: "Changelog, then tag" })).status,
    ).toBe(200);
    expect((await move(issueCard.id, { note: "x" })).status).toBe(422);
    // Tabs are text; other control characters are not.
    expect((await move(noteCard.id, { note: "step 1:\tbuild" })).status).toBe(
      200,
    );
    const refused = await move(noteCard.id, { note: "bell\u0007" });
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("control characters");
    expect(
      (await move(noteCard.id, { note: "Changelog, then tag" })).status,
    ).toBe(200);
    // Asked for the change alone, the answer skips what cards name.
    const minimal = await call(
      "PATCH",
      `/api/repos/${repo}/projects/${plan.id}/cards/${issueCard.id}`,
      {
        token: writer.token,
        body: { position: 0 },
        headers: { prefer: "return=minimal" },
      },
    );
    expect(
      ((await minimal.json()) as Board).columns
        .flatMap((c) => c.cards)
        .find((c) => c.id === issueCard.id),
    ).not.toHaveProperty("title");

    // The card follows its issue's state.
    await api("PATCH", "/issues/1", writer.token, { state: "closed" });
    shown = await board(plan.id);
    expect(
      shown.columns[1]!.cards.find((c) => c.id === issueCard.id),
    ).toMatchObject({
      kind: "issue",
      state: "closed",
    });

    // Columns: added, renamed, moved, deleted with their cards; one stays.
    const added = (await (
      await api("POST", `/projects/${plan.id}/columns`, writer.token, {
        name: "Review",
        position: 2,
      })
    ).json()) as Board;
    expect(added.columns.map((c) => c.name)).toEqual([
      "To do",
      "In progress",
      "Review",
      "Done",
    ]);
    const review = added.columns[2]!;
    expect(
      (
        await api(
          "PATCH",
          `/projects/${plan.id}/columns/${review.id}`,
          writer.token,
          { name: "In review", position: 0 },
        )
      ).status,
    ).toBe(200);
    expect((await board(plan.id)).columns.map((c) => c.name)).toEqual([
      "In review",
      "To do",
      "In progress",
      "Done",
    ]);
    expect(
      (
        await api(
          "DELETE",
          `/projects/${plan.id}/columns/${doing.id}`,
          writer.token,
        )
      ).status,
    ).toBe(200);
    shown = await board(plan.id);
    expect(shown.columns.map((c) => c.name)).toEqual([
      "In review",
      "To do",
      "Done",
    ]);
    expect(shown.columns.flatMap((c) => c.cards).map((c) => c.id)).toEqual([
      noteCard.id,
    ]);
    for (const column of [review.id, todo.id])
      await api(
        "DELETE",
        `/projects/${plan.id}/columns/${column}`,
        writer.token,
      );
    expect(
      (
        await api(
          "DELETE",
          `/projects/${plan.id}/columns/${done.id}`,
          writer.token,
        )
      ).status,
    ).toBe(422);

    // The list, open or closed, with counts.
    const listed = async (state: string) =>
      (
        (await (
          await api("GET", `/projects?state=${state}`, reader.token)
        ).json()) as {
          projects: { id: string; columns: number; cards: number }[];
        }
      ).projects;
    expect(await listed("open")).toMatchObject([
      { id: plan.id, columns: 1, cards: 0 },
    ]);
    await api("PATCH", `/projects/${plan.id}`, writer.token, {
      state: "closed",
      title: "v1 plan",
      description: "   ",
    });
    expect((await board(plan.id)).description).toBe("");
    expect(await listed("open")).toEqual([]);
    expect(await listed("closed")).toMatchObject([{ id: plan.id }]);
    expect((await board(plan.id)).title).toBe("v1 plan");

    // Deleted, it is gone; the issue stays.
    expect(
      (await api("DELETE", `/projects/${plan.id}`, reader.token)).status,
    ).toBe(403);
    expect(
      (await api("DELETE", `/projects/${plan.id}`, writer.token)).status,
    ).toBe(204);
    expect(
      (await api("GET", `/projects/${plan.id}`, reader.token)).status,
    ).toBe(404);
    expect((await api("GET", "/issues/1", reader.token)).status).toBe(200);
    expect((await api("GET", "/projects/nothex", reader.token)).status).toBe(
      404,
    );
  });

  it("is hidden with a private repository", async () => {
    const { writer, api } = await fixture();
    const plan = (await (
      await api("POST", "/projects", writer.token, { title: "Plan" })
    ).json()) as Board;
    const stranger = await createUser();
    expect((await api("GET", "/projects", stranger.token)).status).toBe(404);
    expect(
      (await api("GET", `/projects/${plan.id}`, stranger.token)).status,
    ).toBe(404);
  });

  it("is changed from the board's forms", async () => {
    const { writer, reader, repo, api } = await fixture();
    const browser = await signIn(writer);
    const base = `/${repo}/projects`;

    const created = await post(browser, base, {
      csrf: browser.csrf,
      title: "Triage",
      description: "",
    });
    expect(created).toMatch(
      new RegExp(`^${base}/[0-9a-f]{12}\\?done=created$`),
    );
    const id = created!.slice(base.length + 1, base.length + 13);
    const here = `${base}/${id}`;
    const board = async () =>
      (await (
        await api("GET", `/projects/${id}`, writer.token)
      ).json()) as Board;
    const [todo, doing] = (await board()).columns as [
      Board["columns"][number],
      Board["columns"][number],
    ];

    // Cards by number ("#1" too) and notes.
    expect(
      await post(browser, `${here}/cards`, {
        csrf: browser.csrf,
        column: todo.id,
        kind: "issue",
        number: "#1",
      }),
    ).toBe(here);
    expect(
      await post(browser, `${here}/cards`, {
        csrf: browser.csrf,
        column: todo.id,
        kind: "issue",
        number: "1",
      }),
    ).toBe(`${here}?error=on-board`);
    expect(
      await post(browser, `${here}/cards`, {
        csrf: browser.csrf,
        column: todo.id,
        kind: "pull",
        number: "7",
      }),
    ).toBe(`${here}?error=no-card-target`);
    expect(
      await post(browser, `${here}/cards`, {
        csrf: browser.csrf,
        column: todo.id,
        kind: "note",
        note: "Ask about\r\nthe deadline",
      }),
    ).toBe(here);
    let shown = await board();
    const [issueCard, noteCard] = shown.columns[0]!.cards as [Card, Card];
    expect(noteCard.note).toBe("Ask about\nthe deadline");

    // A move: what the arrows and a drop post.
    expect(
      await post(browser, `${here}/cards/move`, {
        csrf: browser.csrf,
        card: issueCard.id,
        column: doing.id,
        position: "0",
      }),
    ).toBe(here);
    expect(
      await post(browser, `${here}/cards/edit`, {
        csrf: browser.csrf,
        card: noteCard.id,
        note: "Deadline is Friday",
      }),
    ).toBe(here);
    shown = await board();
    expect(shown.columns[0]!.cards.map((c) => c.note)).toEqual([
      "Deadline is Friday",
    ]);
    expect(shown.columns[1]!.cards.map((c) => c.id)).toEqual([issueCard.id]);

    // The page shows it, with the forms, to a writer; a reader sees the
    // cards and none of the forms.
    const page = await (
      await call("GET", here, { headers: { cookie: browser.cookie } })
    ).text();
    expect(page).toContain("Fix the thing");
    expect(page).toContain("Deadline is Friday");
    expect(page).toContain(`action="${here}/cards/move"`);
    expect(page).toContain(`aria-label="Move issue #1 to To do"`);
    const readerPage = await (
      await call("GET", here, {
        headers: { cookie: (await signIn(reader)).cookie },
      })
    ).text();
    expect(readerPage).toContain("Fix the thing");
    expect(readerPage).not.toContain(`action="${here}/cards/move"`);
    const list = await (
      await call("GET", base, { headers: { cookie: browser.cookie } })
    ).text();
    expect(list).toContain("Triage");
    expect(list).toContain("2 cards");

    // Columns from the menu.
    expect(
      await post(browser, `${here}/columns`, {
        csrf: browser.csrf,
        name: "Blocked",
      }),
    ).toBe(here);
    expect(
      await post(browser, `${here}/columns/edit`, {
        csrf: browser.csrf,
        column: todo.id,
        name: "Inbox",
      }),
    ).toBe(here);
    expect((await board()).columns.map((c) => c.name)).toEqual([
      "Inbox",
      "In progress",
      "Done",
      "Blocked",
    ]);
    expect(
      await post(browser, `${here}/cards/delete`, {
        csrf: browser.csrf,
        card: issueCard.id,
      }),
    ).toBe(here);
    // Gone already is what was asked.
    expect(
      await post(browser, `${here}/cards/delete`, {
        csrf: browser.csrf,
        card: issueCard.id,
      }),
    ).toBe(here);

    // Close, reopen, delete.
    expect(
      await post(browser, `${here}/state`, {
        csrf: browser.csrf,
        state: "closed",
      }),
    ).toBe(`${here}?done=closed`);
    expect(
      await post(browser, `${here}/edit`, {
        csrf: browser.csrf,
        shownTitle: "Triage",
        shownDescription: "",
        title: "Weekly triage",
        description: "",
      }),
    ).toBe(`${here}?done=saved`);
    expect((await board()).title).toBe("Weekly triage");
    expect(await post(browser, `${here}/delete`, { csrf: browser.csrf })).toBe(
      `${base}?done=deleted`,
    );
    expect(
      await post(browser, `${here}/cards`, {
        csrf: browser.csrf,
        column: todo.id,
        kind: "note",
        note: "late",
      }),
    ).toBe(`${here}?error=missing`);
    // A reader's form is refused.
    const readerBrowser = await signIn(reader);
    expect(
      await post(readerBrowser, base, {
        csrf: readerBrowser.csrf,
        title: "Mine",
        description: "",
      }),
    ).toBe(`${base}?error=forbidden`);
  });
});
