// Secret scanning: the detectors, the scan of a change's added lines, and
// end to end inside workerd: a push that adds a credential is reverted and
// told where it is and how to allow it; once allowed, the same push lands.
//
// Every credential here is assembled at run time from pieces, so no file
// in this repository holds one in a shape a scanner (ore's own included)
// would refuse.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { artifactsRepoName } from "../src/catalog/model";
import {
  fingerprintOf,
  isPlaceholder,
  scanLines,
  type AddedLine,
} from "../src/git/secrets";
import { scanFile } from "../src/git/secretscan";
import { decodeText, PktReader } from "../src/pktline";
import { basic, BASE, call, createRepo, createUser } from "./helpers/api";
import {
  blob,
  commit,
  gitObject,
  simpleCommit,
  tree,
  type GitObject,
} from "./helpers/git-objects";
import {
  pushBody,
  withReportNamingNoRef,
  ZERO,
  type PushCommand,
} from "./helpers/push";

// A GitHub token's shape, with varied characters so it is no placeholder.
const GITHUB = ["gh", "p_", "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY3zA5"].join("");
const AWS = ["AK", "IA", "QW3ER5TY7UI2OP4A"].join("");
const KEY_HEADER = ["-----BEGIN ", "RSA PRIVATE", " KEY-----"].join("");

const lines = (...texts: string[]): AddedLine[] =>
  texts.map((text, index) => ({ number: index + 1, text }));
const encode = (text: string) => new TextEncoder().encode(text);

describe("detectors", () => {
  it("finds credentials and names the kind, file, line and fingerprint", async () => {
    const findings = await scanLines(
      "config/app.env",
      lines("NAME=ore", `GITHUB_TOKEN=${GITHUB}`, `AWS_KEY="${AWS}"`),
    );
    expect(findings).toEqual([
      {
        kind: "github_token",
        label: "GitHub token",
        path: "config/app.env",
        line: 2,
        fingerprint: await fingerprintOf(GITHUB),
      },
      {
        kind: "aws_access_key",
        label: "AWS access key",
        path: "config/app.env",
        line: 3,
        fingerprint: await fingerprintOf(AWS),
      },
    ]);
    expect(findings[0]?.fingerprint).toMatch(/^[0-9a-f]{20}$/);
    // The finding never carries the credential.
    expect(JSON.stringify(findings)).not.toContain(GITHUB);
  });

  it("passes over placeholders and matches inside longer words", async () => {
    expect(isPlaceholder("github_token", `gh${"p_"}${"x".repeat(36)}`)).toBe(
      true,
    );
    expect(
      isPlaceholder("aws_access_key", ["AKIA", "IOSFODNN7EXAMPLE"].join("")),
    ).toBe(true);
    expect(isPlaceholder("github_token", GITHUB)).toBe(false);
    expect(
      await scanLines(
        "a.txt",
        lines(
          `token: gh${"p_"}${"x".repeat(36)}`,
          `prefix${GITHUB.slice(0, 20)}`,
          `key=AKIA${"A".repeat(16)}`,
        ),
      ),
    ).toEqual([]);
  });

  it("tells private keys apart by their whole block, and reports each secret once", async () => {
    const END = ["-----END ", "RSA PRIVATE", " KEY-----"].join("");
    // Keys of one format share their first lines: only the rest differs.
    const key = (body: string) => [
      KEY_HEADER,
      "b3BlbnNzaC1rZXktdjEAAAAA",
      body,
      END,
    ];
    const one = key("MIIEowIBAAKCAQEAone");
    const two = key("MIIEowIBAAKCAQEAtwo");
    const first = await scanLines("id_rsa", lines(...one), one);
    const second = await scanLines("id_rsa", lines(...two), two);
    expect(first).toHaveLength(1);
    expect(first[0]?.kind).toBe("private_key");
    expect(first[0]?.fingerprint).not.toBe(second[0]?.fingerprint);
    expect(
      await scanLines("a", lines(`a=${GITHUB}`, `b=${GITHUB}`)),
    ).toHaveLength(1);
    // An allowed fingerprint is passed over.
    expect(
      await scanLines(
        "a",
        lines(`a=${GITHUB}`),
        [],
        new Set([await fingerprintOf(GITHUB)]),
      ),
    ).toEqual([]);
  });
});

