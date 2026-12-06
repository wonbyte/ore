// A repository's discussions: categories, comments and replies, answers,
// upvotes, closing and locking, and who may do what.

import { describe, expect, it } from "vitest";
import {
  ANSWER_DELETE,
  DISCUSSION_REPLIES_SHOWN,
  DISCUSSION_THREADS_PAGE,
  commentPlace,
} from "../src/api/discussions";
import {
  MAX_DISCUSSION_COMMENT_BYTES,
  MAX_DISCUSSION_REPLIES,
} from "../src/catalog/limits";
import {
  BASE,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const FORM = "application/x-www-form-urlencoded";

interface Discussion {
  number: number;
  title: string;
  body: string;
  category: string;
  author: string;
  comments: number;
  upvotes: number;
  upvoted?: boolean;
  answer?: { id: string; by: string };
  closed?: { by: string };
  locked?: { by: string };
  editedAt?: string;
}

interface Comment {
  id: string;
  author: string;
  body: string;
  replyTo?: string;
  deleted?: { by: string };
  replies?: Comment[];
  replyCount?: number;
  at?: { after: string | null; thread?: string };
}

async function fixture(visibility: "public" | "private" = "public") {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility });
  return { owner, repo: `${owner.login}/${name}` };
}

function api(repo: string) {
  const base = `/api/repos/${repo}/discussions`;
  const auth = (user: TestUser | null) =>
    user === null ? {} : { token: user.token };
  return {
    list: (user: TestUser | null, query = "") =>
      call("GET", `${base}${query}`, auth(user)),
    get: (user: TestUser | null, n: number) =>
      call("GET", `${base}/${n}`, auth(user)),
    create: (user: TestUser, body: Record<string, unknown>) =>
      call("POST", base, { token: user.token, body }),
    update: (user: TestUser, n: number, body: Record<string, unknown>) =>
      call("PATCH", `${base}/${n}`, { token: user.token, body }),
    comments: (user: TestUser | null, n: number, query = "") =>
      call("GET", `${base}/${n}/comments${query}`, auth(user)),
    comment: (user: TestUser, n: number, body: Record<string, unknown>) =>
      call("POST", `${base}/${n}/comments`, { token: user.token, body }),
    edit: (user: TestUser, n: number, id: string, body: string) =>
      call("PATCH", `${base}/${n}/comments/${id}`, {
        token: user.token,
        body: { body },
      }),
    remove: (user: TestUser, n: number, id: string) =>
      call("DELETE", `${base}/${n}/comments/${id}`, { token: user.token }),
    answer: (user: TestUser, n: number, comment: string | null) =>
      comment === null
        ? call("DELETE", `${base}/${n}/answer`, { token: user.token })
        : call("PUT", `${base}/${n}/answer`, {
            token: user.token,
            body: { comment },
          }),
    upvote: (user: TestUser, n: number, on: boolean) =>
      call(on ? "PUT" : "DELETE", `${base}/${n}/upvote`, {
        token: user.token,
      }),
  };
}

