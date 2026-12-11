// Git LFS: the batch API authenticated as git is, transfers authorised by
// short-lived tokens, objects checked against their oid.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Catalog } from "../src/catalog/catalog";
import { StrataClient } from "../src/catalog/stratadb";
import { MAX_LFS_REPO_BYTES } from "../src/git/lfs";
import {
  basic,
  call,
  createRepo,
  createUser,
  type TestUser,
} from "./helpers/api";

const LFS_TYPE = "application/vnd.git-lfs+json";
const catalog = new Catalog(new StrataClient(env.STRATADB, env.STRATADB_TOKEN));

// The repository's LFS storage counter, and its generation.
async function storageOf(repo: string) {
  const [owner, name] = repo.split("/") as [string, string];
  const record = (await catalog.getRepo(owner, name))!;
  return {
    object: env.REPO_OBJECT.getByName(record.artifactsName),
    generation: record.generation,
  };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

interface Action {
  href: string;
  header: Record<string, string>;
  expires_in: number;
}

interface BatchObject {
  oid: string;
  size: number;
  actions?: Record<string, Action>;
  error?: { code: number; message: string };
}

async function batch(
  user: TestUser | null,
  repo: string,
  operation: "download" | "upload",
  objects: { oid: string; size: number }[],
): Promise<{
  status: number;
  body: { objects?: BatchObject[]; message?: string };
  response: Response;
}> {
  const response = await call("POST", `/${repo}.git/info/lfs/objects/batch`, {
    headers: {
      accept: LFS_TYPE,
      "content-type": LFS_TYPE,
      ...(user === null ? {} : { authorization: basic(user.token) }),
    },
    rawBody: JSON.stringify({ operation, transfers: ["basic"], objects }),
  });
  return {
    status: response.status,
    body: (await response.json()) as { objects?: BatchObject[] },
    response,
  };
}

function pathOf(href: string): string {
  const url = new URL(href);
  return url.pathname + url.search;
}

async function send(
  action: Action,
  method: string,
  body?: BodyInit,
  extra: Record<string, string> = {},
) {
  return call(method, pathOf(action.href), {
    headers: { ...action.header, ...extra },
    ...(body === undefined ? {} : { rawBody: body }),
  });
}

async function fixture() {
  const owner = await createUser();
  const name = await createRepo(owner, undefined, { visibility: "private" });
  const content = new TextEncoder().encode("large file contents\n".repeat(50));
  return {
    owner,
    repo: `${owner.login}/${name}`,
    content,
    oid: await sha256(content),
  };
}

describe("git lfs", () => {
  it("uploads, verifies and downloads an object", async () => {
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const up = await batch(owner, repo, "upload", [{ oid, size }]);
    expect(up.status).toBe(200);
    expect(up.response.headers.get("content-type")).toBe(LFS_TYPE);
    const actions = up.body.objects?.[0]?.actions;
    expect(actions?.upload?.header.Authorization).toMatch(/^RemoteAuth /);
    expect(actions?.verify).toBeDefined();

    // git-lfs may send the action's header together with an
    // http.extraHeader one; the runtime joins them.
    const put = await send(actions!.upload!, "PUT", content, {
      "content-type": "application/octet-stream",
      "content-length": String(size),
      authorization: `${actions!.upload!.header.Authorization}, ${basic(owner.token)}`,
    });
    expect(put.status).toBe(200);
    const verified = await send(
      actions!.verify!,
      "POST",
      JSON.stringify({ oid, size }),
      { "content-type": LFS_TYPE },
    );
    expect(verified.status).toBe(200);

    // A second upload batch has nothing to send.
    const again = await batch(owner, repo, "upload", [{ oid, size }]);
    expect(again.body.objects?.[0]?.actions).toBeUndefined();

    const down = await batch(owner, repo, "download", [{ oid, size }]);
    const action = down.body.objects?.[0]?.actions?.download;
    expect(action).toBeDefined();
    const got = await send(action!, "GET");
    expect(got.status).toBe(200);
    // Sandboxed, should a browser render the bytes.
    expect(got.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(content);
  });

  it("authenticates the batch request as git does", async () => {
    const { owner, repo, oid } = await fixture();
    const anonymous = await batch(null, repo, "download", [{ oid, size: 1 }]);
    expect(anonymous.status).toBe(401);
    expect(anonymous.response.headers.get("www-authenticate")).toContain(
      "Basic",
    );
    expect(anonymous.body.message).toBe("authentication required");

    const stranger = await createUser();
    expect(
      (await batch(stranger, repo, "download", [{ oid, size: 1 }])).status,
    ).toBe(404);

    const created = await call("POST", "/api/user/tokens", {
      token: owner.token,
      body: { scope: "read" },
    });
    const reader: TestUser = {
      login: owner.login,
      token: ((await created.json()) as { token: string }).token,
    };
    expect(
      (await batch(reader, repo, "download", [{ oid, size: 1 }])).status,
    ).toBe(200);
    expect(
      (await batch(reader, repo, "upload", [{ oid, size: 1 }])).status,
    ).toBe(403);
  });

  it("refuses content that does not match the oid or the size", async () => {
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const up = await batch(owner, repo, "upload", [{ oid, size }]);
    const action = up.body.objects![0]!.actions!.upload!;
    const wrong = new Uint8Array(content);
    wrong[0] = 0x58;
    expect(
      (await send(action, "PUT", wrong, { "content-length": String(size) }))
        .status,
    ).toBe(422);
    expect(
      (
        await send(action, "PUT", content.slice(1), {
          "content-length": String(size - 1),
        })
      ).status,
    ).toBe(400);
    const down = await batch(owner, repo, "download", [{ oid, size }]);
    expect(down.body.objects?.[0]?.error?.code).toBe(404);
  });

  it("counts stored bytes and refuses uploads past the repository's limit with 507", async () => {
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const { object, generation } = await storageOf(repo);
    const up = await batch(owner, repo, "upload", [{ oid, size }]);
    const action = up.body.objects![0]!.actions!.upload!;
    // A body that is not the object stores nothing and counts nothing.
    const wrong = new Uint8Array(content);
    wrong[0] = 0x58;
    expect(
      (await send(action, "PUT", wrong, { "content-length": String(size) }))
        .status,
    ).toBe(422);
    expect(await object.storageUsed("lfs", generation)).toBe(0);
    expect(
      (await send(action, "PUT", content, { "content-length": String(size) }))
        .status,
    ).toBe(200);
    expect(await object.storageUsed("lfs", generation)).toBe(size);
    // Sending a stored object again counts nothing more.
    expect(
      (await send(action, "PUT", content, { "content-length": String(size) }))
        .status,
    ).toBe(200);
    expect(await object.storageUsed("lfs", generation)).toBe(size);

    // Fill the repository to within a few bytes of its limit.
    const other = new TextEncoder().encode("another object\n");
    const otherOid = await sha256(other);
    const ready = await batch(owner, repo, "upload", [
      { oid: otherOid, size: other.byteLength },
    ]);
    const otherAction = ready.body.objects![0]!.actions!.upload!;
    expect(
      await object.reserveStorage(
        "lfs",
        generation,
        MAX_LFS_REPO_BYTES - size - 4,
        MAX_LFS_REPO_BYTES,
      ),
    ).toBe(true);
    const full = await batch(owner, repo, "upload", [
      { oid: otherOid, size: other.byteLength },
    ]);
    expect(full.status).toBe(507);
    expect(full.response.headers.get("content-type")).toBe(LFS_TYPE);
    expect(full.body.message).toMatch(/Git LFS storage is full/);
    // An action issued before the repository filled up is refused too.
    expect(
      (
        await send(otherAction, "PUT", other, {
          "content-length": String(other.byteLength),
        })
      ).status,
    ).toBe(507);
    // Objects already stored still need no upload, and still download.
    expect((await batch(owner, repo, "upload", [{ oid, size }])).status).toBe(
      200,
    );
    expect(
      (await batch(owner, repo, "download", [{ oid, size }])).body.objects?.[0]
        ?.actions?.download,
    ).toBeDefined();
  });

  it("binds a transfer token to its object and operation", async () => {
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const up = await batch(owner, repo, "upload", [{ oid, size }]);
    const action = up.body.objects![0]!.actions!.upload!;
    const other = "0".repeat(64);
    const forged = { ...action, href: action.href.replace(oid, other) };
    expect(
      (await send(forged, "PUT", content, { "content-length": String(size) }))
        .status,
    ).toBe(401);
    // An upload token does not download.
    expect((await send(action, "GET")).status).toBe(401);
  });

  it("accepts the repository's own credentials on transfers", async () => {
    // git-lfs sends http.extraHeader credentials in place of the action's.
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const path = `/${repo}.git/info/lfs/objects/${oid}`;
    const put = await call("PUT", path, {
      headers: {
        authorization: basic(owner.token),
        "content-length": String(size),
      },
      rawBody: content,
    });
    expect(put.status).toBe(200);
    const got = await call("GET", path, {
      headers: { authorization: basic(owner.token) },
    });
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(content);
    const stranger = await createUser();
    expect(
      (
        await call("GET", path, {
          headers: { authorization: basic(stranger.token) },
        })
      ).status,
    ).toBe(404);
    expect((await call("GET", path)).status).toBe(401);
    // HEAD answers the size without the body.
    const head = await call("HEAD", path, {
      headers: { authorization: basic(owner.token) },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(size));
    // A token for another operation beside valid credentials: the
    // credentials decide.
    const up = await batch(owner, repo, "upload", [
      { oid: "b".repeat(64), size: 1 },
    ]);
    const uploadHeader = up.body.objects![0]!.actions!.upload!.header
      .Authorization as string;
    const mixed = await call("GET", path, {
      headers: { authorization: `${uploadHeader}, ${basic(owner.token)}` },
    });
    expect(mixed.status).toBe(200);
    const strangerMixed = await call("GET", path, {
      headers: { authorization: `${uploadHeader}, ${basic(stranger.token)}` },
    });
    expect(strangerMixed.status).toBe(404);
  });

  it("forgets a deleted repository's objects", async () => {
    const { owner, repo, content, oid } = await fixture();
    const size = content.byteLength;
    const up = await batch(owner, repo, "upload", [{ oid, size }]);
    await send(up.body.objects![0]!.actions!.upload!, "PUT", content, {
      "content-length": String(size),
    });
    const name = repo.split("/")[1] as string;
    expect(
      (await call("DELETE", `/api/repos/${repo}`, { token: owner.token }))
        .status,
    ).toBe(204);
    await createRepo(owner, name, { visibility: "private" });
    const down = await batch(owner, repo, "download", [{ oid, size }]);
    expect(down.body.objects?.[0]?.error?.code).toBe(404);
  });

  it("validates batches and answers locks with a 404", async () => {
    const { owner, repo } = await fixture();
    const bad = await batch(owner, repo, "upload", [{ oid: "xyz", size: 1 }]);
    expect(bad.status).toBe(422);
    const big = await batch(owner, repo, "upload", [
      { oid: "a".repeat(64), size: 100_000_001 },
    ]);
    expect(big.body.objects?.[0]?.error?.code).toBe(422);
    const locks = await call("POST", `/${repo}.git/info/lfs/locks/verify`, {
      headers: { authorization: basic(owner.token), "content-type": LFS_TYPE },
      rawBody: "{}",
    });
    expect(locks.status).toBe(404);
    expect(locks.headers.get("content-type")).toBe(LFS_TYPE);
  });
});