describe("scanFile", () => {
  it("scans only the lines the change adds", async () => {
    const before = encode(`one\nold=${GITHUB}\n`);
    const after = encode(`one\nold=${GITHUB}\nnew=${AWS}\n`);
    expect(
      (await scanFile("f", after, before)).map((finding) => finding.kind),
    ).toEqual(["aws_access_key"]);
    // A new file: every line.
    expect(await scanFile("f", after, null)).toHaveLength(2);
    // A key swapped in under an old header is found from its header.
    const END = ["-----END ", "RSA PRIVATE", " KEY-----"].join("");
    const swapped = await scanFile(
      "server.key",
      encode(`${KEY_HEADER}\nMIIEnewkeybody\n${END}\n`),
      encode(`${KEY_HEADER}\nMIIEoldkeybody\n${END}\n`),
    );
    expect(swapped.map((finding) => [finding.kind, finding.line])).toEqual([
      ["private_key", 1],
    ]);
    // Binary files hold no lines.
    expect(
      await scanFile("f", new Uint8Array([0, 1, 2, ...encode(GITHUB)]), null),
    ).toEqual([]);
  });
});

// The status report and the messages (band 2) of a side-band response.
async function pushResponse(response: Response) {
  const reader = new PktReader(response.body as ReadableStream<Uint8Array>);
  const report: Uint8Array[] = [];
  let messages = "";
  for (;;) {
    const pkt = await reader.next();
    if (pkt.kind === "eof") break;
    if (pkt.kind !== "data") continue;
    if (pkt.payload[0] === 1) report.push(pkt.payload.subarray(1));
    else if (pkt.payload[0] === 2)
      messages += decodeText(pkt.payload.subarray(1));
  }
  const inner = new PktReader(new Blob(report).stream());
  const lines: string[] = [];
  for (;;) {
    const pkt = await inner.next();
    if (pkt.kind === "eof" || pkt.kind === "flush") break;
    if (pkt.kind === "data")
      lines.push(decodeText(pkt.payload).replace(/\n$/, ""));
  }
  return { status: response.status, lines, messages };
}

