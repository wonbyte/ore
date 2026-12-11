// Email: an address is set only once the code sent to it is entered;
// notifications are emailed for entries new to an inbox, as the user's
// settings ask, and a retried batch sends nothing again.

import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import type { IssueEvent } from "../src/events/issue";
import {
  MAX_PROMPTED_MAILS_PER_HOUR,
  notifyThreads,
} from "../src/events/notify";
import type { Mail } from "../src/mail";
import {
  call,
  createRepo,
  createUser,
  unique,
  type TestUser,
} from "./helpers/api";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const vars = env as unknown as {
  EMAIL?: { send: (message: unknown) => Promise<unknown> };
  MAIL_FROM?: string;
};

function sending(): unknown[] {
  const sent: unknown[] = [];
  vars.EMAIL = {
    send: async (message) => {
      sent.push(message);
      return { messageId: "m" };
    },
  };
  vars.MAIL_FROM = "notifications@ore.test";
  return sent;
}

afterEach(() => {
  delete vars.EMAIL;
  delete vars.MAIL_FROM;
});

function codeIn(message: unknown): string {
  return (
    /code is ([0-9]{6})/.exec((message as { text: string }).text)?.[1] ?? ""
  );
}

const settings = (user: TestUser) =>
  call("GET", "/api/user/email", { token: user.token });

describe("an email address", () => {
  it("is off without the binding", async () => {
    const user = await createUser();
    expect(await (await settings(user)).json()).toMatchObject({
      available: false,
      address: null,
      notify: "participating",
    });
    const refused = await call("PUT", "/api/user/email", {
      token: user.token,
      body: { address: "a@example.com" },
    });
    expect(refused.status).toBe(409);
  });

  it("is set once its code is entered", async () => {
    const sent = sending();
    const user = await createUser();
    expect(
      (
        await call("PUT", "/api/user/email", {
          token: user.token,
          body: { address: "not an address" },
        })
      ).status,
    ).toBe(422);
    const asked = await call("PUT", "/api/user/email", {
      token: user.token,
      body: { address: "ada@example.com" },
    });
    expect(asked.status).toBe(202);
    expect(await asked.json()).toMatchObject({
      available: true,
      address: null,
      pending: { address: "ada@example.com" },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: "ada@example.com",
      from: { email: "notifications@ore.test" },
    });
    const code = codeIn(sent[0]);
    expect(code).toMatch(/^[0-9]{6}$/);
    // Not again within a minute.
    expect(
      (
        await call("PUT", "/api/user/email", {
          token: user.token,
          body: { address: "ada@example.com" },
        })
      ).status,
    ).toBe(429);
    const wrong = code === "000000" ? "111111" : "000000";
    expect(
      (
        await call("POST", "/api/user/email/verify", {
          token: user.token,
          body: { code: wrong },
        })
      ).status,
    ).toBe(422);
    const right = await call("POST", "/api/user/email/verify", {
      token: user.token,
      body: { code },
    });
    expect(right.status).toBe(200);
    expect(await right.json()).toMatchObject({
      address: "ada@example.com",
      pending: null,
    });
    // Used: no code waits now.
    expect(
      (
        await call("POST", "/api/user/email/verify", {
          token: user.token,
          body: { code },
        })
      ).status,
    ).toBe(409);
    const notify = await call("PATCH", "/api/user/email", {
      token: user.token,
      body: { notify: "all" },
    });
    expect(await notify.json()).toMatchObject({ notify: "all" });
    expect(
      (
        await call("PATCH", "/api/user/email", {
          token: user.token,
          body: { notify: "sometimes" },
        })
      ).status,
    ).toBe(422);
    expect(
      (await call("DELETE", "/api/user/email", { token: user.token })).status,
    ).toBe(204);
    expect(await (await settings(user)).json()).toMatchObject({
      address: null,
      notify: "all",
    });
  });

  it("stops taking codes after five wrong ones", async () => {
    const sent = sending();
    const user = await createUser();
    await call("PUT", "/api/user/email", {
      token: user.token,
      body: { address: "grace@example.com" },
    });
    const code = codeIn(sent[0]);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1)
      await call("POST", "/api/user/email/verify", {
        token: user.token,
        body: { code: wrong },
      });
    const late = await call("POST", "/api/user/email/verify", {
      token: user.token,
      body: { code },
    });
    expect(late.status).toBe(429);
    expect(await (await settings(user)).json()).toMatchObject({
      pending: null,
    });
  });

  it("limits codes, even across removing the address", async () => {
    sending();
    const user = await createUser();
    const put = () =>
      call("PUT", "/api/user/email", {
        token: user.token,
        body: { address: "lin@example.com" },
      });
    expect((await put()).status).toBe(202);
    expect(
      (await call("DELETE", "/api/user/email", { token: user.token })).status,
    ).toBe(204);
    expect((await put()).status).toBe(429);
    // Five a day.
    await catalog.updateEmailSettings(user.login, (current) => ({
      ...current,
      codes: {
        day: new Date().toISOString().slice(0, 10),
        count: 5,
        lastAt: new Date(Date.now() - 120_000).toISOString(),
      },
    }));
    const capped = await put();
    expect(capped.status).toBe(429);
    expect(await capped.text()).toContain("a day");
  });

  it("leaves no code waiting when the email cannot be sent", async () => {
    sending();
    vars.EMAIL = {
      send: async () => {
        throw new Error("refused");
      },
    };
    const user = await createUser();
    const asked = await call("PUT", "/api/user/email", {
      token: user.token,
      body: { address: "kim@example.com" },
    });
    expect(asked.status).toBe(502);
    expect(await (await settings(user)).json()).toMatchObject({
      pending: null,
    });
  });

  it("needs an admin-scoped token to change", async () => {
    sending();
    const user = await createUser();
    const minted = (await (
      await call("POST", "/api/user/tokens", {
        token: user.token,
        body: { label: "w", scope: "write", expiresInDays: 1 },
      })
    ).json()) as { token: string };
    expect(
      (
        await call("PUT", "/api/user/email", {
          token: minted.token,
          body: { address: "x@example.com" },
        })
      ).status,
    ).toBe(403);
  });
});