async function body<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe("discussions API", () => {
  it("starts, lists and filters discussions", async () => {
    const { owner, repo } = await fixture();
    const reader = await createUser();
    const d = api(repo);
    expect(await body(await d.list(null))).toEqual({
      discussions: [],
      next: null,
    });

    const made = await d.create(reader, {
      title: "  How do I deploy? ",
      body: "Steps?\r\nPlease.",
      category: "q-a",
    });
    expect(made.status).toBe(201);
    expect(await body(made)).toMatchObject({
      number: 1,
      title: "How do I deploy?",
      body: "Steps?\nPlease.",
      category: "q-a",
      author: reader.login,
      comments: 0,
      upvotes: 0,
    });
    await d.create(owner, { title: "Idea: dark mode", category: "ideas" });
    // Only writers post announcements.
    expect(
      (await d.create(reader, { title: "Hi", category: "announcements" }))
        .status,
    ).toBe(403);
    expect(
      (await d.create(owner, { title: "v1 is out", category: "announcements" }))
        .status,
    ).toBe(201);
    expect(
      (await d.create(owner, { title: "x", category: "nope" })).status,
    ).toBe(422);
    expect(
      (await d.create(owner, { title: "a\nb", category: "ideas" })).status,
    ).toBe(422);

    const all = await body<{ discussions: Discussion[] }>(await d.list(null));
    expect(all.discussions.map((x) => x.number)).toEqual([3, 2, 1]);
    // Lists leave the text out.
    expect(all.discussions[0]).not.toHaveProperty("body");
    const ideas = await body<{ discussions: Discussion[] }>(
      await d.list(null, "?category=ideas"),
    );
    expect(ideas.discussions.map((x) => x.title)).toEqual(["Idea: dark mode"]);
    const unanswered = await body<{ discussions: Discussion[] }>(
      await d.list(null, "?answered=false"),
    );
    expect(unanswered.discussions.map((x) => x.number)).toEqual([1]);
    expect((await d.list(null, "?category=bad")).status).toBe(422);
    expect((await d.get(null, 9)).status).toBe(404);
  });

  it("threads replies under top-level comments, a page at a time", async () => {
    const { owner, repo } = await fixture();
    const d = api(repo);
    await d.create(owner, { title: "Chat", category: "general" });
    const first = await body<Comment>(
      await d.comment(owner, 1, { body: "First" }),
    );
    const second = await body<Comment>(
      await d.comment(owner, 1, { body: "Second" }),
    );
    const reply = await d.comment(owner, 1, {
      body: "Reply to first",
      replyTo: first.id,
    });
    expect(reply.status).toBe(201);
    const replyId = (await body<Comment>(reply)).id;
    // Replies are one level deep, to comments of this discussion.
    expect(
      (await d.comment(owner, 1, { body: "deeper", replyTo: replyId })).status,
    ).toBe(422);
    expect(
      (
        await d.comment(owner, 1, {
          body: "nowhere",
          replyTo: "000000000deadbeef",
        })
      ).status,
    ).toBe(422);
    expect((await d.comment(owner, 1, { body: "  " })).status).toBe(422);
    expect(
      (
        await d.comment(owner, 1, {
          body: "x".repeat(MAX_DISCUSSION_COMMENT_BYTES + 1),
        })
      ).status,
    ).toBe(422);

    const page = await body<{ comments: Comment[]; next: string | null }>(
      await d.comments(null, 1),
    );
    expect(page.next).toBeNull();
    expect(
      page.comments.map((c) => [c.body, c.replies?.map((r) => r.body)]),
    ).toEqual([
      ["First", ["Reply to first"]],
      ["Second", []],
    ]);
    expect((await body<Discussion>(await d.get(null, 1))).comments).toBe(3);
    expect(second.id > first.id).toBe(true);

    // Pages hold DISCUSSION_THREADS_PAGE top-level comments.
    for (let i = 0; i < DISCUSSION_THREADS_PAGE; i++)
      await d.comment(owner, 1, { body: `more ${i}` });
    const one = await body<{ comments: Comment[]; next: string | null }>(
      await d.comments(null, 1),
    );
    expect(one.comments).toHaveLength(DISCUSSION_THREADS_PAGE);
    expect(one.next).toBe(one.comments.at(-1)?.id);
    const two = await body<{ comments: Comment[]; next: string | null }>(
      await d.comments(null, 1, `?after=${one.next}`),
    );
    expect(two.comments.map((c) => c.body)).toEqual([
      `more ${DISCUSSION_THREADS_PAGE - 2}`,
      `more ${DISCUSSION_THREADS_PAGE - 1}`,
    ]);
    expect(two.next).toBeNull();
    expect((await d.comments(null, 1, "?after=nope")).status).toBe(422);
  });

  it("shows a few replies per thread and finds any comment's page", async () => {
    const { owner, repo } = await fixture();
    const d = api(repo);
    await d.create(owner, { title: "Why?", category: "q-a" });
    const first = await body<Comment>(
      await d.comment(owner, 1, { body: "First" }),
    );
    const replies: Comment[] = [];
    for (let i = 0; i <= DISCUSSION_REPLIES_SHOWN; i++)
      replies.push(
        await body<Comment>(
          await d.comment(owner, 1, { body: `r${i}`, replyTo: first.id }),
        ),
      );
    // A reply past the shown few lives on the thread's own page.
    expect(replies[0]?.at).toEqual({ after: null });
    expect(replies.at(-1)?.at).toEqual({ after: null, thread: first.id });
    const page = await body<{ comments: Comment[] }>(await d.comments(null, 1));
    expect(page.comments[0]?.replyCount).toBe(DISCUSSION_REPLIES_SHOWN + 1);
    expect(page.comments[0]?.replies).toHaveLength(DISCUSSION_REPLIES_SHOWN);
    const thread = await body<{ comments: Comment[]; next: string | null }>(
      await d.comments(null, 1, `?thread=${first.id}`),
    );
    expect(thread.comments.map((c) => c.id)).toEqual([first.id]);
    expect(thread.comments[0]?.replies).toHaveLength(
      DISCUSSION_REPLIES_SHOWN + 1,
    );
    expect(thread.next).toBeNull();
    expect((await d.comments(null, 1, "?thread=nope")).status).toBe(404);

    // The answer on the second page says where it is.
    let last: Comment = first;
    for (let i = 0; i < DISCUSSION_THREADS_PAGE; i++)
      last = await body<Comment>(
        await d.comment(owner, 1, { body: `more ${i}` }),
      );
    const one = await body<{ next: string | null }>(await d.comments(null, 1));
    expect(last.at).toEqual({ after: one.next });
    await d.answer(owner, 1, last.id);
    expect(
      (await body<{ answerAt?: unknown }>(await d.get(null, 1))).answerAt,
    ).toEqual({ after: one.next });
  });

  it("finds a comment's page from the index alone", () => {
    const index = [
      { id: "a" },
      { id: "a1", replyTo: "a" },
      ...Array.from({ length: DISCUSSION_THREADS_PAGE }, (_, i) => ({
        id: `t${String(i).padStart(2, "0")}`,
      })),
    ];
    expect(commentPlace(index, "a")).toEqual({ after: null });
    expect(commentPlace(index, "a1")).toEqual({ after: null });
    const tail = `t${String(DISCUSSION_THREADS_PAGE - 1).padStart(2, "0")}`;
    expect(commentPlace(index, tail)).toEqual({
      after: `t${String(DISCUSSION_THREADS_PAGE - 2).padStart(2, "0")}`,
    });
    // An unknown id falls back to the first page.
    expect(commentPlace(index, "zz")).toEqual({ after: null });
  });

  it("caps a thread's replies", async () => {
    const { owner, repo } = await fixture();
    const d = api(repo);
    await d.create(owner, { title: "Chat", category: "general" });
    const top = await body<Comment>(await d.comment(owner, 1, { body: "Top" }));
    for (let i = 0; i < MAX_DISCUSSION_REPLIES; i++)
      expect(
        (await d.comment(owner, 1, { body: `${i}`, replyTo: top.id })).status,
      ).toBe(201);
    const over = await d.comment(owner, 1, {
      body: "one more",
      replyTo: top.id,
    });
    expect(over.status).toBe(422);
    expect(await over.text()).toContain("add a new comment");
  }, 60_000);

  it("refuses an opening post whose stored form is too large", async () => {
    const { owner, repo } = await fixture();
    const d = api(repo);
    // Control characters stay under the byte limit but grow sixfold in JSON.
    const text = "\u0001".repeat(Math.floor((32 * 1024) / 3));
    const response = await d.create(owner, {
      title: "Big",
      body: text,
      category: "general",
    });
    expect(response.status).toBe(422);
  });

  it("marks one answer, by the asker or a writer", async () => {
    const { owner, repo } = await fixture();
    const [asker, helper] = await Promise.all([createUser(), createUser()]);
    const d = api(repo);
    await d.create(asker, { title: "Why?", category: "q-a" });
    await d.create(asker, { title: "Chat", category: "general" });
    const good = await body<Comment>(
      await d.comment(helper, 1, { body: "Because." }),
    );
    const reply = await body<Comment>(
      await d.comment(helper, 1, { body: "+1", replyTo: good.id }),
    );
    // Not the helper's to choose; not a reply; not outside Q&A.
    expect((await d.answer(helper, 1, good.id)).status).toBe(403);
    expect((await d.answer(asker, 1, reply.id)).status).toBe(422);
    const chat = await body<Comment>(
      await d.comment(helper, 2, { body: "hi" }),
    );
    expect((await d.answer(asker, 2, chat.id)).status).toBe(422);

    const marked = await d.answer(asker, 1, good.id);
    expect(marked.status).toBe(200);
    expect(await body(marked)).toMatchObject({
      answer: { id: good.id, by: asker.login },
    });
    expect(
      (
        await body<{ discussions: Discussion[] }>(
          await d.list(null, "?answered=true"),
        )
      ).discussions.map((x) => x.number),
    ).toEqual([1]);
    // The answer cannot be deleted while it is the answer.
    const refused = await d.remove(helper, 1, good.id);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(ANSWER_DELETE);
    // A writer may unmark it; then it deletes, keeping its reply.
    expect((await d.answer(owner, 1, null)).status).toBe(200);
    expect((await d.remove(helper, 1, good.id)).status).toBe(204);
    const { comments } = await body<{ comments: Comment[] }>(
      await d.comments(null, 1),
    );
    expect(comments[0]).toMatchObject({
      body: "",
      deleted: { by: helper.login },
    });
    expect(comments[0]?.replies?.map((r) => r.body)).toEqual(["+1"]);
    // A deleted comment can be neither the answer nor replied to.
    expect((await d.answer(asker, 1, good.id)).status).toBe(422);
    expect(
      (await d.comment(helper, 1, { body: "x", replyTo: good.id })).status,
    ).toBe(422);
    // Leaving Q&A drops an answer.
    const other = await body<Comment>(
      await d.comment(helper, 1, { body: "Also" }),
    );
    await d.answer(asker, 1, other.id);
    const moved = await body<Discussion>(
      await d.update(asker, 1, { category: "general" }),
    );
    expect(moved.answer).toBeUndefined();
  });

  it("counts one upvote per person", async () => {
    const { owner, repo } = await fixture();
    const fan = await createUser();
    const d = api(repo);
    await d.create(owner, { title: "Idea", category: "ideas" });
    expect(await body(await d.upvote(fan, 1, true))).toEqual({
      upvotes: 1,
      upvoted: true,
    });
    await d.upvote(fan, 1, true);
    await d.upvote(owner, 1, true);
    expect(await body(await d.get(fan, 1))).toMatchObject({
      upvotes: 2,
      upvoted: true,
    });
    await d.upvote(fan, 1, false);
    expect(await body(await d.get(fan, 1))).toMatchObject({
      upvotes: 1,
      upvoted: false,
    });
    expect((await body<Discussion>(await d.get(null, 1))).upvoted).toBe(false);
  });

  it("edits, closes and locks with the right people", async () => {
    const { owner, repo } = await fixture();
    const [author, other] = await Promise.all([createUser(), createUser()]);
    const d = api(repo);
    await d.create(author, { title: "Plan", body: "v1", category: "ideas" });
    const note = await body<Comment>(
      await d.comment(author, 1, { body: "mine" }),
    );

    expect((await d.update(other, 1, { title: "Hijack" })).status).toBe(403);
    const edited = await body<Discussion>(
      await d.update(author, 1, { title: "Plan B", body: "v2" }),
    );
    expect(edited).toMatchObject({ title: "Plan B", body: "v2" });
    expect(edited.editedAt).toBeDefined();
    // Only writers move a discussion to announcements.
    expect(
      (await d.update(author, 1, { category: "announcements" })).status,
    ).toBe(403);
    expect((await d.edit(other, 1, note.id, "theirs")).status).toBe(403);
    expect(
      (await body<Comment>(await d.edit(author, 1, note.id, "mine, edited")))
        .body,
    ).toBe("mine, edited");

    expect((await d.update(other, 1, { state: "closed" })).status).toBe(403);
    const closed = await body<Discussion>(
      await d.update(author, 1, { state: "closed" }),
    );
    expect(closed.closed).toMatchObject({ by: author.login });
    expect(
      (
        await body<{ discussions: Discussion[] }>(
          await d.list(null, "?state=open"),
        )
      ).discussions,
    ).toEqual([]);
    expect(
      (await body<Discussion>(await d.update(author, 1, { state: "open" })))
        .closed,
    ).toBeUndefined();

    // Only writers lock; then only writers take part.
    expect((await d.update(author, 1, { locked: true })).status).toBe(403);
    await d.upvote(author, 1, true);
    expect((await d.update(owner, 1, { locked: true })).status).toBe(200);
    expect((await d.comment(other, 1, { body: "hi" })).status).toBe(403);
    expect((await d.upvote(other, 1, true)).status).toBe(403);
    // An upvote given before the lock can still be taken back.
    expect((await d.upvote(author, 1, false)).status).toBe(200);
    expect((await d.update(author, 1, { title: "Again" })).status).toBe(403);
    expect((await d.comment(owner, 1, { body: "mod note" })).status).toBe(201);
    expect((await d.update(owner, 1, { locked: false })).status).toBe(200);
    expect((await d.comment(other, 1, { body: "hi" })).status).toBe(201);
  });

  it("hides a private repository's discussions and needs a token that writes", async () => {
    const { owner, repo } = await fixture("private");
    const stranger = await createUser();
    const d = api(repo);
    expect((await d.list(stranger)).status).toBe(404);
    expect((await d.list(null)).status).toBe(401);
    expect(
      (await d.create(stranger, { title: "x", category: "general" })).status,
    ).toBe(404);
    const minted = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "read", label: "read" },
    });
    const { token } = (await minted.json()) as { token: string };
    expect(
      (
        await call("POST", `/api/repos/${repo}/discussions`, {
          token,
          body: { title: "x", category: "general" },
        })
      ).status,
    ).toBe(403);
    // An archived repository's discussions read but take nothing new.
    await d.create(owner, { title: "Old", category: "general" });
    await call("PUT", `/api/repos/${repo}/archive`, { token: owner.token });
    expect((await d.get(owner, 1)).status).toBe(200);
    expect((await d.comment(owner, 1, { body: "x" })).status).toBe(403);
    expect(
      (await d.create(owner, { title: "New", category: "general" })).status,
    ).toBe(403);
  });
});

