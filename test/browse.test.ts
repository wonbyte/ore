// Browsing files: directory listings and file text at a branch, a tag or
// a commit, read from a commit pushed through the proxy.

import { describe, expect, it } from "vitest";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";
import {
  blob,
  commit,
  gitObject,
  tree,
  type GitObject,
} from "./helpers/git-objects";
import { pushBody, ZERO } from "./helpers/push";

async function get(
  user: TestUser | null,
  path: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call(
    "GET",
    path,
    user === null ? {} : { token: user.token },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const readme = await blob("# Hello\n");
  const code = await blob("export const x = 1;\n");
  const binary = await gitObject("blob", new Uint8Array([0, 1, 2, 255]));
  const link = await blob("README.md");
  const bom = await blob("\uFEFFhi\n");
  const src = await tree([{ mode: "100644", name: "index.ts", oid: code.oid }]);
  const root = await tree([
    { mode: "100644", name: "README.md", oid: readme.oid },
    { mode: "100644", name: "bom.txt", oid: bom.oid },
    { mode: "100644", name: "data.bin", oid: binary.oid },
    { mode: "100644", name: "link", oid: link.oid },
    { mode: "40000", name: "src", oid: src.oid },
  ]);
  const head = await commit({ tree: root.oid, message: "first" });
  const objects: GitObject[] = [
    head,
    root,
    src,
    readme,
    code,
    binary,
    link,
    bom,
  ];
  const response = await call(
    "POST",
    `/${owner.login}/${name}.git/git-receive-pack`,
    {
      headers: {
        authorization: basic(owner.token),
        "content-type": "application/x-git-receive-pack-request",
      },
      rawBody: await pushBody(
        [
          { ref: "refs/heads/main", oldOid: ZERO, newOid: head.oid },
          { ref: "refs/tags/v1", oldOid: ZERO, newOid: head.oid },
        ],
        objects,
        "report-status",
      ),
    },
  );
  expect(new TextDecoder().decode(await response.arrayBuffer())).toContain(
    "ok refs/heads/main",
  );
  return { owner, name, base: `/api/repos/${owner.login}/${name}`, head };
}

describe("browsing", () => {
  it("lists directories, directories first", async () => {
    const { owner, base, head } = await fixture();
    const root = await get(owner, `${base}/tree`);
    expect(root.status).toBe(200);
    expect(root.body).toMatchObject({
      ref: "main",
      commit: head.oid,
      path: "",
    });
    expect(
      (root.body["entries"] as { name: string; type: string }[]).map((e) => [
        e.name,
        e.type,
      ]),
    ).toEqual([
      ["src", "tree"],
      ["README.md", "blob"],
      ["bom.txt", "blob"],
      ["data.bin", "blob"],
      ["link", "blob"],
    ]);
    const src = await get(owner, `${base}/tree?ref=v1&path=src`);
    expect(src.body["entries"]).toEqual([
      expect.objectContaining({ name: "index.ts", path: "src/index.ts" }),
    ]);
    expect(
      (await get(owner, `${base}/tree?ref=${head.oid}&path=src/`)).status,
    ).toBe(200);
    expect(
      (await get(owner, `${base}/tree?ref=${head.oid.toUpperCase()}`)).body[
        "commit"
      ],
    ).toBe(head.oid);
    expect(
      (await get(owner, `${base}/tree?ref=${"0".repeat(40)}`)).status,
    ).toBe(404);
    expect((await get(owner, `${base}/tree?path=nope`)).status).toBe(404);
    expect((await get(owner, `${base}/tree?path=README.md`)).status).toBe(422);
    expect((await get(owner, `${base}/tree?path=../x`)).status).toBe(422);
    expect((await get(owner, `${base}/tree?ref=missing`)).status).toBe(404);
    expect((await get(null, `${base}/tree`)).status).toBe(401);
  });

  it("returns file text and marks binary files", async () => {
    const { owner, base } = await fixture();
    const text = await get(owner, `${base}/blob?path=src/index.ts`);
    expect(text.body).toMatchObject({
      path: "src/index.ts",
      type: "blob",
      size: 20,
      binary: false,
      text: "export const x = 1;\n",
    });
    const binary = await get(owner, `${base}/blob?path=data.bin`);
    expect(binary.body).toMatchObject({ binary: true, size: 4 });
    expect(binary.body["text"]).toBeUndefined();
    expect((await get(owner, `${base}/blob?path=bom.txt`)).body).toMatchObject({
      size: 6,
      text: "\uFEFFhi\n",
    });
    expect((await get(owner, `${base}/blob?path=src`)).status).toBe(422);
    expect((await get(owner, `${base}/blob`)).status).toBe(422);
    expect((await get(owner, `${base}/blob?path=gone.txt`)).status).toBe(404);
  });
});