describe("email notifications", () => {
  async function setup() {
    const [owner, author, watcher] = await Promise.all([
      createUser(),
      createUser(),
      createUser(),
    ]);
    const name = await createRepo(owner, unique("r"), {
      visibility: "public",
    });
    const repo = `${owner.login}/${name}`;
    const opened = await call("POST", `/api/repos/${repo}/issues`, {
      token: author.token,
      body: { title: "Builds fail on <arm64>", body: "" },
    });
    const { number } = (await opened.json()) as { number: number };
    await call("PUT", `/api/repos/${repo}/subscription`, {
      token: watcher.token,
    });
    const commented = await call(
      "POST",
      `/api/repos/${repo}/issues/${number}/comments`,
      { token: owner.token, body: { body: "Fixed in **main**." } },
    );
    const { id: commentId } = (await commented.json()) as { id: string };
    const record = await catalog.getRepo(owner.login, name);
    for (const [user, notify] of [
      [author, "participating"],
      [watcher, "participating"],
    ] as const)
      await catalog.updateEmailSettings(user.login, () => ({
        address: `${user.login}@example.com`,
        verifiedAt: new Date().toISOString(),
        notify,
      }));
    const event: IssueEvent = {
      type: "issue",
      action: "commented",
      owner: owner.login,
      repo: name,
      generation: record?.generation ?? "",
      number,
      by: owner.login,
      // Later than anything the queue may have delivered meanwhile.
      at: new Date(Date.now() + 3_600_000).toISOString(),
      requestId: "test",
      commentId,
    };
    return { owner, author, watcher, name, number, event };
  }

  const message = () =>
    ({ ack() {}, retry() {} }) as unknown as Message<unknown>;

  it("are sent for new entries, as settings ask, once", async () => {
    const { owner, author, watcher, name, number, event } = await setup();
    const mails: Mail[] = [];
    const mail = {
      mailer: async (one: Mail) => {
        mails.push(one);
      },
      base: "https://ore.test",
    };
    await notifyThreads(catalog, [{ event, message: message() }], mail);
    // The author takes part; the watcher only watches, and asked for
    // "participating".
    expect(mails.map((one) => one.to)).toEqual([`${author.login}@example.com`]);
    const [sent] = mails as [Mail];
    expect(sent.subject).toBe(
      `[${owner.login}/${name}] Builds fail on <arm64> (#${number})`,
    );
    expect(sent.text).toContain("Fixed in **main**.");
    expect(sent.text).toContain(
      `https://ore.test/${owner.login}/${name}/issues/${number}`,
    );
    expect(sent.html).toContain("Builds fail on &lt;arm64&gt;");
    expect(sent.headers?.["References"]).toBe(
      `<${owner.login}/${name}/issue/${number}@ore.test>`,
    );
    // A retry of the same event sends nothing again.
    await notifyThreads(catalog, [{ event, message: message() }], mail);
    expect(mails).toHaveLength(1);
    // "all" hears what watching brings; "off" hears nothing.
    await catalog.updateEmailSettings(watcher.login, (current) => ({
      ...current,
      notify: "all",
    }));
    await catalog.updateEmailSettings(author.login, (current) => ({
      ...current,
      notify: "off",
    }));
    const { commentId: _comment, ...rest } = event;
    const later: IssueEvent = {
      ...rest,
      action: "closed",
      at: new Date(Date.now() + 7_200_000).toISOString(),
    };
    await notifyThreads(catalog, [{ event: later, message: message() }], mail);
    expect(mails.slice(1).map((one) => one.to)).toEqual([
      `${watcher.login}@example.com`,
    ]);
  });

  it("limit the mentions one actor emails a user in an hour", async () => {
    const { owner, author, event } = await setup();
    const target = await createUser();
    await catalog.updateEmailSettings(target.login, () => ({
      address: `${target.login}@example.com`,
      verifiedAt: new Date().toISOString(),
      notify: "participating",
    }));
    const mails: Mail[] = [];
    const mail = {
      mailer: async (one: Mail) => {
        mails.push(one);
      },
      base: "https://ore.test",
    };
    const later = Date.now() + 3_600_000;
    const mentioning = (by: string, at: number): IssueEvent => ({
      ...event,
      by,
      mentions: [target.login],
      at: new Date(later + at * 1000).toISOString(),
    });
    const toTarget = () =>
      mails.filter((one) => one.to === `${target.login}@example.com`);
    for (let at = 1; at <= MAX_PROMPTED_MAILS_PER_HOUR + 2; at++)
      await notifyThreads(
        catalog,
        [{ event: mentioning(owner.login, at), message: message() }],
        mail,
      );
    expect(toTarget()).toHaveLength(MAX_PROMPTED_MAILS_PER_HOUR);
    // Each mention still reached the inbox, and another actor's mention
    // is still emailed.
    const inbox = await catalog.getNotifications(target.login);
    expect(inbox.find((entry) => entry.number === event.number)?.at).toBe(
      mentioning(owner.login, MAX_PROMPTED_MAILS_PER_HOUR + 2).at,
    );
    await notifyThreads(
      catalog,
      [{ event: mentioning(author.login, 100), message: message() }],
      mail,
    );
    expect(toTarget()).toHaveLength(MAX_PROMPTED_MAILS_PER_HOUR + 1);
  });

  it("never fail the batch when sending fails", async () => {
    const { event } = await setup();
    const failed = await notifyThreads(
      catalog,
      [{ event, message: message() }],
      {
        mailer: async () => {
          throw new Error("refused");
        },
        base: "https://ore.test",
      },
    );
    expect(failed.size).toBe(0);
  });
});