async function push(
  owner: string,
  name: string,
  token: string,
  commands: PushCommand[],
  objects: GitObject[],
) {
  return pushResponse(
    await call("POST", `/${owner}/${name}.git/git-receive-pack`, {
      headers: {
        authorization: basic(token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(commands, objects),
    }),
  );
}

async function headOf(owner: string, name: string, branch: string) {
  using repo = await env.ARTIFACTS.get(artifactsRepoName(owner, name));
  return (await repo.log({ ref: branch, limit: 1 }))[0]?.hash ?? null;
}

describe("secret scanning on push", () => {
  it("reverts a push that adds a credential, then lets it land once a writer allows it", async () => {
    const owner = await createUser();
    const writer = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    await call("PUT", `${path}/collaborators/${writer.login}`, {
      token: owner.token,
      body: { role: "write" },
    });
    const first = await simpleCommit("README.md", "hello\n", "first");
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
          first.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);

    const leak = await simpleCommit(
      "README.md",
      `hello\ntoken = "${GITHUB}"\n`,
      "add config",
      first.commitOid,
    );
    const command = {
      ref: "refs/heads/main",
      oldOid: first.commitOid,
      newOid: leak.commitOid,
    };
    const fingerprint = await fingerprintOf(GITHUB);
    const refused = await push(
      owner.login,
      name,
      writer.token,
      [command],
      leak.objects,
    );
    expect(refused.status).toBe(200);
    expect(refused.lines[0]).toBe("unpack ok");
    expect(refused.lines[1]).toBe(
      `ng refs/heads/main secret found: GitHub token in README.md:2; remove it, or allow it at ${BASE}/${owner.login}/${name}/security?allow=${fingerprint}`,
    );
    expect(refused.messages).toContain("ore: this push adds a secret");
    expect(refused.messages).toContain(
      `GitHub token in README.md:2 (${fingerprint})`,
    );
    expect(refused.messages).not.toContain(GITHUB);
    expect(await headOf(owner.login, name, "main")).toBe(first.commitOid);

    // A new branch carrying it is refused too: it is compared with main.
    const branch = await push(
      owner.login,
      name,
      writer.token,
      [{ ref: "refs/heads/leak", oldOid: ZERO, newOid: leak.commitOid }],
      leak.objects,
    );
    expect(branch.lines[1]).toMatch(/^ng refs\/heads\/leak secret found/);

    // Allowing needs a reason, and the fingerprint as printed.
    expect(
      (
        await call("POST", `${path}/secret-scanning/allowed`, {
          token: writer.token,
          body: { fingerprint, reason: " " },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call("POST", `${path}/secret-scanning/allowed`, {
          token: writer.token,
          body: { fingerprint: "nope", reason: "fixture" },
        })
      ).status,
    ).toBe(422);
    const allowed = await call("POST", `${path}/secret-scanning/allowed`, {
      token: writer.token,
      body: {
        fingerprint,
        reason: "test fixture, revoked",
        kind: "github_token",
        path: "README.md",
      },
    });
    expect(allowed.status).toBe(201);
    expect(
      (await push(owner.login, name, writer.token, [command], leak.objects))
        .lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);

    const settings = await call("GET", `${path}/secret-scanning`, {
      token: writer.token,
    });
    expect(await settings.json()).toMatchObject({
      enabled: true,
      admin: false,
      allowed: [
        {
          fingerprint,
          kind: "github_token",
          path: "README.md",
          by: writer.login,
          reason: "test fixture, revoked",
        },
      ],
    });
    // Revoking and turning scanning off are an admin's.
    expect(
      (
        await call("DELETE", `${path}/secret-scanning/allowed/${fingerprint}`, {
          token: writer.token,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("PUT", `${path}/secret-scanning`, {
          token: writer.token,
          body: { enabled: false },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("DELETE", `${path}/secret-scanning/allowed/${fingerprint}`, {
          token: owner.token,
        })
      ).status,
    ).toBe(204);
  });

  it("scans and reverts a ref the storage's report does not name", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await simpleCommit("README.md", "hello\n", "first");
    await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
      first.objects,
    );
    const leak = await simpleCommit(
      "README.md",
      `hello\n${AWS}\n`,
      "leak",
      first.commitOid,
    );
    const result = await withReportNamingNoRef(() =>
      push(
        owner.login,
        name,
        owner.token,
        [
          {
            ref: "refs/heads/main",
            oldOid: first.commitOid,
            newOid: leak.commitOid,
          },
        ],
        leak.objects,
      ),
    );
    expect(result.lines[1]).toMatch(
      /^ng refs\/heads\/main secret found: AWS access key in README\.md:2;/,
    );
    expect(result.lines[1]).not.toContain("WARNING");
    expect(await headOf(owner.login, name, "main")).toBe(first.commitOid);
  });

  it("scans only the commits a push adds, not history a ref already reached", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    // main's history once held a key-like fixture, since removed; it was
    // pushed while scanning was off.
    const scanning = async (enabled: boolean) =>
      expect(
        (
          await call("PUT", `${path}/secret-scanning`, {
            token: owner.token,
            body: { enabled },
          })
        ).status,
      ).toBeLessThan(300);
    const first = await simpleCommit("README.md", "hello\n", "first");
    const fixture = await simpleCommit(
      "README.md",
      `hello\n${AWS}\n`,
      "add fixture",
      first.commitOid,
    );
    const removed = await simpleCommit(
      "README.md",
      "hello\n",
      "remove fixture",
      fixture.commitOid,
    );
    await scanning(false);
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: removed.commitOid }],
          [...first.objects, ...fixture.objects, ...removed.objects],
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);
    await scanning(true);

    // A new branch at a commit main already reaches adds nothing.
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            {
              ref: "refs/heads/old-work",
              oldOid: ZERO,
              newOid: fixture.commitOid,
            },
          ],
          [],
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/old-work"]);
    // Nor does moving a branch to such a commit.
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/heads/topic", oldOid: ZERO, newOid: first.commitOid }],
          [],
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/topic"]);
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [
            {
              ref: "refs/heads/topic",
              oldOid: first.commitOid,
              newOid: fixture.commitOid,
            },
          ],
          [],
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/topic"]);

    // A new branch whose new commit adds a key is still refused.
    const leak = await simpleCommit(
      "README.md",
      `hello\ntoken = "${GITHUB}"\n`,
      "leak",
      removed.commitOid,
    );
    const refused = await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/leak", oldOid: ZERO, newOid: leak.commitOid }],
      leak.objects,
    );
    expect(refused.lines[1]).toMatch(
      /^ng refs\/heads\/leak secret found: GitHub token in README\.md:2;/,
    );
    // And one on top of the old commit is scanned for its own change only.
    const onOld = await simpleCommit(
      "NOTES.md",
      "notes\n",
      "notes",
      fixture.commitOid,
    );
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/heads/notes", oldOid: ZERO, newOid: onOld.commitOid }],
          onOld.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/notes"]);
  });

  it("scans an annotated tag as its commit", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await simpleCommit("README.md", "hello\n", "first");
    await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
      first.objects,
    );
    const leak = await simpleCommit(
      "README.md",
      `hello\n${AWS}\n`,
      "leak",
      first.commitOid,
    );
    const tag = await gitObject(
      "tag",
      new TextEncoder().encode(
        `object ${leak.commitOid}\ntype commit\ntag v1\ntagger T <t@example.com> 1700000000 +0000\n\nv1\n`,
      ),
    );
    const result = await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/tags/v1", oldOid: ZERO, newOid: tag.oid }],
      [tag, ...leak.objects],
    );
    expect(result.lines[1]).toMatch(
      /^ng refs\/tags\/v1 secret found: AWS access key in README\.md:2;/,
    );
  });

  it("does not count allowed findings against the bound", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    await call("POST", `${path}/secret-scanning/allowed`, {
      token: owner.token,
      body: { fingerprint: await fingerprintOf(GITHUB), reason: "fixture" },
    });
    // 25 files holding the allowed fixture, then a real key.
    const files = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        blob(`token${index} = ${GITHUB}\n`),
      ),
    );
    const key = await blob(`${AWS}\n`);
    const root = await tree([
      ...files.map((file, index) => ({
        mode: "100644" as const,
        name: `f${String(index).padStart(2, "0")}.txt`,
        oid: file.oid,
      })),
      { mode: "100644" as const, name: "z.txt", oid: key.oid },
    ]);
    const head = await commit({ tree: root.oid, message: "many" });
    const result = await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid }],
      [head, root, ...files, key],
    );
    expect(result.lines[1]).toMatch(
      /^ng refs\/heads\/main secret found: AWS access key in z\.txt:1;/,
    );
    // Allowing it again keeps the allowance as it was.
    const again = await call("POST", `${path}/secret-scanning/allowed`, {
      token: owner.token,
      body: { fingerprint: await fingerprintOf(GITHUB), reason: "other" },
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ reason: "fixture" });
  });

  it("lets everything through when an admin turns it off", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const path = `/api/repos/${owner.login}/${name}`;
    const off = await call("PUT", `${path}/secret-scanning`, {
      token: owner.token,
      body: { enabled: false },
    });
    expect(await off.json()).toEqual({ enabled: false });
    const leak = await simpleCommit("key.txt", `${AWS}\n`, "key");
    expect(
      (
        await push(
          owner.login,
          name,
          owner.token,
          [{ ref: "refs/heads/main", oldOid: ZERO, newOid: leak.commitOid }],
          leak.objects,
        )
      ).lines,
    ).toEqual(["unpack ok", "ok refs/heads/main"]);
    expect(
      await (
        await call("GET", `${path}/secret-scanning`, { token: owner.token })
      ).json(),
    ).toMatchObject({ enabled: false, disabledBy: owner.login, admin: true });
  });

  it("refuses a browser edit that adds a credential", async () => {
    const owner = await createUser();
    const name = await createRepo(owner);
    const first = await simpleCommit("README.md", "hello\n", "first");
    await push(
      owner.login,
      name,
      owner.token,
      [{ ref: "refs/heads/main", oldOid: ZERO, newOid: first.commitOid }],
      first.objects,
    );
    const response = await call(
      "PUT",
      `/api/repos/${owner.login}/${name}/contents/config.env`,
      { token: owner.token, body: { content: `KEY=${AWS}\n` } },
    );
    expect(response.status).toBe(422);
    const { reason } = (await response.json()) as { reason: string };
    expect(reason).toMatch(
      /^secret found: AWS access key in config\.env:1; remove it, or allow it at /,
    );
    expect(await headOf(owner.login, name, "main")).toBe(first.commitOid);
  });
});
