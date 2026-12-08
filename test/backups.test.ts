// Git snapshots, the daily restore drill and the status page's API: a
// push leaves the day's snapshot, a delete leaves the last state, a
// snapshot restores as a new repository, and the drill proves snapshots
// restore and prunes what is past its keep.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  BACKUP_DAYS,
  dailySnapshotName,
  deletedSnapshotName,
  describeSnapshot,
  drillCopyName,
  isDrillCopy,
  parseSnapshot,
  pruneSnapshots,
  waitForFork,
} from "../src/backup/git";
import { drillSample, maintenanceDue } from "../src/backup/drill";
import { requestLogger } from "../src/log";
import { backupStatus, forgetStatus, worst } from "../src/status";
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

const admin = { admin: true } as const;

async function pushedRepo(owner: TestUser): Promise<string> {
  const name = await createRepo(owner);
  const first = await simpleCommit("README.md", "kept\n", "first");
  const pushed = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
        first.objects,
        "report-status",
      ),
    },
  );
  await pushed.arrayBuffer();
  expect(pushed.status).toBe(200);
  return name;
}

type Listed = {
  snapshots: { name: string; kind: string; of: { repo: string } | null }[];
};

// A repository's snapshots, as the admin listing gives them.
async function snapshotsOf(repo: string): Promise<Listed["snapshots"]> {
  const listed = (await (
    await call("GET", `/api/admin/backups?repo=${repo}`, admin)
  ).json()) as Listed;
  return listed.snapshots;
}

async function exists(name: string): Promise<boolean> {
  try {
    using handle = await env.ARTIFACTS.get(name);
    void handle;
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "FORK_IN_PROGRESS") return true;
    if (code === "NOT_FOUND") return false;
    throw error;
  }
}

describe("snapshot names", () => {
  it("cannot be any repository's storage, and read back", async () => {
    const at = new Date("2026-12-08T17:30:05Z");
    const repo = {
      owner: "greg",
      name: "hello",
      artifactsName: "greg--hello",
      generation: "g1",
    };
    const daily = await dailySnapshotName(repo, at);
    const deleted = await deletedSnapshotName(repo, at);
    expect(daily).toMatch(/^bk--[0-9a-f]{16}--20261208$/);
    expect(deleted).toMatch(/^bk--[0-9a-f]{16}--del-20261208173005$/);
    // Its own generation: a repository made again under the name has
    // snapshots of its own.
    expect(await dailySnapshotName({ ...repo, generation: "g2" }, at)).not.toBe(
      daily,
    );
    expect(parseSnapshot(daily, describeSnapshot(repo))).toEqual({
      name: daily,
      kind: "daily",
      takenAt: "2026-12-08T00:00:00Z",
      of: { repo: "greg/hello", storage: "greg--hello", generation: "g1" },
    });
    expect(parseSnapshot(deleted)?.takenAt).toBe("2026-12-08T17:30:05Z");
    expect(parseSnapshot(deleted, "not json")?.of).toBeNull();
    // A repository's storage has one run of hyphens: never a snapshot.
    for (const name of [
      "bk-greg--hello-20261208",
      "bk--x--20261208",
      daily.slice(4),
    ])
      expect(parseSnapshot(name)).toBeNull();
    expect(isDrillCopy(drillCopyName())).toBe(true);
    expect(parseSnapshot(drillCopyName())).toBeNull();
  });

  it("picks the newest and others for a drill, and runs at 03:17", () => {
    const snaps = ["a", "b", "c", "d"].map((source) =>
      parseSnapshot(`bk--${source.repeat(16)}--20261208`)!,
    );
    expect(drillSample([])).toEqual([]);
    const picked = drillSample(snaps, 3, () => 0);
    expect(picked.map((s) => s.name.slice(4, 5))).toEqual(["a", "b", "c"]);
    expect(drillSample(snaps.slice(0, 1), 3)).toHaveLength(1);
    const day = new Date("2026-12-08T03:17:40Z");
    expect(maintenanceDue(day, null)).toBe(true);
    expect(maintenanceDue(new Date("2026-12-08T03:18:00Z"), null)).toBe(false);
    // Caught up at minute 17 of a later hour while the report is old.
    const last = {
      at: "2026-12-06T03:17:00Z",
      ok: true,
      snapshots: 1,
      pruned: 0,
      checked: [],
      ms: 1,
    };
    expect(maintenanceDue(new Date("2026-12-08T09:17:00Z"), last)).toBe(true);
    expect(
      maintenanceDue(new Date("2026-12-08T09:17:00Z"), {
        ...last,
        at: "2026-12-08T03:17:00Z",
      }),
    ).toBe(false);
  });

  it("says how backups stand", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    expect(backupStatus(null, now).state).toBe("pending");
    const report = {
      at: "2026-12-08T03:17:00Z",
      ok: true,
      snapshots: 4,
      pruned: 0,
      checked: [{ snapshot: "s", ok: true, refs: 2, ms: 10 }],
      ms: 20,
    };
    expect(backupStatus(report, now).state).toBe("operational");
    expect(backupStatus({ ...report, ok: false }, now).state).toBe("degraded");
    // Two days without a drill.
    expect(backupStatus(report, new Date("2026-12-10T12:00:00Z")).state).toBe(
      "degraded",
    );
    expect(worst(["operational", "down", "degraded"])).toBe("down");
    expect(worst([])).toBe("operational");
  });
});

