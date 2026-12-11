// Outgoing webhooks: admins manage a repository's hooks, a ping delivers
// at once, and the queue consumer delivers recorded events, signed.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { artifactsRepoName } from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import {
  basic,
  BASE,
  call,
  createRepo,
  createUser,
  waitFor,
} from "./helpers/api";
import { simpleCommit } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

interface Received {
  url: string;
  headers: Headers;
  body: string;
}

const received: Received[] = [];
const strata = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

beforeAll(() => {
  const passThrough = globalThis.fetch.bind(globalThis);
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname !== "hooks.example") return passThrough(input, init);
      received.push({
        url: request.url,
        headers: request.headers,
        body: await request.text(),
      });
      if (url.pathname === "/fail") return new Response("no", { status: 500 });
      return new Response("ok");
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  );
  return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function setup() {
  const [owner, writer] = await Promise.all([createUser(), createUser()]);
  const name = await createRepo(owner);
  await call(
    "PUT",
    `/api/repos/${owner.login}/${name}/collaborators/${writer.login}`,
    { token: owner.token, body: { role: "write" } },
  );
  return { owner, writer, name, repo: `${owner.login}/${name}` };
}

interface HookView {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  hasSecret: boolean;
}

describe("webhooks", () => {
  it("are managed by admins, with URLs checked and secrets never shown", async () => {
    const { owner, writer, repo } = await setup();
    const create = (body: unknown, token = owner.token) =>
      call("POST", `/api/repos/${repo}/hooks`, { token, body });
    for (const url of [
      "http://hooks.example/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://intranet/x",
      "https://box.local/x",
      "https://box.local./x",
      "https://hooks.example./x",
      "https://user:pw@hooks.example/x",
      "nonsense",
    ])
      expect((await create({ url })).status, url).toBe(422);
    expect(
      (await create({ url: "https://hooks.example/a", events: ["nope"] }))
        .status,
    ).toBe(422);
    expect(
      (await create({ url: "https://hooks.example/a" }, writer.token)).status,
    ).toBe(403);
    const made = await create({
      url: "https://hooks.example/a",
      events: ["pull_request", "push", "push"],
      secret: "s3cret",
    });
    expect(made.status).toBe(201);
    const hook = (await made.json()) as HookView;
    expect(hook).toMatchObject({
      url: "https://hooks.example/a",
      events: ["push", "pull_request"],
      active: true,
      hasSecret: true,
    });
    const listed = await (
      await call("GET", `/api/repos/${repo}/hooks`, { token: owner.token })
    ).text();
    expect(listed).not.toContain("s3cret");
    expect(listed).not.toContain('"iv"');
    const patched = (await (
      await call("PATCH", `/api/repos/${repo}/hooks/${hook.id}`, {
        token: owner.token,
        body: { secret: null, active: false, events: ["issues"] },
      })
    ).json()) as HookView;
    expect(patched).toMatchObject({
      hasSecret: false,
      active: false,
      events: ["issues"],
    });
    expect(
      (
        await call("PATCH", `/api/repos/${repo}/hooks/000000000000`, {
          token: owner.token,
          body: { active: true },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("DELETE", `/api/repos/${repo}/hooks/${hook.id}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(
      (await (
        await call("GET", `/api/repos/${repo}/hooks`, { token: owner.token })
      ).json()) as { hooks: unknown[] },
    ).toEqual({ hooks: [] });
  });

  it("ping at once, signed with the secret, and record the delivery", async () => {
    const { owner, repo } = await setup();
    const hook = (await (
      await call("POST", `/api/repos/${repo}/hooks`, {
        token: owner.token,
        body: { url: "https://hooks.example/ping", secret: "pong" },
      })
    ).json()) as HookView;
    const before = received.length;
    const ping = await call(
      "POST",
      `/api/repos/${repo}/hooks/${hook.id}/pings`,
      { token: owner.token },
    );
    expect(ping.status).toBe(200);
    expect(await ping.json()).toMatchObject({
      event: "ping",
      status: 200,
      ok: true,
    });
    const got = received.slice(before);
    expect(got).toHaveLength(1);
    const delivery = got[0]!;
    expect(delivery.headers.get("x-ore-event")).toBe("ping");
    expect(delivery.headers.get("x-ore-signature-256")).toBe(
      await hmac("pong", delivery.body),
    );
    expect(JSON.parse(delivery.body)).toMatchObject({
      event: "ping",
      repository: { fullName: repo },
      hook: { id: hook.id },
    });
    const log = (await (
      await call("GET", `/api/repos/${repo}/hooks/${hook.id}/deliveries`, {
        token: owner.token,
      })
    ).json()) as { deliveries: { event: string; ok: boolean }[] };
    expect(log.deliveries).toMatchObject([{ event: "ping", ok: true }]);
  });

  it("deliver recorded events to the hooks that asked, and record failures", async () => {
    const { owner, writer, name, repo } = await setup();
    const hookFor = async (url: string, events: string[]) =>
      (await (
        await call("POST", `/api/repos/${repo}/hooks`, {
          token: owner.token,
          body: { url, events },
        })
      ).json()) as HookView;
    await hookFor("https://hooks.example/issues", ["issues"]);
    await hookFor("https://hooks.example/push", ["push"]);
    const failing = await hookFor("https://hooks.example/fail", ["issues"]);
    await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: { title: "Hooked", body: "" },
    });
    const made = await simpleCommit("a.txt", "a\n", "first");
    const pushed = await call(
      "POST",
      `/${owner.login}/${name}.git/git-receive-pack`,
      {
        headers: {
          authorization: basic(owner.token),
          "content-type": "application/x-git-receive-pack-request",
        },
        rawBody: await pushBody(
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: made.commitOid }],
          made.objects,
          "report-status",
        ),
      },
    );
    await pushed.arrayBuffer();
    await runDurableObjectAlarm(
      env.REPO_OBJECT.getByName(artifactsRepoName(owner.login, name)),
    );
    const mine = () =>
      received.filter((r) => r.body.includes(`"fullName":"${repo}"`));
    await waitFor(async () => (mine().length >= 3 ? true : undefined));
    const issues = mine().filter((r) => r.url.endsWith("/issues"));
    expect(issues).toHaveLength(1);
    expect(issues[0]!.headers.get("x-ore-event")).toBe("issues");
    expect(issues[0]!.headers.get("x-ore-signature-256")).toBeNull();
    expect(JSON.parse(issues[0]!.body)).toMatchObject({
      event: "issues",
      action: "opened",
      by: writer.login,
      issue: { number: 1, title: "Hooked", state: "open" },
    });
    const pushes = mine().filter((r) => r.url.endsWith("/push"));
    expect(pushes).toHaveLength(1);
    expect(JSON.parse(pushes[0]!.body)).toMatchObject({
      event: "push",
      ref: "refs/heads/main",
      before: ZERO,
      after: made.commitOid,
      kind: "create",
    });
    const failed = await waitFor(async () => {
      const log = (await (
        await call("GET", `/api/repos/${repo}/hooks/${failing.id}/deliveries`, {
          token: owner.token,
        })
      ).json()) as {
        deliveries: { ok: boolean; status: number; error?: string }[];
      };
      return log.deliveries.length > 0 ? log.deliveries : undefined;
    });
    expect(failed[0]).toMatchObject({
      ok: false,
      status: 500,
      error: "answered 500",
    });
    const listed = (await (
      await call("GET", `/api/repos/${repo}/hooks`, { token: owner.token })
    ).json()) as { hooks: { id: string; lastDelivery: { ok: boolean } }[] };
    expect(
      listed.hooks.find((h) => h.id === failing.id)?.lastDelivery,
    ).toMatchObject({ ok: false });
  });
});

describe("a hook's setter", () => {
  it("must still be an admin who has revoked no tokens since, for it to deliver", async () => {
    const { owner, writer, repo } = await setup();
    const [gone, revoker] = await Promise.all([createUser(), createUser()]);
    for (const admin of [gone, revoker])
      await call("PUT", `/api/repos/${repo}/collaborators/${admin.login}`, {
        token: owner.token,
        body: { role: "admin" },
      });
    const hookBy = async (token: string, path: string) =>
      (await (
        await call("POST", `/api/repos/${repo}/hooks`, {
          token,
          body: { url: `https://hooks.example/${path}`, events: ["issues"] },
        })
      ).json()) as HookView;
    const removed = await hookBy(gone.token, "removed");
    const revoked = await hookBy(revoker.token, "revoked");
    const kept = await hookBy(owner.token, "kept");
    await call("DELETE", `/api/repos/${repo}/collaborators/${gone.login}`, {
      token: owner.token,
    });
    await strata.revokeAllPats(revoker.login);
    const deliveriesOf = (id: string) =>
      waitFor(async () => {
        const log = (await (
          await call("GET", `/api/repos/${repo}/hooks/${id}/deliveries`, {
            token: owner.token,
          })
        ).json()) as { deliveries: { ok: boolean; error?: string }[] };
        return log.deliveries.length > 0 ? log.deliveries : undefined;
      });
    const sentTo = (path: string) =>
      received.filter(
        (r) =>
          r.url.endsWith(`/${path}`) && r.body.includes(`"fullName":"${repo}"`),
      );
    await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: { title: "One", body: "" },
    });
    expect(await deliveriesOf(kept.id)).toMatchObject([{ ok: true }]);
    const [notRemoved] = await deliveriesOf(removed.id);
    expect(notRemoved).toMatchObject({ ok: false });
    expect(notRemoved?.error).toMatch(/no longer an admin/);
    const [notRevoked] = await deliveriesOf(revoked.id);
    expect(notRevoked).toMatchObject({ ok: false });
    expect(notRevoked?.error).toMatch(/revoked their tokens/);
    expect(sentTo("removed")).toHaveLength(0);
    expect(sentTo("revoked")).toHaveLength(0);

    // Saved again by a current admin, it delivers for them.
    await call("PATCH", `/api/repos/${repo}/hooks/${removed.id}`, {
      token: owner.token,
      body: {},
    });
    await call("POST", `/api/repos/${repo}/issues`, {
      token: writer.token,
      body: { title: "Two", body: "" },
    });
    await waitFor(async () =>
      sentTo("removed").length > 0 ? true : undefined,
    );
  });
});