describe("discussion pages", () => {
  it("renders the list and a discussion, and 404 for a missing one", async () => {
    const { owner, repo } = await fixture();
    const d = api(repo);
    const render = (path: string) => call("GET", `/${repo}${path}`);
    const empty = await render("/discussions");
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain("Start the conversation");
    await d.create(owner, {
      title: "Roadmap",
      body: "What **next**?",
      category: "ideas",
    });
    await d.comment(owner, 1, { body: "Wikis" });
    const list = await render("/discussions?category=ideas");
    expect(await list.text()).toContain(`href="/${repo}/discussions/1"`);
    const page = await render("/discussions/1");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<strong>next</strong>");
    expect(html).toContain("Wikis");
    expect((await render("/discussions/2")).status).toBe(404);
    // The repository's tabs lead here.
    expect(await (await render("")).text()).toContain(
      `href="/${repo}/discussions"`,
    );
  });
});

describe("discussion forms", () => {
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

  it("starts a discussion, comments, answers, upvotes and closes", async () => {
    const { owner, repo } = await fixture();
    const browser = await signIn(owner);
    const post = (path: string, fields: Record<string, string>) =>
      call("POST", `/${repo}${path}`, {
        headers: { "content-type": FORM, origin: BASE, cookie: browser.cookie },
        rawBody: new URLSearchParams({
          csrf: browser.csrf,
          ...fields,
        }).toString(),
      });
    const refused = await post("/discussions", {
      title: "A question",
      body: "",
      category: "bogus",
    });
    expect(refused.headers.get("location")).toBe(
      `/${repo}/discussions/new?title=A%20question&error=invalid`,
    );
    const made = await post("/discussions", {
      title: "A question",
      body: "Why?\r\nReally.",
      category: "q-a",
    });
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe(`/${repo}/discussions/1`);

    const commented = await post("/discussions/1/comments", {
      body: "Because",
    });
    const location = commented.headers.get("location") ?? "";
    expect(location).toMatch(
      new RegExp(`^/${repo}/discussions/1#comment-[0-9a-z]{9}[0-9a-f]{8}$`),
    );
    const id = location.split("#comment-")[1]!;
    const replied = await post("/discussions/1/comments", {
      body: "Thanks",
      replyTo: id,
    });
    expect(replied.status).toBe(303);

    expect(
      (await post("/discussions/1/answer", { comment: id })).headers.get(
        "location",
      ),
    ).toBe(`/${repo}/discussions/1#comment-${id}`);
    expect(
      (await post(`/discussions/1/comments/${id}/delete`, {})).headers.get(
        "location",
      ),
    ).toBe(`/${repo}/discussions/1?error=answer-delete`);
    // Comment-level forms land back on the page they came from.
    expect(
      (
        await post(`/discussions/1/comments/${id}`, {
          body: "Because!",
          after: id,
          thread: "../evil",
        })
      ).headers.get("location"),
    ).toBe(`/${repo}/discussions/1?after=${id}#comment-${id}`);
    expect(
      (
        await post("/discussions/1/answer", { comment: "", was: id })
      ).headers.get("location"),
    ).toBe(`/${repo}/discussions/1#comment-${id}`);
    await post("/discussions/1/upvote", { on: "1" });
    await post("/discussions/1/state", { state: "closed" });
    await post("/discussions/1/edit", {
      title: "A better question",
      body: "Why, exactly?",
      category: "q-a",
    });
    const record = await body<Discussion>(
      await call("GET", `/api/repos/${repo}/discussions/1`, {
        token: owner.token,
      }),
    );
    expect(record).toMatchObject({
      title: "A better question",
      body: "Why, exactly?",
      upvotes: 1,
      upvoted: true,
      comments: 2,
      closed: { by: owner.login },
    });
    expect(record.answer).toBeUndefined();
    expect(
      (await post("/discussions/abc/comments", { body: "x" })).status,
    ).toBe(404);
  });
});
