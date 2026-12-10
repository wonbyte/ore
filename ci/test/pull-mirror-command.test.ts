// The pull mirror step's command (src/ci/pullmirror.ts), run for real: a
// local bare repository stands in for the remote and another for ore. The
// headers it sends are ignored for local paths, so this checks what the
// command pushes, not how it authenticates.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PULL_MIRROR_TOKEN,
  pullMirrorCommand,
} from "../../src/ci/mirror-command";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

function refs(bare: string): string[] {
  return git(bare, "for-each-ref", "--format=%(refname)")
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
}

// A remote with main, topic and tag v1; ore with main at an older commit
// and a branch only ore has.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "pm-"));
  dirs.push(root);
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const ore = join(root, "ore.git");
  git(root, "init", "-q", "-b", "main", work);
  git(work, "commit", "-q", "--allow-empty", "-m", "one");
  git(root, "init", "-q", "--bare", ore);
  git(work, "push", "-q", ore, "main:main", "main:ore-only");
  git(work, "commit", "-q", "--allow-empty", "-m", "two");
  git(work, "branch", "topic");
  git(work, "tag", "v1");
  git(root, "init", "-q", "--bare", remote);
  git(work, "push", "-q", remote, "main", "topic", "v1");
  return { root, work, remote, ore };
}

function run(command: string, root: string) {
  return spawnSync(
    "sh",
    ["-c", command.replaceAll("/tmp/ore-pull", join(root, "clone"))],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        [PULL_MIRROR_TOKEN]: "ore-token",
        REMOTE_TOKEN: "remote-token",
      },
    },
  );
}

describe("the pull mirror command", () => {
  it("brings ore's branches and tags up to the remote's and keeps ore's own", () => {
    const { root, work, remote, ore } = setup();
    const result = run(pullMirrorCommand(remote, ore, undefined), root);
    expect(result.status, result.stderr).toBe(0);
    expect(refs(ore)).toEqual([
      "refs/heads/main",
      "refs/heads/ore-only",
      "refs/heads/topic",
      "refs/tags/v1",
    ]);
    expect(git(ore, "rev-parse", "main").trim()).toBe(
      git(work, "rev-parse", "main").trim(),
    );
  });

  it("never overwrites a branch that moved on ore, and fails naming it", () => {
    const { root, work, remote, ore } = setup();
    // ore's main gets a commit of its own.
    const other = join(root, "other");
    git(root, "clone", "-q", "-b", "main", ore, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "ore's own");
    git(other, "push", "-q", "origin", "main");
    const before = git(ore, "rev-parse", "main").trim();

    const result = run(pullMirrorCommand(remote, ore, "REMOTE_TOKEN"), root);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("refs/heads/main");
    expect(git(ore, "rev-parse", "main").trim()).toBe(before);
    expect(git(ore, "rev-parse", "main").trim()).not.toBe(
      git(work, "rev-parse", "main").trim(),
    );
  });

  it("never puts a token in the command text", () => {
    const command = pullMirrorCommand(
      "https://github.com/example/project.git",
      "https://git.example.com/example/project.git",
      "GITHUB_TOKEN",
    );
    expect(command).toContain('"$GITHUB_TOKEN"');
    expect(command).toContain(`Bearer $${PULL_MIRROR_TOKEN}`);
    expect(command).not.toContain("+refs/");
  });
});
