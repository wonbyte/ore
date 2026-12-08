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
  drillCopyName,
  isDrillCopy,
  parseSnapshot,
  waitForFork,
} from "../src/backup/git";
import { drillSample, isMaintenanceMinute } from "../src/backup/drill";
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

const admin = { admin: true } as const;

describe("snapshot names", () => {
  it("cannot be any repository's storage, and read back", () => {
    const at = new Date("2026-12-08T17:30:05Z");
    const daily = dailySnapshotName("greg--hello", at);
    const deleted = deletedSnapshotName("greg--hello", at);
    expect(daily).toBe("bk--greg--hello--20261208");
    expect(deleted).toBe("bk--greg--hello--del-20261208173005");
    expect(parseSnapshot(daily)).toEqual({
      name: daily,
      source: "greg--hello",
      kind: "daily",
      takenAt: "2026-12-08T00:00:00Z",
    });
    expect(parseSnapshot(deleted)?.takenAt).toBe("2026-12-08T17:30:05Z");
    // A repository's storage has one run of hyphens: never a snapshot.
    for (const name of ["bk-greg--hello-20261208", "bk--x", "greg--hello"])
      expect(parseSnapshot(name)).toBeNull();
    expect(isDrillCopy(drillCopyName())).toBe(true);
    expect(parseSnapshot(drillCopyName())).toBeNull();
  });

  it("picks the newest and others for a drill, and runs at 03:17", () => {
    const snaps = ["a", "b", "c", "d"].map(
      (source) => parseSnapshot(`bk--${source}--20261208`)!,
    );
    expect(drillSample([])).toEqual([]);
    const picked = drillSample(snaps, 3, () => 0);
    expect(picked.map((s) => s.source)).toEqual(["a", "b", "c"]);
    expect(drillSample(snaps.slice(0, 1), 3)).toHaveLength(1);
    expect(isMaintenanceMinute(new Date("2026-12-08T03:17:40Z"))).toBe(true);
    expect(isMaintenanceMinute(new Date("2026-12-08T03:18:00Z"))).toBe(false);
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
    expect(
      backupStatus(report, new Date("2026-12-10T12:00:00Z")).state,
    ).toBe("degraded");
    expect(worst(["operational", "down", "degraded"])).toBe("down");
    expect(worst([])).toBe("operational");
  });
});

describe("git snapshots", () => {
  it("are taken after a push and before a delete, and restore", async () => {
    const owner = await createUser();
    const name = await pushedRepo(owner);
    const storage = `${owner.login}--${name}`;
    const daily = dailySnapshotName(storage, new Date());
    await waitFor(async () => ((await exists(daily)) ? true : undefined));
    expect(await waitForFork(env.ARTIFACTS, daily, 20_000)).toBe(true);
    {
      using snapshot = await env.ARTIFACTS.get(daily);
      const info = await snapshot.info();
      expect(info.readOnly).toBe(true);
    }

    // Deleting keeps the last state.
    const deleted = await call("DELETE", `/api/repos/${owner.login}/${name}`, {
      token: owner.token,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    const listed = (await (
      await call(
        "GET",
        `/api/admin/backups?repo=${owner.login}/${name}`,
        admin,
      )
    ).json()) as { snapshots: { name: string; kind: string }[] };
    const last = listed.snapshots.find((s) => s.kind === "deleted");
    expect(last).toBeDefined();
    expect(listed.snapshots.some((s) => s.name === daily)).toBe(true);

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
            snapshot: "bk--nobody--here--20261208",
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

  it("are drilled daily: restored, compared, pruned", async () => {
    const owner = await createUser();
    const name = await pushedRepo(owner);
    const storage = `${owner.login}--${name}`;
    const daily = dailySnapshotName(storage, new Date());
    await waitFor(async () => ((await exists(daily)) ? true : undefined));
    // One past its keep, and a copy an earlier drill left behind.
    const old = dailySnapshotName(
      storage,
      new Date(Date.now() - (BACKUP_DAYS + 2) * 24 * 60 * 60 * 1000),
    );
    const leftover = drillCopyName();
    {
      using source = await env.ARTIFACTS.get(storage);
      await source.fork(old, { readOnly: true, defaultBranchOnly: false });
      await source.fork(leftover, { readOnly: true });
    }
    expect(await waitForFork(env.ARTIFACTS, old, 20_000)).toBe(true);
    expect(await waitForFork(env.ARTIFACTS, leftover, 20_000)).toBe(true);

    const ran = await call("POST", "/api/admin/backups/drill", admin);
    expect(ran.status).toBe(200);
    const report = (await ran.json()) as {
      ok: boolean;
      pruned: number;
      checked: { snapshot: string; ok: boolean; refs: number }[];
    };
    expect(report.checked.length).toBeGreaterThan(0);
    for (const check of report.checked) {
      expect(check.ok, JSON.stringify(check)).toBe(true);
      expect(check.refs).toBeGreaterThan(0);
    }
    expect(report.ok).toBe(true);
    expect(report.pruned).toBeGreaterThanOrEqual(1);
    expect(await exists(old)).toBe(false);
    expect(await exists(leftover)).toBe(false);
    expect(await exists(daily)).toBe(true);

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
    expect(body.backups.lastDrillAt).not.toBeNull();
    expect(["operational", "degraded"]).toContain(body.backups.state);
  });
});
