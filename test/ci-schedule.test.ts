// Scheduled CI runs: cron parsing, the pipeline's `on.schedule`, the
// site-wide list a default-branch push keeps, and the minute cron starting
// runs of the default branch's head without the steps that hold secrets.

import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import {
  artifactsRepoName,
  MAX_CI_SCHEDULED_REPOS_PER_OWNER,
} from "../src/catalog/model";
import { StrataClient } from "../src/catalog/stratadb";
import { parseCiConfig, scheduledSteps, stepsFor } from "../src/ci/config";
import type { CiStartRequest } from "../src/ci/contract";
import { CronError, cronMatches, parseCron } from "../src/ci/cron";
import { runCiSchedules, scheduleKey } from "../src/ci/schedule";
import { requestLogger } from "../src/log";
import {
  basic,
  call,
  createRepo,
  createUser,
  waitFor,
  type TestUser,
} from "./helpers/api";
import { blob, commit, tree, type GitObject } from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));
const logger = requestLogger("test");

const at = (iso: string) => new Date(iso);
const unique = (prefix: string) =>
  `${prefix}${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

describe("cron schedules", () => {
  it("match the minutes they name, in UTC", () => {
    const nightly = parseCron("17 3 * * *");
    expect(cronMatches(nightly, at("2026-12-08T03:17:00Z"))).toBe(true);
    expect(cronMatches(nightly, at("2026-12-08T03:17:59Z"))).toBe(true);
    expect(cronMatches(nightly, at("2026-12-08T03:18:00Z"))).toBe(false);
    expect(cronMatches(nightly, at("2026-12-08T04:17:00Z"))).toBe(false);

    const weekdays = parseCron("0 9 * * 1-5");
    expect(cronMatches(weekdays, at("2026-12-07T09:00:00Z"))).toBe(true); // Mon
    expect(cronMatches(weekdays, at("2026-12-06T09:00:00Z"))).toBe(false); // Sun

    // Sunday is 0 and 7.
    expect(
      cronMatches(parseCron("0 0 * * 7"), at("2026-12-06T00:00:00Z")),
    ).toBe(true);
    // Both day fields restricted: either matches.
    const either = parseCron("0 0 1 * 1");
    expect(cronMatches(either, at("2026-12-01T00:00:00Z"))).toBe(true); // Tue 1st
    expect(cronMatches(either, at("2026-12-07T00:00:00Z"))).toBe(true); // Mon
    expect(cronMatches(either, at("2026-12-08T00:00:00Z"))).toBe(false);
    // A day field starting with "*" counts as unrestricted: Mondays on odd
    // days only.
    const oddMondays = parseCron("0 0 */2 * 1");
    expect(cronMatches(oddMondays, at("2026-12-07T00:00:00Z"))).toBe(true); // Mon 7th
    expect(cronMatches(oddMondays, at("2026-12-14T00:00:00Z"))).toBe(false); // Mon 14th
    expect(cronMatches(oddMondays, at("2026-12-09T00:00:00Z"))).toBe(false); // Wed 9th

    const every15 = parseCron("*/15 * * * *");
    expect([...every15.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...parseCron("5/20 * * * *").minutes]).toEqual([5, 25, 45]);
    expect([...parseCron("0 8-18/5 * * *").hours]).toEqual([8, 13, 18]);
  });

  it("refuse what is malformed or too frequent", () => {
    for (const bad of [
      "",
      "* * * *",
      "60 * * * *",
      "0 24 * * *",
      "0 0 0 * *",
      "0 0 * 13 *",
      "0 0 * * 8",
      "5-1 * * * *",
      "*/0 * * * *",
      "0 0 * JAN *",
      "@daily",
      "* * * * *",
      "*/2 * * * *",
      "0,3 * * * *",
    ])
      expect(() => parseCron(bad), bad).toThrow(CronError);
    // Every 5 minutes, and two minutes 5 apart across the hour, are fine.
    expect(() => parseCron("*/5 * * * *")).not.toThrow();
    expect(() => parseCron("2,57 * * * *")).not.toThrow();
    expect(() => parseCron("1,59 * * * *")).toThrow(CronError);
  });

  it("are read from the pipeline's on.schedule", () => {
    const steps = [{ name: "test", run: "npm test" }];
    const good = parseCiConfig(
      JSON.stringify({ on: { schedule: [" 17 3 * * * "] }, steps }),
    );
    expect(good.ok && good.config.schedule).toEqual(["17 3 * * *"]);
    const none = parseCiConfig(JSON.stringify({ steps }));
    expect(none.ok && none.config.schedule).toEqual([]);
    for (const schedule of [
      [],
      "17 3 * * *",
      [3],
      ["17 3 * * *", "17 3 * * *"],
      ["0 3 * * 0", "0  3 * * 7"],
      ["* * * * *"],
      [
        "1 * * * *",
        "2 * * * *",
        "3 * * * *",
        "4 * * * *",
        "5 * * * *",
        "6 * * * *",
      ],
    ]) {
      const parsed = parseCiConfig(JSON.stringify({ on: { schedule }, steps }));
      expect(parsed.ok, JSON.stringify(schedule)).toBe(false);
    }
  });
});

describe("scheduled steps", () => {
  const PIPE = {
    on: { branches: ["main"], schedule: ["17 3 * * *"] },
    steps: [
      { name: "install", run: "npm ci" },
      { name: "check", run: "npm test", needs: ["install"] },
      {
        name: "deploy",
        run: "./deploy",
        on: { branches: ["main"] },
        secrets: ["TOKEN"],
        needs: ["check"],
      },
      {
        name: "latency",
        run: "./latency",
        on: { schedule: ["41 * * * *"] },
        secrets: ["TOKEN"],
        needs: ["install"],
      },
      {
        name: "drill",
        run: "./drill",
        on: { schedule: ["17 3 * * *"] },
        secrets: ["ADMIN"],
      },
    ],
  };
  const parse = (value: unknown) => {
    const parsed = parseCiConfig(JSON.stringify(value));
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.config;
  };
  const names = (steps: { name: string }[]) => steps.map((step) => step.name);
  const main = "refs/heads/main";

  it("join the pipeline's schedules and never run for a push", () => {
    const config = parse(PIPE);
    expect(config.schedule).toEqual(["17 3 * * *", "41 * * * *"]);
    expect(config.pipelineSchedule).toEqual(["17 3 * * *"]);
    expect(names(stepsFor(config, main))).toEqual([
      "install",
      "check",
      "deploy",
    ]);
  });

  it("run on their schedule with what they need, secrets and all", () => {
    const config = parse(PIPE);
    const hourly = scheduledSteps(config, main, "41  * * * *");
    expect(names(hourly)).toEqual(["install", "latency"]);
    expect(hourly[1]).toMatchObject({ secrets: ["TOKEN"], needs: ["install"] });
    expect(hourly[1]).not.toHaveProperty("schedule");
    // A schedule of the pipeline and a step runs both, the pipeline's
    // without the steps that hold secrets.
    expect(names(scheduledSteps(config, main, "17 3 * * *"))).toEqual([
      "install",
      "check",
      "drill",
    ]);
    expect(scheduledSteps(config, main, "0 0 * * *")).toEqual([]);
  });

  it("refuse what would mean nothing", () => {
    const step = (on: unknown, extra: object = {}) => ({
      steps: [{ name: "x", run: "true", on, ...extra }],
    });
    for (const bad of [
      step({ schedule: ["41 * * * *"], branches: ["main"] }),
      step({ schedule: [] }),
      step({ schedule: ["* * * * *"] }),
      step({ schedule: ["41 * * * *"] }, { release: true, outputs: ["a"] }),
      {
        on: { schedule: ["1 * * * *", "2 * * * *", "3 * * * *"] },
        steps: [
          { name: "a", run: "true", on: { schedule: ["4 * * * *"] } },
          {
            name: "b",
            run: "true",
            on: { schedule: ["5 * * * *", "6 * * * *"] },
          },
        ],
      },
    ])
      expect(parseCiConfig(JSON.stringify(bad)).ok, JSON.stringify(bad)).toBe(
        false,
      );
    // Steps of different schedules never run together, nor with the
    // push's steps: each run's plan is checked on its own.
    expect(
      parseCiConfig(
        JSON.stringify({
          steps: [
            { name: "install", run: "true" },
            { name: "a", run: "true", needs: ["install"] },
            { name: "b", run: "true", needs: ["install"] },
            {
              name: "c",
              run: "true",
              needs: ["install"],
              on: { schedule: ["4 * * * *"] },
            },
            {
              name: "d",
              run: "true",
              needs: ["install"],
              on: { schedule: ["5 * * * *"] },
            },
          ],
        }),
      ).ok,
    ).toBe(true);
    // The same schedule in the pipeline and a step counts once.
    expect(
      parse({
        on: { schedule: ["1 * * * *"] },
        steps: [{ name: "a", run: "true", on: { schedule: ["1 * * * *"] } }],
      }).schedule,
    ).toEqual(["1 * * * *"]);
  });
});

const PIPELINE = (schedule?: string[]) =>
  JSON.stringify({
    on: { branches: ["main"], ...(schedule ? { schedule } : {}) },
    steps: [
      { name: "test", run: "npm test" },
      {
        name: "deploy",
        run: "./deploy",
        on: { branches: ["main"] },
        secrets: ["TOKEN"],
      },
    ],
  });

async function commitWith(
  config: string | null,
  message: string,
  parent?: string,
): Promise<{ oid: string; objects: GitObject[] }> {
  const readme = await blob(`readme ${message}\n`);
  const objects: GitObject[] = [readme];
  const entries: { mode: "100644" | "40000"; name: string; oid: string }[] = [];
  if (config !== null) {
    const file = await blob(config);
    const dir = await tree([
      { mode: "100644", name: "ci.json", oid: file.oid },
    ]);
    objects.push(file, dir);
    entries.push({ mode: "40000", name: ".ore", oid: dir.oid });
  }
  entries.push({ mode: "100644", name: "README", oid: readme.oid });
  const root = await tree(entries);
  const head = await commit({
    tree: root.oid,
    message,
    ...(parent !== undefined ? { parents: [parent] } : {}),
  });
  objects.push(root, head);
  return { oid: head.oid, objects };
}

async function push(
  user: TestUser,
  name: string,
  oldOid: string,
  next: { oid: string; objects: GitObject[] },
  ref = "refs/heads/main",
): Promise<void> {
  const response = await call(
    "POST",
    `/${user.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(user.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref, oldOid, newOid: next.oid }],
        next.objects,
        "report-status",
      ),
    },
  );
  const text = new TextDecoder().decode(await response.arrayBuffer());
  if (response.status !== 200 || !text.includes("unpack ok"))
    throw new Error(`push failed: ${response.status} ${text}`);
  // The outbox to the queue, whose consumer records the push.
  await runDurableObjectAlarm(
    env.REPO_OBJECT.getByName(artifactsRepoName(user.login, name)),
  );
}