describe("git snapshots", () => {
  it("are taken after a push and before a delete, and restore", async () => {
    const owner = await createUser();
    const name = await pushedRepo(owner);
    const daily = await waitFor(async () => {
      const found = (await snapshotsOf(`${owner.login}/${name}`)).find(
        (s) => s.kind === "daily",
      );
      return found?.name;
    });
    expect(await waitForFork(env.ARTIFACTS, daily, 20_000)).toBe(true);
    {
      using snapshot = await env.ARTIFACTS.get(daily);
      const info = await snapshot.info();
      expect(info.readOnly).toBe(true);
    }

    // Only a site administrator may delete without a snapshot.
    expect(
      (
        await call(
          "DELETE",
          `/api/repos/${owner.login}/${name}?snapshot=skip`,
          { token: owner.token },
        )
      ).status,
    ).toBe(403);

    // Deleting keeps the last state.
    const deleted = await call("DELETE", `/api/repos/${owner.login}/${name}`, {
      token: owner.token,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    const listed = await snapshotsOf(`${owner.login}/${name}`);
    const last = listed.find((s) => s.kind === "deleted");
    expect(last).toBeDefined();
    expect(last!.of?.repo).toBe(`${owner.login}/${name}`);
    expect(listed.some((s) => s.name === daily)).toBe(true);

    // Restored as a new repository, private, with the files it had.
    const restored = await call("POST", "/api/admin/backups/restore", {
      ...admin,
      body: { snapshot: last!.name, owner: owner.login, name: `${name}-back` },
    });
    expect(restored.status, await restored.clone().text()).toBe(202);
    expect(((await restored.json()) as { visibility: string }).visibility).toBe(
      "private",
    );
    const readme = await waitFor(async () => {
      const file = await call(
        "GET",
        `/api/repos/${owner.login}/${name}-back/contents/README.md`,
        { token: owner.token },
      );
      return file.status === 200 ? file.text() : undefined;
    });
    expect(readme).toBe("kept\n");
    // A restored repository takes pushes.
    const view = (await (
      await call("GET", `/api/repos/${owner.login}/${name}-back`, {
        token: owner.token,
      })
    ).json()) as { state: string };
    expect(view.state).toBe("active");

    // Refused: no such snapshot, a taken name, not an administrator.
    expect(
      (
        await call("POST", "/api/admin/backups/restore", {
          ...admin,
          body: {
            snapshot: "bk--0000000000000000--20261208",
            owner: owner.login,
            name: "x",
          },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("POST", "/api/admin/backups/restore", {
          ...admin,
          body: {
            snapshot: last!.name,
            owner: owner.login,
            name: `${name}-back`,
          },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("POST", "/api/admin/backups/restore", {
          ...admin,
          body: { snapshot: "not-one", owner: owner.login, name: "y" },
        })
      ).status,
    ).toBe(422);
    expect(
      (await call("GET", "/api/admin/backups", { token: owner.token })).status,
    ).toBe(403);
  });

  it("are drilled: restored, compared, pruned", async () => {
    const owner = await createUser();
    const name = await pushedRepo(owner);
    const repo = `${owner.login}/${name}`;
    const daily = await waitFor(async () => (await snapshotsOf(repo))[0]?.name);
    expect(await waitForFork(env.ARTIFACTS, daily, 20_000)).toBe(true);

    // This repository's snapshots only: other test files take theirs.
    const ran = await call(
      "POST",
      `/api/admin/backups/drill?repo=${repo}`,
      admin,
    );
    expect(ran.status).toBe(200);
    const report = (await ran.json()) as {
      ok: boolean;
      pruned: number;
      checked: { snapshot: string; ok: boolean; refs: number }[];
    };
    expect(report.checked.map((check) => check.snapshot)).toEqual([daily]);
    for (const check of report.checked) {
      expect(check.ok, JSON.stringify(check)).toBe(true);
      expect(check.refs).toBeGreaterThan(0);
    }
    expect(report.ok).toBe(true);
    expect(report.pruned).toBe(0);
    expect(await exists(daily)).toBe(true);

    // One past its keep goes; one inside it stays.
    const old = `bk--${"0123456789abcdef"}--${new Date(
      Date.now() - (BACKUP_DAYS + 2) * 24 * 60 * 60 * 1000,
    )
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, "")}`;
    {
      using source = await env.ARTIFACTS.get(`${owner.login}--${name}`);
      await source.fork(old, { readOnly: true, defaultBranchOnly: false });
    }
    expect(await waitForFork(env.ARTIFACTS, old, 20_000)).toBe(true);
    const removed = await pruneSnapshots(
      env.ARTIFACTS,
      [parseSnapshot(old)!, parseSnapshot(daily)!],
      requestLogger("test"),
    );
    expect(removed).toBe(1);
    expect(await exists(old)).toBe(false);
    expect(await exists(daily)).toBe(true);
    // A drill copy is recognised for cleaning up.
    expect(isDrillCopy(drillCopyName())).toBe(true);

    // The status page reports the drill.
    forgetStatus();
    const status = await call("GET", "/api/status");
    expect(status.status).toBe(200);
    const body = (await status.json()) as {
      state: string;
      parts: { id: string; state: string }[];
      backups: { state: string; lastDrillAt: string | null };
    };
    expect(body.parts.map((part) => part.id)).toEqual([
      "web",
      "catalog",
      "git",
      "ci",
      "search",
      "files",
    ]);
    expect(["operational", "degraded", "pending"]).toContain(
      body.backups.state,
    );
    expect(body.backups).not.toHaveProperty("snapshots");
  });
});
