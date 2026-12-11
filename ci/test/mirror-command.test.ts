// The mirror step's command (src/ci/mirror.ts), run for real: a local bare
// repository stands in for Artifacts and another for the mirror. The
// headers it sends are ignored for local paths, so this checks what the
// command pushes, not how it authenticates.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mirrorCommand, mirrorUrlProblem } from "../../src/ci/mirror-command";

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

// A source with main, topic and tag v1; a mirror that already has main at
// an older commit, a stale branch and a branch only the mirror has.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "mt-"));
  dirs.push(root);
  const work = join(root, "work");
  const source = join(root, "source.git");
  const mirror = join(root, "mirror.git");
  git(root, "init", "-q", "-b", "main", work);
  git(work, "commit", "-q", "--allow-empty", "-m", "one");
  const one = git(work, "rev-parse", "HEAD").trim();
  git(root, "init", "-q", "--bare", mirror);
  git(work, "push", "-q", mirror, "main:main", "main:stale", "main:bot-only");
  git(work, "commit", "-q", "--allow-empty", "-m", "two");
  git(work, "branch", "topic");
  git(work, "tag", "v1");
  git(root, "init", "-q", "--bare", source);
  git(work, "push", "-q", source, "main", "topic", "v1");
  return { root, work, source, mirror, one };
}

function run(command: string, source: string, cwd: string) {
  return spawnSync("sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ARTIFACTS_REMOTE: source,
      ARTIFACTS_TOKEN: "artifacts-token",
      MIRROR_TOKEN: "mirror-token",
    },
  });
}

describe("the mirror command", () => {
  it("copies branches and tags, deletes what the pushes deleted, keeps mirror-only refs", () => {
    const { root, source, mirror, work, one } = setup();
    // The command clones into /tmp/ore-mirror; point it at this test's own
    // directory instead so tests cannot collide.
    const command = mirrorCommand(mirror, "MIRROR_TOKEN", [
      { ref: "refs/heads/stale", before: one },
    ]).replaceAll("/tmp/ore-mirror", join(root, "clone"));
    const result = run(command, source, root);
    expect(result.status, result.stderr).toBe(0);
    expect(refs(mirror)).toEqual([
      "refs/heads/bot-only",
      "refs/heads/main",
      "refs/heads/topic",
      "refs/tags/v1",
    ]);
    expect(git(mirror, "rev-parse", "main").trim()).toBe(
      git(work, "rev-parse", "main").trim(),
    );
  });

  it("never forces: a branch or tag that differs on the mirror is left, the rest copied, and the step fails", () => {
    const { root, source, mirror, work, one } = setup();
    // Commits made on the mirror itself: main moved on, and a tag v1 at
    // another commit.
    const other = join(root, "other");
    git(root, "clone", "-q", "-b", "main", mirror, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "mirror-only");
    git(other, "tag", "v1");
    git(other, "push", "-q", "origin", "main", "v1");
    const mirrorMain = git(mirror, "rev-parse", "main").trim();
    const mirrorTag = git(mirror, "rev-parse", "v1").trim();
    const command = mirrorCommand(mirror, "MIRROR_TOKEN", [
      { ref: "refs/heads/stale", before: one },
    ]).replaceAll("/tmp/ore-mirror", join(root, "clone"));
    const result = run(command, source, root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/left as they are/);
    expect(result.stdout).toMatch(/refs\/heads\/main/);
    // Nothing made on the mirror is lost.
    expect(git(mirror, "rev-parse", "main").trim()).toBe(mirrorMain);
    expect(git(mirror, "rev-parse", "v1").trim()).toBe(mirrorTag);
    // The rest went through.
    expect(git(mirror, "rev-parse", "topic").trim()).toBe(
      git(work, "rev-parse", "topic").trim(),
    );
    expect(refs(mirror)).not.toContain("refs/heads/stale");
  });

  it("deletes a ref only while it is where ore had it, and tolerates one the mirror never had", () => {
    const { root, source, mirror, work } = setup();
    const two = git(work, "rev-parse", "HEAD").trim();
    // On ore, stale was at "two" when deleted; the mirror still has "one".
    const command = mirrorCommand(mirror, "MIRROR_TOKEN", [
      { ref: "refs/heads/stale", before: two },
      { ref: "refs/heads/never-there", before: two },
    ]).replaceAll("/tmp/ore-mirror", join(root, "clone"));
    const result = run(command, source, root);
    expect(result.status, result.stderr).toBe(0);
    expect(refs(mirror)).toContain("refs/heads/stale");
    expect(result.stdout).toMatch(/refs\/heads\/stale was not deleted/);
  });

  it("treats a hostile deleted ref name as data, not shell", () => {
    const { root, source, mirror } = setup();
    const marker = join(root, "pwned");
    // Valid per git check-ref-format, and full of shell syntax.
    const hostile = `refs/heads/x$(touch${"${IFS}"}${marker})';touch${"${IFS}"}${marker};'"\`touch${"${IFS}"}${marker}\``;
    const command = mirrorCommand(mirror, "MIRROR_TOKEN", [
      { ref: hostile, before: "0".repeat(40) },
    ]).replaceAll("/tmp/ore-mirror", join(root, "clone"));
    const result = run(command, source, root);
    expect(result.status, result.stderr).toBe(0);
    expect(spawnSync("test", ["-e", marker]).status).not.toBe(0);
  });

  it("never puts a token in the command text", () => {
    const command = mirrorCommand(
      "https://github.com/wonbyte/ore.git",
      "GITHUB_MIRROR_TOKEN",
      [],
    );
    expect(command).toContain('"$GITHUB_MIRROR_TOKEN"');
    expect(command).toContain("Bearer $ARTIFACTS_TOKEN");
    expect(command).not.toMatch(/https:\/\/[^'\s]*@/);
  });
});

describe("mirror URLs", () => {
  it("accept plain https remotes and refuse the rest", () => {
    expect(mirrorUrlProblem("https://github.com/wonbyte/ore.git")).toBeNull();
    expect(mirrorUrlProblem("http://github.com/wonbyte/ore.git")).toMatch(
      /https/,
    );
    expect(mirrorUrlProblem("https://user:pass@github.com/x.git")).toMatch(
      /credentials/,
    );
    expect(mirrorUrlProblem("https://github.com/x.git?a=1")).toMatch(/query/);
    expect(mirrorUrlProblem("https://github.com/x';rm -rf ~;'.git")).toMatch(
      /characters/,
    );
    expect(mirrorUrlProblem("not a url")).toMatch(/https/);
  });
});