async function started(): Promise<CiStartRequest[]> {
  return (await (
    await env.CI.fetch("http://ci/__test/started")
  ).json()) as CiStartRequest[];
}

async function entryFor(name: string) {
  return (await catalog.listCiSchedules()).find((entry) => entry.name === name);
}

describe("scheduled runs", () => {
  it("run the default branch's head on schedule, without secrets", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await commitWith(PIPELINE(["17 3 * * *"]), "first");
    await push(owner, name, ZERO, first);
    const entry = await waitFor(() => entryFor(name));
    expect(entry).toMatchObject({
      owner: owner.login,
      crons: ["17 3 * * *"],
      by: owner.login,
    });

    // Not due: nothing starts.
    const before = (await started()).length;
    await runCiSchedules(env, catalog, logger, at("2026-12-08T03:16:00Z"));
    expect(
      (await started()).filter((s) => s.name === name && s.key !== undefined),
    ).toHaveLength(0);

    // Due: a run of main's head, without the deploy step.
    await runCiSchedules(env, catalog, logger, at("2026-12-08T03:17:30Z"));
    const scheduled = (await started()).filter(
      (s) => s.name === name && s.key?.startsWith("schedule:"),
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({
      sha: first.oid,
      ref: "refs/heads/main",
      by: owner.login,
      key: await scheduleKey("17 3 * * *", at("2026-12-08T03:17:00Z")),
    });
    expect(scheduled[0]!.steps.map((step) => step.name)).toEqual(["test"]);
    expect(scheduled[0]!.secrets).toBeUndefined();
    expect((await started()).length).toBeGreaterThan(before);

    // The next night runs the same commit again, as its own run.
    await runCiSchedules(env, catalog, logger, at("2026-12-09T03:17:00Z"));
    const runs = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
        token: owner.token,
      })
    ).json()) as {
      runs: { id: string | null; trigger: string; sha: string }[];
    };
    const nightly = runs.runs.filter((run) => run.trigger === "schedule");
    expect(nightly).toHaveLength(2);
    expect(new Set(nightly.map((run) => run.id)).size).toBe(2);
    expect(nightly.every((run) => run.sha === first.oid)).toBe(true);

    // A push to another branch leaves the schedule as it is.
    const side = await commitWith(PIPELINE(), "side", first.oid);
    await push(owner, name, ZERO, side, "refs/heads/topic");
    expect((await entryFor(name))?.crons).toEqual(["17 3 * * *"]);

    // Removing the schedule on main takes the repository off the list.
    const second = await commitWith(PIPELINE(), "second", first.oid);
    await push(owner, name, first.oid, second);
    await waitFor(async () =>
      (await entryFor(name)) === undefined ? true : undefined,
    );
  });

  it("run a scheduled step with its secrets on an admin-only branch", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    await call("PUT", `/api/repos/${owner.login}/${name}/branch-rules`, {
      token: owner.token,
      body: { rules: [{ pattern: "main", requiredRole: "admin" }] },
    });
    await call("PUT", `/api/repos/${owner.login}/${name}/ci/secrets/TOKEN`, {
      token: owner.token,
      body: { value: "hourly-s3cret" },
    });
    const pipeline = JSON.stringify({
      on: { branches: ["main"] },
      steps: [
        { name: "test", run: "npm test" },
        {
          name: "watch",
          run: "./watch",
          on: { schedule: ["41 * * * *"] },
          secrets: ["TOKEN"],
        },
      ],
    });
    const first = await commitWith(pipeline, "watch");
    await push(owner, name, ZERO, first);
    const entry = await waitFor(() => entryFor(name));
    expect(entry?.crons).toEqual(["41 * * * *"]);
    // The push ran the test alone.
    const pushed = await waitFor(async () =>
      (await started()).find((s) => s.name === name && s.key === undefined),
    );
    expect(pushed.steps.map((step) => step.name)).toEqual(["test"]);
    // Its run ends, leaving the owner's place in CI to the schedule.
    const repo = (await catalog.getRepo(owner.login, name))!;
    const pushRun = await waitFor(async () =>
      (await catalog.listCiRuns(repo)).find((run) => run.id !== null),
    );
    await env.CI.fetch(`http://ci/__test/runs/${pushRun.id}`, {
      method: "POST",
      body: JSON.stringify({ status: "passed" }),
    });

    await runCiSchedules(env, catalog, logger, at("2026-12-08T05:41:00Z"));
    const scheduled = (await started()).filter(
      (s) => s.name === name && s.key?.startsWith("schedule:"),
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.steps.map((step) => step.name)).toEqual(["watch"]);
    expect(scheduled[0]!.secrets).toBeDefined();
    const runs = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
        token: owner.token,
      })
    ).json()) as { runs: { trigger: string; schedule?: string }[] };
    expect(runs.runs.find((run) => run.trigger === "schedule")).toMatchObject({
      schedule: "41 * * * *",
    });
  });

  it("run nothing for a schedule the pipeline no longer lists", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await commitWith(PIPELINE(["0 6 * * *"]), "first");
    await push(owner, name, ZERO, first);
    const entry = await waitFor(() => entryFor(name));
    // The list lags: it still names a schedule the pipeline dropped, due
    // in the same minute as one it keeps, and one due alone.
    await catalog.indexCiSchedule(entry, {
      crons: ["0 6 * * 2", "0 6 * * *", "30 6 * * *"],
      by: owner.login,
    });
    const mine = async () =>
      (await started()).filter(
        (s) => s.name === name && s.key?.startsWith("schedule:"),
      );
    // Tuesday 06:00: the dropped one is passed over for the one kept.
    await runCiSchedules(env, catalog, logger, at("2026-12-08T06:00:00Z"));
    expect((await mine()).map((s) => s.key)).toEqual([
      await scheduleKey("0 6 * * *", at("2026-12-08T06:00:00Z")),
    ]);
    // 06:30: nothing runs, and only a push rewrites the list.
    await runCiSchedules(env, catalog, logger, at("2026-12-08T06:30:00Z"));
    expect(await mine()).toHaveLength(1);
    expect((await entryFor(name))?.crons).toHaveLength(3);

    // Deleting the repository takes it off the list.
    const deleted = await call("DELETE", `/api/repos/${owner.login}/${name}`, {
      token: owner.token,
    });
    expect(deleted.status).toBe(204);
    expect(await entryFor(name)).toBeUndefined();
  });

  it("give each owner a share of the site-wide list", async () => {
    const owner = unique("sched");
    const ref = (index: number) => ({
      owner,
      name: `r${index}`,
      generation: `${owner}-g${index}`,
    });
    const schedule = { crons: ["0 6 * * *"], by: owner };
    for (let index = 0; index < MAX_CI_SCHEDULED_REPOS_PER_OWNER; index++)
      await catalog.indexCiSchedule(ref(index), schedule);
    await expect(
      catalog.indexCiSchedule(ref(MAX_CI_SCHEDULED_REPOS_PER_OWNER), schedule),
    ).rejects.toThrow(/already has/);
    // A listed repository may still change its schedules.
    await catalog.indexCiSchedule(ref(0), {
      ...schedule,
      crons: ["0 7 * * *"],
    });
    for (let index = 0; index < MAX_CI_SCHEDULED_REPOS_PER_OWNER; index++)
      await catalog.indexCiSchedule(ref(index), null);
  });

  it("do not change the commit's ore/ci status", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await commitWith(PIPELINE(["0 7 * * *"]), "first");
    await push(owner, name, ZERO, first);
    await waitFor(() => entryFor(name));
    const branches = async () => {
      const response = await call(
        "GET",
        `/api/repos/${owner.login}/${name}/branches`,
        { token: owner.token },
      );
      const body = (await response.json()) as {
        branches: { name: string; ci?: { id: string | null } }[];
      };
      return body.branches;
    };
    const before = await waitFor(
      async () => (await branches()).find((b) => b.name === "main")?.ci,
    );
    await runCiSchedules(env, catalog, logger, at("2026-12-08T07:00:00Z"));
    const after = (await branches()).find((b) => b.name === "main")?.ci;
    expect(after?.id).toBe(before.id);
    // The scheduled run is in the history, as its own run.
    const runs = (await (
      await call("GET", `/api/repos/${owner.login}/${name}/ci/runs`, {
        token: owner.token,
      })
    ).json()) as { runs: { id: string | null; trigger: string }[] };
    const scheduled = runs.runs.find((run) => run.trigger === "schedule");
    expect(scheduled?.id).toBeTruthy();
    expect(scheduled?.id).not.toBe(before.id);
  });
});