describe("the webhooks settings", () => {
  it("add, ping, disable and delete a hook through forms", async () => {
    const { owner, repo } = await setup();
    const FORM = "application/x-www-form-urlencoded";
    const login = await call("POST", "/login", {
      headers: { "content-type": FORM, origin: BASE },
      rawBody: new URLSearchParams({ token: owner.token }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await (
      await call("GET", "/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    const post = (path: string, fields: [string, string][]) =>
      call("POST", path, {
        headers: { "content-type": FORM, origin: BASE, cookie },
        rawBody: new URLSearchParams([["csrf", csrf], ...fields]).toString(),
      });
    const added = await post(`/${repo}/hooks`, [
      ["url", "https://hooks.example/form"],
      // Distinctive, so the check below cannot meet it by chance in a
      // random token on the page.
      ["secret", "hook-secret-q7v\n"],
      ["events", "push"],
      ["events", "check"],
    ]);
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe(`/${repo}/settings?done=hooks`);
    const [hook] = (
      (await (
        await call("GET", `/api/repos/${repo}/hooks`, { token: owner.token })
      ).json()) as { hooks: HookView[] }
    ).hooks;
    expect(hook).toMatchObject({
      url: "https://hooks.example/form",
      events: ["push", "check"],
      hasSecret: true,
    });
    const refused = await post(`/${repo}/hooks`, [
      ["url", "http://hooks.example/form"],
      ["events", "push"],
    ]);
    expect(refused.headers.get("location")).toContain("error=");
    expect(
      (await post(`/${repo}/hooks/${hook!.id}/ping`, [])).headers.get(
        "location",
      ),
    ).toBe(`/${repo}/settings?done=pinged`);
    await post(`/${repo}/hooks/${hook!.id}/disable`, []);
    const page = await (
      await call("GET", `/${repo}/settings`, { headers: { cookie } })
    ).text();
    expect(page).toContain("https://hooks.example/form");
    expect(page).toContain("disabled");
    expect(page).toContain("last delivery (ping) succeeded");
    expect(page).toContain(`action="/${repo}/hooks/${hook!.id}/enable"`);
    expect(page).not.toContain("hook-secret-q7v");
    await post(`/${repo}/hooks/${hook!.id}/delete`, []);
    expect(
      (
        (await (
          await call("GET", `/api/repos/${repo}/hooks`, { token: owner.token })
        ).json()) as { hooks: unknown[] }
      ).hooks,
    ).toEqual([]);
    expect((await post(`/${repo}/hooks/not-a-hook/delete`, [])).status).toBe(
      404,
    );
  });
});

describe("webhook storage edge cases", () => {
  it("records a secret it cannot open as unsigned, and keeps no log for a deleted hook", async () => {
    const { owner, repo, name } = await setup();
    const catalog = new Catalog(
      new StrataClient(env.STRATADB, env.STRATADB_TOKEN),
    );
    const record = (await catalog.getRepo(owner.login, name))!;
    const hook = (await (
      await call("POST", `/api/repos/${repo}/hooks`, {
        token: owner.token,
        body: { url: "https://hooks.example/sign", secret: "a" },
      })
    ).json()) as HookView;
    // A secret sealed for another hook does not open for this one.
    await catalog.updateHooks(record, (current) =>
      current.map((h) =>
        h.id === hook.id && h.secret !== null
          ? { ...h, secret: { ...h.secret, iv: btoa("x".repeat(12)) } }
          : h,
      ),
    );
    const before = received.length;
    const ping = (await (
      await call("POST", `/api/repos/${repo}/hooks/${hook.id}/pings`, {
        token: owner.token,
      })
    ).json()) as { ok: boolean; error: string };
    expect(ping).toMatchObject({
      ok: false,
      error: "could not sign: set the secret again",
    });
    expect(received.length).toBe(before);
    await catalog.recordHookDeliveries(record, "aaaaaaaaaaaa", [
      {
        id: "d",
        event: "ping",
        at: new Date().toISOString(),
        status: 200,
        ok: true,
        ms: 1,
      },
    ]);
    expect(await catalog.getHookDeliveries(record, "aaaaaaaaaaaa")).toEqual([]);
  });
});
